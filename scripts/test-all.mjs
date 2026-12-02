/** Runs every Sightline test suite in order, against a live server. */
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const started = [];

const up = async (url) => { try { return (await fetch(url)).ok; } catch { return false; } };

async function ensure(name, file, url) {
  if (await up(url)) { console.log(`  • ${name} already running`); return; }
  const p = spawn(process.execPath, [join(root, file)], { cwd: root, stdio: 'ignore', detached: false });
  started.push(p);
  for (let i = 0; i < 40; i++) { if (await up(url)) { console.log(`  • started ${name}`); return; } await new Promise((r) => setTimeout(r, 250)); }
  throw new Error(`${name} did not come up`);
}

console.log('\n\x1b[1m\x1b[35mSIGHTLINE — full test run\x1b[0m\n');
await ensure('API server', 'server/index.js', 'http://localhost:4517/api/health');
await ensure('demo site', 'demo/demo-server.js', 'http://localhost:7731/');

const suites = [
  ['extension package', 'scripts/lint-extension.mjs'],
  ['API end-to-end', 'scripts/smoke-test.mjs'],
  ['browser (React site)', 'scripts/browser-test.mjs'],
  ['browser (legacy site)', 'scripts/legacy-test.mjs'],
  ['voice + welcome screen', 'scripts/voice-test.mjs'],
  ['desktop application', 'scripts/desktop-test.mjs'],
  ['desktop voice playback', 'scripts/desktop-voice-test.mjs'],
  ['voice conversation', 'scripts/conversation-test.mjs'],
  ['floating assistant', 'scripts/floating-test.mjs'],
  ['observability', 'scripts/observability-test.mjs'],
];

let failed = 0;
const results = [];
for (const [name, file] of suites) {
  const r = spawnSync(process.execPath, [join(root, file)], { cwd: root, stdio: 'inherit' });
  const tally = r.status === 0 ? '\x1b[32mpass\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  results.push(`  ${tally}  ${name}`);
  if (r.status !== 0) failed++;
}

for (const p of started) { try { p.kill(); } catch {} }

console.log('\n\x1b[1mSummary\x1b[0m');
console.log(results.join('\n'));
console.log(`\n\x1b[1m${failed === 0 ? '\x1b[32mEVERY SUITE PASSED' : `\x1b[31m${failed} SUITE(S) FAILED`}\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
