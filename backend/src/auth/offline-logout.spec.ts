// auth/offline-logout (base auth/integrated 791b218): offline logout
// must not resurrect via the HttpOnly refresh cookie at next boot.
// Backend half: POST /auth/logout-device completes a device logout
// authenticated by the refresh credential alone (access token lives
// in memory and is gone after reload). Frontend half: persisted
// sid-bound pending-logout flag gates dnRefreshSession() and retries
// the revoke at boot/online. Also pinned here: multi-device and
// multi-instance revocation through that path, impersonation has no
// refresh (backend payload + frontend gate), and the absolute
// session cap stays UNSET by default for every role.
// Two "instances" = separate AuthService/JwtAuthGuard objects over
// shared repositories (one DB), as in session-proof.spec.ts; a real
// two-process/PG proof remains NOT TESTED.
import * as fs from 'fs';
import * as path from 'path';
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { AuthService, AuthController } from './auth.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession, Notification } from '../entities';
import {
  absoluteSessionCapMs,
  sessionExpiry,
  refreshIdleMs,
} from './session-policy';

const PW = 'Pass2026!x';
let seq = 0;
function opType(v: unknown): string | null {
  return v && typeof v === 'object'
    ? ((v as { type?: string }).type ?? null)
    : null;
}
type Row = {
  id?: string;
  sessionId?: string;
  createdAt?: Date;
  revokedAt?: Date | null;
  usedAt?: Date | null;
  [key: string]: unknown;
};
type AuthResult = {
  token: string;
  refreshToken: string;
  sessionId: string;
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
}
const empty = () => new FakeRepo();
const decode = (t: string) =>
  JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()) as {
    imp?: boolean;
    sid?: string;
  };

async function makeWorld() {
  const user: Row & { id: string; email: string; status: string } = {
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
  const mkInstance = () => {
    const jwt = new JwtService({ secret: 'offline-logout-test-secret' });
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
        e === User
          ? users
          : e === AuthSession
            ? sessions
            : e === Notification
              ? notifications
              : empty(),
    };
    const guard = new JwtAuthGuard(jwt, new Reflector(), {
      get: () => ds,
    } as unknown as ModuleRef);
    return { jwt, svc, guard };
  };
  const A = mkInstance();
  const B = mkInstance();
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
  const mobile = {
    ip: '1.2.3.5',
    userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    client: 'mobile',
  };
  const login = (inst: typeof A, ctx: typeof web) =>
    inst.svc.loginEmail(
      { email: user.email, password: PW },
      ctx,
    ) as Promise<AuthResult>;
  return {
    user,
    users,
    sessions,
    refreshTokens,
    A,
    B,
    ctxFor,
    web,
    mobile,
    login,
  };
}

