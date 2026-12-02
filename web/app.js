/**
 * SIGHTLINE — dashboard
 *
 * The user's side of the bridge. It holds the profile (in sessionStorage only),
 * shows what the extension found on the external page, and is the ONLY place an
 * approval can be given. Live updates arrive over Server-Sent Events.
 */

const API = '';
const LS_PROFILE = 'sightline.profile';     // sessionStorage — cleared when the tab closes
const LS_SESSION = 'sightline.sessionId';

const $  = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PROFILE_KEYS = ['fullName', 'email', 'phone', 'dateOfBirth', 'pronouns', 'addressLine1', 'addressLine2',
  'city', 'state', 'postalCode', 'country', 'jobTitle', 'company', 'yearsExperience', 'howHeard', 'linkedin', 'website', 'summary'];

const SAMPLE = {
  fullName: 'Tabitha Stephen', email: 'tabitha.stephen@example.com', phone: '+919876543210',
  dateOfBirth: '1998-04-17', pronouns: 'she/her',
  addressLine1: '14 Gandhi Street', addressLine2: 'Flat 3B, near Anna Park',
  city: 'Chennai', state: 'Tamil Nadu', postalCode: '600001', country: 'India',
  jobTitle: 'Logistics Analyst', company: 'Meridian Freight', yearsExperience: '4',
  howHeard: 'LinkedIn', linkedin: 'linkedin.com/in/tabithastephen', website: 'tabitha.dev',
  summary: 'I am a logistics analyst with four years of experience coordinating freight movements across South India. I specialise in route optimisation and vendor coordination, and I am looking for a role where I can take on more ownership of planning.',
};

const state = { sessionId: null, session: null, prefs: {}, view: 'profile', es: null, spokenOnce: new Set() };

/* ================================================================
   Plumbing
   ================================================================ */

async function api(path, options = {}) {
  const res = await fetch(API + path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.message || `Request failed (${res.status})`), { status: res.status, body });
  return body;
}

function toast(title, sub = '', tone = '') {
  const el = document.createElement('div');
  el.className = `toast ${tone}`;
  el.innerHTML = `<span class="tdot"></span><div><b>${esc(title)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div>`;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 5200);
}

function announce(text) {
  $('#announcer').textContent = '';
  setTimeout(() => { $('#announcer').textContent = text; }, 60);
}

/* ---------- speech: a real accessibility affordance ---------- */
function speak(text, force = false) {
  if (!force && state.prefs.speechEnabled !== 'true') return;
  if (!('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = Number(state.prefs.speechRate || 1);
    u.pitch = 1;
    speechSynthesis.speak(u);
  } catch { /* voice unavailable; the aria-live region still carries it */ }
}

/* ================================================================
   Views
   ================================================================ */

const VIEWS = ['profile', 'connect', 'review', 'result', 'safety', 'settings', 'activity'];
const TITLES = { profile: 'Your profile', connect: 'Connect a page', review: 'Review and approve', result: 'Result', safety: 'Safety and privacy', settings: 'Settings', activity: 'Activity' };

function show(view) {
  if (!VIEWS.includes(view)) return;
  state.view = view;
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== view;
  $$('#steps button, .rail nav button').forEach((b) => {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'step');
    else b.removeAttribute('aria-current');
  });
  if (view === 'activity') loadActivity();
  announce(TITLES[view]);
  $('#main').scrollIntoView({ block: 'start', behavior: state.prefs.reduceMotion === 'true' ? 'auto' : 'smooth' });
}

$$('.rail nav button').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));

function markStepsDone() {
  const s = state.session;
  const done = {
    profile: !!(s?.hasProfile || Object.keys(readProfile()).length),
    connect: !!s?.extensionConnected,
    review: !!(s?.fields?.some((f) => f.approved) || s?.lastFillReport),
    result: !!s?.lastFillReport,
  };
  $$('#steps button').forEach((b) => b.classList.toggle('done', !!done[b.dataset.view]));
}

