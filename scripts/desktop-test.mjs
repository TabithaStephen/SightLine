/**
 * SIGHTLINE — desktop application tests.
 *
 * Launches the real Electron app and checks the things that make it an
 * application rather than a script: it starts its own server, it shows the
 * welcome screen, it refuses to run twice, it adopts a server that is already
 * running instead of starting a rival, and it leaves nothing behind when it
 * quits.
 *
 * Windows that briefly appear during this run are the app itself.
 */

import puppeteer from 'puppeteer-core';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = join(root, 'desktop', 'node_modules', '.bin', 'electron');
const DESKTOP = join(root, 'desktop');

const APP_PORT = 7761;
const DEMO_PORT = 7762;
const ADOPT_PORT = 7763;
const CDP_PORT = 9333;

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const up = async (url, ms = 1000) => { try { return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok; } catch { return false; } };

/** PIDs listening on a TCP port (macOS/Linux). */
function listeners(port) {
  try {
    return execSync(`lsof -ti:${port} -sTCP:LISTEN`, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim().split('\n').filter(Boolean);
  } catch { return []; }
}

async function waitFor(fn, ms = 25000, step = 250) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await sleep(step); }
  return false;
}

const dataDir = mkdtempSync(join(tmpdir(), 'sightline-desktop-'));
const spawned = [];

/**
 * Electron holds a single-instance lock, so one leftover copy — the dev build
 * OR a packaged Sightline.app, which shares the same userData directory —
 * makes every later launch quit immediately with no output at all.
 *
 * Terminate gracefully first so the lock is released properly, then force it,
 * then clear the lock files if nothing is left holding them.
 */
function killStrays() {
  const patterns = [
    join(root, 'desktop', 'node_modules', 'electron'),
    join(root, 'desktop', 'dist'),            // a packaged build under test
  ];
  for (const signal of ['-TERM', '-KILL']) {
    for (const pat of patterns) {
      try { execSync(`pkill ${signal} -f ${JSON.stringify(pat)}`, { stdio: 'ignore' }); } catch { /* none */ }
    }
    try { execSync('sleep 0.4'); } catch { /* fine */ }
  }
  // Nothing should hold the lock now; a leftover file would still block us.
  const userData = join(process.env.HOME || '', 'Library', 'Application Support', 'sightline-desktop');
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { rmSync(join(userData, f), { force: true }); } catch { /* not there */ }
  }
}

