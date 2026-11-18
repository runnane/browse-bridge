import { app, BrowserWindow, Menu, Notification, Tray, clipboard, ipcMain, nativeImage, nativeTheme, shell } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, normalizeAppConfig, saveConfig } from './core/config.js';
import { Logger } from './core/log.js';
import { timed, createLagMonitor } from './core/stall.js';
import { HOST_ACTIONS, HostManager, runHostAction } from './core/hosts.js';
import { autostartArgv, isAutostartEnabled, setAutostart, startsHidden } from './core/autostart.js';
import { iconPng } from './icons.js';

const here = fileURLToPath(new URL('.', import.meta.url));

// Two copies would fight over the proxy port; the second one just shows the first's window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start);
}

let tray = null;
let win = null;
let hosts = null;
/** The first host's controller. Looked up on every use: a changed host gets a new controller. */
const ctl = () => hosts.primary();
let logger = null;
let lastOverall = null;
let quitting = false;
let lagMonitor = null;

const paths = () => {
  const dir = app.getPath('userData');
  return {
    config: join(dir, 'config.json'),
    log: join(dir, 'logs', 'app.log'),
    control: join(dir, 'ssh'),
  };
};

/** The argv autostart re-launches: the packaged binary, or the source checkout's launcher. */
function launchArgv() {
  return autostartArgv(app.isPackaged ? [process.execPath] : [join(app.getAppPath(), 'bin', 'browse-bridge')]);
}

function icon(state) {
  return nativeImage.createFromBuffer(iconPng(state, 32), { scaleFactor: 1 });
}

async function start() {
  const p = paths();
  logger = new Logger({ file: p.log });
  let config;
  try {
    config = loadConfig(p.config);
  } catch (err) {
    logger.error('config', `config unreadable, using defaults: ${err.message}`);
    config = loadConfig('/nonexistent');
  }
  // The window and tray drive the first host (BBR-13/BBR-14 add the rest); an empty list gets a blank one in memory.
  if (!config.hosts.length) config = normalizeAppConfig({ ...config, hosts: [{}] });
  lagMonitor = createLagMonitor(logger);
  lagMonitor.start();
  hosts = new HostManager({ logger, controlDir: p.control });
  // Test hook: render light or dark without a desktop theme.
  if (process.env.BB_THEME === 'dark' || process.env.BB_THEME === 'light') nativeTheme.themeSource = process.env.BB_THEME;

  // The tray needs a desktop session (GTK display); the headless test hooks render the window only.
  if (!process.env.BB_SMOKE_OUT && !process.env.BB_PROBE_WINDOW) {
    tray = new Tray(icon('stopped'));
    // On Linux (StatusNotifierItem) a left click is not reliably delivered, so every control is in the menu too.
    tray.on('click', () => showWindow());
  }

  hosts.on('change', (snap) => {
    // The window shows every host; the tray still follows the first one (BBR-14).
    win?.webContents.send('state', snap);
    if (snap.id === hosts.ids()[0]) updateTray(snap);
  });
  logger.onEntry((entry) => win?.webContents.send('log', entry));

  // Creates the controllers and connects the hosts with autoConnect on.
  await hosts.apply(config);
  registerIpc();
  updateTray(ctl().snapshot());
  logger.info('app', `started; config ${p.config}`);

  // Keep an existing login entry in the current form (earlier releases wrote it without --hidden).
  if (isAutostartEnabled()) setAutostart(true, launchArgv());
  // A launch by hand shows the window; only the login autostart (--hidden) starts in the tray.
  if (!startsHidden(process.argv) || !ctl().configured) showWindow();
  if (process.env.BB_SMOKE_OUT) smoke(process.env.BB_SMOKE_OUT);
  if (process.env.BB_PROBE_WINDOW) probeWindow(process.env.BB_PROBE_WINDOW);
}

/** Test hook: after start-up settles, record whether a window was opened, then quit. */
async function probeWindow(outFile) {
  const { writeFileSync } = await import('node:fs');
  await new Promise((r) => setTimeout(r, 3000));
  writeFileSync(outFile, JSON.stringify({ window: Boolean(win), visible: Boolean(win?.isVisible()), argv: process.argv.slice(1) }));
  await quit();
}

/**
 * Test hook: open the window, wait for the renderer to draw state, save a
 * screenshot and the rendered text, then quit. Used to check the UI loads
 * without a desktop session.
 */
