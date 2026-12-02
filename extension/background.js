/**
 * SIGHTLINE — background service worker (the bridge)
 *
 * The content script cannot talk to the Sightline API across origins, and the
 * dashboard cannot reach into the page. This worker sits between them:
 *
 *   content script  <--chrome.runtime-->  worker  <--HTTP-->  Sightline API  <--SSE-->  dashboard
 *
 * It keeps itself alive with a 25-second long-poll, which is also how approved
 * fill commands arrive with no polling lag.
 */

const API = 'http://localhost:4517';

let state = { sessionId: null, code: null, tabId: null, cursor: 0, polling: false, stopped: false };

/* ---------------- storage ---------------- */

async function loadState() {
  const saved = await chrome.storage.local.get(['sessionId', 'code', 'tabId', 'cursor']);
  state = { ...state, ...saved };
  return state;
}
async function saveState() {
  await chrome.storage.local.set({ sessionId: state.sessionId, code: state.code, tabId: state.tabId, cursor: state.cursor });
}

/* ---------------- helpers ---------------- */

async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.message || `HTTP ${res.status}`), { status: res.status, body });
  return body;
}

function tabSend(tabId, msg) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, msg, (reply) => {
      if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
      resolve(reply ?? { ok: false, error: 'no_reply' });
    });
  });
}

/** Make sure the content script is actually present (it may be a pre-install tab). */
async function ensureContentScript(tabId) {
  const ping = await tabSend(tabId, { type: 'SL_PING' });
  if (ping.ok) return true;
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['inject.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    const again = await tabSend(tabId, { type: 'SL_PING' });
    return !!again.ok;
  } catch (err) {
    console.warn('[Sightline] cannot inject into this tab:', err?.message);
    return false;
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

/* ---------------- connect & scan ---------------- */

/**
 * Pair this tab with a dashboard session and send it the fields we find.
 * @param {string|null} code  pairing code, or null to attach to the latest session
 */
async function connectAndScan(code) {
  const tab = await activeTab();
  if (!tab?.id) throw new Error('No active tab.');
  if (!/^https?:/.test(tab.url || '')) throw new Error('Sightline only works on ordinary web pages (http or https).');

  // Resolve the session.
  let sessionId;
  if (code) {
    const r = await api(`/api/sessions/by-code/${encodeURIComponent(code)}`);
    sessionId = r.id;
  } else {
    const r = await api('/api/sessions/latest');
    sessionId = r.id;
  }

  const ready = await ensureContentScript(tab.id);
  if (!ready) throw new Error('Sightline could not read this page. Reload the tab and try again.');

  state.sessionId = sessionId;
  state.code = code || null;
  state.tabId = tab.id;
  state.cursor = 0;
  state.stopped = false;
  await saveState();

  await api('/api/bridge/hello', {
    method: 'POST',
    body: JSON.stringify({ sessionId, code, pageUrl: tab.url, pageTitle: tab.title }),
  });

  const scanned = await scanNow();
  startPolling();
  tabSend(tab.id, { type: 'SL_ASSISTANT_READY', host: new URL(tab.url).host }).catch?.(() => {});
  await chrome.action.setBadgeText({ text: String(scanned.count || 0) });
  await chrome.action.setBadgeBackgroundColor({ color: '#7c3aed' });
  return { sessionId, host: new URL(tab.url).host, ...scanned };
}

async function scanNow() {
  if (!state.sessionId || !state.tabId) throw new Error('Not connected.');
  const reply = await tabSend(state.tabId, { type: 'SL_SCAN' });
  if (!reply.ok) throw new Error(reply.error || 'Could not read the page.');

  const r = await api('/api/bridge/fields', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: state.sessionId,
      fields: reply.fields,
      pageUrl: reply.pageUrl,
      pageTitle: reply.pageTitle,
    }),
  });
  return { count: reply.fields.length, summary: r.summary, spoken: r.spoken };
}

/* ---------------- command loop ---------------- */

