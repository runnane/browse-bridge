import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Logger } from '../src/core/log.js';
import { checkSmoke } from '../scripts/check-smoke.js';
import { UPDATE_LABEL } from '../src/core/labels.js';
import { UPDATE_CHECK_INTERVAL_MS, updateSummary } from '../src/core/updater.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  E2E_QUIT_ENV, FEED_ENV, PackagedUpdates, RESTART_SCRIPT, UPDATER_LOAD_FAILED, isSmokeHook, loadAutoUpdater, restartCommand, restartEnv,
  testFeedUrl, updateFailure, updaterLogger,
} from '../src/core/appupdate.js';

// ---------- a fake electron-updater: no test here imports electron-updater or reaches the network ----------

/**
 * The shape core/appupdate.js is handed: an EventEmitter with the three calls
 * and the properties it sets. Every call is counted. `checkAnswer` decides
 * what a check does; the default finds `nextVersion` and says so the way
 * electron-updater does (the event before the promise resolves).
 */
function fakeUpdater({ nextVersion = '0.2.0', checkAnswer } = {}) {
  const u = new EventEmitter();
  u.calls = { checkForUpdates: 0, downloadUpdate: 0, quitAndInstall: 0, install: [], setFeedURL: [] };
  u.autoDownload = true; // electron-updater's defaults: the module must turn both off
  u.autoInstallOnAppQuit = true;
  u.logger = console;
  u.checkForUpdates = async () => {
    u.calls.checkForUpdates += 1;
    if (checkAnswer) return checkAnswer(u);
    u.emit('update-available', { version: nextVersion });
    return { updateInfo: { version: nextVersion } };
  };
  u.downloadUpdate = async () => {
    u.calls.downloadUpdate += 1;
    return ['/home/u/.cache/browse-bridge-updater/pending/browse-bridge-x86_64.AppImage'];
  };
  u.quitAndInstall = () => { u.calls.quitAndInstall += 1; };
  /**
   * electron-updater 6.8.11's BaseUpdater.install: once per process (a second
   * call is ignored and returns false), then AppImageUpdater.doInstall, which
   * emits appimage-filename-updated when the running name carries a version
   * (`u.renameTo`), and spawns the destination only when isForceRunAfter.
   */
  u.installCalled = false;
  u.renameTo = null;
  u.install = (isSilent = false, isForceRunAfter = false) => {
    u.calls.install.push([isSilent, isForceRunAfter]);
    if (u.installCalled) return false;
    u.installCalled = true;
    if (u.renameTo) u.emit('appimage-filename-updated', u.renameTo);
    if (isForceRunAfter) u.calls.started = u.renameTo ?? 'the running path';
    return true;
  };
  u.setFeedURL = (opts) => { u.calls.setFeedURL.push(opts); };
  return u;
}

/** Fake timers: setInterval records, never fires by itself. */
function fakeTimers() {
  const t = { armed: [], cleared: [] };
  t.setInterval = (fn, ms) => { const h = { fn, ms }; t.armed.push(h); return h; };
  t.clearInterval = (h) => { t.cleared.push(h); };
  return t;
}

const settle = () => new Promise((r) => setImmediate(r));

/** A fake child_process.spawn: records each call, returns a child with on() and unref(). Never starts anything. */
function fakeSpawn(order) {
  const calls = [];
  const spawn = (command, args, options) => {
    order?.push(`spawn ${args.at(-1)}`);
    const child = new EventEmitter();
    child.unrefed = false;
    child.unref = () => { child.unrefed = true; };
    calls.push({ command, args, options, child });
    return child;
  };
  return { spawn, calls };
}

/** What an Electron main started by the AppImage runtime sees: the runtime's and AppRun's variables naming its mount. */
const MOUNT = '/tmp/.mount_browseAbC123';
const APPIMAGE_ENV = Object.freeze({
  APPIMAGE: '/home/u/Apps/browse-bridge-x86_64.AppImage',
  APPDIR: MOUNT,
  OWD: '/home/u',
  ARGV0: '/home/u/Apps/browse-bridge-x86_64.AppImage',
  HOME: '/home/u',
  LANG: 'nb_NO.UTF-8',
  WAYLAND_DISPLAY: 'wayland-0',
  PATH: `${MOUNT}:${MOUNT}/usr/sbin:/usr/local/bin:/usr/bin`,
  LD_LIBRARY_PATH: `${MOUNT}/usr/lib`,
  XDG_DATA_DIRS: `${MOUNT}/usr/share/:/usr/local/share:/usr/share:/usr/share/gnome:/usr/local/share/:/usr/share/`,
  GSETTINGS_SCHEMA_DIR: `${MOUNT}/usr/share/glib-2.0/schemas`,
});

