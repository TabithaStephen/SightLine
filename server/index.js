/**
 * SIGHTLINE — API server
 *
 * Serves the dashboard and brokers every exchange between the dashboard and the
 * Chrome extension running on an external website.
 *
 * Trust model: the extension speaks for an untrusted webpage. Everything it
 * sends is treated as data, size-capped and schema-checked. A webpage can never
 * cause a fill — only the dashboard, after an explicit human approval, can.
 */

import express from 'express';
import { loadEnv } from './env.js';

loadEnv(); // reads .env before anything looks at process.env
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseFields, spokenSummary, normaliseProfile, SAFETY_INFO } from './fields.js';
import {
  voiceStatus, synthesise, cachedAudio, verifyConnection, voiceName,
  registerReply, replyText, PHRASES,
} from './voice.js';
import { transcribe, sttStatus } from './stt.js';
import { respond, EXAMPLES } from './assistant.js';
import { instrument, summary, onMetrics, heartbeat, normaliseRoute } from './metrics.js';
import { getPreferences, setPreferences, recentActivity, clearActivity, logActivity, recentSessions, stats } from './db.js';
import {
  createSession, getSession, getSessionByCode, latestSession, touch, destroySession,
  pushCommand, commandsAfter, addEvent, onWake, activeCount,
} from './sessions.js';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4517;
const app = express();

// First in the chain: every request this server handles gets timed, including
// static files and 404s. /api/metrics/* excludes itself — see metrics.js.
app.use(instrument());

app.use(express.json({ limit: '1mb' }));
// Microphone audio arrives as raw bytes on one route; this avoids pulling in
// a multipart parser just to hand the bytes straight to ElevenLabs.
app.use('/api/voice/listen', express.raw({ type: () => true, limit: '10mb' }));
app.disable('x-powered-by');

/* The extension's origin is chrome-extension://… and the demo site is a
 * different port, so the bridge endpoints need permissive CORS. The server
 * only ever binds to localhost. */
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const str = (v, max = 300) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const hostOf = (url) => { try { return new URL(url).host; } catch { return null; } };

function session(req, res) {
  const s = getSession(req.params.id);
  if (!s) { res.status(404).json({ error: 'session_not_found', message: 'That session has ended or expired.' }); return null; }
  return s;
}

/** The view of a session we are willing to hand out. */
function publicView(s) {
  return {
    id: s.id, code: s.code, status: s.status,
    host: s.host, pageUrl: s.pageUrl, pageTitle: s.pageTitle,
    extensionConnected: s.extensionConnected,
    hasProfile: Object.keys(s.profile).length > 0,
    profileFieldCount: Object.keys(s.profile).length,
    fields: s.fields, summary: s.summary,
    spoken: s.summary ? spokenSummary(s.summary, s.host) : null,
    lastFillReport: s.lastFillReport, canUndo: s.canUndo,
    currentFieldSid: s.currentFieldSid ?? null,
    events: s.events, seq: s.seq,
    updatedAt: s.updatedAt,
  };
}

/* ================================================================== *
 *  Health & meta
 * ================================================================== */

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'sightline', version: '0.1.0', activeSessions: activeCount(), uptime: Math.round(process.uptime()) });
});

app.get('/api/safety', (_req, res) => res.json(SAFETY_INFO));
app.get('/api/stats', (_req, res) => res.json({ ...stats(), activeSessions: activeCount() }));

app.get('/api/preferences', (_req, res) => res.json(getPreferences()));
app.patch('/api/preferences', (req, res) => {
  const prefs = setPreferences(req.body || {});
  logActivity({ event: 'preferences.updated', detail: Object.keys(req.body || {}).join(',') });
  res.json(prefs);
});

app.get('/api/activity', (_req, res) => res.json({ activity: recentActivity(40), sessions: recentSessions(8) }));
app.delete('/api/activity', (_req, res) => { clearActivity(); res.json({ ok: true, activity: recentActivity(40) }); });

/* ================================================================== *
 *  Sessions (dashboard side)
 * ================================================================== */

app.post('/api/sessions', (_req, res) => {
  const s = createSession();
  addEvent(s, 'session', 'Session created. Waiting for the Sightline extension to connect.');
  logActivity({ sessionId: s.id, event: 'session.created' });
  res.status(201).json(publicView(s));
});