async function handleCommand(cmd) {
  if (!state.tabId) return;

  if (cmd.type === 'fill') {
    const plan = cmd.payload?.plan || [];
    const reply = await tabSend(state.tabId, { type: 'SL_FILL', plan });
    if (reply.ok && reply.report) {
      await api('/api/bridge/report', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId, report: reply.report }) });
      await chrome.action.setBadgeText({ text: String(reply.report.filled.length) });
      await chrome.action.setBadgeBackgroundColor({ color: reply.report.failed.length ? '#f59e0b' : '#10b981' });
    } else {
      await api('/api/bridge/report', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: state.sessionId,
          report: { kind: 'fill', filled: [], mismatched: [], failed: plan.map((p) => ({ sid: p.sid, name: p.name, expected: p.value, reason: reply.error || 'The page could not be reached' })) },
        }),
      });
    }
    return;
  }

  if (cmd.type === 'undo') {
    const reply = await tabSend(state.tabId, { type: 'SL_UNDO' });
    if (reply.ok && reply.report) {
      await api('/api/bridge/report', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId, report: reply.report }) });
    }
    await chrome.action.setBadgeText({ text: '' });
    return;
  }

  if (cmd.type === 'rescan') { await scanNow(); return; }

  if (cmd.type === 'highlight') {
    await tabSend(state.tabId, { type: 'SL_HIGHLIGHT', sid: cmd.payload?.sid, focus: cmd.payload?.focus });
    return;
  }

  if (cmd.type === 'stop') {
    await tabSend(state.tabId, { type: 'SL_STOP' });
    await chrome.action.setBadgeText({ text: '' });
    state.stopped = true;
    state.sessionId = null; state.tabId = null; state.cursor = 0;
    await saveState();
  }
}

async function startPolling() {
  if (state.polling) return;
  state.polling = true;

  (async function loop() {
    while (state.sessionId && !state.stopped) {
      try {
        const r = await api(`/api/bridge/poll?sessionId=${encodeURIComponent(state.sessionId)}&cursor=${state.cursor}`);
        for (const cmd of r.commands || []) {
          state.cursor = Math.max(state.cursor, cmd.seq);
          await handleCommand(cmd);
          if (state.stopped) break;
        }
        await saveState();
      } catch (err) {
        if (err.status === 404) {   // dashboard session gone
          if (state.tabId) await tabSend(state.tabId, { type: 'SL_STOP' });
          state.sessionId = null; state.tabId = null;
          await chrome.action.setBadgeText({ text: '' });
          await saveState();
          break;
        }
        // Server restarting or asleep — back off, then retry.
        await new Promise((r2) => setTimeout(r2, 2500));
      }
    }
    state.polling = false;
  })();
}

