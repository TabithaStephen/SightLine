/**
 * SIGHTLINE — Observability dashboard.
 *
 * Renders only what the server reports. There is no seeding, no smoothing and
 * no placeholder series: before any traffic exists the page says so, and every
 * number on screen came from a request the server really handled.
 *
 * Updates arrive over Server-Sent Events as traffic happens. This page's own
 * requests are excluded from the metrics server-side, so watching the dashboard
 * cannot inflate what it shows.
 */

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const DEVICE_KEY = 'sightline.deviceId';
let lastData = null;
let es = null;

/* ---------------- helpers ---------------- */

const nf = new Intl.NumberFormat();
const ms = (v) => (v == null ? '—' : v < 1 ? `${Math.round(v * 1000)}µs` : v < 1000 ? `${v}ms` : `${(v / 1000).toFixed(2)}s`);
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const clockS = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const statusKind = (code) => String(code)[0];

function setLive(state, text) {
  $('#live').dataset.live = state;
  $('#live-text').textContent = text;
}

/* ---------------- render ---------------- */

function render(d) {
  lastData = d;
  $('#updated').textContent = `updated ${clockS(d.now)}`;

  const empty = !d.hasTraffic;
  $('#empty').hidden = !empty;
  $('#dash').hidden = empty;
  if (empty) return;

  /* ---- headline tiles ---- */
  const t = d.totals;
  $('#m-total').textContent = nf.format(t.requests);
  $('#m-total-sub').textContent = `over ${Math.max(1, Math.round(d.uptimeSec / 60))} min of uptime`;

  $('#m-rpm').textContent = d.rate.perMinute5.toFixed(1);
  $('#m-rpm-sub').textContent = `${nf.format(d.rate.lastMinute)} in the last full minute`;

  const errTile = $('#tile-err');
  $('#m-errrate').textContent = `${t.errorRate}%`;
  errTile.dataset.tone = t.errorRate === 0 ? 'ok' : t.errorRate < 5 ? 'warn' : 'bad';
  $('#m-errrate-sub').textContent = `${nf.format(t.failed)} failed of ${nf.format(t.requests)}`;

  $('#m-avg').textContent = ms(d.latency.avgMs);
  $('#m-avg-sub').textContent = d.latency.p50Ms != null ? `median ${ms(d.latency.p50Ms)}` : '—';
  $('#m-p95').textContent = ms(d.latency.p95Ms);
  $('#m-p95-sub').textContent = `of the last ${nf.format(d.latency.sampled)} requests`;

  $('#m-active').textContent = nf.format(d.active.devices);
  const agents = Object.entries(d.active.byAgent).map(([k, v]) => `${v} ${k}`).join(', ');
  $('#m-active-sub').textContent = agents || `idle after ${d.active.idleTimeoutSec}s`;
  $('#m-active').closest('.obs-tile').dataset.tone = d.active.devices ? 'series' : '';

  /* ---- requests per minute ---- */
  drawChart(d.series);
  $('#ax-start').textContent = clock(d.series[0].minute);
  $('#ax-mid').textContent = clock(d.series[Math.floor(d.series.length / 2)].minute);

  // the same data as a table, for anyone who cannot use the chart
  const busy = d.series.filter((s) => s.requests);
  $('#series-table').innerHTML =
    '<thead><tr><th>Minute</th><th class="num">Requests</th><th class="num">Failed</th><th class="num">Avg</th></tr></thead><tbody>'
    + (busy.length
      ? busy.slice().reverse().map((s) => `<tr><td>${esc(clock(s.minute))}</td><td class="num">${nf.format(s.requests)}</td><td class="num">${nf.format(s.errors)}</td><td class="num">${esc(ms(s.avgMs))}</td></tr>`).join('')
      : '<tr><td colspan="4">No requests in the last hour.</td></tr>')
    + '</tbody>';

  /* ---- outcome ---- */
  const okPct = t.requests ? (t.succeeded / t.requests) * 100 : 0;
  $('#outcome-bar').innerHTML =
    `<i style="width:${okPct.toFixed(2)}%;background:var(--series)"></i>`
    + `<i style="width:${(100 - okPct).toFixed(2)}%;background:var(--bad)"></i>`;
  $('#outcome-list').innerHTML = `
    <li><span class="dot" style="background:var(--series)"></span><b>${nf.format(t.succeeded)}</b> succeeded</li>
    <li><span class="dot" style="background:var(--bad)"></span><b>${nf.format(t.failed)}</b> failed</li>
    <li><b>${t.errorRate}%</b> error rate</li>`;

  const maxStatus = Math.max(1, ...d.statuses.map((s) => s.count));
  $('#statuses').innerHTML = d.statuses.map((s) => {
    const k = statusKind(s.code);
    const colour = k === '5' ? 'var(--bad)' : k === '4' ? 'var(--warn)' : k === '3' ? 'var(--lav)' : 'var(--series)';
    return `<li data-k="${esc(k)}">
      <span class="code">${esc(s.code)}</span>
      <span class="track"><i style="width:${((s.count / maxStatus) * 100).toFixed(1)}%;background:${colour}"></i></span>
      <span class="n">${nf.format(s.count)}</span>
    </li>`;
  }).join('') || '<li><span class="n">No responses recorded.</span></li>';

  /* ---- endpoints ---- */
  const maxRoute = Math.max(1, ...d.routes.map((r) => r.requests));
  $('#routes').innerHTML =
    '<thead><tr><th>Endpoint</th><th class="num">Reqs</th><th class="magn"></th><th class="num">Errors</th><th class="num">Avg</th><th class="num">Max</th></tr></thead><tbody>'
    + d.routes.map((r) => `<tr>
        <td><span class="meth">${esc(r.method)}</span> <span class="rt">${esc(r.route)}</span></td>
        <td class="num">${nf.format(r.requests)}</td>
        <td class="magn"><i style="width:${((r.requests / maxRoute) * 100).toFixed(1)}%"></i></td>
        <td class="num"${r.errors ? ' style="color:var(--bad)"' : ''}>${nf.format(r.errors)}</td>
        <td class="num">${esc(ms(r.avgMs))}</td>
        <td class="num">${esc(ms(r.maxMs))}</td>
      </tr>`).join('')
    + '</tbody>';

  /* ---- live log ---- */
  $('#recent').innerHTML =
    '<thead><tr><th>Time</th><th>Method</th><th>Endpoint</th><th class="num">Status</th><th class="num">Took</th></tr></thead><tbody>'
    + d.recent.map((r) => `<tr class="${r.status >= 400 ? 'is-err' : ''}">
        <td>${esc(clockS(r.at))}</td>
        <td><span class="meth">${esc(r.method)}</span></td>
        <td class="rt">${esc(r.route)}</td>
        <td class="num st" data-k="${esc(statusKind(r.status))}">${esc(r.status)}</td>
        <td class="num">${esc(ms(r.ms))}</td>
      </tr>`).join('')
    + '</tbody>';
}

