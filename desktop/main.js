/**
 * SIGHTLINE desktop
 *
 * Launches like an ordinary application: double-click it and the dashboard is
 * there. It owns the lifetime of the Sightline server and the practice site —
 * starting them, waiting for health, and shutting them down on quit.
 *
 * Two things it is careful about:
 *   1. ONE instance. A second launch focuses the window already open.
 *   2. NO duplicate backends. If a server is already healthy on the port (say
 *      you ran `npm start` in a terminal), it adopts it rather than starting a
 *      rival — and leaves it running on quit, because it is not ours to stop.
 */

const {
  app, BrowserWindow, Menu, shell, dialog, nativeImage, nativeTheme,
  systemPreferences, session,
} = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

/* ------------------------------------------------------------------ *
 * Where things are. In a packaged build the app's own files sit in
 * process.resourcesPath/app; in development they are one level up.
 * ------------------------------------------------------------------ */
const PACKAGED = app.isPackaged;
const ROOT = PACKAGED ? path.join(process.resourcesPath, 'app') : path.join(__dirname, '..');

const API_PORT = Number(process.env.SIGHTLINE_PORT) || 4517;
const DEMO_PORT = Number(process.env.SIGHTLINE_DEMO_PORT) || 7731;
const API = `http://localhost:${API_PORT}`;
const DEMO = `http://localhost:${DEMO_PORT}`;

const ICON = path.join(ROOT, 'build', 'icons', process.platform === 'win32' ? 'icon.ico' : 'icon-512.png');

/* ------------------------------------------------------------------ *
 * Where an INSTALLED Sightline keeps things.
 *
 * A packaged .app or .exe cannot use the project folder: there is no
 * project folder, and writing inside the bundle is wrong (read-only on
 * many installs, and wiped on update). So the desktop app decides these
 * paths and passes them to the server.
 * ------------------------------------------------------------------ */

/** Writable home for the database and the cached voice clips. */
function dataDir() {
  if (process.env.SIGHTLINE_DATA_DIR) return process.env.SIGHTLINE_DATA_DIR;
  return PACKAGED ? path.join(app.getPath('userData'), 'data') : path.join(ROOT, 'data');
}

/**
 * Where the ElevenLabs key lives. Checked in order; the first that exists
 * wins, and the first in the list is what we tell the user to create.
 */
function envCandidates() {
  const list = [];
  if (process.env.SIGHTLINE_ENV_FILE) list.push(process.env.SIGHTLINE_ENV_FILE);
  if (PACKAGED) {
    list.push(path.join(app.getPath('userData'), '.env'));        // the proper place once installed
    list.push(path.join(path.dirname(app.getPath('exe')), '.env')); // beside a portable build
    list.push(path.join(ROOT, '.env'));                            // inside the bundle, if someone put one there
  } else {
    list.push(path.join(ROOT, '.env'));                            // the project root, in development
  }
  return [...new Set(list)];
}

function envFile() {
  const list = envCandidates();
  return list.find((f) => fs.existsSync(f)) || list[0];
}

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */
const children = new Map();       // file -> ChildProcess, only ones WE started
const logs = [];                  // recent child output, for the failure dialog
let win = null;
let splash = null;
let quitting = false;

const note = (line) => {
  logs.push(line);
  if (logs.length > 120) logs.shift();
  process.stdout.write(line.endsWith('\n') ? line : `${line}\n`);
};

/* ------------------------------------------------------------------ *
 * Servers
 * ------------------------------------------------------------------ */

async function isUp(url, ms = 1200) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return res.ok;
  } catch { return false; }
}

