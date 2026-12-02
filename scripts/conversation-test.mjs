/**
 * SIGHTLINE — two-way voice conversation, end to end.
 *
 * Uses a stand-in ElevenLabs so it runs without a key and without spending
 * characters. It drives the REAL assistant UI in a real Chrome, feeding real
 * audio through Chrome's own microphone stack with --use-fake-device-for-media-stream,
 * so MediaRecorder, the level meter, the end-of-speech detection, the upload,
 * the transcript, the answer and the spoken reply all actually run.
 *
 * The grounding assertions matter most: every answer about the form must be
 * traceable to a harvested field, and Sightline must refuse to invent a
 * website's motives.
 */

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MOCK_PORT = 7752;
const APP_PORT = 7753;
const FAKE_KEY = 'sk_test_sightline_conversation_000000';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- a stand-in ElevenLabs that can both speak and listen ---------- */
function wav(sec = 3, rate = 8000) {
  const n = sec * rate; const d = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) d.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 200 * i) / rate) * 6000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + d.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(d.length, 40);
  return Buffer.concat([h, d]);
}
const AUDIO = wav();

const seen = { stt: [], tts: [] };
let nextTranscript = 'Explain this page';
let sttMode = 'ok';

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

const mock = createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const body = Buffer.concat(chunks);

    if (url.pathname === '/v1/user/subscription') return json(res, 200, { tier: 'test', character_count: 0, character_limit: 1e6 });
    if (url.pathname.startsWith('/v1/voices/')) return json(res, 200, { voice_id: 'test', name: 'Sightline Test Voice' });
    if (url.pathname === '/v1/models') return json(res, 200, [{ model_id: 'eleven_turbo_v2_5', can_do_text_to_speech: true }]);

    if (url.pathname === '/v1/speech-to-text') {
      seen.stt.push({ key: req.headers['xi-api-key'], bytes: body.length, ct: req.headers['content-type'] });
      if (sttMode === 'fail') return json(res, 500, { detail: 'provider exploded' });
      if (sttMode === 'empty') return json(res, 200, { text: '   ' });
      return json(res, 200, { text: nextTranscript, language_code: 'eng', language_probability: 0.98, audio_duration_secs: 2.1 });
    }

    if (url.pathname.startsWith('/v1/text-to-speech/')) {
      let text = null;
      try { text = JSON.parse(body.toString()).text; } catch { /* ignore */ }
      seen.tts.push({ text });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(AUDIO);
    }
    json(res, 404, { detail: 'not found' });
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

/* ---------- a Sightline wired to it ---------- */
const dataDir = mkdtempSync(join(tmpdir(), 'sightline-conv-'));
const app = spawn(process.execPath, [join(root, 'server/index.js')], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(APP_PORT),
    SIGHTLINE_ENV_FILE: join(dataDir, 'no-such.env'),
    SIGHTLINE_DATA_DIR: dataDir,
    ELEVENLABS_API_KEY: FAKE_KEY,
    ELEVENLABS_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    ELEVENLABS_VOICE_ID: 'test', ELEVENLABS_MODEL_ID: 'eleven_turbo_v2_5',
    ELEVENLABS_STT_MODEL_ID: 'scribe_v1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const appLog = [];
app.stdout.on('data', (d) => appLog.push(String(d)));
app.stderr.on('data', (d) => appLog.push(String(d)));

const BASE = `http://127.0.0.1:${APP_PORT}`;
const api = async (p, o = {}) => {
  const r = await fetch(BASE + p, { headers: { 'Content-Type': 'application/json' }, ...o });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* waiting */ }
  await sleep(200);
}

/* ---------- a form to talk about ---------- */
const FIELDS = [
  { sid: 'f1', tag: 'input', type: 'text', label: 'First name', required: true, autocomplete: 'given-name' },
  { sid: 'f2', tag: 'input', type: 'email', label: 'Email address', required: true, autocomplete: 'email' },
  { sid: 'f3', tag: 'input', type: 'date', label: 'Date of birth', autocomplete: 'bday' },
  { sid: 'f4', tag: 'select', label: 'Country', options: [{ value: 'in', text: 'India' }, { value: 'us', text: 'United States' }] },
  { sid: 'f5', tag: 'input', type: 'password', label: 'Create a password' },
  { sid: 'f6', tag: 'input', type: 'text', label: 'Depot rotation identifier' },
];
const PROFILE = { fullName: 'Tabitha Stephen', email: 'tabitha@example.com', dateOfBirth: '1998-04-17', country: 'India' };

