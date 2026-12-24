// Phase2 track B (auth) hardening — negative tests first.
// Covers: mobile-header refresh-in-body channel binding, step-up tier
// bypasses, refresh grace/race caps, retention pruning, absolute
// session cap, and multi-instance revocation over a shared DB.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { AuthService, AuthController } from './auth.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession } from '../entities';
import {
  stepUpSatisfied,
  absoluteSessionCapMs,
  sessionExpiry,
  refreshIdleMs,
} from './session-policy';
import { assertStepUpFor } from './session-revoke';

const PW = 'Pass2026!x';
let seq = 0;
function opType(v: unknown): string | null {
  return v && typeof v === 'object'
    ? ((v as { type?: string }).type ?? null)
    : null;
}
type Row = {
  id?: string;
  userId?: string;
  createdAt?: Date;
  expiresAt?: Date;
  lastUsedAt?: Date;
  authTimeAt?: Date;
  revokedAt?: Date | null;
  stepUpRequired?: boolean;
  usedAt?: Date | null;
  [key: string]: unknown;
};
type AuthResult = {
  token: string;
  refreshToken: string;
  sessionId: string;
  sessionClient?: string;
};
class FakeRepo {
  rows: Row[] = [];
  constructor(seed: Row[] = []) {
    this.rows = seed;
  }
  private match(row: Row, where: Record<string, unknown> = {}) {
    const cmp = (rv: unknown, ov: unknown): number | null => {
      if (rv instanceof Date && ov instanceof Date)
        return rv.getTime() - ov.getTime();
      if (typeof rv === 'number' && typeof ov === 'number') return rv - ov;
      if (typeof rv === 'string' && typeof ov === 'string')
        return rv < ov ? -1 : rv > ov ? 1 : 0;
      return null;
    };
    return Object.entries(where).every(([k, v]) => {
      const t = opType(v);
      if (t === 'isNull') return row[k] == null;
      if (t === 'lessThan' || t === 'moreThan') {
        const c = cmp(row[k], (v as { value: unknown }).value);
        return c !== null && (t === 'lessThan' ? c < 0 : c > 0);
      }
      return row[k] === v;
    });
  }
  findOne(opts: { where: Record<string, unknown> }) {
    return Promise.resolve(
      this.rows.find((r) => this.match(r, opts.where)) ?? null,
    );
  }
  find(opts: { where?: Record<string, unknown> } = {}) {
    return Promise.resolve(
      this.rows.filter((r) => this.match(r, opts.where ?? {})),
    );
  }
  create(x: Row) {
    return { ...x };
  }
  save(x: Row) {
    if (!x.id)
      x.id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
    if (!x.createdAt) x.createdAt = new Date();
    const i = this.rows.findIndex((r) => r.id === x.id);
    if (i >= 0) this.rows[i] = x;
    else this.rows.push(x);
    return Promise.resolve(x);
  }
  update(criteria: Record<string, unknown>, partial: Row) {
    let affected = 0;
    for (const r of this.rows)
      if (this.match(r, criteria)) {
        Object.assign(r, partial);
        affected++;
      }
    return Promise.resolve({ affected });
  }
  increment(criteria: Record<string, unknown>, field: string, by: number) {
    let affected = 0;
    for (const r of this.rows)
      if (this.match(r, criteria)) {
        r[field] = (Number(r[field]) || 0) + by;
        affected++;
      }
    return Promise.resolve({ affected });
  }
  delete(criteria: Record<string, unknown>) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !this.match(r, criteria));
    return Promise.resolve({ affected: before - this.rows.length });
  }
}
const empty = () => new FakeRepo();

