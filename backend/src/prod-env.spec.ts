// Final production gate regression tests (2026-12-13).
// Every env scenario x every gate that used to key off raw
// NODE_ENV / LOCAL_DEV: production-like (NODE_ENV=production OR
// any Railway marker) must behave as production everywhere, test
// affordances exist only in explicit local dev/test, and a bare
// NODE_ENV-unset boot fails closed.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JwtService } from '@nestjs/jwt';
import {
  RAILWAY_MARKERS,
  RENDER_MARKERS,
  isProductionLike,
  isLocalDevEnv,
  testAffordancesAllowed,
  assertProductionConfig,
} from './prod-env';
import {
  GLOBAL_RATE_LIMIT_IP_MAX,
  GLOBAL_RATE_LIMIT_USER_MAX,
} from './rate-limit-window';
import { resolveSynchronize } from './db-config';
import { allowedCorsOrigins } from './cors';
import { resolveTrustProxy } from './trust-proxy';
import { AuthController, AuthService } from './auth/auth.module';
import { MailerService } from './mail/mailer.service';
import { fetchReceiptPhotoBytes } from './receipt-antifraud';
import { normalizeBackendBaseUrl } from './hosting/hosting-metrics';

const OLD_ENV = { ...process.env };
function omitKeys<T extends Record<string, string>>(
  obj: T,
  keys: string[],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(obj).filter(([k]) => !keys.includes(k)),
  );
}
function setEnv(env: Record<string, string | undefined>) {
  for (const k of Object.keys(process.env)) {
    if (
      /^(NODE_ENV|LOCAL_DEV|RAILWAY_|ALLOW_LOOPBACK|MAIL_|GMAIL_|JWT_SECRET|DATABASE_URL|DB_|CORS_ORIGINS|SUPABASE_|WIPE_TEST)/.test(
        k,
      )
    ) {
      delete process.env[k];
    }
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) process.env[k] = v;
  }
}
afterEach(() => {
  process.env = { ...OLD_ENV };
});

const PROD_SCENARIOS: Array<[string, Record<string, string>]> = [
  ['NODE_ENV=production', { NODE_ENV: 'production' }],
  ['NODE_ENV=" Production " (case/space)', { NODE_ENV: ' Production ' }],
  ...RAILWAY_MARKERS.map((k): [string, Record<string, string>] => [
    `${k} alone (NODE_ENV unset)`,
    { [k]: 'x' },
  ]),
  // Phase8-C: Render is the documented fallback host — a Render
  // deploy that forgot NODE_ENV is production-like, never local.
  ...RENDER_MARKERS.map((k): [string, Record<string, string>] => [
    `${k} alone (NODE_ENV unset)`,
    { [k]: 'x' },
  ]),
  ['Render + LOCAL_DEV=true', { RENDER: 'true', LOCAL_DEV: 'true' }],
  ['Railway + NODE_ENV=test', { RAILWAY_DEPLOYMENT_ID: 'd', NODE_ENV: 'test' }],
  [
    'Railway + LOCAL_DEV=true',
    { RAILWAY_DEPLOYMENT_ID: 'd', LOCAL_DEV: 'true' },
  ],
  [
    'production + LOCAL_DEV=true',
    { NODE_ENV: 'production', LOCAL_DEV: 'true' },
  ],
];
const LOCAL_SCENARIOS: Array<[string, Record<string, string>]> = [
  ['NODE_ENV=test', { NODE_ENV: 'test' }],
  ['NODE_ENV=development', { NODE_ENV: 'development' }],
  ['LOCAL_DEV=true, NODE_ENV unset', { LOCAL_DEV: 'true' }],
];
const NEITHER_SCENARIOS: Array<[string, Record<string, string>]> = [
  ['bare boot (nothing set)', {}],
  ['NODE_ENV=staging', { NODE_ENV: 'staging' }],
  ['empty Railway marker', { RAILWAY_DEPLOYMENT_ID: '  ' }],
];

