/**
 * SIGHTLINE — Persistence (SQLite via Node's built-in node:sqlite driver)
 *
 * PRIVACY CONTRACT — this file is deliberately narrow:
 *   What IS persisted:  app preferences, and an activity log of WHAT HAPPENED
 *                       (categories, counts, hostnames, timestamps).
 *   What is NEVER persisted: profile data, field values, anything the user typed.
 *
 * There is no column anywhere in this schema that can hold a filled value.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// SIGHTLINE_DATA_DIR lets a test (or a packaged app) keep its own database.
const DATA_DIR = process.env.SIGHTLINE_DATA_DIR || join(here, '..', 'data');
mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(join(DATA_DIR, 'sightline.sqlite'));

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS preferences (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id           TEXT PRIMARY KEY,
    code         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    host         TEXT,
    page_title   TEXT,
    status       TEXT NOT NULL DEFAULT 'waiting',
    field_count  INTEGER NOT NULL DEFAULT 0,
    filled_count INTEGER NOT NULL DEFAULT 0,
    blocked_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS activity (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    ts         INTEGER NOT NULL,
    event      TEXT NOT NULL,
    host       TEXT,
    category   TEXT,
    count      INTEGER,
    detail     TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity (ts DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions (updated_at DESC);
`);

const DEFAULT_PREFS = {
  speechEnabled: 'true',
  speechRate: '1',
  autoReadSummary: 'true',
  highContrast: 'false',
  reduceMotion: 'false',
  requirePerFieldApproval: 'true',
  highlightFilled: 'true',
  textScale: '1',
  welcomeVoice: 'true',      // play the spoken introduction on launch
  welcomeSeen: 'false',      // has the introduction been heard at least once
};

const qPrefAll = db.prepare('SELECT key, value FROM preferences');
const qPrefSet = db.prepare('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');

export function getPreferences() {
  const out = { ...DEFAULT_PREFS };
  for (const row of qPrefAll.all()) out[row.key] = row.value;
  return out;
}

export function setPreferences(patch = {}) {
  const now = Date.now();
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_PREFS, k)) continue; // allowlist only
    qPrefSet.run(k, String(v), now);
  }
  return getPreferences();
}

const qSessIns = db.prepare('INSERT INTO sessions (id, code, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?)');
const qSessUpd = db.prepare(`UPDATE sessions SET updated_at = ?, host = COALESCE(?, host), page_title = COALESCE(?, page_title),
  status = COALESCE(?, status), field_count = COALESCE(?, field_count), filled_count = COALESCE(?, filled_count),
  blocked_count = COALESCE(?, blocked_count) WHERE id = ?`);
const qSessRecent = db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?');

export function recordSession(id, code) {
  const now = Date.now();
  qSessIns.run(id, code, now, now, 'waiting');
}

export function touchSession(id, patch = {}) {
  qSessUpd.run(Date.now(), patch.host ?? null, patch.pageTitle ?? null, patch.status ?? null,
    patch.fieldCount ?? null, patch.filledCount ?? null, patch.blockedCount ?? null, id);
}

export function recentSessions(limit = 10) {
  return qSessRecent.all(Math.min(Number(limit) || 10, 50));
}

const qActIns = db.prepare('INSERT INTO activity (session_id, ts, event, host, category, count, detail) VALUES (?, ?, ?, ?, ?, ?, ?)');
const qActRecent = db.prepare('SELECT * FROM activity ORDER BY ts DESC LIMIT ?');
const qActClear = db.prepare('DELETE FROM activity');

/** Log an event. `detail` is a short non-sensitive descriptor — never a field value. */
export function logActivity({ sessionId = null, event, host = null, category = null, count = null, detail = null }) {
  qActIns.run(sessionId, Date.now(), String(event).slice(0, 48), host ? String(host).slice(0, 120) : null,
    category ? String(category).slice(0, 48) : null,
    Number.isFinite(count) ? Math.trunc(count) : null,
    detail ? String(detail).slice(0, 200) : null);
}

export function recentActivity(limit = 40) {
  return qActRecent.all(Math.min(Number(limit) || 40, 200));
}

export function clearActivity() {
  qActClear.run();
  logActivity({ event: 'history.cleared', detail: 'User cleared activity history' });
}

export function stats() {
  const s = db.prepare('SELECT COUNT(*) n FROM sessions').get();
  const f = db.prepare("SELECT COALESCE(SUM(filled_count),0) n FROM sessions").get();
  const b = db.prepare("SELECT COALESCE(SUM(blocked_count),0) n FROM sessions").get();
  const a = db.prepare('SELECT COUNT(*) n FROM activity').get();
  return { sessions: s.n, fieldsFilled: f.n, fieldsProtected: b.n, events: a.n };
}