async function makeWorld(role = 'customer') {
  const user: Row & { id: string } = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'a@example.test',
    phone: '01000000001',
    fullName: 'Test User',
    role,
    status: 'active',
    emailVerified: true,
    phoneVerified: true,
    tokenVersion: 0,
    mustChangePassword: false,
    passwordHash: await bcrypt.hash(PW, 4),
  };
  const users = new FakeRepo([user]);
  const sessions = empty();
  const refreshTokens = empty();
  const notifications = empty();
  const employees = empty();
  const jwt = new JwtService({ secret: 'phase2-auth-test-secret' });
  const mkSvc = () =>
    new AuthService(
      users as never,
      empty() as never,
      employees as never,
      empty() as never,
      empty() as never,
      empty() as never,
      { findOne: () => Promise.resolve(null) } as never,
      jwt,
      { sendMail: jest.fn() } as never,
      empty() as never,
      sessions as never,
      refreshTokens as never,
      notifications as never,
    );
  const svc = mkSvc();
  const ds = {
    getRepository: (e: unknown) =>
      e === User ? users : e === AuthSession ? sessions : empty(),
    query: (sql: string, params: unknown[]) => {
      if (sql.includes('FROM auth_sessions')) {
        const s = sessions.rows.find(
          (r) => r.id === params[0] && r.userId === params[1],
        );
        return Promise.resolve(
          s
            ? [
                {
                  authTimeAt: s.authTimeAt,
                  stepUpRequired: s.stepUpRequired,
                  revokedAt: s.revokedAt,
                  expiresAt: s.expiresAt,
                },
              ]
            : [],
        );
      }
      return Promise.resolve([]);
    },
  };
  const guard = new JwtAuthGuard(jwt, new Reflector(), {
    get: () => ds,
  } as unknown as ModuleRef);
  const ctxFor = (token: string, path = '/auth/me', method = 'GET') =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: `Bearer ${token}` },
          path,
          method,
          url: path,
        }),
      }),
    }) as never;
  const web = {
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
    client: 'web',
  };
  const mobile = {
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120',
    client: 'mobile',
  };
  const login = (ctx: typeof web = web) =>
    svc.loginEmail(
      { email: 'a@example.test', password: PW },
      ctx,
    ) as Promise<AuthResult>;
  return {
    user,
    users,
    sessions,
    refreshTokens,
    notifications,
    employees,
    jwt,
    svc,
    mkSvc,
    ds,
    guard,
    ctxFor,
    web,
    mobile,
    login,
  };
}

