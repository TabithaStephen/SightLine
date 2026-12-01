/** SIGHTLINE — popup: pair with a dashboard session and scan the current page. */

const API = 'http://localhost:4517';
const $ = (id) => document.getElementById(id);

const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) => resolve(r ?? { ok: false, error: 'No response from Sightline.' })));

function message(text, kind = 'err') {
  $('msg-slot').innerHTML = `<div class="msg ${kind}">${String(text).replace(/[<>&]/g, '')}</div>`;
}
function clearMessage() { $('msg-slot').innerHTML = ''; }

function setStatus(tone, title, sub = '') {
  $('dot').className = `dot ${tone}`;
  $('status').textContent = title;
  $('sub').textContent = sub;
}

function showStats(summary) {
  if (!summary) return $('stats').classList.add('hide');
  $('stats').classList.remove('hide');
  $('n-prop').textContent = summary.proposed ?? 0;
  $('n-total').textContent = summary.total ?? 0;
  $('n-prot').textContent = summary.sensitive ?? 0;
}

async function refresh() {
  const s = await send({ type: 'SL_BG_STATE' });

  if (!s.ok || !s.serverUp) {
    setStatus('bad', 'Sightline server not running', 'Start it with: npm start');
    $('connect-view').classList.remove('hide');
    $('active-view').classList.add('hide');
    return;
  }

  const onWebPage = /^https?:/.test(s.tabUrl || '');
  if (s.sessionId && s.status && s.status !== 'stopped') {
    $('connect-view').classList.add('hide');
    $('active-view').classList.remove('hide');
    const tone = s.status === 'filled' ? 'ok' : 'ok';
    setStatus(tone, `Connected · ${s.code || 'session'}`, s.host ? `Reading ${s.host}` : 'Waiting for the page');
    showStats(s.summary);
  } else {
    $('connect-view').classList.remove('hide');
    $('active-view').classList.add('hide');
    showStats(null);
    if (!onWebPage) setStatus('warn', 'Not a web page', 'Open a website with a form, then connect.');
    else setStatus('', 'Ready to connect', 'Enter your dashboard pairing code.');
  }
}

async function connect(code) {
  clearMessage();
  $('btn-connect').disabled = $('btn-latest').disabled = true;
  setStatus('warn', 'Connecting…', 'Reading the fields on this page');
  const r = await send({ type: 'SL_BG_CONNECT', code: code || null });
  $('btn-connect').disabled = $('btn-latest').disabled = false;

  if (!r.ok) {
    setStatus('bad', 'Could not connect', '');
    message(r.error || 'Unknown problem.');
    return;
  }
  setStatus('ok', `Scanned ${r.host || 'the page'}`, r.spoken || '');
  showStats(r.summary);
  message('Fields sent to your dashboard. Approve there to fill.', 'good');
  setTimeout(refresh, 900);
}

$('btn-connect').addEventListener('click', () => {
  const code = $('code').value.trim().toUpperCase();
  if (code.length !== 6) return message('Enter the 6-character code shown on your dashboard.');
  connect(code);
});
$('btn-latest').addEventListener('click', () => connect(null));
$('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-connect').click(); });

$('btn-rescan').addEventListener('click', async () => {
  clearMessage();
  $('btn-rescan').disabled = true;
  const r = await send({ type: 'SL_BG_RESCAN' });
  $('btn-rescan').disabled = false;
  if (!r.ok) return message(r.error || 'Re-scan failed.');
  showStats(r.summary);
  message('Page re-scanned.', 'good');
});

$('btn-disconnect').addEventListener('click', async () => {
  await send({ type: 'SL_BG_DISCONNECT' });
  clearMessage();
  refresh();
});

$('btn-dash').addEventListener('click', () => chrome.tabs.create({ url: `${API}/` }));

refresh();
