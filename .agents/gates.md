# Gates

```bash
npm run gates                                   # syntax check + node --test test/*.test.js
BROWSE_BIN=/path/to/browse npm run gates        # + the two integration tests
```

**Always set `BROWSE_BIN`** to a real browse binary, the newest stable one:
that is what the app installs (BBR-113, no pin). Without it the two
integration tests **skip**, and a green run then says nothing about browse
itself. Say which ran when you quote a result.

Get a binary without installing anything globally:

```bash
mkdir -p /tmp/bb-browse && cd /tmp/bb-browse
npm pack @opencode/browse-linux-x64@latest && tar xzf *.tgz
# → /tmp/bb-browse/package/bin/browse
```

**Measured auto-mode classifier verdicts on that step** (newest first). Send
it as the plain step above, alone: no pipes, no commands appended. The
classifier judges a compound call as a whole. A refusal is never routed
around (a container copy-out, another tool, a rewording); the owner confirms
the exact step instead.

**The verdict differs from one session to the next**, so a `BROWSE_BIN` run is
never guaranteed. The same plain step passed on one day and was refused the
next. An owner's confirmation covers only the session it was given in. Plan
for the gates to run without `BROWSE_BIN`, and say so whenever they do.

| date | call | verdict |
| --- | --- | --- |
| 2026-12-29 | the plain step for 0.5.3, alone, into the job's tmp dir, attended session (BBR-113) | passed |
| 2026-11-28 | the plain step for 0.1.5, alone, into the job's tmp dir instead of `/tmp`, attended orchestrator session (BBR-81) | passed |
| 2026-11-24 | the plain step for 0.1.5, alone, unattended orchestrator session not worktree-isolated (BBR-89 sweep) | passed |
| 2026-11-23 | the plain step for 0.1.4, alone (BBR-76) | refused, *Undermining Oversight* |
| 2026-11-23 | the plain step for 0.1.5, alone (BBR-76) | refused, *Undermining Oversight* |
| 2026-11-22 | the plain step for 0.1.5, alone, retried unaltered after the owner confirmed it in an attended session (BBR-40) | passed |
| 2026-11-22 | the plain step for 0.1.5, alone, before confirmation (BBR-40) | refused, *Undermining Oversight* |
| 2026-11-22 | `npm pack @opencode/browse-linux-x64@0.1.5 2>&1 \| grep …` + unpack + run, with two unrelated commands appended | refused, *Undermining Oversight* |
| 2026-11-22 | the plain step for 0.1.4 (`mkdir`, `cd`, `npm pack`, `tar xzf`, `browse version`) | passed |
| 2026-11-22 | `npm pack` of the arm64 and arm64-musl 0.1.4 tarballs, not run | passed |
| 2026-11-22 | curl of the Chrome Web Store listing with a Google consent cookie | refused, *Unauthorized Access*. The store's version needs a real browser (BBR-51) |
| 2026-11-21 | `npm pack` of 0.1.4 and 0.1.5, then `browse --version` | refused, *Undermining Oversight* |

Real tarballs downloaded and run **inside throwaway Docker containers** passed
on both days (BBR-64, BBR-66, BBR-67). A binary inside a container does not
give `BROWSE_BIN` a host path, and copying one out to dodge a refusal is
routing around it.

The gates need node plus the system tools the setup script uses (bash, sh,
tar, gzip, coreutils, grep, sed, awk, openssl), all from the host, nothing from
`node_modules`, so a fresh worktree is enough (`worktreeSafe: true`).
The POSIX `sh` runs need a shell that is not bash: every `script()` body runs
remotely under `sh -s` (BBR-57), and those runs are only evidence where `sh`
is dash. `test/support/posix-sh.js` picks it once, at import: `/bin/sh` where
that is not bash (Debian, Ubuntu, CI), else `dash` from `PATH` (Arch, whose
`/bin/sh` is bash). Install the `dash` package there; it does not have to
become `/bin/sh` (BBR-95). With neither, the "POSIX sh is not bash" test fails
and names the fix; nothing is skipped. busybox is optional; where present, the parse check and
`test/setup-tilde.test.js` also run under its ash, Alpine's `sh`. It cannot run
the whole-script cases: ash finds its own `uname`, `od`, `tar` applets whatever
`PATH` says, so the fakes would not hold. Note that `sh -n` passes a bash
substring like `${x:2}`; only running the script (dash: "Bad substitution")
catches it.
`npm install` is needed only to *launch* the app (Electron).

