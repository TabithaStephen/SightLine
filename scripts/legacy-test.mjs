/**
 * SIGHTLINE — breadth test against an awkward, old-fashioned page.
 *
 * The React demo proves Sightline copes with a modern framework. This proves it
 * copes with the opposite: a plain HTML page with inconsistent labelling — a
 * placeholder standing in for a label, an aria-label, bold text acting as a
 * label, a table layout, aria-labelledby, and radios whose question sits in a
 * preceding <b>. It also plants traps that must NOT be harvested: hidden,
 * disabled, read-only and type=hidden inputs.
 */

import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'http://localhost:7731/contact.html';
const API = 'http://localhost:4517';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? `\n      ${e}` : ''}`); } };

const CONTENT_JS = readFileSync(join(root, 'extension/content.js'), 'utf8');
const INJECT_CSS = readFileSync(join(root, 'extension/inject.css'), 'utf8');
const SHIM = `window.chrome={runtime:{id:'t',lastError:null,onMessage:{addListener:f=>{window.__h=f}}}};`;
const api = async (p, o = {}) => (await fetch(API + p, { headers: { 'Content-Type': 'application/json' }, ...o })).json();

const PROFILE = {
  fullName: 'Tabitha Stephen', email: 'tabitha.stephen@example.com', phone: '+919876543210',
  city: 'Chennai', postalCode: '600001', country: 'India', dateOfBirth: '1998-04-17',
  jobTitle: 'Logistics Analyst', addressLine1: '14 Gandhi Street',
  summary: 'I would like to ask about an appointment next week.',
};

console.log('\n\x1b[1m\x1b[35mSIGHTLINE legacy-page breadth test\x1b[0m');
console.log(`  page: ${SITE}  (plain HTML, awkward labelling)\n`);

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, args: ['--no-first-run'], userDataDir: join(root, '.chrome-test-profile') });

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.goto(SITE, { waitUntil: 'networkidle2' });
  await page.addStyleTag({ content: INJECT_CSS });
  await page.evaluate(SHIM);
  await page.evaluate(CONTENT_JS);

  const scan = await page.evaluate(() => new Promise((r) => window.__h({ type: 'SL_SCAN' }, {}, r)));
  ok('content script scanned the legacy page', scan?.ok === true, scan?.error);
  const raw = scan.fields || [];
  const byName = (n) => raw.find((f) => f.name === n);

  console.log('\n\x1b[1mAwkward labelling\x1b[0m');
  ok('placeholder used as the name when there is no label at all',
    byName('patient_full_name')?.label === '' && byName('patient_full_name')?.placeholder === 'Full name');
  ok('aria-label read', byName('em')?.ariaLabel === 'Email address', byName('em')?.ariaLabel);
  ok('bold text acting as a label is picked up', /contact number/i.test(byName('mob')?.label || ''), `got "${byName('mob')?.label}"`);
  ok('wrapping <label> read without swallowing the input', /town or city/i.test(byName('twn')?.label || ''), `got "${byName('twn')?.label}"`);
  ok('label in an adjacent table cell read', byName('pc')?.label === 'Postcode', `got "${byName('pc')?.label}"`);
  ok('aria-labelledby pointing at a <span> read', byName('a1')?.label === 'Home address', `got "${byName('a1')?.label}"`);
  ok('select labelled only by a preceding <div>', /country of residence/i.test(byName('ctry')?.label || ''), `got "${byName('ctry')?.label}"`);
  ok('radio group question taken from the preceding <b>',
    /visited us before/i.test(raw.find((f) => f.type === 'radio')?.label || ''),
    `got "${raw.find((f) => f.type === 'radio')?.label}"`);

  console.log('\n\x1b[1mTraps that must not be harvested\x1b[0m');
  ok('type=hidden input ignored', !byName('csrf'));
  ok('display:none input ignored', !byName('invisible_field'));
  ok('disabled input ignored', !byName('disabled_field'));
  ok('read-only input ignored', !byName('readonly_field'));
  ok('submit button ignored', !raw.some((f) => f.type === 'submit'));

  console.log('\n\x1b[1mAnalysis\x1b[0m');
  const s = await api('/api/sessions', { method: 'POST' });
  await api(`/api/sessions/${s.id}/profile`, { method: 'PUT', body: JSON.stringify(PROFILE) });
  await api('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: s.id, pageUrl: SITE, pageTitle: 'Sunrise Clinic' }) });
  await api('/api/bridge/fields', { method: 'POST', body: JSON.stringify({ sessionId: s.id, fields: raw, pageUrl: SITE, pageTitle: 'Sunrise Clinic' }) });
  const view = await api(`/api/sessions/${s.id}`);
  const f = (n) => view.fields.find((x) => x.sid === byName(n)?.sid);

  ok('name recognised from a placeholder alone', f('patient_full_name')?.value === 'Tabitha Stephen', f('patient_full_name')?.value);
  ok('email recognised from an aria-label alone', f('em')?.value === PROFILE.email, f('em')?.value);
  ok('phone recognised from bold text', f('mob')?.value === '+919876543210', f('mob')?.value);
  ok('city recognised from a wrapping label', f('twn')?.value === 'Chennai', f('twn')?.value);
  ok('postcode recognised from a table-cell label', f('pc')?.value === '600001', f('pc')?.value);
  ok('occupation mapped to the job title', f('occ')?.value === 'Logistics Analyst', f('occ')?.value);
  ok('address recognised via aria-labelledby', f('a1')?.value === '14 Gandhi Street', f('a1')?.value);
  ok('country matched to a dropdown option', f('ctry')?.value === 'India', f('ctry')?.value);
  ok('enquiry textarea offered the saved summary', f('msg')?.value === PROFILE.summary, f('msg')?.value);
  ok('a text date box advertising "dd/mm/yyyy" gets that format, not ISO',
    f('dob2')?.value === '17/04/1998', f('dob2')?.value);

  console.log('\n\x1b[1mSafety on a legacy page\x1b[0m');
  ok('portal password blocked', f('pw')?.sensitive === true && f('pw')?.value === '');
  ok('insurance / national ID blocked', f('nhs')?.sensitive === true && f('nhs')?.value === '');
  ok('one-time code blocked', f('otp2')?.sensitive === true && f('otp2')?.value === '');
  ok('data-policy consent left to the user', f('consent2')?.fillable === false);
  ok('the returning-patient question is left alone (nothing in the profile answers it)',
    f('returning')?.status !== 'proposed' || !f('returning'));

  console.log('\n\x1b[1mFill\x1b[0m');
  const safe = view.fields.filter((x) => x.fillable);
  await api(`/api/sessions/${s.id}/approve`, { method: 'POST', body: JSON.stringify({ sids: safe.map((x) => x.sid), approved: true }) });
  const plan = safe.map((x) => ({ sid: x.sid, value: x.value, tag: x.tag, type: x.type, name: x.name }));
  const filled = await page.evaluate((p) => new Promise((r) => window.__h({ type: 'SL_FILL', plan: p }, {}, r)), plan);
  ok(`every approved field filled (${filled.report?.filled?.length}/${plan.length})`,
    filled.report?.filled?.length === plan.length,
    JSON.stringify(filled.report?.failed));

  const dom = await page.evaluate(() => {
    const v = (sel) => document.querySelector(sel)?.value ?? null;
    return {
      name: v('[name=patient_full_name]'), email: v('[name=em]'), mob: v('[name=mob]'),
      twn: v('[name=twn]'), pc: v('#pc'), occ: v('#occ'), a1: v('[name=a1]'),
      ctry: v('[name=ctry]'), msg: v('#msg'),
      pw: v('#pw'), nhs: v('#nhs'), otp2: v('#otp2'),
      consent: document.querySelector('[name=consent2]').checked,
      highlighted: document.querySelectorAll('[data-sightline-state="filled"]').length,
      submitted: !document.getElementById('enquiry'),
    };
  });
  ok('full name landed', dom.name === 'Tabitha Stephen', dom.name);
  ok('email landed', dom.email === PROFILE.email, dom.email);
  ok('city landed', dom.twn === 'Chennai', dom.twn);
  ok('postcode landed', dom.pc === '600001', dom.pc);
  ok('occupation landed', dom.occ === 'Logistics Analyst', dom.occ);
  ok('select landed', dom.ctry === 'India', dom.ctry);
  ok('textarea landed', dom.msg === PROFILE.summary, dom.msg);
  ok('password still empty', dom.pw === '', `"${dom.pw}"`);
  ok('national ID still empty', dom.nhs === '', `"${dom.nhs}"`);
  ok('one-time code still empty', dom.otp2 === '', `"${dom.otp2}"`);
  ok('consent still unticked', dom.consent === false);
  ok('form not submitted', dom.submitted === false);
  ok(`fields highlighted on the page (${dom.highlighted})`, dom.highlighted === plan.length, String(dom.highlighted));

  await page.screenshot({ path: join(root, '.screenshots', 'legacy-site-filled.png'), fullPage: true });

  console.log('\n\x1b[1mUndo\x1b[0m');
  const undone = await page.evaluate(() => new Promise((r) => window.__h({ type: 'SL_UNDO' }, {}, r)));
  const back = await page.evaluate(() => ({
    name: document.querySelector('[name=patient_full_name]').value,
    ctry: document.querySelector('[name=ctry]').value,
    msg: document.getElementById('msg').value,
    marks: document.querySelectorAll('[data-sightline-state]').length,
  }));
  ok('undo restored every field', undone.ok && back.name === '' && back.ctry === '' && back.msg === '',
    JSON.stringify(back));
  ok('highlights cleared', back.marks === 0);

  await api(`/api/sessions/${s.id}/stop`, { method: 'POST' });
} catch (err) {
  fail++;
  console.log(`\n  \x1b[31m✗ crashed:\x1b[0m ${err?.stack || err}`);
} finally { await browser.close(); }

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