describe('B1 mobile header / refresh channel binding', () => {
  it('web session: x-dn-client:mobile on refresh does NOT return refresh in body (HttpOnly bypass)', async () => {
    const w = await makeWorld();
    const r = await w.login(w.web);
    const ctrl = new AuthController(
      w.svc,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as {
      refresh: (
        body: unknown,
        req: unknown,
        res: unknown,
      ) => Promise<{ refreshToken?: string }>;
      deliver: (
        payload: unknown,
        req: unknown,
        res: unknown,
      ) => { refreshToken?: string };
    };
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    };
    // XSS-style: cookie presented, header flipped to mobile to exfiltrate body token.
    const req = {
      headers: {
        'x-dn-client': 'mobile',
        cookie: `dn_refresh=${encodeURIComponent(r.refreshToken)}`,
        origin: 'https://diarb-negm.pages.dev',
      },
      ip: '1.2.3.4',
    };
    const out = await ctrl.refresh({}, req, res);
    expect(out.refreshToken).toBeUndefined();
    expect([headers['Set-Cookie']].flat().join(';')).toContain('dn_refresh=');
  });

  it('channel mismatch rejected: body token for web session, cookie token for mobile session', async () => {
    const w = await makeWorld();
    const webR = await w.login(w.web);
    await expect(
      w.svc.refresh(webR.refreshToken, w.mobile, 'body'),
    ).rejects.toThrow('انتهت جلستك');
    const mobR = await w.login(w.mobile);
    expect(mobR.sessionClient).toBe('mobile');
    await expect(
      w.svc.refresh(mobR.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow('انتهت جلستك');
    const ok = (await w.svc.refresh(
      mobR.refreshToken,
      w.mobile,
      'body',
    )) as AuthResult;
    expect(ok.refreshToken).toBeTruthy();
    expect(ok.sessionClient).toBe('mobile');
  });

  it('deliver() keys off session client, not the request header', async () => {
    const w = await makeWorld();
    const ctrl = new AuthController(
      w.svc,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as {
      refresh: (
        body: unknown,
        req: unknown,
        res: unknown,
      ) => Promise<{ refreshToken?: string }>;
      deliver: (
        payload: unknown,
        req: unknown,
        res: unknown,
      ) => { refreshToken?: string };
    };
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    };
    const webPayload = await w.login(w.web);
    const out1 = ctrl.deliver(
      { ...webPayload },
      { headers: { 'x-dn-client': 'mobile' } },
      res,
    );
    expect(out1.refreshToken).toBeUndefined();
    expect([headers['Set-Cookie']].flat().join(';')).toContain('dn_refresh=');
    const mobPayload = await w.login(w.mobile);
    const out2 = ctrl.deliver(
      { ...mobPayload },
      { headers: { 'x-dn-client': 'web' } },
      { setHeader: jest.fn() },
    );
    expect(out2.refreshToken).toBe(mobPayload.refreshToken);
  });
});

describe('B2 step-up tiers — bypass negatives', () => {
  it('logout all=true requires fresh step-up (was a revoke-all bypass)', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    w.sessions.rows.forEach((s) => {
      s.authTimeAt = new Date(Date.now() - 60 * 60 * 1000);
    });
    await expect(w.svc.logout(w.user.id, a.sessionId, true)).rejects.toThrow(
      'STEP_UP_REQUIRED',
    );
    expect(w.sessions.rows.every((s) => !s.revokedAt)).toBe(true);
    await w.svc.stepUp(w.user.id, a.sessionId, PW);
    await expect(
      w.svc.logout(w.user.id, a.sessionId, true),
    ).resolves.toMatchObject({ scope: 'all' });
    await expect(w.svc.refresh(b.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('impersonate without sid is refused, not skipped', async () => {
    const w = await makeWorld('admin');
    await expect(
      w.svc.impersonateEmployee(
        w.user.id,
        '22222222-2222-4222-8222-222222222222',
      ),
    ).rejects.toThrow('STEP_UP_REQUIRED');
    await expect(
      w.svc.impersonateEmployee(
        w.user.id,
        '22222222-2222-4222-8222-222222222222',
        null,
      ),
    ).rejects.toThrow('STEP_UP_REQUIRED');
  });

  it('policy-expired session (opt-in idle) cannot step up; no-sid step-up refused', async () => {
    const w = await makeWorld();
    const r = await w.login();
    // Idle expiry exists only when explicitly configured; with it
    // unset a past stored expiry alone must not block step-up
    // (covered in idle-fix.spec.ts).
    process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER = '30';
    try {
      w.sessions.rows[0].lastUsedAt = new Date(
        Date.now() - 31 * 24 * 3600 * 1000,
      );
      w.sessions.rows[0].expiresAt = new Date(Date.now() - 1000);
      await expect(w.svc.assertStepUp(w.user.id, r.sessionId)).rejects.toThrow(
        'STEP_UP_REQUIRED',
      );
      await expect(w.svc.stepUp(w.user.id, r.sessionId, PW)).rejects.toThrow();
      await expect(w.svc.stepUp(w.user.id, null, PW)).rejects.toThrow();
    } finally {
      delete process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER;
    }
  });

  it('future authTime does not satisfy step-up forever', () => {
    expect(stepUpSatisfied({ authTime: Date.now() + 24 * 3600 * 1000 })).toBe(
      false,
    );
    expect(stepUpSatisfied({ authTime: Date.now() - 1000 })).toBe(true);
  });

  it('shared assertStepUpFor (admin tier-1) fails closed: stale, risky, missing sid', async () => {
    const w = await makeWorld('admin');
    const r = await w.login();
    await expect(
      assertStepUpFor(w.ds as never, w.user.id, r.sessionId),
    ).resolves.toBeUndefined();
    w.sessions.rows[0].authTimeAt = new Date(Date.now() - 60 * 60 * 1000);
    await expect(
      assertStepUpFor(w.ds as never, w.user.id, r.sessionId),
    ).rejects.toThrow('STEP_UP_REQUIRED');
    await expect(
      assertStepUpFor(w.ds as never, w.user.id, null),
    ).rejects.toThrow('STEP_UP_REQUIRED');
    await expect(
      assertStepUpFor(w.ds as never, w.user.id, undefined),
    ).rejects.toThrow('STEP_UP_REQUIRED');
  });

  it('impersonation token cannot list/revoke the employee real sessions', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const imp = w.jwt.sign(
      {
        sub: w.user.id,
        role: 'customer',
        tv: 0,
        typ: 'access',
        imp: true,
        impBy: 'admin',
      },
      { expiresIn: 600 },
    );
    await expect(
      w.guard.canActivate(
        w.ctxFor(imp, '/auth/sessions/' + r.sessionId, 'DELETE'),
      ),
    ).rejects.toThrow();
    await expect(
      w.guard.canActivate(w.ctxFor(imp, '/auth/sessions', 'GET')),
    ).rejects.toThrow();
  });
});

describe('B3 refresh races', () => {
  it('grace (leeway) redemption is capped: fork cannot branch unboundedly within 15s', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const a = (await w.svc.refresh(r.refreshToken, w.web)) as AuthResult;
    expect(a.token).toBeTruthy();
    let ok = 0;
    let dead = 0;
    for (let i = 0; i < 6; i++) {
      try {
        await w.svc.refresh(r.refreshToken, w.web);
        ok++;
      } catch {
        dead++;
      }
    }
    expect(ok).toBeLessThanOrEqual(3);
    expect(dead).toBeGreaterThanOrEqual(3);
    // Cap hit inside leeway = that tab fails, family NOT centrally revoked.
    expect(w.sessions.rows[0].revokedAt).toBeFalsy();
  });

  it('parallel refresh storm: no 429 from success-counting, no central revoke', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => w.svc.refresh(r.refreshToken, w.web)),
    );
    const ok = results.filter((x) => x.status === 'fulfilled').length;
    const msgs = results
      .filter((x) => x.status === 'rejected')
      .map((x) =>
        x.status === 'rejected'
          ? String((x.reason as Error)?.message ?? '')
          : '',
      );
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(ok).toBeLessThanOrEqual(4); // 1 rotation + capped grace
    expect(msgs.join(' ')).not.toMatch(/429|كثيرة/);
    expect(w.sessions.rows[0].revokedAt).toBeFalsy();
  });

  it('rotation extends used-row expiry so reuse detection lives as long as the session', async () => {
    const w = await makeWorld();
    const r = await w.login();
    w.sessions.rows[0].expiresAt = new Date(Date.now() + 1000);
    w.refreshTokens.rows[0].expiresAt = new Date(Date.now() + 1000);
    await w.svc.refresh(r.refreshToken, w.web);
    const used = w.refreshTokens.rows.find((x) => x.usedAt);
    expect(new Date(used!.expiresAt!).getTime() - Date.now()).toBeGreaterThan(
      170 * 24 * 3600 * 1000,
    );
  });
});