function make({ env = {}, updater = fakeUpdater(), ...rest } = {}) {
  const logger = new Logger();
  const timers = fakeTimers();
  const pu = new PackagedUpdates({ updater, logger, env, timers, ...rest });
  return { pu, updater, logger, timers, lines: () => logger.ring.map((e) => `${e.level} ${e.message}`) };
}

// ---------- Proof 1: off means no fetch ----------

test('appupdate: with Check for updates off, nothing is checked or downloaded and no timer is armed (Proof 1)', async () => {
  const { pu, updater, timers } = make();
  pu.follow(false);
  await settle();
  assert.equal(timers.armed.length, 0, 'no daily timer while the setting is off');
  assert.equal(updater.calls.checkForUpdates, 0, 'checkForUpdates is never called while off');
  assert.equal(updater.calls.downloadUpdate, 0, 'downloadUpdate is never called while off');
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updateSummary(pu.view()).detail, 'Checking for updates is off (General → Check for updates).');
});

test('appupdate: Check Now while the setting is off fetches nothing (the check\'s own guard)', async () => {
  const { pu, updater } = make();
  pu.follow(false);
  await pu.check();
  assert.equal(updater.calls.checkForUpdates, 0, 'a direct check while off makes no call');
  assert.equal(updater.calls.downloadUpdate, 0);
});

test('appupdate: on, it checks at once and every UPDATE_CHECK_INTERVAL_MS, and downloads only after the notice', async () => {
  const { pu, updater, timers, lines } = make();
  assert.equal(updater.autoDownload, false, 'a check never downloads by itself: the module decides');
  pu.follow(true);
  await settle();
  assert.equal(updater.calls.checkForUpdates, 1);
  assert.equal(timers.armed.length, 1);
  assert.equal(timers.armed[0].ms, UPDATE_CHECK_INTERVAL_MS);
  assert.equal(updater.calls.downloadUpdate, 1, 'update-available starts the download');
  assert.ok(lines().some((l) => l === 'info update available: browse-bridge 0.2.0; downloading it, to install when browse-bridge quits'), lines().join('\n'));
  const s = updateSummary(pu.view());
  assert.equal(s.line, 'Update available: browse-bridge 0.2.0');
  assert.equal(s.canUpdate, false, 'nothing to install before the download is done');
  // The timer's tick is another check.
  await timers.armed[0].fn();
  assert.equal(updater.calls.checkForUpdates, 2);
});

test('appupdate: a check that finds nothing is "up to date" with the version; a null answer never is', async () => {
  const current = fakeUpdater({ checkAnswer: (u) => { u.emit('update-not-available', { version: '0.1.0' }); return { updateInfo: { version: '0.1.0' } }; } });
  const a = make({ updater: current });
  a.pu.follow(true);
  await settle();
  assert.equal(updateSummary(a.pu.view()).detail, 'Up to date: browse-bridge 0.1.0 is the newest release.');
  assert.equal(current.calls.downloadUpdate, 0);

  // electron-updater answers null when it is not active (not packaged, or $APPIMAGE unset).
  const inactive = fakeUpdater({ checkAnswer: () => null });
  const b = make({ updater: inactive });
  b.pu.follow(true);
  await settle();
  const s = updateSummary(b.pu.view());
  assert.match(s.detail, /^Updates are not checked: this build cannot update itself/);
  assert.doesNotMatch(s.detail, /up to date/i);
  assert.equal(s.canCheck, false);
});

// ---------- Proof 2: never restarts mid-session ----------