/* ================================================================
   Profile — sessionStorage only
   ================================================================ */

function readProfile() {
  try { return JSON.parse(sessionStorage.getItem(LS_PROFILE) || '{}'); } catch { return {}; }
}
function writeProfile(p) {
  try { sessionStorage.setItem(LS_PROFILE, JSON.stringify(p)); } catch { /* private mode */ }
}
function profileFromForm() {
  const p = {};
  for (const k of PROFILE_KEYS) {
    const el = $(`#p-${k}`);
    const v = (el?.value || '').trim();
    if (v) p[k] = v;
  }
  return p;
}
function fillProfileForm(p) {
  for (const k of PROFILE_KEYS) { const el = $(`#p-${k}`); if (el) el.value = p[k] || ''; }
  const n = Object.keys(p).length;
  $('#profile-count').textContent = n ? `${n} detail${n === 1 ? '' : 's'} held in this tab only` : 'Nothing saved yet';
}

async function saveProfile({ advance = true } = {}) {
  const p = profileFromForm();
  if (!Object.keys(p).length) { toast('Nothing to save', 'Add at least your name or email.', 'warn'); return; }
  writeProfile(p);
  await ensureSession();
  state.session = await api(`/api/sessions/${state.sessionId}/profile`, { method: 'PUT', body: JSON.stringify(p) });
  fillProfileForm(p);
  render();
  toast('Profile saved for this session', `${Object.keys(p).length} details, kept in memory only.`, 'ok');
  speak(`Profile saved. ${Object.keys(p).length} details are held for this session only.`);
  if (advance) show('connect');
}

$('#profile-form').addEventListener('submit', (e) => { e.preventDefault(); saveProfile(); });
$('#btn-sample').addEventListener('click', () => {
  fillProfileForm(SAMPLE);
  toast('Sample details loaded', 'Edit anything, then save.', '');
});
$('#btn-clear-profile').addEventListener('click', () => {
  fillProfileForm({});
  sessionStorage.removeItem(LS_PROFILE);
  toast('Profile cleared', 'Nothing is left in this tab.', 'ok');
});

/* ================================================================
   Session + live stream
   ================================================================ */

async function ensureSession() {
  if (state.sessionId) {
    try { state.session = await api(`/api/sessions/${state.sessionId}`); return state.session; }
    catch (e) { if (e.status !== 404) throw e; state.sessionId = null; }
  }
  const saved = sessionStorage.getItem(LS_SESSION);
  if (saved) {
    try { state.session = await api(`/api/sessions/${saved}`); state.sessionId = saved; connectStream(); return state.session; }
    catch { sessionStorage.removeItem(LS_SESSION); }
  }
  state.session = await api('/api/sessions', { method: 'POST' });
  state.sessionId = state.session.id;
  sessionStorage.setItem(LS_SESSION, state.sessionId);
  connectStream();

  const p = readProfile();
  if (Object.keys(p).length) {
    state.session = await api(`/api/sessions/${state.sessionId}/profile`, { method: 'PUT', body: JSON.stringify(p) });
  }
  return state.session;
}

function connectStream() {
  state.es?.close();
  const es = new EventSource(`/api/sessions/${state.sessionId}/stream`);
  state.es = es;
  es.onmessage = (ev) => {
    try {
      const prev = state.session;
      state.session = JSON.parse(ev.data);
      reactToChange(prev, state.session);
      render();
    } catch { /* malformed frame; next one will do */ }
  };
  es.addEventListener('ended', () => { es.close(); });
  es.onerror = () => { setPill('#pill-server', 'wait', 'Server'); };
}