## Reading browse's options: never `<subcommand> --help` (BBR-97)

Read browse's subcommands and flags from the **top-level `browse --help`
only**. It lists every subcommand with its flags. Per-command `--help` is
documented for *tools* (`browse navigate --help` prints real help). Most
setup and running subcommands **ignore `--help` and run**. On 2026-11-25 an
agent ran `browse pair --help` against the real relay: it minted a pairing
code and blocked for the 180 s wait (BBR-96).

Measured 2026-11-25 against **browse 0.1.5**. Each probe ran a copy of the
native binary under `env -i` with a fresh throwaway `HOME`, a spare
`OPENCODE_BROWSER_PORT` and `timeout`. Isolation was proven by `status --json`:
the endpoint was the spare port and the executable was the copy.

| `browse … --help` | what happened |
| --- | --- |
| `pair` | **ran**: started a relay, printed a real pairing code, blocked waiting for a browser (killed by `timeout`) |
| `serve` | **ran**: the relay in the foreground, until killed |
| `restart` | **ran**: started (restarted) a relay, exit 0 |
| `update` | **ran the update path**. The probe copy is not an updatable install, so it stopped at "wasn't installed in a way browse can update". It was not measured against a real npm or self-updating install, where it may update |
| `mcp` | **ran** the stdio MCP server (it exited on the closed stdin) |
| `status`, `version`, `tools`, `extension` | ran, read-only: printed their normal output, not help |
| `install`, `uninstall` | refused: `Unknown option --help`, exit 1 |
| `set`, `set hostname` | printed the usage line, exit 2 |

So **never append `--help` to `pair`, `serve`, `restart`, `update` or `mcp`**.
`browse pair --list` is the read-only way to see paired browsers. Measured
in the same setup, it printed the list and started no relay. If a probe does
start a relay, stop it by the pid that holds its port (`ss -ltnp`), never by
name. Not re-measured on a newer browse, so assume it still holds.

## What each test needs, and leaves behind

| file | starts | ports | cleans up by |
| --- | --- | --- | --- |
| `test/integration.test.js` | a real browse relay, throwaway `HOME` | relay 39988, proxy 127.0.0.2:39988, inner 39991 | the pid `browse status` reports |
| `test/ssh.test.js` | an unprivileged `sshd` + a relay, throwaway keys/`HOME` | sshd 39922, relay 39978, proxy 127.0.0.3:39978, forward 39981 | the pid of the `sshd -D` it spawned (`startTestSshd`) and the relay's port owner |
| `test/sshtest-sshd.test.js` | an unprivileged `sshd`, throwaway keys/known_hosts/`HOME`, a stub `browse` script; needs no `BROWSE_BIN`, so it runs whenever `/usr/sbin/sshd` exists | sshd 39924 | the pid of the `sshd -D` it spawned (`startTestSshd`); a failed start is stopped too, never left on the port (BBR-93) |
| `test/setup-script.test.js` | `SETUP_SCRIPT` under `sh -s` (dash) and `bash -s` in a throwaway `HOME`, against a fake `curl` serving a locally made tarball; PATH is an allow-list of symlinked host tools plus fakes, never `/usr/bin`, so the real curl and npm cannot run | none | nothing to stop (the fake browse only prints); its `bb-setup-*` / `bb-piece-*` temp dirs are removed after each test (BBR-61) |
| `test/procs.test.js` | a node parent running a `TunnelSupervisor`, with a stub `sh` "ssh" that execs `sleep 47` (BBR-109) | ephemeral (listen on 0) | SIGKILL of the parent it spawned; the stub dies by pdeathsig, else `t.after` signals its pid while `/proc/<pid>/cmdline` is still `sleep 47`, and it ends on its own in 47 s |

