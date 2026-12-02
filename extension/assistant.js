/**
 * SIGHTLINE — the floating assistant, inside an external website.
 *
 * The dashboard assistant cannot help you on someone else's site, so this puts
 * the same thing where the form actually is. It lives entirely in a shadow
 * root, so the host page's CSS cannot restyle it and its own styles cannot
 * leak out.
 *
 * SECURITY: this runs in the extension's isolated world. It never listens to
 * the page (no window or postMessage handler), so a hostile site cannot drive
 * it, approve anything, or read the profile. All network traffic goes through
 * the background worker — the page's origin is never used, and the API key
 * never comes near here.
 *
 * CONSENT: approve, fill and undo are proxied to exactly the same endpoints
 * the dashboard buttons use. There is one implementation of consent, not two.
 */

(() => {
  if (window.__sightlineAssistant) return;
  window.__sightlineAssistant = true;
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;   // not inside the extension

  const send = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : r));
    } catch { resolve({ ok: false, error: 'disconnected' }); }
  });

  /* ---------------------------------------------------------------- *
   * Shell
   * ---------------------------------------------------------------- */

  const host = document.createElement('div');
  host.id = 'sightline-assistant-host';
  const root = host.attachShadow({ mode: 'closed' });

  root.innerHTML = `
    <style>
      :host, * { box-sizing: border-box; }
      .wrap {
        pointer-events: auto;
        display: flex; flex-direction: column-reverse; align-items: flex-end; gap: 12px;
        font: 400 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        color: #efedf8;
      }
      button { font: inherit; cursor: pointer; }
      :focus-visible { outline: 2.5px solid #a78bfa; outline-offset: 3px; }
      .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

      .orb {
        width: 56px; height: 56px; border-radius: 50%; position: relative;
        border: 1px solid rgba(167,139,250,.4); padding: 0;
        background: radial-gradient(120% 120% at 32% 26%, #2a1f4d, #120e20 72%);
        color: #a78bfa; display: grid; place-items: center;
        box-shadow: 0 14px 40px rgba(0,0,0,.5), 0 0 26px rgba(139,92,246,.3);
        transition: transform .2s cubic-bezier(.22,1,.36,1), box-shadow .3s;
      }
      .orb:hover { transform: translateY(-2px) scale(1.05); }
      .orb svg { width: 30px; height: 30px; }
      .ring { position: absolute; inset: -1px; border-radius: 50%; border: 1px solid rgba(167,139,250,.55); opacity: 0; }
      [data-state="listening"] .orb { border-color: rgba(52,211,153,.65); color: #34d399; }
      [data-state="listening"] .ring { animation: rip 1.7s cubic-bezier(.22,1,.36,1) infinite; border-color: rgba(52,211,153,.6); }
      [data-state="speaking"] .ring { animation: rip 1.15s cubic-bezier(.22,1,.36,1) infinite; }
      [data-state="processing"] .orb { border-color: rgba(251,191,36,.6); color: #fbbf24; }
      [data-state="error"] .orb { border-color: rgba(251,113,133,.65); color: #fb7185; }
      @keyframes rip { 0% { transform: scale(1); opacity: .8; } 100% { transform: scale(1.7); opacity: 0; } }

      .panel {
        width: min(372px, calc(100vw - 40px)); max-height: min(540px, calc(100vh - 130px));
        display: none; flex-direction: column; overflow: hidden;
        background: linear-gradient(170deg, rgba(23,19,36,.98), rgba(11,9,18,.98));
        border: 1px solid rgba(167,139,250,.16); border-radius: 18px;
        box-shadow: 0 28px 70px rgba(0,0,0,.6), 0 0 36px rgba(139,92,246,.14);
        backdrop-filter: blur(20px);
      }
      .panel.open { display: flex; }
      .head { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid rgba(255,255,255,.07); font-size: 12.5px; font-weight: 600; }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: #6b6580; }
      [data-state="listening"] .dot { background: #34d399; box-shadow: 0 0 8px #34d399; }
      [data-state="processing"] .dot { background: #fbbf24; box-shadow: 0 0 8px #fbbf24; }
      [data-state="speaking"] .dot { background: #a78bfa; box-shadow: 0 0 8px #a78bfa; }
      [data-state="error"] .dot { background: #fb7185; box-shadow: 0 0 8px #fb7185; }
      .st { flex: 1; color: #c7c2d8; }
      .x { background: none; border: none; color: #948da9; padding: 2px 5px; border-radius: 6px; }
      .x:hover { color: #fff; background: rgba(255,255,255,.07); }

      .thread { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      .hint { margin: 0; font-size: 12.5px; color: #948da9; line-height: 1.6; }
      .turn { max-width: 90%; padding: 9px 12px; border-radius: 12px; font-size: 13px; line-height: 1.58; }
      .turn.you { align-self: flex-end; background: rgba(167,139,250,.17); border: 1px solid rgba(167,139,250,.3); border-bottom-right-radius: 4px; }
      .turn.sl { align-self: flex-start; background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.07); color: #c7c2d8; border-bottom-left-radius: 4px; }
      .turn.err { background: rgba(251,113,133,.13); border-color: rgba(251,113,133,.3); color: #ffb3c0; }
      .turn .who { display: block; font-size: 9.5px; text-transform: uppercase; letter-spacing: .11em; opacity: .6; margin-bottom: 3px; font-weight: 700; }

      .chips { display: flex; gap: 5px; flex-wrap: wrap; padding: 0 14px 10px; }
      .chip { padding: 5px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 550; background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.08); color: #c7c2d8; }
      .chip:hover { background: rgba(167,139,250,.18); color: #fff; }

      .compose { display: flex; gap: 7px; align-items: center; padding: 11px 14px; border-top: 1px solid rgba(255,255,255,.07); }
      .mic, .snd { display: grid; place-items: center; border-radius: 10px; border: 1px solid rgba(167,139,250,.18); background: rgba(255,255,255,.05); color: #efedf8; }
      .mic { width: 38px; height: 38px; } .snd { width: 34px; height: 34px; }
      .mic svg { width: 17px; height: 17px; fill: currentColor; } .snd svg { width: 14px; height: 14px; fill: currentColor; }
      .mic:hover, .snd:hover { background: rgba(167,139,250,.2); }
      .mic:disabled { opacity: .4; cursor: not-allowed; }
      [data-state="listening"] .mic { background: linear-gradient(140deg,#34d399,#059669); color: #04231a; border-color: transparent; }
      .compose input { flex: 1; min-width: 0; padding: 8px 11px; border-radius: 10px; font-size: 13px;
        background: rgba(7,6,11,.65); border: 1px solid rgba(255,255,255,.08); color: #efedf8; }
      .compose input::placeholder { color: #6b6580; }

      .tools { display: flex; gap: 6px; padding: 0 14px 12px; }
      .tool { flex: 1; padding: 6px 8px; border-radius: 8px; font-size: 11.5px; font-weight: 580;
        background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.07); color: #c7c2d8; }
      .tool:hover:not(:disabled) { background: rgba(167,139,250,.16); color: #fff; }
      .tool:disabled { opacity: .35; cursor: not-allowed; }

      @media (prefers-reduced-motion: reduce) { .ring, .orb { animation: none !important; transition: none !important; } }
    </style>

    <div class="wrap" id="wrap" data-state="idle">
      <button class="orb" id="orb" aria-expanded="false" title="Ask Sightline about this form">
        <span class="ring"></span>
        <svg viewBox="0 0 48 48" aria-hidden="true">
          <circle cx="24" cy="24" r="15" fill="none" stroke="currentColor" stroke-width="2.4" opacity=".85"/>
          <circle cx="24" cy="24" r="6" fill="currentColor"/>
        </svg>
        <span class="sr">Ask Sightline about this form</span>
      </button>

      <section class="panel" id="panel" aria-label="Sightline assistant">
        <header class="head"><span class="dot"></span><span class="st" id="st">Ready</span>
          <button class="x" id="close" aria-label="Close Sightline">✕</button></header>
        <div class="thread" id="thread" role="log" aria-live="polite">
          <p class="hint" id="hint">Ask me about this form. Click into a field and ask “what is this?”, or try one below.</p>
        </div>
        <div class="chips" id="chips"></div>
        <form class="compose" id="compose">
          <button type="button" class="mic" id="mic" aria-label="Speak to Sightline">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          </button>
          <input id="text" type="text" placeholder="Ask about this form…" aria-label="Ask Sightline about this form" autocomplete="off">
          <button type="submit" class="snd" aria-label="Send"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 10l15-7-5 7 5 7z"/></svg></button>
        </form>
        <div class="tools">
          <button class="tool" id="stop" disabled>Stop</button>
          <button class="tool" id="repeat" disabled>Repeat</button>
          <button class="tool" id="field">This field</button>
        </div>
      </section>
    </div>`;

  const $ = (id) => root.getElementById(id);
  const A = { state: 'idle', open: false, audio: null, lastReply: null, rec: null, stream: null, chunks: [], connected: false };

  const LABEL = { idle: 'Ready', listening: 'Listening…', processing: 'Thinking…', speaking: 'Speaking', error: 'Something went wrong' };
  function setState(s) {
    A.state = s;
    $('wrap').dataset.state = s;
    $('st').textContent = LABEL[s] || s;
    $('stop').disabled = s !== 'speaking';
    $('repeat').disabled = !A.lastReply;
  }

  function turn(who, text, cls = '') {
    $('hint')?.remove();
    const d = document.createElement('div');
    d.className = `turn ${who === 'you' ? 'you' : 'sl'} ${cls}`.trim();
    const w = document.createElement('span');
    w.className = 'who'; w.textContent = who === 'you' ? 'You' : 'Sightline';
    d.append(w, document.createTextNode(text));
    $('thread').append(d);
    $('thread').scrollTop = $('thread').scrollHeight;
    while ($('thread').children.length > 30) $('thread').firstElementChild.remove();
    return d;
  }

  /* ---------------- speaking ---------------- */

  function stopSpeaking() {
    if (A.audio) { A.audio.pause(); A.audio.src = ''; A.audio = null; }
    if (A.state === 'speaking') setState('idle');
  }

  async function speak(replyId) {
    if (!replyId) return setState('idle');
    stopSpeaking();
    const r = await send({ type: 'SL_BG_SPEAK', replyId });
    if (!r?.ok) return setState('idle');          // the words are already on screen
    try {
      const bytes = Uint8Array.from(atob(r.audio), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: r.type || 'audio/mpeg' }));
      const audio = new Audio(url);
      A.audio = audio;
      audio.addEventListener('ended', () => { URL.revokeObjectURL(url); if (A.state === 'speaking') setState('idle'); });
      setState('speaking');
      await audio.play();
    } catch { setState('idle'); }
  }

  /* ---------------- asking ---------------- */

  async function ask(text) {
    const said = String(text || '').trim();
    if (!said) return;
    turn('you', said);
    setState('processing');

    const r = await send({
      type: 'SL_BG_ASK', text: said,
      currentFieldSid: window.__sightline?.currentFieldSid?.() || null,
    });

    if (!r?.ok) {
      turn('sl', r?.error === 'not_connected'
        ? 'I am not paired with a Sightline session yet. Click the Sightline icon in the toolbar and press “Use my open dashboard session”.'
        : 'I could not reach Sightline. Is the app running?', 'err');
      setState('error'); setTimeout(() => setState('idle'), 2200);
      return;
    }

    const a = r.answer || {};
    if (a.say || a.caption) turn('sl', a.say || a.caption);

    // Move the page's focus to whatever is being discussed, then act.
    if (a.action?.type === 'focusField' && a.action.sid) window.__sightline?.focusField?.(a.action.sid);
    if (a.action && !['repeat', 'stop', 'rate'].includes(a.action.type)) await send({ type: 'SL_BG_ACT', action: a.action });
    if (a.action?.type === 'stop') { stopSpeaking(); return; }
    if (a.action?.type === 'repeat') { return speak(A.lastReply); }

    A.lastReply = a.replyId || A.lastReply;
    $('repeat').disabled = !A.lastReply;
    if (a.replyId) await speak(a.replyId); else setState('idle');
  }

  /* ---------------- listening ---------------- */

  const MIME = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
    .find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';

  async function listen() {
    if (A.state === 'listening') { A.rec?.stop(); return; }
    stopSpeaking();

    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      turn('sl', 'This page cannot record audio. You can still type your question.', 'err');
      return $('text').focus();
    }
    try {
      A.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      // Microphone permission is per-website, so a site may simply refuse.
      turn('sl', err?.name === 'NotAllowedError'
        ? 'This website has not been given microphone permission. Allow it in the padlock menu, or type your question here — it works just as well.'
        : 'I could not open a microphone here. Type your question instead.', 'err');
      $('text').focus();
      setState('error'); setTimeout(() => setState('idle'), 2600);
      return;
    }

    A.chunks = [];
    A.rec = new MediaRecorder(A.stream, MIME ? { mimeType: MIME } : undefined);
    A.rec.ondataavailable = (e) => { if (e.data?.size) A.chunks.push(e.data); };
    A.rec.onstop = () => finish();
    A.rec.start();
    setState('listening');
    setTimeout(() => { if (A.state === 'listening') A.rec?.stop(); }, 12000);
  }

  async function finish() {
    const type = A.rec?.mimeType || MIME || 'audio/webm';
    const blob = new Blob(A.chunks, { type });
    A.chunks = [];
    try { A.stream?.getTracks().forEach((t) => t.stop()); } catch { /* stopped */ }
    A.stream = null;

    if (blob.size < 1500) { setState('idle'); return turn('sl', 'I did not hear anything. Try again, or type it.', 'err'); }
    setState('processing');

    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));

    const r = await send({ type: 'SL_BG_TRANSCRIBE', audio: btoa(bin), mime: type });
    if (!r?.ok) {
      turn('sl', r?.message || 'I could not make out that recording. Try again, or type it.', 'err');
      setState('error'); setTimeout(() => setState('idle'), 2400);
      return;
    }
    await ask(r.text);
  }

  /* ---------------- wiring ---------------- */

  function open(focus = true) {
    A.open = true; $('panel').classList.add('open');
    $('orb').setAttribute('aria-expanded', 'true');
    if (focus) $('text').focus();
  }
  function close() {
    A.open = false; $('panel').classList.remove('open');
    $('orb').setAttribute('aria-expanded', 'false');
    stopSpeaking();
    if (A.state === 'listening') A.rec?.stop();
  }

  $('orb').addEventListener('click', () => (A.open ? close() : open()));
  $('close').addEventListener('click', () => { close(); $('orb').focus(); });
  $('mic').addEventListener('click', () => { open(false); listen(); });
  $('stop').addEventListener('click', stopSpeaking);
  $('repeat').addEventListener('click', () => speak(A.lastReply));
  $('field').addEventListener('click', () => { open(false); ask('What is this field asking me?'); });
  $('compose').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('text').value.trim();
    if (!v) return;
    $('text').value = '';
    ask(v);
  });

  for (const q of ['What is this field asking me?', 'Why do they need it?', 'What should I enter next?', 'Explain this page']) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.textContent = q;
    b.addEventListener('click', () => { open(false); ask(q); });
    $('chips').append(b);
  }

  // Shown only once the extension has paired this tab with a session.
  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (msg?.type === 'SL_ASSISTANT_READY') {
      A.connected = true;
      if (!host.isConnected) (document.body || document.documentElement).append(host);
      reply?.({ ok: true });
      return true;
    }
    return undefined;
  });

  // If this tab is already paired (a reload, say), bring it straight back.
  send({ type: 'SL_BG_SESSION' }).then((r) => {
    if (r?.ok && !host.isConnected) (document.body || document.documentElement).append(host);
  });

  setState('idle');
})();
