// Adversarial-audit backup/restore hardening (2026-12-21) —
// negative tests for the six findings, no DB/HTTP:
// 1 one-time preview approval, 2 safety-backup watermark,
// 3 BACKUP_OFFSITE_REQUIRED enforcement, 4 production boot gate,
// 5 isolated-restore idempotency table, 6 runtime chain verify.
import { readFileSync } from 'fs';
import type { DataSource, Repository } from 'typeorm';
import type { AuditLog, User } from '../entities';
import { join } from 'path';
import { ActionExecutorService } from '../action-registry/action-executor.service';
import {
  ACTION_IDEMPOTENCY_DDL,
  OwnerRestoreService,
  ensureActionIdempotencyTable,
  restoreTableSha,
  type RestoreDoc,
} from './backup-restore';
import { offsiteRequiredFailure } from './backup-automation';
import { BackupService } from './backup.service';
import { assertProductionConfig } from '../prod-env';
import {
  AUDIT_GENESIS_HASH,
  runAuditChainVerification,
} from '../audit-hash-chain';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const BACKUP_ID = '22222222-2222-4222-8222-222222222222';

function statements(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .sort();
}

// ---------- 1) one-time preview approval ----------
describe('1: preview approval is one-time, actor/target/TTL bound', () => {
  function harness() {
    const store = new Map<string, Record<string, unknown>>();
    const users: Record<string, Record<string, unknown>> = {
      [OWNER_ID]: {
        id: OWNER_ID,
        role: 'admin',
        email: 'ahmed99220022@gmail.com',
        fullName: 'Ahmed',
      },
    };
    const ds = {
      query: (sql: string, params: unknown[] = []) => {
        if (sql.includes('action_idempotency_records')) {
          const k = `${String(params[0])}:${String(params[1])}:${String(params[2])}`;
          if (sql.startsWith('INSERT')) {
            store.set(k, { fingerprint: params[3], expired: false });
            return Promise.resolve([{ status: 'completed' }]);
          }
          if (sql.startsWith('DELETE')) {
            const row = store.get(k);
            if (row && row.fingerprint === params[3] && !row.expired) {
              store.delete(k);
              return Promise.resolve([{ idempotency_key: params[2] }]);
            }
            return Promise.resolve([]);
          }
          return Promise.resolve([]);
        }
        return Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            userRole: 'admin',
          },
        ]);
      },
      getRepository: () => ({
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      }),
    };
    const executor = new ActionExecutorService(
      ds as unknown as DataSource,
      {
        create: (x: unknown) => x,
        save: (x: unknown) => Promise.resolve(x),
      } as unknown as Repository<AuditLog>,
      {
        findOne: ({ where }: { where: { id: string } }) =>
          Promise.resolve(users[where.id] ?? null),
      } as unknown as Repository<User>,
    );
    let restores = 0;
    executor.registerHandler('backup.restore', {
      preview: () =>
        Promise.resolve({
          data: { id: BACKUP_ID },
          state: { backupId: BACKUP_ID, sha256: 'a'.repeat(64) },
        }),
      previewState: () =>
        Promise.resolve({ backupId: BACKUP_ID, sha256: 'a'.repeat(64) }),
      execute: () => {
        restores++;
        return Promise.resolve({ restored: true });
      },
    });
    return { executor, store, restores: () => restores };
  }
  const owner = { id: OWNER_ID, sid: 'session-1' } as never;
  const envelope = (previewHash: string) => ({
    input: { backupId: BACKUP_ID },
    confirmText: 'استعادة',
    previewHash,
  });

  it('second execute with the same preview refuses, handler runs once', async () => {
    const h = harness();
    const pv = await h.executor.preview(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    expect(pv.previewApprovalTtlMinutes).toBe(10);
    await h.executor.execute(owner, 'backup.restore', envelope(pv.previewHash));
    await expect(
      h.executor.execute(owner, 'backup.restore', envelope(pv.previewHash)),
    ).rejects.toThrow('مستخدمة قبل كده أو منتهية');
    expect(h.restores()).toBe(1);
  });

  it('execute with a fabricated/never-previewed hash refuses', async () => {
    const h = harness();
    // Hash is state-valid only if previewed; fabricate by previewing
    // then clearing the approval store (never recorded).
    const pv = await h.executor.preview(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    h.store.clear();
    await expect(
      h.executor.execute(owner, 'backup.restore', envelope(pv.previewHash)),
    ).rejects.toThrow('مستخدمة قبل كده أو منتهية');
    expect(h.restores()).toBe(0);
  });

  it('expired approval refuses', async () => {
    const h = harness();
    const pv = await h.executor.preview(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    for (const row of h.store.values()) row.expired = true;
    await expect(
      h.executor.execute(owner, 'backup.restore', envelope(pv.previewHash)),
    ).rejects.toThrow('مستخدمة قبل كده أو منتهية');
    expect(h.restores()).toBe(0);
  });

  it('re-preview explicitly re-arms exactly one more execute', async () => {
    const h = harness();
    const pv1 = await h.executor.preview(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    await h.executor.execute(
      owner,
      'backup.restore',
      envelope(pv1.previewHash),
    );
    const pv2 = await h.executor.preview(owner, 'backup.restore', {
      input: { backupId: BACKUP_ID },
    });
    await h.executor.execute(
      owner,
      'backup.restore',
      envelope(pv2.previewHash),
    );
    expect(h.restores()).toBe(2);
  });
});

// ---------- 2) safety-backup watermark ----------
describe('2: writes during safety backup abort before any wipe', () => {
  const users = [
    {
      id: OWNER_ID,
      email: 'ahmed99220022@gmail.com',
      role: 'admin',
      fullName: 'Ahmed',
    },
  ];
  function doc(): RestoreDoc {
    return {
      format: 'diarb-negm-backup',
      format_version: 1,
      manifest: {
        tables: [
          {
            name: 'users',
            columns: [
              { name: 'id', type: 'uuid' },
              { name: 'email', type: 'character varying' },
              { name: 'role', type: 'character varying' },
              { name: 'fullName', type: 'character varying' },
            ],
            primary_key: ['id'],
            row_count: users.length,
            content_sha256: restoreTableSha(users),
          },
        ],
        tables_count: 1,
        rows_total: users.length,
        sequences: [],
      },
      tables: { users },
    };
  }
  function harness(liveUsers: Array<Record<string, unknown>>) {
    const queries: string[] = [];
    const runner = {
      connect: () => Promise.resolve(),
      release: () => Promise.resolve(),
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_try_advisory_xact_lock'))
          return Promise.resolve([{ ok: true }]);
        if (sql.includes('FROM public."users"'))
          return Promise.resolve(liveUsers);
        return Promise.resolve([]);
      },
    };
    const ds = { createQueryRunner: () => runner };
    const svc = new OwnerRestoreService(
      ds as unknown as DataSource,
      {} as never,
    );
    type RestorePrivate = {
      restoreInTransaction: (...a: unknown[]) => Promise<unknown>;
    };
    const priv = svc as unknown as RestorePrivate;
    const run = (...a: unknown[]) => priv.restoreInTransaction(...a);
    return { run, queries };
  }
  const actor = { id: OWNER_ID, label: 'Ahmed', role: 'owner' };
  const row = { id: BACKUP_ID };
  const safety = { id: 'safety-1' };

  it('live state diverged from safety snapshot: conflict, no TRUNCATE', async () => {
    const h = harness([
      ...users,
      { id: 'x', email: 'new@example.com', role: 'customer', fullName: 'N' },
    ]);
    await expect(
      h.run(actor, row, doc(), [], safety, doc().manifest.tables),
    ).rejects.toThrow('كتابات جديدة أثناء نسخة الأمان');
    expect(h.queries.join(' ')).not.toContain('TRUNCATE');
    expect(h.queries.join(' ')).toContain('ROLLBACK');
  });

  it('safety manifest missing a replace table: fail closed, no TRUNCATE', async () => {
    const h = harness(users);
    await expect(h.run(actor, row, doc(), [], safety, [])).rejects.toThrow(
      'مش في بيان نسخة الأمان',
    );
    expect(h.queries.join(' ')).not.toContain('TRUNCATE');
  });
});

// ---------- 3) offsite required ----------
describe('3: BACKUP_OFFSITE_REQUIRED actually requires', () => {
  it('decision: required+failed is failure, optional+failed is not', () => {
    expect(offsiteRequiredFailure({ ok: false, required: true })).toBe(true);
    expect(offsiteRequiredFailure({ ok: false, required: false })).toBe(false);
    expect(offsiteRequiredFailure({ ok: true, required: true })).toBe(false);
  });

  it('required but not enabled: export outcome is not-ok + required', async () => {
    const old = { ...process.env };
    process.env.BACKUP_OFFSITE_REQUIRED = 'true';
    delete process.env.BACKUP_OFFSITE_ENABLED;
    try {
      const svc = new BackupService({
        query: () => Promise.resolve([]),
      } as unknown as DataSource);
      const out = await (
        svc as unknown as Record<
          string,
          (...a: unknown[]) => Promise<Record<string, unknown>>
        >
      ).executeOffsiteExport(
        BACKUP_ID,
        'backup.enc',
        'a'.repeat(64),
        10,
        Buffer.alloc(32),
      );
      expect(out).toMatchObject({ ok: false, required: true });
      expect(
        offsiteRequiredFailure(out as { ok: boolean; required: boolean }),
      ).toBe(true);
    } finally {
      process.env = old;
    }
  });
});

// ---------- 4) production boot gate ----------
describe('4: production refuses missing/typo backup+encryption config', () => {
  const valid = {
    NODE_ENV: 'production',
    JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
    DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
    MAIL_HOST: 'smtp.example.com',
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY: 'a'.repeat(43) + '=',
  };
  it('complete config boots', () => {
    expect(() => assertProductionConfig(valid)).not.toThrow();
  });
  it.each([
    [
      'backup typo',
      { PLATFORM_BACKUP_ENABLED: 'tru' },
      /PLATFORM_BACKUP_ENABLED/,
    ],
    [
      'backup off',
      { PLATFORM_BACKUP_ENABLED: 'false' },
      /PLATFORM_BACKUP_ENABLED/,
    ],
    [
      'encryption typo',
      { BACKUP_ENCRYPTION_REQUIRED: 'yes' },
      /BACKUP_ENCRYPTION_REQUIRED/,
    ],
    [
      'encryption off',
      { BACKUP_ENCRYPTION_REQUIRED: 'false' },
      /BACKUP_ENCRYPTION_REQUIRED/,
    ],
    [
      'passphrase key',
      { BACKUP_ENCRYPTION_KEY: 'my-normal-password' },
      /encryption key is missing\/invalid/,
    ],
    [
      'offsite required not enabled',
      { BACKUP_OFFSITE_REQUIRED: 'true' },
      /BACKUP_OFFSITE_REQUIRED/,
    ],
    [
      'offsite enabled incomplete',
      { BACKUP_OFFSITE_ENABLED: 'true' },
      /complete offsite config/,
    ],
  ])('%s refuses boot', (_n, patch, re) => {
    expect(() => assertProductionConfig({ ...valid, ...patch })).toThrow(re);
  });
  it('missing backup vars refuse; local/test unaffected', () => {
    const noBackup: Record<string, string> = { ...valid };
    delete noBackup.PLATFORM_BACKUP_ENABLED;
    expect(() => assertProductionConfig(noBackup)).toThrow(
      /PLATFORM_BACKUP_ENABLED/,
    );
    expect(() => assertProductionConfig({ NODE_ENV: 'test' })).not.toThrow();
    expect(() =>
      assertProductionConfig({ NODE_ENV: 'development' }),
    ).not.toThrow();
  });
});

// ---------- 5) isolated restore idempotency table ----------
describe('5: isolated restore recreates action_idempotency_records', () => {
  const tool =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../tools/restore-backup.js') as {
      ACTION_IDEMPOTENCY_DDL: string;
      idempotencyTableToCreate: (names: string[]) => string[];
    };
  it('creates when manifest lacks it (normal), not when present', () => {
    expect(tool.idempotencyTableToCreate(['users'])).toEqual([
      'action_idempotency_records',
    ]);
    expect(
      tool.idempotencyTableToCreate(['action_idempotency_records']),
    ).toEqual([]);
  });
  it('tool DDL and TS DDL both mirror the migration (RLS+PK+index)', () => {
    const migration = readFileSync(
      join(__dirname, '..', '..', 'migrations', 'action-idempotency.sql'),
      'utf8',
    );
    expect(statements(tool.ACTION_IDEMPOTENCY_DDL)).toEqual(
      statements(migration),
    );
    expect(statements(ACTION_IDEMPOTENCY_DDL)).toEqual(statements(migration));
    expect(tool.ACTION_IDEMPOTENCY_DDL).toContain('ENABLE ROW LEVEL SECURITY');
    expect(tool.ACTION_IDEMPOTENCY_DDL).toContain(
      'idx_action_idempotency_expires',
    );
  });
  it('ensure verifies RLS/PK/index/columns and throws when missing', async () => {
    const cols = [
      ['actor_id', 'text', true],
      ['action_id', 'text', true],
      ['idempotency_key', 'text', true],
      ['fingerprint', 'character(64)', true],
      ['status', 'text', true],
      ['result', 'jsonb', false],
      ['created_at', 'timestamp with time zone', true],
      ['updated_at', 'timestamp with time zone', true],
      ['expires_at', 'timestamp with time zone', true],
    ].map(([name, type, notnull]) => ({ name, type, notnull }));
    const fake = (rls: boolean, columns = cols) => ({
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('relrowsecurity')
            ? [
                {
                  rls,
                  pk_cols: ['actor_id', 'action_id', 'idempotency_key'],
                  idx: true,
                  status_check: true,
                },
              ]
            : sql.includes('pg_attribute')
              ? columns
              : [],
        ),
    });
    await expect(
      ensureActionIdempotencyTable(fake(false) as never),
    ).rejects.toThrow('verification failed');
    // Wrong column type passes RLS/PK/index but must still refuse.
    const wrongType = cols.map((c) =>
      c.name === 'fingerprint' ? { ...c, type: 'text' } : c,
    );
    await expect(
      ensureActionIdempotencyTable(fake(true, wrongType) as never),
    ).rejects.toThrow('column fingerprint type text != character(64)');
    await expect(
      ensureActionIdempotencyTable(fake(true) as never),
    ).resolves.toBeUndefined();
  });
});

