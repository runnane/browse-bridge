import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Where the ssh multiplex sockets live (BBR-103). A unix socket path is limited to 107 bytes and
 * ssh appends a 17-character suffix while creating it, so the finished `<dir>/cm-<12 hex>` must
 * stay at or under 90 bytes (exec.js's controlPath makes the name 15 bytes after the slash).
 */
export const MAX_CONTROL_PATH = 90;
const SOCKET_NAME_LENGTH = '/cm-'.length + 12;

/** True when a socket in `dir` would fit under the limit. */
export function fitsControlPath(dir) {
  return Buffer.byteLength(dir) + SOCKET_NAME_LENGTH <= MAX_CONTROL_PATH;
}

/** Create `dir` (mode 0700) if needed and say whether it is a directory we own and nobody else can enter. */
function usable(dir, uid) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!statSync(dir).isDirectory()) return false;
    if (uid !== undefined && statSync(dir).uid !== uid) return false;
    chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/**
 * The first usable, short-enough directory of: `$XDG_RUNTIME_DIR/browse-bridge` (short, per user,
 * cleared at logout), `<configDir>/ssh` when it fits, then `<tmp>/browse-bridge-<uid>`.
 * Falls back to the last candidate if none could be created, so the ssh error names a real path.
 * Null on Windows (BBR-116): its OpenSSH has no ControlMaster, and every call given a ControlPath
 * fails there. Without a directory each call simply opens its own connection.
 */
export function chooseControlDir({
  configDir, env = process.env, uid = process.getuid?.(), tmp = '/tmp', platform = process.platform,
} = {}) {
  if (platform === 'win32') return null;
  const candidates = [];
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.startsWith('/')) candidates.push(join(env.XDG_RUNTIME_DIR, 'browse-bridge'));
  if (configDir) candidates.push(join(configDir, 'ssh'));
  candidates.push(join(tmp, `browse-bridge-${uid ?? 'user'}`));
  for (const dir of candidates) {
    if (fitsControlPath(dir) && usable(dir, uid)) return dir;
  }
  return candidates.at(-1);
}
