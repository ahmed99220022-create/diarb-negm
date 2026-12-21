// Phase6 Team D — observability foundations (local/synthetic only).
// Everything new is OFF by default: no exporter, no paid monitoring,
// /metrics 404 unless flag+strong token, traceparent only when the
// tracing flag is on. Session cap/idle policy is untouched here.
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  clearGaugeProvidersForTest,
  collectGauges,
  formatTraceparent,
  latencyPercentile,
  logSafePath,
  metricsAccessAllowed,
  observabilityMiddleware,
  observabilitySnapshot,
  parseTraceparent,
  recordLatencyForTest,
  redactForLog,
  redactLogString,
  registerGaugeProvider,
  renderPrometheusMetrics,
  resetObservabilityForTest,
  structuredLogLine,
} from './observability';
import { InProcessQueue } from './scale/queue';
import { HealthController } from './app.module';
import { assertProductionConfig } from './prod-env';

const repoRoot = join(__dirname, '..', '..');

describe('phase6 observability: redaction', () => {
  it('scrubs connection strings, bearer/JWT, kv secrets, query secrets', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart';
    const out = redactLogString(
      `connect postgres://user:s3cr3tpass@db.example.com:5432/app failed ` +
        `Authorization: Bearer ${jwt} password=hunter2 ` +
        `https://x.example/cb?token=abc123&ok=1 otp: 445566`,
    );
    for (const leak of ['s3cr3tpass', 'hunter2', 'abc123', '445566', jwt]) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('[redacted]');
  });

  it('scrubs emails and Egyptian mobiles, bounds length', () => {
    const out = redactLogString(
      'user ahmed.test@example.com phone +201012345678 / 01012345678',
    );
    expect(out).not.toContain('ahmed.test@example.com');
    expect(out).not.toContain('01012345678');
    expect(redactLogString('x'.repeat(5000)).length).toBeLessThan(600);
    expect(redactLogString('x'.repeat(5000), 4000).length).toBeLessThan(4100);
  });

  it('deep-redacts sensitive keys, keeps counts, bounds depth/keys', () => {
    const out = redactForLog({
      requests: 42,
      password: 'p',
      nested: { apiKey: 'k', ok: true },
      list: [{ token: 't', n: 1 }],
      deep: { a: { b: { c: { d: { e: 'too deep' } } } } },
    }) as {
      requests: number;
      password: string;
      nested: { apiKey: string; ok: boolean };
      list: Array<{ token: string }>;
    };
    expect(out.requests).toBe(42);
    expect(out.password).toBe('[redacted]');
    expect(out.nested.apiKey).toBe('[redacted]');
    expect(out.nested.ok).toBe(true);
    expect(out.list[0].token).toBe('[redacted]');
    expect(JSON.stringify(out)).not.toContain('too deep');
  });

  it('logSafePath strips query and collapses id segments', () => {
    expect(logSafePath('/orders/1234567?token=secret')).toBe('/orders/:id');
    expect(
      logSafePath('/users/550e8400-e29b-41d4-a716-446655440000/profile'),
    ).toBe('/users/:id/profile');
    expect(logSafePath('/vendors')).toBe('/vendors');
  });

  it('structuredLogLine is one JSON line, redacted, event sanitised', () => {
    const line = structuredLogLine('warn', 'http.slow_request', {
      ms: 2500,
      secret: 'nope',
      note: 'mail a@b.example.com',
    });
    expect(line).not.toContain('\n');
    const parsed = JSON.parse(line) as { secret: string };
    expect(parsed).toMatchObject({
      level: 'warn',
      event: 'http.slow_request',
      ms: 2500,
    });
    expect(parsed.secret).toBe('[redacted]');
    expect(line).not.toContain('a@b.example.com');
    expect(
      (
        JSON.parse(structuredLogLine('info', 'bad event\nforged')) as {
          event: string;
        }
      ).event,
    ).toBe('unknown_event');
  });
});