test('appupdate: a finished download never restarts the app; it installs on quit (Proof 2)', async () => {
  const { pu, updater, lines } = make();
  pu.follow(true);
  await settle();
  updater.emit('update-downloaded', { version: '0.2.0' });
  await settle();
  assert.equal(updater.calls.quitAndInstall, 0, 'quitAndInstall is never called on update-downloaded');
  assert.equal(updater.autoInstallOnAppQuit, true, 'it installs when the app quits');
  const s = updateSummary(pu.view());
  assert.equal(s.detail, `browse-bridge 0.2.0 is downloaded and installs when browse-bridge quits. ${UPDATE_LABEL} installs it now (every host is stopped first).`);
  assert.equal(s.canUpdate, true);
  assert.ok(lines().includes('info browse-bridge 0.2.0 downloaded; it installs when browse-bridge quits'));
});

/**
 * A fake Electron app's 'quit' event with electron-updater's ordering: its
 * install-on-quit handler (BaseUpdater.addQuitHandler) is registered at
 * download time, before the click, and reads autoInstallOnAppQuit at quit
 * time; the app's own handler is registered at the click, so it runs second.
 */
function fakeQuitting(updater, order = []) {
  const app = new EventEmitter();
  const install = updater.install;
  updater.install = (...args) => { order.push(`install(${args.join(', ')})`); return install(...args); };
  app.once('quit', () => {
    order.push('updater-quit-handler');
    if (!updater.installCalled && updater.autoInstallOnAppQuit) updater.install(true, false);
  });
  return {
    order,
    onQuit: (fn) => app.once('quit', () => { order.push('app-quit-handler'); fn(); }),
    releaseLock: () => order.push('release-lock'),
    quit: async () => { order.push('quit'); app.emit('quit', {}, 0); },
  };
}

/** A packaged run with a downloaded update, the restart's spawn faked, and the quit's order recorded. */
async function downloadedRun({ env = APPIMAGE_ENV, ...rest } = {}) {
  const order = [];
  const sp = fakeSpawn(order);
  const m = make({ env, spawn: sp.spawn, ...rest });
  m.pu.follow(true);
  await settle();
  m.updater.emit('update-downloaded', { version: '0.2.0' });
  const q = fakeQuitting(m.updater, order);
  return { ...m, q, order, spawned: sp.calls };
}

test('appupdate: Update and Restart runs the clean quit, installs silently, then starts the new file itself from the main process, never app.relaunch (BBR-105, BBR-107)', async () => {
  const { pu, updater, lines, q, order, spawned } = await downloadedRun();
  await pu.installNow({ onQuit: q.onQuit, releaseLock: q.releaseLock, quit: q.quit });
  // The install is electron-updater's, without its own spawn; the restart is ours, made once, from the app's quit handler.
  assert.deepEqual(updater.calls.install, [[true, false]], 'one install, silent, without isForceRunAfter: electron-updater starts nothing itself');
  assert.equal(updater.calls.started, undefined, 'electron-updater\'s own spawn (which passes on the old mount\'s fds) is not used');
  assert.deepEqual(order, ['quit', 'updater-quit-handler', 'app-quit-handler', 'release-lock', 'install(true, false)', 'spawn /home/u/Apps/browse-bridge-x86_64.AppImage'],
    'the lock is free, then the file is installed, then the installed file is started');
  assert.equal(spawned.length, 1);
  const [{ command, args, options, child }] = spawned;
  assert.equal(command, '/usr/bin/env');
  assert.deepEqual(args, ['bash', '-c', RESTART_SCRIPT, 'browse-bridge-restart', '/home/u/Apps/browse-bridge-x86_64.AppImage'], 'the file kept its name: the same path starts again');
  assert.equal(options.detached, true);
  assert.equal(options.stdio, 'ignore');
  assert.equal(options.cwd, '/home/u', 'never a working directory inside the old mount');
  assert.equal(child.unrefed, true, 'the quitting process does not wait for it');
  // What the spawn was actually handed, not what restartEnv returns: the old mount is gone from it.
  assert.deepEqual(options.env, {
    HOME: '/home/u',
    LANG: 'nb_NO.UTF-8',
    WAYLAND_DISPLAY: 'wayland-0',
    PATH: '/usr/local/bin:/usr/bin',
    XDG_DATA_DIRS: '/usr/local/share:/usr/share:/usr/share/gnome:/usr/local/share/:/usr/share/',
  }, 'the restart starts with none of the old mount\'s environment');
  assert.equal(updater.autoInstallOnAppQuit, false, 'its own install-on-quit stands aside: it would install first and ignore ours');
  assert.equal(updater.calls.quitAndInstall, 0, 'quitAndInstall would quit without stopping the hosts');
  assert.equal(updateSummary(pu.view()).line, 'Updating browse-bridge…');
  assert.ok(lines().includes('info browse-bridge 0.2.0 installed; starting /home/u/Apps/browse-bridge-x86_64.AppImage'), lines().join('\n'));
});