describe('prod-env classification', () => {
  it.each(PROD_SCENARIOS)(
    '%s is production-like, never local/test',
    (_n, env) => {
      expect(isProductionLike(env)).toBe(true);
      expect(isLocalDevEnv(env)).toBe(false);
      expect(testAffordancesAllowed(env)).toBe(false);
    },
  );
  it.each(LOCAL_SCENARIOS)(
    '%s is local dev with test affordances',
    (_n, env) => {
      expect(isProductionLike(env)).toBe(false);
      expect(isLocalDevEnv(env)).toBe(true);
      expect(testAffordancesAllowed(env)).toBe(true);
    },
  );
  it.each(NEITHER_SCENARIOS)(
    '%s is neither: no test affordances (fail closed)',
    (_n, env) => {
      expect(isProductionLike(env)).toBe(false);
      expect(isLocalDevEnv(env)).toBe(false);
      expect(testAffordancesAllowed(env)).toBe(false);
    },
  );
  it('RAILWAY_API_TOKEN alone is not a production marker (operator-set)', () => {
    expect(isProductionLike({ RAILWAY_API_TOKEN: 'x' })).toBe(false);
  });
});

describe('assertProductionConfig (fail closed on missing required config)', () => {
  const valid = {
    NODE_ENV: 'production',
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
    JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8oP4q',
    DATABASE_URL: 'postgresql://u:p@host:5432/db',
    GMAIL_CLIENT_ID: 'a',
    GMAIL_CLIENT_SECRET: 'b',
    GMAIL_REFRESH_TOKEN: 'c',
  };
  it('accepts a complete production config (Gmail transport)', () => {
    expect(() => assertProductionConfig(valid)).not.toThrow();
  });
  it('accepts SMTP transport + discrete DB config', () => {
    const rest = omitKeys(valid, [
      'DATABASE_URL',
      'GMAIL_CLIENT_ID',
      'GMAIL_CLIENT_SECRET',
      'GMAIL_REFRESH_TOKEN',
    ]);
    expect(() =>
      assertProductionConfig({
        ...rest,
        MAIL_HOST: 'smtp.example.com',
        DB_HOST: 'db',
        DB_USER: 'u',
        DB_PASSWORD: 'real-password',
        DB_NAME: 'app',
      }),
    ).not.toThrow();
  });
  it('is a no-op outside production-like envs, even with nothing set', () => {
    expect(() => assertProductionConfig({})).not.toThrow();
    expect(() => assertProductionConfig({ NODE_ENV: 'test' })).not.toThrow();
  });
  it.each([
    [
      'missing JWT_SECRET',
      { ...valid, JWT_SECRET: undefined },
      /JWT_SECRET is not set/,
    ],
    ['short JWT_SECRET', { ...valid, JWT_SECRET: 'short' }, /too short/],
    [
      'placeholder JWT_SECRET',
      { ...valid, JWT_SECRET: 'change-me-to-a-long-random-secret' },
      /placeholder/,
    ],
    [
      'missing DB config',
      { ...valid, DATABASE_URL: undefined },
      /DATABASE_URL is not set/,
    ],
    [
      'invalid DATABASE_URL',
      { ...valid, DATABASE_URL: 'mysql://h/db' },
      /not a valid postgres/,
    ],
    [
      'no mail transport',
      {
        ...valid,
        GMAIL_CLIENT_ID: undefined,
        GMAIL_CLIENT_SECRET: undefined,
        GMAIL_REFRESH_TOKEN: undefined,
      },
      /no mail transport/,
    ],
    [
      'partial Gmail trio',
      { ...valid, GMAIL_REFRESH_TOKEN: undefined },
      /partial Gmail/,
    ],
    [
      'partial Supabase pair',
      { ...valid, SUPABASE_URL: 'https://x.supabase.co' },
      /partial Supabase/,
    ],
    [
      'http CORS origin',
      { ...valid, CORS_ORIGINS: 'http://evil.example.com' },
      /CORS_ORIGINS/,
    ],
    ['LOCAL_DEV in prod', { ...valid, LOCAL_DEV: 'true' }, /LOCAL_DEV/],
    [
      'loopback switch in prod',
      { ...valid, ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1' },
      /ALLOW_LOOPBACK/,
    ],
    ['DB_LOGGING in prod', { ...valid, DB_LOGGING: 'true' }, /DB_LOGGING/],
    [
      'wipe pause in prod',
      { ...valid, WIPE_TEST_PAUSE_IN_TX_MS: '5000' },
      /WIPE_TEST_PAUSE/,
    ],
  ])('refuses boot: %s', (_n, env, re) => {
    expect(() => assertProductionConfig(env as never)).toThrow(re);
  });
  it('refuses the published dev DB password in discrete config', () => {
    const rest = omitKeys(valid, ['DATABASE_URL']);
    expect(() =>
      assertProductionConfig({
        ...rest,
        DB_HOST: 'db',
        DB_USER: 'u',
        DB_PASSWORD: 'diarbnegm_dev',
        DB_NAME: 'app',
      }),
    ).toThrow(/local-dev default/);
  });
  it('Railway markers alone trigger the gate (NODE_ENV forgotten)', () => {
    expect(() =>
      assertProductionConfig({ RAILWAY_DEPLOYMENT_ID: 'd' }),
    ).toThrow(/JWT_SECRET is not set/);
  });
  // Launch-gate audit: GLOBAL_RATE_LIMIT_IP/USER were uncapped and
  // not prod-forbidden — a test-harness value could disable the
  // global flood cap in production.
  it('accepts rate limits at/below the ceiling (and blank = defaults)', () => {
    expect(() =>
      assertProductionConfig({
        ...valid,
        GLOBAL_RATE_LIMIT_IP: String(GLOBAL_RATE_LIMIT_IP_MAX),
        GLOBAL_RATE_LIMIT_USER: '600',
      }),
    ).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...valid,
        GLOBAL_RATE_LIMIT_IP: ' ',
        GLOBAL_RATE_LIMIT_USER: '',
      }),
    ).not.toThrow();
  });
  it.each([
    ['GLOBAL_RATE_LIMIT_IP', String(GLOBAL_RATE_LIMIT_IP_MAX + 1)],
    ['GLOBAL_RATE_LIMIT_IP', '999999999'],
    ['GLOBAL_RATE_LIMIT_IP', 'Infinity'],
    ['GLOBAL_RATE_LIMIT_IP', '1e999'],
    ['GLOBAL_RATE_LIMIT_IP', '0'],
    ['GLOBAL_RATE_LIMIT_IP', '-1'],
    ['GLOBAL_RATE_LIMIT_IP', '12.5'],
    ['GLOBAL_RATE_LIMIT_IP', 'abc'],
    ['GLOBAL_RATE_LIMIT_USER', String(GLOBAL_RATE_LIMIT_USER_MAX + 1)],
    ['GLOBAL_RATE_LIMIT_USER', '999999999'],
    ['GLOBAL_RATE_LIMIT_USER', '0'],
    ['GLOBAL_RATE_LIMIT_USER', 'off'],
  ])('refuses boot: %s=%s disables/invalidates the rate limit', (k, v) => {
    expect(() => assertProductionConfig({ ...valid, [k]: v })).toThrow(
      new RegExp(k),
    );
  });
  it('rate-limit refusal also fires on Railway markers alone', () => {
    const rest = omitKeys(valid, ['NODE_ENV']);
    expect(() =>
      assertProductionConfig({
        ...rest,
        RAILWAY_DEPLOYMENT_ID: 'd',
        GLOBAL_RATE_LIMIT_IP: '999999999',
      }),
    ).toThrow(/GLOBAL_RATE_LIMIT_IP/);
  });
  it('huge rate limits stay legal outside production-like (harnesses)', () => {
    expect(() =>
      assertProductionConfig({
        NODE_ENV: 'test',
        GLOBAL_RATE_LIMIT_IP: '999999999',
      }),
    ).not.toThrow();
  });
  it('never echoes secret values in the error', () => {
    try {
      assertProductionConfig({
        ...valid,
        JWT_SECRET: 'tiny-secret-value',
        LOCAL_DEV: 'true',
      });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('tiny-secret-value');
    }
  });
});