app.get('/api/sessions/latest', (_req, res) => {
  const s = latestSession();
  if (!s) return res.status(404).json({ error: 'no_session', message: 'No active Sightline session. Open the dashboard first.' });
  res.json({ id: s.id, code: s.code, status: s.status });
});

app.get('/api/sessions/by-code/:code', (req, res) => {
  const s = getSessionByCode(req.params.code);
  if (!s) return res.status(404).json({ error: 'bad_code', message: 'That pairing code is not valid.' });
  res.json({ id: s.id, code: s.code, status: s.status });
});

app.get('/api/sessions/:id', (req, res) => {
  const s = session(req, res); if (!s) return;
  res.json(publicView(s));
});

/** The profile lives here only for the life of the session, in memory. */
app.put('/api/sessions/:id/profile', (req, res) => {
  const s = session(req, res); if (!s) return;
  const ALLOWED = ['fullName', 'firstName', 'middleName', 'lastName', 'email', 'phone',
    'addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'country',
    'dateOfBirth', 'gender', 'pronouns', 'company', 'jobTitle', 'yearsExperience',
    'website', 'linkedin', 'github', 'summary', 'howHeard'];

  const incoming = {};
  for (const k of ALLOWED) if (req.body?.[k] != null) incoming[k] = str(req.body[k], k === 'summary' ? 2000 : 200);
  s.profile = normaliseProfile(incoming);

  // Re-analyse any fields we already know about, against the new profile.
  if (s.fields.length && s.rawFields) {
    const { fields, summary } = analyseFields(s.rawFields, s.profile);
    s.fields = fields; s.summary = summary;
  }
  touch(s);
  addEvent(s, 'profile', `Profile updated — ${Object.keys(s.profile).length} details held in memory for this session only.`);
  logActivity({ sessionId: s.id, event: 'profile.updated', count: Object.keys(s.profile).length, detail: 'Keys only; values never stored' });
  res.json(publicView(s));
});

/** Approve or unapprove individual proposed values. */
app.post('/api/sessions/:id/approve', (req, res) => {
  const s = session(req, res); if (!s) return;
  const sids = Array.isArray(req.body?.sids) ? req.body.sids.map((x) => str(x, 64)) : [];
  const approved = req.body?.approved !== false;
  let n = 0;
  for (const f of s.fields) {
    if (!sids.includes(f.sid)) continue;
    if (!f.fillable) continue;              // blocked/sensitive fields can never be approved
    f.approved = approved; n++;
  }
  touch(s);
  addEvent(s, 'approval', `${approved ? 'Approved' : 'Unapproved'} ${n} field${n === 1 ? '' : 's'}.`);
  res.json(publicView(s));
});

/** Let the user edit a proposed value before approving it. */
app.patch('/api/sessions/:id/field/:sid', (req, res) => {
  const s = session(req, res); if (!s) return;
  const f = s.fields.find((x) => x.sid === req.params.sid);
  if (!f) return res.status(404).json({ error: 'field_not_found' });
  if (f.sensitive) return res.status(403).json({ error: 'protected', message: 'Sightline will not handle a value for a sensitive field.' });
  if (typeof req.body?.value === 'string') {
    f.value = str(req.body.value, 2000);
    f.status = f.value ? 'proposed' : 'missing';
    f.fillable = !!f.value;
    f.note = f.value ? 'Edited by you' : 'Left empty';
    if (!f.value) f.approved = false;
  }
  touch(s);
  res.json(publicView(s));
});

/** THE GATE: the only way a fill can ever begin. */
app.post('/api/sessions/:id/fill', (req, res) => {
  const s = session(req, res); if (!s) return;
  if (!s.extensionConnected) return res.status(409).json({ error: 'no_extension', message: 'The Sightline extension is not connected to a page.' });

  const plan = s.fields
    .filter((f) => f.approved && f.fillable && !f.sensitive)
    .map((f) => ({ sid: f.sid, value: f.value, tag: f.tag, type: f.type, name: f.name, categoryId: f.categoryId }));

  if (!plan.length) return res.status(400).json({ error: 'nothing_approved', message: 'Approve at least one field before filling.' });

  pushCommand(s, 'fill', { plan, highlight: getPreferences().highlightFilled !== 'false' });
  touch(s, { status: 'filling' });
  addEvent(s, 'fill', `Filling ${plan.length} approved field${plan.length === 1 ? '' : 's'} on ${s.host}.`);
  logActivity({ sessionId: s.id, event: 'fill.requested', host: s.host, count: plan.length, detail: plan.map((p) => p.categoryId || 'other').join(',') });
  res.json({ ok: true, requested: plan.length, ...publicView(s) });
});

