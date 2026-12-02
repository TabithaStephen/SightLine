/**
 * SIGHTLINE — ElevenLabs voice (server side only).
 *
 * The API key never leaves this process. The browser asks this server for
 * audio; this server calls ElevenLabs and streams the mp3 back. The key is
 * never embedded in a page, never sent to a client, and never logged.
 *
 * Generated audio is cached on disk so the welcome plays instantly on every
 * launch after the first — and so a demo still works if the network drops.
 */

import { createHash } from 'node:crypto';
import { envFileInUse } from './env.js';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = join(process.env.SIGHTLINE_DATA_DIR || join(here, '..', 'data'), 'voice-cache');
mkdirSync(CACHE_DIR, { recursive: true });

/** Default voice: "Rachel" — a clear, calm ElevenLabs stock voice. */
const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const DEFAULT_MODEL = 'eleven_turbo_v2_5';

export const BASE = process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io';
const MAX_CHARS = 1200;

/**
 * ElevenLabs takes output_format as a QUERY parameter, not a body field, and
 * defaults to mp3_44100_128. We pin it so the bytes always match the
 * `audio/mpeg` content type we hand the browser, and so a future change to
 * their default cannot silently give us something the <audio> element or our
 * .mp3 cache files would not accept.
 */
const OUTPUT_FORMAT = process.env.ELEVENLABS_OUTPUT_FORMAT || 'mp3_44100_128';

export const WELCOME_SCRIPT = `Hello, I'm Sightline.

The internet can be difficult to navigate when everything depends on what you can see.

I'm here to help you understand forms, explain what information is being requested, and guide you through filling them out.

I'll never fill anything without your permission. You stay in control, and I'll be here whenever you need me.

Let's make the web a little easier, together.`;

export const key = () => (process.env.ELEVENLABS_API_KEY || '').trim();

/**
 * Belt and braces: strip the key from any text before it can be attached to an
 * error, logged, or returned. ElevenLabs does not echo it, but a proxy or a
 * future provider change might, and this is the one place that would see it.
 */