/** Narrate and nudge the user when something meaningful happens. */
function reactToChange(prev, now) {
  if (!now) return;

  if (!prev?.extensionConnected && now.extensionConnected) {
    toast('Extension connected', now.host ? `Reading ${now.host}` : '', 'ok');
    speak(`Sightline is connected to ${now.host || 'the page'}.`);
  }

  const key = `scan:${now.host}:${now.summary?.total}:${now.updatedAt}`;
  if (now.summary && prev?.status !== 'scanned' && now.status === 'scanned' && !state.spokenOnce.has(key)) {
    state.spokenOnce.add(key);
    toast('Page scanned', `${now.summary.total} fields found, ${now.summary.proposed} ready to fill.`, 'ok');
    if (state.prefs.autoReadSummary === 'true') speak(now.spoken);
    announce(now.spoken || '');
    if (['profile', 'connect'].includes(state.view)) show('review');
  }

  if (prev?.status !== 'filled' && now.status === 'filled' && now.lastFillReport) {
    const r = now.lastFillReport;
    const msg = `${r.filled.length} field${r.filled.length === 1 ? '' : 's'} filled and verified.`
      + (r.failed.length ? ` ${r.failed.length} could not be filled.` : '')
      + (r.mismatched.length ? ` ${r.mismatched.length} were changed by the page.` : '')
      + ' Nothing has been submitted.';
    toast('Fill complete', msg, r.failed.length || r.mismatched.length ? 'warn' : 'ok');
    speak(msg);
    announce(msg);
    show('result');
  }

  if (prev?.lastFillReport?.kind !== 'undo' && now.lastFillReport?.kind === 'undo') {
    toast('Undone', `${now.lastFillReport.filled.length} fields put back as they were.`, 'ok');
    speak('Undone. The page is back as it was.');
  }
}

function setPill(sel, tone, label) {
  const el = $(sel);
  el.querySelector('.dot').className = `dot ${tone}`;
  el.querySelector('span:last-child').textContent = label;
}

/* ================================================================
   Render
   ================================================================ */

function render() {
  const s = state.session;
  $('#pair-code').textContent = s?.code || '••••••';
  setPill('#pill-server', 'live', 'Server live');
  setPill('#pill-ext', s?.extensionConnected ? 'live' : 'wait',
    s?.extensionConnected ? (s.host ? `On ${s.host}` : 'Connected') : 'Awaiting extension');

  const n = s?.profileFieldCount || Object.keys(readProfile()).length;
  $('#profile-count').textContent = n ? `${n} detail${n === 1 ? '' : 's'} held in this tab only` : 'Nothing saved yet';

  renderTimeline();
  renderReview();
  renderResult();
  markStepsDone();
}

function timeAgo(ts) {
  const d = Math.round((Date.now() - ts) / 1000);
  if (d < 5) return 'just now';
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  return new Date(ts).toLocaleTimeString();
}

function renderTimeline() {
  const ev = state.session?.events || [];
  const tone = { connect: 't-ok', scan: '', fill: '', verify: 't-ok', undo: 't-warn', stop: 't-bad', approval: '', profile: '', session: '' };
  $('#timeline').innerHTML = ev.length
    ? [...ev].reverse().map((e) => `<li class="${tone[e.kind] || ''}">${esc(e.message)}<time>${esc(timeAgo(e.at))}</time></li>`).join('')
    : '<li>Waiting for the extension to connect…<time>—</time></li>';
}

/* ---------------- review ---------------- */

const STATUS_META = {
  proposed:  { cls: '', badge: '', label: '' },
  filled:    { cls: 'is-filled', badge: '<span class="badge ok">Filled</span>' },
  blocked:   { cls: 'is-blocked', badge: '<span class="badge prot">Protected</span>' },
  missing:   { cls: '', badge: '<span class="badge conf">Needs you</span>' },
  unmatched: { cls: '', badge: '<span class="badge conf">Not recognised</span>' },
  failed:    { cls: 'is-failed', badge: '<span class="badge bad">Failed</span>' },
  mismatch:  { cls: 'is-mismatch', badge: '<span class="badge bad">Changed by page</span>' },
};

