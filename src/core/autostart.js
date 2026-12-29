import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { iconPng } from '../icons.js';

/**
 * The file name of both entries the app writes. package.json `desktopName` must
 * equal it: Electron sets the window's Wayland app_id / X11 WM_CLASS from
 * `desktopName`, and that is how Plasma ties a running window to this entry (BBR-81).
 */
export const ENTRY_FILE = 'browse-bridge.desktop';
/** hicolor sizes the application-menu entry installs its icon at. */
export const MENU_ICON_SIZES = [48, 128];

/** An XDG base directory: the variable when set, else `~/<fallback>`. */
function xdgBase(env, variable, fallback) {
  return env[variable] || join(env.HOME || homedir(), fallback);
}

/** Electron's setLoginItemSettings does nothing on Linux; XDG autostart is what Plasma reads. */
export function autostartPath(env = process.env) {
  return join(xdgBase(env, 'XDG_CONFIG_HOME', '.config'), 'autostart', ENTRY_FILE);
}

/** Where the application-menu entry (KRunner, Kickoff, GNOME's overview) lives. */
export function appMenuPath(env = process.env) {
  return join(xdgBase(env, 'XDG_DATA_HOME', '.local/share'), 'applications', ENTRY_FILE);
}

/** The installed icon at one hicolor size; the entry names it as `Icon=browse-bridge`. */
export function appMenuIconPath(size, env = process.env) {
  return join(xdgBase(env, 'XDG_DATA_HOME', '.local/share'), 'icons', 'hicolor', `${size}x${size}`, 'apps', 'browse-bridge.png');
}

/** Quote one Exec= argument per the desktop entry spec. */
function desktopQuote(arg) {
  if (!/[\s"'\\`$<>|&;*?#()]/.test(arg)) return arg;
  return `"${arg.replace(/(["`$\\])/g, '\\$1')}"`;
}

/** The autostart entry by default; `{ menu: true }` is the application-menu entry (an Icon, no autostart keys). */
export function desktopEntry(execArgv, { menu = false } = {}) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=browse-bridge',
    'Comment=Bridge a remote agent host\'s browse relay to this browser over SSH',
    `Exec=${execArgv.map(desktopQuote).join(' ')}`,
    ...(menu ? ['Icon=browse-bridge', 'Categories=Network;'] : []),
    'Terminal=false',
    ...(menu ? [] : ['X-GNOME-Autostart-enabled=true', 'X-KDE-autostart-after=panel']),
    '',
  ].join('\n');
}

/**
 * The plain launch argv that the autostart and application-menu entries name.
 * A source checkout runs its own `bin/browse-bridge`. A packaged AppImage runs
 * `$APPIMAGE`, the file the user keeps: its `execPath` is the transient
 * `/tmp/.mount_*` mount, gone after the next launch. Any other packaged build
 * runs its `execPath`. `packaged` is checked first, so a source run started
 * from inside some other AppImage (which inherits `$APPIMAGE`) still names the
 * checkout. On Windows (BBR-116) the portable exe unpacks to a temporary
 * directory on every launch, so it runs $PORTABLE_EXECUTABLE_FILE, the file the
 * user keeps; a source run there has no shell launcher and runs Electron itself.
 */
export function launcherArgv({ packaged, execPath, appPath, env = process.env, platform = process.platform }) {
  if (platform === 'win32') {
    if (!packaged) return [execPath, appPath];
    return [isPortableExe({ env, platform }) ? env.PORTABLE_EXECUTABLE_FILE : execPath];
  }
  if (!packaged) return [join(appPath, 'bin', 'browse-bridge')];
  if (env.APPIMAGE) return [env.APPIMAGE];
  return [execPath];
}

/** Running as the Windows portable exe? Its launcher sets PORTABLE_EXECUTABLE_FILE to its own path. */
export function isPortableExe({ env = process.env, platform = process.platform } = {}) {
  return platform === 'win32' && Boolean(env.PORTABLE_EXECUTABLE_FILE);
}

/**
 * Whether the app offers to write its own application-menu entry. A source
 * checkout and an AppImage install none by themselves; a build installed by a
 * package manager ships its own, so it is not offered there.
 * Nor on Windows, where the installer makes the Start menu shortcut.
 */
export function offersAppMenu({ packaged, env = process.env, platform = process.platform }) {
  if (platform === 'win32') return false;
  return !packaged || Boolean(env.APPIMAGE);
}

/** The flag the login autostart passes so the app starts in the tray without a window. */
export const HIDDEN_FLAG = '--hidden';

export function autostartArgv(launcher) {
  return [...launcher, HIDDEN_FLAG];
}

export function startsHidden(argv) {
  return argv.includes(HIDDEN_FLAG);
}

export function isAutostartEnabled(env = process.env) {
  return existsSync(autostartPath(env));
}

function writeEntry(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return readFileSync(path, 'utf8').includes('Exec=');
}

export function setAutostart(enabled, execArgv, env = process.env) {
  const path = autostartPath(env);
  if (!enabled) {
    rmSync(path, { force: true });
    return false;
  }
  return writeEntry(path, desktopEntry(execArgv));
}

export function isAppMenuEnabled(env = process.env) {
  return existsSync(appMenuPath(env));
}

/**
 * Add or remove the application-menu entry and its icons. `launcher` is the
 * plain launch argv: a menu launch shows the window, so it never carries --hidden.
 */
export function setAppMenu(enabled, launcher, env = process.env) {
  const path = appMenuPath(env);
  const icons = MENU_ICON_SIZES.map((size) => appMenuIconPath(size, env));
  if (!enabled) {
    for (const p of [path, ...icons]) rmSync(p, { force: true });
    return false;
  }
  for (const [i, size] of MENU_ICON_SIZES.entries()) {
    mkdirSync(dirname(icons[i]), { recursive: true });
    writeFileSync(icons[i], iconPng('ready', size));
  }
  return writeEntry(path, desktopEntry(launcher, { menu: true }));
}

/**
 * Start at login, for main.js: the XDG entry on Linux, Electron's login item (the user's
 * Run registry key) on Windows (BBR-116). `argv` is autostartArgv's. On Windows `enabled`
 * reads executableWillLaunchAtLogin, which is false when the user switched the entry off
 * in Task Manager, so the start-up refresh never switches it back on.
 */
export function loginEntry(app, argv, { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') {
    return { enabled: () => isAutostartEnabled(env), set: (on) => { setAutostart(on, argv, env); } };
  }
  const item = { path: argv[0], args: argv.slice(1) };
  return {
    enabled: () => Boolean(app.getLoginItemSettings(item).executableWillLaunchAtLogin),
    set: (on) => { app.setLoginItemSettings({ ...item, openAtLogin: Boolean(on) }); },
  };
}
