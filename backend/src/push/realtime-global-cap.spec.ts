// D-2 (Phase 4): global per-process SSE connection ceiling + shed.
// Before this, only the per-user cap of 5 existed — N users x 5
// tabs could hold unbounded sockets/timers in the API process.
// Now: env-configurable ceiling (safe default, hard clamp),
// over-ceiling connects are shed BEFORE any stream is registered
// with 503 + jittered Retry-After, existing streams are untouched,
// a user already at 5 replacing their own oldest tab is still
// admitted (net-zero), and shed logging is throttled + PII-free.
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import request from 'supertest';
import { RealtimeService, PushController, PushService } from './push.module';
import { JwtAuthGuard } from '../common';
import {
  RealtimeCapacityError,
  REALTIME_SSE_MAX_CONNECTIONS_DEFAULT,
  REALTIME_SSE_MAX_CONNECTIONS_CEILING,
  REALTIME_SSE_RETRY_AFTER_MIN_SECONDS,
  REALTIME_SSE_RETRY_AFTER_MAX_SECONDS,
  resolveRealtimeSseMaxConnections,
} from './realtime-capacity';
import { LoggingExceptionFilter } from '../http-exception-filter';
import { assertProductionConfig } from '../prod-env';

const ENV_KEY = 'REALTIME_SSE_MAX_CONNECTIONS';
const OLD = process.env[ENV_KEY];
function withCap(value: string | undefined): RealtimeService {
  if (value === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = value;
  try {
    return new RealtimeService();
  } finally {
    if (OLD === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = OLD;
  }
}

describe('resolveRealtimeSseMaxConnections (env, safe default)', () => {
  it('unset/blank/invalid/non-positive => safe default, never unlimited', () => {
    for (const env of [
      {},
      { [ENV_KEY]: '' },
      { [ENV_KEY]: '  ' },
      { [ENV_KEY]: 'abc' },
      { [ENV_KEY]: '0' },
      { [ENV_KEY]: '-5' },
      { [ENV_KEY]: 'NaN' },
    ]) {
      expect(resolveRealtimeSseMaxConnections(env)).toBe(
        REALTIME_SSE_MAX_CONNECTIONS_DEFAULT,
      );
    }
    expect(REALTIME_SSE_MAX_CONNECTIONS_DEFAULT).toBeGreaterThan(0);
    expect(REALTIME_SSE_MAX_CONNECTIONS_DEFAULT).toBeLessThan(
      REALTIME_SSE_MAX_CONNECTIONS_CEILING,
    );
  });

  it('valid value honoured; huge/Infinity clamps to the hard ceiling', () => {
    expect(resolveRealtimeSseMaxConnections({ [ENV_KEY]: '250' })).toBe(250);
    expect(resolveRealtimeSseMaxConnections({ [ENV_KEY]: '999999999' })).toBe(
      REALTIME_SSE_MAX_CONNECTIONS_CEILING,
    );
    expect(resolveRealtimeSseMaxConnections({ [ENV_KEY]: '1e999' })).toBe(
      REALTIME_SSE_MAX_CONNECTIONS_CEILING,
    );
    expect(resolveRealtimeSseMaxConnections({ [ENV_KEY]: '12.9' })).toBe(12);
  });
});

describe('global SSE ceiling + shed', () => {
  it('over-ceiling connect is shed, existing streams unaffected, nothing registered for the shed user', () => {
    const rt = withCap('3');
    const seen: string[] = [];
    const classes = ['customer', 'vendor', 'courier'] as const;
    const subs = ['a', 'b', 'c'].map((u, i) =>
      rt.stream(u, { admissionClass: classes[i] }).subscribe((m) => {
        if (m.type === 'dn') seen.push(u);
      }),
    );
    let err: unknown;
    try {
      rt.stream('d-secret-user-id');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RealtimeCapacityError);
    const retry = (err as RealtimeCapacityError).retryAfterSeconds;
    expect(retry).toBeGreaterThanOrEqual(REALTIME_SSE_RETRY_AFTER_MIN_SECONDS);
    expect(retry).toBeLessThanOrEqual(REALTIME_SSE_RETRY_AFTER_MAX_SECONDS);
    expect(rt.connectionCount('d-secret-user-id')).toBe(0);
    // Existing streams still receive their signals.
    expect(rt.emit('b', { kind: 'notification', at: 1 })).toBe(1);
    expect(seen).toEqual(['b']);
    expect(rt.capacitySnapshot()).toMatchObject({
      activeConnections: 3,
      maxConnections: 3,
      connectedUsers: 3,
      admittedTotal: 3,
      shedTotal: 1,
      peakConnections: 3,
    });
    subs.forEach((s) => s.unsubscribe());
    expect(rt.capacitySnapshot().activeConnections).toBe(0);
    expect(rt.capacitySnapshot().connectedUsers).toBe(0);
  });

  it('a freed slot (unsubscribe or revocation close) admits the next connect', () => {
    const rt = withCap('2');
    const s1 = rt
      .stream('a', { admissionClass: 'customer' })
      .subscribe(() => {});
    const s2 = rt.stream('b', { admissionClass: 'vendor' }).subscribe(() => {});
    expect(() => rt.stream('c', { admissionClass: 'courier' })).toThrow(
      RealtimeCapacityError,
    );
    s1.unsubscribe();
    const s3 = rt
      .stream('c', { admissionClass: 'courier' })
      .subscribe(() => {});
    expect(() => rt.stream('d', { admissionClass: 'owner' })).toThrow(
      RealtimeCapacityError,
    );
    // Revocation path frees the slot too (closeUser, as logout does).
    expect(rt.closeUser('b', 'revoked')).toBe(1);
    const s4 = rt.stream('d', { admissionClass: 'owner' }).subscribe(() => {});
    expect(rt.capacitySnapshot()).toMatchObject({
      activeConnections: 2,
      admittedTotal: 4,
      shedTotal: 2,
    });
    [s2, s3, s4].forEach((s) => s.unsubscribe());
    expect(rt.capacitySnapshot().activeConnections).toBe(0);
  });

  it('per-user cap 5 preserved at the ceiling: own-tab replacement admitted (net-zero), other user shed', () => {
    const rt = withCap('5');
    let oldestEvicted = false;
    let oldestCompleted = false;
    const tabClasses = [
      'customer',
      'customer',
      'customer',
      'vendor',
      'courier',
    ] as const;
    const subs = Array.from({ length: 5 }, (_, i) =>
      rt.stream('a', { admissionClass: tabClasses[i] }).subscribe({
        next: (m) => {
          if (i === 0 && m.type === 'evicted') oldestEvicted = true;
        },
        complete: () => {
          if (i === 0) oldestCompleted = true;
        },
      }),
    );
    // Global ceiling is full, but A's 6th tab evicts A's oldest:
    // total stays 5, so it must not be shed.
    const sixth = rt
      .stream('a', { admissionClass: 'owner' })
      .subscribe(() => {});
    expect(oldestEvicted).toBe(true);
    expect(oldestCompleted).toBe(true);
    expect(rt.connectionCount('a')).toBe(5);
    expect(rt.capacitySnapshot()).toMatchObject({
      activeConnections: 5,
      evictedTotal: 1,
      shedTotal: 0,
    });
    expect(() => rt.stream('b')).toThrow(RealtimeCapacityError);
    subs.forEach((s) => s.unsubscribe());
    sixth.unsubscribe();
    expect(rt.capacitySnapshot().activeConnections).toBe(0);
  });

  it('heartbeat still flows for admitted streams while at the ceiling', () => {
    jest.useFakeTimers();
    try {
      const rt = withCap('1');
      const pings: unknown[] = [];
      const sub = rt.stream('a').subscribe((m) => {
        if (m.type === 'ping') pings.push(m.data);
      });
      expect(() => rt.stream('b')).toThrow(RealtimeCapacityError);
      jest.advanceTimersByTime(25_000);
      expect(pings).toHaveLength(2); // initial ping + 25s heartbeat
      sub.unsubscribe();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shed logging is throttled, aggregated and carries no user id (no PII)', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      const rt = withCap('1');
      const sub = rt.stream('owner-1').subscribe(() => {});
      for (let i = 0; i < 20; i++) {
        expect(() => rt.stream(`shed-user-${i}`)).toThrow(
          RealtimeCapacityError,
        );
      }
      // One aggregate line for the burst, not one per shed.
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('sse-capacity');
      expect(line).not.toContain('shed-user');
      expect(line).not.toContain('owner-1');
      expect(rt.capacitySnapshot().shedTotal).toBe(20);
      sub.unsubscribe();
    } finally {
      warn.mockRestore();
    }
  });

  it('default ceiling applies when env is unset', () => {
    const rt = withCap(undefined);
    expect(rt.capacitySnapshot().maxConnections).toBe(
      REALTIME_SSE_MAX_CONNECTIONS_DEFAULT,
    );
  });
});

describe('PushController shed response: 503 + Retry-After', () => {
  it('answers ServiceUnavailable with code + Retry-After header, admitted path unchanged', async () => {
    const rt = withCap('1');
    const ctrl = new PushController({} as never, rt);
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    };
    const ok = await ctrl.events({ id: 'a' } as never, res);
    const sub = ok.subscribe(() => {});
    let err: unknown;
    try {
      await ctrl.events({ id: 'b' } as never, res);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    const body = (err as ServiceUnavailableException).getResponse() as Record<
      string,
      unknown
    >;
    expect(body.code).toBe('sse-capacity');
    const retry = Number(headers['Retry-After']);
    expect(retry).toBeGreaterThanOrEqual(REALTIME_SSE_RETRY_AFTER_MIN_SECONDS);
    expect(retry).toBeLessThanOrEqual(REALTIME_SSE_RETRY_AFTER_MAX_SECONDS);
    expect(body.retryAfterSeconds).toBe(retry);
    sub.unsubscribe();
  });

  it('exception filter: shed 503 keeps Retry-After and is not stack-logged as a fault', () => {
    const filter = new LoggingExceptionFilter();
    const headers: Record<string, string> = {};
    let status = 0;
    let payload: Record<string, unknown> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      status: (s: number) => {
        status = s;
        return res;
      },
      json: (b: Record<string, unknown>) => {
        payload = b;
      },
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({ method: 'GET', path: '/push/events' }),
      }),
    } as never;
    const consoleErr = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      filter.catch(
        new ServiceUnavailableException({
          statusCode: 503,
          code: 'sse-capacity',
          message: 'مشغول',
          retryAfterSeconds: 21,
        }),
        host,
      );
    } finally {
      expect(consoleErr).not.toHaveBeenCalled();
      consoleErr.mockRestore();
    }
    expect(status).toBe(503);
    expect(headers['Retry-After']).toBe('21');
    expect(payload.code).toBe('sse-capacity');
  });
});