// ---------- 6) runtime audit-chain verification ----------
describe('6: chain verification runs and records explicit state', () => {
  function fakeDs(opts: {
    legacy?: number;
    rows?: Array<Record<string, unknown>>;
    headSeq?: string;
    headHash?: string;
    verifyStatus?: string | null;
    anchorSeq?: string | null;
    anchorHash?: string | null;
    fullAt?: string | null;
  }) {
    const writes: Array<{ sql: string; params: unknown[] }> = [];
    const ds = {
      query: (sql: string, params: unknown[] = []) => {
        if (sql.includes('"seq" IS NULL'))
          return Promise.resolve([{ n: String(opts.legacy ?? 0) }]);
        if (sql.includes('verify_last_seq::text') && sql.includes('SELECT'))
          return Promise.resolve([
            {
              last_hash: opts.headHash ?? AUDIT_GENESIS_HASH,
              last_seq: opts.headSeq ?? '0',
              verify_last_seq: opts.anchorSeq ?? null,
              verify_last_hash: opts.anchorHash ?? null,
              verify_full_at: opts.fullAt ?? null,
              verify_status: opts.verifyStatus ?? null,
            },
          ]);
        if (sql.includes('audit_chain_anchor')) {
          if (sql.includes('INSERT')) writes.push({ sql, params });
          return Promise.resolve(
            sql.includes('to_regclass') ? [{ reg: 'audit_chain_anchor' }] : [],
          );
        }
        if (
          sql.includes('FROM public.audit_chain_head WHERE id = 1') &&
          !sql.includes('verify_last_seq')
        )
          return Promise.resolve([
            {
              last_hash: opts.headHash ?? AUDIT_GENESIS_HASH,
              last_seq: opts.headSeq ?? '0',
            },
          ]);
        if (sql.includes('UPDATE public.audit_chain_head')) {
          writes.push({ sql, params });
          return Promise.resolve([]);
        }
        if (sql.includes('INSERT INTO notifications')) {
          writes.push({ sql, params });
          return Promise.resolve([]);
        }
        if (sql.includes('FROM public.audit_log'))
          return Promise.resolve(opts.rows ?? []);
        return Promise.resolve([]);
      },
    };
    return { ds: ds as never, writes };
  }

  it('broken chain: recorded broken + owner notified, not silent', async () => {
    const { ds, writes } = fakeDs({
      headSeq: '1',
      headHash: 'a'.repeat(64),
      rows: [
        {
          seq_text: '1',
          prevHash: 'f'.repeat(64),
          entryHash: 'a'.repeat(64),
          recomputed: 'a'.repeat(64),
        },
      ],
    });
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const r = await runAuditChainVerification(ds);
      expect(r.status).toBe('broken');
      expect(r.brokenAtSeq).toBe(1);
      const upd = writes.find((w) => w.sql.includes('UPDATE'));
      expect(upd?.params[0]).toBe('broken');
      expect(
        writes.some((w) => w.sql.includes('INSERT INTO notifications')),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('legacy rows: incomplete-legacy, never claimed verified', async () => {
    const { ds, writes } = fakeDs({ legacy: 5 });
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const r = await runAuditChainVerification(ds);
      expect(r.status).toBe('incomplete-legacy');
      expect(r.ok).toBe(false);
      expect(writes.find((w) => w.sql.includes('UPDATE'))?.params[0]).toBe(
        'incomplete-legacy',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('stale full verification forces full mode over incremental', async () => {
    const { ds } = fakeDs({
      anchorSeq: '0',
      anchorHash: AUDIT_GENESIS_HASH,
      verifyStatus: 'verified',
      fullAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(),
    });
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const r = await runAuditChainVerification(ds);
      expect(r.mode).toBe('full');
      expect(r.status).toBe('verified');
    } finally {
      spy.mockRestore();
    }
  });
});
