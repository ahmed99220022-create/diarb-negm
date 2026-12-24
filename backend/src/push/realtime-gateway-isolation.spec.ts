// Realtime gateway scale design — executable isolation/reconnect
// evidence for docs/realtime-gateway-scale-design.md.
// Local only: in-process service + a fake RESP server on loopback.
// No Redis, no network beyond 127.0.0.1, every SCALE_* flag off
// unless a test says otherwise. Known gaps are it.todo(), never
// silently asserted as passing.
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vm from 'vm';
import { RealtimeService } from './push.module';
import { RedisEventBus, eventBusFromEnv, SSE_CHANNEL } from '../scale/pubsub';

describe('realtime isolation (flag-off, in-process)', () => {
  it('flag-off: no event bus is constructed from env', () => {
    const keys = ['SCALE_REDIS_ENABLED', 'SCALE_SSE_REDIS', 'REDIS_URL'];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) delete process.env[k];
    try {
      expect(eventBusFromEnv()).toBeNull();
      // Sub-flag alone (no master flag / no URL) must stay off too.
      process.env.SCALE_SSE_REDIS = 'true';
      expect(eventBusFromEnv()).toBeNull();
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('50 users connected: emit reaches only its owner, payload is signal-only', () => {
    const rt = new RealtimeService();
    const got = new Map<string, unknown[]>();
    const subs = Array.from({ length: 50 }, (_, i) => {
      const id = `user-${i}`;
      got.set(id, []);
      return rt.stream(id).subscribe((m) => {
        if (m.type === 'dn') got.get(id)!.push(m.data);
      });
    });
    expect(
      rt.emit('user-17', { kind: 'notification', tag: 'order-9', at: 123 }),
    ).toBe(1);
    for (const [id, events] of got) {
      if (id === 'user-17') {
        expect(events).toEqual([
          { kind: 'notification', tag: 'order-9', at: 123 },
        ]);
        // Signal-only discipline: exactly these keys, never text/PII.
        expect(Object.keys(events[0] as object).sort()).toEqual([
          'at',
          'kind',
          'tag',
        ]);
      } else {
        expect(events).toEqual([]);
      }
    }
    subs.forEach((s) => s.unsubscribe());
  });

  it('per-user cap eviction is isolated: A 6th stream evicts only A oldest', () => {
    const rt = new RealtimeService();
    let aOldestCompleted = false;
    let aOldestEvicted = false;
    let bCompleted = false;
    const aSubs = Array.from({ length: 5 }, (_, i) =>
      rt.stream('a').subscribe({
        next: (m) => {
          if (i === 0 && m.type === 'evicted') aOldestEvicted = true;
        },
        complete: () => {
          if (i === 0) aOldestCompleted = true;
        },
      }),
    );
    const bSub = rt.stream('b').subscribe({
      complete: () => {
        bCompleted = true;
      },
    });
    const aSixth = rt.stream('a').subscribe(() => {});
    // Regression: completing only the signal Subject left the
    // heartbeat merged in, so the evicted socket never closed.
    expect(aOldestEvicted).toBe(true);
    expect(aOldestCompleted).toBe(true);
    expect(bCompleted).toBe(false);
    expect(rt.connectionCount('a')).toBe(5);
    expect(rt.connectionCount('b')).toBe(1);
    aSubs.forEach((s) => s.unsubscribe());
    aSixth.unsubscribe();
    bSub.unsubscribe();
    expect(rt.connectionCount('a')).toBe(0);
    expect(rt.connectionCount('b')).toBe(0);
  });

  it('after unsubscribe: no delivery, emit reports 0, no leaked stream', () => {
    const rt = new RealtimeService();
    const seen: unknown[] = [];
    const sub = rt.stream('u').subscribe((m) => {
      if (m.type === 'dn') seen.push(m.data);
    });
    sub.unsubscribe();
    expect(rt.emit('u', { kind: 'notification', at: 1 })).toBe(0);
    expect(seen).toEqual([]);
    expect(rt.connectionCount('u')).toBe(0);
  });

  it('heartbeat ping every 25s, stops on unsubscribe', () => {
    jest.useFakeTimers();
    try {
      const rt = new RealtimeService();
      const pings: unknown[] = [];
      const sub = rt.stream('u').subscribe((m) => {
        if (m.type === 'ping') pings.push(m.data);
      });
      // Initial ping on subscribe, then every 25s.
      expect(pings).toHaveLength(1);
      jest.advanceTimersByTime(24_999);
      expect(pings).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(pings).toHaveLength(2);
      sub.unsubscribe();
      jest.advanceTimersByTime(75_000);
      expect(pings).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

function respMessage(channel: string, payload: string): string {
  return `*3\r\n$7\r\nmessage\r\n$${Buffer.byteLength(channel)}\r\n${channel}\r\n$${Buffer.byteLength(payload)}\r\n${payload}\r\n`;
}

describe('realtime bus isolation (fake Redis on loopback)', () => {
  it('drops own-origin, malformed and shapeless frames; delivers valid remote event to owner only', async () => {
    const frames = [
      // Own echo: already delivered locally, must not double-deliver.
      JSON.stringify({
        userId: 'user-1',
        kind: 'notification',
        tag: 'echo',
        at: Date.now(),
        origin: 'self',
      }),
      'not-json{',
      JSON.stringify({ kind: 'notification', at: Date.now(), origin: 'other' }), // no userId
      JSON.stringify({
        userId: 'user-2',
        kind: 'notification',
        tag: 'theirs',
        at: Date.now() - 3,
        origin: 'other',
      }),
      JSON.stringify({
        userId: 'user-1',
        kind: 'notification',
        tag: 'order-1',
        at: Date.now() - 4,
        origin: 'other',
      }),
    ];
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        if (!chunk.toString('utf8').includes('SUBSCRIBE')) return;
        socket.write(
          `*3\r\n$9\r\nsubscribe\r\n$${SSE_CHANNEL.length}\r\n${SSE_CHANNEL}\r\n:1\r\n`,
        );
        for (const f of frames) socket.write(respMessage(SSE_CHANNEL, f));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const rt = new RealtimeService();
    const bus = new RedisEventBus(`redis://127.0.0.1:${port}`, 'self');
    const mine: unknown[] = [];
    const theirs: unknown[] = [];
    const subMine = rt.stream('user-1').subscribe((m) => {
      if (m.type === 'dn') mine.push(m.data);
    });
    const subTheirs = rt.stream('user-2').subscribe((m) => {
      if (m.type === 'dn') theirs.push(m.data);
    });
    try {
      rt.attachBus(bus);
      await new Promise((r) => setTimeout(r, 150));
      expect(mine).toMatchObject([{ kind: 'notification', tag: 'order-1' }]);
      expect(theirs).toMatchObject([{ kind: 'notification', tag: 'theirs' }]);
    } finally {
      subMine.unsubscribe();
      subTheirs.unsubscribe();
      bus.close();
      server.close();
    }
  });
});

// Former design gaps (docs/realtime-gateway-scale-design.md §7),
// now executable: each todo was replaced by a real test in the
// change that implemented (or proved) it.
describe('realtime gateway gaps — implemented', () => {
  it('client reconnect backoff uses full jitter and reconnect resyncs immediately', async () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'frontend', 'index.html'),
      'utf-8',
    );
    const start = html.indexOf('var __dnRt =');
    const end = html.indexOf('try{\n/* فحص محلي رخيص', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const timers: Array<{ fn: () => void; ms: number }> = [];
    let refreshes = 0;
    let fetches = 0;
    const sb: Record<string, unknown> = {
      console,
      Promise,
      Date,
      Math: {
        min: Math.min,
        max: Math.max,
        floor: Math.floor,
        random: () => 0.5,
      },
      TextDecoder,
      AbortController,
      API_BASE: 'http://x',
      document: { hidden: false },
      window: {},
      getToken: () => 'tok',
      dnApiHeaders: (_tok: string, extra: Record<string, string>) => extra,
      w4IsAuthed: () => true,
      w4SyncNotifs: () => {
        refreshes += 1;
        return Promise.resolve();
      },
      setTimeout: (fn: () => void, ms: number) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      fetch: () => {
        fetches += 1;
        if (fetches === 1) return Promise.reject(new Error('down'));
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: { get: () => null },
          body: {
            getReader: () => ({
              read: () => new Promise(() => undefined),
            }),
          },
        });
      },
    };
    vm.createContext(sb);
    vm.runInContext(html.slice(start, end), sb);
    const connect = sb.dnRtConnect as () => void;
    connect();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // Full jitter: wait is uniform in [0, backoff=2000], here 0.5*2000.
    expect(timers.map((t) => t.ms)).toContain(1000);
    timers.find((t) => t.ms === 1000)!.fn();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // Reconnect success resyncs immediately, no poll wait.
    expect(refreshes).toBeGreaterThan(0);
  });

  it('Redis subscriber resubscribes after socket drop', async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('data', (chunk) => {
        if (!chunk.toString('utf8').includes('SUBSCRIBE')) return;
        socket.write(
          `*3\r\n$9\r\nsubscribe\r\n$${SSE_CHANNEL.length}\r\n${SSE_CHANNEL}\r\n:1\r\n`,
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const bus = new RedisEventBus(
      `redis://127.0.0.1:${port}`,
      'self',
      SSE_CHANNEL,
      20,
    );
    const got: unknown[] = [];
    try {
      await bus.subscribe((e) => got.push(e));
      await new Promise((r) => setTimeout(r, 50));
      for (const s of sockets) s.destroy();
      await new Promise((r) => setTimeout(r, 200));
      for (const s of sockets)
        s.write(
          respMessage(
            SSE_CHANNEL,
            JSON.stringify({
              userId: 'u1',
              kind: 'notification',
              at: Date.now(),
              origin: 'other',
            }),
          ),
        );
      await new Promise((r) => setTimeout(r, 100));
      expect(got).toHaveLength(1);
    } finally {
      bus.close();
      for (const s of sockets) s.destroy();
      server.close();
    }
  });

  it('per-class admission quotas: customer flood cannot starve vendor/owner', () => {
    const prev = process.env.REALTIME_SSE_MAX_CONNECTIONS;
    process.env.REALTIME_SSE_MAX_CONNECTIONS = '10';
    try {
      const rt = new RealtimeService();
      const subs: Array<{ unsubscribe: () => void }> = [];
      for (let i = 0; i < 6; i++)
        subs.push(
          rt
            .stream(`c${i}`, { admissionClass: 'customer' })
            .subscribe(() => {}),
        );
      expect(() => rt.stream('c6', { admissionClass: 'customer' })).toThrow(
        /capacity/,
      );
      // Reserved bulkheads still admit other classes.
      subs.push(
        rt.stream('v1', { admissionClass: 'vendor' }).subscribe(() => {}),
      );
      subs.push(
        rt.stream('o1', { admissionClass: 'owner' }).subscribe(() => {}),
      );
      subs.forEach((s) => s.unsubscribe());
    } finally {
      if (prev === undefined) delete process.env.REALTIME_SSE_MAX_CONNECTIONS;
      else process.env.REALTIME_SSE_MAX_CONNECTIONS = prev;
    }
  });

  it('slow consumer byte cap with coalesce/drop closes stalled tab', () => {
    const rt = new RealtimeService();
    let completed = false;
    const sub = rt
      .stream('u', { sink: { writableLength: 10_000_000 } })
      .subscribe({
        complete: () => {
          completed = true;
        },
      });
    rt.emit('u', { kind: 'notification', at: 1 });
    expect(completed).toBe(true);
    expect(rt.connectionCount('u')).toBe(0);
    sub.unsubscribe();
  });

  it('server honours Retry-After during reconnect storm (jittered 15-30s)', () => {
    const prev = process.env.REALTIME_SSE_MAX_CONNECTIONS;
    process.env.REALTIME_SSE_MAX_CONNECTIONS = '1';
    try {
      const rt = new RealtimeService();
      const sub = rt.stream('a').subscribe(() => {});
      try {
        rt.stream('b');
        throw new Error('should shed');
      } catch (e) {
        const retry = (e as { retryAfterSeconds?: number }).retryAfterSeconds;
        expect(retry).toBeGreaterThanOrEqual(15);
        expect(retry).toBeLessThanOrEqual(30);
      }
      sub.unsubscribe();
    } finally {
      if (prev === undefined) delete process.env.REALTIME_SSE_MAX_CONNECTIONS;
      else process.env.REALTIME_SSE_MAX_CONNECTIONS = prev;
    }
  });

  it('graceful drain: stop accepting, close sockets with draining, then exit-ready', () => {
    const rt = new RealtimeService();
    const events: unknown[] = [];
    let completed = false;
    const sub = rt.stream('u').subscribe({
      next: (m) => events.push(m),
      complete: () => {
        completed = true;
      },
    });
    const closed = rt.beginDrain();
    expect(closed).toBe(1);
    expect(completed).toBe(true);
    const evicted = events.find(
      (e): e is { type: string; data: { reason: string } } =>
        typeof e === 'object' &&
        e !== null &&
        'type' in e &&
        e.type === 'evicted',
    );
    expect(evicted?.data.reason).toBe('draining');
    expect(() => rt.stream('u2')).toThrow(/capacity/);
    expect(rt.connectionCount('u')).toBe(0);
    sub.unsubscribe();
  });
});