function fieldCard(f) {
  const meta = STATUS_META[f.status] || STATUS_META.proposed;
  const canApprove = f.fillable && !f.sensitive;
  const isLong = f.tag === 'textarea' || (f.value || '').length > 90;

  const valueControl = canApprove
    ? (isLong
      ? `<textarea class="f-value" data-sid="${esc(f.sid)}" aria-label="Value for ${esc(f.name)}">${esc(f.value)}</textarea>`
      : `<input class="f-value" type="text" data-sid="${esc(f.sid)}" value="${esc(f.value)}" aria-label="Value for ${esc(f.name)}">`)
    : '';

  return `
  <article class="fcard ${meta.cls} ${f.approved ? 'is-approved' : ''}" data-sid="${esc(f.sid)}">
    <div class="fcard-top">
      <div class="fcard-main">
        <h4 class="fcard-name">
          ${esc(f.name)}
          ${f.required ? '<span class="badge req">Required</span>' : ''}
          ${f.categoryLabel ? `<span class="badge cat">${esc(f.categoryLabel)}</span>` : ''}
          ${meta.badge || ''}
          ${f.confidence && f.status === 'proposed' ? `<span class="badge conf">${Math.round(f.confidence * 100)}% sure</span>` : ''}
        </h4>
        <p class="fcard-explain">${esc(f.explanation)}</p>
        ${f.note ? `<p class="fcard-note">${esc(f.note)}</p>` : ''}
        ${f.optionText && f.optionText !== f.value ? `<p class="fcard-note" style="color:var(--muted)">Will choose: “${esc(f.optionText)}”</p>` : ''}
      </div>
      ${canApprove ? `
      <label class="switch" title="Approve this value">
        <input type="checkbox" class="f-approve" data-sid="${esc(f.sid)}" ${f.approved ? 'checked' : ''}
               ${f.status === 'filled' ? 'disabled' : ''}
               aria-label="Approve the value for ${esc(f.name)}">
        <span class="track"></span>
        <span class="stxt">${f.approved ? 'Approved' : 'Approve'}</span>
      </label>` : ''}
    </div>
    ${valueControl ? `<div class="value-row"><span class="vlab">Value</span>${valueControl}</div>` : ''}
  </article>`;
}

function renderReview() {
  const s = state.session;
  const body = $('#review-body');

  if (!s?.summary || !s.fields?.length) {
    body.innerHTML = `
      <div class="card empty">
        <div class="empty-art" aria-hidden="true"><span class="ring"></span><span class="ring"></span><span class="ring"></span><span class="core"></span></div>
        <h3>No page connected yet</h3>
        <p>Open a website with a form, then pair the Sightline extension using the code on step two. The fields it finds will appear here, each one explained.</p>
        <div class="actions">
          <button class="btn btn-primary" onclick="document.querySelector('[data-view=connect]').click()">Go to pairing</button>
          <button class="btn btn-ghost" id="btn-open-demo-2">Open the practice site</button>
        </div>
      </div>`;
    $('#btn-open-demo-2')?.addEventListener('click', openDemo);
    return;
  }

  const su = s.summary;
  const approvedCount = s.fields.filter((f) => f.approved).length;
  const perField = state.prefs.requirePerFieldApproval !== 'false';

  $('#review-lede').textContent = `Sightline found ${su.total} fields on ${s.host || 'the page'}. Each one is explained below. Nothing is typed into the page until you approve it.`;

  const order = { proposed: 0, missing: 1, unmatched: 2, blocked: 3, filled: 4, failed: 5, mismatch: 6 };
  const sorted = [...s.fields].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));

  body.innerHTML = `
    <div class="summary-bar">
      <div class="tile v"><b>${su.proposed}</b><span>Ready to fill</span></div>
      <div class="tile"><b>${su.total}</b><span>Fields found</span></div>
      <div class="tile w"><b>${su.blocked}</b><span>Protected</span></div>
      <div class="tile"><b>${su.missing + su.unmatched}</b><span>Left for you</span></div>
      <div class="tile g"><b>${approvedCount}</b><span>Approved</span></div>
    </div>

    <div class="card">
      <h3>What Sightline found</h3>
      <p class="hint">Reading ${esc(s.host || 'the page')}${s.pageTitle ? ` — “${esc(s.pageTitle)}”` : ''}. You can edit any proposed value before approving it.</p>
      <div class="field-list">${sorted.map(fieldCard).join('')}</div>

      <div class="actions sticky">
        <button class="btn btn-primary btn-lg" id="btn-fill" ${approvedCount ? '' : 'disabled'}>
          Fill ${approvedCount || ''} approved field${approvedCount === 1 ? '' : 's'}
        </button>
        ${perField ? '' : '<button class="btn btn-ghost" id="btn-approve-all">Approve all safe fields</button>'}
        <button class="btn btn-ghost" id="btn-approve-all2" ${perField ? '' : 'hidden'}>Approve all safe fields</button>
        <button class="btn btn-ghost" id="btn-unapprove-all">Clear approvals</button>
        <button class="btn btn-ghost" id="btn-read">Read aloud</button>
        <span class="spacer"></span>
        <span class="pill"><span class="dot ${approvedCount ? 'live' : 'wait'}"></span><span>${approvedCount} of ${su.proposed} approved</span></span>
      </div>
    </div>`;

  wireReview();
}

