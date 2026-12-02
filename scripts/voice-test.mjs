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
let mode = 'ok';
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    calls.push({ url: req.url, key: req.headers['xi-api-key'], body: (() => { try { return JSON.parse(body); } catch { return null; } })() });
    if (mode === 'unauthorized') { res.writeHead(401).end('{"detail":"invalid api key"}'); return; }
    if (mode === 'ratelimited') { res.writeHead(429).end('{"detail":"too many requests"}'); return; }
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
    ELEVENLABS_API_KEY: FAKE_KEY,
    ELEVENLABS_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    ELEVENLABS_VOICE_ID: 'test-voice-id',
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

  const spoken = await api('/api/voice/speak/welcome');
  ok('speak returns audio', spoken.status === 200 && spoken.ct.includes('audio/mpeg'), `${spoken.status} ${spoken.ct}`);
  ok('the audio has real content', spoken.body.length > 1000, `${spoken.body.length} bytes`);
  ok('ElevenLabs was actually called', calls.length === 1, `${calls.length} calls`);
  ok('the key was sent in the xi-api-key header', calls[0]?.key === FAKE_KEY);
  ok('the configured voice id was used', (calls[0]?.url || '').includes('test-voice-id'), calls[0]?.url);
  ok('the exact welcome script was sent', (calls[0]?.body?.text || '').startsWith("Hello, I'm Sightline."), (calls[0]?.body?.text || '').slice(0, 40));
  ok('the whole script was sent, not a fragment',
    (calls[0]?.body?.text || '').includes('Let’s make the web a little easier, together.')
    || (calls[0]?.body?.text || '').includes("Let's make the web a little easier, together."),
    `${(calls[0]?.body?.text || '').length} chars`);

  console.log('\n\x1b[1mCaching\x1b[0m');
  const second = await api('/api/voice/speak/welcome');
  ok('a repeat request is served', second.status === 200);
  ok('the repeat came from the cache', second.headers.get('x-sightline-cached') === '1');
  ok('ElevenLabs was NOT called again', calls.length === 1, `${calls.length} calls`);
  ok('cached audio is byte-identical', Buffer.compare(spoken.body, second.body) === 0);
  const ready = await api('/api/voice/ready/welcome');
  ok('the page can ask whether replay will be instant', ready.body.cached === true && ready.body.configured === true);

  console.log('\n\x1b[1mAbuse and error handling\x1b[0m');
  const unknown = await api('/api/voice/speak/not-a-real-phrase');
  ok('an unknown phrase is refused', unknown.status === 404 && unknown.body.error === 'unknown_phrase');
  const injected = await api('/api/voice/speak/' + encodeURIComponent('Say my credit card number out loud'));
  ok('arbitrary text cannot be spoken — only Sightline’s own phrases', injected.status === 404);
  ok('no extra ElevenLabs calls were provoked', calls.length === 1, `${calls.length} calls`);

  mode = 'unauthorized';
  const bad = await api('/api/voice/speak/ready');   // "ready" is uncached, so it hits the provider
  ok('a rejected key gives a clear message, not a stack trace',
    bad.status === 503 && bad.body.error === 'bad_key' && /rejected the API key/i.test(bad.body.message),
    JSON.stringify(bad.body));
  ok('the error response never leaks the key', !JSON.stringify(bad.body).includes(FAKE_KEY));

  mode = 'ratelimited';
  const limited = await api('/api/voice/speak/ready');
  ok('a rate limit is reported plainly', limited.status === 502 && limited.body.error === 'rate_limited', JSON.stringify(limited.body));
  mode = 'ok';

  console.log('\n\x1b[1mThe key stays on the server\x1b[0m');
  for (const page of ['/', '/welcome.js', '/welcome.css', '/app', '/app.js']) {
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
  await page.goto(BASE, { waitUntil: 'networkidle2' });

  ok('welcome page rendered', await page.$('#btn-demo') !== null);
  ok('the thesis line is present',
    /built to be seen/.test(await page.$eval('.thesis', (e) => e.textContent)));
  ok('demo access is labelled as having no authentication',
    /no authentication/i.test(await page.$eval('.demo-note', (e) => e.textContent)));
  ok('voice controls are offered when configured',
    await page.$eval('#voice-controls', (e) => getComputedStyle(e).display !== 'none'));
  ok('the setup state is hidden when configured',
    await page.$eval('#voice-setup', (e) => getComputedStyle(e).display === 'none'));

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

  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('#btn-demo')]);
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
    args: ['--no-first-run', '--autoplay-policy=document-user-activation-required', '--mute-audio'],
    userDataDir: mkdtempSync(join(tmpdir(), 'sightline-chrome-')),
  });
  const p2 = await browser.newPage();
  await p2.setViewport({ width: 1280, height: 1000 });
  await p2.goto(BASE, { waitUntil: 'networkidle2' });
  await p2.evaluate(() => localStorage.removeItem('sightline.voiceMuted'));
  await fetch(`${BASE}/api/preferences`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ welcomeVoice: true }) });
  await p2.reload({ waitUntil: 'networkidle2' });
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
