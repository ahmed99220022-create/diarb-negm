// Hassan batches 1+2 — auth/audit negative tests (2026-12-21).
// Each block pins one fail-closed fix; no DB, no HTTP.
import { readFileSync } from 'fs';
import { join } from 'path';
import { AUDIT_GENESIS_HASH, verifyAuditChain } from './audit-hash-chain';
import {
  AuditUnavailableError,
  canReadAuditTrail,
  redactAuditDetails,
  runSensitiveWithAudit,
} from './audit-sensitive';
import { acquireBootLeaderLock } from './boot-leader';
import { authLimiterUnavailable } from './rate-limit-window';
import { securityHeadersMiddleware } from './security-headers';

const OWNER = 'owner@example.com';

describe('Hassan-2: verifyAuditChain separates integrity from coverage', () => {
  function fakeDs(legacy: number, rows: unknown[] = [], head?: unknown[]) {
    return {
      query: (sql: string) => {
        if (sql.includes('"seq" IS NULL'))
          return Promise.resolve([{ n: String(legacy) }]);
        if (sql.includes('audit_chain_anchor'))
          return Promise.resolve(
            sql.includes('to_regclass')
              ? [{ reg: 'audit_chain_anchor' }]
              : [],
          );
        if (sql.includes('audit_chain_head'))
          return Promise.resolve(
            head ?? [{ last_hash: AUDIT_GENESIS_HASH, last_seq: '0' }],
          );
        return Promise.resolve(rows);
      },
    } as never;
  }

  it('legacy rows: chain intact but ok=false, coverage incomplete', async () => {
    const r = await verifyAuditChain(fakeDs(7));
    expect(r.chainOk).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.coverage).toBe('incomplete-legacy');
    expect(r.status).toBe('incomplete-legacy');
    expect(r.legacyRows).toBe(7);
    expect(r.reason).toContain('not covered');
  });

  it('no legacy rows: verified, ok=true', async () => {
    const r = await verifyAuditChain(fakeDs(0));
    expect(r).toMatchObject({
      ok: true,
      chainOk: true,
      coverage: 'complete',
      status: 'verified',
      reason: null,
    });
  });

  it('broken link stays broken regardless of legacy coverage', async () => {
    const r = await verifyAuditChain(
      fakeDs(3, [
        {
          seq_text: '1',
          prevHash: 'f'.repeat(64),
          entryHash: 'a'.repeat(64),
          recomputed: 'a'.repeat(64),
        },
      ]),
    );
    expect(r).toMatchObject({
      ok: false,
      chainOk: false,
      status: 'broken',
      brokenAtSeq: 1,
    });
  });
});