app.post('/api/sessions/:id/undo', (req, res) => {
  const s = session(req, res); if (!s) return;
  pushCommand(s, 'undo', {});
  addEvent(s, 'undo', 'Undo requested — restoring the page to how it was.');
  logActivity({ sessionId: s.id, event: 'fill.undo', host: s.host });
  res.json({ ok: true, ...publicView(s) });
});

/** Draw the user's attention to a field on the page. Reads nothing. */
app.post('/api/sessions/:id/highlight', (req, res) => {
  const s = session(req, res); if (!s) return;
  const sid = str(req.body?.sid, 64);
  if (!s.fields.some((f) => f.sid === sid)) return res.status(404).json({ error: 'field_not_found' });
  pushCommand(s, 'highlight', { sid, focus: req.body?.focus !== false });
  s.currentFieldSid = sid;
  res.json({ ok: true });
});

app.post('/api/sessions/:id/rescan', (req, res) => {
  const s = session(req, res); if (!s) return;
  pushCommand(s, 'rescan', {});
  addEvent(s, 'scan', 'Re-scanning the page for form fields.');
  res.json({ ok: true, ...publicView(s) });
});

app.post('/api/sessions/:id/stop', (req, res) => {
  const s = session(req, res); if (!s) return;
  pushCommand(s, 'stop', {});
  addEvent(s, 'stop', 'Stopped by the user. All personal data discarded.');
  logActivity({ sessionId: s.id, event: 'session.stopped', host: s.host, detail: 'User pressed Stop' });
  const view = publicView(s);
  touch(s, { status: 'stopped' });
  setTimeout(() => destroySession(s.id), 1500); // give the extension a beat to collect `stop`
  res.json({ ok: true, ...view, status: 'stopped' });
});

/* ================================================================== *
 *  Live updates to the dashboard (Server-Sent Events)
 * ================================================================== */

app.get('/api/sessions/:id/stream', (req, res) => {
  const s = getSession(req.params.id);
  if (!s) return res.status(404).end();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = () => {
    const live = getSession(req.params.id);
    if (!live) { res.write('event: ended\ndata: {}\n\n'); return res.end(); }
    res.write(`data: ${JSON.stringify(publicView(live))}\n\n`);
  };
  send();
  const off = onWake(s, send);
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => { clearInterval(ping); off(); });
});

/* ================================================================== *
 *  BRIDGE — the Chrome extension's endpoints
 * ================================================================== */

app.post('/api/bridge/hello', (req, res) => {
  const s = getSession(str(req.body?.sessionId, 64)) || getSessionByCode(str(req.body?.code, 8));
  if (!s) return res.status(404).json({ error: 'session_not_found', message: 'No matching Sightline session.' });

  const pageUrl = str(req.body?.pageUrl, 500);
  touch(s, {
    extensionConnected: true,
    pageUrl, host: hostOf(pageUrl) || s.host,
    pageTitle: str(req.body?.pageTitle, 200),
    status: s.status === 'waiting' ? 'connected' : s.status,
  });
  addEvent(s, 'connect', `Extension connected to ${s.host || 'a page'}.`);
  logActivity({ sessionId: s.id, event: 'extension.connected', host: s.host });
  res.json({ ok: true, sessionId: s.id, code: s.code, status: s.status, hasProfile: Object.keys(s.profile).length > 0 });
});

/** The extension reports the fields it found. We analyse and explain them. */
app.post('/api/bridge/fields', (req, res) => {
  const s = getSession(str(req.body?.sessionId, 64));
  if (!s) return res.status(404).json({ error: 'session_not_found' });

  const raw = Array.isArray(req.body?.fields) ? req.body.fields.slice(0, 300) : [];
  s.rawFields = raw;
  const { fields, summary } = analyseFields(raw, s.profile);
  s.fields = fields; s.summary = summary;

  const pageUrl = str(req.body?.pageUrl, 500);
  touch(s, {
    extensionConnected: true, status: 'scanned',
    pageUrl: pageUrl || s.pageUrl, host: hostOf(pageUrl) || s.host,
    pageTitle: str(req.body?.pageTitle, 200) || s.pageTitle,
    canUndo: false,
  });
  addEvent(s, 'scan', `Found ${summary.total} fields — ${summary.proposed} ready, ${summary.sensitive} protected.`);
  logActivity({ sessionId: s.id, event: 'page.scanned', host: s.host, count: summary.total, detail: `proposed=${summary.proposed} protected=${summary.sensitive} unknown=${summary.unmatched}` });
  res.json({ ok: true, summary, spoken: spokenSummary(summary, s.host) });
});