function wireReview() {
  $$('.f-approve').forEach((cb) => cb.addEventListener('change', async () => {
    const sid = cb.dataset.sid;
    const valEl = document.querySelector(`.f-value[data-sid="${sid}"]`);
    try {
      if (cb.checked && valEl) {
        await api(`/api/sessions/${state.sessionId}/field/${encodeURIComponent(sid)}`, { method: 'PATCH', body: JSON.stringify({ value: valEl.value }) });
      }
      state.session = await api(`/api/sessions/${state.sessionId}/approve`, { method: 'POST', body: JSON.stringify({ sids: [sid], approved: cb.checked }) });
      render();
    } catch (e) { toast('Could not record that', e.message, 'bad'); }
  }));

  $$('.f-value').forEach((inp) => inp.addEventListener('change', async () => {
    try {
      state.session = await api(`/api/sessions/${state.sessionId}/field/${encodeURIComponent(inp.dataset.sid)}`, { method: 'PATCH', body: JSON.stringify({ value: inp.value }) });
      render();
    } catch (e) { toast('Could not save that value', e.message, 'bad'); }
  }));

  $('#btn-fill')?.addEventListener('click', doFill);
  $('#btn-approve-all')?.addEventListener('click', () => approveAll(true));
  $('#btn-approve-all2')?.addEventListener('click', () => approveAll(true));
  $('#btn-unapprove-all')?.addEventListener('click', () => approveAll(false));
  $('#btn-read')?.addEventListener('click', readAloud);
}

async function approveAll(approved) {
  const sids = (state.session?.fields || []).filter((f) => f.fillable && !f.sensitive).map((f) => f.sid);
  if (!sids.length) return toast('Nothing to approve', 'No safe values were proposed.', 'warn');
  state.session = await api(`/api/sessions/${state.sessionId}/approve`, { method: 'POST', body: JSON.stringify({ sids, approved }) });
  render();
  const msg = approved ? `${sids.length} fields approved. Press F to fill them.` : 'Approvals cleared.';
  toast(approved ? 'Approved' : 'Cleared', msg, 'ok');
  speak(msg);
}

async function doFill() {
  try {
    $('#btn-fill').disabled = true;
    $('#btn-fill').textContent = 'Filling…';
    await api(`/api/sessions/${state.sessionId}/fill`, { method: 'POST' });
    speak('Filling the approved fields now.');
  } catch (e) {
    toast('Could not fill', e.message, 'bad');
    render();
  }
}