test('appupdate: a renamed install (appimage-filename-updated during the install) starts at the NEW path (BBR-83)', async () => {
  const changed = [];
  const { pu, updater, lines, q, order, spawned } = await downloadedRun({
    env: { ...APPIMAGE_ENV, APPIMAGE: '/home/u/Apps/browse-bridge-0.1.0.AppImage', ARGV0: '/home/u/Apps/browse-bridge-0.1.0.AppImage' },
    onPathChanged: (p) => changed.push(p),
  });
  updater.renameTo = '/home/u/Apps/browse-bridge-x86_64.AppImage';
  await pu.installNow({ onQuit: q.onQuit, releaseLock: q.releaseLock, quit: q.quit });
  assert.deepEqual(changed, ['/home/u/Apps/browse-bridge-x86_64.AppImage'], 'autostart and the menu entry follow too');
  assert.deepEqual(updater.calls.install, [[true, false]]);
  assert.deepEqual(order.slice(-2), ['install(true, false)', 'spawn /home/u/Apps/browse-bridge-x86_64.AppImage']);
  assert.equal(spawned[0].args.at(-1), '/home/u/Apps/browse-bridge-x86_64.AppImage', 'the new name, not the old $APPIMAGE (deleted by the install)');
  assert.equal(spawned[0].options.env.APPIMAGE, undefined);
  assert.ok(lines().includes('info browse-bridge 0.2.0 installed; starting /home/u/Apps/browse-bridge-x86_64.AppImage'), lines().join('\n'));
});

test('appupdate: an install that does not happen is said in the log, starts nothing, and never throws out of the quit event', async () => {
  const { pu, updater, lines, q, spawned } = await downloadedRun();
  updater.install = (...a) => { updater.calls.install.push(a); return false; };
  q.releaseLock = () => { throw new Error('lock gone'); };
  await pu.installNow({ onQuit: q.onQuit, releaseLock: q.releaseLock, quit: q.quit });
  assert.deepEqual(updater.calls.install, [[true, false]], 'a lock that cannot be released does not stop the install');
  assert.equal(spawned.length, 0, 'nothing is started over a failed install');
  assert.ok(lines().includes('warn could not release the single-instance lock: lock gone'), lines().join('\n'));
  assert.ok(lines().includes('error browse-bridge 0.2.0 was not installed, and nothing restarts: start browse-bridge again by hand'), lines().join('\n'));
});

test('appupdate: an installed update whose restart cannot be spawned is said in the log, and never throws out of the quit event', async () => {
  const { pu, lines, q } = await downloadedRun({ spawn: () => { throw new Error('spawn EACCES'); } });
  await pu.installNow({ onQuit: q.onQuit, releaseLock: q.releaseLock, quit: q.quit });
  assert.ok(lines().includes('error browse-bridge 0.2.0 was installed, but /home/u/Apps/browse-bridge-x86_64.AppImage could not be started (spawn EACCES): start browse-bridge again by hand'), lines().join('\n'));
  const { pu: pu2, lines: lines2, q: q2, spawned } = await downloadedRun({ env: { HOME: '/home/u' } });
  await pu2.installNow({ onQuit: q2.onQuit, releaseLock: q2.releaseLock, quit: q2.quit });
  assert.equal(spawned.length, 0);
  assert.ok(lines2().includes('error browse-bridge 0.2.0 was installed, but $APPIMAGE is not set, so nothing restarts: start browse-bridge again by hand'), lines2().join('\n'));
});

test('appupdate: a plain quit after a download installs with no restart (the install-on-quit path is unchanged)', async () => {
  const { updater, q, spawned } = await downloadedRun();
  await q.quit();
  assert.deepEqual(updater.calls.install, [[true, false]]);
  assert.equal(updater.calls.started, undefined, 'nothing is started by a plain quit');
  assert.equal(spawned.length, 0, 'and no restart is spawned');
});

// ---------- the restart's environment and launcher (BBR-107) ----------

