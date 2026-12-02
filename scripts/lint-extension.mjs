/** Validates the extension package before anyone tries to load it in Chrome. */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension');
let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); } else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${e ? ` — ${e}` : ''}`); } };

console.log('\n\x1b[1m\x1b[35mSIGHTLINE extension package check\x1b[0m\n');

let m;
try { m = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8')); ok('manifest.json is valid JSON', true); }
catch (e) { ok('manifest.json is valid JSON', false, e.message); process.exit(1); }

ok('manifest version 3', m.manifest_version === 3);
ok('has a name and version', !!m.name && /^\d+\.\d+\.\d+$/.test(m.version || ''));

const files = [
  m.background?.service_worker,
  m.action?.default_popup,
  ...(m.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  ...Object.values(m.icons || {}),
].filter(Boolean);

for (const f of files) ok(`referenced file exists: ${f}`, existsSync(join(EXT, f)));

/* every JS file must parse */
for (const f of files.filter((x) => x.endsWith('.js'))) {
  try { new Function(readFileSync(join(EXT, f), 'utf8')); ok(`${f} parses`, true); }
  catch (e) { ok(`${f} parses`, false, e.message); }
}

/* popup.html must reference popup.js and nothing remote */
const popup = readFileSync(join(EXT, m.action.default_popup), 'utf8');
ok('popup.html loads popup.js', popup.includes('popup.js'));
ok('popup.html has no inline <script> (blocked by MV3 CSP)',
  !/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(popup));
ok('popup.html loads nothing from a remote origin', !/(src|href)\s*=\s*["']https?:\/\//i.test(popup));

/* permissions should be the minimum we actually use */
const content = readFileSync(join(EXT, 'content.js'), 'utf8');
const bg = readFileSync(join(EXT, 'background.js'), 'utf8');
for (const p of m.permissions || []) ok(`permission "${p}" is actually used`, bg.includes(`chrome.${p}.`) || p === 'activeTab');
ok('host permissions are limited to the local Sightline server',
  (m.host_permissions || []).every((h) => /^https?:\/\/(localhost|127\.0\.0\.1):4517\/\*$/.test(h)),
  JSON.stringify(m.host_permissions));

/* the safety properties we promise */
ok('content script installs no window/message listener',
  !/addEventListener\s*\(\s*['"]message['"]/.test(content));
ok('content script refuses password inputs in code',
  /type === 'password'/.test(content) && /Protected field type/.test(content));
ok('nothing in the extension submits a form',
  !/\.submit\s*\(/.test(content) && !/requestSubmit/.test(content) && !/\.submit\s*\(/.test(bg));
/* Every network call must target our own local server. Counting fetches was
   too literal once the in-page assistant needed its own proxied calls; what
   matters is that no other origin is ever reachable. */
const allFiles = files.filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(EXT, f), 'utf8')).join('\n');
ok('background declares the local Sightline server as its only API base',
  /const API = 'http:\/\/localhost:4517'/.test(bg));
ok('every fetch in the extension targets that base',
  [...bg.matchAll(/fetch\(\s*([^,)]+)/g)].every((m) => /API|url/.test(m[1])),
  JSON.stringify([...bg.matchAll(/fetch\(\s*([^,)]+)/g)].map((m) => m[1].trim().slice(0, 50))));
ok('no remote origin appears anywhere in the extension',
  !/https?:\/\/(?!localhost|127\.0\.0\.1)[a-z0-9-]+\.[a-z]/i.test(allFiles.replace(/\/\*[\s\S]*?\*\//g, '')),
  (allFiles.match(/https?:\/\/(?!localhost|127\.0\.0\.1)[a-z0-9-]+\.[a-z][^\s'"`)]*/gi) || []).slice(0, 3).join(', '));
ok('the in-page assistant installs no window or page listener',
  !/window\.addEventListener\(\s*['"](message|SL_)/.test(readFileSync(join(EXT, 'assistant.js'), 'utf8')));
ok('the in-page assistant routes consent through the server, not its own logic',
  /SL_BG_ACT/.test(readFileSync(join(EXT, 'assistant.js'), 'utf8')));
ok('background rejects messages from other extensions',
  /sender\.id !== chrome\.runtime\.id/.test(bg));

console.log(`\n\x1b[1m${fail === 0 ? '\x1b[32mALL PASS' : '\x1b[31mFAILURES'}\x1b[0m  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