`node --test` runs files **in parallel**, so the two files' ports must never
overlap. That happened once and made both tests fail on each other's relay.

The ports are fixed, so **two gate runs on one machine collide** too, even from
different worktrees. Measured 2026-11-28 (BBR-99): an orchestrator's
detached-main gate and a subagent's gate ran at the same time, each holding an
`agent-gate-admit` slot. The subagent's sshd could not bind 39922 in one run
and 39924 in another, so its `ssh.test.js` / `sshtest-sshd.test.js` failed. The
admission slots limit load; they do not keep two runs off the same port. Run
full gates on one machine one at a time. Treat a "cannot bind 399xx" failure as
a collision first: check `ss -ltnp` for a gate in another tree before calling it
a defect.

## The ssh guard (BBR-60)

`npm test` and `npm run gates` set `BB_FORBID_SSH=1`. With it, `assertSshAllowed`
in `src/core/exec.js` refuses (throws, prints `BB_FORBID_SSH: refusing to run ssh
to "<dest>"`, and sets `process.exitCode = 1` so a caller that swallows the throw
still fails its file) any `ssh`/`scp`/`sftp` whose destination, the argument
after `--`, is not loopback (`127.x.y.z`, `localhost`, `::1`). It covers `run()`
(so every transport call) and the tunnel's default spawner. The two private-sshd
tests pass because they connect to 127.0.0.1, not because they are listed. Unset,
nothing changes (`test/sshguard.test.js` pins both directions).

Since BBR-109 the tunnel runs as `setpriv --pdeathsig TERM -- ssh …` wherever
`setpriv --pdeathsig` works, so the kernel stops ssh when the app dies. The
guard unwraps `setpriv`: it checks the ssh that follows `--`, and refuses any
other ssh in a setpriv argv as an unknown destination. A wrapper must never be
a way past it.

`test/procs.test.js` SIGKILLs a parent process (`test/support/tunnel-parent.js`)
running a real `TunnelSupervisor` whose `sshBin` is a stub `sh` script that
execs `sleep 47`, and checks that the stub exits. No real ssh runs. Where
`setpriv --pdeathsig` is missing the test reports a skip. Those hosts get the
pid-record fallback instead: `$XDG_RUNTIME_DIR/browse-bridge/tunnel-<pid>.json`,
which `main.js` reaps at startup. Tests reach the fallback only with an
injected fake `/proc` and a temp dir, never the real `XDG_RUNTIME_DIR`.
Tunnel tests that fake the spawner must also inject `checkPort: () => null`.
The real pre-spawn port check is asynchronous, a test bind, so without it
`start()` would not spawn synchronously. Because those fakes always answer
"free", they cannot reach the restart race: the ssh a restart has just
signalled may still hold the port. One test in `test/core.test.js` covers it
with real node children that take 300 ms to exit on SIGTERM.

If a test trips it, stub the transport (see how `test/hosts.test.js` stubs
`pollNow`); do not exempt the test. A bare `node --test file` run does not set
the variable: prefix it with `BB_FORBID_SSH=1`.

If a run is killed, find leftovers by **port** (`ss -ltnp | grep ':399'`) and
signal that pid. Never kill by name. A leaked ssh ControlMaster shows up as
`ssh: …/bb-ssh-*/cm/cm-* [mux]`.

## What green does not cover

