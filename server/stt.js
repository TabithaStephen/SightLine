/**
 * SIGHTLINE — ElevenLabs Speech-to-Text (server side only).
 *
 * The microphone audio is captured in the page, posted here as raw bytes, and
 * forwarded to ElevenLabs with the API key that never leaves this process.
 *
 * Nothing is stored: the audio exists only for the duration of the request,
 * and the transcript is returned to the caller and forgotten. Speech is the
 * most personal thing a user can hand us, so it does not go near the database
 * or the activity log — only the fact that a transcription happened.
 */

import { key, BASE, scrub, providerError } from './voice.js';

/** Scribe v1 is the documented stable model; v2 and v3 also work. */
const DEFAULT_STT_MODEL = 'scribe_v1';
const sttModel = () => (process.env.ELEVENLABS_STT_MODEL_ID || DEFAULT_STT_MODEL).trim();
const sttLanguage = () => (process.env.ELEVENLABS_STT_LANGUAGE || '').trim();

const MAX_BYTES = 8 * 1024 * 1024;     // ~2 minutes of opus; far more than a spoken request
const MIN_BYTES = 1200;                // below this there is no speech, only a click

export function sttStatus() {
  return {
    configured: key().length > 0,
    provider: 'ElevenLabs',
    model: sttModel(),
    language: sttLanguage() || 'auto-detected',
  };
}

/**
 * Transcribe one utterance.
 * @param {Buffer} audio    raw bytes from MediaRecorder
 * @param {string} mimeType e.g. 'audio/webm;codecs=opus'
 * @returns {Promise<{text: string, language: string|null, confidence: number|null, seconds: number|null}>}
 */
export async function transcribe(audio, mimeType = 'audio/webm') {
  if (!key()) {
    throw Object.assign(new Error('ElevenLabs is not configured on this server.'),
      { code: 'not_configured', status: 503 });
  }
  if (!audio || audio.length < MIN_BYTES) {
    throw Object.assign(new Error('That recording was too short to contain speech.'),
      { code: 'too_short', status: 400 });
  }
  if (audio.length > MAX_BYTES) {
    throw Object.assign(new Error('That recording is too long. Try a shorter question.'),
      { code: 'too_long', status: 413 });
  }

  const type = String(mimeType).split(';')[0].trim() || 'audio/webm';
  const ext = type.includes('webm') ? 'webm' : type.includes('ogg') ? 'ogg'
    : type.includes('mp4') || type.includes('m4a') ? 'm4a' : type.includes('wav') ? 'wav' : 'mp3';

  const form = new FormData();
  form.append('file', new Blob([audio], { type }), `speech.${ext}`);
  form.append('model_id', sttModel());
  if (sttLanguage()) form.append('language_code', sttLanguage());

  let res;
  try {
    res = await fetch(`${BASE}/v1/speech-to-text`, {
      method: 'POST',
      headers: { 'xi-api-key': key() },     // FormData sets its own content type
      body: form,
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    throw Object.assign(new Error('Could not reach ElevenLabs to transcribe that.'),
      { code: 'unreachable', status: 502, cause: err });
  }

  if (!res.ok) {
    let detail = '';
    try { detail = scrub((await res.text()).slice(0, 300)); } catch { /* ignore */ }
    throw providerError(res.status, detail);
  }

  const body = await res.json().catch(() => null);
  const text = String(body?.text ?? '').trim();
  if (!text) {
    throw Object.assign(new Error('Sightline did not catch any words in that.'),
      { code: 'no_speech', status: 422 });
  }

  return {
    text,
    language: typeof body?.language_code === 'string' ? body.language_code : null,
    confidence: Number.isFinite(body?.language_probability) ? body.language_probability : null,
    seconds: Number.isFinite(body?.audio_duration_secs) ? body.audio_duration_secs : null,
  };
}