test('appupdate: restartEnv drops exactly the old mount\'s variables and entries, and keeps the rest', () => {
  const env = { ...APPIMAGE_ENV, APPIMAGE_SILENT_INSTALL: 'true', APPIMAGE_EXIT_AFTER_INSTALL: 'true', LD_PRELOAD: '/usr/lib/libfoo.so', SHELL: '/bin/zsh' };
  const before = JSON.stringify(env);
  assert.deepEqual(restartEnv(env), {
    HOME: '/home/u',
    LANG: 'nb_NO.UTF-8',
    WAYLAND_DISPLAY: 'wayland-0',
    PATH: '/usr/local/bin:/usr/bin',
    XDG_DATA_DIRS: '/usr/local/share:/usr/share:/usr/share/gnome:/usr/local/share/:/usr/share/',
    LD_PRELOAD: '/usr/lib/libfoo.so',
    SHELL: '/bin/zsh',
  });
  assert.equal(JSON.stringify(env), before, 'the input is not changed');
});

test('appupdate: restartEnv keeps a list\'s own entries, leaves an unset LD_LIBRARY_PATH unset, and never leaves one empty', () => {
  // AppRun prefixed the mount to the user's own LD_LIBRARY_PATH: the user's part stays.
  assert.equal(restartEnv({ APPDIR: MOUNT, LD_LIBRARY_PATH: `${MOUNT}/usr/lib:/opt/cuda/lib64` }).LD_LIBRARY_PATH, '/opt/cuda/lib64');
  // Unset stays unset.
  assert.equal('LD_LIBRARY_PATH' in restartEnv({ APPDIR: MOUNT, PATH: '/usr/bin' }), false);
  // Only the mount's entry, or empty: removed, not set to "" (an empty entry means the current directory).
  assert.equal('LD_LIBRARY_PATH' in restartEnv({ APPDIR: MOUNT, LD_LIBRARY_PATH: `${MOUNT}/usr/lib` }), false);
  assert.equal('LD_LIBRARY_PATH' in restartEnv({ APPDIR: MOUNT, LD_LIBRARY_PATH: '' }), false);
  assert.equal(restartEnv({ APPDIR: MOUNT, PATH: `${MOUNT}::/usr/bin:` }).PATH, '/usr/bin');
  // A directory that merely starts with the mount's name is somebody else's.
  assert.equal(restartEnv({ APPDIR: MOUNT, PATH: `${MOUNT}x/bin:${MOUNT}/usr/sbin:/usr/bin` }).PATH, `${MOUNT}x/bin:/usr/bin`);
  // A trailing slash on APPDIR changes nothing.
  assert.equal(restartEnv({ APPDIR: `${MOUNT}/`, GSETTINGS_SCHEMA_DIR: `${MOUNT}/usr/share/glib-2.0/schemas:/usr/share/glib-2.0/schemas` }).GSETTINGS_SCHEMA_DIR, '/usr/share/glib-2.0/schemas');
  // No APPDIR (not started by an AppImage runtime): the lists are kept as they are.
  assert.deepEqual(restartEnv({ APPIMAGE: '/a/b.AppImage', PATH: '/usr/local/bin:/usr/bin', LD_LIBRARY_PATH: '/opt/lib' }), { PATH: '/usr/local/bin:/usr/bin', LD_LIBRARY_PATH: '/opt/lib' });
});

test('appupdate: restartCommand is a detached bash launcher that takes the path as an argument, with a cwd outside the mount', () => {
  const tricky = '/home/u/My Apps/$(touch x) browse-bridge.AppImage';
  const { command, args, options } = restartCommand(tricky, { ...APPIMAGE_ENV, OWD: MOUNT });
  assert.equal(command, '/usr/bin/env');
  assert.deepEqual(args, ['bash', '-c', RESTART_SCRIPT, 'browse-bridge-restart', tricky], 'the path is $1, never part of the script');
  assert.ok(!RESTART_SCRIPT.includes('browse-bridge'), 'the script names no path');
  assert.deepEqual({ ...options, env: undefined }, { detached: true, stdio: 'ignore', cwd: '/home/u', env: undefined });
  assert.equal(restartCommand('/a.AppImage', { APPDIR: MOUNT }).options.cwd, '/', 'no HOME: the root directory');
  assert.equal(restartCommand('/a.AppImage', { HOME: 'relative' }).options.cwd, '/');
});

