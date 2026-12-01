/**
 * A deliberately separate, ordinary website — different port, different origin.
 * Sightline has no special relationship with it: it is reached only through the
 * Chrome extension, exactly as any real third-party site would be.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DEMO_PORT) || 5174;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml' };

createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (path === '/' ) path = '/index.html';
  const file = join(here, 'site', normalize(path).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(join(here, 'site'))) { res.writeHead(403).end('Forbidden'); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/html' }).end('<h1>404</h1>');
  }
}).listen(PORT, () => {
  console.log(`\n  ◆ Northwind Careers (external demo site) → http://localhost:${PORT}\n`);
});
