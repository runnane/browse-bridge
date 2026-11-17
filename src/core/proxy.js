import net from 'node:net';

/**
 * A TCP proxy that counts what crosses it. The browser extension connects to
 * 127.0.0.1:listenPort; each connection is piped to 127.0.0.1:targetPort
 * (ssh's -L forward, or the relay itself on the local transport).
 *
 * It counts bytes and connections only. It never decodes the stream.
 */
export function createCountingProxy({ listenPort, targetPort, host = '127.0.0.1', onEvent = () => {} }) {
  let nextId = 1;
  let target = targetPort;
  const sockets = new Set();
  const stats = {
    bytesUp: 0, // browser → relay
    bytesDown: 0, // relay → browser
    connectionsTotal: 0,
    connectionsActive: 0,
    connectionsFailed: 0,
    lastActivity: null,
  };

  const server = net.createServer((client) => {
    const id = nextId++;
    const opened = Date.now();
    let up = 0;
    let down = 0;
    stats.connectionsTotal++;
    stats.connectionsActive++;
    sockets.add(client);
    const upstream = net.connect({ host, port: target });
    sockets.add(upstream);
    let connected = false;
    let closed = false;

    upstream.on('connect', () => {
      connected = true;
      onEvent({ type: 'open', id, target });
    });
    client.on('data', (chunk) => {
      up += chunk.length;
      stats.bytesUp += chunk.length;
      stats.lastActivity = Date.now();
    });
    upstream.on('data', (chunk) => {
      down += chunk.length;
      stats.bytesDown += chunk.length;
      stats.lastActivity = Date.now();
    });
    client.pipe(upstream);
    upstream.pipe(client);

    const finish = (err) => {
      if (closed) return;
      closed = true;
      stats.connectionsActive--;
      if (!connected) stats.connectionsFailed++;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
      onEvent({
        type: connected ? 'close' : 'fail',
        id,
        target,
        up,
        down,
        ms: Date.now() - opened,
        error: err ? (err.code || err.message) : null,
      });
    };
    client.on('error', finish);
    upstream.on('error', finish);
    client.on('close', () => finish());
    upstream.on('close', () => finish());
  });

  return {
    stats,
    /** Re-point new connections (the relay moved port). Existing ones keep their target. */
    setTarget(port) { target = port; },
    get target() { return target; },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, host, () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      });
    },
    close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Resolve true when something accepts a TCP connection on host:port. */
export function probePort(port, { host = '127.0.0.1', timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}
