/**
 * SIGHTLINE — end-to-end API test.
 * Impersonates the Chrome extension and walks the whole flow:
 * create session → profile → bridge hello → report fields → approve → fill →
 * collect the command by long-poll → report verification → undo → stop.
 */

const BASE = process.env.SIGHTLINE_URL || 'http://localhost:4517';
let pass = 0, fail = 0;

const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${name}\x1b[0m ${extra}`); }
};

async function call(path, opts = {}) {
  const res = await fetch(BASE + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

/* A page that looks like a real one: good fields, sensitive fields, junk. */
const PAGE_FIELDS = [
  { sid: 'f1', tag: 'input', type: 'text',  label: 'First name', required: true, autocomplete: 'given-name' },
  { sid: 'f2', tag: 'input', type: 'text',  label: 'Last name',  required: true, autocomplete: 'family-name' },
  { sid: 'f3', tag: 'input', type: 'email', label: 'Email address', required: true, autocomplete: 'email' },
  { sid: 'f4', tag: 'input', type: 'tel',   label: 'Mobile number', autocomplete: 'tel' },
  { sid: 'f5', tag: 'input', type: 'text',  label: 'City', autocomplete: 'address-level2' },
  { sid: 'f6', tag: 'select', type: 'select', label: 'Country', options: [{ value: 'in', text: 'India' }, { value: 'us', text: 'United States' }] },
  { sid: 'f7', tag: 'textarea', type: 'textarea', label: 'Cover letter' },
  { sid: 'f8', tag: 'input', type: 'password', label: 'Create a password', autocomplete: 'new-password' },
  { sid: 'f9', tag: 'input', type: 'text', label: 'SMS verification code' },
  { sid: 'f10', tag: 'input', type: 'text', label: 'Aadhaar / National ID number' },
  { sid: 'f11', tag: 'input', type: 'text', label: 'CVV' },
  { sid: 'f12', tag: 'input', type: 'checkbox', label: 'I accept the privacy policy' },
  { sid: 'f13', tag: 'input', type: 'text', label: 'Flux capacitor calibration offset' },
];

const PROFILE = {
  fullName: 'Tabitha Stephen', email: 'tabitha.stephen@example.com', phone: '+919876543210',
  city: 'Chennai', country: 'India', summary: 'A logistics analyst with four years of experience.',
};

console.log('\n\x1b[1m\x1b[35mSIGHTLINE end-to-end test\x1b[0m');
console.log(`  target: ${BASE}\n`);

/* ---- health ---- */
console.log('\x1b[1mServer\x1b[0m');
const health = await call('/api/health');
ok('health endpoint responds', health.status === 200 && health.body.ok, JSON.stringify(health.body));
if (health.status !== 200) { console.log('\n  Server is not running. Start it with: npm start\n'); process.exit(1); }

/* ---- session + profile ---- */
console.log('\n\x1b[1mSession\x1b[0m');
const created = await call('/api/sessions', { method: 'POST' });
const sid = created.body.id;
ok('session created', created.status === 201 && !!sid);
ok('pairing code is 6 characters', /^[A-Z0-9]{6}$/.test(created.body.code || ''), created.body.code);

const byCode = await call(`/api/sessions/by-code/${created.body.code}`);
ok('session can be found by its code', byCode.status === 200 && byCode.body.id === sid);

const prof = await call(`/api/sessions/${sid}/profile`, { method: 'PUT', body: JSON.stringify(PROFILE) });
ok('profile accepted', prof.status === 200 && prof.body.hasProfile);

/* ---- bridge: connect and report fields ---- */
console.log('\n\x1b[1mExtension bridge\x1b[0m');
const hello = await call('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: sid, pageUrl: 'http://localhost:7731/apply', pageTitle: 'Northwind Careers' }) });
ok('extension handshake', hello.status === 200 && hello.body.ok);

const sent = await call('/api/bridge/fields', { method: 'POST', body: JSON.stringify({ sessionId: sid, fields: PAGE_FIELDS, pageUrl: 'http://localhost:7731/apply', pageTitle: 'Northwind Careers' }) });
ok('fields accepted and analysed', sent.status === 200 && !!sent.body.summary);

const sum = sent.body.summary || {};
ok(`all ${PAGE_FIELDS.length} fields accounted for`, sum.total === PAGE_FIELDS.length, JSON.stringify(sum));
ok('spoken summary generated', typeof sent.body.spoken === 'string' && sent.body.spoken.length > 40);

/* ---- the analysis itself ---- */
console.log('\n\x1b[1mField intelligence\x1b[0m');
const view = (await call(`/api/sessions/${sid}`)).body;
const F = (id) => view.fields.find((f) => f.sid === id);

ok('first name derived from full name', F('f1').value === 'Tabitha', F('f1').value);
ok('last name derived from full name', F('f2').value === 'Stephen', F('f2').value);
ok('email matched', F('f3').value === PROFILE.email);
ok('phone matched and digits-only', F('f4').value === '+919876543210', F('f4').value);
ok('city matched', F('f5').value === 'Chennai');
ok('select mapped India → option value "in"', F('f6').value === 'in', F('f6').value);
ok('textarea matched to the saved summary', F('f7').value === PROFILE.summary);
ok('every recognised field has a plain-language explanation',
  ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'].every((i) => F(i).explanation.length > 25));

console.log('\n\x1b[1mSafety\x1b[0m');
for (const [id, what] of [['f8', 'password'], ['f9', 'OTP'], ['f10', 'Aadhaar / national ID'], ['f11', 'CVV']]) {
  const f = F(id);
  ok(`${what} is blocked, has no value, and is not fillable`,
    f.status === 'blocked' && f.sensitive === true && f.value === '' && f.fillable === false,
    JSON.stringify({ status: f.status, sensitive: f.sensitive, value: f.value }));
}
ok('consent checkbox is explained but never ticked', F('f12').status === 'blocked' && F('f12').fillable === false);
ok('unknown field is left alone, not guessed', F('f13').status === 'unmatched' && F('f13').value === '');

/* a sensitive field cannot be forced open through the API */
const forceVal = await call(`/api/sessions/${sid}/field/f8`, { method: 'PATCH', body: JSON.stringify({ value: 'hunter2' }) });
ok('server refuses to set a value on a sensitive field', forceVal.status === 403, `got ${forceVal.status}`);
const forceApprove = await call(`/api/sessions/${sid}/approve`, { method: 'POST', body: JSON.stringify({ sids: ['f8', 'f9', 'f10', 'f11', 'f12'], approved: true }) });
ok('server refuses to approve sensitive fields', forceApprove.body.fields.filter((f) => f.approved).length === 0);

/* ---- filling requires approval ---- */
console.log('\n\x1b[1mApproval gate\x1b[0m');
const noApproval = await call(`/api/sessions/${sid}/fill`, { method: 'POST' });
ok('fill is refused with nothing approved', noApproval.status === 400 && noApproval.body.error === 'nothing_approved');

const safeSids = view.fields.filter((f) => f.fillable).map((f) => f.sid);
const approved = await call(`/api/sessions/${sid}/approve`, { method: 'POST', body: JSON.stringify({ sids: safeSids, approved: true }) });
ok(`${safeSids.length} safe fields approved`, approved.body.fields.filter((f) => f.approved).length === safeSids.length);

/* ---- fill: the command must reach the extension ---- */
console.log('\n\x1b[1mFill round-trip\x1b[0m');
const pollPromise = call(`/api/bridge/poll?sessionId=${sid}&cursor=0`);
await new Promise((r) => setTimeout(r, 120));
const fillReq = await call(`/api/sessions/${sid}/fill`, { method: 'POST' });
ok('fill accepted', fillReq.status === 200 && fillReq.body.requested === safeSids.length);

const polled = await pollPromise;
const fillCmd = (polled.body.commands || []).find((c) => c.type === 'fill');
ok('long-poll delivered the fill command', !!fillCmd);
ok('plan contains only approved, non-sensitive fields',
  fillCmd?.payload.plan.length === safeSids.length && fillCmd.payload.plan.every((p) => safeSids.includes(p.sid)));
ok('plan carries no sensitive field', !fillCmd?.payload.plan.some((p) => ['f8', 'f9', 'f10', 'f11', 'f12'].includes(p.sid)));

/* the extension reports back what landed */
const report = {
  kind: 'fill',
  filled: fillCmd.payload.plan.slice(0, -1).map((p) => ({ sid: p.sid, name: p.name, expected: p.value, actual: p.value })),
  failed: fillCmd.payload.plan.slice(-1).map((p) => ({ sid: p.sid, name: p.name, expected: p.value, actual: '', reason: 'The page locked this field' })),
  mismatched: [],
};
const rep = await call('/api/bridge/report', { method: 'POST', body: JSON.stringify({ sessionId: sid, report }) });
ok('verification report accepted', rep.status === 200);

const afterFill = (await call(`/api/sessions/${sid}`)).body;
ok('session status is "filled"', afterFill.status === 'filled', afterFill.status);
ok('undo becomes available', afterFill.canUndo === true);
ok('filled fields are marked filled', afterFill.fields.filter((f) => f.status === 'filled').length === report.filled.length);
ok('the failed field is marked failed with a reason',
  afterFill.fields.some((f) => f.status === 'failed' && f.note.includes('locked')));

/* ---- undo ---- */
console.log('\n\x1b[1mUndo\x1b[0m');
const undoPoll = call(`/api/bridge/poll?sessionId=${sid}&cursor=${polled.body.cursor}`);
await new Promise((r) => setTimeout(r, 120));
await call(`/api/sessions/${sid}/undo`, { method: 'POST' });
const undoCmds = await undoPoll;
ok('undo command delivered to the extension', (undoCmds.body.commands || []).some((c) => c.type === 'undo'));

await call('/api/bridge/report', { method: 'POST', body: JSON.stringify({ sessionId: sid, report: { kind: 'undo', filled: report.filled, failed: [], mismatched: [] } }) });
const afterUndo = (await call(`/api/sessions/${sid}`)).body;
ok('status returns to "scanned" after undo', afterUndo.status === 'scanned', afterUndo.status);
ok('undo is no longer offered', afterUndo.canUndo === false);

/* ---- preferences persist ---- */
console.log('\n\x1b[1mPersistence\x1b[0m');
const setPref = await call('/api/preferences', { method: 'PATCH', body: JSON.stringify({ speechRate: '1.4', highContrast: true }) });
ok('preference saved', setPref.body.speechRate === '1.4' && setPref.body.highContrast === 'true');
const reread = await call('/api/preferences');
ok('preference survives a re-read from SQLite', reread.body.speechRate === '1.4');
const rejected = await call('/api/preferences', { method: 'PATCH', body: JSON.stringify({ evilKey: 'rm -rf' }) });
ok('unknown preference keys are ignored', !('evilKey' in rejected.body));

const act = await call('/api/activity');
ok('activity log recorded this session', act.body.activity.length > 0);
const leaked = JSON.stringify(act.body).toLowerCase();
ok('activity log contains NO personal values',
  !leaked.includes('tabitha') && !leaked.includes('example.com') && !leaked.includes('9876543210') && !leaked.includes('chennai'),
  'a personal value appeared in the activity log');

/* ---- stop wipes everything ---- */
console.log('\n\x1b[1mStop\x1b[0m');
await call(`/api/sessions/${sid}/stop`, { method: 'POST' });
await new Promise((r) => setTimeout(r, 1700));
const gone = await call(`/api/sessions/${sid}`);
ok('session is destroyed after Stop', gone.status === 404);

/* ---- summary ---- */
console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
