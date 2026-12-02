/**
 * SIGHTLINE — observability.
 *
 * Real instrumentation of real traffic. Every HTTP request this server handles
 * is timed and counted as it happens; nothing here is seeded, sampled from a
 * fixture, or invented. If no one has used Sightline yet, the dashboard says
 * so rather than showing a plausible-looking curve.
 *
 * WHAT IS RECORDED: method, a normalised route (ids replaced with :id), status
 * code, duration, and a timestamp.
 *
 * WHAT IS NEVER RECORDED: request bodies, query strings, headers, cookies,
 * profile values, transcripts, audio, or the API key. A route like
 * /api/sessions/<uuid>/field/<sid> is stored as /api/sessions/:id/field/:sid —
 * the identifiers themselves are dropped, so the metrics cannot be mined for
 * anything about a person.
 *
 * STORAGE: a rolling hour of per-minute buckets and the last few thousand
 * request timings, in memory. A compact per-minute rollup is written to the
 * existing SQLite database so the charts are not empty after a restart.
 */

import { db, logActivity } from './db.js';

const MINUTE = 60_000;
const WINDOW_MINUTES = 60;          // the rolling hour the charts show
const MAX_TIMINGS = 5000;           // recent durations kept for percentiles
const MAX_RECENT = 120;             // recent requests shown in the live log
// A device is "active" if it has checked in this recently. Overridable so the
// expiry behaviour can be tested without a two-minute wait.
const SESSION_IDLE_MS = Number(process.env.SIGHTLINE_ACTIVE_IDLE_MS) || 2 * MINUTE;

/* ------------------------------------------------------------------ *
 * Route normalisation — identifiers must never reach the metrics
 * ------------------------------------------------------------------ */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SID = /^sl-\d+-[a-z0-9]+$/i;
const HEX = /^[0-9a-f]{16,}$/i;
const CODE = /^[A-Z0-9]{6}$/;
const REPLY = /^r\d+-[a-z0-9]+$/i;

function normaliseSegment(seg, prev) {
  if (!seg) return seg;
  if (UUID.test(seg) || HEX.test(seg)) return ':id';
  if (SID.test(seg)) return ':sid';
  if (REPLY.test(seg)) return ':replyId';
  if (prev === 'by-code' && CODE.test(seg)) return ':code';
  if (prev === 'field') return ':sid';
  if (prev === 'reply') return ':replyId';
  if (/^\d+$/.test(seg)) return ':n';
  return seg;
}

/** `/api/sessions/<uuid>/field/<sid>` → `/api/sessions/:id/field/:sid` */
export function normaliseRoute(pathname) {
  const parts = String(pathname || '/').split('?')[0].split('/');
  const out = parts.map((seg, i) => normaliseSegment(seg, parts[i - 1]));
  const route = out.join('/') || '/';
  return route.length > 120 ? `${route.slice(0, 120)}…` : route;
}

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

const state = {
  startedAt: Date.now(),
  total: 0,
  failed: 0,
  buckets: new Map(),      // minute epoch -> { n, errors, sumMs, maxMs }
  timings: [],             // recent durations (ms)
  routes: new Map(),       // route -> { n, errors, sumMs, maxMs, method }
  statuses: new Map(),     // status code -> count
  recent: [],              // the live log
  devices: new Map(),      // device id -> { lastSeen, firstSeen, agent }
  lastError: null,
};

const listeners = new Set();
let dirty = false;

/** Tell every open dashboard that something changed, at most ~4×/second. */
function notify() {
  dirty = true;
}
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  for (const fn of [...listeners]) { try { fn(); } catch { listeners.delete(fn); } }
}, 250).unref?.();