describe('gates that used to key off raw NODE_ENV', () => {
  it('synchronize defaults OFF for every Railway marker', () => {
    for (const k of RAILWAY_MARKERS) {
      expect(resolveSynchronize({ [k]: 'x' })).toBe(false);
    }
  });
  it('CORS localhost origins only in explicit local dev', () => {
    expect(allowedCorsOrigins({ NODE_ENV: 'test' })).toContain(
      'http://localhost:3000',
    );
    for (const env of [
      {},
      { NODE_ENV: 'production' },
      { RAILWAY_DEPLOYMENT_ID: 'd' },
      { RAILWAY_DEPLOYMENT_ID: 'd', LOCAL_DEV: 'true' },
    ]) {
      expect(allowedCorsOrigins(env as never)).not.toContain(
        'http://localhost:3000',
      );
    }
  });
  it('trust proxy: Railway markers => 1 hop, explicit 0 wins, off locally', () => {
    for (const k of RAILWAY_MARKERS) {
      expect(resolveTrustProxy({ [k]: 'x' })).toBe(1);
    }
    expect(
      resolveTrustProxy({
        RAILWAY_DEPLOYMENT_ID: 'd',
        TRUST_PROXY: '0',
      }),
    ).toBe(false);
    // Phase8-C: Render fallback proxy hop is trusted by default too.
    for (const k of RENDER_MARKERS) {
      expect(resolveTrustProxy({ [k]: 'x' })).toBe(1);
    }
    expect(resolveTrustProxy({ RENDER: 'true', TRUST_PROXY: '0' })).toBe(false);
    expect(resolveTrustProxy({})).toBe(false);
  });
  it('hosting loopback URL allowance dies on production-like envs', () => {
    setEnv({ LOCAL_DEV: 'true' });
    expect(normalizeBackendBaseUrl('http://localhost:3000')).toBe(
      'http://localhost:3000',
    );
    setEnv({ LOCAL_DEV: 'true', RAILWAY_DEPLOYMENT_ID: 'd' });
    expect(normalizeBackendBaseUrl('http://localhost:3000')).toBeNull();
    expect(normalizeBackendBaseUrl('http://127.0.0.1:3000')).toBeNull();
  });
  it('receipt loopback fetch: test-only, never production-like', async () => {
    const okFetch = () =>
      Promise.resolve({
        ok: true,
        headers: { get: () => null },
        arrayBuffer: () =>
          Promise.resolve(new TextEncoder().encode('img').buffer),
      } as unknown as Response);
    setEnv({ NODE_ENV: 'test', ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1' });
    await expect(
      fetchReceiptPhotoBytes('http://127.0.0.1:9/x.jpg', okFetch),
    ).resolves.not.toBeNull();
    for (const env of [
      {
        NODE_ENV: 'test',
        ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1',
        RAILWAY_DEPLOYMENT_ID: 'd',
      },
      { ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1' },
      { NODE_ENV: 'production', ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1' },
    ]) {
      setEnv(env);
      await expect(
        fetchReceiptPhotoBytes('http://127.0.0.1:9/x.jpg', okFetch),
      ).resolves.toBeNull();
    }
  });
});

describe('no test endpoints / code leaks in production-like envs', () => {
  const controller = () =>
    new AuthController(
      {} as never,
      {} as never,
      { lastFileCode: () => '123456' } as never,
      {} as never,
    );
  it('_test/last-code answers only in explicit local dev/test', () => {
    setEnv({ NODE_ENV: 'test' });
    expect(controller().testLastCode('a@example.test')).toEqual({
      email: 'a@example.test',
      code: '123456',
    });
  });
  it.each([...PROD_SCENARIOS, ...NEITHER_SCENARIOS])(
    '_test/last-code 404s: %s',
    (_n, env) => {
      setEnv(env);
      try {
        controller().testLastCode('a@example.test');
        throw new Error('should have thrown');
      } catch (e) {
        expect((e as { status?: number }).status).toBe(404);
      }
    },
  );

  function authService() {
    const repo = () => ({
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((x: unknown) => x),
      save: jest.fn((x: unknown) => Promise.resolve(x)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    });
    return new AuthService(
      repo() as never,
      repo() as never,
      repo() as never,
      repo() as never,
      repo() as never,
      repo() as never,
      repo() as never,
      new JwtService({ secret: 'prod-env-test-secret' }),
      { sendActivationCode: jest.fn() } as never,
    );
  }
  it('phone code returned only in explicit local dev/test', async () => {
    setEnv({ NODE_ENV: 'test' });
    const r = (await authService().register({
      phone: '01000000001',
      password: 'TestPass2026!',
      fullName: 'عميل اختبار تفعيل عام',
    })) as Record<string, unknown>;
    expect(r.code).toMatch(/^\d{6}$/);
  });
  it.each([...PROD_SCENARIOS, ...NEITHER_SCENARIOS])(
    'phone code withheld: %s',
    async (_n, env) => {
      setEnv(env);
      const r = (await authService().register({
        phone: '01000000001',
        password: 'TestPass2026!',
        fullName: 'عميل اختبار تفعيل عام',
      })) as Record<string, unknown>;
      expect(r.code).toBeUndefined();
      expect(r).toMatchObject({ devOnly: false, codeSent: false });
    },
  );
});

describe('mail file outbox is a test affordance only', () => {
  it('writes the outbox in local test, refuses + writes nothing otherwise', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-env-mail-'));
    try {
      setEnv({ NODE_ENV: 'test', MAIL_OUTBOX_DIR: dir });
      const local = new MailerService();
      await expect(
        local.sendActivationCode('a@example.test', '123456', 'Test User'),
      ).resolves.toEqual({ sent: true, transport: 'file' });
      expect(local.lastFileCode('a@example.test')).toBe('123456');

      for (const env of [
        { RAILWAY_DEPLOYMENT_ID: 'd' },
        { NODE_ENV: 'production' },
        {}, // bare boot, no transport: fail closed, no file
        { NODE_ENV: 'test', RAILWAY_DEPLOYMENT_ID: 'd' },
      ]) {
        setEnv({ ...env, MAIL_OUTBOX_DIR: dir });
        const svc = new MailerService();
        await expect(
          svc.sendActivationCode('b@gmail.com', '654321', 'Test User'),
        ).rejects.toMatchObject({ status: 503 });
        // Stale outbox from the local run is never served either.
        expect(svc.lastFileCode('a@example.test')).toBeNull();
      }
      const lines = fs
        .readFileSync(path.join(dir, 'outbox.jsonl'), 'utf8')
        .trim()
        .split('\n');
      expect(lines).toHaveLength(1); // only the local-test write
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('lastFileCode refuses when a real transport is configured', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-env-mail-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'outbox.jsonl'),
        JSON.stringify({ to: 'a@example.test', code: '123456' }) + '\n',
      );
      setEnv({
        NODE_ENV: 'test',
        MAIL_OUTBOX_DIR: dir,
        MAIL_HOST: 'smtp.example.com',
      });
      expect(new MailerService().lastFileCode('a@example.test')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