describe('phase6 observability: latency histogram + snapshot', () => {
  beforeEach(() => resetObservabilityForTest());

  it('buckets, percentiles and error rate are honest', () => {
    for (let i = 0; i < 90; i++) recordLatencyForTest(40);
    for (let i = 0; i < 10; i++) recordLatencyForTest(3000);
    expect(latencyPercentile(50)).toBe(50);
    expect(latencyPercentile(95)).toBe(5000);
    const snap = observabilitySnapshot();
    expect(snap.latency.count).toBe(100);
    expect(snap.latency.maxMs).toBe(3000);
    expect(snap.latency.bucketCounts.reduce((a, b) => a + b, 0)).toBe(100);
    expect(snap.errorRate5xx).toBe(0);
  });

  it('empty histogram reports null percentiles, not fake zeros', () => {
    expect(latencyPercentile(95)).toBeNull();
    expect(observabilitySnapshot().latency.p95Ms).toBeNull();
  });
});

describe('phase6 observability: tracing hook OFF by default', () => {
  const OLD = process.env.OBSERVABILITY_TRACING_ENABLED;
  afterEach(() => {
    if (OLD === undefined) delete process.env.OBSERVABILITY_TRACING_ENABLED;
    else process.env.OBSERVABILITY_TRACING_ENABLED = OLD;
  });

  function run(headers: Record<string, string>) {
    const req: {
      headers: Record<string, string>;
      method: string;
      url: string;
      path: string;
      traceContext?: { traceId: string; spanId: string; sampled: boolean };
    } = {
      headers,
      method: 'GET',
      url: '/vendors',
      path: '/vendors',
    };
    const res = new EventEmitter() as EventEmitter & {
      statusCode: number;
      headers: Record<string, string>;
      setHeader: (k: string, v: string) => void;
    };
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = (k: string, v: string) => {
      res.headers[k] = v;
    };
    observabilityMiddleware()(req, res, () => undefined);
    res.emit('finish');
    return { req, res };
  }

  it('strict traceparent parse (rejects zero ids, bad version, junk)', () => {
    const ok = parseTraceparent(
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    );
    expect(ok).toMatchObject({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      sampled: true,
    });
    expect(formatTraceparent(ok!)).toBe(
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    );
    expect(
      parseTraceparent(
        '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      ),
    ).toBeNull();
    expect(
      parseTraceparent(
        'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      ),
    ).toBeNull();
    expect(parseTraceparent('not-a-traceparent')).toBeNull();
    expect(parseTraceparent(undefined)).toBeNull();
  });

  it('flag off: no traceparent header/context (byte-identical behaviour)', () => {
    delete process.env.OBSERVABILITY_TRACING_ENABLED;
    const { req, res } = run({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    expect(res.headers.traceparent).toBeUndefined();
    expect(req.traceContext).toBeUndefined();
    expect(res.headers['X-Request-Id']).toBeTruthy();
  });

  it('flag on: propagates trace id with a fresh span id', () => {
    process.env.OBSERVABILITY_TRACING_ENABLED = 'true';
    const { req, res } = run({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    expect(req.traceContext?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(req.traceContext?.spanId).not.toBe('00f067aa0ba902b7');
    expect(res.headers.traceparent).toMatch(
      /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/,
    );
    // Junk inbound is never echoed; a fresh trace is minted instead.
    const junk = run({ traceparent: 'evil\nheader' });
    expect(junk.res.headers.traceparent).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/,
    );
  });
});

describe('phase6 observability: gauges + prometheus + /metrics gate', () => {
  beforeEach(() => {
    resetObservabilityForTest();
    clearGaugeProvidersForTest();
  });
  afterEach(() => clearGaugeProvidersForTest());

  it('collectGauges isolates throwing/slow/invalid providers', async () => {
    registerGaugeProvider('db_pool', () => ({
      total: 10,
      idle: 7,
      waiting: 0,
      max: 10,
    }));
    registerGaugeProvider('broken', () => {
      throw new Error('boom postgres://u:p@h/db');
    });
    registerGaugeProvider(
      'slow',
      () =>
        new Promise((r) => {
          const t = setTimeout(() => r({ x: 1 }), 5000);
          t.unref?.();
        }),
    );
    registerGaugeProvider('dirty', () => ({
      'bad name!': 1,
      ok: Number.NaN,
      fine: 3,
    }));
    const gauges = await collectGauges(100);
    expect(gauges.db_pool).toEqual({ total: 10, idle: 7, waiting: 0, max: 10 });
    expect(gauges.broken).toEqual({});
    expect(gauges.slow).toEqual({});
    expect(gauges.dirty).toEqual({ ok: null, fine: 3 });
  });

  it('prometheus render: contract names, null gauges omitted not zeroed', () => {
    recordLatencyForTest(120);
    const text = renderPrometheusMetrics(observabilitySnapshot(), {
      db_pool: { total: 10, waiting: null },
      sse: { active_connections: 5 },
      backup: { enabled: 0, last_ready_age_seconds: null },
    });
    expect(text).toContain('diarb_http_requests_total{class="2xx"}');
    expect(text).toContain(
      'diarb_http_request_duration_ms_bucket{le="+Inf"} 1',
    );
    expect(text).toContain('diarb_db_pool_total 10');
    expect(text).not.toContain('diarb_db_pool_waiting');
    expect(text).toContain('diarb_sse_active_connections 5');
    expect(text).toContain('diarb_backup_enabled 0');
    expect(text).not.toContain('last_ready_age_seconds');
    expect(text).not.toMatch(/password|secret|token=/i);
  });

  it('metricsAccessAllowed fails closed in every non-configured case', () => {
    const token = 't'.repeat(40);
    expect(metricsAccessAllowed({}, token)).toBe(false); // flag off
    expect(
      metricsAccessAllowed({ OBSERVABILITY_METRICS_ENABLED: 'true' }, token),
    ).toBe(false); // no token cfg
    expect(
      metricsAccessAllowed(
        {
          OBSERVABILITY_METRICS_ENABLED: 'true',
          OBSERVABILITY_METRICS_TOKEN: 'short',
        },
        'short',
      ),
    ).toBe(false); // weak token
    expect(
      metricsAccessAllowed(
        {
          OBSERVABILITY_METRICS_ENABLED: 'true',
          OBSERVABILITY_METRICS_TOKEN: token,
        },
        'wrong'.repeat(8),
      ),
    ).toBe(false);
    expect(
      metricsAccessAllowed(
        {
          OBSERVABILITY_METRICS_ENABLED: 'true',
          OBSERVABILITY_METRICS_TOKEN: token,
        },
        undefined,
      ),
    ).toBe(false);
    expect(
      metricsAccessAllowed(
        {
          OBSERVABILITY_METRICS_ENABLED: 'true',
          OBSERVABILITY_METRICS_TOKEN: token,
        },
        token,
      ),
    ).toBe(true);
  });

  it('HealthController /metrics 404s by default, serves only flag+token', async () => {
    const ctl = new HealthController(undefined);
    const OLD_E = process.env.OBSERVABILITY_METRICS_ENABLED;
    const OLD_T = process.env.OBSERVABILITY_METRICS_TOKEN;
    try {
      delete process.env.OBSERVABILITY_METRICS_ENABLED;
      delete process.env.OBSERVABILITY_METRICS_TOKEN;
      await expect(ctl.metrics(undefined)).rejects.toMatchObject({
        status: 404,
      });
      process.env.OBSERVABILITY_METRICS_ENABLED = 'true';
      process.env.OBSERVABILITY_METRICS_TOKEN = 'm'.repeat(40);
      await expect(ctl.metrics('nope')).rejects.toMatchObject({ status: 404 });
      const body = await ctl.metrics('m'.repeat(40));
      expect(body).toContain('diarb_http_requests_total');
    } finally {
      if (OLD_E === undefined) delete process.env.OBSERVABILITY_METRICS_ENABLED;
      else process.env.OBSERVABILITY_METRICS_ENABLED = OLD_E;
      if (OLD_T === undefined) delete process.env.OBSERVABILITY_METRICS_TOKEN;
      else process.env.OBSERVABILITY_METRICS_TOKEN = OLD_T;
    }
  });

  it('InProcessQueue metricsSnapshot counts pending/running/dead', async () => {
    const q = new InProcessQueue(1, 10, 60_000, 1);
    q.register('ok', () => Promise.resolve(undefined));
    expect(q.metricsSnapshot()).toEqual({
      pending: 0,
      running: 0,
      dead_letters: 0,
    });
    await q.enqueue('missing-handler', { secret: 'payload-never-in-metrics' });
    await q.drain();
    const snap = q.metricsSnapshot();
    expect(snap.dead_letters).toBe(1);
    expect(JSON.stringify(snap)).not.toContain('payload-never-in-metrics');
  });
});

describe('phase6 observability: prod gate for /metrics flag', () => {
  const validProd = {
    NODE_ENV: 'production',
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
    JWT_SECRET: 'synthetic-test-secret-at-least-32-chars-long',
    DATABASE_URL: 'postgres://synthetic:synthetic@db.example.com:5432/app',
    GMAIL_CLIENT_ID: 'a',
    GMAIL_CLIENT_SECRET: 'b',
    GMAIL_REFRESH_TOKEN: 'c',
  };
  it('flag off = no requirement; flag on + weak token refuses prod boot', () => {
    expect(() => assertProductionConfig(validProd as never)).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...validProd,
        OBSERVABILITY_METRICS_ENABLED: 'true',
      }),
    ).toThrow(/OBSERVABILITY_METRICS_TOKEN/);
    expect(() =>
      assertProductionConfig({
        ...validProd,
        OBSERVABILITY_METRICS_ENABLED: 'true',
        OBSERVABILITY_METRICS_TOKEN: 'x'.repeat(40),
      }),
    ).not.toThrow();
  });
});

describe('phase6 observability: config-as-code stays in sync + OFF', () => {
  it('alert rules + dashboard reference only emitted metric names', () => {
    const alerts = readFileSync(
      join(repoRoot, 'infra/observability/alerts.yml'),
      'utf8',
    );
    const dashboard = readFileSync(
      join(repoRoot, 'infra/observability/dashboard.json'),
      'utf8',
    );
    const quota = readFileSync(
      join(repoRoot, 'infra/observability/quota-cost.json'),
      'utf8',
    );
    const emitted = renderPrometheusMetrics(observabilitySnapshot(), {
      db_pool: { total: 1, idle: 1, waiting: 0, max: 10 },
      sse: {
        active_connections: 0,
        max_connections: 5000,
        connected_users: 0,
        shed_total: 0,
        evicted_total: 0,
        peak_connections: 0,
      },
      queue: { enabled: 0, pending: 0, running: 0, dead_letters: 0 },
      backup: {
        enabled: 0,
        last_ready_age_seconds: 1,
        failed_last_24h: 0,
        running: 0,
      },
    });
    const emittedNames = new Set(
      [...emitted.matchAll(/^(diarb_[a-z0-9_]+)/gm)].map((m) => m[1]),
    );
    for (const doc of [alerts, dashboard]) {
      for (const m of doc.matchAll(/diarb_[a-z0-9_]+/g)) {
        // histogram base name appears via _bucket/_sum/_count samples
        const base = m[0].replace(/_(bucket|sum|count)$/, '');
        expect(
          emittedNames.has(m[0]) ||
            [...emittedNames].some((n) => n.startsWith(base)),
        ).toBe(true);
      }
    }
    const quotaJson = JSON.parse(quota) as { activated: boolean };
    expect(quotaJson.activated).toBe(false);
    expect((JSON.parse(dashboard) as { activated: boolean }).activated).toBe(
      false,
    );
    expect(alerts).toContain('NOT ACTIVATED');
  });

  it('no paid/external exporter dependency was added', () => {
    const pkg = JSON.parse(
      readFileSync(join(repoRoot, 'backend/package.json'), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    for (const banned of [
      'prom-client',
      '@opentelemetry/api',
      '@sentry/node',
      'pino',
      'winston',
    ]) {
      expect(deps).not.toContain(banned);
    }
  });
});
