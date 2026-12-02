/**
 * SIGHTLINE — spoken introduction, verified inside the real desktop app.
 *
 * This is the test that answers "does it actually speak when you double-click
 * Sightline?". It launches the real Electron application, lets it start its
 * own server, and then inspects the real welcome window: is the configured
 * voice named on screen, does an HTMLAudioElement actually decode and advance
 * through ElevenLabs audio, do skip and replay work?
 *
 * It uses whatever key is in .env. If none is configured it checks the OTHER
 * half of the contract instead — that the setup instructions appear and name
 * the right file — so the suite is meaningful either way.
 */

import puppeteer from 'puppeteer-core';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = join(root, 'desktop', 'node_modules', '.bin', 'electron');
const APP_PORT = 7771;
const DEMO_PORT = 7772;
const CDP_PORT = 9335;

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const up = async (u, ms = 1000) => { try { return (await fetch(u, { signal: AbortSignal.timeout(ms) })).ok; } catch { return false; } };
async function waitFor(fn, ms = 30000, step = 250) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await sleep(step); }
  return false;
}

function killStrays() {
  for (const sig of ['-TERM', '-KILL']) {
    for (const pat of [join(root, 'desktop', 'node_modules', 'electron'), join(root, 'desktop', 'dist')]) {
      try { execSync(`pkill ${sig} -f ${JSON.stringify(pat)}`, { stdio: 'ignore' }); } catch { /* none */ }
    }
    try { execSync('sleep 0.4'); } catch { /* fine */ }
  }
  const ud = join(process.env.HOME || '', 'Library', 'Application Support', 'sightline-desktop');
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { rmSync(join(ud, f), { force: true }); } catch { /* not there */ }
  }
}

console.log('\n\x1b[1m\x1b[35mSIGHTLINE desktop voice test\x1b[0m');
console.log('  the real Electron app, the real welcome window\n');

if (!existsSync(ELECTRON)) {
  console.log('  Electron is not installed. Run:  cd desktop && npm install\n');
  process.exit(1);
}

