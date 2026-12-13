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
  private tryParse(buf: Buffer, off: number): { value: RespValue; next: number } | null {
    if (off >= buf.length) return null;
    const type = String.fromCharCode(buf[off]);
    const lineEnd = buf.indexOf('\r\n', off);
    if (lineEnd === -1) return null;
    const line = buf.toString('utf8', off + 1, lineEnd);
    const after = lineEnd + 2;
    if (type === '+') return { value: line, next: after };
    if (type === '-') return { value: new Error(line) as unknown as RespValue, next: after };
    if (type === ':') return { value: Number(line), next: after };
    if (type === '$') {
      const len = Number(line);
      if (len === -1) return { value: null, next: after };
      if (buf.length < after + len + 2) return null;
      return { value: buf.toString('utf8', after, after + len), next: after + len + 2 };
    }
    if (type === '*') {
      const count = Number(line);
      if (count === -1) return { value: null, next: after };
      const items: RespValue[] = [];
      let cur = after;
      for (let i = 0; i < count; i++) {
        const item = this.tryParse(buf, cur);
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
}

export class RedisRespClient {
  private socket: net.Socket | null = null;
  private parser = new RespParser();
  private pending: Array<{ resolve: (v: RespValue) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
  private connecting: Promise<void> | null = null;
  private closed = false;
  private established = false;
  private onMessage: ((channel: string, message: string) => void) | null = null;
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
      const socket = u.protocol === 'rediss:'
        ? tls.connect({ host, port, servername: host })
        : net.connect({ host, port });
      socket.setNoDelay(true);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('redis connect timeout')), this.connectTimeoutMs);
        socket.once(u.protocol === 'rediss:' ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', (e) => { clearTimeout(timer); reject(e); });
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
        if (password) {
          await this.rawCommand(username ? ['AUTH', username, password] : ['AUTH', password]);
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
      this.established = true;
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private failAll(e: Error): void {
    const pending = this.pending;
    this.pending = [];
    for (const p of pending) { clearTimeout(p.timer); p.reject(e); }
    if (this.socket) { this.socket.destroy(); this.socket = null; }
  }

  private onData(chunk: Buffer): void {
    let values: RespValue[];
    try { values = this.parser.feed(chunk); } catch (e) { this.failAll(e as Error); return; }
    for (const v of values) {
      // Pub/sub push frames arrive outside command replies.
      if (Array.isArray(v) && v[0] === 'message' && this.onMessage) {
        this.onMessage(String(v[1]), String(v[2]));
        continue;
      }
      if (Array.isArray(v) && (v[0] === 'subscribe' || v[0] === 'unsubscribe')) continue;
      const p = this.pending.shift();
      if (!p) continue;
      clearTimeout(p.timer);
      if (v instanceof Error) p.reject(v); else p.resolve(v);
    }
  }

  private rawCommand(args: Array<string | number>): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) return reject(new Error('redis not connected'));
      const timer = this.commandTimeoutMs > 0
        ? setTimeout(() => {
          this.failAll(new Error(`redis command timeout: ${String(args[0])}`));
        }, this.commandTimeoutMs)
        : (undefined as unknown as NodeJS.Timeout);
      timer.unref?.();
      this.pending.push({ resolve, reject, timer });
      this.socket.write(encodeCommand(args), (err) => { if (err) this.failAll(err); });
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

  /** Subscribe this connection (dedicated — no other commands after). */
  async subscribe(channel: string, onMessage: (channel: string, message: string) => void): Promise<void> {
    this.onMessage = onMessage;
    await this.connect();
    // SUBSCRIBE's ack frame is consumed in onData; fire and forget
    // the write so the caller is not blocked on a reply that the
    // parser routes to the subscribe branch.
    this.socket?.write(encodeCommand(['SUBSCRIBE', channel]));
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error('redis client closed'));
  }
}
