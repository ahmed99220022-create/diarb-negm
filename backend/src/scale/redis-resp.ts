// Minimal Redis client over raw RESP (net/tls from Node itself —
// no new dependency, same philosophy as http-cache.ts). Covers
// exactly what the scale layer needs: AUTH/SELECT, PING, GET,
// SET PX, DEL, EVAL (rate-limit Lua), LPUSH/BRPOP (queue),
// PUBLISH/SUBSCRIBE (SSE fan-out). It is NOT a general Redis
// client: no cluster, no pipelining, one command in flight per
// connection (callers that need concurrency open more clients).
//
// Failure contract: every command has a timeout and rejects on
// socket error; callers (cache/rate/queue/pubsub) fall back to
// their in-process implementation. A dead Redis must degrade the
// app to single-instance behaviour, never take it down.
import * as net from 'net';
import * as tls from 'tls';

export type RespValue = string | number | null | RespValue[];

/** Parser bounds (Phase3 Team C): a broken/hostile endpoint (or a
 *  non-Redis service at REDIS_URL) must not OOM the process with a
 *  giant declared bulk length, unbounded buffering, or deeply
 *  nested arrays. 64MiB is far above any value this layer stores
 *  (push payloads, cache strings, SSE frames are all KBs). */
export const RESP_MAX_BULK_BYTES = 64 * 1024 * 1024;
export const RESP_MAX_ARRAY_ITEMS = 100_000;
export const RESP_MAX_DEPTH = 32;