function launch() {
  const p = spawn(ELECTRON, ['.', `--remote-debugging-port=${CDP_PORT}`], {
    cwd: join(root, 'desktop'),
    env: {
      ...process.env,
      SIGHTLINE_PORT: String(APP_PORT),
      SIGHTLINE_DEMO_PORT: String(DEMO_PORT),
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.exited = false;
  p.on('exit', () => { p.exited = true; });
  p.stdout.on('data', (d) => out.push(String(d)));
  p.stderr.on('data', (d) => out.push(String(d)));
  return p;
}

const out = [];
killStrays();
await sleep(1200);

/* Electron allows one instance at a time, and the desktop suite that runs just
   before this one may not have released the lock yet. The symptom is an
   immediate silent exit, so retry once after clearing it properly. */
let app = launch();
let serverUp = await waitFor(() => up(`http://localhost:${APP_PORT}/api/health`), 20000);
if (!serverUp && app.exited) {
  out.push('[test] first launch exited immediately — clearing the single-instance lock and retrying\n');
  killStrays();
  await sleep(1500);
  app = launch();
  serverUp = await waitFor(() => up(`http://localhost:${APP_PORT}/api/health`), 25000);
}

let browser;
try {
  ok('the desktop app started its server', serverUp, out.join('').slice(-600));
  if (!serverUp) throw new Error('server never came up');

  /* The app must hand the server a real .env path and a writable data dir. */
  ok('the app told the server where .env and the data directory are',
    /\[paths\] \.env:/.test(out.join('')) && /\[paths\] data:/.test(out.join('')),
    out.join('').split('\n').filter((l) => l.includes('[paths]')).join('\n'));

  const status = await (await fetch(`http://localhost:${APP_PORT}/api/voice/status`)).json();
  console.log(`      voice: ${status.configured ? `${status.voiceId} / ${status.model}` : 'not configured'}`);
  console.log(`      .env:  ${status.envFile}`);

  ok('the desktop app resolves a real .env path, not one inside the bundle',
    !/\.app\/Contents\//.test(status.envFile || ''), status.envFile);

  await waitFor(() => up(`http://127.0.0.1:${CDP_PORT}/json/version`), 15000);
  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${CDP_PORT}`, defaultViewport: null });

  const page = (await browser.pages()).find((p) => p.url().startsWith(`http://localhost:${APP_PORT}`));
  ok('the welcome window is open', !!page, (await browser.pages()).map((p) => p.url()).join(', '));

  /* Capture the audio element: Sightline never puts it in the DOM, so we take
     it from the prototype the moment it is played, then watch the clock. */
  await page.evaluateOnNewDocument(() => {
    const realPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function play(...args) {
      window.__slAudio = this;
      return realPlay.apply(this, args);
    };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btn-demo', { timeout: 20000 });
  await sleep(2500);

  const shown = (sel) => page.$eval(sel, (e) => getComputedStyle(e).display !== 'none');

  if (!status.configured) {
    /* ---- the no-key half of the contract ---- */
    console.log('\n\x1b[1mNo key configured\x1b[0m');
    ok('the setup instructions are shown', await shown('#voice-setup'));
    ok('the connected pill is hidden', !(await shown('#voice-ready')));
    ok('the instructions name the exact file to create',
      (await page.$eval('#env-path', (e) => e.textContent)) === status.envFile,
      await page.$eval('#env-path', (e) => e.textContent));
    ok('the page still works without a voice', await page.$('#btn-demo') !== null);
    console.log('\n  \x1b[33mNo ELEVENLABS_API_KEY — playback itself was not exercised.\x1b[0m');
  } else {
    /* ---- the configured half ---- */
    console.log('\n\x1b[1mConfigured state on screen\x1b[0m');
    ok('the obsolete setup instructions are gone', !(await shown('#voice-setup')));
    ok('the screen says ElevenLabs is connected', await shown('#voice-ready'));
    const name = await page.$eval('#voice-name', (e) => e.textContent.trim());
    ok('it names the voice actually in use, not a raw id',
      name.length > 2 && name !== 'voice' && name !== status.voiceId, name);
    console.log(`      on screen: “${name}”`);
    ok('playback controls are offered', await shown('#voice-controls'));
    ok('a replay control exists', await page.$('#btn-replay') !== null);

    console.log('\n\x1b[1mReal playback in the desktop window\x1b[0m');
    const got = await page.evaluate(() => new Promise((res) => {
      const t0 = performance.now();
      const iv = setInterval(() => {
        const a = window.__slAudio;
        if (a && a.currentTime > 0.5 && a.readyState >= 2) {
          clearInterval(iv);
          res({ playing: true, t: a.currentTime, duration: a.duration, paused: a.paused, src: a.currentSrc.slice(0, 5) });
        }
        if (performance.now() - t0 > 12000) { clearInterval(iv); res({ playing: false, found: !!a, t: a?.currentTime ?? null }); }
      }, 150);
    }));
    ok('an audio element is decoding and the clock is advancing', got.playing === true, JSON.stringify(got));
    ok('the clip has a real duration (ElevenLabs audio, not a stub)',
      Number.isFinite(got.duration) && got.duration > 5, `duration=${got.duration}`);
    console.log(`      playing from ${got.src}… at ${got.t?.toFixed(1)}s of ${got.duration?.toFixed(1)}s`);
    ok('the mark animates while it speaks', await page.$eval('#sigil', (e) => e.classList.contains('speaking')));
    ok('the status line says it is speaking', /speaking/i.test(await page.$eval('#voice-state', (e) => e.textContent)));

    console.log('\n\x1b[1mControls in the desktop window\x1b[0m');
    await page.click('#btn-skip');
    await sleep(600);
    const afterSkip = await page.evaluate(() => ({
      paused: window.__slAudio?.paused, t: window.__slAudio?.currentTime,
      speaking: document.getElementById('sigil').classList.contains('speaking'),
    }));
    ok('skip stops the audio', afterSkip.paused === true && afterSkip.speaking === false, JSON.stringify(afterSkip));
    ok('skip rewinds to the start', (afterSkip.t ?? 1) === 0, String(afterSkip.t));
    ok('replay becomes available', await shown('#btn-replay'));

    await page.click('#btn-replay');
    const replayed = await page.waitForFunction(
      () => window.__slAudio && !window.__slAudio.paused && window.__slAudio.currentTime > 0.3,
      { timeout: 10000 },
    ).then(() => true).catch(() => false);
    ok('replay plays it again from the beginning', replayed,
      await page.evaluate(() => JSON.stringify({ t: window.__slAudio?.currentTime, paused: window.__slAudio?.paused })));

    await page.click('#btn-mute');
    ok('mute is applied to the audio element itself',
      await page.evaluate(() => window.__slAudio?.muted === true));
    await page.click('#btn-mute');
    ok('unmute restores it', await page.evaluate(() => window.__slAudio?.muted === false));

    console.log('\n\x1b[1mInto the app\x1b[0m');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
      page.click('#btn-demo'),
    ]);
    await page.waitForSelector('#profile-form', { timeout: 15000 });
    ok('demo access still opens the dashboard', await page.$('#profile-form') !== null);
  }
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  try { await browser?.disconnect(); } catch { /* gone */ }
  try { app.kill('SIGTERM'); } catch { /* gone */ }
  await sleep(1200);
  killStrays();
  for (const port of [APP_PORT, DEMO_PORT]) {
    try {
      execSync(`lsof -ti:${port} -sTCP:LISTEN`, { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString().trim().split('\n').filter(Boolean)
        .forEach((pid) => { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } });
    } catch { /* nothing listening */ }
  }
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