/* ---------------- the chart ----------------
 *
 * Drawn as inline SVG at the container's real pixel size. An earlier CSS
 * version let the browser size the columns, and quiet minutes took an
 * intrinsic width that squeezed the busy ones to nothing. Explicit geometry
 * cannot do that.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART_H = 168;
const GAP = 2;
const RADIUS = 3;

let chartSeries = [];

function drawChart(series) {
  chartSeries = series;
  const host = $('#chart');
  const width = Math.max(120, Math.round(host.getBoundingClientRect().width));
  const n = series.length;
  const slot = width / n;
  const barW = Math.max(1, slot - GAP);
  const peak = Math.max(1, ...series.map((s) => s.requests));
  const scale = (v) => (v / peak) * (CHART_H - 4);

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(CHART_H));
  svg.setAttribute('viewBox', `0 0 ${width} ${CHART_H}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label',
    `Requests per minute for the last ${n} minutes. Peak ${peak} in one minute. A table of the same data is below.`);

  series.forEach((s, i) => {
    const x = i * slot;
    if (!s.requests) {
      // a quiet minute: a baseline tick, so the gap is visibly "nothing", not missing
      const tick = document.createElementNS(SVG_NS, 'rect');
      tick.setAttribute('x', x.toFixed(2)); tick.setAttribute('y', String(CHART_H - 2));
      tick.setAttribute('width', barW.toFixed(2)); tick.setAttribute('height', '2');
      tick.setAttribute('rx', '1'); tick.setAttribute('class', 'tick');
      svg.appendChild(tick);
      return;
    }
    const okN = s.requests - s.errors;
    const hBad = s.errors ? Math.max(2, scale(s.errors)) : 0;
    const hOk = okN ? Math.max(2, scale(okN)) : 0;
    // failed sits on top of succeeded, with a 2px surface gap between the fills
    let y = CHART_H;
    if (hOk) {
      y -= hOk;
      svg.appendChild(bar(x, y, barW, hOk, 'ok', s.errors ? 0 : RADIUS));
    }
    if (hBad) {
      y -= (hOk ? GAP : 0) + hBad;
      svg.appendChild(bar(x, y, barW, hBad, 'bad', RADIUS));
    }
  });

  // one transparent hit area per minute, wider than the bar, for hover
  series.forEach((s, i) => {
    const hit = document.createElementNS(SVG_NS, 'rect');
    hit.setAttribute('x', (i * slot).toFixed(2)); hit.setAttribute('y', '0');
    hit.setAttribute('width', Math.max(slot, 6).toFixed(2)); hit.setAttribute('height', String(CHART_H));
    hit.setAttribute('class', 'hit'); hit.dataset.i = String(i);
    svg.appendChild(hit);
  });

  host.replaceChildren(svg);
}

function bar(x, y, w, h, kind, rx) {
  const r = document.createElementNS(SVG_NS, 'rect');
  r.setAttribute('x', x.toFixed(2)); r.setAttribute('y', y.toFixed(2));
  r.setAttribute('width', w.toFixed(2)); r.setAttribute('height', h.toFixed(2));
  if (rx) { r.setAttribute('rx', String(Math.min(rx, w / 2))); }
  r.setAttribute('class', `bar bar-${kind}`);
  return r;
}

/* hover: a crosshair column and a tooltip */
const tip = document.createElement('div');
tip.className = 'obs-tip'; tip.hidden = true;
document.body.appendChild(tip);

