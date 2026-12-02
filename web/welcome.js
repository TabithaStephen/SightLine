/**
 * SIGHTLINE — welcome screen.
 *
 * Plays Sightline's spoken introduction through the server's ElevenLabs proxy
 * (never the browser's own voice — if ElevenLabs is not configured, this says
 * so plainly rather than substituting something else), and hands the user into
 * the dashboard.
 *
 * Nothing here authenticates anybody. "Enter demo" is exactly that.
 */

const $ = (s) => document.querySelector(s);

const PHRASE = 'welcome';
const LS_MUTED = 'sightline.voiceMuted';

const state = {
  configured: false,
  prefs: {},
  audio: null,
  played: false,
  muted: false,
  objectUrl: null,
};

const announce = (t) => { $('#announcer').textContent = ''; setTimeout(() => { $('#announcer').textContent = t; }, 50); };

function say(text, tone = '') {
  const el = $('#voice-state');
  el.textContent = text;
  el.className = `voice-state ${tone}`;
}

const reduceMotion = () =>
  state.prefs.reduceMotion === 'true' ||
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ================================================================
   Speaking
   ================================================================ */

function speakingUI(on) {
  $('#sigil').classList.toggle('speaking', on);
  $('#wave').classList.toggle('live', on);
  $('#btn-skip').hidden = !on;
  $('#btn-hear-label').textContent = on ? 'Pause' : (state.played ? 'Play again' : 'Hear introduction');
  $('#btn-hear').querySelector('.ico').innerHTML = on
    ? '<path d="M4.5 3h2.6v10H4.5zM8.9 3h2.6v10H8.9z"/>'
    : '<path d="M5 3.5v9l7-4.5z"/>';
}

function releaseAudio() {
  if (state.audio) { state.audio.pause(); state.audio.src = ''; state.audio = null; }
  if (state.objectUrl) { URL.revokeObjectURL(state.objectUrl); state.objectUrl = null; }
}

/**
 * Fetch the audio first, so a failure shows a real message instead of a
 * silent, broken <audio> element.
 */
async function loadAudio() {
  const res = await fetch(`/api/voice/speak/${PHRASE}`);
  if (!res.ok) {
    let body = {};
    try { body = await res.json(); } catch { /* not json */ }
    throw Object.assign(
      new Error(body.message || `Voice request failed (${res.status})`),
      { code: body.error, setupHint: body.setupHint },
    );
  }
  const blob = await res.blob();
  state.objectUrl = URL.createObjectURL(blob);
  const audio = new Audio(state.objectUrl);
  audio.preload = 'auto';
  audio.muted = state.muted;
  audio.addEventListener('ended', () => {
    speakingUI(false);
    state.played = true;
    $('#btn-replay').hidden = false;
    say('Introduction finished. You can replay it, or go on in.');
    markHeard();
  });
  audio.addEventListener('pause', () => { if (!audio.ended) speakingUI(false); });
  audio.addEventListener('play', () => speakingUI(true));
  return audio;
}

async function play({ userGesture = false } = {}) {
  if (!state.configured) return;

  if (state.audio && !state.audio.paused) { state.audio.pause(); say('Paused.'); return; }
  if (state.audio && state.audio.paused && state.audio.currentTime > 0 && !state.audio.ended) {
    try { await state.audio.play(); say('Sightline is speaking…'); } catch { /* ignore */ }
    return;
  }

  try {
    if (!state.audio) {
      say('Preparing Sightline’s voice…');
      state.audio = await loadAudio();
    }
    state.audio.currentTime = 0;
    await state.audio.play();
    say('Sightline is speaking…');
    announce('Sightline is speaking its introduction.');
  } catch (err) {
    speakingUI(false);
    if (err?.name === 'NotAllowedError') {
      // Autoplay was refused — that is normal, and recoverable with one press.
      say('Press “Hear introduction” to listen — your browser blocked audio from starting on its own.', 'warn');
      $('#btn-hear').focus({ preventScroll: true });
      return;
    }
    if (err?.code === 'not_configured') return showSetupState();
    // A configured-but-failing voice (wrong key, voice not on this plan, …):
    // say exactly what is wrong and how to fix it, and leave the page usable.
    say(`${err?.message || 'The voice could not be played.'}${err?.setupHint ? ` ${err.setupHint}` : ''} You can carry on without it.`, 'bad');
    $('#btn-hear-label').textContent = 'Try again';
  }
}

function skip() {
  if (state.audio) { state.audio.pause(); state.audio.currentTime = 0; }
  speakingUI(false);
  state.played = true;
  $('#btn-replay').hidden = false;
  say('Introduction skipped.');
  announce('Introduction skipped.');
  markHeard();
}