/**
 * The real launcher, run by bash, under a parent that holds files open the
 * way Chromium does (no close-on-exec, two-digit fd numbers). The target it
 * execs records its own fds and environment. The same target exec'd without
 * the launcher sees the marker: the fixture is hostile, so the launcher's
 * result means something.
 */
test('appupdate: the restart launcher passes on no fd above 2 and none of the old mount\'s environment (BBR-107)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-restart-'));
  try {
    const marker = join(dir, 'held-open-like-app.asar');
    writeFileSync(marker, 'x');
    const target = join(dir, 'target.sh');
    writeFileSync(target, '#!/usr/bin/env bash\nfor f in /proc/self/fd/*; do readlink "$f"; done > "$BB_TEST_OUT.fds"\nenv > "$BB_TEST_OUT.env"\n', { mode: 0o755 });
    // Holds the marker on fds 23 and 47 (not close-on-exec), then execs the given command line.
    const holder = ['bash', '-c', 'exec 23<"$1" 47<"$1"; shift; exec "$@"', 'holder', marker];
    const run = (out, cmd, args, options) => {
      const env = { ...options.env, BB_TEST_OUT: out };
      const r = spawnSync('/usr/bin/env', [...holder, cmd, ...args], { ...options, stdio: 'ignore', env, timeout: 10_000 });
      assert.equal(r.status, 0, `exit ${r.status} ${r.signal ?? ''} ${r.error ?? ''}`);
      return { fds: readFileSync(`${out}.fds`, 'utf8').split('\n').filter(Boolean), env: readFileSync(`${out}.env`, 'utf8') };
    };
    const hostEnv = { ...APPIMAGE_ENV, PATH: `${MOUNT}:${MOUNT}/usr/sbin:${process.env.PATH}`, HOME: dir };
    const { command, args, options } = restartCommand(target, hostEnv);

    const control = run(join(dir, 'control'), target, [], { env: hostEnv });
    assert.equal(control.fds.filter((l) => l === marker).length, 2, `control: without the launcher the target holds the marker twice:\n${control.fds.join('\n')}`);
    assert.match(control.env, /^APPDIR=\/tmp\/\.mount_browseAbC123$/m, 'control: and sees the old mount');

    const launched = run(join(dir, 'launched'), command, args, options);
    assert.deepEqual(launched.fds.filter((l) => l === marker), [], `the launched file holds none of the parent's files:\n${launched.fds.join('\n')}`);
    assert.equal(launched.env.includes(MOUNT), false, `the launched file's environment names no old mount path:\n${launched.env}`);
    assert.match(launched.env, /^LANG=nb_NO\.UTF-8$/m, 'the rest of the environment is passed on');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appupdate: Update and Restart refuses before a download, and while off', async () => {
  const quit = async () => assert.fail('quit must not run');
  const onQuit = () => assert.fail('onQuit must not run');
  const a = make({ updater: fakeUpdater({ checkAnswer: () => ({}) }) });
  a.pu.follow(true);
  await settle();
  await assert.rejects(a.pu.installNow({ onQuit, quit }), /No update is downloaded yet/);
  const b = make();
  b.pu.follow(true);
  await settle();
  b.updater.emit('update-downloaded', { version: '0.2.0' });
  b.pu.follow(false);
  await assert.rejects(b.pu.installNow({ onQuit, quit }), /Checking for updates is off/);
  assert.deepEqual(b.updater.calls.install, [], 'nothing installs on a refusal');
});

// ---------- Proof 3: the smoke hooks never fetch ----------

test('appupdate: the headless test hooks never fetch, and BB_SMOKE_UPDATE shows a downloaded notice (Proof 3)', async () => {
  for (const env of [{ BB_SMOKE_OUT: '/tmp/x' }, { BB_PROBE_WINDOW: '/tmp/y' }]) {
    const { pu, updater, timers } = make({ env });
    pu.follow(true);
    await pu.check();
    await settle();
    assert.equal(updater.calls.checkForUpdates, 0, `${Object.keys(env)[0]}: the fake is never asked to check`);
    assert.equal(timers.armed.length, 0, `${Object.keys(env)[0]}: no daily timer`);
    assert.match(updateSummary(pu.view()).detail, /the headless test hooks do not fetch/);
  }
  const { pu, updater } = make({ env: { BB_SMOKE_OUT: '/tmp/x', BB_SMOKE_UPDATE: '0.9.0' } });
  pu.follow(true);
  await settle();
  assert.equal(updater.calls.checkForUpdates, 0);
  const s = updateSummary(pu.view());
  assert.equal(s.line, 'Update available: browse-bridge 0.9.0');
  assert.match(s.detail, /installs when browse-bridge quits/);
  await assert.rejects(pu.installNow({ onQuit: () => {}, quit: async () => {} }), /headless test hooks do not install/);
  assert.equal(isSmokeHook({}), false);
});