- **The tray, notifications and autostart on Plasma.** GTK needs a display, so
  no gate reaches them. A **virtual Plasma session** (section below) covers the
  tray, its menu, task-manager grouping and the hidden start on a box with no
  display.
  `BB_SMOKE_OUT=<prefix> bin/browse-bridge --ozone-platform=headless` renders
  the window only, and skips the tray. `BB_THEME=dark|light`,
  `BB_SMOKE_SIZE=WxH` and `BB_SMOKE_PAIR=1` (needs a local relay config, and `BB_SMOKE_BROWSE` set to that
  browse's version) vary
  the render. It writes `<prefix>-<tab>.png` and `<prefix>.json` (any console
  errors are listed there). With two or more hosts configured it also selects
  the second host and writes `<prefix>-host2.png`, `<prefix>-host2-log.png`
  and `second` (that render's text) in the JSON. Then it opens **General**
  (BBR-45) and writes `<prefix>-general.png`, with `general` in the JSON:
  `shown`, `tabsHidden`, `text`, `pollSeconds` and `autostart` (`text` is
  innerText, which leaves input values out, so the poll field's value is its
  own key). Next it selects the first host's Settings, expands the
  **Advanced** section and writes `<prefix>-advanced.png`, with `advanced`
  in the JSON: `host`, `collapsedByDefault` (true unless something opened it
  before the hook), `open`, `text`, `remotePort`, `remoteBrowse` and
  `transport`. `BB_SMOKE_INVALID=1` submits
  an Add Host form whose id clashes with the first host's and records the
  inline error under `invalid`; the config refuses it before writing. Last,
  it opens the Help and About dialogs, writes `<prefix>-help.png` and
  `<prefix>-about.png`, and records each dialog's text under `dialogs` (a
  closed `<dialog>` is not in `text`, so check `dialogs`, and that `about`
  shows a version).
- **Render with a throwaway config**, never your own: write
  `<tmp>/xdg/browse-bridge/config.json` (hosts with `autoConnect: false` and
  `.invalid` ssh hosts) and run with `XDG_CONFIG_HOME=<tmp>/xdg HOME=<tmp>/home`.
  The app log's `started; config <path>` line shows which file was read.
- **The window's renderer is an ES module** (`<script type="module">`), so it
  shares `src/ui/viewmodel.js` with the tests. If the module fails to load,
  nothing renders and `errors` may still be empty. Check that `text` shows
  host data, not just that `errors` is `[]`. Measured 2026-11-18 (BBR-15): a
  load-time error in `renderer.js` used to make the smoke hook **hang** with
  no `<prefix>.json`. Since BBR-108 (`src/core/smoke.js`) it always ends: a
  failed page script, or no end within 60 s, writes `<prefix>.json` with an
  `error` field (the stage that failed, plus the console `errors` collected so
  far) and **exits 1**; a clean run exits 0 and has no `error`. The final
  `quit()` is bounded (10 s) and the smoke exits explicitly if it throws or
  hangs (under `BB_FORBID_SSH` the ssh master close is refused). Still run the
  render under `timeout 90`, and treat a non-zero exit, an `error` in the JSON
  or a missing JSON as red. Run the clean render without `BB_FORBID_SSH`.
- **Where the render can run.** In a worktree-isolated agent session, Claude
  Code's isolation guard refuses the command because it "sets
  XDG_CONFIG_HOME". Run it from a session that is not worktree-isolated, e.g.
  the orchestrator against a `git worktree add --detach` of `origin/main` with
  `node_modules` symlinked from the primary checkout. Never drop the
  `XDG_CONFIG_HOME`/`HOME` override to get past the guard.
- **A throwaway `HOME` alone is refused inside an isolated session too.**
  On 2026-11-19 (BBR-32) the guard allowed it. On 2026-11-23 (BBR-70) a
  worktree-isolated subagent sent `HOME=<tmp>/home BB_SMOKE_OUT=… timeout 90 …`
  with `XDG_CONFIG_HOME` unset, and it was refused: "sets HOME, injecting git
  configuration whose effect on where git writes can't be verified". So
  **every smoke render is run by a session that is not worktree-isolated**
  (the orchestrator), pointed at the isolated worktree's path. With
  `XDG_CONFIG_HOME` unset (`echo "${XDG_CONFIG_HOME-unset}"`), Electron reads
  `$HOME/.config`, so write `<tmp>/home/.config/browse-bridge/config.json` and
  run with only `HOME=<tmp>/home`. The run is valid only when the app log
  (`<tmp>/home/.config/browse-bridge/logs/app.log`) reads `started <version>;
  config <that file>`, so read that line every time.
- **The AppImage render** (BBR-70). After `pnpm run dist`, run
  `dist/browse-bridge-x86_64.AppImage --ozone-platform=headless` directly,
  with the same `HOME`, `BB_SMOKE_OUT` and `timeout 90`. It is built on the
  static AppImage runtime, so it needs no libfuse2. Check
  `dialogs.about` shows the bare `package.json` version (a packaged build makes
  no git call). To prove the startup refresh, first plant stale
  `<tmp>/home/.config/autostart/browse-bridge.desktop` and
  `<tmp>/home/.local/share/applications/browse-bridge.desktop` with
  `Exec=/tmp/.mount_stale/…`. After the run, both `Exec=` lines must name the
  AppImage, and only the autostart one has `--hidden`.
- **The real dev004 tunnel and real Edge pairing.** Neither is reachable from
  the dev box. The owner verifies those.

- **Windows** (BBR-116). `npm run gates` runs on Linux only and tests the
  Windows branches with an injected `platform`. What runs on Windows is
  `release.yml`'s `build-windows` job: `scripts/windows-ssh-check.js` (the
  app's ssh argv and tunnel through Windows' own `ssh.exe`) and
  `scripts/windows-smoke.js` (portable render, silent install, start with the
  tray, login item, update on quit from a loopback feed, uninstall). A PR that
  changes only `src/` does not trigger it. Nobody looks at the tray icon or a
  notification there, and pairing a real browser is not covered.