function setMuted(on) {
  state.muted = on;
  if (state.audio) state.audio.muted = on;
  try { localStorage.setItem(LS_MUTED, on ? '1' : '0'); } catch { /* private mode */ }
  const btn = $('#btn-mute');
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', on ? 'Unmute Sightline’s voice' : 'Mute Sightline’s voice');
  $('#ico-sound').innerHTML = on
    ? '<path d="M7 3L4 5.5H2v5h2L7 13zM10 6l4 4M14 6l-4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>'
    : '<path d="M7 3L4 5.5H2v5h2L7 13zM9.8 5.2a4 4 0 0 1 0 5.6M11.9 3.1a7 7 0 0 1 0 9.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>';
  if (on) say('Voice muted.');
}

/** Remember that the introduction has been heard, so later launches are quieter. */
function markHeard() {
  fetch('/api/preferences', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ welcomeSeen: true }),
  }).catch(() => { /* a preference is not worth an error */ });
}

function showSetupState() {
  state.configured = false;
  $('#voice-controls').hidden = true;
  $('#voice-pref').hidden = true;
  $('#voice-setup').hidden = false;
  say('Sightline’s voice is not set up yet — it needs an ElevenLabs key. Everything else works.', 'warn');
}

/* ================================================================
   Entering the app
   ================================================================ */

function enter() {
  releaseAudio();
  const go = () => { window.location.href = '/app'; };
  announce('Opening the Sightline dashboard.');
  if (reduceMotion()) return go();
  document.body.classList.add('departing');
  setTimeout(go, 420);
}

/* ================================================================
   Wiring
   ================================================================ */

$('#btn-hear').addEventListener('click', () => play({ userGesture: true }));
$('#btn-replay').addEventListener('click', () => {
  if (state.audio) state.audio.currentTime = 0;
  play({ userGesture: true });
});
$('#btn-skip').addEventListener('click', skip);
$('#btn-mute').addEventListener('click', () => setMuted(!state.muted));

$('#pref-welcome-voice').addEventListener('change', async (e) => {
  const on = e.target.checked;
  try {
    await fetch('/api/preferences', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ welcomeVoice: on }),
    });
    say(on ? 'Sightline will introduce itself when it opens.' : 'Sightline will stay quiet when it opens.');
  } catch { say('That preference could not be saved.', 'bad'); }
});

$('#btn-demo').addEventListener('click', enter);
$('#btn-demo-2').addEventListener('click', enter);

$('#btn-signin').addEventListener('click', () => {
  const panel = $('#signin');
  const open = panel.hidden;
  panel.hidden = !open;
  $('#btn-signin').setAttribute('aria-expanded', String(open));
  if (open) { panel.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest' }); $('#signin h2').focus?.(); }
});
$('#signin-form').addEventListener('submit', (e) => e.preventDefault());

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if (e.key === 'Enter' && !e.metaKey && document.activeElement === document.body) { e.preventDefault(); enter(); }
  if (e.key === 'Escape' && state.audio && !state.audio.paused) { e.preventDefault(); skip(); }
  if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setMuted(!state.muted); }
});

window.addEventListener('pagehide', releaseAudio);

/* ================================================================
   Boot
   ================================================================ */

(async function boot() {
  // restore the mute preference before anything can make a sound
  try { state.muted = localStorage.getItem(LS_MUTED) === '1'; } catch { /* ignore */ }
  setMuted(state.muted);

  let serverUp = true;
  try {
    const [prefs, status] = await Promise.all([
      fetch('/api/preferences').then((r) => r.json()),
      fetch('/api/voice/status').then((r) => r.json()),
    ]);
    state.prefs = prefs;
    state.configured = !!status.configured;

    document.documentElement.dataset.contrast = prefs.highContrast === 'true' ? 'high' : 'normal';
    document.documentElement.dataset.motion = prefs.reduceMotion === 'true' ? 'reduce' : 'full';
    $('#pref-welcome-voice').checked = prefs.welcomeVoice !== 'false';
  } catch {
    serverUp = false;
  }

  if (!serverUp) {
    say('The Sightline server is not responding. Start it with “npm start”.', 'bad');
    return;
  }

  if (!state.configured) return showSetupState();

  $('#voice-controls').hidden = false;
  $('#voice-pref').hidden = false;
  say('Sightline can introduce itself.');

  const wantsVoice = state.prefs.welcomeVoice !== 'false' && !state.muted;
  if (!wantsVoice) {
    say(state.muted ? 'Voice is muted. Press the speaker to turn it back on.' : 'Spoken introduction is switched off.');
    return;
  }

  // Try to start on our own; if the browser refuses, the button is already there.
  setTimeout(() => play({ userGesture: false }), 650);
})();