function readAloud() {
  const s = state.session;
  if (!s?.spoken) return speak('Nothing has been scanned yet.', true);
  const detail = (s.fields || []).filter((f) => f.status === 'proposed')
    .map((f) => `${f.name}: ${f.value}`).join('. ');
  speak(`${s.spoken} ${detail ? `The proposed values are. ${detail}.` : ''}`, true);
}

/* ---------------- result ---------------- */

function renderResult() {
  const s = state.session;
  const r = s?.lastFillReport;
  const body = $('#result-body');

  if (!r) {
    body.innerHTML = `
      <div class="card empty">
        <div class="empty-art" aria-hidden="true"><span class="ring"></span><span class="ring"></span><span class="ring"></span><span class="core"></span></div>
        <h3>Nothing filled yet</h3>
        <p>Once you approve some values and press Fill, Sightline will read each field back from the page and show you exactly what landed.</p>
      </div>`;
    return;
  }

  const row = (x, tone) => `
    <article class="fcard ${tone}">
      <div class="fcard-top"><div class="fcard-main">
        <h4 class="fcard-name">${esc(x.name || 'Field')}</h4>
        <p class="fcard-explain">
          ${x.actual ? `The page now holds <strong>“${esc(x.actual)}”</strong>.` : 'The field is still empty.'}
          ${x.reason ? ` ${esc(x.reason)}.` : ''}
          ${x.expected && x.actual && x.expected !== x.actual ? ` You approved “${esc(x.expected)}”.` : ''}
        </p>
      </div></div>
    </article>`;

  const isUndo = r.kind === 'undo';
  body.innerHTML = `
    <div class="summary-bar">
      <div class="tile g"><b>${r.filled.length}</b><span>${isUndo ? 'Restored' : 'Filled & verified'}</span></div>
      <div class="tile r"><b>${r.failed.length}</b><span>Could not fill</span></div>
      <div class="tile w"><b>${r.mismatched.length}</b><span>Changed by page</span></div>
      <div class="tile"><b>${s.summary?.sensitive ?? 0}</b><span>Protected</span></div>
    </div>

    <div class="card">
      <h3>${isUndo ? 'Undo complete' : 'Verified on the page'}</h3>
      <p class="hint">
        ${isUndo
          ? 'Every field Sightline touched has been put back to the value it had before.'
          : `Sightline read each field back from ${esc(s.host || 'the page')} after typing. <strong>Nothing has been submitted</strong> — press the site's own submit button yourself when you are ready.`}
      </p>
      <div class="field-list">
        ${r.filled.map((x) => row(x, 'is-filled')).join('')}
        ${r.mismatched.map((x) => row(x, 'is-mismatch')).join('')}
        ${r.failed.map((x) => row(x, 'is-failed')).join('')}
      </div>
      <div class="actions sticky">
        <button class="btn btn-ok btn-lg" id="btn-undo" ${s.canUndo ? '' : 'disabled'}>Undo everything</button>
        <button class="btn btn-ghost" id="btn-back-review">Back to review</button>
        <button class="btn btn-ghost" id="btn-read-result">Read aloud</button>
        <span class="spacer"></span>
        <button class="btn btn-danger" id="btn-stop-2">Stop &amp; discard</button>
      </div>
    </div>`;

  $('#btn-undo')?.addEventListener('click', async () => {
    try { await api(`/api/sessions/${state.sessionId}/undo`, { method: 'POST' }); speak('Undoing.'); }
    catch (e) { toast('Could not undo', e.message, 'bad'); }
  });
  $('#btn-back-review')?.addEventListener('click', () => show('review'));
  $('#btn-stop-2')?.addEventListener('click', stopAll);
  $('#btn-read-result')?.addEventListener('click', () => {
    speak(`${r.filled.length} fields were filled and verified. ${r.failed.length} could not be filled. ${r.mismatched.length} were changed by the page. Nothing has been submitted.`, true);
  });
}

/* ================================================================
   Connect view actions
   ================================================================ */

function openDemo() { window.open('http://localhost:7731/', '_blank', 'noopener'); }
$('#btn-open-demo').addEventListener('click', openDemo);
$('#demo-link').addEventListener('click', openDemo);

$('#btn-new-code').addEventListener('click', async () => {
  state.es?.close();
  sessionStorage.removeItem(LS_SESSION);
  state.sessionId = null;
  await ensureSession();
  render();
  toast('New pairing code', state.session.code, 'ok');
  speak(`Your new pairing code is ${state.session.code.split('').join(' ')}`);
});

$('#btn-rescan').addEventListener('click', async () => {
  try { await api(`/api/sessions/${state.sessionId}/rescan`, { method: 'POST' }); toast('Re-scanning the page', '', ''); }
  catch (e) { toast('Could not re-scan', e.message, 'bad'); }
});

async function stopAll() {
  if (!state.sessionId) return;
  try { await api(`/api/sessions/${state.sessionId}/stop`, { method: 'POST' }); } catch { /* already gone */ }
  state.es?.close();
  sessionStorage.removeItem(LS_SESSION);
  sessionStorage.removeItem(LS_PROFILE);
  state.sessionId = null; state.session = null;
  fillProfileForm({});
  speechSynthesis?.cancel?.();
  toast('Stopped', 'Everything personal has been discarded.', 'ok');
  announce('Sightline stopped. All personal data discarded.');
  await ensureSession();
  render();
  show('profile');
}
$('#btn-stop').addEventListener('click', stopAll);

/* ================================================================
   Settings
   ================================================================ */

const PREF_IDS = ['speechEnabled', 'autoReadSummary', 'highContrast', 'reduceMotion', 'highlightFilled', 'requirePerFieldApproval'];

function applyPrefs() {
  const p = state.prefs;
  document.documentElement.dataset.contrast = p.highContrast === 'true' ? 'high' : 'normal';
  document.documentElement.dataset.motion = p.reduceMotion === 'true' ? 'reduce' : 'full';
  document.documentElement.style.setProperty('--scale', p.textScale || '1');

  for (const k of PREF_IDS) { const el = $(`#s-${k}`); if (el) el.checked = p[k] === 'true'; }
  $('#s-speechRate').value = p.speechRate || '1';
  $('#s-textScale').value = p.textScale || '1';
  const r = Number(p.speechRate || 1);
  $('#rate-label').textContent = r < 0.9 ? `Slower (${r.toFixed(1)}×)` : r > 1.1 ? `Faster (${r.toFixed(1)}×)` : 'Normal';
  $('#scale-label').textContent = `${Math.round(Number(p.textScale || 1) * 100)}%`;
}

