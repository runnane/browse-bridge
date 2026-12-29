/**
 * Reading /proc, and the tunnel pid records (BBR-109). Linux only: on Windows every reader finds nothing,
 * and no record is needed, as Node puts its children in a job object that ends with the app (BBR-116).
 * Every reader is injected so the tests never depend on this machine's processes.
 * Nothing here signals a process by name: a stale tunnel is reaped by its recorded
 * pid, and only when that pid still runs the exact argv recorded for it.
 */
import { readFileSync, readdirSync, readlinkSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const realFs = Object.freeze({
  readFile: (p) => readFileSync(p, 'utf8'),
  readdir: (p) => readdirSync(p),
  readlink: (p) => readlinkSync(p),
  writeFile: (p, data) => writeFileSync(p, data),
  mkdir: (p) => mkdirSync(p, { recursive: true }),
  unlink: (p) => unlinkSync(p),
});

const tryOr = (fallback, fn) => {
  try { return fn(); } catch { return fallback; }
};

/** A process's argv from /proc/<pid>/cmdline, or null when it is gone or unreadable. */
export function readCmdline(pid, fs = realFs) {
  const raw = tryOr(null, () => fs.readFile(`/proc/${pid}/cmdline`));
  if (raw == null || raw === '') return null;
  const parts = raw.split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** A process's parent pid from /proc/<pid>/stat, or null. The name field may hold spaces and parens, so read after the last ')'. */
export function readPpid(pid, fs = realFs) {
  const raw = tryOr(null, () => fs.readFile(`/proc/${pid}/stat`));
  if (!raw) return null;
  const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) ? ppid : null;
}

/** Socket inodes listening on `port` (any local address) in /proc/net/tcp and tcp6. */
export function listeningInodes(port, fs = realFs) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = tryOr('', () => fs.readFile(file));
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      if (f.length < 10 || f[3] !== '0A') continue;
      if (f[1].split(':').pop() !== hex) continue;
      if (f[9] !== '0') inodes.add(f[9]);
    }
  }
  return inodes;
}

/**
 * Who listens on `port`: { pid, cmd } for the first process whose fds hold the
 * listening socket, or null. Best effort: only this user's processes are
 * readable, and a socket held by another user's process is simply not named.
 */
export function portOwner(port, fs = realFs) {
  const inodes = listeningInodes(port, fs);
  if (!inodes.size) return null;
  const want = new Set([...inodes].map((i) => `socket:[${i}]`));
  for (const name of tryOr([], () => fs.readdir('/proc'))) {
    if (!/^\d+$/.test(name)) continue;
    for (const fd of tryOr([], () => fs.readdir(`/proc/${name}/fd`))) {
      if (!want.has(tryOr(null, () => fs.readlink(`/proc/${name}/fd/${fd}`)))) continue;
      const cmd = tryOr('', () => fs.readFile(`/proc/${name}/comm`)).trim();
      return { pid: Number(name), cmd: cmd || null };
    }
  }
  return null;
}

/** Where the tunnel pid records live: `$XDG_RUNTIME_DIR/browse-bridge`, or null without XDG_RUNTIME_DIR (no fallback then). */
export function tunnelPidDir(env = process.env) {
  return env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'browse-bridge') : null;
}

/**
 * The pid-record fallback, for a machine whose setpriv cannot set a parent-death
 * signal: one file per live tunnel child, `<dir>/tunnel-<pid>.json`, holding the
 * child's pid, the app's own pid and the exact argv it was spawned with.
 */
export function recordChild(dir, { pid, ownerPid, argv }, fs = realFs) {
  tryOr(null, () => {
    fs.mkdir(dir);
    fs.writeFile(join(dir, `tunnel-${pid}.json`), JSON.stringify({ pid, ownerPid, argv }));
  });
}

export function forgetChild(dir, pid, fs = realFs) {
  tryOr(null, () => fs.unlink(join(dir, `tunnel-${pid}.json`)));
}

/**
 * At startup: signal every recorded tunnel child left behind by an app that died
 * without stopping it. A record is acted on only when its pid still runs exactly
 * the recorded argv AND that process is no longer the recording app's child (an
 * orphan is re-parented). A pid that now runs anything else is left alone.
 * Returns the pids signalled.
 */
export function reapStaleTunnels(dir, { fs = realFs, kill = (pid, sig) => process.kill(pid, sig), log = () => {} } = {}) {
  const reaped = [];
  for (const name of tryOr([], () => fs.readdir(dir))) {
    if (!/^tunnel-\d+\.json$/.test(name)) continue;
    const path = join(dir, name);
    const rec = tryOr(null, () => JSON.parse(fs.readFile(path)));
    const drop = () => tryOr(null, () => fs.unlink(path));
    if (!rec || !Number.isInteger(rec.pid) || !Array.isArray(rec.argv)) { drop(); continue; }
    const argv = readCmdline(rec.pid, fs);
    if (!argv) { drop(); continue; }
    if (argv.length !== rec.argv.length || argv.some((a, i) => a !== String(rec.argv[i]))) {
      log(`pid ${rec.pid} no longer runs the recorded tunnel; left alone`);
      drop();
      continue;
    }
    if (readPpid(rec.pid, fs) === rec.ownerPid) continue; // its app is still alive
    if (tryOr(false, () => { kill(rec.pid, 'SIGTERM'); return true; })) {
      log(`stopped a leftover tunnel from an earlier run (pid ${rec.pid})`);
      reaped.push(rec.pid);
    }
    drop();
  }
  return reaped;
}