describe('B4 retention pruning', () => {
  it('prunes revoked>7d even with future expiry, expired>7d, refresh expired>7d; keeps live', async () => {
    const w = await makeWorld();
    const now = Date.now();
    const day = 24 * 3600 * 1000;
    w.sessions.rows.push(
      {
        id: 's-live',
        userId: w.user.id,
        expiresAt: new Date(now + 30 * day),
        revokedAt: null,
      },
      {
        id: 's-revoked-old',
        userId: w.user.id,
        expiresAt: new Date(now + 170 * day),
        revokedAt: new Date(now - 8 * day),
      },
      {
        id: 's-expired-old',
        userId: w.user.id,
        expiresAt: new Date(now - 8 * day),
        revokedAt: null,
      },
      {
        id: 's-revoked-recent',
        userId: w.user.id,
        expiresAt: new Date(now + 170 * day),
        revokedAt: new Date(now - 1 * day),
      },
    );
    w.refreshTokens.rows.push(
      {
        id: 't-live',
        sessionId: 's-live',
        expiresAt: new Date(now + 30 * day),
      },
      {
        id: 't-old',
        sessionId: 's-expired-old',
        expiresAt: new Date(now - 8 * day),
      },
    );
    // Expiry pruning applies only with an opt-in idle/cap for the
    // bucket; unset keeps idle sessions (idle-fix.spec.ts).
    process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER = '180';
    let r: { deleted: number };
    try {
      r = await w.svc.pruneExpiredSessions(new Date(now));
    } finally {
      delete process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER;
    }
    expect(r.deleted).toBe(3);
    expect(w.sessions.rows.map((s) => s.id).sort()).toEqual([
      's-live',
      's-revoked-recent',
    ]);
    expect(w.refreshTokens.rows.map((t) => t.id)).toEqual(['t-live']);
  });
});

