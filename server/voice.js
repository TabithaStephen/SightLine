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
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = join(process.env.SIGHTLINE_DATA_DIR || join(here, '..', 'data'), 'voice-cache');
mkdirSync(CACHE_DIR, { recursive: true });

/** Default voice: "Rachel" — a clear, calm ElevenLabs stock voice. */
const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const DEFAULT_MODEL = 'eleven_turbo_v2_5';

const BASE = process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io';
const MAX_CHARS = 1200;

export const WELCOME_SCRIPT = `Hello, I'm Sightline.

The internet can be difficult to navigate when everything depends on what you can see.

I'm here to help you understand forms, explain what information is being requested, and guide you through filling them out.

I'll never fill anything without your permission. You stay in control, and I'll be here whenever you need me.

Let's make the web a little easier, together.`;

const key = () => (process.env.ELEVENLABS_API_KEY || '').trim();
const voiceId = () => (process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID).trim();
const modelId = () => (process.env.ELEVENLABS_MODEL_ID || DEFAULT_MODEL).trim();

/** What the client is allowed to know: whether it will work, never the key. */
export function voiceStatus() {
  const configured = key().length > 0;
  return {
    configured,
    provider: 'ElevenLabs',
    voiceId: configured ? voiceId() : null,
    model: configured ? modelId() : null,
    cached: cachedClips(),
    reason: configured ? null : 'ELEVENLABS_API_KEY is not set on the server.',
    setupHint: configured ? null
      : 'Create .env in the project root with ELEVENLABS_API_KEY=your_key, then restart Sightline.',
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
    res = await fetch(`${BASE}/v1/text-to-speech/${encodeURIComponent(voiceId())}`, {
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
    // Read the body for a reason, but never echo anything that could carry a key.
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
    const code = res.status === 401 ? 'bad_key' : res.status === 429 ? 'rate_limited' : 'provider_error';
    const message = code === 'bad_key' ? 'ElevenLabs rejected the API key.'
      : code === 'rate_limited' ? 'ElevenLabs rate limit reached. Try again shortly.'
      : `ElevenLabs returned ${res.status}.`;
    throw Object.assign(new Error(message), { code, status: res.status === 401 ? 503 : 502, detail });
  }

  const audio = Buffer.from(await res.arrayBuffer());
  if (!audio.length) {
    throw Object.assign(new Error('ElevenLabs returned empty audio.'), { code: 'empty_audio', status: 502 });
  }

  try { writeFileSync(join(CACHE_DIR, `${cacheKey(clean)}.mp3`), audio); } catch { /* cache is a nicety */ }
  return { audio, cached: false };
}

/** Phrases Sightline may be asked to speak. Arbitrary text is not accepted. */
export const PHRASES = {
  welcome: WELCOME_SCRIPT,
  ready: 'Sightline is ready. Your dashboard is open.',
};
