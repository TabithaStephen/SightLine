/**
 * SIGHTLINE — the voice assistant.
 *
 * Microphone → ElevenLabs speech-to-text (through our server) → the grounded
 * assistant → ElevenLabs speech back. Every answer is also written on screen,
 * and anything you can say you can type, because voice must never be the only
 * way in.
 *
 * Consent is unchanged: the assistant can propose and, when you say so,
 * approve — but it does that through exactly the same APIs the buttons use.
 * It never fills without an explicit instruction, and never submits.
 */

(() => {
  const $ = (s) => document.querySelector(s);
  const el = {
    root: $('#assistant'), orb: $('#orb'), panel: $('#assistant-panel'),
    state: $('#sl-state'), thread: $('#sl-thread'), hint: $('#sl-hint'),
    wave: $('#sl-wave'), quick: $('#sl-quick'), compose: $('#sl-compose'),
    mic: $('#sl-mic'), text: $('#sl-text'), send: $('#sl-send'),
    stop: $('#sl-stop'), repeat: $('#sl-repeat'), thisField: $('#sl-this-field'),
    close: $('#sl-close'),
  };
  if (!el.root) return;

  const A = {
    state: 'idle',
    open: false,
    audio: null,
    lastReplyId: null,
    lastSay: '',
    rate: 1,
    stream: null,
    recorder: null,
    chunks: [],
    analyser: null,
    silenceTimer: null,
    maxTimer: null,
    rafId: 0,
    voiceReady: null,
  };

  const STATE_LABEL = {
    idle: 'Ready', listening: 'Listening…', processing: 'Thinking…',
    speaking: 'Speaking', error: 'Something went wrong',
  };

  function setState(s) {
    A.state = s;
    el.root.dataset.state = s;
    el.state.textContent = STATE_LABEL[s] || s;
    el.stop.disabled = s !== 'speaking';
    el.repeat.disabled = !A.lastReplyId;
  }

  /* ---------------- conversation on screen ---------------- */

  function turn(who, text, cls = '') {
    el.hint?.remove();
    const d = document.createElement('div');
    d.className = `sl-turn ${who === 'you' ? 'user' : 'sl'} ${cls}`.trim();
    d.innerHTML = `<span class="who">${who === 'you' ? 'You' : 'Sightline'}</span>`;
    d.append(document.createTextNode(text));
    el.thread.appendChild(d);
    el.thread.scrollTop = el.thread.scrollHeight;
    while (el.thread.children.length > 40) el.thread.firstElementChild.remove();
    return d;
  }

  function replaceTurn(node, text, cls = '') {
    if (!node) return turn('sl', text, cls);
    node.className = `sl-turn sl ${cls}`.trim();
    node.innerHTML = '<span class="who">Sightline</span>';
    node.append(document.createTextNode(text));
    el.thread.scrollTop = el.thread.scrollHeight;
    return node;
  }

  /* ---------------- speaking ---------------- */

  function stopSpeaking() {
    if (A.audio) { A.audio.pause(); A.audio.src = ''; A.audio = null; }
    if (A.state === 'speaking') setState('idle');
  }

  async function speak(replyId) {
    if (!replyId) return;
    stopSpeaking();
    try {
      const res = await fetch(`/api/voice/reply/${encodeURIComponent(replyId)}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // The words are already on screen; a voice failure is not fatal.
        setState('idle');
        if (body.error === 'not_configured') {
          turn('sl', 'My voice is not set up, so I have written that out instead.', 'err');
        }
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const audio = new Audio(url);
      audio.playbackRate = A.rate;
      A.audio = audio;
      audio.addEventListener('ended', () => { URL.revokeObjectURL(url); if (A.state === 'speaking') setState('idle'); });
      audio.addEventListener('error', () => { URL.revokeObjectURL(url); setState('idle'); });
      setState('speaking');
      await audio.play();
    } catch {
      setState('idle');
    }
  }

  /* ---------------- acting on what was said ---------------- */

  async function perform(action) {
    const S = window.Sightline;
    if (!action || !S?.sessionId()) return;
    try {
      switch (action.type) {
        case 'stop': stopSpeaking(); break;
        case 'repeat': if (A.lastReplyId) await speak(A.lastReplyId); break;
        case 'rate':
          A.rate = Math.min(1.5, Math.max(0.6, A.rate + action.value));
          if (A.audio) A.audio.playbackRate = A.rate;
          break;
        case 'focusField': await S.highlight(action.sid); break;
        case 'approve': await S.approve(action.sid, true); await S.refresh(); break;
        case 'unapprove': await S.approve(action.sid, false); await S.refresh(); break;
        case 'approveAll': await S.approveAll(); break;
        case 'fill': await S.fill(); break;
        case 'undo': await S.undo(); break;
        default: break;
      }
    } catch (err) {
      turn('sl', `I could not do that: ${err.message}`, 'err');
    }
  }

  /* ---------------- asking ---------------- */

  async function ask(text) {
    const said = String(text || '').trim();
    if (!said) return;
    turn('you', said);
    setState('processing');
    const pending = turn('sl', '…', 'partial live');

    try {
      const res = await fetch('/api/assistant/ask', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: window.Sightline?.sessionId(), text: said }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || 'Sightline could not answer that.');

      const line = body.say || body.caption || '';
      if (line) replaceTurn(pending, line, 'live');
      else pending.remove();

      A.lastReplyId = body.replyId || A.lastReplyId;
      A.lastSay = line || A.lastSay;
      el.repeat.disabled = !A.lastReplyId;

      await perform(body.action);
      if (body.replyId) await speak(body.replyId); else setState('idle');
    } catch (err) {
      replaceTurn(pending, err.message || 'Something went wrong.', 'err');
      setState('error');
      setTimeout(() => setState('idle'), 2200);
    }
  }

  /* ---------------- listening ---------------- */

  const MIME = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
    .find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';

  function teardownMic() {
    cancelAnimationFrame(A.rafId);
    clearTimeout(A.silenceTimer); clearTimeout(A.maxTimer);
    A.silenceTimer = A.maxTimer = null;
    try { A.stream?.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ }
    A.stream = null; A.analyser = null;
    [...el.wave.children].forEach((b) => { b.style.height = '4px'; });
  }

  /** Draw the live level, and decide when the user has stopped talking. */
  function watchLevel() {
    const buf = new Uint8Array(A.analyser.frequencyBinCount);
    let spoke = false;

    const tick = () => {
      if (!A.analyser) return;
      A.analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128));
      const level = peak / 128;

      const bars = el.wave.children;
      for (let i = 0; i < bars.length; i++) {
        const jitter = 0.55 + Math.random() * 0.75;
        bars[i].style.height = `${Math.max(4, Math.min(26, level * 60 * jitter))}px`;
      }

      if (level > 0.075) {
        spoke = true;
        clearTimeout(A.silenceTimer);
        A.silenceTimer = null;
      } else if (spoke && !A.silenceTimer) {
        // They have stopped. Give them a moment, then send it.
        A.silenceTimer = setTimeout(() => stopListening(true), 1300);
      }
      A.rafId = requestAnimationFrame(tick);
    };
    tick();
  }

  async function startListening() {
    if (A.state === 'listening') return stopListening(true);
    stopSpeaking();                       // interrupting is allowed and expected

    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      turn('sl', 'This browser cannot record audio. You can still type your question.', 'err');
      el.text.focus();
      return;
    }

    try {
      A.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      turn('sl', denied
        ? 'I do not have permission to use the microphone. Allow it in your browser’s settings, or type your question instead.'
        : 'I could not open a microphone. You can type your question instead.', 'err');
      el.text.focus();
      setState('error');
      setTimeout(() => setState('idle'), 2400);
      return;
    }

    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(A.stream);
      A.analyser = ctx.createAnalyser();
      A.analyser.fftSize = 1024;
      src.connect(A.analyser);
    } catch { /* the level meter is a nicety */ }

    A.chunks = [];
    A.recorder = new MediaRecorder(A.stream, MIME ? { mimeType: MIME } : undefined);
    A.recorder.ondataavailable = (e) => { if (e.data?.size) A.chunks.push(e.data); };
    A.recorder.onstop = () => finishListening();
    A.recorder.start();

    setState('listening');
    if (A.analyser) watchLevel();
    A.maxTimer = setTimeout(() => stopListening(true), 15000);   // never record forever
  }

  function stopListening(send = true) {
    if (A.recorder?.state === 'recording') {
      A.recorder.__send = send;
      A.recorder.stop();
    } else {
      teardownMic();
      if (A.state === 'listening') setState('idle');
    }
  }

  async function finishListening() {
    const send = A.recorder?.__send !== false;
    const type = A.recorder?.mimeType || MIME || 'audio/webm';
    const blob = new Blob(A.chunks, { type });
    A.chunks = [];
    teardownMic();

    if (!send) { setState('idle'); return; }
    if (blob.size < 1500) {
      setState('idle');
      turn('sl', 'I did not hear anything. Press the microphone and speak, or type instead.', 'err');
      return;
    }

    setState('processing');
    const pending = turn('you', 'transcribing…', 'partial');
    try {
      const res = await fetch('/api/voice/listen', {
        method: 'POST', headers: { 'Content-Type': type }, body: blob,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || 'I could not make out that recording.');
      pending.remove();
      await ask(body.text);
    } catch (err) {
      pending.remove();
      turn('sl', err.message || 'I could not transcribe that. Try again, or type instead.', 'err');
      setState('error');
      setTimeout(() => setState('idle'), 2400);
    }
  }

  /* ---------------- panel ---------------- */

  function openPanel(focus = true) {
    A.open = true;
    el.panel.hidden = false;
    el.orb.setAttribute('aria-expanded', 'true');
    if (focus) el.text.focus();
  }
  function closePanel() {
    A.open = false;
    el.panel.hidden = true;
    el.orb.setAttribute('aria-expanded', 'false');
    stopSpeaking();
    stopListening(false);
  }

  el.orb.addEventListener('click', () => (A.open ? closePanel() : openPanel()));
  el.close.addEventListener('click', () => { closePanel(); el.orb.focus(); });
  el.mic.addEventListener('click', () => { openPanel(false); startListening(); });
  el.stop.addEventListener('click', stopSpeaking);
  el.repeat.addEventListener('click', () => speak(A.lastReplyId));
  el.thisField.addEventListener('click', () => ask('What is this field asking me?'));
  el.compose.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = el.text.value.trim();
    if (!v) return;
    el.text.value = '';
    ask(v);
  });

  document.addEventListener('keydown', (e) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key.toLowerCase() === 'v') { e.preventDefault(); openPanel(false); startListening(); }
  });

  /* ---------------- boot ---------------- */

  (async function boot() {
    setState('idle');

    try {
      const ex = await (await fetch('/api/assistant/examples')).json();
      el.quick.innerHTML = '';
      for (const q of (ex.examples || []).slice(0, 5)) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'sl-chip'; b.textContent = q;
        b.addEventListener('click', () => { openPanel(false); ask(q); });
        el.quick.appendChild(b);
      }
    } catch { /* chips are optional */ }

    try {
      const stt = await (await fetch('/api/voice/stt-status')).json();
      if (!stt.configured) {
        el.mic.disabled = true;
        el.mic.title = 'Speaking to Sightline needs an ElevenLabs key. You can still type.';
        el.text.placeholder = 'Type your question (voice needs an ElevenLabs key)';
      }
    } catch { /* leave the mic enabled and let the attempt report */ }
  })();
})();
