/**
 * A TCP proxy that adds a fixed delay in each direction (25 ms each way = a 50 ms link) and
 * counts the Postgres protocol's round trips: one trip is a burst of client bytes that follows
 * server bytes (or the start of a connection), so a pipelined query (Parse/Bind/Execute/Sync in
 * one write) is one trip however many messages it carries. Written on node:net, no dependency.
 *
 * What it does NOT model: the TCP handshake (the client connects to the local proxy), and
 * bandwidth. Add 1 RTT per new connection when reading the numbers against a real link.
 */
import net from 'node:net';

export interface ProxyStats {
  /** Client-to-server bursts that followed server data (or opened a connection). */
  trips: number;
  connections: number;
  /** Bytes the server sent to the client (payload weight of the answers). */
  bytesDown: number;
}

export interface LatencyProxy {
  port: number;
  stats(): ProxyStats;
  reset(): void;
  close(): Promise<void>;
}

export async function startLatencyProxy(target: { host: string; port: number }, oneWayMs: number): Promise<LatencyProxy> {
  let stats: ProxyStats = { trips: 0, connections: 0, bytesDown: 0 };
  const sockets = new Set<net.Socket>();
  const later = (fn: () => void) => (oneWayMs > 0 ? setTimeout(fn, oneWayMs) : fn());

  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    sockets.add(client);
    sockets.add(upstream);
    stats.connections++;
    let last: 'c' | 's' | null = null;
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on('data', (chunk) => {
      if (last !== 'c') stats.trips++;
      last = 'c';
      later(() => upstream.write(chunk));
    });
    upstream.on('data', (chunk) => {
      last = 's';
      stats.bytesDown += chunk.length;
      later(() => client.write(chunk));
    });
    client.on('end', () => later(() => upstream.end()));
    upstream.on('end', () => later(() => client.end()));
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', drop);
    upstream.on('error', drop);
    client.on('close', () => sockets.delete(client));
    upstream.on('close', () => sockets.delete(upstream));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    stats: () => ({ ...stats }),
    reset: () => {
      stats = { trips: 0, connections: 0, bytesDown: 0 };
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