function showTip(i, ev) {
  const s = chartSeries[i];
  if (!s) return;
  tip.innerHTML = `<b>${nf.format(s.requests)} request${s.requests === 1 ? '' : 's'}</b>`
    + (s.errors ? `<b class="t-bad">${nf.format(s.errors)} failed</b>` : '')
    + (s.requests ? `<b class="t-dim">avg ${esc(ms(s.avgMs))}</b>` : '')
    + `<em>${esc(clock(s.minute))}</em>`;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(window.innerWidth - r.width - 12, Math.max(12, ev.clientX - r.width / 2))}px`;
  tip.style.top = `${Math.max(12, ev.clientY - r.height - 14)}px`;
}

$('#chart').addEventListener('mousemove', (e) => {
  const hit = e.target.closest?.('.hit');
  if (!hit) return;
  $('#chart').querySelectorAll('.hit.on').forEach((h) => h.classList.remove('on'));
  hit.classList.add('on');
  showTip(Number(hit.dataset.i), e);
});
$('#chart').addEventListener('mouseleave', () => {
  tip.hidden = true;
  $('#chart').querySelectorAll('.hit.on').forEach((h) => h.classList.remove('on'));
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (chartSeries.length) drawChart(chartSeries); }, 150);
});

/* ---------------- live connection ---------------- */

function connect() {
  es?.close();
  setLive('connecting', 'Connecting…');
  es = new EventSource('/api/metrics/stream');

  es.onopen = () => setLive('live', 'Live');
  es.onmessage = (ev) => {
    try { render(JSON.parse(ev.data)); setLive('live', 'Live'); }
    catch { /* a malformed frame; the next one will do */ }
  };
  es.onerror = () => {
    setLive('offline', 'Reconnecting…');
    // EventSource retries on its own; this only reflects the state honestly.
  };
}

/* ---------------- this device ---------------- *
 * An active device is one that keeps saying it is here. Counting page loads
 * would leave a closed tab looking like a user forever.
 */

function deviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) { id = `d-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`; localStorage.setItem(DEVICE_KEY, id); }
    return id;
  } catch { return `d-${Math.random().toString(36).slice(2)}`; }
}

function beat() {
  if (document.hidden) return;         // a background tab is not an active user
  fetch('/api/metrics/heartbeat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: deviceId() }),
  }).catch(() => { /* offline; it will be counted as idle, correctly */ });
}

/* ---------------- demonstration tools ---------------- */

async function setupDevTools() {
  try {
    const { devTools } = await (await fetch('/api/dev/enabled')).json();
    if (!devTools) return;
    $('#dev-card').hidden = false;

    $('#btn-boom').addEventListener('click', async () => {
      $('#dev-note').textContent = 'Sending…';
      const r = await fetch('/api/dev/boom', { method: 'POST' }).catch(() => null);
      $('#dev-note').textContent = r
        ? `The server answered ${r.status}. Watch the error rate and the log.`
        : 'The request did not complete.';
    });
    $('#btn-slow').addEventListener('click', async () => {
      $('#dev-note').textContent = 'Sending…';
      const t0 = performance.now();
      await fetch('/api/dev/slow').catch(() => null);
      $('#dev-note').textContent = `Took ${Math.round(performance.now() - t0)}ms. Watch average and P95 latency.`;
    });
  } catch { /* the tools are optional */ }
}

/* ---------------- boot ---------------- */

(async function boot() {
  try {
    const prefs = await (await fetch('/api/preferences')).json();
    document.documentElement.dataset.contrast = prefs.highContrast === 'true' ? 'high' : 'normal';
    document.documentElement.dataset.motion = prefs.reduceMotion === 'true' ? 'reduce' : 'full';
    document.documentElement.style.setProperty('--scale', prefs.textScale || '1');
  } catch { /* defaults are fine */ }

  try { render(await (await fetch('/api/metrics/summary')).json()); }
  catch { setLive('offline', 'Server unreachable'); }

  connect();
  beat();
  setInterval(beat, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) beat(); });
  setupDevTools();
})();