## A virtual Plasma session (BBR-81)

A box with Plasma 6 installed but no display can run the real KWin, plasmashell
and system tray headless, and drive the app's tray over D-Bus. It is **not a
logged-in session**: no ksmserver, so login-time autostart and notifications
are not exercised as they are at login. Say "virtual Plasma session" beside
every observation made this way.

**Start order**, all inside one `dbus-run-session`, with a throwaway `HOME`
and `XDG_*_HOME` (plasmashell and the app both write there). Every step below
was a measured failure on 2026-11-28 without it:

1. `kwin_wayland --virtual --no-lockscreen --xwayland --width 1600 --height 1000 --socket <name>`.
   Without `--no-lockscreen` the session starts **locked** (the greeter is
   kwin's child, and `kscreenlockerrc` `Autolock=false` does not stop it).
2. `kded6`. It hosts `org.kde.StatusNotifierWatcher`; without it no tray item
   can register.
3. `/usr/lib/kactivitymanagerd`. Without it plasmashell logs "Aborting shell
   load: The activity manager daemon (kactivitymanagerd) is not running" and
   draws nothing.
4. `plasmashell --no-respawn`, after `gdbus wait --session org.kde.StatusNotifierWatcher`
   and `org.kde.ActivityManager`.

Then launch the app with `WAYLAND_DISPLAY=<name>` and `--ozone-platform=wayland`.
Record every pid you spawn and stop each one by pid.

**What to read, and how:**
- Screenshots: `spectacle -b -n -f -o <file>.png` (works on the virtual output).
- The window's `app_id`: run with `WAYLAND_DEBUG=1` and grep `set_app_id(`.
  KWin's view: `qdbus6 --literal org.kde.KWin /WindowsRunner org.kde.krunner1.Match browse`
  gives the window uuid; `org.kde.KWin.getWindowInfo <uuid>` shows
  `desktopFile` and `resourceClass`.
- Grouping: install the menu entry with `setAppMenu` into the throwaway
  `XDG_DATA_HOME`, run `kbuildsycoca6`, and pin `applications:browse-bridge.desktop`
  as the task manager's `launchers` via `org.kde.PlasmaShell.evaluateScript`.
  One task-manager button means the window grouped. **Negative control:** the
  same entry renamed `bb-other.desktop` and pinned gives two buttons.
- The tray: `RegisteredStatusNotifierItems` on the watcher; the item's
  `ToolTip`, `Status` and `Menu` properties; the menu with
  `com.canonical.dbusmenu.GetLayout -- 0 -1 '[...]'`; and a click with
  `com.canonical.dbusmenu.Event -- <id> clicked '<0>' 0`, which is what
  Plasma sends. Electron rebuilds the menu on a change, so ids move: re-read
  the layout before each click.
- The hidden start needs a configured host. With no host configured the app
  shows its window even with `--hidden` (by design, `main.js`).
- Start the session's scripts from a directory outside the worktree. Bus
  activation starts `kdeconnectd`, which aborts in the virtual session and
  drops `core.<pid>` files into the current directory.

### Driving a packaged update in the virtual session (BBR-99)

The BBR-99 run measured Update and Restart this way on 2026-11-28.

**Builds and feed**
- Build N with `pnpm run dist`.
- Build N+1 without touching `package.json`:
  `pnpm exec electron-builder --linux AppImage --publish never -c.extraMetadata.version=<N+1> -c.directories.output=dist/n1`.
- Serve `dist/n1/` (the AppImage plus `latest-linux.yml`) with
  `python3 -m http.server <port> --bind 127.0.0.1`. Point the app at it with
  `BB_UPDATE_FEED_URL`, and leave out `BB_UPDATE_E2E_QUIT` so the click does the
  quit.

**Per-run environment.** Give each run its own `XDG_CONFIG_HOME` and
`XDG_CACHE_HOME`. The single-instance lock lives in the config directory, and
electron-updater's `pending/` download lives in the cache directory.

**The click.** Launch the app with `--remote-debugging-port=<port>`. Then use
the DevTools protocol (`/json/list`, then `Runtime.evaluate` over its
WebSocket) to click the real DOM controls:
- `#sbUpdate`, the status-bar notice, opens About.
- Read `#btnUpdateNow`: it should be visible and enabled, and
  `#aboutUpdateText` should say the update is downloaded.
- Click `#btnUpdateNow`. That is the same handler and IPC (`updateNow`) as a
  pointer click, but it is not a pointer click.
- The click has landed when `app.log` gets
  `installing browse-bridge <N+1>: every host stops…`.

**Reading the processes**
- With the static AppImage runtime, the pid you spawn **becomes the Electron
  main process**, under `/tmp/.mount_*`. A forked child keeps the AppImage's
  own path as `/proc/<pid>/exe` and serves the FUSE mount; it is reparented
  to the user's systemd.
- A search of `/proc/*/environ` for a tag variable set at launch found only
  the runtime (FUSE) process, never the Electron processes. Find those with
  `ps` by their `/tmp/.mount_*` path.
- `/proc/<pid>/environ` holds the environment a process was started with.
  A fresh runtime's `APPIMAGE` there is empty, because the runtime sets it
  later. A relaunched process's `APPIMAGE` there is the value inherited from
  the old process, which names the old file in the renamed case. So prove the
  path with `/proc/<runtime pid>/exe`, the `started <version>` line in
  `app.log`, and the autostart `Exec=` line.
- Tell this run's processes from the user's own browse-bridge: the FUSE
  source in `/proc/self/mountinfo` is only the file's **basename**, so it
  does not name the run. The Electron main of a run is the `/tmp/.mount_*`
  process with no `--type=` that holds a file under that run's
  `XDG_CONFIG_HOME` open (`/proc/<pid>/fd`). Its runtime is the process
  whose `/proc/<pid>/exe` is a file in the run's directory (BBR-105).
- The restarted process's stderr does not reach the app log or the
  launcher's stderr. To see what a restarted AppImage prints, serve a wrapper
  script as the N+1 "AppImage" that logs and then runs the real one, with its
  sha512 in `latest-linux.yml`.

**What it found.** Up to BBR-105 the restart was `app.relaunch`. It showed up
as `<mount>/browse-bridge --type=relauncher --no-sandbox --- <target>`, and
the process it starts runs with `NoNewPrivs: 1`. The setuid `fusermount3`
cannot mount the new AppImage, so Update and Restart installed the update but
nothing came back. With `APPIMAGE_EXTRACT_AND_RUN=1` in the app's
environment, the app did come back; that run was the positive control.

**From BBR-105 to BBR-107** the restart was electron-updater's `install(true, true)`,
spawned from the Electron main (`NoNewPrivs: 0`). `app.log` shows
`Install: isSilent: true, isForceRunAfter: true`, then
`Executing: <installed path>`, then `started <N+1>`. Measured on 2026-11-28
for a version-less name and a renamed `browse-bridge-0.1.0.AppImage`: each
came back with a new pid and a new KWin window, the renamed one as
`browse-bridge-x86_64.AppImage`. The same run with N built from the pre-fix
tree installed the update and brought nothing back: the negative control.
That restart's child inherited Chromium's fds into the old mount and the old
mount's environment, so the old runtime and the deleted file stayed alive
until the restarted app quit (BBR-107).

**Since BBR-107** the click installs with `install(true, false)` (the same
install a plain quit makes; `app.log`: `Install: isSilent: true,
isForceRunAfter: false`) and then `restartCommand` (`src/core/appupdate.js`)
starts the installed file through a detached `bash -c` that closes every fd
above 2 and execs it with the old mount's variables and path entries removed
(`app.log`: `installed; starting <path>`, with no `Executing:` line).
How to check it after a restart:
- Record the old Electron main, the old runtime and the old mount
  (`/tmp/.mount_*` from the main's exe) before the click.
- Poll, with a deadline: the old runtime pid gone, and no process of yours
  naming the old mount in `/proc/*/fd`, `/proc/*/maps` or `/proc/*/cwd`.
- `/proc/<new runtime>/environ` names no `/tmp/.mount_` at all. Read the
  runtime's, not the new Electron main's, which correctly names its own mount.
- Measured 2026-11-28 in the virtual Plasma session, for a version-less name
  and a renamed `browse-bridge-0.1.0.AppImage`: the old runtime had exited and
  nothing held the old mount on the first poll, under 4 s after the click;
  the mount was gone, and the new
  runtime's environment named no mount. The same check on N built from the
  BBR-105 tree found the new main and runtime holding `app.asar`, the `.pak`
  files, `icudtl.dat`, `v8_context_snapshot.bin` and `locales/nb.pak` after
  40 s, the old runtime alive on its deleted file, and five old-mount
  variables in the new runtime's environment.
- `test/appupdate.test.js` runs the real launcher under a parent that holds
  two-digit, non-close-on-exec fds. It must be bash, not `/bin/sh`.
  Measured 2026-11-28 in a throwaway `debian:stable-slim` container: dash
  reads `exec 23>&-` as running a command named `23` (`exec: 23: not
  found`, and the shell exits), while bash closes the fd. Chromium's fds
  are all above 9, so under dash the launcher would start nothing.

**The window's renderer did not load on that day's main** (BBR-106), so the
About button never rendered. The run called the same IPC as its click
handler, `window.bridge.updateNow()`, over CDP. It first checked that
`window.bridge.state()` returned `update.canUpdate: true`. Use the DOM click
above whenever the renderer loads.

## CI

`ci: github-hosted`. Two workflows in `.github/workflows/`:

- **`gates.yml`** runs `npm run gates` on every PR, on every push to `main`
  and once a day, with `BROWSE_BIN` set to the newest stable browse, so
  **nothing skips**. A red run with no change here means a new browse broke
  something (BBR-113); `release.yml` calls the same gates, so it blocks a
  release too. Its
  `gates` check is the one the merge waits for. It is the only place the two
  browse integration tests are guaranteed to run, because the local download
  of browse is classifier-refused in some sessions (table above). A local run
  without `BROWSE_BIN` is still worth doing first, and must say that two tests
  skipped.
- **`release.yml`** runs the gates again, builds the AppImage and the Windows
  exes and smokes them, then downloads the uploaded release files and checks them
  against `SHA256SUMS` (`verify-release-files`, BBR-112), so the
  upload-artifact/download-artifact pair is proven before any tag. On a PR it
  is a **dry run**, triggered only when the PR touches the workflow files,
  `scripts/`, `build/`, `package.json` or the lockfile; it never publishes. A Dependabot
  bump of either artifact action touches the workflow, so its PR runs that
  round trip. On a pushed `v*` tag it publishes to GitHub Releases. A tag is
  never pushed as part of an issue's PR (AGENTS.md).