export function encodeCommand(args: Array<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) {
    const b = Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

/** Incremental RESP parser: feed chunks, get complete values. */
export class RespParser {
  private buf = Buffer.alloc(0);
  feed(chunk: Buffer): RespValue[] {
    if (this.buf.length + chunk.length > RESP_MAX_BULK_BYTES + 1024 * 1024) {
      throw new Error('RESP: buffered reply exceeds size bound');
    }
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: RespValue[] = [];
    for (;;) {
      const parsed = this.tryParse(this.buf, 0);
      if (!parsed) break;
      out.push(parsed.value);
      this.buf = this.buf.subarray(parsed.next);
    }
    return out;
  }
  private tryParse(
    buf: Buffer,
    off: number,
    depth = 0,
  ): { value: RespValue; next: number } | null {
    if (depth > RESP_MAX_DEPTH) throw new Error('RESP: array nesting too deep');
    if (off >= buf.length) return null;
    const type = String.fromCharCode(buf[off]);
    const lineEnd = buf.indexOf('\r\n', off);
    if (lineEnd === -1) {
      // Coverage P2-16: a header line (simple string / error /
      // integer / length) is tiny — cap it instead of buffering
      // toward the 64MiB bulk bound.
      if (buf.length - off > 65536)
        throw new Error('RESP: header line exceeds size bound');
      return null;
    }
    if (lineEnd - off > 65536)
      throw new Error('RESP: header line exceeds size bound');
    const line = buf.toString('utf8', off + 1, lineEnd);
    const after = lineEnd + 2;
    if (type === '+') return { value: line, next: after };
    if (type === '-')
      return { value: new Error(line) as unknown as RespValue, next: after };
    if (type === ':') {
      const n = Number(line);
      if (!Number.isSafeInteger(n))
        throw new Error('RESP: malformed/unsafe integer reply');
      return { value: n, next: after };
    }
    if (type === '$') {
      const len = Number(line);
      if (!Number.isInteger(len) || len < -1 || len > RESP_MAX_BULK_BYTES) {
        throw new Error('RESP: malformed/oversized bulk length');
      }
      if (len === -1) return { value: null, next: after };
      if (buf.length < after + len + 2) return null;
      // Coverage P2-16: the trailing CRLF must actually be CRLF —
      // otherwise the stream is desynced and later replies parse
      // as garbage instead of failing loudly.
      if (buf[after + len] !== 0x0d || buf[after + len + 1] !== 0x0a)
        throw new Error('RESP: bulk string missing trailing CRLF');
      return {
        value: buf.toString('utf8', after, after + len),
        next: after + len + 2,
      };
    }
    if (type === '*') {
      const count = Number(line);
      if (
        !Number.isInteger(count) ||
        count < -1 ||
        count > RESP_MAX_ARRAY_ITEMS
      ) {
        throw new Error('RESP: malformed/oversized array length');
      }
      if (count === -1) return { value: null, next: after };
      const items: RespValue[] = [];
      let cur = after;
      for (let i = 0; i < count; i++) {
        const item = this.tryParse(buf, cur, depth + 1);
        if (!item) return null;
        items.push(item.value);
        cur = item.next;
      }
      return { value: items, next: cur };
    }
    throw new Error(`RESP: unknown type byte ${JSON.stringify(type)}`);
  }
}

export interface RedisClientOptions {
  url: string;
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Fired when an established socket closes unexpectedly (not via
   *  close()) — pub/sub uses it to resubscribe after a Redis restart
   *  instead of going silently deaf for the life of the process. */
  onUnexpectedClose?: () => void;
  /** Cap on pipelined commands awaiting replies; beyond it new
   *  commands reject fast (callers fall back) instead of piling
   *  unbounded promises behind a slow Redis. Default 10000. */
  maxPending?: number;
}

export class RedisRespClient {
  private socket: net.Socket | null = null;
  private parser = new RespParser();
  private pending: Array<{
    resolve: (v: RespValue) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private connecting: Promise<void> | null = null;
  private closed = false;
  private established = false;
  private onMessage: ((channel: string, message: string) => void) | null = null;
  private subscribeWaiter: {
    channel: string;
    resolve: () => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;

  constructor(private opts: RedisClientOptions) {
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 2000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 3000;
  }

  private async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const u = new URL(this.opts.url);
      const port = Number(u.port || 6379);
      const host = u.hostname;
      const socket =
        u.protocol === 'rediss:'
          ? tls.connect({ host, port, servername: host })
          : net.connect({ host, port });
      socket.setNoDelay(true);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('redis connect timeout')),
          this.connectTimeoutMs,
        );
        socket.once(
          u.protocol === 'rediss:' ? 'secureConnect' : 'connect',
          () => {
            clearTimeout(timer);
            resolve();
          },
        );
        socket.once('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      this.socket = socket;
      this.parser = new RespParser();
      socket.on('data', (chunk: Buffer) => this.onData(chunk));
      socket.on('error', (e) => this.failAll(e));
      socket.on('close', () => {
        const wasEstablished = this.established;
        this.established = false;
        this.failAll(new Error('redis connection closed'));
        if (wasEstablished && !this.closed) this.opts.onUnexpectedClose?.();
      });
      try {
        const password = u.password ? decodeURIComponent(u.password) : '';
        const username = u.username ? decodeURIComponent(u.username) : '';
        if (username && !password)
          throw new Error(
            'REDIS_URL carries a username without a password — refusing to silently connect unauthenticated',
          );
        if (password) {
          await this.rawCommand(
            username ? ['AUTH', username, password] : ['AUTH', password],
          );
        }
        const db = u.pathname.replace('/', '');
        if (db && db !== '0') await this.rawCommand(['SELECT', db]);
      } catch (e) {
        // AUTH/SELECT failed: destroy the socket. Leaving it assigned
        // made every later command reuse an unauthenticated / wrong-DB
        // connection (connect() early-returns on a live socket).
        this.failAll(e as Error);
        throw e;
      }
      // Coverage P2-16: close() during connect must not resurrect
      // a live client afterwards.
      if (this.closed) {
        socket.destroy();
        throw new Error('redis client closed');
      }
      this.established = true;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private failAll(e: Error): void {
    const pending = this.pending;
    this.pending = [];
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    if (this.subscribeWaiter) {
      clearTimeout(this.subscribeWaiter.timer);
      this.subscribeWaiter.reject(e);
      this.subscribeWaiter = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  private onData(chunk: Buffer): void {
    let values: RespValue[];
    try {
      values = this.parser.feed(chunk);
    } catch (e) {
      this.failAll(e as Error);
      return;
    }
    for (const v of values) {
      // Pub/sub push frames arrive outside command replies.
      if (Array.isArray(v) && v[0] === 'message' && this.onMessage) {
        this.onMessage(String(v[1]), String(v[2]));
        continue;
      }
      if (
        Array.isArray(v) &&
        (v[0] === 'subscribe' || v[0] === 'unsubscribe' || v[0] === 'pong')
      ) {
        if (
          v[0] === 'subscribe' &&
          this.subscribeWaiter &&
          String(v[1]) === this.subscribeWaiter.channel
        ) {
          clearTimeout(this.subscribeWaiter.timer);
          this.subscribeWaiter.resolve();
          this.subscribeWaiter = null;
        }
        continue;
      }
      // An error frame while SUBSCRIBE is unacked (e.g. NOAUTH on a
      // subscribe-only ACL) belongs to the subscribe, not to some
      // later command: surface it so pubsub resubscribes/logs
      // instead of going silently deaf for the process lifetime.
      if (
        v instanceof Error &&
        this.subscribeWaiter &&
        this.pending.length === 0
      ) {
        clearTimeout(this.subscribeWaiter.timer);
        this.subscribeWaiter.reject(v);
        this.subscribeWaiter = null;
        continue;
      }
      const p = this.pending.shift();
      if (!p) continue;
      clearTimeout(p.timer);
      if (v instanceof Error) p.reject(v);
      else p.resolve(v);
    }
  }

  private rawCommand(args: Array<string | number>): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      if (!this.socket || this.socket.destroyed)
        return reject(new Error('redis not connected'));
      if (this.pending.length >= (this.opts.maxPending ?? 10000)) {
        return reject(
          new Error('redis pending-command cap reached — shedding load'),
        );
      }
      // Coverage P2-16: bound queued payload bytes too, not just
      // the command count.
      const encoded = encodeCommand(args);
      if (encoded.length > 8 * 1024 * 1024)
        return reject(new Error('redis command payload too large'));
      const timer =
        this.commandTimeoutMs > 0
          ? setTimeout(() => {
              this.failAll(
                new Error(`redis command timeout: ${String(args[0])}`),
              );
            }, this.commandTimeoutMs)
          : (undefined as unknown as NodeJS.Timeout);
      timer.unref?.();
      this.pending.push({ resolve, reject, timer });
      this.socket.write(encoded, (err) => {
        if (err) this.failAll(err);
      });
    });
  }

  async command(...args: Array<string | number>): Promise<RespValue> {
    if (this.closed) throw new Error('redis client closed');
    await this.connect();
    return this.rawCommand(args);
  }

  async ping(): Promise<boolean> {
    return (await this.command('PING')) === 'PONG';
  }

  /** Subscribe this connection (dedicated — no other commands after).
   *  Resolves only on the server's subscribe ack; an error frame or
   *  ack timeout rejects (Phase3 Team C — previously fire-and-forget,
   *  so a refused SUBSCRIBE left cross-replica SSE silently deaf
   *  until process restart, with local delivery masking it). */
  async subscribe(
    channel: string,
    onMessage: (channel: string, message: string) => void,
  ): Promise<void> {
    this.onMessage = onMessage;
    await this.connect();
    if (!this.socket || this.socket.destroyed)
      throw new Error('redis not connected');
    const ack = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.subscribeWaiter = null;
        reject(new Error('redis subscribe ack timeout'));
      }, this.connectTimeoutMs);
      timer.unref?.();
      this.subscribeWaiter = { channel, resolve, reject, timer };
    });
    this.socket.write(encodeCommand(['SUBSCRIBE', channel]), (err) => {
      if (err) this.failAll(err);
    });
    await ack;
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error('redis client closed'));
  }
}