export function onMetrics(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/* ------------------------------------------------------------------ *
 * Persistence — a compact rollup only
 * ------------------------------------------------------------------ */

db.exec(`
  CREATE TABLE IF NOT EXISTS metrics_minutes (
    minute   INTEGER PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0,
    errors   INTEGER NOT NULL DEFAULT 0,
    sum_ms   REAL    NOT NULL DEFAULT 0,
    max_ms   REAL    NOT NULL DEFAULT 0
  );
`);
const qUpsert = db.prepare(`
  INSERT INTO metrics_minutes (minute, requests, errors, sum_ms, max_ms)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(minute) DO UPDATE SET
    requests = excluded.requests, errors = excluded.errors,
    sum_ms = excluded.sum_ms, max_ms = excluded.max_ms
`);
const qLoad = db.prepare('SELECT * FROM metrics_minutes WHERE minute >= ? ORDER BY minute');
const qPrune = db.prepare('DELETE FROM metrics_minutes WHERE minute < ?');

/** Bring back the last hour so a restart does not blank the charts. */
(function restore() {
  try {
    const since = Date.now() - WINDOW_MINUTES * MINUTE;
    for (const row of qLoad.all(since)) {
      state.buckets.set(row.minute, {
        n: row.requests, errors: row.errors, sumMs: row.sum_ms, maxMs: row.max_ms, restored: true,
      });
    }
  } catch { /* an empty chart is better than a failed boot */ }
})();

setInterval(() => {
  try {
    const cutoff = Date.now() - WINDOW_MINUTES * MINUTE;
    for (const [minute, b] of state.buckets) {
      if (minute >= cutoff) qUpsert.run(minute, b.n, b.errors, b.sumMs, b.maxMs);
    }
    qPrune.run(Date.now() - 24 * 60 * MINUTE);
  } catch { /* metrics must never take the server down */ }
}, 15_000).unref?.();

/* ------------------------------------------------------------------ *
 * Recording
 * ------------------------------------------------------------------ */

function bucketFor(ts) {
  const minute = Math.floor(ts / MINUTE) * MINUTE;
  let b = state.buckets.get(minute);
  if (!b) {
    b = { n: 0, errors: 0, sumMs: 0, maxMs: 0 };
    state.buckets.set(minute, b);
    const cutoff = minute - WINDOW_MINUTES * MINUTE;
    for (const k of state.buckets.keys()) if (k < cutoff) state.buckets.delete(k);
  }
  return b;
}

/** A device counts as active only while it keeps saying it is there. */
export function heartbeat(deviceId, agent = '') {
  const id = String(deviceId || '').slice(0, 64);
  if (!id) return;
  const now = Date.now();
  const existing = state.devices.get(id);
  state.devices.set(id, {
    firstSeen: existing?.firstSeen ?? now,
    lastSeen: now,
    // A coarse family only — never the full user-agent string.
    agent: existing?.agent || agentFamily(agent),
  });
  for (const [k, v] of state.devices) if (now - v.lastSeen > SESSION_IDLE_MS * 3) state.devices.delete(k);
  notify();
}

function agentFamily(ua) {
  const s = String(ua || '');
  if (/Electron/i.test(s)) return 'Sightline desktop';
  if (/Edg\//i.test(s)) return 'Edge';
  if (/Chrome\//i.test(s)) return 'Chrome';
  if (/Safari\//i.test(s)) return 'Safari';
  if (/Firefox\//i.test(s)) return 'Firefox';
  return 'Other';
}

export function activeDevices() {
  const now = Date.now();
  return [...state.devices.values()].filter((d) => now - d.lastSeen <= SESSION_IDLE_MS);
}

/**
 * Express middleware. Times the request, records it on finish.
 * Monitoring endpoints are deliberately excluded so the dashboard polling
 * cannot inflate the very numbers it is displaying.
 */
export function instrument() {
  return (req, res, next) => {
    if (req.path.startsWith('/api/metrics')) { res.setHeader('X-Sightline-Unmetered', '1'); return next(); }

    const start = process.hrtime.bigint();
    const at = Date.now();

    res.on('finish', () => {
      try {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const route = normaliseRoute(req.path);
        const status = res.statusCode;
        const failed = status >= 400;

        state.total += 1;
        if (failed) state.failed += 1;

        const b = bucketFor(at);
        b.n += 1; b.sumMs += ms; b.maxMs = Math.max(b.maxMs, ms);
        if (failed) b.errors += 1;

        state.timings.push(ms);
        if (state.timings.length > MAX_TIMINGS) state.timings.splice(0, state.timings.length - MAX_TIMINGS);

        const key = `${req.method} ${route}`;
        const r = state.routes.get(key) || { n: 0, errors: 0, sumMs: 0, maxMs: 0, method: req.method, route };
        r.n += 1; r.sumMs += ms; r.maxMs = Math.max(r.maxMs, ms);
        if (failed) r.errors += 1;
        state.routes.set(key, r);

        state.statuses.set(status, (state.statuses.get(status) || 0) + 1);

        state.recent.unshift({ at, method: req.method, route, status, ms: Math.round(ms * 10) / 10 });
        if (state.recent.length > MAX_RECENT) state.recent.pop();

        if (failed) state.lastError = { at, method: req.method, route, status };
        notify();
      } catch { /* instrumentation must never break a response */ }
    });

    next();
  };
}

/* ------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------ */

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export function summary() {
  const now = Date.now();
  const thisMinute = Math.floor(now / MINUTE) * MINUTE;

  const series = [];
  for (let i = WINDOW_MINUTES - 1; i >= 0; i--) {
    const minute = thisMinute - i * MINUTE;
    const b = state.buckets.get(minute);
    series.push({
      minute,
      requests: b?.n || 0,
      errors: b?.errors || 0,
      avgMs: b && b.n ? Math.round((b.sumMs / b.n) * 10) / 10 : 0,
    });
  }

  const sorted = [...state.timings].sort((a, b) => a - b);
  const live = series.slice(-5).reduce((a, s) => a + s.requests, 0);
  const lastFull = state.buckets.get(thisMinute - MINUTE);

  const routes = [...state.routes.values()]
    .map((r) => ({
      method: r.method, route: r.route, requests: r.n, errors: r.errors,
      avgMs: Math.round((r.sumMs / r.n) * 10) / 10, maxMs: Math.round(r.maxMs * 10) / 10,
    }))
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 14);

  const statuses = [...state.statuses.entries()]
    .map(([code, n]) => ({ code: Number(code), count: n }))
    .sort((a, b) => a.code - b.code);

  const devices = activeDevices();
  const byAgent = {};
  for (const d of devices) byAgent[d.agent] = (byAgent[d.agent] || 0) + 1;

  return {
    now,
    uptimeSec: Math.round((now - state.startedAt) / 1000),
    hasTraffic: state.total > 0,
    totals: {
      requests: state.total,
      failed: state.failed,
      succeeded: state.total - state.failed,
      errorRate: state.total ? Math.round((state.failed / state.total) * 1000) / 10 : 0,
    },
    rate: {
      lastMinute: lastFull?.n ?? 0,
      current: series[series.length - 1]?.requests ?? 0,
      perMinute5: Math.round((live / 5) * 10) / 10,
    },
    latency: {
      avgMs: sorted.length ? Math.round((sorted.reduce((a, b) => a + b, 0) / sorted.length) * 10) / 10 : null,
      p50Ms: percentile(sorted, 50) != null ? Math.round(percentile(sorted, 50) * 10) / 10 : null,
      p95Ms: percentile(sorted, 95) != null ? Math.round(percentile(sorted, 95) * 10) / 10 : null,
      p99Ms: percentile(sorted, 99) != null ? Math.round(percentile(sorted, 99) * 10) / 10 : null,
      maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : null,
      sampled: sorted.length,
    },
    active: {
      devices: devices.length,
      byAgent,
      idleTimeoutSec: SESSION_IDLE_MS / 1000,
    },
    series,
    routes,
    statuses,
    recent: state.recent.slice(0, 40),
    lastError: state.lastError,
  };
}

/** For the tests: start from nothing. Never called by the server itself. */
export function __resetForTests() {
  state.total = 0; state.failed = 0;
  state.buckets.clear(); state.timings.length = 0;
  state.routes.clear(); state.statuses.clear();
  state.recent.length = 0; state.devices.clear();
  state.lastError = null;
  try { db.exec('DELETE FROM metrics_minutes'); } catch { /* ignore */ }
}

export { SESSION_IDLE_MS, WINDOW_MINUTES };
