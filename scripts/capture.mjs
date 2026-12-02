/** Drives the dashboard through a real scan and captures each screen. */
import puppeteer from 'puppeteer-core';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = join(root, '.screenshots'); mkdirSync(SHOTS, { recursive: true });
const CONTENT_JS = readFileSync(join(root, 'extension/content.js'), 'utf8');
const INJECT_CSS = readFileSync(join(root, 'extension/inject.css'), 'utf8');
const SHIM = `window.chrome={runtime:{id:'t',lastError:null,onMessage:{addListener:f=>{window.__h=f}}}};`;
const api = async (p, o = {}) => (await fetch('http://localhost:4517' + p, { headers: { 'Content-Type': 'application/json' }, ...o })).json();

const PROFILE = { fullName: 'Tabitha Stephen', email: 'tabitha.stephen@example.com', phone: '+919876543210',
  dateOfBirth: '1998-04-17', addressLine1: '14 Gandhi Street', addressLine2: 'Flat 3B, near Anna Park',
  city: 'Chennai', state: 'Tamil Nadu', postalCode: '600001', country: 'India', jobTitle: 'Logistics Analyst',
  company: 'Meridian Freight', yearsExperience: '4', howHeard: 'LinkedIn',
  linkedin: 'linkedin.com/in/tabithastephen', website: 'tabitha.dev',
  summary: 'I am a logistics analyst with four years of experience coordinating freight across South India.' };

const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, args: ['--no-first-run'], userDataDir: join(root, '.chrome-test-profile') });

const s = await api('/api/sessions', { method: 'POST' });
await api(`/api/sessions/${s.id}/profile`, { method: 'PUT', body: JSON.stringify(PROFILE) });

const site = await b.newPage();
await site.setViewport({ width: 1400, height: 1000 });
await site.goto('http://localhost:7731/', { waitUntil: 'networkidle2' });
await site.waitForSelector('#firstName');
await site.addStyleTag({ content: INJECT_CSS });
await site.evaluate(SHIM); await site.evaluate(CONTENT_JS);
const scan = await site.evaluate(() => new Promise((r) => window.__h({ type: 'SL_SCAN' }, {}, r)));
await api('/api/bridge/hello', { method: 'POST', body: JSON.stringify({ sessionId: s.id, pageUrl: scan.pageUrl, pageTitle: scan.pageTitle }) });
await api('/api/bridge/fields', { method: 'POST', body: JSON.stringify({ sessionId: s.id, fields: scan.fields, pageUrl: scan.pageUrl, pageTitle: scan.pageTitle }) });

const dash = await b.newPage();
await dash.setViewport({ width: 1400, height: 1150 });
await dash.goto('http://localhost:4517/app', { waitUntil: 'networkidle2' });
await dash.evaluate((id) => sessionStorage.setItem('sightline.sessionId', id), s.id);
await dash.reload({ waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, 1800));

await dash.evaluate(() => document.querySelector('[data-view=connect]').click());
await new Promise((r) => setTimeout(r, 700));
await dash.screenshot({ path: join(SHOTS, '02-connect.png') });

await dash.evaluate(() => document.querySelector('[data-view=review]').click());
await new Promise((r) => setTimeout(r, 900));
await dash.screenshot({ path: join(SHOTS, '03-review.png') });

// approve everything and look at the approved state
await dash.evaluate(() => document.getElementById('btn-approve-all2')?.click());
await new Promise((r) => setTimeout(r, 1400));
await dash.screenshot({ path: join(SHOTS, '03-review-approved.png') });

await dash.evaluate(() => document.querySelector('[data-view=safety]').click());
await new Promise((r) => setTimeout(r, 600));
await dash.screenshot({ path: join(SHOTS, '05-safety.png') });

await dash.evaluate(() => document.querySelector('[data-view=settings]').click());
await new Promise((r) => setTimeout(r, 600));
await dash.screenshot({ path: join(SHOTS, '06-settings.png') });

console.log('captured →', SHOTS);
await b.close();
