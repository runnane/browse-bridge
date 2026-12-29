/**
 * Updates for a packaged build: the AppImage (BBR-73) and the Windows installer
 * (BBR-116; the portable exe is only told of a newer release, see `portable`). electron-updater does
 * the network and the install; this module owns the policy, and takes the
 * updater injected, so the tests drive a fake and never import Electron:
 *
 *   notify, then download, then install on quit. The app never calls
 *   quitAndInstall by itself: a restart drops every tunnel. A plain quit
 *   installs (autoInstallOnAppQuit) and starts nothing. The user's click on
 *   Update and Restart stops every host through the app's clean quit(), then
 *   installs from the 'quit' event with install(true, false) and starts the
 *   installed file from the main process through restartCommand (main.js
 *   passes the quit in; see installNow for why this is neither app.relaunch,
 *   BBR-105, nor electron-updater's own spawn, BBR-107).
 *
 * The one setting is the existing Check for updates (`checkUpdates`): off
 * means no check, no download, and a download already made is not installed
 * on quit (autoInstallOnAppQuit false, which electron-updater reads at quit
 * time). The headless test hooks never fetch.
 *
 * The injected updater is electron-updater's autoUpdater, or anything with
 * the same shape: an EventEmitter with checkForUpdates(), downloadUpdate(),
 * install(isSilent, isForceRunAfter), and the autoDownload / autoInstallOnAppQuit / logger
 * properties (setFeedURL() only for the test feed).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { isPortableExe } from './autostart.js';
import { UPDATE_CHECK_INTERVAL_MS, scrubLine } from './updater.js';

/** Test-only: a loopback `generic` feed instead of GitHub Releases. The release build never sets it. */
export const FEED_ENV = 'BB_UPDATE_FEED_URL';

/** Test-only, with FEED_ENV: once an update is downloaded, quit cleanly so the install-on-quit runs (main.js). */
export const E2E_QUIT_ENV = 'BB_UPDATE_E2E_QUIT';

/** What About says when a packaged build could not load electron-updater; the release smoke refuses it (scripts/check-smoke.js). */
export const UPDATER_LOAD_FAILED = 'the updater could not be loaded';

const LOG_SOURCE = 'update';