// ---------- Proof 4: off after a download installs nothing on quit ----------

test('appupdate: turning the setting off after a download means nothing installs on quit (Proof 4)', async () => {
  const { pu, updater, timers, lines } = make();
  pu.follow(true);
  await settle();
  updater.emit('update-downloaded', { version: '0.2.0' });
  assert.equal(updater.autoInstallOnAppQuit, true);
  pu.follow(false);
  assert.equal(updater.autoInstallOnAppQuit, false, 'a download already made is not installed on quit once the setting is off');
  assert.equal(timers.cleared.length >= 1, true, 'the daily timer is stopped');
  assert.equal(updateSummary(pu.view()).line, null, 'the notice is dropped');
  assert.ok(lines().includes('info checking for updates is off: the downloaded browse-bridge 0.2.0 is not installed on quit'));
  // A download that finishes after the setting went off is not offered either.
  updater.emit('update-downloaded', { version: '0.2.0' });
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updateSummary(pu.view()).canUpdate, false);
});

test('appupdate: a check that turns up an update after the setting went off does not download it', async () => {
  let release;
  const slow = fakeUpdater({ checkAnswer: (u) => new Promise((r) => { release = () => { u.emit('update-available', { version: '0.2.0' }); r({}); }; }) });
  const { pu } = make({ updater: slow });
  pu.follow(true);
  await settle();
  pu.follow(false);
  release();
  await settle();
  assert.equal(slow.calls.downloadUpdate, 0);
});

// ---------- failures, the log and the test feed ----------

test('appupdate: a failed check is "could not check", logged once with the release URL dropped', async () => {
  const url = 'https://github.com/runnane/browse-bridge/releases/download/v0.2.0/latest-linux.yml';
  const broken = fakeUpdater({
    checkAnswer: (u) => {
      const err = new Error(`Cannot find latest-linux.yml in the latest release artifacts (${url}): HttpError: 404\nstack line`);
      u.emit('error', err);
      throw err;
    },
  });
  const { pu, lines } = make({ updater: broken });
  pu.follow(true);
  await settle();
  const s = updateSummary(pu.view());
  assert.equal(s.detail, 'Could not check for updates: Cannot find latest-linux.yml in the latest release artifacts (<url> HttpError: 404.');
  const failures = lines().filter((l) => l.startsWith('warn could not update'));
  assert.equal(failures.length, 1, failures.join('\n'));
  assert.ok(!lines().some((l) => l.includes('github.com')), 'no release URL in the log');
  assert.equal(updateFailure(new Error('x\ny')), 'x');
});

test('appupdate: electron-updater\'s own log goes through Logger, one line, no URL, no debug', () => {
  const logger = new Logger();
  const log = updaterLogger(logger);
  log.info('Found version 0.2.0 (url: https://github.com/runnane/browse-bridge/releases/download/v0.2.0/browse-bridge-x86_64.AppImage)');
  log.error(Object.assign(new Error('boom'), { stack: 'Error: boom\n    at x (/tmp/a.js:1:1)' }));
  log.debug('noise');
  assert.deepEqual(logger.ring.map((e) => [e.level, e.source, e.message]), [
    ['info', 'update', 'electron-updater: Found version 0.2.0 (url: <url>'],
    ['error', 'update', 'electron-updater: Error: boom'],
  ]);
  const u = fakeUpdater();
  make({ updater: u });
  assert.notEqual(u.logger, console, 'the module replaces the default console logger');
});