describe('Hassan-2: runSensitiveWithAudit multiTransaction restriction', () => {
  const entry = {
    actorId: null,
    action: 'restore.execute',
    resourceType: 'platform_backup',
  };

  it('multiTransaction without atomic proof: refused, op never runs', async () => {
    let ran = false;
    const ds = { query: () => Promise.resolve([]) };
    await expect(
      runSensitiveWithAudit(
        ds as never,
        entry,
        () => {
          ran = true;
          return Promise.resolve(1);
        },
        { multiTransaction: true },
      ),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(ran).toBe(false);
  });

  it('with atomic proof: succeeded-write failure retries, then result stands', async () => {
    const writes: string[] = [];
    let calls = 0;
    const ds = {
      query: (_sql: string, params: unknown[]) => {
        calls++;
        writes.push(String(params[6]));
        // started ok; both succeeded attempts fail
        return calls === 1
          ? Promise.resolve([])
          : Promise.reject(new Error('audit down'));
      },
    };
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const result = await runSensitiveWithAudit(
        ds as never,
        entry,
        () => Promise.resolve('done'),
        {
          multiTransaction: true,
          atomicSuccessRecord: 'backup.restore_committed',
        },
      );
      expect(result).toBe('done');
      expect(calls).toBe(3); // started + succeeded + one retry
      expect(writes[1]).toContain('backup.restore_committed');
    } finally {
      spy.mockRestore();
    }
  });

  it('with atomic proof: started-write failure still blocks the op', async () => {
    let ran = false;
    const ds = { query: () => Promise.reject(new Error('audit down')) };
    await expect(
      runSensitiveWithAudit(
        ds as never,
        entry,
        () => {
          ran = true;
          return Promise.resolve(1);
        },
        {
          multiTransaction: true,
          atomicSuccessRecord: 'backup.restore_committed',
        },
      ),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(ran).toBe(false);
  });
});

describe('Hassan-2: redactAuditDetails scrubs secret-shaped values', () => {
  it('secrets in free text / plain values never persist', () => {
    const bare = 'AbCdEfGh12345678IjKlMnOpQrStUvWxYz987654';
    const out = redactAuditDetails({
      note: 'credential: hunter2value',
      error: 'password is hunter2value',
      plain: bare,
      nested: { msg: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789' },
      amount: 150,
      method: 'cash',
      safetyBackupId: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      session: 'cookie-value-must-not-persist',
      sha256: 'a'.repeat(64),
    }) as Record<string, unknown>;
    const json = JSON.stringify(out);
    expect(json).not.toContain('hunter2value');
    expect(json).not.toContain(bare);
    expect(json).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(out.amount).toBe(150);
    expect(out.method).toBe('cash');
    expect(out.safetyBackupId).toBe('11111111-1111-4111-8111-111111111111');
    // UUID identifiers correlate audit rows; session VALUES do not persist.
    expect(out.sessionId).toBe('22222222-2222-4222-8222-222222222222');
    expect(json).not.toContain('cookie-value-must-not-persist');
    expect(out.sha256).toBe('a'.repeat(64));
  });
});

describe('Hassan-2: canReadAuditTrail is owner-or-explicit-grant', () => {
  it('bare admin and wildcard do not suffice', () => {
    expect(canReadAuditTrail({ role: 'admin' }, OWNER)).toBe(false);
    expect(
      canReadAuditTrail(
        { role: 'admin', email: 'other@example.com', permissions: ['*'] },
        OWNER,
      ),
    ).toBe(false);
  });

  it('platform owner (admin + owner email) and explicit grants pass', () => {
    expect(
      canReadAuditTrail(
        { role: 'admin', email: ' Owner@Example.com ' },
        OWNER,
      ),
    ).toBe(true);
    expect(
      canReadAuditTrail(
        { role: 'employee', permissions: ['admin.audit'] },
        OWNER,
      ),
    ).toBe(true);
    expect(
      canReadAuditTrail(
        { role: 'employee', permissions: ['admin.audit.read'] },
        OWNER,
      ),
    ).toBe(true);
    expect(
      canReadAuditTrail({ role: 'vendor', permissions: [] }, OWNER),
    ).toBe(false);
  });

  it('controller/service wiring enforces it (source pin)', () => {
    const admin = readFileSync(
      join(__dirname, 'admin', 'admin.module.ts'),
      'utf8',
    );
    expect(admin).toContain('canReadAuditTrail(');
    expect(admin).toContain('platformOwnerEmail()');
    expect(admin).toContain(
      'this.svc.listAudit({ q, action, limit, before, beforeId }, u)',
    );
  });
});

describe('Hassan-2: boot fail-closed in production, open locally', () => {
  const failingFactory = () => ({
    connect: () => Promise.reject(new Error('db down')),
    query: () => Promise.resolve({ rows: [] }),
    end: () => Promise.resolve(undefined),
  });

  it('leader-lock error throws in production-like env', async () => {
    await expect(
      acquireBootLeaderLock({
        env: {
          NODE_ENV: 'production',
          DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
        },
        factory: failingFactory,
      }),
    ).rejects.toThrow('refusing ungated boot work');
  });

  it('leader-lock error still fails open locally', async () => {
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      const gate = await acquireBootLeaderLock({
        env: {
          NODE_ENV: 'development',
          DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
        },
        factory: failingFactory,
      });
      expect(gate).toMatchObject({ runBootWork: true, reason: 'lock-error' });
    } finally {
      spy.mockRestore();
    }
  });

  it('transaction pooler without lock URL throws in production', async () => {
    await expect(
      acquireBootLeaderLock({
        env: {
          NODE_ENV: 'production',
          DB_POOL_MODE: 'transaction',
          DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
        },
        factory: failingFactory,
      }),
    ).rejects.toThrow('SCHEDULER_LOCK_DATABASE_URL');
  });

  it('main.ts: auth limiter, owner password, scheduler fail closed (source pin)', () => {
    const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    expect(main).not.toContain('.catch(() => next())');
    expect(main).toContain('authLimiterUnavailable(res)');
    expect(main).toContain('[owner-password] not applied in production');
    const schedAt = main.indexOf('[daily-job] scheduler failed to start:');
    expect(main.slice(schedAt, schedAt + 700)).toContain(
      'if (isProductionLike()) throw e;',
    );
  });

  it('authLimiterUnavailable answers 503 + Retry-After, never next', () => {
    const seen: Record<string, unknown> = {};
    authLimiterUnavailable({
      set: (k, v) => {
        seen[k] = v;
      },
      status: (code) => {
        seen.code = code;
        return {
          json: (body) => {
            seen.body = body;
          },
        };
      },
    });
    expect(seen.code).toBe(503);
    expect(seen['Retry-After']).toBe('60');
  });
});

describe('Hassan-2: HSTS only via Express-resolved req.secure', () => {
  function run(req: Record<string, unknown>) {
    const headers: Record<string, string> = {};
    securityHeadersMiddleware()(
      req as never,
      {
        setHeader: (k: string, v: string) => {
          headers[k] = v;
        },
      },
      () => undefined,
    );
    return headers;
  }

  it('spoofed raw x-forwarded-proto gets no HSTS', () => {
    const h = run({ headers: { 'x-forwarded-proto': 'https' } });
    expect(h['Strict-Transport-Security']).toBeUndefined();
  });

  it('req.secure (trusted proxy hop) gets HSTS; plain HTTP does not', () => {
    expect(run({ secure: true })['Strict-Transport-Security']).toContain(
      'max-age=31536000',
    );
    expect(
      run({ secure: false })['Strict-Transport-Security'],
    ).toBeUndefined();
    expect(run({})['Strict-Transport-Security']).toBeUndefined();
  });
});
