import { readFileSync } from 'fs';
import { join } from 'path';
import { AUDIT_HASH_CHAIN_SQL, AUDIT_GENESIS_HASH } from './audit-hash-chain';
import {
  AuditUnavailableError,
  canReadAuditTrail,
  recordMandatoryAudit,
  redactAuditDetails,
  runSensitiveWithAudit,
} from './audit-sensitive';

describe('audit hash chain SQL', () => {
  it('serializes appends, forces server time, links prevHash', () => {
    expect(AUDIT_HASH_CHAIN_SQL).toContain('FOR UPDATE');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('ENABLE ROW LEVEL SECURITY');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('clock_timestamp()');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('trg_audit_log_hash_chain');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('BEFORE INSERT');
    expect(AUDIT_GENESIS_HASH).toHaveLength(64);
  });

  it('migration mirror matches the boot SQL trigger', () => {
    const migration = readFileSync(
      join(__dirname, '..', 'migrations', 'audit-hash-chain.sql'),
      'utf8',
    );
    expect(migration).toContain('trg_audit_log_hash_chain');
    expect(migration).toContain('audit_log_seq');
  });

  it('hash covers identity, environment and build; head is guarded', () => {
    for (const f of [
      'actorName',
      'actorRole',
      'resourceName',
      'environment',
      'buildSha',
    ])
      expect(AUDIT_HASH_CHAIN_SQL).toContain(`NEW."${f}"`);
    expect(AUDIT_HASH_CHAIN_SQL).toContain('trg_audit_chain_head_guard');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('only monotonic advance');
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      'REVOKE ALL ON TABLE public.audit_chain_head FROM PUBLIC',
    );
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      'REVOKE ALL ON TABLE public.audit_log FROM PUBLIC',
    );
  });

  it('initializes head/sequence atomically from max(seq), fails on inconsistency', () => {
    // Hassan: never blindly seed genesis over a live chain.
    expect(AUDIT_HASH_CHAIN_SQL).toContain('pg_advisory_xact_lock');
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      'LOCK TABLE public.audit_log IN SHARE ROW EXCLUSIVE MODE',
    );
    expect(AUDIT_HASH_CHAIN_SQL).toContain('max("seq")');
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      "setval('public.audit_log_seq', v_max_seq, true)",
    );
    expect(AUDIT_HASH_CHAIN_SQL).toContain('audit chain inconsistent');
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      'refusing to reseed genesis over a live chain',
    );
    expect(AUDIT_HASH_CHAIN_SQL).not.toContain(
      'INSERT INTO public.audit_chain_head (id, last_hash, last_seq)\n  VALUES (1, repeat',
    );
  });

  it('blocks service_role forged head advance and head TRUNCATE', () => {
    // Hassan: service_role bypasses RLS and holds default-privilege
    // grants; revoke it on log/head/sequence, guard the head
    // against forged UPDATE and TRUNCATE at trigger level too.
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      "ARRAY['anon', 'authenticated', 'service_role']",
    );
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      'REVOKE ALL ON SEQUENCE public.audit_log_seq FROM PUBLIC',
    );
    expect(AUDIT_HASH_CHAIN_SQL).toContain('trg_audit_chain_head_no_truncate');
    expect(AUDIT_HASH_CHAIN_SQL).toContain(
      'audit_chain_head is append-only: TRUNCATE forbidden',
    );
    expect(AUDIT_HASH_CHAIN_SQL).toContain('forged advance rejected');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('AFTER INSERT');
    expect(AUDIT_HASH_CHAIN_SQL).toContain('trg_audit_log_hash_chain_advance');
  });

  it('boot enforces the chain fail-closed beside append-only', () => {
    const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    expect(main).toContain('enforceAuditHashChain(ds)');
  });
});

describe('sensitive audit: no secrets', () => {
  it('redacts secret-looking keys at any depth', () => {
    const out = redactAuditDetails({
      password: 'x',
      nested: { apiKey: 'y', note: 'ok' },
      list: [{ token: 'z' }],
    }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain('"x"');
    expect(JSON.stringify(out)).toContain('[redacted]');
    expect(JSON.stringify(out)).toContain('ok');
  });
});

describe('sensitive audit: fail-closed', () => {
  const entry = {
    actorId: null,
    action: 'restore.execute',
    resourceType: 'platform_backup',
  };

  it('recordMandatoryAudit throws AuditUnavailableError on write failure', async () => {
    const bad = { query: () => Promise.reject(new Error('db down')) };
    await expect(
      recordMandatoryAudit(bad, { ...entry, outcome: 'started' }),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
  });

  it('operation does not run when mandatory audit is unavailable', async () => {
    let ran = false;
    const ds = {
      transaction: (fn: (em: unknown) => Promise<unknown>) =>
        fn({ query: () => Promise.reject(new Error('audit table gone')) }),
      query: () => Promise.reject(new Error('audit table gone')),
    };
    await expect(
      runSensitiveWithAudit(ds as never, entry, () => {
        ran = true;
        return Promise.resolve(1);
      }),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(ran).toBe(false);
  });

  it('records started+succeeded around a successful operation', async () => {
    const writes: string[] = [];
    const em = {
      query: (_sql: string, params: unknown[]) => {
        writes.push(String(params[6]));
        return Promise.resolve([]);
      },
    };
    const ds = {
      transaction: (fn: (e: unknown) => Promise<unknown>) => fn(em),
      query: em.query,
    };
    const result = await runSensitiveWithAudit(
      ds as never,
      { ...entry, approvedBy: 'owner-1' },
      () => Promise.resolve('done'),
    );
    expect(result).toBe('done');
    expect(writes[0]).toContain('"outcome":"started"');
    expect(writes[0]).toContain('"approvedBy":"owner-1"');
    expect(writes[1]).toContain('"outcome":"succeeded"');
  });

  it('records rejected outcome when the operation is forbidden', async () => {
    const writes: string[] = [];
    const em = {
      query: (_sql: string, params: unknown[]) => {
        writes.push(String(params[6]));
        return Promise.resolve([]);
      },
    };
    const ds = {
      transaction: (fn: (e: unknown) => Promise<unknown>) => fn(em),
      query: em.query,
    };
    const forbidden = Object.assign(new Error('forbidden'), { status: 403 });
    await expect(
      runSensitiveWithAudit(ds as never, entry, () =>
        Promise.reject(forbidden),
      ),
    ).rejects.toBe(forbidden);
    expect(writes.some((w) => w.includes('"outcome":"rejected"'))).toBe(true);
  });
});

describe('audit trail read permissions', () => {
  it('platform owner or explicit grant only; bare admin cannot', () => {
    expect(canReadAuditTrail({ isPlatformOwner: true })).toBe(true);
    // Hassan batch 2: any-admin access was the hole.
    expect(canReadAuditTrail({ role: 'admin' })).toBe(false);
    expect(
      canReadAuditTrail(
        { role: 'admin', email: 'owner@example.com' },
        'owner@example.com',
      ),
    ).toBe(true);
    expect(canReadAuditTrail({ role: 'vendor' })).toBe(false);
    expect(canReadAuditTrail({ role: 'employee', permissions: [] })).toBe(
      false,
    );
    expect(
      canReadAuditTrail({
        role: 'employee',
        permissions: ['admin.audit.read'],
      }),
    ).toBe(true);
  });
});