async function savePref(patch) {
  state.prefs = await api('/api/preferences', { method: 'PATCH', body: JSON.stringify(patch) });
  applyPrefs();
}

PREF_IDS.forEach((k) => $(`#s-${k}`).addEventListener('change', (e) => {
  savePref({ [k]: e.target.checked });
  if (k === 'requirePerFieldApproval') render();
}));
$('#s-speechRate').addEventListener('input', (e) => { state.prefs.speechRate = e.target.value; applyPrefs(); });
$('#s-speechRate').addEventListener('change', (e) => savePref({ speechRate: e.target.value }));
$('#s-textScale').addEventListener('input', (e) => { state.prefs.textScale = e.target.value; applyPrefs(); });
$('#s-textScale').addEventListener('change', (e) => savePref({ textScale: e.target.value }));
$('#btn-test-voice').addEventListener('click', () => speak('This is Sightline. I will explain each field on the page, and fill it in only after you approve.', true));

/* ================================================================
   Safety + activity
   ================================================================ */

async function loadSafety() {
  const s = await api('/api/safety');
  $('#safety-never-fill').innerHTML = s.neverFills.map((x) => `<li>${esc(x)}</li>`).join('');
  $('#safety-never-does').innerHTML = s.neverDoes.map((x) => `<li>${esc(x)}</li>`).join('');
}