describe('offline logout: logout-device completes the revoke without an access token', () => {
  it('revokes this device only: other device refresh + unexpired access keep working (multi-device)', async () => {
    const w = await makeWorld();
    const dev1 = await w.login(w.A, w.web);
    const dev2 = await w.login(w.A, w.mobile);
    expect(dev1.sessionId).not.toBe(dev2.sessionId);
    // Offline logout on dev1, completed later via cookie alone.
    await expect(
      w.A.svc.logoutDevice(dev1.refreshToken, 'cookie', dev1.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: true });
    // No resurrection: refresh dead, unexpired access dead at guard.
    await expect(
      w.A.svc.refresh(dev1.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow('انتهت جلستك');
    await expect(w.A.guard.canActivate(w.ctxFor(dev1.token))).rejects.toThrow();
    // Other device untouched.
    await expect(w.A.guard.canActivate(w.ctxFor(dev2.token))).resolves.toBe(
      true,
    );
    const rotated = await w.A.svc.refresh(dev2.refreshToken, w.mobile, 'body');
    expect(rotated.token).toBeTruthy();
    expect(rotated.sessionId).toBe(dev2.sessionId);
  });

  it('multi-instance: logout completed on instance B kills access + refresh on instance A immediately', async () => {
    const w = await makeWorld();
    const dev = await w.login(w.A, w.web);
    await expect(w.A.guard.canActivate(w.ctxFor(dev.token))).resolves.toBe(
      true,
    );
    await expect(
      w.B.svc.logoutDevice(dev.refreshToken, 'cookie', dev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: true });
    await expect(w.A.guard.canActivate(w.ctxFor(dev.token))).rejects.toThrow();
    await expect(
      w.A.svc.refresh(dev.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow('انتهت جلستك');
  });

  it('superseded: stale pending logout cannot revoke a newer explicit sign-in on the same browser', async () => {
    const w = await makeWorld();
    const oldDev = await w.login(w.A, w.web);
    const newDev = await w.login(w.A, w.web); // cookie now holds newDev's token
    await expect(
      w.A.svc.logoutDevice(newDev.refreshToken, 'cookie', oldDev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false, superseded: true });
    const rotated = await w.A.svc.refresh(newDev.refreshToken, w.web, 'cookie');
    expect(rotated.sessionId).toBe(newDev.sessionId);
  });

  it('idempotent + oracle-free: absent/unknown/already-revoked all settle the pending flag', async () => {
    const w = await makeWorld();
    const dev = await w.login(w.A, w.web);
    await expect(
      w.A.svc.logoutDevice(null, 'cookie', dev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false });
    await expect(
      w.A.svc.logoutDevice('garbage', 'cookie', dev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false });
    await w.A.svc.logoutDevice(dev.refreshToken, 'cookie', dev.sessionId);
    await expect(
      w.A.svc.logoutDevice(dev.refreshToken, 'cookie', dev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false });
  });

  it('a bare/forged session id revokes nothing (secret hash must match)', async () => {
    const w = await makeWorld();
    const dev = await w.login(w.A, w.web);
    const forged = `dnr.${dev.sessionId}.${'A'.repeat(43)}`;
    await expect(
      w.A.svc.logoutDevice(forged, 'cookie', dev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false });
    const rotated = await w.A.svc.refresh(dev.refreshToken, w.web, 'cookie');
    expect(rotated.sessionId).toBe(dev.sessionId);
  });

  it('channel binding: web token via body / mobile token via cookie revokes nothing', async () => {
    const w = await makeWorld();
    const webDev = await w.login(w.A, w.web);
    const mobDev = await w.login(w.A, w.mobile);
    await expect(
      w.A.svc.logoutDevice(webDev.refreshToken, 'body', webDev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false });
    await expect(
      w.A.svc.logoutDevice(mobDev.refreshToken, 'cookie', mobDev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: false });
    // Correct channels still work afterwards.
    await expect(
      w.A.svc.logoutDevice(webDev.refreshToken, 'cookie', webDev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: true });
    await expect(
      w.A.svc.logoutDevice(mobDev.refreshToken, 'body', mobDev.sessionId),
    ).resolves.toEqual({ loggedOut: true, revoked: true });
  });

  it('controller: cookie logout-device clears the cookie; superseded keeps the new cookie; CSRF gate applies', async () => {
    const w = await makeWorld();
    const dev = await w.login(w.A, w.web);
    const ctrl = new AuthController(
      w.A.svc,
      {} as never,
      {} as never,
      {} as never,
    );
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    };
    const req = {
      headers: {
        cookie: `dn_refresh=${encodeURIComponent(dev.refreshToken)}`,
        'x-dn-client': 'web',
      },
    };
    await expect(
      ctrl.logoutDevice({ sessionId: dev.sessionId }, req, res),
    ).resolves.toEqual({ loggedOut: true, revoked: true });
    expect(headers['Set-Cookie']).toEqual(
      expect.arrayContaining([expect.stringContaining('dn_refresh=;')]),
    );
    expect(headers['Set-Cookie']).toEqual(
      expect.arrayContaining([expect.stringContaining('Max-Age=0')]),
    );
    // Superseded: cookie belongs to a newer session — do not clear it.
    const newDev = await w.login(w.A, w.web);
    const headers2: Record<string, string> = {};
    const res2 = {
      setHeader: (k: string, v: string) => {
        headers2[k] = v;
      },
    };
    const req2 = {
      headers: {
        cookie: `dn_refresh=${encodeURIComponent(newDev.refreshToken)}`,
        'x-dn-client': 'web',
      },
    };
    await expect(
      ctrl.logoutDevice({ sessionId: dev.sessionId }, req2, res2),
    ).resolves.toMatchObject({ superseded: true });
    expect(headers2['Set-Cookie']).toBeUndefined();
    // No x-dn-client header on a cookie call = CSRF gate refuses.
    const req3 = {
      headers: {
        cookie: `dn_refresh=${encodeURIComponent(newDev.refreshToken)}`,
      },
    };
    await expect(ctrl.logoutDevice({}, req3, res2)).rejects.toThrow(
      'طلب غير صالح',
    );
  });
});

describe('impersonation refresh: none, backend or frontend', () => {
  it('impersonation payload carries no refresh token, no session, no sid claim', async () => {
    const w = await makeWorld();
    const imp = await (
      w.A.svc as unknown as {
        authPayload: (
          user: unknown,
          kind: string,
          opts: unknown,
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
    const claims = decode(imp.token);
    expect(claims.imp).toBe(true);
    expect(claims.sid).toBeUndefined();
    expect(w.sessions.rows).toHaveLength(0);
  });

  it('frontend: imp tokens never schedule refresh and dnRefreshSession fails closed while impersonating', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const fe = fs.readFileSync(
      path.join(root, 'frontend', 'index.html'),
      'utf8',
    );
    const setToken = fe.slice(
      fe.indexOf('function setToken'),
      fe.indexOf('function clearToken'),
    );
    expect(setToken).toMatch(/claims\.imp/);
    expect(setToken).toMatch(/clearTimeout\(__dnRefreshTimer\)/);
    const refresh = fe.slice(
      fe.indexOf('function dnRefreshSession'),
      fe.indexOf('function dnShowSessions'),
    );
    expect(refresh.indexOf('cur.imp')).toBeGreaterThan(-1);
    expect(refresh.indexOf('cur.imp')).toBeLessThan(
      refresh.indexOf("'/auth/refresh'"),
    );
  });
});

describe('frontend offline-logout contract', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const fe = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');

  it('pending intent is persisted before any revoke attempt, bound to sid', () => {
    const revoke = fe.slice(
      fe.indexOf('function revokeServerSession'),
      fe.indexOf('function doLogout'),
    );
    // Final merge: intent {sub, sid, lo} persisted before any attempt.
    expect(revoke.indexOf('dnBeginPendingLogout')).toBeGreaterThan(-1);
    expect(revoke.indexOf('dnBeginPendingLogout')).toBeLessThan(
      revoke.lastIndexOf('dnAttemptPendingLogout'),
    );
    expect(fe).toContain("DN_PENDING_LOGOUT_KEY = 'dnPendingLogout_v1'");
    // Flag holds no bearer/refresh credential — sid + revocation
    // nonce only (the nonce authorises revocation, never access).
    expect(fe).toContain('lo: claims.lo ? String(claims.lo) : null');
  });

  it('dnRefreshSession is gated by the pending flag before any refresh fetch (boot cannot resurrect)', () => {
    const refresh = fe.slice(
      fe.indexOf('function dnRefreshSession'),
      fe.indexOf('function dnShowSessions'),
    );
    expect(refresh.indexOf('dnPendingLogout()')).toBeGreaterThan(-1);
    expect(refresh.indexOf('dnPendingLogout()')).toBeLessThan(
      refresh.indexOf("'/auth/refresh'"),
    );
    expect(refresh).toContain('dnAttemptPendingLogout()');
    // Boot goes through the same gated refresh.
    expect(fe).toContain('var __bootAuthP = dnRefreshSession()');
  });

  it('pending revoke retries on online/visibility and other tabs drop their token', () => {
    expect(fe).toMatch(/addEventListener\('online'/);
    expect(fe).toMatch(/addEventListener\('storage'/);
    expect(fe).toContain("'/auth/logout-device'");
  });
});

describe('absolute session cap: UNSET by default for every role', () => {
  const roles = [
    'admin',
    'customer',
    'vendor',
    'courier',
    'employee',
    undefined,
    null,
    '',
  ];
  it('unset/empty/0 env = no cap for any role', () => {
    for (const role of roles) {
      expect(absoluteSessionCapMs(role as never, {})).toBe(0);
      expect(
        absoluteSessionCapMs(role as never, {
          AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '',
          AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '  ',
        }),
      ).toBe(0);
      expect(
        absoluteSessionCapMs(role as never, {
          AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '0',
          AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER: '0',
        }),
      ).toBe(0);
    }
  });
  it('ancient sessions get NO expiry deadline when cap and idle are unset (every role)', () => {
    const now = Date.now();
    const ancient = now - 5 * 365 * 24 * 3600 * 1000;
    for (const role of roles) {
      expect(refreshIdleMs(role as never, {})).toBe(0);
      // Far-future sentinel, never now+30d/180d.
      expect(
        sessionExpiry(role as never, ancient, now, {})?.getTime(),
      ).toBeGreaterThan(now + 3650 * 24 * 3600 * 1000);
    }
  });
  it('opt-in cap still works and stays scoped (admin env does not cap others)', () => {
    const env = { AUTH_ABSOLUTE_SESSION_DAYS_ADMIN: '90' } as NodeJS.ProcessEnv;
    expect(absoluteSessionCapMs('admin', env)).toBe(90 * 24 * 3600 * 1000);
    for (const role of ['customer', 'vendor', 'courier', 'employee']) {
      expect(absoluteSessionCapMs(role, env)).toBe(0);
    }
  });
});

// ── Regression design (2026-12-14): restart-offline, reconnect
// revoke, account-switch cache, suspended reconnect ────────────────
import * as vm from 'vm';

describe('suspended reconnect: refresh refusal must not burn the token or central-revoke', () => {
  it('status flip without session revoke: refresh fails, token unburned, other device intact, unsuspend resumes same token', async () => {
    const w = await makeWorld();
    const dev1 = await w.login(w.A, w.web);
    const dev2 = await w.login(w.A, w.mobile);
    // Direct status flip (no revokeAllUserSessions): the refresh
    // path itself must refuse WITHOUT claiming/burning the presented
    // generation — otherwise a retry >15s later (post-unsuspend)
    // reads as refresh-reuse and central-revokes every device.
    w.user.status = 'suspended';
    await expect(
      w.A.svc.refresh(dev1.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow('انتهت جلستك');
    await expect(
      w.A.svc.refresh(dev2.refreshToken, w.mobile, 'body'),
    ).rejects.toThrow('انتهت جلستك');
    for (const row of w.refreshTokens.rows) expect(row.usedAt).toBeFalsy();
    for (const s of w.sessions.rows) expect(s.revokedAt).toBeFalsy();
    w.user.status = 'active';
    const r1 = await w.A.svc.refresh(dev1.refreshToken, w.web, 'cookie');
    expect(r1.sessionId).toBe(dev1.sessionId);
    const r2 = await w.A.svc.refresh(dev2.refreshToken, w.mobile, 'body');
    expect(r2.sessionId).toBe(dev2.sessionId);
  });

  it('old-generation replay while suspended does not central-revoke the other device', async () => {
    const w = await makeWorld();
    const dev1 = await w.login(w.A, w.web);
    const dev2 = await w.login(w.A, w.mobile);
    await w.A.svc.refresh(dev1.refreshToken, w.web, 'cookie'); // rotate: dev1 token now used
    const used = w.refreshTokens.rows.find(
      (r) => r.sessionId === dev1.sessionId && r.usedAt,
    );
    if (!used) throw new Error('used refresh token row missing');
    used.usedAt = new Date(Date.now() - 60_000); // past reuse leeway
    w.user.status = 'suspended';
    await expect(
      w.A.svc.refresh(dev1.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow('انتهت جلستك');
    for (const s of w.sessions.rows) expect(s.revokedAt).toBeFalsy();
    w.user.status = 'active';
    const r2 = await w.A.svc.refresh(dev2.refreshToken, w.mobile, 'body');
    expect(r2.sessionId).toBe(dev2.sessionId);
  });
});

describe('frontend behavioural: restart offline / reconnect / account switch (VM-extracted real code)', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const fe = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
  const slice = (from: string, to: string) =>
    fe.slice(fe.indexOf(from), fe.indexOf(to));
  const jwt = (claims: Record<string, unknown>) =>
    `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url')}.y`;

  type FetchResult = {
    ok: boolean;
    status: number;
    text: () => Promise<string>;
  };
  type BootApi = {
    dnRefreshSession: () => Promise<unknown>;
    dnAttemptPendingLogout: () => Promise<boolean>;
    dnPendingLogout: () => unknown;
    dnSetPendingLogout: (sid: string) => unknown;
    setToken: (token: string, keepCache?: boolean) => unknown;
    clearToken: () => unknown;
    api: (
      path: string,
      method?: string,
      body?: unknown,
      opts?: unknown,
    ) => Promise<unknown>;
    getCache: () => Record<string, unknown>;
    setCache: (v: Record<string, unknown>) => void;
  };
  function boot(
    storage: Map<string, string>,
    fetchImpl: (url: string, opts?: unknown) => Promise<FetchResult>,
  ) {
    const calls: string[] = [];
    const sandbox: Record<string, unknown> = {
      console,
      clearTimeout,
      atob,
      setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      },
      Promise,
      Date,
      JSON,
      Error,
      API_BASE: 'https://api.test',
      TOKEN_KEY: 'dnToken',
      window: {},
      navigator: {},
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, String(v));
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
      fetch: (url: string, opts?: unknown) => {
        calls.push(url);
        return fetchImpl(url, opts);
      },
      apiAttempt: (p: string) => {
        calls.push(`api:${p}`);
        return Promise.resolve({ ok: true });
      },
    };
    sandbox.window = sandbox; // window.__dnHadSession etc. land on the global
    vm.createContext(sandbox);
    const code = [
      'var __dnRefreshTimer = null; var __dnGetCache = {}; var __dnRefreshPromise = null;',
      slice('function dnApiHeaders', 'function dnAppBasePath'),
      slice('var __dnAccessToken', 'function dnScheduleRefresh'),
      slice('function dnScheduleRefresh', 'function dnShowSessions'),
      slice('function api(path', 'function apiGet'),
      ';({ dnRefreshSession, dnAttemptPendingLogout, dnPendingLogout, dnSetPendingLogout, setToken, clearToken, api, getCache: () => __dnGetCache, setCache: (v) => { __dnGetCache = v; } })',
    ].join('\n');
    return {
      api: vm.runInContext(code, sandbox) as BootApi,
      calls,
      sandbox,
    };
  }
  const okRes = { ok: true, status: 200, text: () => Promise.resolve('{}') };
  const errRes = (status: number) => ({
    ok: false,
    status,
    text: () => Promise.resolve('{"message":"x"}'),
  });

  it('restart while offline: boot refresh never calls /auth/refresh, flag stands, rejects signed-out', async () => {
    const storage = new Map<string, string>();
    const first = boot(storage, () => {
      return Promise.reject(new Error('offline'));
    });
    first.api.dnSetPendingLogout('sid-A'); // logout intent persisted, then browser closed
    const restarted = boot(storage, () => {
      return Promise.reject(new Error('offline'));
    });
    await expect(restarted.api.dnRefreshSession()).rejects.toMatchObject({
      status: 401,
    });
    expect(restarted.calls).toEqual(['https://api.test/auth/logout-device']);
    expect(restarted.api.dnPendingLogout()).toMatchObject({ sid: 'sid-A' });
  });

  it('reconnect: pending revoke completes first, flag clears, session stays signed out (no resurrection refresh)', async () => {
    const storage = new Map<string, string>([
      ['dnPendingLogout_v1', JSON.stringify({ sid: 'sid-A', at: 1 })],
    ]);
    const b = boot(storage, (url: string) =>
      Promise.resolve(
        url.endsWith('/auth/logout-device') ? okRes : errRes(401),
      ),
    );
    await expect(b.api.dnRefreshSession()).rejects.toMatchObject({
      status: 401,
    });
    expect(b.calls).toEqual(['https://api.test/auth/logout-device']);
    expect(b.api.dnPendingLogout()).toBeNull();
    // Next boot probe may refresh, but the cookie is gone server-side: 401, no token minted.
    await expect(b.api.dnRefreshSession()).rejects.toMatchObject({
      status: 401,
    });
    expect(b.calls[1]).toBe('https://api.test/auth/refresh');
  });

  it('reconnect with server 500 on logout-device: flag stands (retry later), refresh still gated', async () => {
    const storage = new Map<string, string>([
      ['dnPendingLogout_v1', JSON.stringify({ sid: 'sid-A', at: 1 })],
    ]);
    const b = boot(storage, () => Promise.resolve(errRes(500)));
    await expect(b.api.dnAttemptPendingLogout()).resolves.toBe(false);
    expect(b.api.dnPendingLogout()).toMatchObject({ sid: 'sid-A' });
    await expect(b.api.dnRefreshSession()).rejects.toMatchObject({
      status: 401,
    });
    expect(b.calls.some((c: string) => c.endsWith('/auth/refresh'))).toBe(
      false,
    );
  });

  it('account switch: session-creating call completes the pending revoke BEFORE login overwrites the cookie', async () => {
    const storage = new Map<string, string>([
      ['dnPendingLogout_v1', JSON.stringify({ sid: 'sid-A', at: 1 })],
    ]);
    const b = boot(storage, () => Promise.resolve(okRes));
    await b.api.api(
      '/auth/login-email',
      'POST',
      { email: 'b@example.test' },
      {},
    );
    expect(b.calls).toEqual([
      'https://api.test/auth/logout-device',
      'api:/auth/login-email',
    ]);
    expect(b.api.dnPendingLogout()).toBeNull();
  });

  it('account switch while revoke still failing: login still proceeds (best effort), flag superseded by new token', async () => {
    const storage = new Map<string, string>([
      ['dnPendingLogout_v1', JSON.stringify({ sid: 'sid-A', at: 1 })],
    ]);
    const b = boot(storage, () => Promise.resolve(errRes(500)));
    await b.api.api('/auth/login', 'POST', {}, {});
    expect(b.calls).toEqual([
      'https://api.test/auth/logout-device',
      'api:/auth/login',
    ]);
    b.api.setToken(jwt({ sid: 'sid-B' }));
    expect(b.api.dnPendingLogout()).toBeNull();
  });

  it('guest browsing with a pending flag is not blocked by the login gate', async () => {
    const storage = new Map<string, string>([
      ['dnPendingLogout_v1', JSON.stringify({ sid: 'sid-A', at: 1 })],
    ]);
    const b = boot(storage, () => Promise.resolve(okRes));
    await b.api.api('/vendors', 'GET', undefined, {});
    expect(b.calls).toEqual(['api:/vendors']);
  });

  it('other-user cache: new session clears GET cache; keepCache only honoured for the SAME sid', () => {
    const b = boot(new Map(), () => Promise.resolve(okRes));
    b.api.setToken(jwt({ sid: 'sid-A' }));
    b.api.setCache({ '/auth/me': { value: 'A-private' } });
    // Same-session refresh (keepCache) preserves.
    b.api.setToken(jwt({ sid: 'sid-A' }), true);
    expect(b.api.getCache()).toEqual({ '/auth/me': { value: 'A-private' } });
    // Different session even with keepCache must not inherit A's cache.
    b.api.setToken(jwt({ sid: 'sid-B' }), true);
    expect(b.api.getCache()).toEqual({});
    b.api.setCache({ '/auth/me': { value: 'B-private' } });
    b.api.clearToken();
    expect(b.api.getCache()).toEqual({});
  });
});