async function smoke(outPrefix) {
  const { writeFileSync } = await import('node:fs');
  showWindow();
  if (process.env.BB_SMOKE_SIZE) win.setContentSize(...process.env.BB_SMOKE_SIZE.split('x').map(Number));
  const errors = [];
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) errors.push(e.message); });
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  if (process.env.BB_SMOKE_PAIR) {
    await ctl().setupRemote();
    await ctl().pair();
  }
  await new Promise((r) => setTimeout(r, 2500));
  const text = await win.webContents.executeJavaScript('document.body.innerText');
  writeFileSync(`${outPrefix}.png`, (await win.webContents.capturePage()).toPNG());
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name, ms = 400) => {
    await new Promise((r) => setTimeout(r, ms));
    writeFileSync(`${outPrefix}-${name}.png`, (await win.webContents.capturePage()).toPNG());
  };
  for (const [i, tab] of ['status', 'traffic', 'log', 'settings'].entries()) {
    await js(`document.querySelector('[data-tab=${tab}]').click(); document.getElementById('pairDialog').open && document.getElementById('btnPairClose').click();`);
    await shot(tab, i === 1 ? 1500 : 400);
  }
  // With more than one host: select the second, and show its status and its own log.
  let second = null;
  const ids = hosts.ids();
  if (ids.length > 1) {
    await js(`document.querySelector('[data-host="${ids[1]}"]').click(); document.querySelector('[data-tab=status]').click();`);
    await shot('host2');
    second = await js('document.body.innerText');
    await js(`document.querySelector('[data-tab=log]').click();`);
    await shot('host2-log');
  }
  // BB_SMOKE_INVALID=1: submit an Add Host form whose id clashes with the first host's, and record the inline error.
  // The config refuses it before writing anything.
  let invalid = null;
  if (process.env.BB_SMOKE_INVALID) {
    await js(`document.querySelector('[data-tab=settings]').click(); document.getElementById('btnAddHost').click();
      const f = document.getElementById('settings'); f.hostId.value = ${JSON.stringify(ids[0])}; f.host.value = 'jon@new.invalid';
      f.dispatchEvent(new Event('input')); f.requestSubmit();`);
    await shot('invalid', 800);
    invalid = await js(`[...document.querySelectorAll('.field-error:not([hidden]), #formError:not([hidden])')].map((e) => (e.id || '') + ': ' + e.textContent)`);
  }
  writeFileSync(`${outPrefix}.json`, JSON.stringify({ text, second, invalid, errors, tray: Boolean(tray), snapshot: hosts.snapshot() }, null, 2));
  await quit();
}

function notify(title, body) {
  if (Notification.isSupported()) timed(logger, `notify "${title}"`, () => new Notification({ title, body, silent: true }).show(), { trace: true });
}

let lastTrayKey = null;
let trayHostId = null;

function updateTray(snap) {
  if (!tray) return;
  // Removing the first host hands the tray to the next one: that is not a connect or disconnect to notify about.
  if (snap.id !== trayHostId) {
    trayHostId = snap.id;
    lastOverall = null;
  }
  // Proxy events fire on every extension retry; rebuilding the menu that often replaces it under the cursor.
  const t = snap.traffic;
  const key = JSON.stringify([snap.overall, snap.connected, snap.busy, snap.warnings, snap.host, snap.tunnel.detail, t && [t.connectionsActive, Math.floor((t.bytesUp + t.bytesDown) / 65536)]]);
  if (key === lastTrayKey) return;
  lastTrayKey = key;
  // Every call is timed; the begin line is written only on a state transition, where the freeze was seen (BBR-4).
  const trace = lastOverall !== snap.overall;
  const step = (label, fn) => timed(logger, label, fn, { trace });
  step('tray.setImage', () => tray.setImage(icon(snap.overall)));
  const where = snap.host ? ` — ${snap.host}` : '';
  step('tray.setToolTip', () => tray.setToolTip(`browse-bridge: ${snap.label}${where}${snap.busy ? ` (${snap.busy}…)` : ''}`));
  if (lastOverall && lastOverall !== snap.overall) {
    if (snap.overall === 'ready') notify('browse connected', `Agents on ${snap.host} can use this browser.`);
    else if (lastOverall === 'ready' && ['error', 'needsPairing', 'relayIdle'].includes(snap.overall)) {
      notify('browse disconnected', `${snap.label}${snap.tunnel.detail ? `: ${snap.tunnel.detail}` : ''}`);
    }
  }
  lastOverall = snap.overall;
  step('tray.setContextMenu', () => tray.setContextMenu(buildMenu(snap)));
}