/** The headless test hooks (main.js's BB_SMOKE_OUT and BB_PROBE_WINDOW): they never fetch. */
export function isSmokeHook(env = process.env) {
  return Boolean(env.BB_SMOKE_OUT || env.BB_PROBE_WINDOW);
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The test feed the environment asks for. Only a loopback http(s) URL is
 * taken: an environment variable must not be able to point an installed app
 * at somebody else's server. Returns { url } | { refused } | null (unset).
 */
export function testFeedUrl(env = process.env) {
  const raw = env[FEED_ENV];
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { refused: `${FEED_ENV} is not a URL` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { refused: `${FEED_ENV} must be http or https` };
  const host = u.hostname;
  const loopback = host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!loopback) return { refused: `${FEED_ENV} must name a loopback address (127.x.y.z, localhost or [::1])` };
  if (u.username || u.password) return { refused: `${FEED_ENV} must not carry credentials` };
  return { url: u.href };
}

/** Set by the AppImage runtime or AppRun, each naming the running image or its mount: never passed to the next image (BBR-107). */
export const MOUNT_ENV_VARS = Object.freeze(['APPDIR', 'APPIMAGE', 'OWD', 'ARGV0']);

/** Colon-separated lists AppRun prefixes with the mount's directories: the mount's entries are dropped, the rest kept. */
export const MOUNT_PATH_LISTS = Object.freeze(['LD_LIBRARY_PATH', 'PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']);

/** electron-updater's instructions to the image it runs at install time: not for the restarted app. */
export const INSTALL_ENV_VARS = Object.freeze(['APPIMAGE_SILENT_INSTALL', 'APPIMAGE_EXIT_AFTER_INSTALL']);

/**
 * The environment the restarted AppImage starts with: this process's, minus
 * everything that names the running image's mount (`env.APPDIR`, e.g.
 * /tmp/.mount_browseXXXXXX). The new runtime mounts its own image and AppRun
 * prefixes its own directories again. An inherited old-mount entry would keep
 * nothing alive by itself, but it points the new process at files that vanish
 * once this one exits, and it piles up with every restart. Empty list entries
 * go too (an empty LD_LIBRARY_PATH or PATH entry means the current
 * directory), and a list left with no entry is removed rather than set empty.
 * Pure: returns a new object.
 */
export function restartEnv(env) {
  const mount = env.APPDIR ? String(env.APPDIR).replace(/\/+$/, '') : '';
  const inMount = (entry) => mount !== '' && (entry === mount || entry.startsWith(`${mount}/`));
  const out = { ...env };
  for (const k of [...MOUNT_ENV_VARS, ...INSTALL_ENV_VARS]) delete out[k];
  for (const k of MOUNT_PATH_LISTS) {
    if (out[k] == null) continue;
    const kept = String(out[k]).split(':').filter((e) => e !== '' && !inMount(e));
    if (kept.length) out[k] = kept.join(':');
    else delete out[k];
  }
  return out;
}

/**
 * The launcher's script. Chromium opens its resources (app.asar, the .pak
 * files, icudtl.dat, …) without close-on-exec, and Node's spawn closes nothing
 * it did not open, so a child started straight from the main process holds
 * the old mount's files, which keeps the old FUSE runtime and the deleted old
 * image alive (BBR-107, measured). This closes every inherited fd above 2,
 * then execs the installed file, so the new image starts with none of them.
 * bash, not sh: dash reads `exec 23>&-` as running a command named 23 and
 * exits (measured, .agents/gates.md), and Chromium's fds are all above 9.
 * AppRun is a bash script already
 * (#!/usr/bin/env bash), so this adds no dependency.
 */
export const RESTART_SCRIPT = 'for f in /proc/self/fd/*; do n=${f##*/}; case $n in *[!0-9]*|0|1|2) ;; *) eval "exec $n>&-" ;; esac; done; exec "$1"';

/**
 * How Update and Restart starts the installed AppImage (BBR-107): a detached
 * `bash -c RESTART_SCRIPT` in its own session, stdio to /dev/null, the
 * environment from restartEnv, and a working directory outside every mount
 * (HOME, else /). The installed path is an argument, never shell text.
 * Returns the arguments for child_process.spawn.
 */
export function restartCommand(installedPath, env) {
  const home = typeof env.HOME === 'string' && env.HOME.startsWith('/') ? env.HOME : '/';
  return {
    command: '/usr/bin/env',
    args: ['bash', '-c', RESTART_SCRIPT, 'browse-bridge-restart', installedPath],
    options: { detached: true, stdio: 'ignore', cwd: home, env: restartEnv(env) },
  };
}

/**
 * electron-updater's own log, through Logger: one line each, every URL
 * dropped (it logs "Found version … (url: …)" at info), debug left out.
 */
export function updaterLogger(logger) {
  const line = (m) => scrubLine(String(m?.stack ?? m ?? '').split('\n')[0], 300);
  return {
    info: (m) => logger.info(LOG_SOURCE, `electron-updater: ${line(m)}`),
    warn: (m) => logger.warn(LOG_SOURCE, `electron-updater: ${line(m)}`),
    error: (m) => logger.error(LOG_SOURCE, `electron-updater: ${line(m)}`),
    debug: () => {},
  };
}

/** Why a check or a download failed, in one line, with the release URLs dropped. */
export function updateFailure(err) {
  const msg = String(err?.message ?? err ?? 'unknown error').split('\n').map((l) => l.trim()).find(Boolean) ?? 'unknown error';
  return scrubLine(msg);
}

/**
 * electron-updater is CommonJS; under "type": "module" its `autoUpdater` is a
 * lazy getter that Node's named-export detection does not see, so the named
 * import fails. Default import, then the property. Called only when packaged:
 * the getter constructs the platform's updater.
 */
export async function loadAutoUpdater(importer = () => import('electron-updater')) {
  const mod = await importer();
  const ns = mod?.default ?? mod;
  const updater = ns?.autoUpdater;
  if (!updater || typeof updater.checkForUpdates !== 'function') throw new Error('electron-updater has no autoUpdater');
  return updater;
}

/**
 * The packaged updater's state and policy. main.js calls follow(checkUpdates)
 * at start-up and whenever the setting changes, check() for Check Now,
 * installNow() for Update and Restart, and view() for what updateSummary
 * (core/updater.js) shows.
 */
export class PackagedUpdates {
  constructor({
    updater, logger, env = process.env, intervalMs = UPDATE_CHECK_INTERVAL_MS,
    timers = { setInterval, clearInterval }, now = () => new Date(),
    onChange = () => {}, onDownloaded = () => {}, onPathChanged = () => {}, spawn = nodeSpawn,
    platform = process.platform,
  }) {
    this.updater = updater;
    this.spawn = spawn;
    this.logger = logger;
    this.env = env;
    this.platform = platform;
    /**
     * The Windows portable exe cannot replace itself, and electron-updater would install the
     * setup exe beside it instead: so it checks, says so, and never downloads or installs.
     */
    this.portable = isPortableExe({ env, platform });
    this.intervalMs = intervalMs;
    this.timers = timers;
    this.now = now;
    this.onChange = onChange;
    this.onDownloaded = onDownloaded;
    this.onPathChanged = onPathChanged;
    this.smoke = isSmokeHook(env);
    this.enabled = false;
    this.checking = false;
    this.downloading = false;
    this.updating = false;
    this.result = null;
    this.outcome = null;
    this.timer = null;
    /** Where electron-updater wrote the new file, when it was not over the running one (BBR-83). */
    this.installedPath = null;

    // Notify first: the download is started here, only while the setting is on.
    updater.autoDownload = false;
    // Nothing installs on quit until follow(true) says the setting is on.
    updater.autoInstallOnAppQuit = false;
    updater.logger = updaterLogger(logger);

    updater.on('update-available', (info) => this.#available(info));
    updater.on('update-not-available', (info) => {
      if (!this.enabled) return;
      this.result = { status: 'current', kind: 'release', version: info?.version ?? null, checkedAt: this.now().toISOString() };
      this.logger.info(LOG_SOURCE, `update check: browse-bridge ${info?.version ?? '?'} is the newest release`);
      this.onChange();
    });
    updater.on('update-downloaded', (info) => this.#downloaded(info));
    updater.on('error', (err) => this.#failed(err));
    // Only when the running file's name carries a version: electron-updater then writes the new file under the new name.
    updater.on('appimage-filename-updated', (path) => {
      this.logger.warn(LOG_SOURCE, `the update was installed as ${path}, not over the running file`);
      this.installedPath = path;
      this.onPathChanged(path);
    });

    const feed = testFeedUrl(env);
    if (feed?.refused) this.logger.warn(LOG_SOURCE, `test feed ignored: ${feed.refused}`);
    else if (feed?.url) {
      updater.setFeedURL({ provider: 'generic', url: feed.url });
      this.logger.warn(LOG_SOURCE, `updates come from the loopback test feed in ${FEED_ENV}, not GitHub Releases`);
    }
  }

  /**
   * Follow the Check for updates setting: on, check now and every
   * `intervalMs`; off, stop the timer, drop the notice and install nothing on
   * quit. The headless test hooks never fetch: BB_SMOKE_UPDATE=<x.y.z> shows
   * that version as downloaded instead, so the smoke render shows the notice.
   */
  follow(enabled) {
    this.stop();
    if (this.smoke) {
      const v = this.env.BB_SMOKE_UPDATE;
      this.result = VERSION.test(v ?? '')
        ? { status: 'available', kind: 'release', version: v, downloaded: true, checkedAt: this.now().toISOString() }
        : { status: 'unsupported', kind: 'release', reason: 'the headless test hooks do not fetch' };
      this.onChange();
      return;
    }
    this.enabled = Boolean(enabled);
    this.updater.autoInstallOnAppQuit = this.enabled && !this.portable;
    if (!this.enabled) {
      if (this.result?.downloaded) this.logger.info(LOG_SOURCE, `checking for updates is off: the downloaded browse-bridge ${this.result.version} is not installed on quit`);
      this.result = null;
      this.outcome = null;
      this.onChange();
      return;
    }
    // A download made while the setting was off has no install-on-quit handler: check again from scratch.
    this.result = null;
    this.check();
    this.timer = this.timers.setInterval(() => this.check(), this.intervalMs);
    this.timer?.unref?.();
    this.onChange();
  }

  /** Stop the daily timer (the clean quit calls this too). */
  stop() {
    if (this.timer != null) this.timers.clearInterval(this.timer);
    this.timer = null;
  }

  /** One check; a second one while a check, a download or an install runs is dropped. Never throws. */
  async check() {
    if (!this.enabled || this.checking || this.downloading || this.updating) return;
    this.checking = true;
    this.onChange();
    try {
      const res = await this.updater.checkForUpdates();
      // null: electron-updater is not active (not packaged, or $APPIMAGE unset). Never read that as up to date.
      if (res == null && this.enabled && !this.result) {
        this.result = { status: 'unsupported', kind: 'release', reason: 'this build cannot update itself (not an AppImage, or $APPIMAGE is not set)' };
        this.logger.warn(LOG_SOURCE, `update check: ${this.result.reason}`);
      }
    } catch (err) {
      this.#failed(err);
    } finally {
      this.checking = false;
      this.onChange();
    }
  }

  #available(info) {
    // The setting may have been turned off while the check ran.
    if (!this.enabled) return;
    const version = info?.version ?? '?';
    this.result = { status: 'available', kind: 'release', version, downloaded: false, checkedAt: this.now().toISOString() };
    if (this.portable) {
      this.result.manual = true;
      this.logger.info(LOG_SOURCE, `update available: browse-bridge ${version}; the portable exe does not update itself`);
      this.onChange();
      return;
    }
    this.logger.info(LOG_SOURCE, `update available: browse-bridge ${version}; downloading it, to install when browse-bridge quits`);
    this.downloading = true;
    this.onChange();
    Promise.resolve()
      .then(() => this.updater.downloadUpdate())
      .catch((err) => this.#failed(err))
      .finally(() => {
        this.downloading = false;
        this.onChange();
      });
  }

  #downloaded(info) {
    const version = info?.version ?? this.result?.version ?? '?';
    if (!this.enabled) {
      this.logger.info(LOG_SOURCE, `browse-bridge ${version} downloaded while checking for updates is off: not installed on quit`);
      return;
    }
    this.result = { status: 'available', kind: 'release', version, downloaded: true, checkedAt: this.result?.checkedAt ?? this.now().toISOString() };
    // Never quitAndInstall here: a restart drops every tunnel. It installs on quit, or on the user's click.
    this.logger.info(LOG_SOURCE, `browse-bridge ${version} downloaded; it installs when browse-bridge quits`);
    this.onChange();
    this.onDownloaded(version);
  }

  #failed(err) {
    // A failed check both rejects and emits 'error': record and log it once.
    const reason = updateFailure(err);
    if (this.result?.status === 'failed' && this.result.reason === reason) return;
    if (this.enabled) this.result = { status: 'failed', kind: 'release', reason, checkedAt: this.now().toISOString() };
    this.logger.warn(LOG_SOURCE, `could not update: ${reason}`);
    this.onChange();
  }

  /**
   * The user's click on Update and Restart: the update must be downloaded and
   * the setting on. Run the app's clean quit(), which stops every host, then
   * install and start the new file from the app's 'quit' event (`onQuit`).
   * Never quitAndInstall, which would quit without stopping the hosts first.
   *
   * The restart is never Electron's app.relaunch (BBR-105). The process its
   * relauncher starts runs with no_new_privs, so the AppImage runtime's setuid
   * fusermount3 cannot mount the new file and it exits at once: the update
   * installed and nothing came back. So the restart is spawned here, in the
   * main process (no_new_privs off).
   *
   * Nor is it electron-updater's install(true, true) spawn (BBR-107): that
   * child inherits Chromium's open fds into the old mount and the old mount's
   * environment, so the old FUSE runtime and the deleted old image lived until
   * the restarted app quit. Instead install(isSilent, isForceRunAfter = false)
   * moves the download into place (and runs it once with
   * APPIMAGE_EXIT_AFTER_INSTALL, which starts nothing), exactly as a plain quit
   * does, and then restartCommand starts the DESTINATION: the new name when
   * electron-updater renamed it (BBR-83: appimage-filename-updated, emitted
   * during the install), else the running path ($APPIMAGE), which it
   * overwrote.
   *
   * electron-updater's own install-on-quit handler was registered at download
   * time, so it runs ahead of this one; left on, it would install with no
   * restart and this install would be ignored. So it is turned off here, and
   * it reads the flag at quit time. The single-instance lock is released just
   * before the spawn (`releaseLock`), or the new instance could find this one
   * still holding it and exit.
   *
   * On Windows (BBR-116) none of that applies: electron-updater starts the downloaded
   * installer, which waits for this process to exit, replaces the files and, told
   * isForceRunAfter, starts the app again. So there it is install(true, true) and no spawn.
   */
  async installNow({ quit, onQuit, releaseLock = () => {} }) {
    if (this.updating) throw new Error('An update is already being installed.');
    if (this.smoke) throw new Error('The headless test hooks do not install updates.');
    if (!this.enabled) throw new Error('Checking for updates is off, so no update is installed.');
    if (this.result?.status !== 'available' || !this.result.downloaded) throw new Error('No update is downloaded yet: check for one first.');
    this.updating = true;
    this.stop();
    this.updater.autoInstallOnAppQuit = false;
    const version = this.result.version;
    this.logger.info(LOG_SOURCE, `installing browse-bridge ${version}: every host stops, then it installs and restarts`);
    this.onChange();
    this.installedPath = null;
    onQuit(() => this.#installAndRestart(version, releaseLock));
    await quit();
  }

  /** Inside the app's 'quit' event, after every host stopped: install, and start the installed file. Never throws. */
  #installAndRestart(version, releaseLock) {
    try {
      releaseLock();
    } catch (err) {
      this.logger.warn(LOG_SOURCE, `could not release the single-instance lock: ${updateFailure(err)}`);
    }
    const installerRestarts = this.platform === 'win32';
    let installed = false;
    try {
      // isSilent; isForceRunAfter only on Windows. electron-updater returns false (and emits 'error') rather than throw.
      installed = this.updater.install(true, installerRestarts) === true;
    } catch (err) {
      this.#failed(err);
    }
    if (!installed) {
      this.logger.error(LOG_SOURCE, `browse-bridge ${version} was not installed, and nothing restarts: start browse-bridge again by hand`);
      return;
    }
    if (installerRestarts) {
      this.logger.info(LOG_SOURCE, `the browse-bridge ${version} installer is running; it starts browse-bridge again`);
      return;
    }
    // appimage-filename-updated fired during install() when the file was renamed; otherwise it overwrote $APPIMAGE.
    const target = this.installedPath ?? this.env.APPIMAGE;
    if (!target) {
      this.logger.error(LOG_SOURCE, `browse-bridge ${version} was installed, but $APPIMAGE is not set, so nothing restarts: start browse-bridge again by hand`);
      return;
    }
    try {
      const { command, args, options } = restartCommand(target, this.env);
      const child = this.spawn(command, args, options);
      child?.on?.('error', (err) => this.logger.error(LOG_SOURCE, `could not start ${target}: ${updateFailure(err)}`));
      child?.unref?.();
      this.logger.info(LOG_SOURCE, `browse-bridge ${version} installed; starting ${target}`);
    } catch (err) {
      this.logger.error(LOG_SOURCE, `browse-bridge ${version} was installed, but ${target} could not be started (${updateFailure(err)}): start browse-bridge again by hand`);
    }
  }

  /** What updateSummary (core/updater.js) reads. */
  view() {
    return {
      enabled: this.smoke ? true : this.enabled,
      checking: this.checking,
      downloading: this.downloading,
      updating: this.updating,
      result: this.result,
      outcome: this.outcome,
    };
  }
}