function startChild(file, extraEnv = {}) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) {
    note(`[${file}] missing at ${full}`);
    return null;
  }
  const child = spawn(process.execPath, [full], {
    cwd: ROOT,
    // ELECTRON_RUN_AS_NODE makes the Electron binary behave as plain Node,
    // so a packaged app needs no separate Node installed.
    env: {
      ...process.env,
      // The server has no idea it is inside an application bundle; tell it
      // where the key and the writable data directory actually are.
      SIGHTLINE_ENV_FILE: envFile(),
      SIGHTLINE_DATA_DIR: dataDir(),
      ...extraEnv,
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tag = (d) => String(d).split('\n').filter((l) => l.trim()).forEach((l) => note(`[${file}] ${l}`));
  child.stdout.on('data', tag);
  child.stderr.on('data', tag);
  child.on('exit', (code, signal) => {
    children.delete(file);
    if (!quitting) note(`[${file}] exited (code ${code}, signal ${signal ?? 'none'})`);
  });
  children.set(file, child);
  return child;
}

/**
 * Bring a service up, unless something healthy is already there.
 * @returns {Promise<'adopted'|'started'|'failed'>}
 */
async function ensureService(file, healthUrl, label, env = {}) {
  if (await isUp(healthUrl)) {
    note(`[${label}] already running — adopting it, and leaving it alone on quit`);
    return 'adopted';
  }
  splashMessage(`Starting ${label}…`);
  if (!startChild(file, env)) return 'failed';

  for (let i = 0; i < 60; i++) {                 // up to ~15 seconds
    if (await isUp(healthUrl)) return 'started';
    if (!children.has(file)) return 'failed';     // it died while we waited
    await new Promise((r) => setTimeout(r, 250));
  }
  return 'failed';
}

function stopChildren() {
  for (const [file, child] of children) {
    try { child.kill('SIGTERM'); note(`[${file}] stopped`); } catch { /* already gone */ }
  }
  children.clear();
}

/* ------------------------------------------------------------------ *
 * Microphone
 *
 * Sightline can be spoken to, which on macOS means a TCC authorisation the
 * system only grants after the user agrees. Left to chance, the very first
 * attempt to listen pops a system dialog mid-conversation, or fails with an
 * opaque error. So we ask deliberately, and if it has been refused we say so
 * and offer to open the right settings pane.
 * ------------------------------------------------------------------ */

function micStatus() {
  if (process.platform !== 'darwin') return 'granted';     // only macOS gates this
  try { return systemPreferences.getMediaAccessStatus('microphone'); }
  catch { return 'unknown'; }
}

/** Ask macOS, showing its own prompt. Resolves to true if we may listen. */
async function ensureMicAccess() {
  if (process.platform !== 'darwin') return true;
  const status = micStatus();
  if (status === 'granted') return true;
  if (status === 'denied' || status === 'restricted') return false;
  try { return await systemPreferences.askForMediaAccess('microphone'); }
  catch { return false; }
}

function openMicSettings() {
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')
    .catch(() => { /* older macOS: the dialog text still tells them where to look */ });
}

async function showMicHelp() {
  const status = micStatus();
  if (status === 'granted') {
    return dialog.showMessageBox(win, {
      type: 'info', title: 'Microphone',
      message: 'Sightline can hear you.',
      detail: 'macOS has granted microphone access. Press the orb in the corner of the dashboard, '
        + 'or the V key, and speak.',
      buttons: ['Good'], noLink: true,
    });
  }
  if (status === 'not-determined') {
    const granted = await ensureMicAccess();
    return dialog.showMessageBox(win, {
      type: granted ? 'info' : 'warning', title: 'Microphone',
      message: granted ? 'Sightline can now hear you.' : 'Microphone access was not granted.',
      detail: granted
        ? 'Press the orb in the corner of the dashboard, or the V key, and speak.'
        : 'You can still type to Sightline. To enable speaking later, allow Sightline under '
          + 'System Settings → Privacy & Security → Microphone.',
      buttons: ['Got it'], noLink: true,
    });
  }
  const r = await dialog.showMessageBox(win, {
    type: 'warning', title: 'Microphone',
    message: 'macOS is blocking Sightline\'s microphone access.',
    detail: 'Turn Sightline on under System Settings → Privacy & Security → Microphone, '
      + 'then restart Sightline.\n\nEverything else works without it — you can type to Sightline instead.',
    buttons: ['Open settings', 'Not now'], defaultId: 0, noLink: true,
  });
  if (r.response === 0) openMicSettings();
  return r;
}

/**
 * Decide permission requests from the window. Media is granted only to our own
 * server, and only when macOS has authorised it; everything else is refused.
 */
function installPermissionHandler() {
  session.defaultSession.setPermissionRequestHandler(async (contents, permission, callback) => {
    const url = contents?.getURL?.() || '';
    const ours = url.startsWith(API);

    if (permission === 'media' || permission === 'audioCapture') {
      if (!ours) { note(`[permission] refused ${permission} to ${url.slice(0, 60)}`); return callback(false); }
      const ok = await ensureMicAccess();
      note(`[permission] microphone ${ok ? 'granted' : 'refused by macOS'}`);
      if (!ok && win) {
        // Tell them why, instead of leaving a dead button.
        showMicHelp();
      }
      return callback(ok);
    }

    // Sightline needs nothing else — no camera, no location, no notifications.
    note(`[permission] refused ${permission}`);
    callback(false);
  });

  session.defaultSession.setPermissionCheckHandler((contents, permission, origin) => {
    if (permission === 'media' || permission === 'audioCapture') {
      return String(origin || '').startsWith(API) && micStatus() === 'granted';
    }
    return false;
  });
}

/* ------------------------------------------------------------------ *
 * Windows
 * ------------------------------------------------------------------ */

function splashMessage(text) {
  if (!splash || splash.isDestroyed()) return;
  splash.webContents.executeJavaScript(
    `(() => { const m = document.getElementById('msg'); if (m) m.textContent = ${JSON.stringify(text)}; })()`,
  ).catch(() => { /* splash may have closed */ });
}

function createSplash() {
  splash = new BrowserWindow({
    width: 320, height: 300,
    frame: false, resizable: false, movable: true,
    transparent: process.platform === 'darwin',
    backgroundColor: process.platform === 'darwin' ? '#00000000' : '#06050a',
    show: false, center: true, skipTaskbar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splash.once('ready-to-show', () => splash.show());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 920, minWidth: 920, minHeight: 620,
    title: 'Sightline',
    icon: fs.existsSync(ICON) ? ICON : undefined,
    backgroundColor: '#06050a',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
    autoHideMenuBar: process.platform !== 'darwin',
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });

  // The page sets its own <title>; keep the window named Sightline regardless.
  win.on('page-title-updated', (e) => e.preventDefault());

  win.once('ready-to-show', () => {
    if (splash && !splash.isDestroyed()) splash.destroy();
    splash = null;
    win.show();
    win.focus();
  });

  win.on('closed', () => { win = null; });

  // Keep the window on Sightline; send everything else to the real browser,
  // which is where the Chrome extension lives.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(API)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(API)) { e.preventDefault(); shell.openExternal(url); }
  });

  win.loadURL(`${API}/`);            // the welcome screen
}