/* ---------------- popup / lifecycle wiring ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Ignore anything that did not come from our own extension pages.
  if (sender.id !== chrome.runtime.id) { reply({ ok: false, error: 'forbidden' }); return true; }

  // The content script telling us which field the user is in. Fire and forget:
  // it is a hint for the assistant, never worth an error.
  if (msg?.type === 'SL_FOCUS') {
    (async () => {
      await loadState();
      if (!state.sessionId) return;
      await api('/api/bridge/focus', {
        method: 'POST',
        body: JSON.stringify({ sessionId: state.sessionId, sid: msg.sid || null }),
      }).catch(() => {});
    })();
    reply({ ok: true });
    return true;
  }

  (async () => {
    try {
      await loadState();
      switch (msg?.type) {
        case 'SL_BG_CONNECT': reply({ ok: true, ...(await connectAndScan(msg.code || null)) }); break;
        case 'SL_BG_RESCAN': reply({ ok: true, ...(await scanNow()) }); break;
        case 'SL_BG_STATE': {
          let serverUp = true, session = null;
          try { session = state.sessionId ? await api(`/api/sessions/${state.sessionId}`) : null; }
          catch (e) { if (e.status !== 404) serverUp = false; }
          const tab = await activeTab();
          reply({ ok: true, serverUp, sessionId: state.sessionId, code: session?.code || state.code, status: session?.status || null,
            summary: session?.summary || null, host: session?.host || null, tabUrl: tab?.url || null, canUndo: session?.canUndo || false });
          break;
        }
        /* ---- the in-page floating assistant ---- */

        case 'SL_BG_ASK': {
          if (!state.sessionId) { reply({ ok: false, error: 'not_connected' }); break; }
          const answer = await api('/api/assistant/ask', {
            method: 'POST',
            body: JSON.stringify({
              sessionId: state.sessionId,
              text: String(msg.text || '').slice(0, 500),
              currentFieldSid: msg.currentFieldSid || null,
            }),
          });
          reply({ ok: true, answer });
          break;
        }

        /* Audio cannot be fetched from the page's origin, so it comes through
           here and goes back as base64 for the page to play. */
        case 'SL_BG_SPEAK': {
          const res = await fetch(`${API}/api/voice/reply/${encodeURIComponent(msg.replyId)}`);
          if (!res.ok) { reply({ ok: false, error: 'voice_unavailable' }); break; }
          const buf = new Uint8Array(await res.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
          reply({ ok: true, audio: btoa(bin), type: 'audio/mpeg' });
          break;
        }

        case 'SL_BG_TRANSCRIBE': {
          const bytes = Uint8Array.from(atob(msg.audio), (c) => c.charCodeAt(0));
          const res = await fetch(`${API}/api/voice/listen`, {
            method: 'POST', headers: { 'Content-Type': msg.mime || 'audio/webm' }, body: bytes,
          });
          const body = await res.json().catch(() => ({}));
          reply(res.ok ? { ok: true, ...body } : { ok: false, error: body.error, message: body.message });
          break;
        }

        /* Approve / fill / undo go through the SAME endpoints the dashboard
           uses, so consent has exactly one implementation. */
        case 'SL_BG_ACT': {
          if (!state.sessionId) { reply({ ok: false, error: 'not_connected' }); break; }
          const a = msg.action || {};
          const base = `/api/sessions/${encodeURIComponent(state.sessionId)}`;
          if (a.type === 'approve' || a.type === 'unapprove') {
            await api(`${base}/approve`, { method: 'POST', body: JSON.stringify({ sids: [a.sid], approved: a.type === 'approve' }) });
          } else if (a.type === 'approveAll') {
            const view = await api(base);
            const sids = (view.fields || []).filter((f) => f.fillable && !f.sensitive).map((f) => f.sid);
            if (sids.length) await api(`${base}/approve`, { method: 'POST', body: JSON.stringify({ sids, approved: true }) });
          } else if (a.type === 'fill') {
            await api(`${base}/fill`, { method: 'POST' });
          } else if (a.type === 'undo') {
            await api(`${base}/undo`, { method: 'POST' });
          } else if (a.type === 'focusField') {
            await api(`${base}/highlight`, { method: 'POST', body: JSON.stringify({ sid: a.sid }) });
          }
          reply({ ok: true });
          break;
        }

        case 'SL_BG_SESSION': {
          if (!state.sessionId) { reply({ ok: false, error: 'not_connected' }); break; }
          reply({ ok: true, session: await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`) });
          break;
        }

        case 'SL_BG_DISCONNECT': {
          if (state.sessionId) await api('/api/bridge/goodbye', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId }) }).catch(() => {});
          if (state.tabId) await tabSend(state.tabId, { type: 'SL_STOP' });
          state.sessionId = null; state.tabId = null; state.cursor = 0; state.stopped = true;
          await saveState();
          await chrome.action.setBadgeText({ text: '' });
          reply({ ok: true });
          break;
        }
        default: reply({ ok: false, error: 'unknown' });
      }
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true; // async reply
});

/** If the paired tab navigates, re-scan the new page automatically. */
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  await loadState();
  if (tabId !== state.tabId || info.status !== 'complete' || !state.sessionId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    await ensureContentScript(tabId);
    await api('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId, pageUrl: tab.url, pageTitle: tab.title }) });
    await scanNow();
  } catch { /* page may not be readable; the popup will show it */ }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadState();
  if (tabId !== state.tabId) return;
  if (state.sessionId) await api('/api/bridge/goodbye', { method: 'POST', body: JSON.stringify({ sessionId: state.sessionId }) }).catch(() => {});
  state.sessionId = null; state.tabId = null;
  await saveState();
  await chrome.action.setBadgeText({ text: '' });
});

chrome.runtime.onStartup.addListener(async () => { await loadState(); if (state.sessionId) startPolling(); });
chrome.runtime.onInstalled.addListener(() => { chrome.action.setBadgeText({ text: '' }); });

loadState().then(() => { if (state.sessionId) startPolling(); });
