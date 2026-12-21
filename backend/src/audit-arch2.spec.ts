// Audit-arch2 (2026-12-12) — architecture/backend/DB/API follow-up:
// PG client-error mapping in the global filter (bad uuid = 404,
// never 500), trust-proxy resolution (per-IP auth guard behind
// Railway), FK-lookup indexes, migration-chain completeness
// (8 backstop files were never chained), OTP retention.
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import type { Repository } from 'typeorm';
import type { ArgumentsHost } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { MailerService } from './mail/mailer.service';
import type {
  AuditLog,
  Courier,
  Employee,
  OtpCode,
  RoleEntity,
  User,
  Vendor,
} from './entities';
import { LoggingExceptionFilter, pgClientError } from './http-exception-filter';
import { resolveTrustProxy } from './trust-proxy';
import { AuthService } from './auth/auth.module';

const MIGRATIONS = join(__dirname, '..', 'migrations');

type FilterBody = { message: string };
type FilterRes = {
  statusCode: number;
  body: FilterBody | null;
  status: (c: number) => FilterRes;
  json: (b: FilterBody) => FilterRes;
};

function runFilter(exception: unknown): FilterRes {
  const res: FilterRes = {
    statusCode: 0,
    body: null,
    status(this: FilterRes, c: number): FilterRes {
      this.statusCode = c;
      return this;
    },
    json(this: FilterRes, b: FilterBody): FilterRes {
      this.body = b;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({
      getResponse: (): FilterRes => res,
      getRequest: () => ({ method: 'GET', url: '/orders/not-a-uuid' }),
    }),
  };
  const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  new LoggingExceptionFilter().catch(
    exception,
    host as unknown as ArgumentsHost,
  );
  err.mockRestore();
  return res;
}

const pgErr = (code: string) =>
  Object.assign(new Error(`pg ${code}`), {
    code,
    driverError: { code, detail: 'secret detail' },
  });

describe('pg client-error mapping (bad uuid is 404, never 500)', () => {
  it('22P02 malformed uuid -> 404 Arabic, no PG detail leaked', () => {
    const res = runFilter(pgErr('22P02'));
    expect(res.statusCode).toBe(404);
    expect(res.body?.message).toMatch(/[؀-ۿ]/);
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
  });
  it('data errors -> 400, unique/FK -> 409', () => {
    for (const code of ['22003', '22001', '23502', '23514']) {
      expect(runFilter(pgErr(code)).statusCode).toBe(400);
    }
    for (const code of ['23505', '23503']) {
      expect(runFilter(pgErr(code)).statusCode).toBe(409);
    }
  });
  it('genuine DB failures stay 500; HttpExceptions untouched', () => {
    // Team O: a connection failure is an outage (503 + Retry-After),
    // not a server bug — see resilience-external.spec.ts.
    expect(runFilter(pgErr('08006')).statusCode).toBe(503); // connection failure
    expect(runFilter(pgErr('42P01')).statusCode).toBe(500); // undefined table = bug
    expect(pgClientError(new Error('plain'))).toBeNull();
  });
  it('reads code from driverError when top-level code is absent', () => {
    const e = Object.assign(new Error('x'), { driverError: { code: '22P02' } });
    expect(pgClientError(e)?.status).toBe(404);
  });
});

describe('resolveTrustProxy', () => {
  it('off by default (local/direct), 1 hop on Railway', () => {
    expect(resolveTrustProxy({})).toBe(false);
    expect(resolveTrustProxy({ RAILWAY_DEPLOYMENT_ID: 'd1' })).toBe(1);
    expect(
      resolveTrustProxy({
        RAILWAY_ENVIRONMENT_NAME: 'prod',
      }),
    ).toBe(1);
  });
  it('TRUST_PROXY overrides both ways; never trust-all', () => {
    expect(
      resolveTrustProxy({
        TRUST_PROXY: '0',
        RAILWAY_DEPLOYMENT_ID: 'd',
      }),
    ).toBe(false);
    expect(resolveTrustProxy({ TRUST_PROXY: '2' })).toBe(2);
    expect(resolveTrustProxy({ TRUST_PROXY: 'true' })).toBe(1);
    expect(resolveTrustProxy({ TRUST_PROXY: 'garbage' })).toBe(false);
  });
  it('main.ts wires it into Express before the auth flood guard', () => {
    const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    expect(main).toContain("set('trust proxy', trustProxy)");
    expect(main.indexOf("set('trust proxy'")).toBeLessThan(
      main.indexOf("app.use(\n    '/auth',"),
    );
  });
});

describe('arch2 FK-lookup indexes', () => {
  const names = [
    'IDX_arch2_users_custom_role',
    'IDX_arch2_bookings_resource',
    'IDX_arch2_bookings_product',
    'IDX_arch2_subscriptions_plan',
    'IDX_arch2_delivery_fees_zone',
    'IDX_arch2_payment_confirmations_order',
  ];
  it('declared in entities with migration-matching names', () => {
    const declared = getMetadataArgsStorage()
      .indices.map((i) => i.name)
      .filter(Boolean);
    for (const n of names) expect(declared).toContain(n);
  });
  it('created CONCURRENTLY + table/column-guarded in the migration', () => {
    const sql = readFileSync(
      join(MIGRATIONS, 'audit-arch2-indexes.sql'),
      'utf8',
    );
    for (const n of names) {
      expect(sql).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${n}"`);
    }
    expect(sql).toContain('information_schema.columns');
  });
});

describe('migration chain completeness', () => {
  // ultimate-db-hardening-rollback.sql is an operator-only rollback, never
  // chained (chaining it would drop the hardening constraints it undoes).
  const sqlFiles = readdirSync(MIGRATIONS)
    .filter(
      (f) => f.endsWith('.sql') && f !== 'ultimate-db-hardening-rollback.sql',
    )
    .sort();
  const chainOf = (script: string) =>
    [
      ...readFileSync(join(MIGRATIONS, script), 'utf8').matchAll(
        /^\s{2}([a-z0-9-]+\.sql)$/gm,
      ),
    ].map((m) => m[1]);
  it('every .sql file is chained in run-all.sh and verify-chain.sh, same order', () => {
    const runAll = chainOf('run-all.sh');
    const verify = chainOf('verify-chain.sh');
    // platform-backup.sql dual-listed in run-all (chain + convergent
    // re-assertion after restore, 2026-12-18) and, since coverage-DB
    // (2026-12-21), rls-deny-all-tables.sql too (convergent sweep):
    // the only two duplicates.
    expect(runAll.filter((f) => f === 'platform-backup.sql')).toHaveLength(2);
    expect(runAll.filter((f) => f === 'rls-deny-all-tables.sql')).toHaveLength(
      2,
    );
    const runAllUnique = [...new Set(runAll)];
    expect([...runAllUnique].sort()).toEqual(sqlFiles);
    expect(verify).toEqual(runAllUnique);
    // Semantic-stage3 P1-3/P2-3 (2026-12-21): 95 at coverage-db
    // (a real convergent file, not an alias of sec-adv6; the
    // capacity-debt unit added no migration) + sec-backup-adv6 +
    // classifieds-admin-adv5 + bookings-catalog-adv6 = 98 unique.
    expect(runAll.length).toBe(100); // 98 unique + 2 dual-listed
    expect(verify.length).toBe(98);
  });
  it('README documents every chained file', () => {
    const readme = readFileSync(join(MIGRATIONS, 'README.md'), 'utf8');
    for (const f of sqlFiles) expect(readme).toContain(f);
    expect(readme).toContain('ultimate-db-hardening-rollback.sql');
  });
  it('new tables in chained files enable RLS in the same file', () => {
    for (const f of [
      'idea2-delivery-company-couriers.sql',
      'recurring-orders.sql',
      'platform-backup.sql',
    ]) {
      const sql = readFileSync(join(MIGRATIONS, f), 'utf8');
      expect(sql).toMatch(/CREATE TABLE/);
      expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/);
    }
  });
});