describe('real HTTP: held stream + shed connect (loopback Nest app)', () => {
  it('second connect over the ceiling gets 503 + Retry-After JSON, first stream stays open', async () => {
    const rt = withCap('1');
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
    // Hold one real SSE connection open.
    const held = http.get({
      host: '127.0.0.1',
      port,
      path: '/push/events',
      headers: { 'x-test-user': 'a', accept: 'text/event-stream' },
    });
    try {
      const heldRes = await new Promise<http.IncomingMessage>(
        (resolve, reject) => {
          held.on('response', resolve);
          held.on('error', reject);
        },
      );
      expect(heldRes.statusCode).toBe(200);
      expect(String(heldRes.headers['content-type'])).toContain(
        'text/event-stream',
      );
      const shed = await request(server)
        .get('/push/events')
        .set('x-test-user', 'b')
        .set('accept', 'text/event-stream');
      expect(shed.status).toBe(503);
      const retry = Number(shed.headers['retry-after']);
      expect(retry).toBeGreaterThanOrEqual(
        REALTIME_SSE_RETRY_AFTER_MIN_SECONDS,
      );
      expect(retry).toBeLessThanOrEqual(REALTIME_SSE_RETRY_AFTER_MAX_SECONDS);
      const shedBody = shed.body as {
        code: string;
        retryAfterSeconds: number;
      };
      expect(shedBody.code).toBe('sse-capacity');
      expect(shedBody.retryAfterSeconds).toBe(retry);
      // The held stream was not disturbed by the shed.
      expect(heldRes.destroyed).toBe(false);
      expect(rt.capacitySnapshot()).toMatchObject({
        activeConnections: 1,
        shedTotal: 1,
      });
    } finally {
      held.destroy();
      await app.close();
    }
  }, 30_000);
});

describe('production config gate for the SSE ceiling', () => {
  const valid = {
    NODE_ENV: 'production',
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
    JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
    DATABASE_URL: 'postgres://u:p@db.example.com:5432/app?sslmode=verify-full',
    GMAIL_CLIENT_ID: 'a',
    GMAIL_CLIENT_SECRET: 'b',
    GMAIL_REFRESH_TOKEN: 'c',
  };
  it('unset/blank/valid-at-ceiling accepted', () => {
    expect(() => assertProductionConfig(valid)).not.toThrow();
    expect(() =>
      assertProductionConfig({ ...valid, [ENV_KEY]: ' ' }),
    ).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...valid,
        [ENV_KEY]: String(REALTIME_SSE_MAX_CONNECTIONS_CEILING),
      }),
    ).not.toThrow();
  });
  it.each(['999999999', 'Infinity', '1e999', '0', '-1', '12.5', 'abc', 'off'])(
    'refuses %s in production (would disable/invalid the ceiling)',
    (v) => {
      expect(() => assertProductionConfig({ ...valid, [ENV_KEY]: v })).toThrow(
        new RegExp(ENV_KEY),
      );
    },
  );
});