/** Long-poll: held open up to 25s so the extension's service worker stays alive. */
app.get('/api/bridge/poll', (req, res) => {
  const s = getSession(str(req.query.sessionId, 64));
  if (!s) return res.status(404).json({ error: 'session_not_found' });
  const cursor = Number(req.query.cursor) || 0;

  let done = false;
  const finish = () => {
    if (done) return; done = true;
    clearTimeout(timer); off();
    const live = getSession(s.id);
    if (!live) return res.json({ commands: [{ seq: cursor + 1, type: 'stop', payload: { reason: 'session_ended' } }], cursor: cursor + 1 });
    const cmds = commandsAfter(live, cursor);
    res.json({ commands: cmds, cursor: cmds.length ? cmds[cmds.length - 1].seq : cursor, status: live.status, hasProfile: Object.keys(live.profile).length > 0 });
  };

  if (commandsAfter(s, cursor).length) return finish();
  const off = onWake(s, finish);
  const timer = setTimeout(finish, 25_000);
  req.on('close', () => { done = true; clearTimeout(timer); off(); });
});

/** The extension reports what it actually managed to fill, after verifying. */
app.post('/api/bridge/report', (req, res) => {
  const s = getSession(str(req.body?.sessionId, 64));
  if (!s) return res.status(404).json({ error: 'session_not_found' });

  const r = req.body?.report || {};
  const norm = (arr) => (Array.isArray(arr) ? arr.slice(0, 300).map((x) => ({
    sid: str(x.sid, 64), name: str(x.name, 120),
    expected: str(x.expected, 300), actual: str(x.actual, 300),
    reason: str(x.reason, 200),
  })) : []);

  const report = {
    kind: str(r.kind, 16) || 'fill',
    filled: norm(r.filled), failed: norm(r.failed), mismatched: norm(r.mismatched),
    at: Date.now(),
  };
  s.lastFillReport = report;

  for (const f of s.fields) {
    if (report.filled.some((x) => x.sid === f.sid)) { f.status = report.kind === 'undo' ? 'proposed' : 'filled'; }
    else if (report.failed.some((x) => x.sid === f.sid)) { f.status = 'failed'; f.note = report.failed.find((x) => x.sid === f.sid)?.reason || 'Could not be filled'; }
    else if (report.mismatched.some((x) => x.sid === f.sid)) { f.status = 'mismatch'; f.note = 'The page changed the value after it was entered'; }
  }

  const isUndo = report.kind === 'undo';
  touch(s, { status: isUndo ? 'scanned' : 'filled', canUndo: !isUndo && report.filled.length > 0 });
  addEvent(s, isUndo ? 'undo' : 'verify',
    isUndo ? `Undo complete — ${report.filled.length} field${report.filled.length === 1 ? '' : 's'} restored.`
      : `Verified: ${report.filled.length} filled correctly${report.failed.length ? `, ${report.failed.length} failed` : ''}${report.mismatched.length ? `, ${report.mismatched.length} changed by the page` : ''}.`);
  logActivity({ sessionId: s.id, event: isUndo ? 'undo.complete' : 'fill.verified', host: s.host, count: report.filled.length,
    detail: `ok=${report.filled.length} failed=${report.failed.length} mismatch=${report.mismatched.length}` });
  res.json({ ok: true });
});

/** Which field the user is currently in, so "this field" has a referent. */
app.post('/api/bridge/focus', (req, res) => {
  const s = getSession(str(req.body?.sessionId, 64));
  if (!s) return res.status(404).json({ error: 'session_not_found' });
  const sid = str(req.body?.sid, 64);
  const known = s.fields.some((f) => f.sid === sid);
  s.currentFieldSid = known ? sid : null;
  s.updatedAt = Date.now();
  res.json({ ok: true, currentFieldSid: s.currentFieldSid });
});

/** The extension asks whether it should still be running. */
app.post('/api/bridge/goodbye', (req, res) => {
  const s = getSession(str(req.body?.sessionId, 64));
  if (s) {
    touch(s, { extensionConnected: false });
    addEvent(s, 'connect', 'Extension disconnected from the page.');
  }
  res.json({ ok: true });
});