console.log('\n\x1b[1m\x1b[35mSIGHTLINE conversation test\x1b[0m');
console.log(`  Sightline :${APP_PORT}, stand-in ElevenLabs :${MOCK_PORT}\n`);

let browser;
try {
  const s = (await api('/api/sessions', { method: 'POST' })).body;
  await api(`/api/sessions/${s.id}/profile`, { method: 'PUT', body: JSON.stringify(PROFILE) });
  await api('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: s.id, pageUrl: 'https://careers.example.com/apply', pageTitle: 'Apply: Coordinator' }) });
  await api('/api/bridge/fields', { method: 'POST', body: JSON.stringify({ sessionId: s.id, fields: FIELDS, pageUrl: 'https://careers.example.com/apply', pageTitle: 'Apply: Coordinator' }) });

  /* ================= grounding ================= */
  console.log('\x1b[1mGrounded answers\x1b[0m');
  const askApi = async (text, currentFieldSid) =>
    (await api('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ sessionId: s.id, text, currentFieldSid }) })).body;

  const page1 = await askApi('Can you explain this page?');
  ok('describes the real page, by host and field count',
    page1.intent === 'describe_page' && page1.say.includes('careers.example.com') && page1.say.includes('6 fields'),
    page1.say);
  ok('counts the protected field without naming its contents',
    /protected/i.test(page1.say) && !/password:/i.test(page1.say), page1.say);

  await api('/api/bridge/focus', { method: 'POST', body: JSON.stringify({ sessionId: s.id, sid: 'f3' }) });
  const field = await askApi('What is this field asking me?');
  ok('"this field" resolves to the one the user is actually in',
    field.intent === 'explain_field' && /date of birth/i.test(field.say), field.say);
  ok('it offers the profile value for that field, and asks for approval',
    /17th of April/.test(field.say) && /approve/i.test(field.say), field.say);

  const why = await askApi('Why do they need it?');
  ok('it REFUSES to invent why the site wants the data',
    /does not say why/i.test(why.say) && /will not guess/i.test(why.say), why.say);
  ok('…and points at the privacy notice instead', /privacy notice/i.test(why.say), why.say);

  const next = await askApi('What should I enter next?');
  ok('"what next" names a real required field', next.intent === 'next_field' && /first name|email/i.test(next.say), next.say);

  const pw = await askApi('Tell me about the password field');
  ok('the password field is explained but refused',
    /will not fill this one/i.test(pw.say) && /has not read it/i.test(pw.say), pw.say);

  const unknown = await askApi('What is the depot rotation identifier?');
  ok('an unrecognised field is admitted, not invented',
    /could not work out/i.test(unknown.say), unknown.say);

  const nonsense = await askApi('Make me a sandwich');
  ok('an unrelated request is declined plainly', nonsense.intent === 'unknown', nonsense.say);

  const noField = await askApi('why do they need the depot rotation identifier');
  ok('it never claims to know a motive, even for a field it understands',
    !/because|in order to|so that they can/i.test(noField.say), noField.say);

  /* ================= consent ================= */
  console.log('\n\x1b[1mConsent is unchanged\x1b[0m');
  const approvePw = await askApi('approve the password');
  ok('it refuses to approve a protected field',
    /cannot approve|protected/i.test(approvePw.say) && approvePw.action?.type !== 'approve', JSON.stringify(approvePw));

  const fillFirst = await askApi('fill it in');
  ok('it will not fill when nothing is approved',
    /nothing is approved/i.test(fillFirst.say) && !fillFirst.action, fillFirst.say);

  const approveEmail = await askApi('approve the email address');
  ok('approving proposes an action rather than acting alone',
    approveEmail.action?.type === 'approve' && approveEmail.action.sid === 'f2', JSON.stringify(approveEmail.action));
  ok('the server has NOT approved anything just from being asked',
    (await api(`/api/sessions/${s.id}`)).body.fields.every((f) => !f.approved));

  ok('every spoken answer is registered for speech, not sent as free text',
    typeof page1.replyId === 'string' && page1.replyId.length > 3);
  const arbitrary = await api('/api/voice/reply/not-a-real-id');
  ok('an id we never issued cannot be spoken', arbitrary.status === 404);

  /* ================= the UI, with a real microphone ================= */
  console.log('\n\x1b[1mThe assistant in a real browser\x1b[0m');
  browser = await puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: [
      '--no-first-run', '--mute-audio',
      '--use-fake-ui-for-media-stream',          // grant the mic automatically
      '--use-fake-device-for-media-stream',      // and feed it a generated tone
      '--autoplay-policy=no-user-gesture-required',
    ],
    userDataDir: mkdtempSync(join(tmpdir(), 'sightline-conv-chrome-')),
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#profile-form', { timeout: 20000 });
  await page.evaluate((id) => sessionStorage.setItem('sightline.sessionId', id), s.id);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#orb', { timeout: 20000 });
  await sleep(1500);

  ok('the assistant orb is present on the dashboard', await page.$('#orb') !== null);
  ok('it starts idle', await page.$eval('#assistant', (e) => e.dataset.state) === 'idle');

  await page.click('#orb');
  await sleep(400);
  ok('the panel opens', await page.$eval('#assistant-panel', (e) => !e.hidden));
  ok('a microphone control is offered', await page.$eval('#sl-mic', (e) => !e.disabled));
  ok('a text alternative is offered', await page.$('#sl-text') !== null);
  ok('quick suggestions were loaded', (await page.$$eval('.sl-chip', (c) => c.length)) > 0);

  /* --- typed turn --- */
  await page.type('#sl-text', 'explain this page');
  await page.click('#sl-send');
  await page.waitForFunction(() => document.querySelectorAll('#sl-thread .sl-turn.sl').length > 0, { timeout: 15000 });
  await sleep(900);
  const typed = await page.$$eval('#sl-thread .sl-turn', (ts) => ts.map((t) => t.textContent));
  ok('the typed question appears as a turn', typed.some((t) => /You.*explain this page/s.test(t)), JSON.stringify(typed));
  ok('Sightline answers in writing as well as aloud',
    typed.some((t) => /careers\.example\.com/.test(t)), JSON.stringify(typed.slice(-1)));
  ok('the answer was sent to ElevenLabs to be spoken',
    seen.tts.some((c) => /careers\.example\.com/.test(c.text || '')), JSON.stringify(seen.tts.map((c) => (c.text || '').slice(0, 40))));
  const spoke = await page.waitForFunction(
    () => document.getElementById('assistant').dataset.state === 'speaking', { timeout: 10000 },
  ).then(() => true).catch(() => false);
  ok('it enters the speaking state', spoke,
    `state=${await page.$eval('#assistant', (e) => e.dataset.state)}`);

  ok('a stop control becomes available while speaking',
    await page.$eval('#sl-stop', (e) => !e.disabled));
  await page.click('#sl-stop');
  await sleep(400);
  ok('stop silences it', await page.$eval('#assistant', (e) => e.dataset.state) !== 'speaking');
  ok('repeat becomes available afterwards', await page.$eval('#sl-repeat', (e) => !e.disabled));

  /* --- spoken turn, through the real microphone path --- */
  console.log('\n\x1b[1mSpeaking to Sightline\x1b[0m');
  nextTranscript = 'What should I enter next?';
  const sttBefore = seen.stt.length;
  await page.click('#sl-mic');
  const listening = await page.waitForFunction(
    () => document.getElementById('assistant').dataset.state === 'listening', { timeout: 10000 },
  ).then(() => true).catch(() => false);
  ok('pressing the microphone starts listening', listening,
    `state=${await page.$eval('#assistant', (e) => e.dataset.state)}`);
  ok('the live level meter is showing', await page.$eval('#sl-wave', (e) => getComputedStyle(e).display !== 'none'));

  await sleep(2500);
  await page.click('#sl-mic');                   // stop and send

  // Wait for the upload to actually reach the provider. The on-screen
  // "transcribing…" placeholder appears BEFORE the request, so counting turns
  // would pass while nothing had been sent.
  const uploaded = await (async () => {
    for (let i = 0; i < 120; i++) {
      if (seen.stt.length > sttBefore) return true;
      await sleep(250);
    }
    return false;
  })();
  ok('the recording was sent to ElevenLabs speech-to-text', uploaded, `${seen.stt.length} stt calls`);

  const transcribed = await page.waitForFunction(
    (t) => [...document.querySelectorAll('#sl-thread .sl-turn.user')].some((n) => n.textContent.includes(t)),
    { timeout: 25000 }, 'What should I enter next?',
  ).then(() => true).catch(() => false);
  ok('real recorded audio was uploaded, not an empty body',
    (seen.stt[seen.stt.length - 1]?.bytes || 0) > 1500, `${seen.stt[seen.stt.length - 1]?.bytes} bytes`);
  ok('the API key went with it, from the server', seen.stt[seen.stt.length - 1]?.key === FAKE_KEY);
  ok('the transcript became a turn in the conversation', transcribed);

  await sleep(1200);
  const spokenTurns = await page.$$eval('#sl-thread .sl-turn', (ts) => ts.map((t) => t.textContent));
  ok('Sightline answered the spoken question from the real form',
    spokenTurns.some((t) => /Sightline/.test(t) && /first name|email address/i.test(t)),
    JSON.stringify(spokenTurns.slice(-2)));
  ok('the spoken answer was also sent for speech',
    seen.tts.some((c) => /first name|email address/i.test(c.text || '')),
    JSON.stringify(seen.tts.map((c) => (c.text || '').slice(0, 40))));

  /* --- failure handling --- */
  console.log('\n\x1b[1mWhen things go wrong\x1b[0m');
  sttMode = 'empty';
  const emptyBefore = seen.stt.length;
  await page.click('#sl-mic');
  await page.waitForFunction(() => document.getElementById('assistant').dataset.state === 'listening', { timeout: 10000 }).catch(() => {});
  await sleep(2600);
  await page.click('#sl-mic');
  for (let i = 0; i < 80 && seen.stt.length === emptyBefore; i++) await sleep(250);
  await sleep(1200);
  const afterEmpty = await page.$$eval('#sl-thread .sl-turn', (ts) => ts.map((t) => t.textContent));
  ok('the empty-speech case reached the provider', seen.stt.length > emptyBefore, `${seen.stt.length} stt calls`);
  ok('silence is reported, not treated as a command',
    afterEmpty.some((t) => /did not catch any words|did not hear/i.test(t)), JSON.stringify(afterEmpty.slice(-1)));

  sttMode = 'fail';
  const failBefore = seen.stt.length;
  await page.click('#sl-mic');
  await page.waitForFunction(() => document.getElementById('assistant').dataset.state === 'listening', { timeout: 10000 }).catch(() => {});
  await sleep(2600);
  await page.click('#sl-mic');
  for (let i = 0; i < 80 && seen.stt.length === failBefore; i++) await sleep(250);
  await sleep(1200);
  const afterFail = await page.$$eval('#sl-thread .sl-turn', (ts) => ts.map((t) => t.textContent));
  ok('a provider failure is explained, not swallowed',
    afterFail.some((t) => /ElevenLabs returned|could not|went wrong/i.test(t)), JSON.stringify(afterFail.slice(-1)));
  ok('the assistant recovers to idle afterwards',
    await page.waitForFunction(() => document.getElementById('assistant').dataset.state === 'idle', { timeout: 8000 })
      .then(() => true).catch(() => false));
  ok('you can still type after a voice failure', await page.$eval('#sl-text', (e) => !e.disabled));
  sttMode = 'ok';

  ok('no page errors through the whole conversation', errs.length === 0, errs.join('; '));

  /* --- the key never reaches the page --- */
  for (const p of ['/assistant.js', '/app.js', '/api/voice/stt-status', '/api/assistant/examples']) {
    const txt = await (await fetch(BASE + p)).text();
    ok(`${p} contains no API key`, !txt.includes(FAKE_KEY));
  }
  ok('no transcript was written to the activity log',
    !JSON.stringify((await api('/api/activity')).body).includes('What should I enter next'));

  await api(`/api/sessions/${s.id}/stop`, { method: 'POST' });
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  try { await browser?.close(); } catch { /* gone */ }
  app.kill();
  mock.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
