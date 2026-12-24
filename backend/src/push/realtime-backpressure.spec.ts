// Fix E (2026-12-15): SSE slow-consumer backpressure.
//
// Team E evidence FAIL: admission caps (global 5000 / per-user 5 /
// 503+Retry-After) bounded connection count only; emit was a
// synchronous subj.next() with no writableLength check, so a
// non-reading client under an event flood buffered unboundedly in
// the socket. Now: bounded coalescing queue per connection (128),
// writing pauses above half the per-connection buffered cap
// (default 256KiB, clamped, never unlimited), overflow drops are
// counted, and a consumer past the hard cap or queued past the
// grace window is closed ('evicted', tab parks, polling covers).
// Healthy consumers keep synchronous delivery.
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { RealtimeService, PushController, PushService } from './push.module';
import { JwtAuthGuard } from '../common';
import { LoggingExceptionFilter } from '../http-exception-filter';
import {
  REALTIME_SSE_QUEUE_MAX_EVENTS,
  REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT,
  REALTIME_SSE_MAX_BUFFERED_BYTES_MIN,
  REALTIME_SSE_MAX_BUFFERED_BYTES_MAX,
  resolveRealtimeSseMaxBufferedBytes,
} from './realtime-capacity';

const ENV_KEY = 'REALTIME_SSE_MAX_BUFFERED_BYTES';
function withBufferedCap(value: string | undefined): RealtimeService {
  const old = process.env[ENV_KEY];
  if (value === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = value;
  try {
    return new RealtimeService();
  } finally {
    if (old === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = old;
  }
}

describe('resolveRealtimeSseMaxBufferedBytes (env, bounded)', () => {
  it('unset/invalid => default; clamps to [min,max], never unlimited', () => {
    for (const env of [
      {},
      { [ENV_KEY]: '' },
      { [ENV_KEY]: 'abc' },
      { [ENV_KEY]: '0' },
      { [ENV_KEY]: '-5' },
    ]) {
      expect(resolveRealtimeSseMaxBufferedBytes(env)).toBe(
        REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT,
      );
    }
    expect(resolveRealtimeSseMaxBufferedBytes({ [ENV_KEY]: '1' })).toBe(
      REALTIME_SSE_MAX_BUFFERED_BYTES_MIN,
    );
    expect(resolveRealtimeSseMaxBufferedBytes({ [ENV_KEY]: '999999999' })).toBe(
      REALTIME_SSE_MAX_BUFFERED_BYTES_MAX,
    );
    expect(resolveRealtimeSseMaxBufferedBytes({ [ENV_KEY]: '65536' })).toBe(
      65536,
    );
  });
});

describe('slow-consumer bound (fake sink)', () => {
  it('sink past hard cap: closed as slow consumer, healthy client unaffected + synchronous', () => {
    const rt = withBufferedCap('16384');
    const slowSeen: string[] = [];
    const slowSub = rt
      .stream('slow', { sink: { writableLength: 100_000 } })
      .subscribe((m) =>
        slowSeen.push(
          `${m.type}:${(m.data as { reason?: string })?.reason ?? ''}`,
        ),
      );
    const healthySeen: string[] = [];
    const healthySub = rt
      .stream('healthy', { sink: { writableLength: 0 } })
      .subscribe((m) => {
        if (m.type === 'dn') healthySeen.push('dn');
      });

    expect(rt.emit('slow', { kind: 'notification', tag: 'x', at: 1 })).toBe(0);
    expect(rt.connectionCount('slow')).toBe(0);
    expect(slowSeen).toContain('evicted:slow-consumer');
    expect(rt.capacitySnapshot()).toMatchObject({
      slowConsumerClosedTotal: 1,
      activeConnections: 1,
    });

    // Healthy delivery is still synchronous (no queueing delay).
    expect(rt.emit('healthy', { kind: 'notification', tag: 'y', at: 2 })).toBe(
      1,
    );
    expect(healthySeen).toEqual(['dn']);
    slowSub.unsubscribe();
    healthySub.unsubscribe();
  });

  it('stalled sink: queue coalesces + caps at 128 under 5000-event flood, drops counted, drains later', () => {
    const rt = withBufferedCap('16384');
    const sink = { writableLength: 9000 }; // above high-water (8192), below hard cap
    const seen: string[] = [];
    const sub = rt.stream('slow', { sink }).subscribe((m) => {
      if (m.type === 'dn') seen.push(String((m.data as { tag?: string }).tag));
    });
    for (let i = 0; i < 5000; i++) {
      rt.emit('slow', { kind: 'notification', tag: `t-${i}`, at: i });
    }
    // Duplicates coalesce instead of growing the queue.
    for (let i = 0; i < 1000; i++) {
      rt.emit('slow', { kind: 'notification', tag: 't-0', at: i });
    }
    const snap = rt.capacitySnapshot();
    expect(snap.queuedEvents).toBeLessThanOrEqual(
      REALTIME_SSE_QUEUE_MAX_EVENTS,
    );
    // +1: the initial ping on subscribe also enters the bounded queue.
    expect(snap.droppedTotal).toBe(5001 - REALTIME_SSE_QUEUE_MAX_EVENTS);
    expect(seen).toHaveLength(0); // nothing written to a stalled socket
    expect(rt.connectionCount('slow')).toBe(1); // not yet past grace

    // Socket drains: next signal flushes the bounded queue.
    sink.writableLength = 0;
    rt.emit('slow', { kind: 'notification', tag: 't-0', at: 9999 });
    // Initial ping occupies one of the 128 queue slots.
    expect(seen).toHaveLength(REALTIME_SSE_QUEUE_MAX_EVENTS - 1);
    expect(rt.capacitySnapshot().queuedEvents).toBe(0);
    sub.unsubscribe();
  });

  it('queued past the grace window: closed as slow consumer', () => {
    jest.useFakeTimers();
    try {
      const rt = withBufferedCap('16384');
      const seen: string[] = [];
      const sub = rt
        .stream('slow', { sink: { writableLength: 9000 } })
        .subscribe((m) => seen.push(m.type as string));
      rt.emit('slow', { kind: 'notification', tag: 'x', at: 1 });
      expect(rt.connectionCount('slow')).toBe(1);
      jest.advanceTimersByTime(11_000);
      expect(rt.connectionCount('slow')).toBe(0);
      expect(seen).toContain('evicted');
      expect(rt.capacitySnapshot().slowConsumerClosedTotal).toBe(1);
      sub.unsubscribe();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('real HTTP: non-reading client under flood (loopback Nest app)', () => {
  it('slow consumer is shed with bounded queue; healthy client keeps receiving', async () => {
    const rt = withBufferedCap('16384');
    const moduleRef = await Test.createTestingModule({
      controllers: [PushController],
      providers: [
        { provide: PushService, useValue: {} },
        { provide: RealtimeService, useValue: rt },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          const req = ctx.switchToHttp().getRequest() as {
            user?: unknown;
            headers: Record<string, string>;
          };
          req.user = {
            id: req.headers['x-test-user'] ?? 'a',
            tv: 0,
            sid: null,
          };
          return true;
        },
      })
      .compile();
    const app = moduleRef.createNestApplication();
    app.useGlobalFilters(new LoggingExceptionFilter());
    await app.init();
    const server = app.getHttpServer() as http.Server;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const connect = (user: string) =>
      new Promise<{
        req: http.ClientRequest;
        res: http.IncomingMessage;
      }>((resolve, reject) => {
        const req = http.get({
          host: '127.0.0.1',
          port,
          path: '/push/events',
          headers: { 'x-test-user': user, accept: 'text/event-stream' },
        });
        req.on('response', (res) => resolve({ req, res }));
        req.on('error', reject);
      });
    const heapBefore = process.memoryUsage().heapUsed;
    let slow: Awaited<ReturnType<typeof connect>> | null = null;
    let healthy: Awaited<ReturnType<typeof connect>> | null = null;
    try {
      slow = await connect('slow');
      slow.res.pause(); // non-reading client: never drains its socket
      healthy = await connect('healthy');
      let healthyText = '';
      healthy.res.on('data', (c: Buffer) => {
        healthyText += c.toString();
      });
      expect(slow.res.statusCode).toBe(200);
      expect(healthy.res.statusCode).toBe(200);

      // Flood the slow consumer (long tags so socket buffers fill
      // on loopback) while the healthy client gets a steady signal.
      const pad = 'x'.repeat(180);
      let flooded = 0;
      while (
        flooded < 400_000 &&
        rt.connectionCount('slow') > 0 &&
        rt.capacitySnapshot().queuedEvents === 0
      ) {
        for (let i = 0; i < 2000; i++, flooded++) {
          rt.emit('slow', {
            kind: 'notification',
            tag: `${pad}-${flooded}`,
            at: flooded,
          });
        }
        rt.emit('healthy', {
          kind: 'notification',
          tag: `h-${flooded}`,
          at: flooded,
        });
        await new Promise((r) => setImmediate(r));
      }
      // Writing to the stalled socket paused: queue is bounded.
      expect(rt.capacitySnapshot().queuedEvents).toBeLessThanOrEqual(
        REALTIME_SSE_QUEUE_MAX_EVENTS,
      );

      // Past the grace window the slow consumer is closed; the
      // healthy client keeps receiving the whole time.
      const deadline = Date.now() + 20_000;
      while (rt.connectionCount('slow') > 0 && Date.now() < deadline) {
        rt.emit('healthy', {
          kind: 'notification',
          tag: 'h-alive',
          at: Date.now(),
        });
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(rt.connectionCount('slow')).toBe(0);
      expect(
        rt.capacitySnapshot().slowConsumerClosedTotal,
      ).toBeGreaterThanOrEqual(1);
      expect(rt.connectionCount('healthy')).toBe(1);

      rt.emit('healthy', {
        kind: 'notification',
        tag: 'final-check',
        at: Date.now(),
      });
      const waitDeadline = Date.now() + 5_000;
      while (
        !healthyText.includes('final-check') &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(healthyText).toContain('final-check');

      // Memory stayed bounded despite the flood (loose bound: the
      // queue/socket caps are the real proof, this catches a leak
      // of the flooded payloads themselves).
      const heapDeltaMb =
        (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
      expect(heapDeltaMb).toBeLessThan(128);
    } finally {
      slow?.req.destroy();
      healthy?.req.destroy();
      await app.close();
    }
  }, 90_000);
});
