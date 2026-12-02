/**
 * SIGHTLINE — verify the ElevenLabs setup.
 *
 * Run:  npm run voice:check
 *
 * Reads the key from .env exactly as the server does, asks ElevenLabs whether
 * it is accepted, whether the configured voice exists on this account, and
 * whether the model can speak — then optionally generates the real welcome
 * clip so you can hear it.
 *
 * It never prints the key, and never writes it anywhere.
 */

import { loadEnv } from '../server/env.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');

loadEnv();
const { verifyConnection, synthesise, voiceStatus, WELCOME_SCRIPT } = await import('../server/voice.js');

const g = (s) => `\x1b[32m${s}\x1b[0m`;
const r = (s) => `\x1b[31m${s}\x1b[0m`;
const y = (s) => `\x1b[33m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const mark = (v) => (v === true ? g('✓') : v === false ? r('✗') : y('–'));

console.log(`\n\x1b[1m\x1b[35mSIGHTLINE — ElevenLabs check\x1b[0m\n`);

if (!existsSync(envFile)) {
  console.log(`  ${r('No .env file.')}`);
  console.log(`  Create it here:  ${envFile}`);
  console.log(`  With this line:  ELEVENLABS_API_KEY=your_key_here\n`);
  process.exit(1);
}

const status = voiceStatus();
if (!status.configured) {
  console.log(`  ${r('ELEVENLABS_API_KEY is empty or missing in .env.')}`);
  console.log(`  File:  ${envFile}`);
  console.log(`  Line:  ELEVENLABS_API_KEY=your_key_here\n`);
  process.exit(1);
}

console.log(dim('  Reading .env… key found (its value is never printed)\n'));
console.log('  Contacting ElevenLabs…\n');

const v = await verifyConnection();

console.log(`  ${mark(v.keyAccepted)} API key accepted`);
console.log(`  ${mark(v.voiceFound)} Voice ${v.voiceId}${v.voiceName ? ` — “${v.voiceName}”` : ''}`);
console.log(`  ${mark(v.modelFound)} Model ${v.modelId}`);
console.log(`  ${dim('·')} Audio format ${v.outputFormat}`);
if (v.tier) console.log(`  ${dim('·')} Plan: ${v.tier}`);
if (v.charactersRemaining != null) console.log(`  ${dim('·')} Characters remaining: ${v.charactersRemaining.toLocaleString()}`);

if (v.problems.length) {
  console.log(`\n  ${r('Problems:')}`);
  for (const p of v.problems) console.log(`    • ${p}`);
  console.log(`\n  Fix them in ${envFile}, then run this again.\n`);
  process.exit(1);
}

// Everything checks out — generate the real clip so it is cached and audible.
console.log(`\n  Generating the welcome clip (${WELCOME_SCRIPT.length} characters)…`);
try {
  const { audio, cached } = await synthesise(WELCOME_SCRIPT);
  const kb = Math.round(audio.length / 1024);
  const isMp3 = audio[0] === 0xff || audio.subarray(0, 3).toString('latin1') === 'ID3';
  console.log(`  ${g('✓')} ${cached ? 'Already cached' : 'Generated'}: ${kb} KB${isMp3 ? ' (valid MP3)' : r(' — NOT an MP3!')}`);
  console.log(`  ${dim('·')} Cached at data/voice-cache/ — replays are instant and work offline.`);
  console.log(`\n  ${g('ElevenLabs is working.')} Start Sightline and the welcome will speak.\n`);
} catch (err) {
  console.log(`  ${r('✗')} ${err.message}`);
  if (err.setupHint) console.log(`    ${err.setupHint}`);
  console.log('');
  process.exit(1);
}