function buildMenu(snap) {
  const connected = snap.connected;
  const busy = Boolean(snap.busy);
  const t = snap.traffic;
  return Menu.buildFromTemplate([
    { label: `${snap.label}${snap.host ? ` — ${snap.host}` : ''}`, enabled: false },
    ...(t ? [{ label: `Traffic ↑ ${fmtBytes(t.bytesUp)}  ↓ ${fmtBytes(t.bytesDown)}  (${t.connectionsActive} open)`, enabled: false }] : []),
    ...snap.warnings.map((w) => ({ label: `⚠ ${w}`, enabled: false })),
    { type: 'separator' },
    connected
      ? { label: 'Disconnect', click: () => ctl().disconnect() }
      : { label: 'Connect', enabled: ctl().configured, click: () => ctl().connect() },
    { label: 'Pair browser…', enabled: ctl().configured && !busy, click: () => { showWindow(); ctl().pair().catch(report); } },
    { label: 'Start relay', enabled: ctl().configured && !busy, click: () => ctl().startRelay().catch(report) },
    { label: 'Set up remote host', enabled: ctl().configured && !busy, click: () => { showWindow(); ctl().setupRemote().catch(report); } },
    { type: 'separator' },
    { label: 'Show window', click: () => showWindow() },
    { label: 'Open log file', click: () => shell.openPath(paths().log) },
    {
      label: 'Start at login',
      type: 'checkbox',
      checked: isAutostartEnabled(),
      click: (item) => { setAutostart(item.checked, launchArgv()); lastTrayKey = null; updateTray(ctl().snapshot()); },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => quit() },
  ]);
}

function report(err) {
  logger.error('app', err.message);
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

function showWindow() {
  if (win) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    // Wide enough for the host list beside the tabs.
    width: 880,
    height: 540,
    minWidth: 600,
    minHeight: 420,
    useContentSize: true,
    title: 'browse-bridge',
    icon: icon('ready'),
    autoHideMenuBar: true,
    // Breeze window colour, so the first frame is not a white flash.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#202326' : '#eff0f1',
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.setMenu(null);
  win.loadFile(join(here, 'ui', 'index.html'));
  // Closing the window keeps the tunnel running in the tray.
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });
}

async function quit() {
  quitting = true;
  lagMonitor?.stop();
  await hosts?.stopAll();
  app.quit();
}

// Keep running in the tray when the window closes.
app.on('window-all-closed', () => {});
app.on('before-quit', () => { quitting = true; });

/** The tray follows the first host (BBR-14 makes it per host); after an add or remove that may be another host. */
function refreshTray() {
  lastTrayKey = null;
  updateTray(ctl().snapshot());
}

function registerIpc() {
  const save = (cfg) => saveConfig(paths().config, cfg);
  ipcMain.handle('state', () => hosts.snapshot());
  ipcMain.handle('log', () => logger.ring);
  // Every per-host action names its host; an unknown id is an error, never the first host.
  for (const action of Object.keys(HOST_ACTIONS)) {
    ipcMain.handle(action, (_e, id) => runHostAction(hosts, action, id));
  }
  ipcMain.handle('copy', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('openLogFile', () => shell.openPath(paths().log));
  ipcMain.handle('autostart', () => isAutostartEnabled());
  ipcMain.handle('setAutostart', (_e, on) => setAutostart(Boolean(on), launchArgv()));
  ipcMain.handle('saveConfig', async (_e, id, raw) => {
    const clean = await hosts.editHost(id, raw, save);
    logger.info('config', `saved host ${id} (${clean.host || '—'}, local port ${clean.localPort})`);
    return clean;
  });
  ipcMain.handle('addHost', async (_e, raw) => {
    const clean = await hosts.addHost(raw, save);
    logger.info('config', `added host ${clean.id} (${clean.host || '—'}, local port ${clean.localPort})`);
    refreshTray();
    return clean;
  });
  ipcMain.handle('removeHost', async (_e, id) => {
    await hosts.removeHost(id, save);
    refreshTray();
    return hosts.snapshot();
  });
}
