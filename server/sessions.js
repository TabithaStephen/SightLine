/**
 * SIGHTLINE — Ephemeral session store (in memory only).
 *
 * A session links one dashboard to one browser tab on an external site.
 * It holds the user's profile and the proposed values. NOTHING here is written
 * to disk, and sessions self-destruct after 30 minutes of inactivity or when
 * the user presses Stop.
 */

import { randomUUID, randomInt } from 'node:crypto';
import { recordSession, touchSession, logActivity } from './db.js';

const TTL_MS = 30 * 60 * 1000;
const sessions = new Map();   // id -> session
const byCode = new Map();     // code -> id

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no look-alikes

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  } while (byCode.has(code));
  return code;
}

export function createSession() {
  const id = randomUUID();
  const code = makeCode();
  const s = {
    id, code,
    createdAt: Date.now(), updatedAt: Date.now(),
    profile: {},             // session-local, never persisted
    fields: [],              // analysed fields with proposed values
    summary: null,
    host: null, pageUrl: null, pageTitle: null,
    status: 'waiting',       // waiting | connected | scanned | approved | filling | filled | stopped
    extensionConnected: false,
    lastFillReport: null,
    canUndo: false,
    currentFieldSid: null,   // which field the user is in, reported by the extension
    commands: [],            // queue consumed by the extension bridge
    seq: 0,
    events: [],              // dashboard-facing event log for this session
  };
  sessions.set(id, s);
  byCode.set(code, id);
  recordSession(id, code);
  return s;
}

export function getSession(id) {
  const s = sessions.get(id);
  if (!s) return null;
  if (Date.now() - s.updatedAt > TTL_MS) { destroySession(id); return null; }
  return s;
}

export function getSessionByCode(code) {
  const id = byCode.get(String(code || '').toUpperCase().trim());
  return id ? getSession(id) : null;
}

/** The most recently active session — powers the extension's one-tap connect. */
export function latestSession() {
  let best = null;
  for (const s of sessions.values()) {
    if (Date.now() - s.updatedAt > TTL_MS) continue;
    if (s.status === 'stopped') continue;
    if (!best || s.updatedAt > best.updatedAt) best = s;
  }
  return best;
}

export function touch(s, patch = {}) {
  if (!s) return;
  s.updatedAt = Date.now();
  Object.assign(s, patch);
  touchSession(s.id, {
    host: s.host, pageTitle: s.pageTitle, status: s.status,
    fieldCount: s.summary?.total, filledCount: s.lastFillReport?.filled?.length,
    blockedCount: s.summary?.sensitive,
  });
}

export function destroySession(id) {
  const s = sessions.get(id);
  if (!s) return;
  byCode.delete(s.code);
  // Explicitly wipe anything personal before releasing the object.
  s.profile = {}; s.fields = []; s.commands = []; s.lastFillReport = null;
  sessions.delete(id);
  touchSession(id, { status: 'stopped' });
}

/** Queue a command for the extension to pick up on its next long-poll. */
export function pushCommand(s, type, payload = {}) {
  s.seq += 1;
  const cmd = { seq: s.seq, type, payload, at: Date.now() };
  s.commands.push(cmd);
  if (s.commands.length > 50) s.commands.shift();
  s.updatedAt = Date.now();
  wake(s);
  return cmd;
}

export function commandsAfter(s, cursor = 0) {
  return s.commands.filter((c) => c.seq > Number(cursor || 0));
}

/** Add a human-readable timeline entry for the dashboard. */
export function addEvent(s, kind, message) {
  s.events.push({ at: Date.now(), kind, message });
  if (s.events.length > 60) s.events.shift();
}

/* ---------- waiters: long-poll + SSE wake-ups ---------- */

const waiters = new Map(); // sessionId -> Set<fn>

export function onWake(s, fn) {
  if (!waiters.has(s.id)) waiters.set(s.id, new Set());
  waiters.get(s.id).add(fn);
  return () => waiters.get(s.id)?.delete(fn);
}

export function wake(s) {
  const set = waiters.get(s.id);
  if (!set) return;
  for (const fn of [...set]) { try { fn(); } catch { /* listener gone */ } }
}

/* ---------- housekeeping ---------- */

setInterval(() => {
  for (const [id, s] of sessions) {
    if (Date.now() - s.updatedAt > TTL_MS) {
      logActivity({ sessionId: id, event: 'session.expired', host: s.host, detail: 'Expired after 30 minutes idle; personal data discarded' });
      destroySession(id);
    }
  }
}, 60_000).unref?.();

export function activeCount() {
  return [...sessions.values()].filter((s) => s.status !== 'stopped').length;
}
