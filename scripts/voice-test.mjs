/**
 * SIGHTLINE — voice tests.
 *
 * Runs a stand-in ElevenLabs server and points a dedicated Sightline instance
 * at it, so the whole proxy path is exercised without a real API key: the key
 * is read from the environment, sent in the right header, never handed to a
 * client, and the audio is cached.
 *
 * Then drives the real welcome page in real Chrome: autoplay, the blocked-
 * autoplay fallback, skip, mute, replay, the preference, and the handover to
 * the dashboard.
 */

import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const FAKE_KEY = 'sk_test_sightline_not_a_real_key_0000';
const MOCK_PORT = 7742;
const APP_PORT = 7743;
const BARE_PORT = 7744;

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };

/* ---------- a short, valid WAV so Chrome really decodes something ---------- */
function wav(seconds = 6, freq = 220, rate = 8000) {
  const n = Math.floor(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const fade = Math.min(1, i / 400, (n - i) / 400);
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 7000 * fade), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const AUDIO = wav();

/* ---------- the stand-in ElevenLabs ---------- */
const calls = [];
/** Only the text-to-speech calls: /api/voice/status now resolves the voice
 *  name, which also reaches the stand-in server. */
const ttsCalls = () => calls.filter((c) => c.path.startsWith('/v1/text-to-speech/'));
const VOICE_ID = 'test-voice-id';
let mode = 'ok';          // what the TTS endpoint should do

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    calls.push({
      url: req.url, path: url.pathname, query: url.searchParams,
      key: req.headers['xi-api-key'],
      body: (() => { try { return JSON.parse(body); } catch { return null; } })(),
    });

    // --- the endpoints verifyConnection() uses ---
    if (url.pathname === '/v1/user/subscription') {
      if (mode === 'unauthorized') return json(res, 401, { detail: 'invalid api key' });
      return json(res, 200, {
        tier: 'starter', character_count: 1200, character_limit: 30000,
        // things a real response may carry that must never reach our client:
        email: 'account-holder@example.com',
      });
    }
    if (url.pathname.startsWith('/v1/voices/')) {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      if (id !== VOICE_ID) return json(res, 404, { detail: 'voice not found' });
      return json(res, 200, { voice_id: id, name: 'Sightline Test Voice' });
    }
    if (url.pathname === '/v1/models') {
      return json(res, 200, [
        { model_id: 'eleven_turbo_v2_5', can_do_text_to_speech: true },
        { model_id: 'eleven_multilingual_v2', can_do_text_to_speech: true },
      ]);
    }

    // --- text to speech ---
    const fail = {
      unauthorized: [401, { detail: 'invalid api key' }],
      ratelimited: [429, { detail: 'too many requests' }],
      paywalled: [402, { detail: 'paid_plan_required' }],
      novoice: [404, { detail: 'voice not found' }],
      badconfig: [422, { detail: 'validation error' }],
    }[mode];
    if (fail) return json(res, fail[0], fail[1]);

    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': AUDIO.length });
    res.end(AUDIO);
  });
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

/* ---------- a Sightline instance wired to the stand-in ---------- */
const dataDir = mkdtempSync(join(tmpdir(), 'sightline-voice-'));
const app = spawn(process.execPath, [join(root, 'server/index.js')], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(APP_PORT),
    // Point at a .env that does not exist, so the developer's real one cannot
    // change what this suite tests.
    SIGHTLINE_ENV_FILE: join(dataDir, 'no-such.env'),
    ELEVENLABS_API_KEY: FAKE_KEY,
    ELEVENLABS_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    ELEVENLABS_VOICE_ID: VOICE_ID,
    ELEVENLABS_MODEL_ID: 'eleven_turbo_v2_5',
    SIGHTLINE_DATA_DIR: dataDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const appLog = [];
app.stdout.on('data', (d) => appLog.push(String(d)));
app.stderr.on('data', (d) => appLog.push(String(d)));

const BASE = `http://127.0.0.1:${APP_PORT}`;
const api = async (p, o = {}) => {
  const r = await fetch(BASE + p, o);
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, ct, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};

for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* waiting */ }
  await new Promise((r) => setTimeout(r, 200));
}

console.log('\n\x1b[1m\x1b[35mSIGHTLINE voice tests\x1b[0m');
console.log(`  Sightline on :${APP_PORT}, stand-in ElevenLabs on :${MOCK_PORT}\n`);

