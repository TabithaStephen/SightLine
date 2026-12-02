/**
 * SIGHTLINE — observability tests.
 *
 * Everything here is driven by making real HTTP requests to a real server and
 * then asking the metrics what they saw. Nothing is injected into the metrics
 * directly, because that would test the test rather than the instrumentation.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 7756;
const BASE = `http://127.0.0.1:${PORT}`;
const IDLE_MS = 2500;                 // short, so expiry is testable

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dataDir = mkdtempSync(join(tmpdir(), 'sightline-obs-'));
const app = spawn(process.execPath, [join(root, 'server/index.js')], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    SIGHTLINE_DATA_DIR: dataDir,
    SIGHTLINE_ENV_FILE: join(dataDir, 'no-such.env'),
    SIGHTLINE_ACTIVE_IDLE_MS: String(IDLE_MS),
    ELEVENLABS_API_KEY: '', ELEVENLABS_VOICE_ID: '', ELEVENLABS_MODEL_ID: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const log = [];
app.stdout.on('data', (d) => log.push(String(d)));
app.stderr.on('data', (d) => log.push(String(d)));

const get = async (p, o = {}) => {
  const r = await fetch(BASE + p, { headers: { 'Content-Type': 'application/json' }, ...o });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, headers: r.headers, body: ct.includes('json') ? await r.json().catch(() => ({})) : await r.text() };
};
const metrics = async () => (await get('/api/metrics/summary')).body;

for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* waiting */ } await sleep(200); }

console.log('\n\x1b[1m\x1b[35mSIGHTLINE observability tests\x1b[0m');
console.log(`  a real server on :${PORT}, instrumented in-process\n`);

