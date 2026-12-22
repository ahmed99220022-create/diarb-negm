// Ensure/boot-ensure concurrency sweep (2026-12-22): REAL isolated
// PostgreSQL, synthetic only. Runs only when ENSURE_SWEEP_LIVE_PG_URL
// points at a local throwaway cluster (never :5432, never remote);
// without it one explicit NOT RUN guard case registers instead of a
// skip. Every case fires 20 concurrent ensures (multi-instance
// shape: separate service objects / separate runners on one pool)
// on a fresh DB shape and again on the existing shape.
import { DataSource } from 'typeorm';
import { enforceAuditAppendOnly } from './audit-append-only';
import { enforceAuditHashChain } from './audit-hash-chain';
import { enforceRlsOnAllTables } from './rls';
import { BackupService } from './backup/backup.service';
import {
  ensureActionIdempotencyTable,
  ensurePhoneClaimsTable,
} from './backup/backup-restore';
import { seedDefaultDepartments, DEFAULT_DEPARTMENTS } from './seed';
import { Department } from './entities';

const URL_ = process.env.ENSURE_SWEEP_LIVE_PG_URL;
if (!URL_) {
  describe('ensure concurrency sweep (not configured)', () => {
    it('live cases NOT RUN here: ENSURE_SWEEP_LIVE_PG_URL unset', () => {
      expect(URL_).toBeUndefined();
    });
  });
}
const describeLive = (URL_ ? describe : () => undefined) as typeof describe;
const N = 20;
const wave = async <T>(fn: (i: number) => Promise<T>): Promise<T[]> => {
  const settled = await Promise.allSettled(
    Array.from({ length: N }, (_, i) => fn(i)),
  );
  const bad = settled.filter(
    (r): r is PromiseRejectedResult => r.status === 'rejected',
  );
  if (bad.length) {
    throw new Error(
      `${bad.length}/${N} concurrent ensures rejected: ` +
        bad
          .map((r) => String((r.reason as Error)?.message ?? r.reason))
          .join(' | '),
    );
  }
  return settled.map((r) => (r as PromiseFulfilledResult<T>).value);
};

