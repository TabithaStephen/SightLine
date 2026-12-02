/**
 * Loads .env from the project root into process.env, if present.
 * Values already in the environment win. Nothing here is ever logged.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', '.env');

export function loadEnv() {
  if (!existsSync(file)) return { loaded: false, keys: [] };
  const keys = [];
  try {
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const k = line.slice(0, eq).trim();
      if (!/^[A-Z_][A-Z0-9_]*$/i.test(k)) continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[k] === undefined) process.env[k] = v;
      keys.push(k);                    // the NAME only — never the value
    }
  } catch { return { loaded: false, keys: [] }; }
  return { loaded: true, keys };
}
