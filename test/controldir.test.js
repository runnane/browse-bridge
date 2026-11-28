/** BBR-103: the ssh multiplex socket path must stay short enough for ssh's 17-character suffix under 108 bytes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig } from '../src/core/config.js';
import { controlPath } from '../src/core/exec.js';
import { MAX_CONTROL_PATH, chooseControlDir } from '../src/core/controldir.js';

const cfg = normalizeConfig({ host: 'jon@dev004', sshOptions: ['Port=2222'] });

test('controlDir: the worst case (long config dir, no XDG_RUNTIME_DIR) falls back to a short path', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bb-cd-'));
  const longConfig = `/home/${'x'.repeat(60)}/.config/browse-bridge`;
  const dir = chooseControlDir({ configDir: longConfig, env: {}, uid: process.getuid(), tmp });
  assert.equal(dir, join(tmp, `browse-bridge-${process.getuid()}`));
  const path = controlPath(cfg, dir);
  assert.equal(path, `${tmp}/browse-bridge-${process.getuid()}/cm-46a1cf9015bf`);
  assert.ok(Buffer.byteLength(path) <= MAX_CONTROL_PATH, `${path} is ${Buffer.byteLength(path)} bytes`);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('controlDir: XDG_RUNTIME_DIR wins, a short config dir is the fallback, a long XDG_RUNTIME_DIR is skipped', () => {
  const run = mkdtempSync(join(tmpdir(), 'bb-run-'));
  const cfgDir = mkdtempSync(join(tmpdir(), 'bb-cfg-'));
  const uid = process.getuid();
  assert.equal(chooseControlDir({ configDir: cfgDir, env: { XDG_RUNTIME_DIR: run }, uid }), join(run, 'browse-bridge'));
  assert.equal(chooseControlDir({ configDir: cfgDir, env: {}, uid }), join(cfgDir, 'ssh'));
  const tmp = mkdtempSync(join(tmpdir(), 'bb-cd-'));
  const longRun = `/${'r'.repeat(100)}`;
  assert.equal(chooseControlDir({ configDir: cfgDir, env: { XDG_RUNTIME_DIR: longRun }, uid, tmp }), join(cfgDir, 'ssh'));
});

test('controlPath: the name is stable per host and options, and differs when the port does', () => {
  const other = normalizeConfig({ host: 'jon@dev004', sshOptions: ['Port=2223'] });
  assert.equal(controlPath(cfg, '/d'), controlPath(cfg, '/d'));
  assert.notEqual(controlPath(cfg, '/d'), controlPath(other, '/d'));
});
