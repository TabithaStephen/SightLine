/**
 * SIGHTLINE — browser integration test.
 *
 * Runs the REAL content script (extension/content.js, byte for byte) inside a
 * REAL Chrome, against the REAL external demo site — React 18 with controlled
 * inputs, served from a different origin — and talks to the REAL server.
 *
 * WHAT THIS COVERS: every line of DOM work Sightline does — accessible-name
 * computation, visibility filtering, radio grouping, framework-safe filling,
 * read-back verification, highlighting and undo — plus the server's analysis
 * and safety rules on genuinely harvested fields.
 *
 * WHAT THIS DOES NOT COVER: Chrome's own extension plumbing. Chrome 150 refuses
 * to run unpacked extensions under automation (both --load-extension and the
 * CDP Extensions domain install the id but never activate it), so the
 * chrome.runtime message boundary is replaced by a thin shim that calls the
 * same onMessage handler with the same payloads. Loading the extension by hand
 * through chrome://extensions is unaffected and is how it is actually used.
 * The bridge protocol itself is covered by scripts/smoke-test.mjs.
 */

import puppeteer from 'puppeteer-core';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(root, 'extension');
const API = 'http://localhost:4517';
const SITE = 'http://localhost:7731/';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = join(root, '.screenshots');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${extra ? `\n      ${extra}` : ''}`); }
};

const PROFILE = {
  fullName: 'Tabitha Stephen', email: 'tabitha.stephen@example.com', phone: '+919876543210',
  dateOfBirth: '1998-04-17', addressLine1: '14 Gandhi Street', addressLine2: 'Flat 3B, near Anna Park',
  city: 'Chennai', state: 'Tamil Nadu', postalCode: '600001', country: 'India',
  jobTitle: 'Logistics Analyst', company: 'Meridian Freight', yearsExperience: '4',
  howHeard: 'LinkedIn', linkedin: 'linkedin.com/in/tabithastephen', website: 'tabitha.dev',
  summary: 'I am a logistics analyst with four years of experience coordinating freight across South India.',
};

const api = async (path, opts = {}) => {
  const res = await fetch(API + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const CONTENT_JS = readFileSync(join(EXT, 'content.js'), 'utf8');
const INJECT_CSS = readFileSync(join(EXT, 'inject.css'), 'utf8');

/** Stands in for Chrome's extension messaging so content.js can run unchanged. */
const SHIM = `window.chrome = window.chrome || {};
window.chrome.runtime = {
  id: 'sightline-test',
  lastError: null,
  onMessage: { addListener: (fn) => { window.__slOnMessage = fn; } },
};`;

async function install(page) {
  await page.addStyleTag({ content: INJECT_CSS });
  await page.evaluate(SHIM);
  await page.evaluate(CONTENT_JS);
  return page.evaluate(() => typeof window.__slOnMessage === 'function');
}

const msg = (page, m) => page.evaluate(
  (payload) => new Promise((resolve) => {
    const done = (r) => resolve(r);
    try { window.__slOnMessage(payload, { id: 'sightline-test' }, done); }
    catch (e) { resolve({ ok: false, error: String(e && e.message || e) }); }
  }), m);

console.log('\n\x1b[1m\x1b[35mSIGHTLINE browser integration test\x1b[0m');
console.log(`  content script: extension/content.js (unmodified)\n  external site:  ${SITE}\n`);

if ((await api('/api/health')).status !== 200) {
  console.log('  Server not running. Start it with: npm run both\n');
  process.exit(1);
}

mkdirSync(SHOTS, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: !process.env.HEADFUL,
  args: ['--no-first-run', '--no-default-browser-check', '--window-size=1440,1000'],
  userDataDir: join(root, '.chrome-test-profile'),
});

try {
  /* ================= the external page ================= */
  console.log('\x1b[1mExternal site\x1b[0m');
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(SITE, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('#firstName', { timeout: 15000 });
  ok('React demo form rendered on a separate origin', await page.$('#firstName') !== null);
  ok('no page errors on the external site', pageErrors.length === 0, pageErrors.join('; '));

  /* The form must genuinely be React-controlled, or filling it proves nothing.
     Probe: write a value the naive way, then make React re-render by typing
     for real in another field. If React never recorded the naive write, it is
     thrown away on that render. */
  await page.evaluate(() => {
    const el = document.getElementById('firstName');
    el.value = 'NAIVE';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const naiveImmediately = await page.$eval('#firstName', (el) => el.value);
  await page.type('#lastName', 'x');                    // real keystroke → real re-render
  const naiveAfterRender = await page.$eval('#firstName', (el) => el.value);
  ok('form is genuinely React-controlled (naive write is discarded on re-render)',
    naiveImmediately === 'NAIVE' && naiveAfterRender === '',
    `immediately="${naiveImmediately}" after re-render="${naiveAfterRender}"`);
  await page.evaluate(() => { document.getElementById('lastName').value = ''; });
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('#firstName');

  /* ================= install the real content script ================= */
  console.log('\n\x1b[1mContent script\x1b[0m');
  ok('content.js installed and registered its message handler', await install(page) === true);
  ok('content.js listens on chrome.runtime ONLY — no window or postMessage listener',
    !/window\.addEventListener\s*\(\s*['"](message|SL_)/.test(CONTENT_JS)
    && !/addEventListener\s*\(\s*['"]message['"]/.test(CONTENT_JS));

  /* ================= session + profile ================= */
  console.log('\n\x1b[1mSession\x1b[0m');
  const session = (await api('/api/sessions', { method: 'POST' })).body;
  await api(`/api/sessions/${session.id}/profile`, { method: 'PUT', body: JSON.stringify(PROFILE) });
  ok('session created and profile loaded', !!session.id);

  /* ================= SCAN the real DOM ================= */
  console.log('\n\x1b[1mScan (real DOM)\x1b[0m');
  const scan = await msg(page, { type: 'SL_SCAN' });
  ok('content script answered the scan', scan?.ok === true, scan?.error);

  const raw = scan.fields || [];
  const byId = (id) => raw.find((f) => f.id === id);
  ok(`fields harvested from the live page (${raw.length})`, raw.length >= 25, `only ${raw.length}`);
  ok('label read for a text input, without the required asterisk',
    byId('firstName')?.label === 'First name', `got "${byId('firstName')?.label}"`);
  ok('label read for a <select>', byId('country')?.label === 'Country', `got "${byId('country')?.label}"`);
  ok('<select> options harvested', (byId('country')?.options || []).some((o) => o.text === 'India'));
  ok('textarea detected as a textarea', byId('coverLetter')?.tag === 'textarea');
  ok('autocomplete attribute captured', byId('email')?.autocomplete === 'email');
  ok('required flag captured', byId('firstName')?.required === true);
  ok('aria-describedby hint captured', (byId('phone')?.describedBy || '').includes('country code'), byId('phone')?.describedBy);
  ok('maxLength captured', byId('zip')?.maxLength === 10, String(byId('zip')?.maxLength));
  ok('radio group collapsed into one field with its three choices',
    raw.filter((f) => f.type === 'radio').length === 1 && (raw.find((f) => f.type === 'radio')?.options || []).length === 3,
    JSON.stringify(raw.filter((f) => f.type === 'radio').map((f) => f.options?.length)));
  ok('radio group took the question above it as its label, not the section heading',
    /authorised to work/i.test(raw.find((f) => f.type === 'radio')?.label || ''),
    `got "${raw.find((f) => f.type === 'radio')?.label}"`);
  ok('submit button not harvested as a field', !raw.some((f) => f.type === 'submit'));
  ok('password field IS harvested, so it can be explained and refused', !!byId('password'));
  ok('every field got a stable id for later targeting', raw.every((f) => typeof f.sid === 'string' && f.sid.length > 3));

  /* ================= the server analyses them ================= */
  console.log('\n\x1b[1mAnalysis (real server, real fields)\x1b[0m');
  const analysed = await api('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: session.id, pageUrl: scan.pageUrl, pageTitle: scan.pageTitle }) });
  ok('bridge handshake accepted', analysed.status === 200);
  const sent = await api('/api/bridge/fields', { method: 'POST', body: JSON.stringify({ sessionId: session.id, fields: raw, pageUrl: scan.pageUrl, pageTitle: scan.pageTitle }) });
  ok('server analysed the harvested fields', sent.status === 200 && sent.body.summary.total === raw.length);

  const view = (await api(`/api/sessions/${session.id}`)).body;
  const f = (id) => view.fields.find((x) => x.sid === byId(id)?.sid);
  ok('server recorded the external host', view.host === 'localhost:7731', view.host);

  ok('first name proposed from the full name', f('firstName')?.value === 'Tabitha', f('firstName')?.value);
  ok('last name proposed from the full name', f('lastName')?.value === 'Stephen', f('lastName')?.value);
  ok('email proposed', f('email')?.value === PROFILE.email);
  ok('confirm-email recognised as its own kind of field, not plain email',
    f('emailConfirm')?.categoryId === 'emailConfirm' && f('emailConfirm')?.value === PROFILE.email
    && /same email address again/i.test(f('emailConfirm')?.explanation || ''),
    JSON.stringify({ category: f('emailConfirm')?.categoryId, explanation: f('emailConfirm')?.explanation?.slice(0, 60) }));
  ok('the review tiles account for every field found',
    view.summary.proposed + view.summary.blocked + view.summary.missing + view.summary.unmatched === view.summary.total,
    JSON.stringify(view.summary));
  ok('date of birth formatted for a date input', f('dob')?.value === '1998-04-17', f('dob')?.value);
  ok('country mapped to the exact <option>', f('country')?.value === 'India', f('country')?.value);
  ok('"How did you hear about this role?" is not mistaken for a job title',
    f('heard')?.categoryId === 'howHeard' && f('heard')?.value === 'LinkedIn',
    JSON.stringify({ category: f('heard')?.categoryId, value: f('heard')?.value }));
  ok('"PIN / Postal code" is treated as a postal code, NOT an ATM PIN',
    f('zip')?.categoryId === 'postalCode' && f('zip')?.value === '600001' && f('zip')?.sensitive === false,
    JSON.stringify({ category: f('zip')?.categoryId, value: f('zip')?.value, sensitive: f('zip')?.sensitive }));
  ok('LinkedIn turned into a full URL', (f('linkedin')?.value || '').startsWith('https://'), f('linkedin')?.value);
  ok('years of experience proposed for a number input', f('experience')?.value === '4', f('experience')?.value);
  ok('cover letter wins over the word "role" in its placeholder',
    f('coverLetter')?.categoryId === 'coverLetter' && f('coverLetter')?.value === PROFILE.summary,
    JSON.stringify({ category: f('coverLetter')?.categoryId, value: f('coverLetter')?.value?.slice(0, 40) }));
  ok('a work-authorisation question with no profile answer is left for the user',
    view.fields.find((x) => x.tag === 'input' && x.type === 'radio')?.status !== 'proposed');
  ok('every proposed field carries a plain-language explanation',
    view.fields.filter((x) => x.status === 'proposed').every((x) => x.explanation.length >= 20));

  console.log('\n\x1b[1mSafety verdicts on the live page\x1b[0m');
  for (const [id, what] of [['password', 'password'], ['otp', 'SMS code'], ['nationalId', 'Aadhaar / national ID'], ['cardNumber', 'card number'], ['cvv', 'CVV']]) {
    const fl = f(id);
    ok(`${what} blocked, explained, no value held`,
      fl?.status === 'blocked' && fl?.sensitive === true && fl?.value === '' && fl?.explanation.length > 30,
      JSON.stringify({ status: fl?.status, value: fl?.value }));
  }
  ok('consent checkbox explained but not fillable', f('agree')?.status === 'blocked' && f('agree')?.fillable === false);
  ok('newsletter checkbox also left to the user', f('newsletter')?.fillable === false);

  /* ================= FILL — the real React test ================= */
  console.log('\n\x1b[1mFill (content script → React state)\x1b[0m');
  const safe = view.fields.filter((x) => x.fillable);
  await api(`/api/sessions/${session.id}/approve`, { method: 'POST', body: JSON.stringify({ sids: safe.map((x) => x.sid), approved: true }) });

  /* Take the plan the server actually produces for an approved session, so we
     are filling exactly what the dashboard would have sent. */
  let plan = null;
  const poll = api(`/api/bridge/poll?sessionId=${session.id}&cursor=0`);
  await new Promise((r) => setTimeout(r, 150));
  const fillReq = await api(`/api/sessions/${session.id}/fill`, { method: 'POST' });
  ok('dashboard fill request accepted', fillReq.status === 200 && fillReq.body.requested === safe.length, JSON.stringify(fillReq.body).slice(0, 140));
  const cmd = ((await poll).body.commands || []).find((c) => c.type === 'fill');
  ok('fill command issued over the bridge', !!cmd);
  plan = cmd.payload.plan;
  ok('the plan the server sends contains no sensitive field',
    !plan.some((p) => ['password', 'otp', 'nationalId', 'cardNumber', 'cvv', 'agree', 'newsletter'].includes(
      raw.find((r2) => r2.sid === p.sid)?.id)));

  const filled = await msg(page, { type: 'SL_FILL', plan });
  ok('content script performed the fill', filled?.ok === true, filled?.error);

  const report = filled.report || {};
  ok(`fields filled and self-verified (${report.filled?.length}/${plan.length})`,
    report.filled?.length === plan.length,
    `failed: ${JSON.stringify(report.failed)}\n      mismatched: ${JSON.stringify(report.mismatched)}`);

  /* Read the DOM independently of Sightline's own report. */
  const dom = await page.evaluate(() => {
    const g = (id) => document.getElementById(id);
    return {
      firstName: g('firstName').value, lastName: g('lastName').value, email: g('email').value,
      emailConfirm: g('emailConfirm').value, phone: g('phone').value, dob: g('dob').value,
      address1: g('address1').value, address2: g('address2').value, city: g('city').value,
      state: g('state').value, zip: g('zip').value, country: g('country').value,
      jobTitle: g('jobTitle').value, employer: g('employer').value, experience: g('experience').value,
      linkedin: g('linkedin').value, portfolio: g('portfolio').value, heard: g('heard').value,
      coverLetter: g('coverLetter').value,
      workAuth: document.querySelector('input[name="workAuth"]:checked')?.value || '',
      password: g('password').value, otp: g('otp').value, nationalId: g('nationalId').value,
      cardNumber: g('cardNumber').value, cvv: g('cvv').value,
      agree: g('agree').checked, newsletter: g('newsletter').checked,
      highlighted: document.querySelectorAll('[data-sightline-state="filled"]').length,
      badge: document.getElementById('sightline-badge')?.innerText || '',
      reactAlive: !!document.querySelector('#root')?.children.length,
      submitted: !!document.querySelector('.ok'),
    };
  });

  ok('React accepted the first name', dom.firstName === 'Tabitha', dom.firstName);
  ok('React accepted the last name', dom.lastName === 'Stephen', dom.lastName);
  ok('React accepted the email', dom.email === PROFILE.email, dom.email);
  ok('React accepted the confirm-email', dom.emailConfirm === PROFILE.email, dom.emailConfirm);
  ok('React accepted the phone number', dom.phone === '+919876543210', dom.phone);
  ok('React accepted the date input', dom.dob === '1998-04-17', dom.dob);
  ok('React accepted the street address', dom.address1 === PROFILE.addressLine1, dom.address1);
  ok('React accepted the second address line', dom.address2 === PROFILE.addressLine2, dom.address2);
  ok('React accepted the city', dom.city === 'Chennai', dom.city);
  ok('React accepted the state', dom.state === 'Tamil Nadu', dom.state);
  ok('React accepted the postal code', dom.zip === '600001', dom.zip);
  ok('React <select> now holds India', dom.country === 'India', dom.country);
  ok('React <select> for "how did you hear" holds LinkedIn', dom.heard === 'LinkedIn', dom.heard);
  ok('React accepted the job title', dom.jobTitle === 'Logistics Analyst', dom.jobTitle);
  ok('React accepted the employer', dom.employer === 'Meridian Freight', dom.employer);
  ok('React accepted the number input', dom.experience === '4', dom.experience);
  ok('React accepted the LinkedIn URL', dom.linkedin.startsWith('https://'), dom.linkedin);
  ok('React accepted the textarea', dom.coverLetter === PROFILE.summary, dom.coverLetter?.slice(0, 40));
  ok('React app did not crash during filling', dom.reactAlive === true);

  console.log('\n\x1b[1mSensitive fields after filling\x1b[0m');
  ok('password left empty', dom.password === '', `"${dom.password}"`);
  ok('SMS code left empty', dom.otp === '', `"${dom.otp}"`);
  ok('Aadhaar / national ID left empty', dom.nationalId === '', `"${dom.nationalId}"`);
  ok('card number left empty', dom.cardNumber === '', `"${dom.cardNumber}"`);
  ok('CVV left empty', dom.cvv === '', `"${dom.cvv}"`);
  ok('consent checkbox left unticked', dom.agree === false);
  ok('newsletter checkbox left unticked', dom.newsletter === false);
  ok('the form was NOT submitted', dom.submitted === false);

  console.log('\n\x1b[1mFeedback on the page\x1b[0m');
  ok(`filled fields visibly highlighted (${dom.highlighted})`, dom.highlighted >= plan.length - 1, String(dom.highlighted));
  ok('status badge shown to the user', /filled/i.test(dom.badge), JSON.stringify(dom.badge));

  await page.screenshot({ path: join(SHOTS, 'external-site-filled.png'), fullPage: true });

  /* the server records the verification */
  await api('/api/bridge/report', { method: 'POST', body: JSON.stringify({ sessionId: session.id, report }) });
  const afterFill = (await api(`/api/sessions/${session.id}`)).body;
  ok('server recorded the verification and offers undo', afterFill.status === 'filled' && afterFill.canUndo === true);

  /* ================= a hostile page must not take control ================= */
  console.log('\n\x1b[1mHostile page cannot take control\x1b[0m');
  const before = await page.$eval('#password', (el) => el.value);
  await page.evaluate(() => {
    window.postMessage({ type: 'SL_FILL', plan: [{ sid: 'x', value: 'pwned' }] }, '*');
    window.dispatchEvent(new CustomEvent('SL_FILL', { detail: { plan: [{ sid: 'x', value: 'pwned' }] } }));
    document.dispatchEvent(new CustomEvent('message', { detail: { type: 'SL_FILL' } }));
  });
  await new Promise((r) => setTimeout(r, 400));
  const afterHostile = await page.$eval('#password', (el) => el.value);
  ok('postMessage and custom events cannot trigger a fill', before === '' && afterHostile === '', `password became "${afterHostile}"`);
  ok('the profile never reaches the page DOM',
    !(await page.evaluate(() => document.documentElement.outerHTML.includes('sightline.sessionId'))));

  /* ================= UNDO ================= */
  console.log('\n\x1b[1mUndo\x1b[0m');
  const undone = await msg(page, { type: 'SL_UNDO' });
  ok('content script performed the undo', undone?.ok === true, undone?.error);
  ok(`undo report lists what it restored (${undone.report?.filled?.length})`, (undone.report?.filled?.length || 0) >= plan.length - 1);

  const afterUndo = await page.evaluate(() => {
    const g = (id) => document.getElementById(id).value;
    return { firstName: g('firstName'), email: g('email'), country: g('country'),
             coverLetter: g('coverLetter'), zip: g('zip'), experience: g('experience'),
             marks: document.querySelectorAll('[data-sightline-state]').length,
             workAuth: document.querySelector('input[name="workAuth"]:checked')?.value || '' };
  });
  ok('React state restored: first name empty again', afterUndo.firstName === '', `"${afterUndo.firstName}"`);
  ok('React state restored: email empty again', afterUndo.email === '', `"${afterUndo.email}"`);
  ok('React state restored: textarea empty again', afterUndo.coverLetter === '', `"${afterUndo.coverLetter}"`);
  ok('React state restored: select back to no choice', afterUndo.country === '', `"${afterUndo.country}"`);
  ok('React state restored: number input empty again', afterUndo.experience === '', `"${afterUndo.experience}"`);
  ok('highlights cleared from the page', afterUndo.marks === 0, String(afterUndo.marks));

  await api('/api/bridge/report', { method: 'POST', body: JSON.stringify({ sessionId: session.id, report: undone.report }) });
  const undoView = (await api(`/api/sessions/${session.id}`)).body;
  ok('server recorded the undo', undoView.lastFillReport?.kind === 'undo' && undoView.canUndo === false);

  /* ================= resilience ================= */
  console.log('\n\x1b[1mResilience\x1b[0m');
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('#firstName');
  await install(page);
  const rescan = await msg(page, { type: 'SL_SCAN' });
  ok('works again after a full page reload', rescan?.ok === true && (rescan.fields || []).length >= 25,
    rescan?.error || `${rescan?.fields?.length} fields`);

  /* a field the page removes must fail honestly, not silently */
  await page.evaluate(() => document.getElementById('city')?.remove());
  const cityField = rescan.fields.find((x) => x.id === 'city');
  const partial = await msg(page, { type: 'SL_FILL', plan: [
    { sid: cityField.sid, value: 'Chennai', tag: 'input', type: 'text', name: 'City' },
    { sid: rescan.fields.find((x) => x.id === 'firstName').sid, value: 'Tabitha', tag: 'input', type: 'text', name: 'First name' },
  ] });
  ok('a vanished field is reported as failed, with a reason',
    partial.report?.failed?.length === 1 && /no longer/i.test(partial.report.failed[0].reason),
    JSON.stringify(partial.report?.failed));
  ok('the other field still filled correctly', partial.report?.filled?.length === 1);

  /* content.js must refuse a password even if told directly */
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('#firstName');
  await install(page);
  const fresh = await msg(page, { type: 'SL_SCAN' });
  const pwSid = fresh.fields.find((x) => x.id === 'password').sid;
  const forced = await msg(page, { type: 'SL_FILL', plan: [{ sid: pwSid, value: 'hunter2', tag: 'input', type: 'password', name: 'Password' }] });
  const pwValue = await page.$eval('#password', (el) => el.value);
  ok('content script refuses a password even when commanded directly',
    pwValue === '' && forced.report?.failed?.length === 1 && /protected/i.test(forced.report.failed[0].reason),
    `value="${pwValue}" report=${JSON.stringify(forced.report?.failed)}`);

  /* ================= dashboard screenshot ================= */
  const dash = await browser.newPage();
  await dash.setViewport({ width: 1440, height: 1000 });
  await dash.goto(`${API}/app`, { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 1200));
  await dash.screenshot({ path: join(SHOTS, 'dashboard.png'), fullPage: false });
  await dash.waitForSelector('#profile-form', { timeout: 10000 });
  ok('dashboard loads in a browser at /app', await dash.$('#profile-form') !== null);

  await api(`/api/sessions/${session.id}/stop`, { method: 'POST' });
  console.log(`\n  screenshots → ${SHOTS}`);
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ test crashed:\x1b[0m ${err?.stack || err}`);
} finally {
  await browser.close();
}

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