describe('OTP retention', () => {
  it('pruneExpiredOtps deletes only rows expired >7 days ago', async () => {
    let criteria: { expiresAt: { value: Date } } | null = null;
    const otps = {
      delete: (c: {
        expiresAt: { value: Date };
      }): Promise<{ affected: number }> => {
        criteria = c;
        return Promise.resolve({ affected: 3 });
      },
    };
    const svc = new AuthService(
      {} as unknown as Repository<User>,
      otps as unknown as Repository<OtpCode>,
      {} as unknown as Repository<Employee>,
      {} as unknown as Repository<Vendor>,
      {} as unknown as Repository<Courier>,
      {} as unknown as Repository<AuditLog>,
      {} as unknown as Repository<RoleEntity>,
      {} as unknown as JwtService,
      {} as unknown as MailerService,
    );
    const now = new Date('2026-12-12T12:00:00Z');
    await expect(svc.pruneExpiredOtps(now)).resolves.toEqual({ deleted: 3 });
    const cutoff = (criteria as { expiresAt: { value: Date } } | null)
      ?.expiresAt.value;
    if (!cutoff) throw new Error('delete criteria was not captured');
    expect(now.getTime() - cutoff.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });
  it('main.ts registers the prune on the existing scheduler', () => {
    const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    expect(main).toMatch(/registerIntervalTask\(\s*'prune-expired-otps',/);
  });
});
