# browse-bridge

A tray app that lets AI agents on a remote dev host (e.g. `dev004`) drive the
browser on **this** machine, using [browse](https://github.com/anomalyco/browse)
(an MCP server + Chromium extension) over an SSH tunnel you already have.

It replaces the manual routine:

```
# before (Playwright MCP)                      # now (browse, done by this app)
npx @playwright/mcp --extension --port 8931    browse relay runs on dev004, loopback only
ssh -R 8931:localhost:8931 dev004              ssh -N -L 19989:127.0.0.1:19988 dev004
```

```
 Edge + browse extension ──► 127.0.0.1:19988 ──► 127.0.0.1:19989 ══ssh -L══► dev004 127.0.0.1:<relay port> ◄── Claude (browse mcp)
                             (app's counting      (ssh forward)
                              proxy)
```

The browser connects *out* to the relay, so the forward is `-L` from this
machine — no inbound ports, nothing listening on dev004 beyond loopback, and
the link (which browse itself does not encrypt) rides inside SSH.

## What it does

- **Tunnel, kept up:** `ssh -N -L` with `BatchMode`, `ExitOnForwardFailure`,
  keepalives, and reconnect with backoff (1 s → 30 s). Follows the relay if it
  moves port.
- **Set up remote host:** one button installs browse **pinned** (0.1.3) into
  `~/.local` on the remote (no sudo), turns auto-update **off** persistently,
  binds the relay to `127.0.0.1`, restarts it — then **verifies at the remote**
  (version, `autoUpdate.effective`, and that the relay port listens on loopback
  only). Any mismatch shows as a problem, never as success.
- **Pair browser:** asks the relay for a one-time code and shows it with the
  address to enter (`localhost:19988`). Codes never reach the log.
- **Status:** polls `browse status --json` over ssh (multiplexed): relay,
  extension, paired browsers, agent tabs, auto-update. Anything unmeasured
  shows as *unknown*, not healthy.
- **Traffic:** bytes up/down, live rate, connections open/total/failed, and a
  per-connection log line. Counts bytes only; never decodes the stream.
- **Logs:** live in the window, in `~/.config/browse-bridge/logs/app.log`
  (rotated at 1 MB), plus the remote relay log on demand.
- **Tray:** icon differs by **shape** as well as colour; tooltip says the state
  in words. Every control is in the tray menu (Linux tray clicks are
  unreliable). Desktop notification on connect/disconnect. Optional start at
  login (XDG autostart, which Plasma reads).

## Install (on the machine with the browser)

Requires Node ≥ 22 (npm or pnpm both work), and key-based ssh to the remote host (the app never
prompts for a password — load your key into the agent or set `IdentityFile`).

```bash
git clone git@github.com:runnane/browse-bridge.git ~/dev/browse-bridge
cd ~/dev/browse-bridge
npm install        # or: pnpm install
bin/browse-bridge
```

`bin/browse-bridge` starts Electron with Chromium's setuid sandbox when
`chrome-sandbox` is set up, and with `--no-sandbox` otherwise (Ubuntu 24.04
blocks the unprivileged sandbox; the window only loads this app's own local
page). It prints the `chown`/`chmod` that keeps the sandbox, if you prefer.

On pnpm 10 the install skips Electron's download; `bin/browse-bridge`
fetches it on first launch (one-off, ~100 MB).

## First run

Use the **plain** host (e.g. `jon@dev004`), not an alias that carries a
`LocalForward`, and stop any manual `ssh -L 19988` first — the app owns
`localhost:19988` and reports "local port in use" otherwise.

1. In the window, set **SSH host** (`jon@dev004` or an `~/.ssh/config` alias)
   and **Save**.
2. **Set up remote host** → expect "Remote verified".
3. Install the browse extension in Edge/Chrome (Chrome Web Store; in Edge
   allow extensions from other stores).
4. **Pair browser** → in the extension: *Options → advanced / Pair with a
   code*, enter the code and the address `localhost:19988`, click Connect.
5. The tray turns to a filled green disc ("Connected").

Agents on the remote use it through the `browse` MCP server
(`browse install -a claude` registers it; you did this once already).

## Config

`~/.config/browse-bridge/config.json` (written by the Settings form):

| key | default | meaning |
| --- | --- | --- |
| `host` | — | ssh destination |
| `localPort` | 19988 | what the extension pairs with (`localhost:<port>`) |
| `innerPort` | 19989 | ssh's forward port (internal) |
| `remotePort` | 19988 | relay port until status reports the real one |
| `remoteBrowse` | `$HOME/.local/bin/browse` | browse on the remote |
| `browseVersion` | 0.1.3 | pinned version setup installs and checks |
| `autoConnect` | true | connect when the app starts |
| `pollSeconds` | 10 | status poll interval |
| `sshOptions` | `[]` | extra `-o Key=value` options |

## Development

```bash
pnpm gates                                    # syntax check + all tests
BROWSE_BIN=~/.local/bin/browse pnpm gates     # + integration tests against real browse (local, and ssh via a private sshd)
BB_SMOKE_OUT=/tmp/bb bin/browse-bridge --ozone-platform=headless   # render the window headlessly → /tmp/bb.png/.json
```

The integration test runs the controller against the real browse binary in a
throwaway `HOME` on ports 39988–39991, and stops the relay it started.
