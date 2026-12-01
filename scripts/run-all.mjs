/** Starts the Sightline server and the external demo site together. */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const procs = [];

function run(name, file, colour) {
  const p = spawn(process.execPath, [join(root, file)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `\x1b[${colour}m[${name}]\x1b[0m`;
  const pipe = (stream) => stream.on('data', (d) => String(d).split('\n').filter((l) => l.trim()).forEach((l) => console.log(`${tag} ${l}`)));
  pipe(p.stdout); pipe(p.stderr);
  p.on('exit', (code) => { console.log(`${tag} exited (${code})`); shutdown(); });
  procs.push(p);
}

function shutdown() { for (const p of procs) { try { p.kill(); } catch {} } process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

run('sightline', 'server/index.js', '35');
run('demo-site', 'demo/demo-server.js', '36');

setTimeout(() => {
  console.log('\n  \x1b[1m\x1b[35mSIGHTLINE is running\x1b[0m');
  console.log('  Dashboard   → http://localhost:4517');
  console.log('  Demo form   → http://localhost:7731');
  console.log('  Extension   → chrome://extensions → Developer mode → Load unpacked → ./extension\n');
}, 900);