test('appupdate: the test feed is loopback only, and only when the variable is set', () => {
  assert.equal(testFeedUrl({}), null);
  assert.deepEqual(testFeedUrl({ [FEED_ENV]: 'http://127.0.0.1:38611/' }), { url: 'http://127.0.0.1:38611/' });
  assert.deepEqual(testFeedUrl({ [FEED_ENV]: 'http://localhost:8080/feed' }), { url: 'http://localhost:8080/feed' });
  assert.deepEqual(testFeedUrl({ [FEED_ENV]: 'http://[::1]:8080/' }), { url: 'http://[::1]:8080/' });
  for (const bad of ['https://example.com/feed', 'http://10.0.0.1/', 'file:///tmp/feed', 'http://u:p@127.0.0.1/', 'not a url', 'http://127.0.0.1.example.com/']) {
    assert.ok(testFeedUrl({ [FEED_ENV]: bad }).refused, bad);
  }
  const used = fakeUpdater();
  make({ updater: used, env: { [FEED_ENV]: 'http://127.0.0.1:38611/' } });
  assert.deepEqual(used.calls.setFeedURL, [{ provider: 'generic', url: 'http://127.0.0.1:38611/' }]);
  const refused = fakeUpdater();
  const r = make({ updater: refused, env: { [FEED_ENV]: 'https://example.com/' } });
  assert.deepEqual(refused.calls.setFeedURL, [], 'a non-loopback feed is never set');
  assert.ok(r.lines().some((l) => l.startsWith('warn test feed ignored:')));
  const none = fakeUpdater();
  make({ updater: none });
  assert.deepEqual(none.calls.setFeedURL, [], 'without the variable the build reads its own app-update.yml (GitHub Releases)');
  assert.equal(E2E_QUIT_ENV, 'BB_UPDATE_E2E_QUIT');
});

test('appupdate: electron-updater is loaded by its default export, the CommonJS namespace', async () => {
  const updater = fakeUpdater();
  // The shape `import('electron-updater')` has under "type": "module": autoUpdater only on the default export (a getter).
  let constructed = 0;
  const ns = { default: { get autoUpdater() { constructed += 1; return updater; } }, AppImageUpdater: class {} };
  assert.equal(await loadAutoUpdater(async () => ns), updater);
  assert.equal(constructed, 1);
  await assert.rejects(loadAutoUpdater(async () => ({ default: {} })), /no autoUpdater/);
});

test('appupdate: the release smoke refuses an AppImage whose About says the updater could not be loaded', () => {
  const about = 'browse-bridge 0.1.0\nUpdates are not checked: the headless test hooks do not fetch.';
  assert.equal(checkSmoke({ errors: [], dialogs: { about } }, '0.1.0').ok, true);
  const broken = checkSmoke({ errors: [], dialogs: { about: `browse-bridge 0.1.0\nUpdates are not checked: ${UPDATER_LOAD_FAILED}.` } }, '0.1.0');
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.problems, [`dialogs.about says ${UPDATER_LOAD_FAILED}`]);
});

// ---------- Windows (BBR-116) ----------

test('appupdate: on Windows Update and Restart lets the installer start the app again, and spawns nothing itself', async () => {
  const { pu, updater, lines, q, order, spawned } = await downloadedRun({ env: {}, platform: 'win32' });
  await pu.installNow({ onQuit: q.onQuit, releaseLock: q.releaseLock, quit: q.quit });
  assert.deepEqual(updater.calls.install, [[true, true]]);
  assert.deepEqual(order, ['quit', 'updater-quit-handler', 'app-quit-handler', 'release-lock', 'install(true, true)']);
  assert.equal(spawned.length, 0);
  assert.ok(!lines().some((l) => l.startsWith('error')), lines().join('\n'));
});

test('appupdate: the Windows portable exe says a newer release exists, and never downloads or installs it', async () => {
  const { pu, updater } = make({ env: { PORTABLE_EXECUTABLE_FILE: 'D:\\browse-bridge-portable-0.1.0-x64.exe' }, platform: 'win32' });
  pu.follow(true);
  await settle();
  assert.equal(updater.calls.checkForUpdates, 1);
  assert.equal(updater.calls.downloadUpdate, 0);
  assert.equal(updater.autoInstallOnAppQuit, false);
  const s = updateSummary(pu.view());
  assert.equal(s.line, 'Update available: browse-bridge 0.2.0');
  assert.match(s.detail, /portable exe does not update itself/);
  assert.equal(s.canUpdate, false);
  assert.equal(s.canCheck, true);
});