export function scrub(text) {
  const k = key();
  let out = String(text ?? '');
  if (k.length >= 8) out = out.split(k).join('[redacted]');
  return out.replace(/xi-api-key['":\s]*[A-Za-z0-9_\-]{16,}/gi, 'xi-api-key [redacted]');
}
const voiceId = () => (process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID).trim();
const modelId = () => (process.env.ELEVENLABS_MODEL_ID || DEFAULT_MODEL).trim();

/**
 * The configured voice's human name, looked up once and kept in memory.
 * A friendly label beats an opaque id on the welcome screen, and resolving it
 * also proves the key works. Returns null if it cannot be determined — the
 * caller falls back to the id rather than showing nothing.
 */
let nameCache = { id: null, name: null };

export async function voiceName() {
  const id = voiceId();
  if (nameCache.id === id) return nameCache.name;
  if (!key()) return null;
  try {
    const res = await fetch(`${BASE}/v1/voices/${encodeURIComponent(id)}`, {
      headers: { 'xi-api-key': key(), Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) { nameCache = { id, name: null }; return null; }
    const body = await res.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name : null;
    nameCache = { id, name };
    return name;
  } catch {
    return null;        // not cached: a transient failure should be retried
  }
}

/** What the client is allowed to know: whether it will work, never the key. */
export function voiceStatus() {
  const configured = key().length > 0;
  const env = envFileInUse();
  return {
    configured,
    provider: 'ElevenLabs',
    voiceId: configured ? voiceId() : null,
    model: configured ? modelId() : null,
    outputFormat: configured ? OUTPUT_FORMAT : null,
    cached: cachedClips(),
    // Where the key is read from — so the screen can name the exact file to
    // create, which is not the project root once Sightline is installed.
    envFile: env.path,
    envFileExists: env.exists,
    reason: configured ? null : 'ELEVENLABS_API_KEY is not set on the server.',
    setupHint: configured ? null
      : `Add ELEVENLABS_API_KEY=your_key to ${env.path}, then restart Sightline.`,
  };
}

function cachedClips() {
  try { return readdirSync(CACHE_DIR).filter((f) => f.endsWith('.mp3')).length; }
  catch { return 0; }
}

const cacheKey = (text) =>
  createHash('sha256').update(`${voiceId()}|${modelId()}|${text}`).digest('hex').slice(0, 32);

export function cachedAudio(text) {
  const f = join(CACHE_DIR, `${cacheKey(text)}.mp3`);
  if (existsSync(f) && statSync(f).size > 0) return readFileSync(f);
  return null;
}

/**
 * Turn text into speech.
 * @returns {Promise<{audio: Buffer, cached: boolean}>}
 * @throws  {Error & {code: string, status?: number}}
 */
export async function synthesise(text) {
  const clean = String(text || '').trim().slice(0, MAX_CHARS);
  if (!clean) {
    throw Object.assign(new Error('Nothing to say.'), { code: 'empty_text', status: 400 });
  }

  const hit = cachedAudio(clean);
  if (hit) return { audio: hit, cached: true };

  const apiKey = key();
  if (!apiKey) {
    throw Object.assign(
      new Error('ElevenLabs is not configured on this server.'),
      { code: 'not_configured', status: 503 },
    );
  }

  let res;
  try {
    const url = `${BASE}/v1/text-to-speech/${encodeURIComponent(voiceId())}`
      + `?output_format=${encodeURIComponent(OUTPUT_FORMAT)}`;
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({
        text: clean,
        model_id: modelId(),
        voice_settings: { stability: 0.45, similarity_boost: 0.75, style: 0.1, use_speaker_boost: true },
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw Object.assign(
      new Error('Could not reach ElevenLabs. Check the network and try again.'),
      { code: 'unreachable', status: 502, cause: err },
    );
  }

  if (!res.ok) {
    // Read the body for a reason, but scrub it before it goes anywhere.
    let detail = '';
    try { detail = scrub((await res.text()).slice(0, 300)); } catch { /* ignore */ }
    throw providerError(res.status, detail);
  }

  const audio = Buffer.from(await res.arrayBuffer());
  if (!audio.length) {
    throw Object.assign(new Error('ElevenLabs returned empty audio.'), { code: 'empty_audio', status: 502 });
  }

  try { writeFileSync(join(CACHE_DIR, `${cacheKey(clean)}.mp3`), audio); } catch { /* cache is a nicety */ }
  return { audio, cached: false };
}

/**
 * Turn an ElevenLabs HTTP status into something a person can act on.
 * `status` is what WE return to our own client; 503 means "configuration
 * problem, tell the user how to fix it", 502 means "their end, try later".
 */
export function providerError(httpStatus, detail = '') {
  const map = {
    400: ['bad_request', 'ElevenLabs rejected the request.', 502],
    401: ['bad_key', 'ElevenLabs rejected the API key. Check ELEVENLABS_API_KEY in .env.', 503],
    402: ['paid_plan_required',
          'This ElevenLabs voice or model needs a paid plan on your account.', 503],
    403: ['forbidden', 'Your ElevenLabs account is not allowed to use this voice or model.', 503],
    404: ['voice_not_found',
          'ElevenLabs has no voice with that id. Check ELEVENLABS_VOICE_ID in .env.', 503],
    422: ['invalid_config',
          'ElevenLabs rejected the voice or model settings. Check ELEVENLABS_VOICE_ID and ELEVENLABS_MODEL_ID.', 503],
    429: ['rate_limited', 'ElevenLabs rate limit reached. Try again shortly.', 502],
  };
  const [code, message, status] = map[httpStatus]
    || ['provider_error', `ElevenLabs returned ${httpStatus}.`, 502];

  const hints = {
    bad_key: 'Put a valid key in .env as ELEVENLABS_API_KEY, then restart Sightline.',
    paid_plan_required: 'Either upgrade the ElevenLabs plan, or set ELEVENLABS_VOICE_ID in .env to a voice your plan includes.',
    forbidden: 'Set ELEVENLABS_VOICE_ID in .env to a voice your plan includes, then restart Sightline.',
    voice_not_found: 'Set ELEVENLABS_VOICE_ID in .env to an id from your ElevenLabs voice library.',
    invalid_config: 'Check ELEVENLABS_VOICE_ID and ELEVENLABS_MODEL_ID in .env.',
  };
  return Object.assign(new Error(message), {
    code, status, detail, providerStatus: httpStatus,
    ...(hints[code] ? { setupHint: hints[code] } : {}),
  });
}

/**
 * Check the configuration against ElevenLabs without generating any audio:
 * is the key accepted, does the configured voice exist for this account, is
 * the model available? Returns facts only — never the key, never the account
 * holder's details.
 */
export async function verifyConnection() {
  const out = {
    configured: key().length > 0,
    keyAccepted: null,
    voiceId: voiceId(),
    voiceFound: null,
    voiceName: null,
    modelId: modelId(),
    modelFound: null,
    outputFormat: OUTPUT_FORMAT,
    tier: null,
    charactersRemaining: null,
    problems: [],
  };
  if (!out.configured) {
    out.problems.push('ELEVENLABS_API_KEY is not set.');
    return out;
  }

  const call = async (path) => {
    const res = await fetch(`${BASE}${path}`, {
      headers: { 'xi-api-key': key(), Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    return { ok: res.ok, status: res.status, json: res.ok ? await res.json().catch(() => null) : null };
  };

  // 1. Does the key work at all?
  try {
    const user = await call('/v1/user/subscription');
    out.keyAccepted = user.ok;
    if (user.ok && user.json) {
      out.tier = typeof user.json.tier === 'string' ? user.json.tier : null;
      const used = Number(user.json.character_count);
      const limit = Number(user.json.character_limit);
      if (Number.isFinite(used) && Number.isFinite(limit)) out.charactersRemaining = Math.max(0, limit - used);
    } else {
      out.problems.push(providerError(user.status).message);
      return out;                       // nothing else will work either
    }
  } catch {
    out.problems.push('Could not reach ElevenLabs.');
    return out;
  }

  // 2. Does the configured voice exist for this account?
  try {
    const voice = await call(`/v1/voices/${encodeURIComponent(voiceId())}`);
    out.voiceFound = voice.ok;
    if (voice.ok) out.voiceName = typeof voice.json?.name === 'string' ? voice.json.name : null;
    else out.problems.push(providerError(voice.status).message);
  } catch { out.problems.push('Could not check the voice.'); }

  // 3. Is the model available and able to speak?
  try {
    const models = await call('/v1/models');
    if (models.ok && Array.isArray(models.json)) {
      const m = models.json.find((x) => x?.model_id === modelId());
      out.modelFound = !!m && m.can_do_text_to_speech !== false;
      if (!m) {
        out.problems.push(`Model "${modelId()}" is not in your ElevenLabs model list.`);
      } else if (m.can_do_text_to_speech === false) {
        out.problems.push(`Model "${modelId()}" cannot do text to speech.`);
      }
    }
  } catch { /* the model list is a nicety; a failed TTS call will say more */ }

  return out;
}

/** Phrases Sightline may be asked to speak. Arbitrary text is not accepted. */
export const PHRASES = {
  welcome: WELCOME_SCRIPT,
  ready: 'Sightline is ready. Your dashboard is open.',
};

/* ------------------------------------------------------------------ *
 * Replies
 *
 * The assistant needs to speak sentences we compose at runtime, which the
 * fixed PHRASES list cannot cover. Rather than open a "speak this text"
 * endpoint — which would let the page turn our paid account into a general
 * TTS service — the SERVER registers the text it just produced and hands back
 * an id. The client can only ask for an id we issued.
 * ------------------------------------------------------------------ */

const replies = new Map();        // id -> { text, at }
const REPLY_TTL = 15 * 60 * 1000;
let replySeq = 0;

export function registerReply(text) {
  const clean = String(text || '').trim().slice(0, MAX_CHARS);
  if (!clean) return null;
  const id = `r${++replySeq}-${Math.random().toString(36).slice(2, 8)}`;
  replies.set(id, { text: clean, at: Date.now() });

  // Keep the table small and short-lived.
  for (const [k, v] of replies) {
    if (Date.now() - v.at > REPLY_TTL) replies.delete(k);
  }
  while (replies.size > 200) replies.delete(replies.keys().next().value);
  return id;
}

export function replyText(id) {
  const hit = replies.get(String(id));
  if (!hit) return null;
  if (Date.now() - hit.at > REPLY_TTL) { replies.delete(String(id)); return null; }
  return hit.text;
}
