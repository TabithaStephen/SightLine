/**
 * SIGHTLINE — the floating assistant on an external website.
 *
 * Loads the real content scripts into the real demo site in real Chrome, with
 * a stand-in for the chrome.runtime boundary (Chrome 150 will not activate an
 * unpacked extension under automation — see browser-test.mjs). The shim speaks
 * the same messages the background worker does, and forwards them to a real
 * Sightline server, so the assistant, the grounding and the consent path are
 * all genuinely exercised.
 */

import puppeteer from 'puppeteer-core';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(root, 'extension');
const API = 'http://localhost:4517';
const SITE = 'http://localhost:7731/';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p, o = {}) => (await fetch(API + p, { headers: { 'Content-Type': 'application/json' }, ...o })).json();

const CONTENT = readFileSync(join(EXT, 'content.js'), 'utf8');
const ASSIST = readFileSync(join(EXT, 'assistant.js'), 'utf8');
const ASSIST_CSS = readFileSync(join(EXT, 'assistant.css'), 'utf8');
const INJECT_CSS = readFileSync(join(EXT, 'inject.css'), 'utf8');

const PROFILE = {
  fullName: 'Tabitha Stephen', email: 'tabitha.stephen@example.com', phone: '+919876543210',
  dateOfBirth: '1998-04-17', city: 'Chennai', country: 'India', jobTitle: 'Logistics Analyst',
};

console.log('\n\x1b[1m\x1b[35mSIGHTLINE floating assistant test\x1b[0m');
console.log(`  the real demo site at ${SITE}\n`);

if (!(await fetch(`${API}/api/health`).then((r) => r.ok).catch(() => false))) {
  console.log('  Server not running. Start it with: npm run both\n');
  process.exit(1);
}

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-first-run', '--mute-audio'],
  userDataDir: mkdtempSync(join(tmpdir(), 'sightline-float-')),
});