/* ------------------------------------------------------------------ *
 * Failure
 * ------------------------------------------------------------------ */

async function reportStartupFailure(what) {
  if (splash && !splash.isDestroyed()) { splash.destroy(); splash = null; }

  const tail = logs.slice(-14).join('\n') || '(the server produced no output)';
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: 'Sightline could not start',
    message: `${what} did not start.`,
    detail:
      `Sightline needs port ${API_PORT} for its own server.\n\n`
      + `Most often something else is already using it, or a file is missing from the installation.\n\n`
      + `Last output:\n${tail}`,
    buttons: ['Try again', 'Copy details', 'Quit'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  if (response === 0) { logs.length = 0; return boot(); }
  if (response === 1) {
    require('electron').clipboard.writeText(`Sightline startup failure\n${what}\nPort ${API_PORT}\n\n${logs.join('\n')}`);
    return reportStartupFailure(what);
  }
  quitting = true;
  stopChildren();
  app.quit();
}

/* ------------------------------------------------------------------ *
 * Menu
 * ------------------------------------------------------------------ */

function buildMenu() {
  const extensionDir = path.join(ROOT, 'extension');

  const showExtensionHelp = () => dialog.showMessageBox(win, {
    type: 'info',
    title: 'Load the Sightline extension',
    message: 'Sightline fills forms through a Chrome extension.',
    detail:
      '1. Open Chrome and go to chrome://extensions\n'
      + '2. Turn on Developer mode (top right)\n'
      + '3. Press "Load unpacked"\n'
      + `4. Choose this folder:\n   ${extensionDir}\n\n`
      + 'Then open any site with a form, click the Sightline icon in the toolbar, '
      + 'and press "Use my open dashboard session".',
    buttons: ['Got it', 'Show me the folder'],
    defaultId: 0,
    noLink: true,
  }).then((r) => { if (r.response === 1) shell.showItemInFolder(extensionDir); });

  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: 'Sightline',
      submenu: [
        { label: 'Welcome screen', accelerator: 'CmdOrCtrl+Shift+W', click: () => win?.loadURL(`${API}/`) },
        { label: 'Dashboard', accelerator: 'CmdOrCtrl+D', click: () => win?.loadURL(`${API}/app`) },
        { type: 'separator' },
        { label: 'Load the Chrome extension…', click: showExtensionHelp },
        { label: 'Microphone access…', click: showMicHelp },
        {
          label: 'Where to put the ElevenLabs key…',
          click: () => dialog.showMessageBox(win, {
            type: 'info',
            title: 'ElevenLabs voice',
            message: fs.existsSync(envFile())
              ? 'Sightline reads its ElevenLabs key from this file.'
              : 'Sightline looks for its ElevenLabs key here.',
            detail: `${envFile()}\n\nPut this line in it:\n   ELEVENLABS_API_KEY=your_key\n\n`
              + 'Then restart Sightline. Without a key everything else still works — '
              + 'only the spoken introduction is unavailable.',
            buttons: ['Got it', 'Show me the folder'],
            defaultId: 0,
            noLink: true,
          }).then((r) => {
            if (r.response !== 1) return;
            const dir = path.dirname(envFile());
            try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
            shell.openPath(dir);
          }),
        },
        { label: 'Open the practice form', click: () => shell.openExternal(DEMO) },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => win?.reload() },
        ...(process.platform === 'darwin' ? [] : [{ role: 'quit' }]),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' }, { role: 'togglefullscreen' },
        { type: 'separator' }, { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

async function boot() {
  if (!splash || splash.isDestroyed()) createSplash();

  const api = await ensureService(
    'server/index.js', `${API}/api/health`, 'the Sightline server',
    { PORT: String(API_PORT), DEMO_PORT: String(DEMO_PORT) },
  );
  if (api === 'failed') return reportStartupFailure('The Sightline server');

  // The practice site is a convenience, not a requirement — never block on it.
  ensureService(
    'demo/demo-server.js', `${DEMO}/`, 'the practice site',
    { DEMO_PORT: String(DEMO_PORT) },
  ).then((r) => note(`[practice site] ${r}`));

  splashMessage('Opening Sightline…');
  if (!win) createWindow(); else { win.loadURL(`${API}/`); win.show(); }
}

/* one instance only — a second launch focuses the first */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark';
    app.setName('Sightline');
    try { fs.mkdirSync(dataDir(), { recursive: true }); } catch { /* the server will report it */ }
    note(`[paths] data: ${dataDir()}`);
    note(`[paths] .env: ${envFile()}${fs.existsSync(envFile()) ? '' : ' (not present yet)'}`);
    if (process.platform === 'darwin' && fs.existsSync(ICON)) {
      try { app.dock.setIcon(nativeImage.createFromPath(ICON)); } catch { /* not fatal */ }
    }
    installPermissionHandler();
    note(`[paths] microphone: ${micStatus()}`);
    buildMenu();
    boot();

    app.on('activate', () => { if (!win) boot(); });
  });
}

app.on('before-quit', () => { quitting = true; stopChildren(); });
app.on('will-quit', stopChildren);
app.on('window-all-closed', () => {
  // On macOS it is normal to stay in the dock; elsewhere, closing means quit.
  if (process.platform !== 'darwin') { quitting = true; stopChildren(); app.quit(); }
});

// Never leave an orphaned server behind, however we are told to go.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { quitting = true; stopChildren(); app.quit(); });
}
process.on('exit', stopChildren);