describe('B5 absolute session cap (unset by default, env opt-in only)', () => {
  const DAY = 24 * 3600 * 1000;
  const CAP_KEYS = [
    'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN',
    'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER',
  ] as const;
  /** Run with exactly these cap env vars (absent key = unset), restoring
   *  the process env afterwards so tests are hermetic. */
  async function withCapEnv<T>(
    vars: Partial<Record<(typeof CAP_KEYS)[number], string>>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const saved = CAP_KEYS.map((k) => process.env[k]);
    try {
      for (const k of CAP_KEYS) {
        if (vars[k] === undefined) delete process.env[k];
        else process.env[k] = vars[k];
      }
      return await fn();
    } finally {
      CAP_KEYS.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  }

  it('policy: unset/empty/0 = no cap for ALL roles incl. admin (no hard-coded 90d)', () => {
    for (const role of [
      'admin',
      'customer',
      'vendor',
      'employee',
      'courier',
      null,
      undefined,
    ]) {
      expect(absoluteSessionCapMs(role, {})).toBe(0);
      expect(
        absoluteSessionCapMs(role, {
          AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '',
          AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '  ',
        }),
      ).toBe(0);
      expect(
        absoluteSessionCapMs(role, {
          AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '0',
          AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '0',
        }),
      ).toBe(0);
    }
  });

  it('policy: cap exists only when configured via env, per role bucket', () => {
    expect(
      absoluteSessionCapMs('admin', {
        AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90',
      }),
    ).toBe(90 * DAY);
    expect(
      absoluteSessionCapMs('customer', {
        AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '365',
      }),
    ).toBe(365 * DAY);
    // Admin var does not cap customers and vice versa.
    expect(
      absoluteSessionCapMs('customer', {
        AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90',
      }),
    ).toBe(0);
    expect(
      absoluteSessionCapMs('admin', {
        AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '365',
      }),
    ).toBe(0);
  });

  it('sessionExpiry: unset cap+idle = no deadline even for ancient admin session; configured cap clamps then expires', () => {
    const now = Date.now();
    const created = now - 400 * DAY;
    // Unset: no 30d/180d idle, no cap — far-future sentinel.
    expect(refreshIdleMs('admin', {})).toBe(0);
    expect(refreshIdleMs('customer', {})).toBe(0);
    expect(sessionExpiry('admin', created, now, {})?.getTime()).toBeGreaterThan(
      now + 3650 * DAY,
    );
    expect(
      sessionExpiry('customer', created, now, {})?.getTime(),
    ).toBeGreaterThan(now + 3650 * DAY);
    // Configured 90d admin cap: clamps inside the window, null past it.
    const env90 = { AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90' } as never;
    expect(sessionExpiry('admin', now - 80 * DAY, now, env90)?.getTime()).toBe(
      now - 80 * DAY + 90 * DAY,
    );
    expect(sessionExpiry('admin', now - 91 * DAY, now, env90)).toBeNull();
  });

  it('admin session stays continuous when cap unset (400d old, rotation + reuse detection unaffected)', async () => {
    await withCapEnv({}, async () => {
      const w = await makeWorld('admin');
      const r = await w.login();
      w.sessions.rows[0].createdAt = new Date(Date.now() - 400 * DAY);
      const r2 = (await w.svc.refresh(r.refreshToken, w.web)) as AuthResult;
      expect(r2.token).toBeTruthy();
      expect(r2.refreshToken).not.toBe(r.refreshToken); // rotation still happens
      const r3 = (await w.svc.refresh(r2.refreshToken, w.web)) as AuthResult;
      expect(r3.token).toBeTruthy();
      // Reuse of the long-rotated original token still centrally revokes.
      const used = w.refreshTokens.rows.find((x) => x.usedAt);
      used!.usedAt = new Date(Date.now() - 60_000);
      await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
        'انتهت جلستك',
      );
      expect(w.sessions.rows[0].revokedAt).toBeTruthy();
    });
  });

  it('configured admin cap: session older than cap cannot refresh despite sliding idle', async () => {
    await withCapEnv({ AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90' }, async () => {
      const w = await makeWorld('admin');
      const r = await w.login();
      w.sessions.rows[0].createdAt = new Date(Date.now() - 91 * DAY);
      w.sessions.rows[0].expiresAt = new Date(Date.now() + 10 * DAY);
      w.refreshTokens.rows[0].expiresAt = new Date(Date.now() + 10 * DAY);
      await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
        'انتهت جلستك',
      );
    });
  });

  it('configured customer cap: session older than cap cannot refresh; unset stays continuous (400d)', async () => {
    await withCapEnv(
      { AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '30' },
      async () => {
        const w = await makeWorld('customer');
        const r = await w.login();
        w.sessions.rows[0].createdAt = new Date(Date.now() - 31 * DAY);
        w.sessions.rows[0].expiresAt = new Date(Date.now() + 10 * DAY);
        w.refreshTokens.rows[0].expiresAt = new Date(Date.now() + 10 * DAY);
        await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
          'انتهت جلستك',
        );
      },
    );
    await withCapEnv({}, async () => {
      const w = await makeWorld('customer');
      const r = await w.login();
      w.sessions.rows[0].createdAt = new Date(Date.now() - 400 * DAY);
      const r2 = (await w.svc.refresh(r.refreshToken, w.web)) as AuthResult;
      expect(r2.token).toBeTruthy();
    });
  });
});

describe('B6 multi-instance revocation (shared DB, separate processes simulated)', () => {
  it('revoke on instance B kills guard+refresh on instance A immediately', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const svcB = w.mkSvc();
    await svcB.logout(w.user.id, a.sessionId, false);
    await expect(w.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('rotation on A + reuse after leeway on B centrally revokes everywhere', async () => {
    const w = await makeWorld();
    const svcB = w.mkSvc();
    const a = await w.login();
    const other = await w.login();
    const a2 = (await w.svc.refresh(a.refreshToken, w.web)) as AuthResult;
    const used = w.refreshTokens.rows.find((x) => x.usedAt);
    used!.usedAt = new Date(Date.now() - 60_000);
    await expect(svcB.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.guard.canActivate(w.ctxFor(a2.token))).rejects.toThrow();
    await expect(w.svc.refresh(other.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });
});
