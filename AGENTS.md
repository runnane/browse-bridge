# AGENTS.md

Electron tray app; see README.md for what it does. Tracker project **BBR** (`browse-bridge`); per-repo facts are in [`.agents/repo.json`](.agents/repo.json), gate traps in [`.agents/gates.md`](.agents/gates.md).

- **Logic lives in `src/core/` as plain Node modules**; `src/main.js` is a thin Electron shell. Keep it that way — everything in `core/` is tested without a display.
- **Gates:** `pnpm gates`. Run with `BROWSE_BIN=<path to a browse 0.1.4 binary>` so the integration test is not skipped, and say so if it was.
- **The integration test and the headless smoke run start a real browse relay.** They stop it by the pid browse reports; if a run is killed, find the relay by its port (`ss -ltnp`) and signal that pid — never by name.
- **The tray cannot be tested headlessly** (GTK needs a display). `BB_SMOKE_OUT` renders the window only.
- **Never put a pairing code in a log** — `Logger` redacts `XXXX-XXXX`; a test pins it.
- **Every ssh call is `BatchMode=yes`** — Electron has no tty, a prompt would hang for ever.
- **`test/ssh.test.js` starts a private sshd** on 127.0.0.1:39922 (throwaway keys and HOME; relay 39978, proxy 39980–39981 — test files run in parallel, so ports never overlap) to cover the ssh transport; it stops sshd and the relay by pid.
