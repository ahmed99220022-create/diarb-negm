// Realtime gateway scale design — executable isolation/reconnect
// evidence for docs/realtime-gateway-scale-design.md.
// Local only: in-process service + a fake RESP server on loopback.
// No Redis, no network beyond 127.0.0.1, every SCALE_* flag off
// unless a test says otherwise. Known gaps are it.todo(), never
// silently asserted as passing.
import * as net from 'net';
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
      jest.advanceTimersByTime(24_999);
      expect(pings).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(pings).toHaveLength(1);
      sub.unsubscribe();
      jest.advanceTimersByTime(75_000);
      expect(pings).toHaveLength(1);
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
        at: 1,
        origin: 'self',
      }),
      'not-json{',
      JSON.stringify({ kind: 'notification', at: 2, origin: 'other' }), // no userId
      JSON.stringify({
        userId: 'user-2',
        kind: 'notification',
        tag: 'theirs',
        at: 3,
        origin: 'other',
      }),
      JSON.stringify({
        userId: 'user-1',
        kind: 'notification',
        tag: 'order-1',
        at: 4,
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
      expect(mine).toEqual([{ kind: 'notification', tag: 'order-1', at: 4 }]);
      expect(theirs).toEqual([{ kind: 'notification', tag: 'theirs', at: 3 }]);
    } finally {
      subMine.unsubscribe();
      subTheirs.unsubscribe();
      bus.close();
      server.close();
    }
  });
});

// Design gaps (docs/realtime-gateway-scale-design.md §7). Each todo
// becomes a real test in the same change that implements it; until
// then the gap is visible in every jest run instead of forgotten.
describe('realtime gateway gaps — NOT implemented yet', () => {
  it.todo(
    'client reconnect backoff uses full jitter (today: deterministic 2s→30s, storm-synchronised)',
  );
  it.todo(
    'reconnect triggers immediate resync refresh (today: missed signal waits for 2-4min poll)',
  );
  it.todo(
    'Redis subscriber resubscribes after socket drop (today: sub client dies silently, publish recovers)',
  );
  // DONE 2026-12-14 (realtime-revoke.spec.ts): logout / password
  // change / suspend close open streams — immediate closeUser
  // triggers + 15s batched DB revalidation + bus '__revoke'.
  // DONE 2026-12-14 D-2 (realtime-global-cap.spec.ts): global
  // per-process ceiling (REALTIME_SSE_MAX_CONNECTIONS, safe
  // default) sheds over-ceiling connects with 503 + jittered
  // Retry-After; per-user cap 5 + own-tab replacement preserved.
  it.todo(
    'per-class admission quotas (customer/vendor/courier/owner bulkheads)',
  );
  it.todo(
    'slow consumer byte cap with coalesce/drop (today: unbounded socket buffering)',
  );
  it.todo(
    'server honours Retry-After / admission token during reconnect storm',
  );
  it.todo(
    'graceful drain: stop accepting, migrate sockets, then exit (deploy under load)',
  );
});
