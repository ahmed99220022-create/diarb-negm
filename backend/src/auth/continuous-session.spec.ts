// Continuous-session acceptance tests (2026-12-13) — the 14 checks
// for: sign in once, stay signed in (no periodic password), 10-min
// access auto-renewed by rotating hash-only refresh tokens with reuse
// detection, device registry, risk step-up, central revoke on
// disable/password-change, secure cookie / mobile storage contract.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import {
  AuthService,
  AuthController,
  jwtExpiresInSeconds,
} from './auth.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession } from '../entities';
import {
  serializeRefreshCookie,
  hashRefreshToken,
  ACCESS_TOKEN_TTL_SECONDS,
} from './session-policy';
import { revokeAllUserSessions } from './session-revoke';

const PW = 'Pass2026!x';
let seq = 0;
function isNullOp(v: unknown): boolean {
  return (
    !!v && typeof v === 'object' && (v as { type?: string }).type === 'isNull'
  );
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
      if (isNullOp(v)) return row[k] == null;
      const t = (v as { type?: string })?.type;
      if (t === 'lessThan')
        return Number(row[k] ?? 0) < Number((v as { value: unknown }).value);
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
}
const empty = () => new FakeRepo();
async function makeWorld() {
  const user: { id: string } & Record<string, unknown> = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'a@example.test',
    phone: '01000000001',
    fullName: 'Test User',
    role: 'customer',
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
  const jwt = new JwtService({ secret: 'continuous-session-test-secret' });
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
  const login = () =>
    svc.loginEmail({ email: 'a@example.test', password: PW }, web) as Promise<{
      token: string;
      refreshToken: string;
      sessionId: string;
      accessExpiresIn: number;
    }>;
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
  };
}
const decode = (t: string) =>
  JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()) as {
    exp: number;
    iat: number;
    typ: string;
    sid: string;
  };

