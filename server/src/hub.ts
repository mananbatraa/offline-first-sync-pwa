import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEFAULT_SPACE,
  isValidNodeId,
  PROTOCOL_VERSION,
  SPACE_RE,
  WS_CLOSE_ACCESS,
  WS_PROTOCOL,
  type ServerMessage,
} from '@ofs/core';
import { AccessError } from './access.ts';
import type { Metrics } from './metrics.ts';

interface Client {
  readonly socket: WebSocket;
  /** The device behind the socket, when it said (`&replica=`); used only for "online" in the devices list. */
  readonly replica: string | null;
  /** The key that opened it (null in an open space), so revoking the key can close it. */
  readonly keyId: string | null;
  alive: boolean;
}

/**
 * WebSocket fan-out. Clients never send data over the socket (writes go through
 * POST /api/sync, which is idempotent and works the same from a service worker);
 * the socket only tells open clients that the log head moved, so they pull now.
 */
export class PokeHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  private readonly spaces = new Map<string, Set<Client>>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly headOf: (space: string) => number,
    private readonly metrics: Metrics,
    heartbeatMs: number,
    /** Returns the id of the key used (null in an open space); throws AccessError to refuse. */
    private readonly authorize: (space: string, key: string | null) => string | null = () => null,
  ) {
    this.timer = setInterval(() => this.heartbeat(), heartbeatMs);
    this.timer.unref();
  }

  /** Handle an HTTP upgrade for `/ws?space=...[&replica=...]`. Returns false if not ours. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return false;
    const space = url.searchParams.get('space') || DEFAULT_SPACE;
    const replica = url.searchParams.get('replica');
    if (!SPACE_RE.test(space) || (replica !== null && !isValidNodeId(replica))) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return true;
    }
    // `Sec-WebSocket-Protocol: ofs, <key>`. The server answers with the first one
    // only, so the key is never echoed.
    const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    const key = offered[0] === WS_PROTOCOL ? (offered[1] ?? null) : null;
    let keyId: string | null;
    try {
      keyId = this.authorize(space, key);
    } catch (err) {
      if (!(err instanceof AccessError)) throw err;
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return true;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.add(space, replica, keyId, ws));
    return true;
  }

  private add(space: string, replica: string | null, keyId: string | null, socket: WebSocket): void {
    const client: Client = { socket, replica, keyId, alive: true };
    let set = this.spaces.get(space);
    if (!set) this.spaces.set(space, (set = new Set()));
    set.add(client);
    socket.on('pong', () => (client.alive = true));
    socket.on('message', () => socket.close(1003, 'this socket is receive-only'));
    socket.on('close', () => {
      set.delete(client);
      if (set.size === 0) this.spaces.delete(space);
    });
    socket.on('error', () => socket.terminate());
    this.send(client, { type: 'hello', head: this.headOf(space), protocol: PROTOCOL_VERSION });
  }

  /** Tell every client in `space` that the log grew. */
  poke(space: string, head: number): void {
    for (const client of this.spaces.get(space) ?? []) {
      this.send(client, { type: 'poke', head });
      this.metrics.wsPokes.inc();
    }
  }

  /** Close the sockets opened with this key (null: those opened without one). */
  closeForKey(space: string, keyId: string | null): void {
    for (const client of this.spaces.get(space) ?? []) {
      if (client.keyId === keyId) client.socket.close(WS_CLOSE_ACCESS, 'access revoked');
    }
  }

  /** Replicas with an open socket in `space`. */
  onlineReplicas(space: string): Set<string> {
    const online = new Set<string>();
    for (const client of this.spaces.get(space) ?? []) if (client.replica !== null) online.add(client.replica);
    return online;
  }

  get clientCount(): number {
    let n = 0;
    for (const set of this.spaces.values()) n += set.size;
    return n;
  }

  private send(client: Client, msg: ServerMessage): void {
    if (client.socket.readyState === client.socket.OPEN) client.socket.send(JSON.stringify(msg));
  }

  private heartbeat(): void {
    for (const set of this.spaces.values()) {
      for (const client of set) {
        if (!client.alive) {
          client.socket.terminate();
          continue;
        }
        client.alive = false;
        client.socket.ping();
      }
    }
  }

  close(): void {
    clearInterval(this.timer);
    for (const set of this.spaces.values()) for (const c of set) c.socket.terminate();
    this.wss.close();
  }
}