let browser;
try {
  /* ================= the proxy ================= */
  console.log('\x1b[1mServer-side proxy\x1b[0m');
  const status = await api('/api/voice/status');
  ok('status reports the voice is configured', status.body.configured === true, JSON.stringify(status.body));
  ok('status names ElevenLabs as the provider', status.body.provider === 'ElevenLabs');
  ok('status NEVER contains the API key', !JSON.stringify(status.body).includes(FAKE_KEY), JSON.stringify(status.body));
  ok('status resolves the voice\u2019s human name, not just the id',
    status.body.voiceName === 'Sightline Test Voice', JSON.stringify(status.body.voiceName));
  ok('status says which .env file the key is read from',
    typeof status.body.envFile === 'string' && status.body.envFile.endsWith('.env'), status.body.envFile);

  const spoken = await api('/api/voice/speak/welcome');
  ok('speak returns audio', spoken.status === 200 && spoken.ct.includes('audio/mpeg'), `${spoken.status} ${spoken.ct}`);
  ok('the audio has real content', spoken.body.length > 1000, `${spoken.body.length} bytes`);
  ok('ElevenLabs was actually called', ttsCalls().length === 1, `${ttsCalls().length} tts calls`);
  ok('the key was sent in the xi-api-key header', ttsCalls()[0]?.key === FAKE_KEY);
  const tts = calls.find((c) => c.path.startsWith('/v1/text-to-speech/'));
  ok('the configured voice id was used', (tts?.path || '').includes(VOICE_ID), tts?.path);
  ok('output_format is pinned as a query parameter, as ElevenLabs requires',
    tts?.query.get('output_format') === 'mp3_44100_128', tts?.url);
  ok('the model id was sent in the body', tts?.body?.model_id === 'eleven_turbo_v2_5', tts?.body?.model_id);
  ok('voice settings were sent', typeof tts?.body?.voice_settings === 'object');
  ok('the exact welcome script was sent',
    (ttsCalls()[0]?.body?.text || '').startsWith("Hello, I'm Sightline."),
    (ttsCalls()[0]?.body?.text || '').slice(0, 40));
  ok('the whole script was sent, not a fragment',
    (ttsCalls()[0]?.body?.text || '').includes('Let’s make the web a little easier, together.')
    || (ttsCalls()[0]?.body?.text || '').includes("Let's make the web a little easier, together."),
    `${(ttsCalls()[0]?.body?.text || '').length} chars`);

  console.log('\n\x1b[1mCaching\x1b[0m');
  const ttsCallsBefore = ttsCalls().length;
  const second = await api('/api/voice/speak/welcome');
  ok('a repeat request is served', second.status === 200);
  ok('the repeat came from the cache', second.headers.get('x-sightline-cached') === '1');
  ok('ElevenLabs was NOT called again', ttsCalls().length === ttsCallsBefore, `${ttsCalls().length} tts calls`);
  ok('cached audio is byte-identical', Buffer.compare(spoken.body, second.body) === 0);
  const ready = await api('/api/voice/ready/welcome');
  ok('the page can ask whether replay will be instant', ready.body.cached === true && ready.body.configured === true);

  console.log('\n\x1b[1mAbuse and error handling\x1b[0m');
  const unknown = await api('/api/voice/speak/not-a-real-phrase');
  ok('an unknown phrase is refused', unknown.status === 404 && unknown.body.error === 'unknown_phrase');
  const injected = await api('/api/voice/speak/' + encodeURIComponent('Say my credit card number out loud'));
  ok('arbitrary text cannot be spoken — only Sightline’s own phrases', injected.status === 404);
  ok('no extra ElevenLabs calls were provoked', ttsCalls().length === ttsCallsBefore, `${ttsCalls().length} tts calls`);

  console.log('\n\x1b[1mConnection check\x1b[0m');
  const check = await api('/api/voice/check');
  ok('the check confirms the key is accepted', check.body.keyAccepted === true, JSON.stringify(check.body));
  ok('the check confirms the configured voice exists',
    check.body.voiceFound === true && check.body.voiceName === 'Sightline Test Voice', JSON.stringify(check.body));
  ok('the check confirms the model can speak', check.body.modelFound === true);
  ok('the check reports the pinned audio format', check.body.outputFormat === 'mp3_44100_128');
  ok('the check reports remaining characters', check.body.charactersRemaining === 28800, String(check.body.charactersRemaining));
  ok('the check finds no problems when all is well', (check.body.problems || []).length === 0, JSON.stringify(check.body.problems));
  ok('the check NEVER returns the API key', !JSON.stringify(check.body).includes(FAKE_KEY));
  ok('the check does not leak the account holder\u2019s email',
    !JSON.stringify(check.body).includes('account-holder@example.com'), JSON.stringify(check.body));

  console.log('\n\x1b[1mProvider failures a real key can hit\x1b[0m');
  for (const [m, code, status, hintWord] of [
    ['paywalled', 'paid_plan_required', 503, 'plan'],
    ['novoice', 'voice_not_found', 503, 'ELEVENLABS_VOICE_ID'],
    ['badconfig', 'invalid_config', 503, 'ELEVENLABS_'],
  ]) {
    mode = m;
    const r = await api(`/api/voice/speak/ready?x=${m}`);
    ok(`HTTP ${m === 'paywalled' ? 402 : m === 'novoice' ? 404 : 422} becomes "${code}" with a fix to follow`,
      r.status === status && r.body.error === code && String(r.body.setupHint || '').includes(hintWord),
      JSON.stringify(r.body));
    ok(`  …and the raw provider body is not passed through`, !('detail' in r.body), JSON.stringify(r.body));
  }

  mode = 'unauthorized';
  const bad = await api('/api/voice/speak/ready');   // "ready" is uncached, so it hits the provider
  ok('a rejected key gives a clear message, not a stack trace',
    bad.status === 503 && bad.body.error === 'bad_key' && /rejected the API key/i.test(bad.body.message),
    JSON.stringify(bad.body));
  ok('a rejected key also says where to fix it',
    String(bad.body.setupHint || '').includes('ELEVENLABS_API_KEY'), JSON.stringify(bad.body));
  const badCheck = await api('/api/voice/check');
  ok('the connection check reports a rejected key plainly',
    badCheck.body.keyAccepted === false && badCheck.body.problems.some((x) => /rejected the API key/i.test(x)),
    JSON.stringify(badCheck.body));
  ok('the error response never leaks the key', !JSON.stringify(bad.body).includes(FAKE_KEY));

  mode = 'ratelimited';
  const limited = await api('/api/voice/speak/ready');
  ok('a rate limit is reported plainly', limited.status === 502 && limited.body.error === 'rate_limited', JSON.stringify(limited.body));
  mode = 'ok';

  console.log('\n\x1b[1mThe key stays on the server\x1b[0m');
  for (const page of ['/', '/welcome.js', '/welcome.css', '/app', '/app.js', '/api/voice/status', '/api/voice/check']) {
    const r = await fetch(BASE + page);
    const text = await r.text();
    ok(`${page} contains no API key`, !text.includes(FAKE_KEY) && !/xi-api-key/i.test(text));
  }
  ok('no API key was written to the server log', !appLog.join('').includes(FAKE_KEY));

  /* ================= the welcome page in a browser ================= */
  console.log('\n\x1b[1mWelcome page — autoplay allowed\x1b[0m');
  // A fresh profile each run: this suite deliberately toggles mute, which is
  // remembered in localStorage, so a reused profile would poison the next run.
  browser = await puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    userDataDir: mkdtempSync(join(tmpdir(), 'sightline-chrome-')),
  });
  // Start from a known preference state, not whatever a previous run left.
  await fetch(`${BASE}/api/preferences`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ welcomeVoice: true }),
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 1000 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#btn-demo', { timeout: 20000 });
  ok('welcome page rendered', await page.$('#btn-demo') !== null);
  ok('the thesis line is present',
    /built to be seen/.test(await page.$eval('.thesis', (e) => e.textContent)));
  ok('demo access is labelled as having no authentication',
    /no authentication/i.test(await page.$eval('.demo-note', (e) => e.textContent)));
  ok('voice controls are offered when configured',
    await page.$eval('#voice-controls', (e) => getComputedStyle(e).display !== 'none'));
  ok('the setup state is hidden when configured',
    await page.$eval('#voice-setup', (e) => getComputedStyle(e).display === 'none'));
  ok('the screen says ElevenLabs is connected',
    await page.$eval('#voice-ready', (e) => getComputedStyle(e).display !== 'none'));
  ok('the connected pill names the configured voice',
    (await page.$eval('#voice-name', (e) => e.textContent.trim())) === 'Sightline Test Voice',
    await page.$eval('#voice-name', (e) => e.textContent));
  ok('it mentions the clip is cached and ready',
    /ready to play/i.test(await page.$eval('#voice-cached-note', (e) => e.textContent)));

  await new Promise((r) => setTimeout(r, 1500));
  const playing = await page.evaluate(() => {
    return { speaking: document.getElementById('sigil').classList.contains('speaking'),
             wave: document.getElementById('wave').classList.contains('live'),
             state: document.getElementById('voice-state').textContent,
             skipShown: getComputedStyle(document.getElementById('btn-skip')).display !== 'none' };
  });
  ok('Sightline started speaking by itself', playing.speaking === true, JSON.stringify(playing));
  ok('the waveform shows while it speaks', playing.wave === true);
  ok('a Skip control appears while it speaks', playing.skipShown === true);
  ok('the status says it is speaking', /speaking/i.test(playing.state), playing.state);

  console.log('\n\x1b[1mControls\x1b[0m');
  await page.click('#btn-skip');
  await new Promise((r) => setTimeout(r, 400));
  const afterSkip = await page.evaluate(() => ({
    speaking: document.getElementById('sigil').classList.contains('speaking'),
    state: document.getElementById('voice-state').textContent,
    replay: getComputedStyle(document.getElementById('btn-replay')).display !== 'none',
  }));
  ok('skip stops the voice', afterSkip.speaking === false, JSON.stringify(afterSkip));
  ok('skip is announced', /skipped/i.test(afterSkip.state), afterSkip.state);
  ok('replay becomes available after skipping', afterSkip.replay === true);

  await page.click('#btn-replay');
  // Wait for the state rather than a fixed delay — the audio element needs a
  // moment, and how long depends on the machine.
  const replayed = await page.waitForFunction(
    () => document.getElementById('sigil').classList.contains('speaking'),
    { timeout: 5000 },
  ).then(() => true).catch(() => false);
  ok('replay starts it again', replayed,
    await page.evaluate(() => document.getElementById('voice-state').textContent));

  await page.click('#btn-hear');   // doubles as pause while speaking
  await page.waitForFunction(
    () => !document.getElementById('sigil').classList.contains('speaking'),
    { timeout: 5000 },
  ).catch(() => {});
  const paused = await page.evaluate(() => ({
    speaking: document.getElementById('sigil').classList.contains('speaking'),
    label: document.getElementById('btn-hear-label').textContent,
  }));
  ok('the play control pauses while speaking', paused.speaking === false, JSON.stringify(paused));

  await page.click('#btn-mute');
  const muted = await page.evaluate(() => ({
    pressed: document.getElementById('btn-mute').getAttribute('aria-pressed'),
    stored: localStorage.getItem('sightline.voiceMuted'),
  }));
  ok('mute is a real toggle with an accessible state', muted.pressed === 'true');
  ok('the mute choice is remembered', muted.stored === '1');

  await page.click('#pref-welcome-voice');
  await new Promise((r) => setTimeout(r, 500));
  const pref = await (await fetch(`${BASE}/api/preferences`)).json();
  ok('the spoken-introduction preference is saved to the database', pref.welcomeVoice === 'false', JSON.stringify(pref.welcomeVoice));

  console.log('\n\x1b[1mDemo access\x1b[0m');
  await page.click('#btn-signin');
  await new Promise((r) => setTimeout(r, 300));
  const signin = await page.evaluate(() => ({
    shown: getComputedStyle(document.getElementById('signin')).display !== 'none',
    inputsDisabled: [...document.querySelectorAll('#signin input')].every((i) => i.disabled),
    honest: /not live yet|nothing you type/i.test(document.getElementById('signin').textContent),
  }));
  ok('the sign-in interface can be revealed', signin.shown === true);
  ok('sign-in collects nothing — every field is disabled', signin.inputsDisabled === true);
  ok('sign-in says plainly that accounts are not live', signin.honest === true);

  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }), page.click('#btn-demo')]);
  ok('demo access opens the dashboard', new URL(page.url()).pathname === '/app', page.url());
  await page.waitForSelector('#profile-form', { timeout: 10000 });
  ok('the existing dashboard rendered intact', await page.$('#profile-form') !== null);
  ok('the dashboard created a session', await page.evaluate(() => !!sessionStorage.getItem('sightline.sessionId')));
  ok('no profile was filled in on entry',
    await page.evaluate(() => [...document.querySelectorAll('#profile-form input')].every((i) => i.value === '')));
  ok('no page errors anywhere in the flow', errs.length === 0, errs.join('; '));

  /* ---------- autoplay blocked ---------- */
  console.log('\n\x1b[1mWelcome page — autoplay blocked\x1b[0m');
  await browser.close();
  browser = await puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--mute-audio'],
    userDataDir: mkdtempSync(join(tmpdir(), 'sightline-chrome-')),
  });
  const p2 = await browser.newPage();
  await p2.setViewport({ width: 1280, height: 1000 });

  /* Reproduce a blocked autoplay exactly: the FIRST play() with no user
     gesture rejects with NotAllowedError, as Chrome does, and later ones (from
     a real click) succeed. Chrome's own autoplay flag is unreliable under
     automation, and what we are testing is Sightline's response to the
     refusal, not Chrome's policy. */
  await p2.evaluateOnNewDocument(() => {
    const realPlay = HTMLMediaElement.prototype.play;
    let clicked = false;
    addEventListener('click', () => { clicked = true; }, true);   // capture: before the page's own handler
    HTMLMediaElement.prototype.play = function play(...args) {
      if (!clicked) {
        const err = new Error('play() failed because the user did not interact with the document first.');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      return realPlay.apply(this, args);
    };
  });

  await p2.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await p2.waitForSelector('#btn-demo', { timeout: 20000 });
  await p2.evaluate(() => localStorage.removeItem('sightline.voiceMuted'));
  await fetch(`${BASE}/api/preferences`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ welcomeVoice: true }) });
  await p2.reload({ waitUntil: 'domcontentloaded' });
  await p2.waitForSelector('#btn-demo', { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 2000));

  const blocked = await p2.evaluate(() => ({
    state: document.getElementById('voice-state').textContent,
    hearShown: getComputedStyle(document.getElementById('btn-hear')).display !== 'none',
    speaking: document.getElementById('sigil').classList.contains('speaking'),
  }));
  ok('a blocked autoplay leaves a visible "Hear introduction" button', blocked.hearShown === true);
  ok('it explains that the browser blocked the sound, instead of failing silently',
    /blocked|press/i.test(blocked.state), blocked.state);

  await p2.click('#btn-hear');
  const pressedPlays = await p2.waitForFunction(
    () => document.getElementById('sigil').classList.contains('speaking'),
    { timeout: 5000 },
  ).then(() => true).catch(() => false);
  ok('pressing it plays the introduction', pressedPlays,
    await p2.evaluate(() => document.getElementById('voice-state').textContent));

  ok('the user can still continue without the voice', await p2.$('#btn-demo') !== null);
  /* ---------- genuinely no key: the other half of the contract ---------- */
  console.log('\n\x1b[1mWith no key configured at all\x1b[0m');
  const bareDir = mkdtempSync(join(tmpdir(), 'sightline-bare-'));
  const missingEnv = join(bareDir, 'nowhere', '.env');     // deliberately does not exist
  const bare = spawn(process.execPath, [join(root, 'server/index.js')], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(BARE_PORT),
      SIGHTLINE_DATA_DIR: bareDir,
      SIGHTLINE_ENV_FILE: missingEnv,
      ELEVENLABS_API_KEY: '',          // explicitly empty, so the real .env cannot leak in
      ELEVENLABS_VOICE_ID: '',
      ELEVENLABS_MODEL_ID: '',
    },
    stdio: 'ignore',
  });
  const bareBase = `http://127.0.0.1:${BARE_PORT}`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${bareBase}/api/health`)).ok) break; } catch { /* waiting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  try {
    const st = await (await fetch(`${bareBase}/api/voice/status`)).json();
    ok('status reports it is not configured', st.configured === false, JSON.stringify(st));
    ok('status points at the exact .env path to create', st.envFile === missingEnv, st.envFile);
    ok('status says that file does not exist yet', st.envFileExists === false);
    ok('the setup hint names that same path', String(st.setupHint || '').includes(missingEnv), st.setupHint);

    const p3 = await browser.newPage();
    await p3.setViewport({ width: 1280, height: 1000 });
    await p3.goto(bareBase, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await p3.waitForSelector('#btn-demo', { timeout: 20000 });
    await new Promise((r) => setTimeout(r, 1200));

    const vis = (sel) => p3.$eval(sel, (e) => getComputedStyle(e).display !== 'none');
    ok('the setup instructions are shown', await vis('#voice-setup'));
    ok('the connected pill is hidden', !(await vis('#voice-ready')));
    ok('voice controls are hidden', !(await vis('#voice-controls')));
    ok('the instructions name the real file to create, not a generic folder',
      (await p3.$eval('#env-path', (e) => e.textContent.trim())) === missingEnv,
      await p3.$eval('#env-path', (e) => e.textContent));
    ok('the instruction steps still have their text',
      (await p3.$$eval('#voice-setup ol li', (ls) => ls.map((l) => l.textContent.trim()))).every((t) => t.length > 8),
      JSON.stringify(await p3.$$eval('#voice-setup ol li', (ls) => ls.map((l) => l.textContent.trim()))));
    ok('no browser speech was substituted',
      await p3.evaluate(() => !window.speechSynthesis?.speaking));
    ok('demo access still works with no voice', await p3.$('#btn-demo') !== null);
  } finally {
    bare.kill();
    try { rmSync(bareDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  await browser?.close();
  app.kill();
  mock.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
