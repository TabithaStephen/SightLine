/**
 * SIGHTLINE desktop — a thin Electron shell around the same server and
 * dashboard. It starts the API in a child process, waits for it, and opens the
 * dashboard in a native window with a proper menu.
 *
 * The Chrome extension still does the work on external sites; this only gives
 * the dashboard a home outside the browser, which matters for a screen-reader
 * user who wants it always available rather than lost among tabs.
 */

const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const API = 'http://localhost:4517';
const DEMO = 'http://localhost:7731';

let serverProc = null, demoProc = null, win = null;

function startChild(file) {
  const p = spawn(process.execPath, [path.join(ROOT, file)], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (d) => process.stdout.write(`[${file}] ${d}`));
  p.stderr.on('data', (d) => process.stderr.write(`[${file}] ${d}`));
  return p;
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 900, minWidth: 940, minHeight: 640,
    title: 'Sightline',
    backgroundColor: '#07060b',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    show: false,
  });

  win.once('ready-to-show', () => win.show());
  win.loadURL(API);

  // Anything that is not the dashboard opens in the real browser, where the
  // Sightline extension lives.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(API)) { e.preventDefault(); shell.openExternal(url); }
  });
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'Sightline',
      submenu: [
        { label: 'Reload dashboard', accelerator: 'CmdOrCtrl+R', click: () => win?.loadURL(API) },
        { label: 'Open practice site in browser', click: () => shell.openExternal(DEMO) },
        { type: 'separator' },
        {
          label: 'How to load the Chrome extension',
          click: () => dialog.showMessageBox(win, {
            type: 'info',
            title: 'Load the Sightline extension',
            message: 'Sightline fills forms through a Chrome extension.',
            detail: '1. Open Chrome and go to chrome://extensions\n'
              + '2. Turn on Developer mode (top right)\n'
              + '3. Press "Load unpacked"\n'
              + `4. Choose this folder:\n   ${path.join(ROOT, 'extension')}\n\n`
              + 'Then open any site with a form, click the Sightline icon, and press "Use my open dashboard session".',
            buttons: ['Got it', 'Reveal the folder'],
          }).then((r) => { if (r.response === 1) shell.showItemInFolder(path.join(ROOT, 'extension')); }),
        },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

app.whenReady().then(async () => {
  serverProc = startChild('server/index.js');
  demoProc = startChild('demo/demo-server.js');

  const ready = await waitFor(`${API}/api/health`);
  buildMenu();

  if (!ready) {
    dialog.showErrorBox('Sightline could not start',
      'The Sightline server did not come up on port 4517.\nIs something else already using that port?');
    return app.quit();
  }
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

function stopChildren() {
  for (const p of [serverProc, demoProc]) { try { p?.kill(); } catch { /* already gone */ } }
  serverProc = demoProc = null;
}

app.on('before-quit', stopChildren);
app.on('window-all-closed', () => { stopChildren(); if (process.platform !== 'darwin') app.quit(); });