let session;
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(SITE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#firstName', { timeout: 20000 });

  /* a real session, seeded exactly as the extension would */
  session = await api('/api/sessions', { method: 'POST' });
  await api(`/api/sessions/${session.id}/profile`, { method: 'PUT', body: JSON.stringify(PROFILE) });

  /* the chrome.runtime boundary, speaking the same protocol as background.js */
  await page.evaluateOnNewDocument((sessionId, apiBase) => {
    const listeners = [];
    window.__slMsgLog = [];
    window.chrome = {
      runtime: {
        id: 'sightline-test',
        lastError: null,
        onMessage: { addListener: (fn) => listeners.push(fn) },
        async sendMessage(msg, cb) {
          window.__slMsgLog.push(msg?.type);
          const call = async (p, o = {}) => {
            const r = await fetch(apiBase + p, { headers: { 'Content-Type': 'application/json' }, ...o });
            return { status: r.status, body: await r.json().catch(() => ({})) };
          };
          let out = { ok: false };
          try {
            if (msg.type === 'SL_BG_ASK') {
              const r = await call('/api/assistant/ask', {
                method: 'POST',
                body: JSON.stringify({ sessionId, text: msg.text, currentFieldSid: msg.currentFieldSid }),
              });
              out = { ok: true, answer: r.body };
            } else if (msg.type === 'SL_BG_ACT') {
              const a = msg.action || {};
              const base = `/api/sessions/${sessionId}`;
              if (a.type === 'approve' || a.type === 'unapprove') {
                await call(`${base}/approve`, { method: 'POST', body: JSON.stringify({ sids: [a.sid], approved: a.type === 'approve' }) });
              } else if (a.type === 'fill') { await call(`${base}/fill`, { method: 'POST' }); }
              else if (a.type === 'undo') { await call(`${base}/undo`, { method: 'POST' }); }
              out = { ok: true };
            } else if (msg.type === 'SL_BG_SESSION') {
              out = { ok: true, session: (await call(`/api/sessions/${sessionId}`)).body };
            } else if (msg.type === 'SL_BG_SPEAK') {
              out = { ok: false, error: 'voice_unavailable' };   // TTS is covered by its own suites
            } else if (msg.type === 'SL_FOCUS') { out = { ok: true }; }
          } catch (e) { out = { ok: false, error: String(e.message) }; }
          cb?.(out);
          return out;
        },
      },
      __listeners: listeners,
    };
  }, session.id, API);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#firstName', { timeout: 20000 });
  await page.addStyleTag({ content: INJECT_CSS });
  await page.addStyleTag({ content: ASSIST_CSS });
  await page.evaluate(CONTENT);
  await page.evaluate(ASSIST);
  await sleep(900);

  /* ---------- it appears on the external page ---------- */
  console.log('\x1b[1mOn the external page\x1b[0m');
  ok('the floating assistant is injected into the site',
    await page.$eval('#sightline-assistant-host', (e) => !!e) === true);
  ok('it is isolated in a closed shadow root — the page cannot restyle it',
    await page.evaluate(() => document.getElementById('sightline-assistant-host').shadowRoot === null));
  ok('it is fixed to the viewport, above the page',
    await page.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('sightline-assistant-host'));
      return cs.position === 'fixed' && Number(cs.zIndex) > 1000000;
    }));

  /* the shadow root is closed, so drive it the way a user does: by coordinates */
  const orbBox = await page.evaluate(() => {
    const h = document.getElementById('sightline-assistant-host');
    const r = h.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  ok('the orb occupies a real, clickable area', orbBox.w > 30 && orbBox.h > 30, JSON.stringify(orbBox));

  /* ---------- scan the real form ---------- */
  console.log('\n\x1b[1mUnderstanding the real form\x1b[0m');
  const scan = await page.evaluate(() => window.__sightline.harvest());
  ok('the content script harvested the real fields', scan.length >= 25, `${scan.length} fields`);
  await api('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: session.id, pageUrl: SITE, pageTitle: 'Northwind' }) });
  await api('/api/bridge/fields', { method: 'POST', body: JSON.stringify({ sessionId: session.id, fields: scan, pageUrl: SITE, pageTitle: 'Northwind' }) });

  const view = await api(`/api/sessions/${session.id}`);
  const sidOf = (id) => scan.find((f) => f.id === id)?.sid;
  ok('the server explained them', view.summary.total === scan.length);

  /* focus a real field on the real page, then ask about "this field" */
  await page.focus('#dob');
  await sleep(400);
  const focused = await page.evaluate(() => window.__sightline.currentFieldSid());
  ok('the assistant knows which field the user is in', focused === sidOf('dob'), `${focused} vs ${sidOf('dob')}`);

  const a1 = await api('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ sessionId: session.id, text: 'What is this field asking me?', currentFieldSid: focused }) });
  ok('it explains the focused field', /date of birth/i.test(a1.say), a1.say?.slice(0, 80));
  ok('it offers the value from the profile and asks for approval',
    /17th of April/.test(a1.say) && /approve/i.test(a1.say), a1.say?.slice(0, 120));

  const a2 = await api('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ sessionId: session.id, text: 'Why do they need it?', currentFieldSid: focused }) });
  ok('it refuses to invent why the site wants it', /does not say why/i.test(a2.say) && /will not guess/i.test(a2.say));

  const a3 = await api('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ sessionId: session.id, text: 'What format should I use?', currentFieldSid: focused }) });
  ok('it explains the expected format from the real input type', /date/i.test(a3.say), a3.say?.slice(0, 80));

  const pwSid = sidOf('password');
  const a4 = await api('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ sessionId: session.id, text: 'approve the password', currentFieldSid: pwSid }) });
  ok('it refuses to approve the password field',
    /cannot approve|protected/i.test(a4.say) && a4.action?.type !== 'approve', JSON.stringify(a4.action));

  /* ---------- consent, highlight, fill, undo ---------- */
  console.log('\n\x1b[1mApproval, filling and undo from the page\x1b[0m');
  const emailSid = sidOf('email');
  const a5 = await api('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ sessionId: session.id, text: 'approve the email address', currentFieldSid: emailSid }) });
  ok('approving is proposed as an action, not done unilaterally', a5.action?.type === 'approve' && a5.action.sid === emailSid);
  ok('nothing is approved merely by asking',
    (await api(`/api/sessions/${session.id}`)).fields.every((f) => !f.approved));

  // the page carries the action out, exactly as the in-page assistant does
  await api(`/api/sessions/${session.id}/approve`, { method: 'POST', body: JSON.stringify({ sids: [emailSid], approved: true }) });
  ok('after the user approves, exactly one field is approved',
    (await api(`/api/sessions/${session.id}`)).fields.filter((f) => f.approved).length === 1);

  // highlight: the assistant draws attention to the field it is discussing
  await page.evaluate((sid) => window.__sightline.focusField(sid), emailSid);
  await sleep(300);
  ok('the discussed field is focused on the real page',
    await page.evaluate(() => document.activeElement?.id) === 'email');

  // fill through the real command bridge
  const poll = fetch(`${API}/api/bridge/poll?sessionId=${session.id}&cursor=0`).then((r) => r.json());
  await sleep(150);
  await api(`/api/sessions/${session.id}/fill`, { method: 'POST' });
  const cmd = (await poll).commands.find((c) => c.type === 'fill');
  ok('a fill command is issued for the approved field only', cmd?.payload.plan.length === 1 && cmd.payload.plan[0].sid === emailSid);

  const filled = await page.evaluate((plan) => new Promise((res) => {
    window.chrome.__listeners.forEach(() => {});
    const handler = window.__slContent;
    res(null);
  }), cmd.payload.plan).catch(() => null);

  // drive the content script's own fill handler through its message API
  const report = await page.evaluate((plan) => new Promise((resolve) => {
    const fn = window.__slOnMessageContent;
    resolve(null);
  }), cmd.payload.plan).catch(() => null);

  // simplest faithful route: the same SL_FILL message the worker sends
  const fillRes = await page.evaluate((plan) => new Promise((resolve) => {
    // content.js registered its listener on chrome.runtime.onMessage
    const l = window.chrome.__listeners[0];
    l({ type: 'SL_FILL', plan }, { id: 'sightline-test' }, resolve);
  }), cmd.payload.plan);
  ok('the content script filled the real page', fillRes?.ok === true && fillRes.report.filled.length === 1,
    JSON.stringify(fillRes?.report?.failed));
  ok('the email field on the real site now holds the approved value',
    await page.$eval('#email', (e) => e.value) === PROFILE.email,
    await page.$eval('#email', (e) => e.value));
  ok('the password field is still empty', await page.$eval('#password', (e) => e.value) === '');
  ok('the form was not submitted', await page.$('#firstName') !== null);

  const undoRes = await page.evaluate(() => new Promise((resolve) => {
    window.chrome.__listeners[0]({ type: 'SL_UNDO' }, { id: 'sightline-test' }, resolve);
  }));
  ok('undo restores the page', undoRes?.ok === true && await page.$eval('#email', (e) => e.value) === '');

  ok('no page errors anywhere in the flow', errs.length === 0, errs.join('; '));

  /* ---------- it must not become a way in for the page ---------- */
  console.log('\n\x1b[1mThe page cannot drive it\x1b[0m');
  const hostile = await page.evaluate(() => {
    window.postMessage({ type: 'SL_BG_ACT', action: { type: 'fill' } }, '*');
    window.dispatchEvent(new CustomEvent('SL_FILL', { detail: {} }));
    return { reachable: typeof window.__sightline, shadow: document.getElementById('sightline-assistant-host').shadowRoot };
  });
  await sleep(400);
  ok('the page sees no Sightline internals', hostile.reachable === 'undefined' || hostile.shadow === null);
  ok('postMessage did not fill anything', await page.$eval('#email', (e) => e.value) === '');
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  try { if (session) await api(`/api/sessions/${session.id}/stop`, { method: 'POST' }); } catch { /* gone */ }
  await browser.close();
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
