// Idle-fix acceptance (2026-12-14, auth/idle-fix-2026-12-14 off
// 44d053a): no inactivity logout by default for ANY role incl.
// admin. Absolute cap AND idle window are both opt-in env only,
// unset = disabled. A session backdated far past the retired
// admin-30d / others-180d idle windows (createdAt, lastUsedAt AND
// stored expiresAt all past) still refreshes; rotation, reuse,
// revocation, suspension, password-change burn and step-up are
// unchanged. Explicit opt-in idle still works and slides.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { AuthService, AuthController } from './auth.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession } from '../entities';
import {
  refreshIdleMs,
  absoluteSessionCapMs,
  sessionExpiry,
  sessionPolicyExpired,
  serializeRefreshCookie,
  SESSION_NO_EXPIRY_AT,
  REFRESH_COOKIE_MAX_AGE_MS,
} from './session-policy';

const PW = 'Pass2026!x';
const DAY = 24 * 3600 * 1000;
const ENV_KEYS = [
  'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN',
  'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER',
  'AUTH_IDLE_SESSION_DAYS_ADMIN',
  'AUTH_IDLE_SESSION_DAYS_CUSTOMER',
] as const;
let savedEnv: (string | undefined)[] = [];
beforeEach(() => {
  savedEnv = ENV_KEYS.map((k) => process.env[k]);
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  ENV_KEYS.forEach((k, i) => {
    if (savedEnv[i] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[i];
  });
});

let seq = 0;
function opType(v: unknown): string | null {
  return v && typeof v === 'object'
    ? ((v as { type?: string }).type ?? null)
    : null;
}
class FakeRepo {
  rows: Record<string, unknown>[] = [];
  constructor(seed: Record<string, unknown>[] = []) {
    this.rows = seed;
  }
  private match(
    row: Record<string, unknown>,
    where: Record<string, unknown> = {},
  ) {
    return Object.entries(where).every(([k, v]) => {
      const t = opType(v);
      if (t === 'isNull') return row[k] == null;
      const opVal = t ? (v as { value?: unknown }).value : undefined;
      if (t === 'lessThan')
        return (
          row[k] != null &&
          new Date(row[k] as string | Date).getTime() <
            new Date(opVal as string | Date).getTime()
        );
      if (t === 'moreThan')
        return (
          row[k] != null &&
          new Date(row[k] as string | Date).getTime() >
            new Date(opVal as string | Date).getTime()
        );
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
  create(x: Record<string, unknown>) {
    return { ...x };
  }
  save(x: Record<string, unknown>) {
    if (!x.id)
      x.id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
    if (!x.createdAt) x.createdAt = new Date();
    const i = this.rows.findIndex((r) => r.id === x.id);
    if (i >= 0) this.rows[i] = x;
    else this.rows.push(x);
    return Promise.resolve(x);
  }
  update(criteria: Record<string, unknown>, partial: Record<string, unknown>) {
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
  const user: { id: string; status: string } & Record<string, unknown> = {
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
  const jwt = new JwtService({ secret: 'idle-fix-test-secret' });
  const svc = new AuthService(
    users as never,
    empty() as never,
    empty() as never,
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
  const ds = {
    getRepository: (e: unknown) =>
      e === User ? users : e === AuthSession ? sessions : empty(),
  };
  const guard = new JwtAuthGuard(jwt, new Reflector(), {
    get: () => ds,
  } as unknown as ModuleRef);
  const ctxFor = (token: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: `Bearer ${token}` },
          path: '/auth/me',
          method: 'GET',
          url: '/auth/me',
        }),
      }),
    }) as never;
  const web = {
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
    client: 'web',
  };
  const login = () =>
    svc.loginEmail({ email: 'a@example.test', password: PW }, web) as Promise<{
      token: string;
      refreshToken: string;
      sessionId: string;
    }>;
  /** Age the (only) session + its live refresh row by `days`,
   *  including a stored expiry already in the past — exactly the
   *  row shape the retired idle windows would have killed. */
  const backdate = (days: number, storedExpiryDaysAgo = 1) => {
    const s = sessions.rows[0];
    s.createdAt = new Date(Date.now() - days * DAY);
    s.lastUsedAt = new Date(Date.now() - days * DAY);
    s.expiresAt = new Date(Date.now() - storedExpiryDaysAgo * DAY);
    for (const t of refreshTokens.rows) {
      if (!t.usedAt)
        t.expiresAt = new Date(Date.now() - storedExpiryDaysAgo * DAY);
    }
  };
  return {
    user,
    users,
    sessions,
    refreshTokens,
    notifications,
    jwt,
    svc,
    guard,
    ctxFor,
    web,
    login,
    backdate,
  };
}

describe('idle policy: unset by default, opt-in only (mirrors absolute cap)', () => {
  const roles = [
    'admin',
    'customer',
    'vendor',
    'employee',
    'courier',
    null,
    undefined,
    '',
  ];
  it('unset/empty/0/invalid/negative idle env = disabled for ALL roles incl. admin', () => {
    for (const role of roles) {
      expect(refreshIdleMs(role as never, {})).toBe(0);
      expect(
        refreshIdleMs(role as never, {
          AUTH_IDLE_SESSION_DAYS_ADMIN: '',
          AUTH_IDLE_SESSION_DAYS_CUSTOMER: '  ',
        }),
      ).toBe(0);
      expect(
        refreshIdleMs(role as never, {
          AUTH_IDLE_SESSION_DAYS_ADMIN: '0',
          AUTH_IDLE_SESSION_DAYS_CUSTOMER: '0',
        }),
      ).toBe(0);
      expect(
        refreshIdleMs(role as never, {
          AUTH_IDLE_SESSION_DAYS_ADMIN: 'abc',
          AUTH_IDLE_SESSION_DAYS_CUSTOMER: '-5',
        }),
      ).toBe(0);
    }
  });
  it('opt-in idle is per role bucket (admin var does not idle customers and vice versa)', () => {
    expect(refreshIdleMs('admin', { AUTH_IDLE_SESSION_DAYS_ADMIN: '30' })).toBe(
      30 * DAY,
    );
    expect(
      refreshIdleMs('customer', {
        AUTH_IDLE_SESSION_DAYS_ADMIN: '30',
      }),
    ).toBe(0);
    expect(
      refreshIdleMs('vendor', {
        AUTH_IDLE_SESSION_DAYS_CUSTOMER: '180',
      }),
    ).toBe(180 * DAY);
    expect(
      refreshIdleMs('admin', {
        AUTH_IDLE_SESSION_DAYS_CUSTOMER: '180',
      }),
    ).toBe(0);
  });
  it('sessionExpiry: both unset = sentinel; idle-only slides from now; cap-only from creation; both = earlier; past cap = null', () => {
    const now = Date.now();
    expect(sessionExpiry('admin', now - 400 * DAY, now, {})?.getTime()).toBe(
      SESSION_NO_EXPIRY_AT.getTime(),
    );
    expect(
      sessionExpiry('admin', now - 400 * DAY, now, {
        AUTH_IDLE_SESSION_DAYS_ADMIN: '30',
      })?.getTime(),
    ).toBe(now + 30 * DAY);
    expect(
      sessionExpiry('customer', now - 10 * DAY, now, {
        AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '90',
      })?.getTime(),
    ).toBe(now - 10 * DAY + 90 * DAY);
    expect(
      sessionExpiry('admin', now - 80 * DAY, now, {
        AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90',
        AUTH_IDLE_SESSION_DAYS_ADMIN: '30',
      })?.getTime(),
    ).toBe(now - 80 * DAY + 90 * DAY);
    expect(
      sessionExpiry('admin', now - 91 * DAY, now, {
        AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90',
      }),
    ).toBeNull();
    expect(absoluteSessionCapMs('admin', {})).toBe(0);
  });
  it('sessionPolicyExpired: unset never expires however ancient; opt-in idle from lastUsedAt, cap from createdAt', () => {
    const now = Date.now();
    const ancient = {
      createdAt: new Date(now - 5 * 365 * DAY),
      lastUsedAt: new Date(now - 5 * 365 * DAY),
      expiresAt: new Date(now - 4 * 365 * DAY),
    };
    for (const role of roles) {
      expect(sessionPolicyExpired(role as never, ancient, now, {})).toBe(false);
    }
    const idle30 = { AUTH_IDLE_SESSION_DAYS_ADMIN: '30' } as never;
    expect(sessionPolicyExpired('admin', ancient, now, idle30)).toBe(true);
    expect(
      sessionPolicyExpired(
        'admin',
        { ...ancient, lastUsedAt: new Date(now - 29 * DAY) },
        now,
        idle30,
      ),
    ).toBe(false);
    expect(sessionPolicyExpired('customer', ancient, now, idle30)).toBe(false);
    const cap90 = { AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90' } as never;
    expect(
      sessionPolicyExpired(
        'admin',
        { ...ancient, lastUsedAt: new Date(now) },
        now,
        cap90,
      ),
    ).toBe(true);
  });
  it('cookie Max-Age is capped at the browser limit, never the sentinel distance', () => {
    const cookie = serializeRefreshCookie(
      'dnr.x.y',
      { NODE_ENV: 'production' },
      SESSION_NO_EXPIRY_AT.getTime() - Date.now(),
    );
    expect(cookie).toContain(
      `Max-Age=${Math.floor(REFRESH_COOKIE_MAX_AGE_MS / 1000)}`,
    );
    expect(REFRESH_COOKIE_MAX_AGE_MS).toBe(400 * DAY);
  });
});

describe('backdated sessions still refresh when cap+idle unset', () => {
  it('admin idle 400d (> retired 30d), stored expiry past: refresh rotates, guard passes, sentinel stored', async () => {
    const w = await makeWorld('admin');
    const r = await w.login();
    w.backdate(400, 370);
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    expect(r2.token).toBeTruthy();
    expect(r2.refreshToken).not.toBe(r.refreshToken);
    expect(
      new Date(w.sessions.rows[0].expiresAt as string | Date).getTime(),
    ).toBe(SESSION_NO_EXPIRY_AT.getTime());
    await expect(w.guard.canActivate(w.ctxFor(r2.token))).resolves.toBe(true);
    const r3 = await w.svc.refresh(r2.refreshToken, w.web);
    expect(r3.token).toBeTruthy();
  });
  it.each(['customer', 'vendor', 'employee', 'courier'])(
    '%s idle 400d (> retired 180d), stored expiry past: refresh rotates',
    async (role) => {
      const w = await makeWorld(role);
      const r = await w.login();
      w.backdate(400, 220);
      const r2 = await w.svc.refresh(r.refreshToken, w.web);
      expect(r2.token).toBeTruthy();
      expect(r2.refreshToken).not.toBe(r.refreshToken);
      await expect(w.guard.canActivate(w.ctxFor(r2.token))).resolves.toBe(true);
    },
  );
  it('legacy idle session is listed in the device registry and can step up (freshness still gated)', async () => {
    const w = await makeWorld('admin');
    const r = await w.login();
    w.backdate(400, 370);
    const list = await w.svc.listSessions(w.user.id, r.sessionId);
    expect(list.sessions).toHaveLength(1);
    // authTime is stale -> step-up required, but the session itself
    // is live so password proof succeeds instead of a forced logout.
    w.sessions.rows[0].authTimeAt = new Date(Date.now() - 60 * 60 * 1000);
    await expect(w.svc.assertStepUp(w.user.id, r.sessionId)).rejects.toThrow(
      'STEP_UP_REQUIRED',
    );
    const up = await w.svc.stepUp(w.user.id, r.sessionId, PW);
    expect(up.steppedUp).toBe(true);
    await expect(
      w.svc.assertStepUp(w.user.id, r.sessionId),
    ).resolves.toBeUndefined();
  });
  it('login cookie for a no-expiry session carries the capped Max-Age', async () => {
    const w = await makeWorld('admin');
    const ctrl = new AuthController(
      w.svc,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as {
      deliver: (
        payload: Record<string, unknown>,
        req: { headers: Record<string, string>; ip: string },
        res: { setHeader: (k: string, v: string) => void },
      ) => { refreshToken?: string };
    };
    const headers: Record<string, string> = {};
    const payload = await w.login();
    const delivered = ctrl.deliver(
      { ...payload },
      { headers: { 'x-dn-client': 'web' }, ip: '1.2.3.4' },
      {
        setHeader: (k: string, v: string) => {
          headers[k] = v;
        },
      },
    );
    expect(delivered.refreshToken).toBeUndefined();
    expect(String(headers['Set-Cookie'])).toContain(
      `Max-Age=${400 * 24 * 3600}`,
    );
  });
});

describe('explicit opt-in idle still works', () => {
  it('admin idle opt-in 30d: idle 31d refused WITHOUT burning the token; unsetting revives the same token', async () => {
    const w = await makeWorld('admin');
    const r = await w.login();
    w.backdate(31, 1);
    process.env.AUTH_IDLE_SESSION_DAYS_ADMIN = '30';
    await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(w.refreshTokens.rows[0].usedAt).toBeFalsy();
    expect(w.sessions.rows[0].revokedAt).toBeFalsy();
    delete process.env.AUTH_IDLE_SESSION_DAYS_ADMIN;
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    expect(r2.token).toBeTruthy();
  });
  it('customer idle opt-in 180d: idle 181d refused; idle 179d refreshes and slides expiry', async () => {
    const w = await makeWorld('customer');
    const r = await w.login();
    process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER = '180';
    w.backdate(181, 1);
    await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    w.sessions.rows[0].lastUsedAt = new Date(Date.now() - 179 * DAY);
    const before = Date.now();
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    expect(r2.token).toBeTruthy();
    const exp = new Date(
      w.sessions.rows[0].expiresAt as string | Date,
    ).getTime();
    expect(exp).toBeGreaterThanOrEqual(before + 180 * DAY - 5000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 180 * DAY + 5000);
  });
});

describe('security invariants unchanged on backdated sessions', () => {
  it('reuse after leeway still centrally revokes; revoke still kills refresh+guard', async () => {
    const w = await makeWorld('admin');
    const r = await w.login();
    const other = await w.login();
    w.backdate(400, 370); // ages first session only (rows[0])
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    const used = w.refreshTokens.rows.find((x) => x.usedAt);
    used!.usedAt = new Date(Date.now() - 60_000);
    await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.svc.refresh(r2.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.svc.refresh(other.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(w.sessions.rows.every((s) => s.revokedAt)).toBe(true);
  });
  it('suspended backdated session: refresh refused unburned, unsuspend resumes same token', async () => {
    const w = await makeWorld('customer');
    const r = await w.login();
    w.backdate(400, 220);
    w.user.status = 'suspended';
    await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(w.refreshTokens.rows[0].usedAt).toBeFalsy();
    w.user.status = 'active';
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    expect(r2.token).toBeTruthy();
  });
  it('password change on backdated session: old refresh burned (no grace resurrection), other device revoked, new token works', async () => {
    const w = await makeWorld('customer');
    const a = await w.login();
    const b = await w.login();
    w.backdate(400, 220);
    const changed = await w.svc.changePassword(
      w.user.id,
      { currentPassword: PW, newPassword: 'NewPass2026!x' },
      a.sessionId,
      w.web,
    );
    expect(changed.refreshToken).toBeTruthy();
    // Burned generation presented inside the leeway must NOT grace-rotate.
    await expect(w.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(
      w.sessions.rows.find((s) => s.id === a.sessionId)?.revokedAt,
    ).toBeFalsy();
    await expect(w.svc.refresh(b.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    const cont = await w.svc.refresh(changed.refreshToken, w.web);
    expect(cont.token).toBeTruthy();
    expect(
      new Date(
        w.sessions.rows.find((s) => s.id === a.sessionId)?.expiresAt as Date,
      ).getTime(),
    ).toBe(SESSION_NO_EXPIRY_AT.getTime());
  });
  it('prune: unset idle+cap keeps idle-expired session+token, still prunes revoked>7d; opt-in prunes expired', async () => {
    const w = await makeWorld('customer');
    const now = Date.now();
    w.sessions.rows.push(
      {
        id: 's-idle-old',
        userId: w.user.id,
        expiresAt: new Date(now - 220 * DAY),
        revokedAt: null,
      },
      {
        id: 's-revoked-old',
        userId: w.user.id,
        expiresAt: new Date(now + 30 * DAY),
        revokedAt: new Date(now - 8 * DAY),
      },
    );
    w.refreshTokens.rows.push(
      {
        id: 't-idle-old',
        sessionId: 's-idle-old',
        userId: w.user.id,
        expiresAt: new Date(now - 220 * DAY),
      },
      {
        id: 't-revoked-old',
        sessionId: 's-revoked-old',
        userId: w.user.id,
        expiresAt: new Date(now + 30 * DAY),
      },
    );
    await w.svc.pruneExpiredSessions(new Date(now));
    expect(w.sessions.rows.map((s) => s.id)).toEqual(['s-idle-old']);
    expect(w.refreshTokens.rows.map((t) => t.id)).toEqual(['t-idle-old']);
    process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER = '180';
    await w.svc.pruneExpiredSessions(new Date(now));
    expect(w.sessions.rows).toHaveLength(0);
    expect(w.refreshTokens.rows).toHaveLength(0);
  });
});