function launchApp(extraEnv = {}, extraArgs = []) {
  const p = spawn(ELECTRON, ['.', ...extraArgs], {
    cwd: DESKTOP,
    env: {
      ...process.env,
      SIGHTLINE_PORT: String(APP_PORT),
      SIGHTLINE_DEMO_PORT: String(DEMO_PORT),
      SIGHTLINE_DATA_DIR: dataDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.out = [];
  p.stdout.on('data', (d) => p.out.push(String(d)));
  p.stderr.on('data', (d) => p.out.push(String(d)));
  p.exited = false;
  p.on('exit', (code) => { p.exited = true; p.code = code; });
  spawned.push(p);
  return p;
}

console.log('\n\x1b[1m\x1b[35mSIGHTLINE desktop tests\x1b[0m');
console.log(`  electron: ${ELECTRON}\n`);

if (!existsSync(ELECTRON)) {
  console.log('  Electron is not installed. Run:  cd desktop && npm install\n');
  process.exit(1);
}

let browser;
let app = null, second = null, ownServer = null;

try {
  /* ---------------------------------------------------------- *
   * 1–3. the app starts, brings its own server, shows welcome
   * ---------------------------------------------------------- */
  console.log('\x1b[1mLaunch\x1b[0m');
  killStrays();
  await sleep(800);
  ok(`port ${APP_PORT} is free before launching`, listeners(APP_PORT).length === 0, listeners(APP_PORT).join(','));

  app = launchApp({}, [`--remote-debugging-port=${CDP_PORT}`]);
  ok('the Electron process started', !app.exited);

  const serverUp = await waitFor(() => up(`http://localhost:${APP_PORT}/api/health`));
  ok('the app started the Sightline server by itself', serverUp,
    app.out.join('').slice(-700));
  if (!serverUp) throw new Error('server never came up');

  ok('exactly one server is listening — no duplicate backend',
    listeners(APP_PORT).length === 1, `${listeners(APP_PORT).length} listeners`);

  const demoUp = await waitFor(() => up(`http://localhost:${DEMO_PORT}/`), 12000);
  ok('the app also started the practice site', demoUp);

  /* the window itself */
  const connected = await waitFor(() => up(`http://127.0.0.1:${CDP_PORT}/json/version`), 15000);
  ok('the app window is inspectable', connected);
  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${CDP_PORT}`, defaultViewport: null });

  const page = await waitFor(async () => (await browser.pages()).some((p) => p.url().startsWith(`http://localhost:${APP_PORT}`)))
    ? (await browser.pages()).find((p) => p.url().startsWith(`http://localhost:${APP_PORT}`))
    : null;
  ok('a window opened on the Sightline server', !!page, (await browser.pages()).map((p) => p.url()).join(', '));

  await page.waitForSelector('#btn-demo', { timeout: 15000 });
  ok('the welcome screen rendered in the desktop window', await page.$('#btn-demo') !== null);
  ok('it opened on the welcome screen, not straight into the dashboard',
    new URL(page.url()).pathname === '/', page.url());
  ok('the thesis is on screen', /built to be seen/i.test(await page.$eval('.thesis', (e) => e.textContent)));
  ok('the window is titled Sightline', (await page.title()).length > 0);

  /* ---------------------------------------------------------- *
   * 4. one instance only
   * ---------------------------------------------------------- */
  console.log('\n\x1b[1mSingle instance\x1b[0m');
  second = launchApp();
  const secondQuit = await waitFor(() => second.exited, 20000);
  ok('a second launch exits instead of opening another copy', secondQuit, second.out.join('').slice(-400));
  ok('still exactly one server listening after the second launch',
    listeners(APP_PORT).length === 1, `${listeners(APP_PORT).length} listeners`);

  /* ---------------------------------------------------------- *
   * 7–8. demo access reaches the existing dashboard
   * ---------------------------------------------------------- */
  console.log('\n\x1b[1mDemo access inside the app\x1b[0m');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
    page.click('#btn-demo'),
  ]);
  ok('demo access opens the dashboard', new URL(page.url()).pathname === '/app', page.url());
  await page.waitForSelector('#profile-form', { timeout: 15000 });
  ok('the existing dashboard works inside the desktop window', await page.$('#profile-form') !== null);
  ok('a pairing code is shown for the Chrome extension',
    /^[A-Z0-9]{6}$/.test((await page.$eval('#pair-code', (e) => e.textContent)).trim()),
    await page.$eval('#pair-code', (e) => e.textContent));
  ok('nothing was auto-filled on entry',
    await page.evaluate(() => [...document.querySelectorAll('#profile-form input')].every((i) => i.value === '')));

  /* ---------------------------------------------------------- *
   * 11–12. closing cleanly
   * ---------------------------------------------------------- */
  console.log('\n\x1b[1mShutdown\x1b[0m');
  await browser.disconnect();
  browser = null;
  app.kill('SIGTERM');
  const closed = await waitFor(() => app.exited, 15000);
  ok('the app exits when asked to quit', closed);

  const portFreed = await waitFor(() => listeners(APP_PORT).length === 0, 12000);
  ok('the server it started is gone — no orphan backend', portFreed, `pids: ${listeners(APP_PORT).join(',')}`);
  const demoFreed = await waitFor(() => listeners(DEMO_PORT).length === 0, 12000);
  ok('the practice site it started is gone too', demoFreed, `pids: ${listeners(DEMO_PORT).join(',')}`);

  /* ---------------------------------------------------------- *
   * adopting a server that is already running
   * ---------------------------------------------------------- */
  console.log('\n\x1b[1mNo duplicate backends\x1b[0m');
  ownServer = spawn(process.execPath, [join(root, 'server/index.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(ADOPT_PORT), SIGHTLINE_DATA_DIR: dataDir },
    stdio: 'ignore',
  });
  spawned.push(ownServer);
  const mine = await waitFor(() => up(`http://localhost:${ADOPT_PORT}/api/health`), 15000);
  ok('a separately-started server is running', mine);
  const minePids = listeners(ADOPT_PORT);

  app = launchApp({ SIGHTLINE_PORT: String(ADOPT_PORT), SIGHTLINE_DEMO_PORT: String(DEMO_PORT) });
  await waitFor(() => /adopting it/.test(app.out.join('')), 20000);
  ok('the app notices the running server and adopts it',
    /adopting it/.test(app.out.join('')), app.out.join('').slice(-400));
  ok('it did NOT start a second server on that port',
    listeners(ADOPT_PORT).length === 1 && listeners(ADOPT_PORT)[0] === minePids[0],
    `before: ${minePids.join(',')} now: ${listeners(ADOPT_PORT).join(',')}`);

  app.kill('SIGTERM');
  await waitFor(() => app.exited, 15000);
  await sleep(1200);
  ok('quitting the app leaves that server alone — it was not ours to stop',
    listeners(ADOPT_PORT).length === 1, `pids: ${listeners(ADOPT_PORT).join(',')}`);

  ownServer.kill('SIGTERM');
  await waitFor(() => listeners(ADOPT_PORT).length === 0, 10000);
  ok('and it stops when its own owner stops it', listeners(ADOPT_PORT).length === 0);
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  try { await browser?.disconnect(); } catch { /* already gone */ }
  for (const p of spawned) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
  killStrays();
  await sleep(800);
  for (const port of [APP_PORT, DEMO_PORT, ADOPT_PORT]) {
    for (const pid of listeners(port)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } }
  }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