describeLive('ensure concurrency sweep live PG', () => {
  let ds: DataSource;
  const q = (sql: string, params?: unknown[]) =>
    ds.query(sql, params) as Promise<Array<Record<string, unknown>>>;

  const dropAll = async () => {
    await q(`DROP TABLE IF EXISTS audit_chain_anchor CASCADE`);
    await q(`DROP TABLE IF EXISTS audit_chain_head CASCADE`);
    await q(`DROP TABLE IF EXISTS audit_log CASCADE`);
    await q(`DROP SEQUENCE IF EXISTS audit_log_seq CASCADE`);
    await q(`DROP TABLE IF EXISTS platform_backup_chunks CASCADE`);
    await q(`DROP TABLE IF EXISTS platform_backups CASCADE`);
    await q(`DROP TABLE IF EXISTS departments CASCADE`);
    await q(`DROP TABLE IF EXISTS action_idempotency_records CASCADE`);
    await q(`DROP TABLE IF EXISTS phone_claims CASCADE`);
    await q(`DROP TABLE IF EXISTS users CASCADE`);
    await q(`DROP TABLE IF EXISTS coupons CASCADE`);
    await q(`DROP TABLE IF EXISTS auth_sessions CASCADE`);
    await q(`DROP TABLE IF EXISTS auth_refresh_tokens CASCADE`);
  };
  const mkAuditLog = () =>
    q(`CREATE TABLE audit_log (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         "actorId" varchar NULL, action varchar NOT NULL,
         "resourceType" varchar NOT NULL, "resourceId" varchar NULL,
         details jsonb NOT NULL DEFAULT '{}'::jsonb,
         "createdAt" timestamptz NOT NULL DEFAULT now())`);
  const mkBackupTables = async () => {
    await q(`CREATE TABLE platform_backups (
               id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
               status varchar NOT NULL DEFAULT 'ready',
               kind varchar NOT NULL DEFAULT 'manual',
               "nightlyDateCairo" varchar NULL)`);
    await q(`CREATE TABLE platform_backup_chunks (
               id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
               "backupId" uuid NOT NULL)`);
  };
  const mkDepartments = () =>
    q(`CREATE TABLE departments (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         "nameAr" varchar NOT NULL, description varchar NULL,
         "nameEn" varchar NULL, "descriptionEn" varchar NULL,
         "descriptionAr" varchar NULL,
         "isActive" boolean NOT NULL DEFAULT true,
         "createdAt" timestamptz NOT NULL DEFAULT now(),
         "updatedAt" timestamptz NOT NULL DEFAULT now())`);

  beforeAll(async () => {
    const u = new URL(URL_!);
    if (
      !['127.0.0.1', 'localhost'].includes(u.hostname) ||
      (u.port || '5432') === '5432'
    ) {
      throw new Error('sweep refuses non-local or shared :5432 PG');
    }
    ds = new DataSource({
      type: 'postgres',
      url: URL_!,
      entities: [Department],
      synchronize: false,
      extra: { max: 30 },
    });
    await ds.initialize();
    await q(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
        CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
        CREATE ROLE authenticated NOLOGIN; END IF;
    END $$`);
  }, 60000);
  afterAll(async () => {
    await ds?.destroy().catch(() => undefined);
  });

  it('hash-chain enforce x20 fresh + x20 existing, one head row', async () => {
    await dropAll();
    await mkAuditLog();
    await wave(() => enforceAuditHashChain(ds));
    await wave(() => enforceAuditHashChain(ds));
    const head = await q(`SELECT count(*)::int AS n FROM audit_chain_head`);
    expect(head[0].n).toBe(1);
    await q(`INSERT INTO audit_log (action, "resourceType") VALUES ('x','y')`);
    const rows = await q(
      `SELECT "seq"::int AS seq FROM audit_log WHERE "seq" IS NOT NULL`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].seq).toBe(1);
  }, 120000);

  it('append-only enforce x20 fresh + x20 existing', async () => {
    await dropAll();
    await mkAuditLog();
    await wave(() => enforceAuditAppendOnly(ds));
    await wave(() => enforceAuditAppendOnly(ds));
    const t = await q(
      `SELECT count(*)::int AS n FROM pg_trigger
        WHERE tgrelid='public.audit_log'::regclass AND NOT tgisinternal`,
    );
    expect(t[0].n).toBe(2);
  }, 120000);

  it('RLS enforce x20 fresh (anon/authenticated roles) + x20 existing', async () => {
    await dropAll();
    await mkDepartments();
    await mkBackupTables();
    await q(
      `CREATE TABLE coupons (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    await q(
      `CREATE TABLE auth_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    await q(
      `CREATE TABLE auth_refresh_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    const results = await wave(() => enforceRlsOnAllTables(ds));
    for (const r of results) expect(r.failed).toEqual([]);
    const again = await wave(() => enforceRlsOnAllTables(ds));
    for (const r of again) expect(r.failed).toEqual([]);
    const pol = await q(
      `SELECT count(*)::int AS n FROM pg_policies
        WHERE policyname='deny_anon_authenticated'`,
    );
    expect(Number(pol[0].n)).toBeGreaterThanOrEqual(6);
  }, 120000);

  it('backup ensureSchema x20 multi-instance fresh + x20 existing', async () => {
    await dropAll();
    await mkBackupTables();
    await wave(() => new BackupService(ds).ensureSchema());
    await wave(() => new BackupService(ds).ensureSchema());
    const idx = await q(
      `SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname='public'
        AND indexname IN ('UQ_platform_backups_one_running',
                          'UQ_platform_backups_nightly_date')`,
    );
    expect(idx[0].n).toBe(2);
  }, 120000);

  it('departments seed x20 empty -> exactly the defaults, no dup rows', async () => {
    await dropAll();
    await mkDepartments();
    await wave(() => seedDefaultDepartments(ds));
    await wave(() => seedDefaultDepartments(ds));
    const rows = await q(
      `SELECT "nameAr", count(*)::int AS n FROM departments GROUP BY "nameAr"`,
    );
    expect(rows).toHaveLength(DEFAULT_DEPARTMENTS.length);
    for (const r of rows) expect(r.n).toBe(1);
  }, 120000);

  it('action-idempotency + phone-claims ensure x20 fresh + existing (control)', async () => {
    await dropAll();
    await q(
      `CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    await wave(async () => {
      await ensureActionIdempotencyTable(ds);
      await ensurePhoneClaimsTable(ds);
    });
    await wave(async () => {
      await ensureActionIdempotencyTable(ds);
      await ensurePhoneClaimsTable(ds);
    });
  }, 120000);

  it('combined boot wave x20: RLS + append-only + hash-chain per instance', async () => {
    await dropAll();
    await mkAuditLog();
    await mkDepartments();
    await mkBackupTables();
    await q(
      `CREATE TABLE coupons (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    await q(
      `CREATE TABLE auth_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    await q(
      `CREATE TABLE auth_refresh_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`,
    );
    const boot = async () => {
      const r = await enforceRlsOnAllTables(ds);
      expect(r.failed).toEqual([]);
      await enforceAuditAppendOnly(ds);
      await enforceAuditHashChain(ds);
    };
    await wave(boot);
    await wave(boot);
    const head = await q(`SELECT count(*)::int AS n FROM audit_chain_head`);
    expect(head[0].n).toBe(1);
  }, 180000);

  it('fail-closed: broken chain / missing backup tables / missing audit_log reject', async () => {
    await dropAll();
    await mkAuditLog();
    await enforceAuditHashChain(ds);
    await q(`ALTER TABLE audit_log DISABLE TRIGGER trg_audit_log_hash_chain`);
    await q(
      `ALTER TABLE audit_log DISABLE TRIGGER trg_audit_log_hash_chain_advance`,
    );
    await q(
      `INSERT INTO audit_log (action, "resourceType", "seq", "prevHash", "entryHash")
       VALUES ('x','y', 99, repeat('a',64), repeat('b',64))`,
    );
    await q(`ALTER TABLE audit_log ENABLE TRIGGER trg_audit_log_hash_chain`);
    await q(
      `ALTER TABLE audit_log ENABLE TRIGGER trg_audit_log_hash_chain_advance`,
    );
    await expect(enforceAuditHashChain(ds)).rejects.toThrow(
      /inconsistent|does not match/,
    );
    await dropAll();
    await expect(new BackupService(ds).ensureSchema()).rejects.toThrow(
      /backup-tables-missing/,
    );
    await expect(enforceAuditAppendOnly(ds)).rejects.toThrow();
    await expect(enforceAuditHashChain(ds)).rejects.toThrow();
  }, 120000);
});