/* ================================================================== *
 *  Voice (ElevenLabs) — the API key stays in this process
 * ================================================================== */

app.get('/api/voice/status', async (_req, res) => {
  const status = voiceStatus();
  // Resolve the voice's name so the welcome screen can show it immediately,
  // rather than an id that means nothing. Cached after the first call.
  if (status.configured) status.voiceName = await voiceName().catch(() => null);
  res.json(status);
});

/**
 * Speak one of Sightline's own phrases. The client names a phrase; it cannot
 * send arbitrary text, so the page can never turn this into a general-purpose
 * paid TTS endpoint.
 */
app.get('/api/voice/speak/:phrase', async (req, res) => {
  const text = PHRASES[String(req.params.phrase)];
  if (!text) return res.status(404).json({ error: 'unknown_phrase', message: 'Sightline has no such phrase.' });

  try {
    const { audio, cached } = await synthesise(text);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', audio.length);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Sightline-Cached', cached ? '1' : '0');
    logActivity({ event: 'voice.spoken', detail: `${req.params.phrase} (${cached ? 'cache' : 'elevenlabs'})` });
    res.end(audio);
  } catch (err) {
    logActivity({ event: 'voice.failed', detail: String(err.code || 'error') });
    // `err.detail` (the provider's raw body) is deliberately NOT sent on.
    res.status(err.status || 500).json({
      error: err.code || 'voice_error',
      message: err.message,
      ...(err.setupHint ? { setupHint: err.setupHint } : {}),
      ...(err.code === 'not_configured' ? { setupHint: voiceStatus().setupHint } : {}),
    });
  }
});

/**
 * Verify the ElevenLabs setup without generating audio: is the key accepted,
 * does the configured voice exist, is the model available? Facts only — the
 * key itself is never part of the answer.
 */
app.get('/api/voice/check', async (_req, res) => {
  try {
    const report = await verifyConnection();
    logActivity({
      event: 'voice.check',
      detail: `key=${report.keyAccepted} voice=${report.voiceFound} model=${report.modelFound}`,
    });
    res.json(report);
  } catch (err) {
    res.status(502).json({ error: 'check_failed', message: 'Could not check the ElevenLabs connection.' });
  }
});

/* ---------------- listening ---------------- */

app.get('/api/voice/stt-status', (_req, res) => res.json(sttStatus()));

/**
 * One spoken utterance in, one transcript out. The audio is never stored and
 * the words are never written to the activity log — only that it happened.
 */
app.post('/api/voice/listen', async (req, res) => {
  try {
    const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await transcribe(audio, req.headers['content-type'] || 'audio/webm');
    logActivity({ event: 'voice.heard', count: Math.round(result.seconds || 0), detail: 'transcript not stored' });
    res.json(result);
  } catch (err) {
    logActivity({ event: 'voice.listen_failed', detail: String(err.code || 'error') });
    res.status(err.status || 500).json({
      error: err.code || 'stt_error',
      message: err.message,
      ...(err.setupHint ? { setupHint: err.setupHint } : {}),
    });
  }
});

/* ---------------- the assistant ---------------- */

app.get('/api/assistant/examples', (_req, res) => res.json({ examples: EXAMPLES }));

/**
 * Ask Sightline something about the form in front of you.
 * The answer is composed from the live session, registered for speech, and
 * returned with its id — the client can only ever ask us to speak an id we
 * issued ourselves.
 */
app.post('/api/assistant/ask', (req, res) => {
  const s = getSession(str(req.body?.sessionId, 64));
  const text = str(req.body?.text, 500);
  if (!text) return res.status(400).json({ error: 'empty', message: 'Nothing was said.' });

  const view = s ? publicView(s) : null;
  const answer = respond(text, view, { currentFieldSid: str(req.body?.currentFieldSid, 64) || s?.currentFieldSid });

  if (s) {
    addEvent(s, 'assistant', `Asked: “${text.slice(0, 80)}” → ${answer.intent}`);
    touch(s);
  }
  logActivity({
    sessionId: s?.id ?? null, event: 'assistant.asked', host: s?.host,
    detail: `intent=${answer.intent}`,          // the question itself is not stored
  });

  res.json({ ...answer, replyId: answer.say ? registerReply(answer.say) : null });
});