describe('continuous sessions — 14 acceptance tests', () => {
  it('1. access token is 10 minutes, typ=access, bound to a session (sid)', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const p = decode(r.token);
    expect(p.exp - p.iat).toBe(ACCESS_TOKEN_TTL_SECONDS);
    expect(p.typ).toBe('access');
    expect(p.sid).toBe(r.sessionId);
    expect(r.accessExpiresIn).toBe(600);
    expect(jwtExpiresInSeconds({})).toBe(600);
    expect(() =>
      jwtExpiresInSeconds({ JWT_EXPIRES_IN_SECONDS: '0' }),
    ).toThrow();
    expect(() =>
      jwtExpiresInSeconds({ JWT_EXPIRES_IN_SECONDS: '2592000' }),
    ).toThrow();
  });

  it('2. login creates a device session; refresh token stored hash-only', async () => {
    const w = await makeWorld();
    const r = await w.login();
    expect(w.sessions.rows).toHaveLength(1);
    expect(w.refreshTokens.rows).toHaveLength(1);
    const row = w.refreshTokens.rows[0];
    expect(row.tokenHash).toBe(hashRefreshToken(r.refreshToken));
    expect(JSON.stringify(w.refreshTokens.rows)).not.toContain(r.refreshToken);
    expect(w.sessions.rows[0].deviceLabel).toBeTruthy();
  });

  it('3. refresh rotates single-use: new pair works, generation advances', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    expect(r2.refreshToken).not.toBe(r.refreshToken);
    expect(r2.sessionId).toBe(r.sessionId);
    const r3 = await w.svc.refresh(r2.refreshToken, w.web);
    expect(r3.token).toBeTruthy();
    expect(
      Math.max(...w.refreshTokens.rows.map((x) => Number(x.generation))),
    ).toBe(2);
  });

  it('4. reuse of a rotated token after leeway revokes family + all sessions', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const other = await w.login();
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    // Age the rotated token past the concurrent-tab leeway, then replay it.
    const used = w.refreshTokens.rows.find((x) => x.usedAt);
    used!.usedAt = new Date(Date.now() - 60_000);
    await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    // Newest token of the family AND the other device are dead too.
    await expect(w.svc.refresh(r2.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.svc.refresh(other.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(w.sessions.rows.every((s) => s.revokedAt)).toBe(true);
    expect(w.notifications.rows.length).toBeGreaterThan(0);
  });

  it('5. concurrent-tab race within leeway refreshes without revoking', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const a = await w.svc.refresh(r.refreshToken, w.web);
    const b = await w.svc.refresh(r.refreshToken, w.web); // same token, seconds later
    expect(a.token).toBeTruthy();
    expect(b.token).toBeTruthy();
    expect(w.sessions.rows[0].revokedAt).toBeFalsy();
  });

  it('6. no inactivity expiry by default: idle far past the retired 180d window still refreshes', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const DAY = 24 * 3600 * 1000;
    // Simulate a device idle 400 days, stored under the retired
    // idle policy (stored expiry already past).
    w.sessions.rows[0].createdAt = new Date(Date.now() - 400 * DAY);
    w.sessions.rows[0].lastUsedAt = new Date(Date.now() - 400 * DAY);
    w.sessions.rows[0].expiresAt = new Date(Date.now() - 220 * DAY);
    w.refreshTokens.rows[0].expiresAt = new Date(Date.now() - 220 * DAY);
    const r2 = await w.svc.refresh(r.refreshToken, w.web);
    expect(r2.token).toBeTruthy();
    expect(r2.refreshToken).not.toBe(r.refreshToken);
    // Stored expiry is now the no-expiry sentinel, not a deadline.
    expect(
      new Date(w.sessions.rows[0].expiresAt as Date).getTime() - Date.now(),
    ).toBeGreaterThan(3650 * DAY);
    const r3 = await w.svc.refresh(r2.refreshToken, w.web);
    expect(r3.token).toBeTruthy();
  });

  it('7. logout revokes this device only; the other device stays signed in', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    await w.svc.logout(w.user.id, a.sessionId, false);
    await expect(w.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow(
      'انتهت جلستك',
    );
    const b2 = await w.svc.refresh(b.refreshToken, w.web);
    expect(b2.token).toBeTruthy();
    await expect(w.guard.canActivate(w.ctxFor(b2.token))).resolves.toBe(true);
  });

  it('8. central revoke (logout-all) kills every session and access token immediately', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    await w.svc.logout(w.user.id, a.sessionId, true);
    await expect(w.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.guard.canActivate(w.ctxFor(b.token))).rejects.toThrow();
    await expect(w.svc.refresh(b.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('9. password change revokes other devices; this device continues rotated', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const b = await w.login();
    const changed = await w.svc.changePassword(
      w.user.id,
      { currentPassword: PW, newPassword: 'NewPass2026!x' },
      a.sessionId,
      w.web,
    );
    expect(changed.token).toBeTruthy();
    expect(changed.refreshToken).toBeTruthy();
    await expect(w.svc.refresh(b.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(); // old refresh burned / reuse path
    const cont = await w.svc.refresh(changed.refreshToken, w.web);
    expect(cont.token).toBeTruthy();
  });

  it('10. admin disable/reset central revoke: sessions revoked + tokenVersion bumped', async () => {
    const w = await makeWorld();
    const a = await w.login();
    const queries: string[] = [];
    const fakeDs = {
      query: (sql: string, params: unknown[]) => {
        queries.push(sql);
        if (sql.includes('auth_sessions')) {
          for (const s of w.sessions.rows)
            if (!s.revokedAt) {
              s.revokedAt = new Date();
              s.revokeReason = params[1];
            }
        }
        if (sql.includes('tokenVersion'))
          w.user.tokenVersion = Number(w.user.tokenVersion) + 1;
        return Promise.resolve([]);
      },
    };
    await revokeAllUserSessions(fakeDs as never, w.user.id, 'admin-suspended');
    expect(queries.some((q) => q.includes('auth_sessions'))).toBe(true);
    expect(w.user.tokenVersion).toBe(1);
    await expect(w.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('11. device registry lists live sessions, flags current, leaks no hashes', async () => {
    const w = await makeWorld();
    const a = await w.login();
    await w.svc.loginEmail(
      { email: 'a@example.test', password: PW },
      {
        ip: '5.6.7.8',
        userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120',
        client: 'mobile',
      },
    );
    const list = await w.svc.listSessions(w.user.id, a.sessionId);
    expect(list.sessions).toHaveLength(2);
    expect(list.sessions.filter((s) => s.current)).toHaveLength(1);
    const json = JSON.stringify(list);
    expect(json).not.toContain('tokenHash');
    expect(json).not.toContain('fingerprintHash');
    expect(json).not.toContain('ipHash');
    // Revoking the other device from the registry works.
    const other = list.sessions.find((s) => !s.current);
    if (!other) throw new Error('other session missing');
    await w.svc.revokeOwnSession(w.user.id, other.id, a.sessionId); // adv5 step-up: fresh login session
    const after = await w.svc.listSessions(w.user.id, a.sessionId);
    expect(after.sessions).toHaveLength(1);
  });

  it('12. fingerprint change flags step-up; sensitive gate blocks until password proof', async () => {
    const w = await makeWorld();
    const r = await w.login();
    const alien = {
      ip: '9.9.9.9',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604',
      client: 'web',
    };
    const r2 = await w.svc.refresh(r.refreshToken, alien);
    expect(r2.stepUpRequired).toBe(true); // ordinary use continues
    await expect(w.svc.assertStepUp(w.user.id, r.sessionId)).rejects.toThrow(
      'STEP_UP_REQUIRED',
    );
    await expect(w.svc.stepUp(w.user.id, r.sessionId, 'wrong')).rejects.toThrow(
      'كلمة المرور',
    );
    const up = await w.svc.stepUp(w.user.id, r.sessionId, PW);
    expect(up.steppedUp).toBe(true);
    await expect(
      w.svc.assertStepUp(w.user.id, r.sessionId),
    ).resolves.toBeUndefined();
    // Stale auth_time also requires step-up.
    w.sessions.rows[0].authTimeAt = new Date(Date.now() - 60 * 60 * 1000);
    await expect(w.svc.assertStepUp(w.user.id, r.sessionId)).rejects.toThrow(
      'STEP_UP_REQUIRED',
    );
  });

  it('13. cookie contract: __Host- HttpOnly/Secure/SameSite=None/Partitioned/Path=/; web body has no refresh, mobile does; CSRF gate', async () => {
    const cookie = serializeRefreshCookie('dnr.x.y', {
      NODE_ENV: 'production',
    });
    for (const part of [
      'HttpOnly',
      'Secure',
      'SameSite=None',
      'Partitioned',
      'Path=/',
      '__Host-dn_refresh=',
    ]) {
      expect(cookie).toContain(part);
    }
    const w = await makeWorld();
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
      assertCookieRequest: (req: { headers: Record<string, string> }) => void;
    };
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    };
    const webReq = {
      headers: { 'x-dn-client': 'web', 'user-agent': 'Chrome' },
      ip: '1.2.3.4',
    };
    const payload = await w.login();
    const delivered = ctrl.deliver({ ...payload }, webReq, res);
    expect(delivered.refreshToken).toBeUndefined();
    expect(String(headers['Set-Cookie'])).toContain('dn_refresh='); // test env = legacy name; prod __Host- above
    // Phase2 track B: header flip on a WEB session must not leak the
    // refresh token into the body; only a mobile SESSION gets body delivery.
    const mobileReq = { headers: { 'x-dn-client': 'mobile' }, ip: '1.2.3.4' };
    const flipped = ctrl.deliver({ ...payload }, mobileReq, {
      setHeader: jest.fn(),
    });
    expect(flipped.refreshToken).toBeUndefined();
    const mobPayload = (await w.svc.loginEmail(
      { email: 'a@example.test', password: PW },
      { ip: '1.2.3.4', userAgent: 'Android', client: 'mobile' },
    )) as { refreshToken: string };
    const deliveredMobile = ctrl.deliver({ ...mobPayload }, mobileReq, {
      setHeader: jest.fn(),
    });
    expect(deliveredMobile.refreshToken).toBe(mobPayload.refreshToken);
    // CSRF: cookie refresh without custom header, or with foreign Origin, is refused.
    expect(() => ctrl.assertCookieRequest({ headers: {} })).toThrow();
    expect(() =>
      ctrl.assertCookieRequest({
        headers: { 'x-dn-client': 'web', origin: 'https://evil.example' },
      }),
    ).toThrow();
    expect(() =>
      ctrl.assertCookieRequest({
        headers: {
          'x-dn-client': 'web',
          origin: 'https://diarb-negm.pages.dev',
        },
      }),
    ).not.toThrow();
  });

  it('14. legacy no-sid token and expired access are rejected; impersonation has no refresh', async () => {
    const w = await makeWorld();
    const legacy = w.jwt.sign({ sub: w.user.id, role: 'customer', tv: 0 });
    await expect(w.guard.canActivate(w.ctxFor(legacy))).rejects.toThrow(
      'انتهت جلستك',
    );
    const r = await w.login();
    const expired = w.jwt.sign(
      {
        sub: w.user.id,
        role: 'customer',
        tv: 0,
        typ: 'access',
        sid: r.sessionId,
      },
      { expiresIn: -10 },
    );
    await expect(w.guard.canActivate(w.ctxFor(expired))).rejects.toThrow();
    // Impersonation payload shape: no refresh token, no session.
    const imp = await (
      w.svc as unknown as {
        authPayload: (
          user: Record<string, unknown>,
          kind: string,
          opts: { impersonatedBy: string; impersonatedByName: string },
        ) => Promise<{
          token: string;
          refreshToken?: string;
          sessionId?: string;
        }>;
      }
    ).authPayload(w.user, 'impersonate', {
      impersonatedBy: 'admin-1',
      impersonatedByName: 'Owner',
    });
    expect(imp.refreshToken).toBeUndefined();
    expect(imp.sessionId).toBeUndefined();
    expect(decode(imp.token).exp - decode(imp.token).iat).toBe(600);
  });
});