try {
  /* ================= instrumentation ================= */
  console.log('\x1b[1mRequest instrumentation\x1b[0m');
  const before = await metrics();
  const N = 12;
  for (let i = 0; i < N; i++) await get('/api/health');
  const after = await metrics();

  ok(`${N} real requests were counted`, after.totals.requests - before.totals.requests === N,
    `${before.totals.requests} → ${after.totals.requests}`);
  ok('the route appears in the endpoint breakdown',
    after.routes.some((r) => r.route === '/api/health' && r.method === 'GET'));
  ok('the method is recorded', after.routes.find((r) => r.route === '/api/health')?.method === 'GET');
  ok('200s are recorded in the status distribution',
    (after.statuses.find((s) => s.code === 200)?.count || 0) >= N);
  ok('the live log lists the most recent request first',
    after.recent[0]?.route === '/api/health' && after.recent[0]?.status === 200, JSON.stringify(after.recent[0]));
  ok('a duration was measured for each request', after.recent.slice(0, N).every((r) => typeof r.ms === 'number' && r.ms >= 0));
  ok('hasTraffic reflects reality rather than a default', after.hasTraffic === true);

  /* ================= self-exclusion ================= */
  console.log('\n\x1b[1mMonitoring does not count itself\x1b[0m');
  const m1 = await metrics();
  for (let i = 0; i < 8; i++) { await metrics(); await get('/api/metrics/heartbeat', { method: 'POST', body: JSON.stringify({ deviceId: 'x' }) }); }
  const m2 = await metrics();
  ok('polling the metrics adds no requests to the totals', m2.totals.requests === m1.totals.requests,
    `${m1.totals.requests} → ${m2.totals.requests}`);
  ok('no /api/metrics route ever appears in the breakdown',
    !m2.routes.some((r) => r.route.startsWith('/api/metrics')), JSON.stringify(m2.routes.map((r) => r.route)));
  ok('the exclusion is advertised on the response',
    (await get('/api/metrics/summary')).headers.get('x-sightline-unmetered') === '1');

  /* ================= errors ================= */
  console.log('\n\x1b[1mError monitoring\x1b[0m');
  const e0 = await metrics();
  const notFound = await get('/api/definitely-not-a-route');
  ok('a 404 is recorded as a failure', notFound.status === 404);
  const boom = await get('/api/dev/boom', { method: 'POST' });
  ok('the test endpoint produces a REAL 500, not a fabricated one', boom.status === 500, String(boom.status));
  ok('the 500 response carries no stack trace or internal detail',
    !JSON.stringify(boom.body).toLowerCase().includes('error:') && !JSON.stringify(boom.body).includes('at '),
    JSON.stringify(boom.body));

  const e1 = await metrics();
  ok('both failures were counted', e1.totals.failed - e0.totals.failed === 2,
    `${e0.totals.failed} → ${e1.totals.failed}`);
  ok('the error rate is failed ÷ total, as a percentage',
    Math.abs(e1.totals.errorRate - (e1.totals.failed / e1.totals.requests) * 100) < 0.11,
    `reported ${e1.totals.errorRate}, computed ${((e1.totals.failed / e1.totals.requests) * 100).toFixed(2)}`);
  ok('succeeded + failed equals the total', e1.totals.succeeded + e1.totals.failed === e1.totals.requests);
  ok('404 and 500 both appear in the status breakdown',
    e1.statuses.some((s) => s.code === 404) && e1.statuses.some((s) => s.code === 500),
    JSON.stringify(e1.statuses));
  ok('errors are attributed to the endpoint that failed',
    e1.routes.find((r) => r.route === '/api/dev/boom')?.errors === 1);
  ok('the most recent failure is remembered', e1.lastError?.status === 500 && e1.lastError?.route === '/api/dev/boom');

  /* ================= latency ================= */
  console.log('\n\x1b[1mLatency\x1b[0m');
  for (let i = 0; i < 3; i++) await get('/api/dev/slow');
  const l = (await metrics()).latency;
  ok('an average is reported', typeof l.avgMs === 'number' && l.avgMs > 0, String(l.avgMs));
  ok('a P95 is reported', typeof l.p95Ms === 'number' && l.p95Ms > 0, String(l.p95Ms));
  ok('P50 ≤ P95 ≤ P99 ≤ max', l.p50Ms <= l.p95Ms && l.p95Ms <= l.p99Ms && l.p99Ms <= l.maxMs,
    JSON.stringify(l));
  ok('the deliberately slow endpoint pushes P95 above 400ms', l.p95Ms > 400, `p95=${l.p95Ms}ms`);
  ok('the average stays well below P95 (the fast requests dominate)', l.avgMs < l.p95Ms, JSON.stringify(l));
  ok('per-endpoint latency is reported',
    (await metrics()).routes.find((r) => r.route === '/api/dev/slow')?.avgMs > 400);
  ok('the sample size is stated', l.sampled > 0);

  /* ================= active devices ================= */
  console.log('\n\x1b[1mActive devices\x1b[0m');
  // The self-exclusion section above sent a heartbeat; let it expire so this
  // section starts from a known-empty state.
  console.log(`      letting earlier heartbeats expire (${IDLE_MS + 700}ms)…`);
  await sleep(IDLE_MS + 700);
  const a0 = await metrics();
  ok('nothing is active before anyone checks in', a0.active.devices === 0, String(a0.active.devices));

  for (const id of ['dev-a', 'dev-b', 'dev-c']) {
    await get('/api/metrics/heartbeat', { method: 'POST', body: JSON.stringify({ deviceId: id }) });
  }
  const a1 = await metrics();
  ok('three devices that checked in are counted once each', a1.active.devices === 3, String(a1.active.devices));

  // Page views alone must NOT make a device active.
  for (let i = 0; i < 6; i++) await get('/app');
  ok('loading pages does not invent active users', (await metrics()).active.devices === 3);

  // Repeated heartbeats from one device stay one device.
  for (let i = 0; i < 4; i++) await get('/api/metrics/heartbeat', { method: 'POST', body: JSON.stringify({ deviceId: 'dev-a' }) });
  ok('a device checking in repeatedly is still one device', (await metrics()).active.devices === 3);

  console.log(`      waiting ${IDLE_MS + 700}ms for the idle timeout…`);
  await get('/api/metrics/heartbeat', { method: 'POST', body: JSON.stringify({ deviceId: 'dev-a' }) });
  await sleep(IDLE_MS + 700);
  const a2 = await metrics();
  ok('devices that stopped checking in expire', a2.active.devices === 0, String(a2.active.devices));

  await get('/api/metrics/heartbeat', { method: 'POST', body: JSON.stringify({ deviceId: 'dev-a' }) });
  ok('a device that returns is active again', (await metrics()).active.devices === 1);
  ok('the idle timeout is stated, not hidden', (await metrics()).active.idleTimeoutSec === IDLE_MS / 1000);

  /* ================= rolling window ================= */
  console.log('\n\x1b[1mTime series\x1b[0m');
  const s = await metrics();
  ok('the series covers a rolling 60 minutes', s.series.length === 60, String(s.series.length));
  ok('each point carries requests, errors and an average',
    s.series.every((p) => 'requests' in p && 'errors' in p && 'avgMs' in p && 'minute' in p));
  ok('the sum of the series matches the requests made in this window',
    s.series.reduce((a, p) => a + p.requests, 0) === s.totals.requests,
    `series ${s.series.reduce((a, p) => a + p.requests, 0)} vs total ${s.totals.requests}`);
  ok('quiet minutes are zero, not omitted or interpolated',
    s.series.filter((p) => p.requests === 0).length > 0 && s.series.every((p) => p.requests >= 0));

  /* ================= live updates ================= */
  console.log('\n\x1b[1mLive updates\x1b[0m');
  const frames = [];
  const ac = new AbortController();
  const streamed = (async () => {
    const res = await fetch(`${BASE}/api/metrics/stream`, { signal: ac.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (frames.length < 3) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find((x) => x.startsWith('data: '));
        if (line) { try { frames.push(JSON.parse(line.slice(6))); } catch { /* ignore */ } }
      }
    }
  })();

  await sleep(400);
  ok('the stream sends the current state immediately', frames.length >= 1, `${frames.length} frames`);
  const firstTotal = frames[0]?.totals.requests;

  for (let i = 0; i < 4; i++) await get('/api/health');
  await sleep(900);
  ok('a new frame is pushed when real traffic arrives', frames.length >= 2, `${frames.length} frames`);
  ok('the pushed frame reflects the new requests',
    frames[frames.length - 1]?.totals.requests > firstTotal,
    `${firstTotal} → ${frames[frames.length - 1]?.totals.requests}`);
  ac.abort();
  await streamed.catch(() => {});

  /* ================= privacy ================= */
  console.log('\n\x1b[1mWhat must never be recorded\x1b[0m');
  const sess = (await get('/api/sessions', { method: 'POST' })).body;
  await get(`/api/sessions/${sess.id}/profile`, {
    method: 'PUT',
    body: JSON.stringify({ fullName: 'Tabitha Stephen', email: 'tabitha@example.com', phone: '+919876543210' }),
  });
  await get(`/api/sessions/by-code/${sess.code}`);
  await get(`/api/sessions/${sess.id}?secret=hunter2&token=abc123`);

  const dump = JSON.stringify(await metrics());
  for (const [what, needle] of [
    ['the session id', sess.id],
    ['the pairing code', sess.code],
    ['a name from the profile', 'Tabitha'],
    ['an email from the profile', 'tabitha@example.com'],
    ['a phone number', '9876543210'],
    ['a query-string secret', 'hunter2'],
    ['a query-string token', 'abc123'],
  ]) {
    ok(`metrics contain no ${what}`, !dump.includes(needle));
  }
  ok('identifiers are replaced with placeholders in routes',
    dump.includes('/api/sessions/:id') && dump.includes('/api/sessions/by-code/:code'),
    JSON.stringify((await metrics()).routes.map((r) => r.route).filter((r) => r.includes('session'))));
  ok('no request body is kept anywhere in the metrics', !dump.includes('fullName'));
  ok('the server log never printed the profile', !log.join('').includes('Tabitha'));

  /* ================= production safety ================= */
  console.log('\n\x1b[1mThe test-error endpoint is development only\x1b[0m');
  const prodDir = mkdtempSync(join(tmpdir(), 'sightline-prod-'));
  const prod = spawn(process.execPath, [join(root, 'server/index.js')], {
    cwd: root,
    env: { ...process.env, PORT: '7757', NODE_ENV: 'production', SIGHTLINE_DATA_DIR: prodDir,
           SIGHTLINE_ENV_FILE: join(prodDir, 'none.env'), ELEVENLABS_API_KEY: '' },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch('http://127.0.0.1:7757/api/health')).ok) break; } catch { /* waiting */ } await sleep(200); }
    const pb = await fetch('http://127.0.0.1:7757/api/dev/boom', { method: 'POST' });
    ok('/api/dev/boom does not exist in production', pb.status === 404, String(pb.status));
    const ps = await fetch('http://127.0.0.1:7757/api/dev/slow');
    ok('/api/dev/slow does not exist in production', ps.status === 404, String(ps.status));
    const pe = await (await fetch('http://127.0.0.1:7757/api/dev/enabled')).json();
    ok('the page is told the tools are off', pe.devTools === false);
  } finally {
    prod.kill();
    try { rmSync(prodDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  app.kill();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
