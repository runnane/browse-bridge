// A stand-in for the Electron main process (BBR-109): runs one TunnelSupervisor with the
// production spawner and command, but with `sshBin` pointed at a stub script, so no real
// ssh ever runs. Prints the child's pid once it is spawned; the test then SIGKILLs this process.
// argv: <stub path> <free innerPort>
import { TunnelSupervisor } from '../../src/core/tunnel.js';

const [stub, port] = process.argv.slice(2);
const sup = new TunnelSupervisor({ host: '127.0.0.1', innerPort: Number(port), remotePort: 1, sshOptions: [] }, { sshBin: stub });
sup.on('log', (l) => process.stderr.write(`${l.level}: ${l.message}\n`));
sup.start();
const wait = setInterval(() => {
  if (!sup.child?.pid) return;
  process.stdout.write(`child ${sup.child.pid} pdeathsig ${sup.pdeathsig}\n`);
  clearInterval(wait);
}, 20);
// Stay alive until killed; give up on our own after a minute so a broken test never leaves us running.
setTimeout(() => process.exit(3), 60_000);