/** Speak a reply the server composed. The id must be one we issued. */
app.get('/api/voice/reply/:id', async (req, res) => {
  const text = replyText(req.params.id);
  if (!text) return res.status(404).json({ error: 'unknown_reply', message: 'That reply has expired.' });
  try {
    const { audio, cached } = await synthesise(text);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', audio.length);
    res.setHeader('X-Sightline-Cached', cached ? '1' : '0');
    res.end(audio);
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.code || 'voice_error', message: err.message,
      ...(err.setupHint ? { setupHint: err.setupHint } : {}),
    });
  }
});

/** Lets the welcome screen know instantly whether replay will be gapless. */
app.get('/api/voice/ready/:phrase', (req, res) => {
  const text = PHRASES[String(req.params.phrase)];
  if (!text) return res.status(404).json({ error: 'unknown_phrase' });
  res.json({ cached: !!cachedAudio(text), configured: voiceStatus().configured });
});

/* ================================================================== *
 *  Observability
 *
 *  These endpoints are not themselves metered, so watching the dashboard
 *  cannot inflate the numbers it is showing.
 * ================================================================== */

app.get('/api/metrics/summary', (_req, res) => res.json(summary()));

/** Live updates, pushed as traffic actually happens. */
app.get('/api/metrics/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = () => { try { res.write(`data: ${JSON.stringify(summary())}\n\n`); } catch { /* client gone */ } };
  send();
  const off = onMetrics(send);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 20_000);
  req.on('close', () => { clearInterval(ping); off(); });
});

/**
 * How a device says it is still here. Counting page views would make a closed
 * tab look like a user forever; this expires on its own.
 */
app.post('/api/metrics/heartbeat', (req, res) => {
  heartbeat(str(req.body?.deviceId, 64), req.headers['user-agent'] || '');
  res.json({ ok: true });
});

/**
 * A deliberately failing endpoint, for demonstrating error monitoring.
 * It produces a REAL unhandled error and a real 500 — nothing is faked — and
 * it exists only when dev tools are switched on.
 */
const DEV_TOOLS = process.env.NODE_ENV !== 'production' && process.env.SIGHTLINE_DEV_TOOLS !== '0';
if (DEV_TOOLS) {
  app.all('/api/dev/boom', (req, _res) => {
    logActivity({ event: 'dev.error_triggered', detail: 'deliberate test error' });
    throw new Error('Deliberate test error from /api/dev/boom');
  });
  app.get('/api/dev/slow', async (_req, res) => {
    await new Promise((r) => setTimeout(r, 450 + Math.random() * 350));
    res.json({ ok: true, note: 'A deliberately slow endpoint, for latency charts.' });
  });
}
app.get('/api/dev/enabled', (_req, res) => res.json({ devTools: DEV_TOOLS }));

/* ================================================================== *
 *  Static pages
 * ================================================================== */

const WEB = join(here, '..', 'web');

// "/" is the welcome screen; the dashboard lives at "/app".
app.get('/', (_req, res) => res.sendFile(join(WEB, 'welcome.html')));
app.get('/app', (_req, res) => res.sendFile(join(WEB, 'index.html')));
app.get('/observability', (_req, res) => res.sendFile(join(WEB, 'observability.html')));
// A trailing slash would make the page's relative asset URLs resolve to /app/…
app.get('/app/*', (_req, res) => res.redirect(301, '/app'));

app.use(express.static(WEB, { extensions: ['html'], index: false }));
app.use('/brand', express.static(join(here, '..', 'build', 'icons'), { maxAge: '1d' }));

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not_found' });
  res.sendFile(join(WEB, 'welcome.html'));
});

/**
 * Anything that throws lands here. The response carries no stack, no message
 * from the exception and nothing about the request — just that it failed — so
 * an error cannot become a disclosure channel.
 */
app.use((err, req, res, _next) => {
  const route = normaliseRoute(req.path);
  console.error(`[error] ${req.method} ${route}:`, err?.message || err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Sightline server.' });
});

// Loopback only by default — this server holds a profile in memory and must
// not be reachable from the network. A container sets HOST=0.0.0.0 itself.
const HOST = process.env.HOST || '127.0.0.1';

app.listen(PORT, HOST, () => {
  console.log(`\n  ◆ SIGHTLINE server  →  http://localhost:${PORT}`);
  console.log(`  ◆ Demo form site    →  http://localhost:7731  (npm run demo)\n`);
});
