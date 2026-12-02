/**
 * Loads .env into process.env.
 *
 * Where it looks, in order:
 *   1. SIGHTLINE_ENV_FILE, if set — the desktop app sets this, because a
 *      packaged .app or .exe has no project root to read from.
 *   2. The project root, next to package.json — the normal `npm start` case.
 *
 * Values already in the environment always win, so a test or a launcher can
 * override the file. Nothing here is ever logged: only key NAMES are returned.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PROJECT_ENV = join(here, '..', '.env');

/**
 * The ONE file we read.
 *
 * If SIGHTLINE_ENV_FILE is set it is authoritative, even when it does not
 * exist yet — the desktop app has already chosen where the key belongs and
 * tells the user that path, so quietly reading a different file instead would
 * make the instructions a lie. Otherwise: the project root.
 */
export function envCandidates() {
  return [process.env.SIGHTLINE_ENV_FILE ? resolve(process.env.SIGHTLINE_ENV_FILE) : PROJECT_ENV];
}

/** The file we read, or — if it is not there — where one should be put. */
export function envFileInUse() {
  const path = envCandidates()[0];
  return { path, exists: existsSync(path) };
}

function parse(text) {
  const vars = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(k)) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    vars[k] = v;
  }
  return vars;
}

export function loadEnv() {
  for (const file of envCandidates()) {
    if (!existsSync(file)) continue;
    try {
      const vars = parse(readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(vars)) {
        if (process.env[k] === undefined) process.env[k] = v;
      }
      return { loaded: true, file, keys: Object.keys(vars) };   // NAMES only
    } catch {
      return { loaded: false, file, keys: [] };
    }
  }
  return { loaded: false, file: envCandidates()[0], keys: [] };
}