async function loadActivity() {
  try {
    const [{ activity }, st] = await Promise.all([api('/api/activity'), api('/api/stats')]);
    $('#stat-tiles').innerHTML = `
      <div class="tile v"><b>${st.sessions}</b><span>Sessions</span></div>
      <div class="tile g"><b>${st.fieldsFilled}</b><span>Fields filled</span></div>
      <div class="tile w"><b>${st.fieldsProtected}</b><span>Fields protected</span></div>
      <div class="tile"><b>${st.events}</b><span>Events logged</span></div>`;
    $('#activity-log').innerHTML = activity.length
      ? activity.map((a) => `<li><span class="ev">${esc(a.event)}</span><span class="de">${esc([a.host, a.detail, a.count != null ? `count ${a.count}` : ''].filter(Boolean).join(' · ') || '—')}</span><span class="ts">${esc(new Date(a.ts).toLocaleTimeString())}</span></li>`).join('')
      : '<li><span class="de">No activity yet.</span></li>';
  } catch (e) { toast('Could not load activity', e.message, 'bad'); }
}

$('#btn-clear-activity').addEventListener('click', async () => {
  await api('/api/activity', { method: 'DELETE' });
  loadActivity();
  toast('History cleared', '', 'ok');
});

/* ================================================================
   Keyboard shortcuts
   ================================================================ */

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (e.key === 'Escape') { e.preventDefault(); return stopAll(); }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

  const k = e.key.toLowerCase();
  if (['1', '2', '3', '4'].includes(k)) { e.preventDefault(); return show(VIEWS[Number(k) - 1]); }
  if (k === 'a') { e.preventDefault(); return approveAll(true); }
  if (k === 'f') { e.preventDefault(); return $('#btn-fill') && !$('#btn-fill').disabled && doFill(); }
  if (k === 'u') { e.preventDefault(); return $('#btn-undo') && !$('#btn-undo').disabled && $('#btn-undo').click(); }
  if (k === 'r') { e.preventDefault(); return readAloud(); }
});

/* ================================================================
   A narrow bridge for the voice assistant
   ================================================================

   The assistant must act through exactly the same approval APIs the buttons
   use — no private path, no second code path for consent. */

window.Sightline = {
  sessionId: () => state.sessionId,
  session: () => state.session,
  refresh: async () => {
    if (!state.sessionId) return null;
    state.session = await api(`/api/sessions/${state.sessionId}`);
    render();
    return state.session;
  },
  approve: (sid, approved = true) =>
    api(`/api/sessions/${state.sessionId}/approve`, { method: 'POST', body: JSON.stringify({ sids: [sid], approved }) }),
  approveAll: () => approveAll(true),
  fill: () => api(`/api/sessions/${state.sessionId}/fill`, { method: 'POST' }),
  undo: () => api(`/api/sessions/${state.sessionId}/undo`, { method: 'POST' }),
  highlight: (sid) =>
    api(`/api/sessions/${state.sessionId}/highlight`, { method: 'POST', body: JSON.stringify({ sid }) }),
  show,
  toast,
};

/* ================================================================
   Boot
   ================================================================ */

(async function boot() {
  try {
    state.prefs = await api('/api/preferences');
    applyPrefs();
    await loadSafety();
    fillProfileForm(readProfile());
    await ensureSession();
    render();
    setPill('#pill-server', 'live', 'Server live');
    announce('Sightline is ready. Step one: your profile.');
  } catch (e) {
    setPill('#pill-server', 'off', 'Server offline');
    toast('Cannot reach the Sightline server', 'Start it with: npm start', 'bad');
    console.error(e);
  }
  setInterval(renderTimeline, 15000); // keep "x minutes ago" honest
})();
