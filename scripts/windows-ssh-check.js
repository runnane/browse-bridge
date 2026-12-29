// The app's own ssh code against a real sshd on Windows (BBR-116; release.yml's build-windows job):
// a command, then a forward through TunnelSupervisor that carries data and frees its port on stop.
// The unit tests run on Linux, so this is what shows Windows' ssh.exe takes the options the app passes.
// Loopback only, throwaway keys. The sshd is Windows' own OpenSSH Server, run as this user
// (it can then log in only this user) and stopped by the pid started here.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig } from '../src/core/config.js';
import { chooseControlDir } from '../src/core/controldir.js';
import { run, sshCommandArgs } from '../src/core/exec.js';
import { TunnelSupervisor, checkPortFree } from '../src/core/tunnel.js';

if (process.platform !== 'win32' || !process.env.CI) {
  console.error('windows-ssh-check.js runs only on a Windows CI runner');
  process.exit(2);
}

const SSHD_PORT = 39922;
const INNER_PORT = 39981;
const OPENSSH = 'C:\\Windows\\System32\\OpenSSH';
const slash = (p) => p.replace(/\\/g, '/');

function assert(ok, message) {
  if (!ok) throw new Error(message);
  console.log(`ok: ${message}`);
}

async function main() {
  const which = spawnSync('where', ['ssh'], { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];
  console.log(`ssh is ${which}: ${spawnSync('ssh', ['-V'], { encoding: 'utf8' }).stderr.trim()}`);
  assert(/\\System32\\OpenSSH\\/i.test(which), 'the ssh on PATH is the one Windows ships');

  mkdirSync(join(homedir(), '.ssh'), { recursive: true });
  const dir = mkdtempSync(join(homedir(), 'bb-ssh-'));
  for (const name of ['host', 'user']) {
    const r = spawnSync(join(OPENSSH, 'ssh-keygen.exe'), ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ssh-keygen: ${r.stderr}`);
  }
  writeFileSync(join(dir, 'authorized_keys'), readFileSync(join(dir, 'user.pub'), 'utf8'));
  writeFileSync(join(dir, 'known_hosts'), `[127.0.0.1]:${SSHD_PORT} ${readFileSync(join(dir, 'host.pub'), 'utf8')}`);
  writeFileSync(join(dir, 'sshd_config'), [
    `Port ${SSHD_PORT}`, 'ListenAddress 127.0.0.1', `HostKey ${slash(join(dir, 'host'))}`,
    `AuthorizedKeysFile ${slash(join(dir, 'authorized_keys'))}`, 'StrictModes no', 'PasswordAuthentication no', 'PidFile none', '',
  ].join('\n'));
  const sshd = spawn(join(OPENSSH, 'sshd.exe'), ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let sshdLog = '';
  sshd.on('error', (err) => { sshdLog += String(err); });
  for (const s of [sshd.stdout, sshd.stderr]) s.on('data', (d) => { sshdLog += d; });

  const web = createServer((_req, res) => res.end('through the tunnel'));
  let tunnel = null;
  try {
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    await new Promise((r) => setTimeout(r, 2000));
    const cfg = {
      ...normalizeConfig({
        host: `${userInfo().username}@127.0.0.1`,
        sshOptions: [`Port=${SSHD_PORT}`, `IdentityFile=${slash(join(dir, 'user'))}`, 'IdentitiesOnly=yes', `UserKnownHostsFile=${slash(join(dir, 'known_hosts'))}`],
      }),
      innerPort: INNER_PORT,
      remotePort: web.address().port,
    };
    const controlDir = chooseControlDir({ configDir: dir });
    const res = await run('ssh', sshCommandArgs(cfg, 'echo bridged', controlDir), { timeoutMs: 30_000 });
    assert(res.code === 0 && res.stdout.trim() === 'bridged', `a remote command runs (exit ${res.code}: ${res.stdout.trim()} ${res.stderr.trim()})`);

    tunnel = new TunnelSupervisor(cfg);
    tunnel.on('log', (e) => console.log(`tunnel ${e.level}: ${e.message}`));
    tunnel.start();
    for (let i = 0; i < 60 && tunnel.state !== 'up'; i++) await new Promise((r) => setTimeout(r, 500));
    assert(tunnel.state === 'up', `the tunnel comes up (${tunnel.state}: ${tunnel.detail})`);
    const body = await (await fetch(`http://127.0.0.1:${INNER_PORT}/`, { headers: { connection: 'close' } })).text();
    assert(body === 'through the tunnel', 'data crosses the tunnel');
    tunnel.stop();
    await new Promise((r) => setTimeout(r, 2000));
    assert(await checkPortFree(INNER_PORT) === null, 'stopping the tunnel frees its port');
  } catch (err) {
    err.message += `\n--- sshd ---\n${sshdLog}`;
    throw err;
  } finally {
    tunnel?.stop();
    web.close();
    sshd.kill();
  }
}

main().then(() => process.exit(0), (err) => {
  console.error(`windows ssh check failed: ${err.message}`);
  process.exit(1);
});
