// اختبارات وحدة — دوال الاستضافة النقية (بلا Nest وبلا DB).
import {
  HOSTING_CREDIT_LIMIT_USD,
  HOSTING_PROVIDERS,
  isKnownHostingProvider,
  estimateHostingUsage,
  railwayUsageToUsd,
  normalizeBackendBaseUrl,
  healthCheckUrl,
  resetHostingMetricsForTests,
} from './hosting-metrics';

describe('hosting — estimate from backend counters', () => {
  it('zero requests in the period means zero usage', () => {
    const est = estimateHostingUsage(new Date('2026-12-08T12:00:00Z'), 0);
    expect(est.usedUsd).toBe(0);
    expect(est.remainingUsd).toBe(HOSTING_CREDIT_LIMIT_USD);
    expect(est.percentUsed).toBe(0);
    expect(est.projectedExhaustionDate).toBeNull();
  });

  it('awake minutes are capped by elapsed minutes and by the $5 month ceiling', () => {
    // 100,000 requests × 10 min = 1,000,000 awake minutes, but only
    // ~11,000 minutes elapsed by Dec 8 noon — and the month ceiling is $5.
    const est = estimateHostingUsage(new Date('2026-12-08T12:00:00Z'), 100000);
    expect(est.usedUsd).toBeLessThanOrEqual(5);
    expect(est.percentUsed).toBeLessThanOrEqual(100);
    expect(est.remainingUsd).toBeGreaterThanOrEqual(0);
  });

  it('1000 requests by Dec 8 noon cost ~$1.16 and project a date', () => {
    // Elapsed ≈ 7.5 days = 10,800 min; awake = 10,000 min.
    // used = 10,000/43,200 × 5 ≈ $1.16; burn ≈ $0.15/day.
    const est = estimateHostingUsage(new Date('2026-12-08T12:00:00Z'), 1000);
    expect(est.usedUsd).toBeGreaterThan(0.5);
    expect(est.usedUsd).toBeLessThan(2);
    expect(est.dailyBurnUsd).toBeGreaterThan(0);
    expect(est.projectedExhaustionDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('exhausted credit has zero remaining and no projection', () => {
    // Dec 31 noon: elapsed 43,920 min > 43,200 min in a month, so a
    // huge request count exhausts the $5 ceiling.
    const est = estimateHostingUsage(new Date('2026-12-31T12:00:00Z'), 100000);
    expect(est.remainingUsd).toBe(0);
    expect(est.percentUsed).toBe(100);
    expect(est.projectedExhaustionDate).toBeNull();
  });
});

describe('hosting — Railway usage to USD', () => {
  it('converts the four measurements at list prices', () => {
    // 43,200 vCPU-min = 1 vCPU-month = $20; 43,200 GB-min = $10;
    // 10 GB egress = $0.50; 43,200 GB-min disk = $0.15.
    const out = railwayUsageToUsd({
      measurements: [
        { measurement: 'CPU_USAGE', value: 43200 },
        { measurement: 'MEMORY_USAGE_GB', value: 43200 },
        { measurement: 'NETWORK_TX_GB', value: 10 },
        { measurement: 'DISK_USAGE_GB', value: 43200 },
      ],
    });
    expect(out).not.toBeNull();
    expect(out!.usedUsd).toBeCloseTo(30.65, 2);
    expect(out!.breakdownUsd).toEqual({
      cpu: 20,
      memory: 10,
      egress: 0.5,
      disk: 0.15,
    });
  });

  it('accepts the flat-field shape too', () => {
    const out = railwayUsageToUsd({
      cpuUsage: 4320,
      memoryUsageGb: 0,
      networkTxGb: 0,
      diskUsageGb: 0,
    });
    expect(out).not.toBeNull();
    expect(out!.usedUsd).toBeCloseTo(2, 2);
  });

  it('returns null for anything unparseable (caller falls back to estimate)', () => {
    expect(railwayUsageToUsd(null)).toBeNull();
    expect(railwayUsageToUsd({})).toBeNull();
    expect(
      railwayUsageToUsd({
        measurements: [{ measurement: 'UNKNOWN', value: 5 }],
      }),
    ).toBeNull();
    expect(railwayUsageToUsd({ measurements: 'nope' })).toBeNull();
  });
});

describe('hosting — provider list', () => {
  it('knows railway, render and zeabur — and nothing else', () => {
    expect(HOSTING_PROVIDERS.map((p) => p.id)).toEqual([
      'railway',
      'render',
      'zeabur',
    ]);
    expect(isKnownHostingProvider('railway')).toBe(true);
    expect(isKnownHostingProvider('render')).toBe(true);
    expect(isKnownHostingProvider('fly.io')).toBe(false);
    expect(isKnownHostingProvider(undefined)).toBe(false);
  });
});

describe('hosting — new-backend URL validation', () => {
  it('accepts a clean public https URL and strips the trailing slash', () => {
    expect(normalizeBackendBaseUrl('https://myapp.up.railway.app/')).toBe(
      'https://myapp.up.railway.app',
    );
    expect(normalizeBackendBaseUrl('http://api.example.com')).toBe(
      'http://api.example.com',
    );
  });

  it('rejects paths, queries, credentials and non-http(s)', () => {
    expect(normalizeBackendBaseUrl('https://api.example.com/v1')).toBeNull();
    expect(normalizeBackendBaseUrl('https://api.example.com/?x=1')).toBeNull();
    expect(
      normalizeBackendBaseUrl('https://user:pass@api.example.com'),
    ).toBeNull();
    expect(normalizeBackendBaseUrl('ftp://api.example.com')).toBeNull();
    expect(normalizeBackendBaseUrl('not a url')).toBeNull();
    expect(normalizeBackendBaseUrl('')).toBeNull();
    expect(normalizeBackendBaseUrl(undefined)).toBeNull();
  });

  it('rejects loopback unless LOCAL_DEV is true (tests only)', () => {
    const prev = process.env.LOCAL_DEV;
    delete process.env.LOCAL_DEV;
    expect(normalizeBackendBaseUrl('http://localhost:3000')).toBeNull();
    expect(normalizeBackendBaseUrl('http://127.0.0.1:3000')).toBeNull();
    process.env.LOCAL_DEV = 'true';
    expect(normalizeBackendBaseUrl('http://localhost:3000')).toBe(
      'http://localhost:3000',
    );
    if (prev === undefined) delete process.env.LOCAL_DEV;
    else process.env.LOCAL_DEV = prev;
  });

  // Gate 4085475 regression pin: NODE_ENV=test ALONE must not open
  // the loopback allowance — the explicit LOCAL_DEV=true opt-in is
  // required too (CI .github/ci/stack.sh sets both; an e2e harness
  // that sets only NODE_ENV=test gets the public-URL rejection by
  // design, fail closed). Production-like envs kill it entirely
  // (prod-env.spec.ts).
  it('NODE_ENV=test without LOCAL_DEV still rejects loopback (fail closed)', () => {
    const prevLocal = process.env.LOCAL_DEV;
    const prevNode = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'test';
      delete process.env.LOCAL_DEV;
      expect(normalizeBackendBaseUrl('http://127.0.0.1:3000')).toBeNull();
      expect(normalizeBackendBaseUrl('http://localhost:3000')).toBeNull();
      process.env.LOCAL_DEV = 'true';
      expect(normalizeBackendBaseUrl('http://127.0.0.1:3000')).toBe(
        'http://127.0.0.1:3000',
      );
      process.env.NODE_ENV = 'production';
      expect(normalizeBackendBaseUrl('http://127.0.0.1:3000')).toBeNull();
      expect(normalizeBackendBaseUrl('http://localhost:3000')).toBeNull();
    } finally {
      if (prevLocal === undefined) delete process.env.LOCAL_DEV;
      else process.env.LOCAL_DEV = prevLocal;
      if (prevNode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNode;
    }
  });

  it('healthCheckUrl appends /health', () => {
    expect(healthCheckUrl('https://api.example.com')).toBe(
      'https://api.example.com/health',
    );
  });

  it('resetHostingMetricsForTests exists and runs', () => {
    expect(() => resetHostingMetricsForTests()).not.toThrow();
  });
});
