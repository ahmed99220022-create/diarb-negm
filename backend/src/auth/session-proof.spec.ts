// Auth remediation team 3 — session proof (base 368a36b).
// Standalone evidence for: 10m access, refresh rotation/reuse,
// concurrent refresh race, revoke one/all (incl. UNEXPIRED access)
// across two instances over shared repos, password-change and
// admin-disable invalidation, mobile channel binding + secure-storage
// contract, retention pruning, and TLS verification not disabled.
// Two "instances" = separate AuthService/JwtAuthGuard/JwtService
// objects (same secret) sharing the same repositories, simulating
// two processes over one DB. Real two-process/PG proof is NOT TESTED
// here (see docs/auth-continuous-sessions.md).
import * as fs from 'fs';
import * as path from 'path';
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { AuthService, AuthController } from './auth.module';
import { AdminService } from '../admin/admin.module';
import { JwtAuthGuard } from '../common';
import { User, AuthSession, Notification } from '../entities';
import { resolveDbSsl } from '../db-config';
import { assertProductionConfig } from '../prod-env';

const PW = 'Pass2026!x';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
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
const decode = (t: string) =>
  JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()) as {
    exp: number;
    iat: number;
    typ: string;
    sid: string;
  };
const unexpired = (t: string) => decode(t).exp * 1000 > Date.now() + 60_000;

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
  const admin: { id: string } & Record<string, unknown> = {
    id: ADMIN_ID,
    email: 'owner@example.test',
    phone: '01000000009',
    fullName: 'Owner',
    role: 'admin',
    status: 'active',
    emailVerified: true,
    phoneVerified: true,
    tokenVersion: 0,
    mustChangePassword: false,
    passwordHash: await bcrypt.hash(PW, 4),
  };
  const users = new FakeRepo([user, admin]);
  const sessions = empty();
  const refreshTokens = empty();
  const notifications = empty();
  const audit = empty();
  const mkInstance = () => {
    const jwt = new JwtService({ secret: 'session-proof-test-secret' });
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
        if (sql.includes('UPDATE auth_sessions')) {
          for (const s of sessions.rows) {
            if (s.userId === params[0] && !s.revokedAt) {
              s.revokedAt = new Date();
              s.revokeReason = params[1];
            }
          }
          return Promise.resolve([]);
        }
        if (sql.includes('UPDATE users') && sql.includes('tokenVersion')) {
          const u = users.rows.find((r) => r.id === params[0]);
          if (u) u.tokenVersion = (Number(u.tokenVersion) || 0) + 1;
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      },
    };
    const guard = new JwtAuthGuard(jwt, new Reflector(), {
      get: () => ds,
    } as unknown as ModuleRef);
    return { jwt, svc, guard, ds };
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
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120',
    client: 'mobile',
  };
  const login = (inst = A, ctx: typeof web = web) =>
    inst.svc.loginEmail(
      { email: 'a@example.test', password: PW },
      ctx,
    ) as Promise<{
      token: string;
      refreshToken: string;
      sessionId: string;
    }>;
  return {
    user,
    admin,
    users,
    sessions,
    refreshTokens,
    notifications,
    audit,
    A,
    B,
    ctxFor,
    web,
    mobile,
    login,
  };
}

describe('session proof — two instances, shared repos', () => {
  it('10m access; rotation single-use; reuse after leeway on B central-revokes A', async () => {
    const w = await makeWorld();
    const r = await w.login(w.A);
    const p = decode(r.token);
    expect(p.exp - p.iat).toBe(600);
    expect(p.typ).toBe('access');
    expect(p.sid).toBe(r.sessionId);
    const r2 = await w.B.svc.refresh(r.refreshToken, w.web);
    expect(r2.refreshToken).not.toBe(r.refreshToken);
    expect(decode(r2.token).exp - decode(r2.token).iat).toBe(600);
    const used = w.refreshTokens.rows.find((x) => x.usedAt);
    used!.usedAt = new Date(Date.now() - 60_000);
    await expect(w.B.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(unexpired(r2.token)).toBe(true);
    await expect(w.A.guard.canActivate(w.ctxFor(r2.token))).rejects.toThrow();
    await expect(w.A.svc.refresh(r2.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('concurrent refresh race across instances: capped branches, no central revoke', async () => {
    const w = await makeWorld();
    const r = await w.login(w.A);
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? w.B : w.A).svc.refresh(r.refreshToken, w.web),
      ),
    );
    const ok = results.filter(
      (
        x,
      ): x is PromiseFulfilledResult<
        Awaited<ReturnType<AuthService['refresh']>>
      > => x.status === 'fulfilled',
    );
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(ok.length).toBeLessThanOrEqual(4); // 1 rotation + <=3 grace
    expect(new Set(ok.map((x) => x.value.refreshToken)).size).toBe(ok.length);
    expect(w.sessions.rows[0].revokedAt).toBeFalsy();
    const cont = await w.B.svc.refresh(ok[0].value.refreshToken, w.web);
    expect(cont.token).toBeTruthy();
  });

  it('revoke one on B kills its UNEXPIRED access on A; revoke-all on B kills the rest', async () => {
    const w = await makeWorld();
    const a = await w.login(w.A);
    const b = await w.login(w.A);
    // Adv5 step-up: revoking another device needs the fresh
    // current session (b) as proof, like continuous-session.spec.
    await w.B.svc.revokeOwnSession(w.user.id, a.sessionId, b.sessionId);
    expect(unexpired(a.token)).toBe(true);
    await expect(w.A.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.A.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await expect(w.A.guard.canActivate(w.ctxFor(b.token))).resolves.toBe(true);
    const b2 = await w.A.svc.refresh(b.refreshToken, w.web);
    await w.B.svc.logout(w.user.id, b.sessionId, true);
    expect(unexpired(b2.token)).toBe(true);
    await expect(w.A.guard.canActivate(w.ctxFor(b2.token))).rejects.toThrow();
    await expect(w.A.svc.refresh(b2.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('password change on A: other device + old access die on B, this device continues rotated', async () => {
    const w = await makeWorld();
    const a = await w.login(w.A);
    const b = await w.login(w.A);
    const changed = await w.A.svc.changePassword(
      w.user.id,
      { currentPassword: PW, newPassword: 'NewPass2026!x' },
      a.sessionId,
      w.web,
    );
    expect(unexpired(b.token)).toBe(true);
    await expect(w.B.guard.canActivate(w.ctxFor(b.token))).rejects.toThrow();
    await expect(w.B.svc.refresh(b.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    expect(unexpired(a.token)).toBe(true);
    await expect(w.B.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.B.guard.canActivate(w.ctxFor(changed.token))).resolves.toBe(
      true,
    );
    const cont = await w.B.svc.refresh(changed.refreshToken, w.web);
    expect(cont.token).toBeTruthy();
  });

  it('admin disable (real setUserStatus): unexpired access + refresh die on both instances; re-activate does not resurrect', async () => {
    const w = await makeWorld();
    const a = await w.login(w.A);
    const adminSid = '33333333-3333-4333-8333-333333333333';
    w.sessions.rows.push({
      id: adminSid,
      userId: ADMIN_ID,
      client: 'web',
      authTimeAt: new Date(),
      stepUpRequired: false,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
      createdAt: new Date(),
    });
    const adminSvc = new AdminService(
      { sendToUser: jest.fn(() => Promise.resolve(undefined)) } as never,
      empty() as never,
      w.users as never,
      empty() as never,
      empty() as never,
      w.audit as never,
      empty() as never,
      empty() as never,
      empty() as never,
      empty() as never,
      w.B.ds as never,
      {} as never,
      {} as never,
    );
    const actor = { id: ADMIN_ID, role: 'admin', sid: adminSid } as never;
    await adminSvc.setUserStatus(w.user.id, 'suspended', actor);
    expect(unexpired(a.token)).toBe(true);
    await expect(w.A.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.B.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.A.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    await adminSvc.setUserStatus(w.user.id, 'active', actor);
    await expect(w.A.guard.canActivate(w.ctxFor(a.token))).rejects.toThrow();
    await expect(w.A.svc.refresh(a.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    const fresh = await w.login(w.B);
    await expect(w.A.guard.canActivate(w.ctxFor(fresh.token))).resolves.toBe(
      true,
    );
  });

  it('mobile channel binding: body only for mobile sessions, cookie only for web, header flip cannot exfiltrate', async () => {
    const w = await makeWorld();
    const webR = await w.login(w.A, w.web);
    const mobR = await w.login(w.A, w.mobile);
    await expect(
      w.B.svc.refresh(webR.refreshToken, w.mobile, 'body'),
    ).rejects.toThrow('انتهت جلستك');
    await expect(
      w.B.svc.refresh(mobR.refreshToken, w.web, 'cookie'),
    ).rejects.toThrow('انتهت جلستك');
    const ctrl = new AuthController(
      w.A.svc,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as {
      deliver: (
        payload: Record<string, unknown>,
        req: { headers: Record<string, string> },
        res: { setHeader: (k: string, v: string) => void },
      ) => { refreshToken?: string };
    };
    const headers: Record<string, string | string[]> = {};
    const res = {
      setHeader: (k: string, v: string | string[]) => {
        headers[k] = v;
      },
    };
    const flipped = ctrl.deliver(
      { ...webR },
      { headers: { 'x-dn-client': 'mobile' } },
      res,
    );
    expect(flipped.refreshToken).toBeUndefined();
    expect([headers['Set-Cookie']].flat().join('; ')).toContain('HttpOnly');
    const mobOut = ctrl.deliver(
      { ...mobR },
      { headers: { 'x-dn-client': 'web' } },
      { setHeader: jest.fn() },
    );
    expect(mobOut.refreshToken).toBe(mobR.refreshToken);
    const rotated = await w.B.svc.refresh(mobR.refreshToken, w.mobile, 'body');
    expect(rotated.refreshToken).not.toBe(mobR.refreshToken);
    expect(rotated.sessionClient).toBe('mobile');
  });

  it('secure-storage contract: web never persists tokens in JS storage; mobile = Keychain/Keystore only', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const frontend = fs.readFileSync(
      path.join(root, 'frontend', 'index.html'),
      'utf8',
    );
    expect(frontend).not.toMatch(/localStorage\.setItem\(\s*TOKEN_KEY/);
    expect(frontend).not.toMatch(
      /localStorage\.setItem\(\s*['"]diarbNegmJwt['"]/,
    );
    expect(frontend).toContain('localStorage.removeItem(TOKEN_KEY)');
    const docs = fs.readFileSync(
      path.join(root, 'docs', 'auth-continuous-sessions.md'),
      'utf8',
    );
    expect(docs).toMatch(/Keychain/);
    expect(docs).toMatch(/Keystore/);
    expect(docs).toMatch(/never AsyncStorage\/localStorage/);
  });

  it('retention pruning: revoked/expired >7d sessions AND their refresh rows go; live + recent stay', async () => {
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
        id: 't-revoked-old',
        sessionId: 's-revoked-old',
        expiresAt: new Date(now + 170 * day),
      },
      {
        id: 't-expired-old',
        sessionId: 's-expired-old',
        expiresAt: new Date(now + 170 * day),
      },
      {
        id: 't-revoked-recent',
        sessionId: 's-revoked-recent',
        expiresAt: new Date(now + 170 * day),
      },
      {
        id: 't-expired',
        sessionId: 's-live',
        expiresAt: new Date(now - 8 * day),
      },
    );
    // Expiry pruning only with an opt-in idle/cap for the bucket.
    process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER = '180';
    try {
      await w.A.svc.pruneExpiredSessions(new Date(now));
    } finally {
      delete process.env.AUTH_IDLE_SESSION_DAYS_CUSTOMER;
    }
    expect(w.sessions.rows.map((s) => s.id).sort()).toEqual([
      's-live',
      's-revoked-recent',
    ]);
    expect(w.refreshTokens.rows.map((t) => t.id).sort()).toEqual([
      't-live',
      't-revoked-recent',
    ]);
  });
});

describe('TLS verification is not disabled', () => {
  it('resolveDbSsl: remote DB always verifies; CA env honoured; localhost stays plain', () => {
    expect(
      resolveDbSsl({
        DATABASE_URL: 'postgres://u:p@db.example.com:5432/db',
      }),
    ).toEqual({ rejectUnauthorized: true });
    expect(
      resolveDbSsl({
        DATABASE_URL: 'postgres://u:p@db.example.com:5432/db?sslmode=disable',
      }),
    ).toEqual({ rejectUnauthorized: true });
    expect(resolveDbSsl({ DB_HOST: 'db.example.com' })).toEqual({
      rejectUnauthorized: true,
    });
    const ca = '-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----';
    expect(
      resolveDbSsl({
        DATABASE_URL: 'postgres://u:p@db.example.com/db',
        DATABASE_SSL_CA: ca,
      }),
    ).toEqual({ rejectUnauthorized: true, ca: ca.replace(/\\n/g, '\n') });
    expect(
      resolveDbSsl({
        DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
      }),
    ).toBeUndefined();
    expect(resolveDbSsl({ DB_HOST: 'localhost' })).toBeUndefined();
    expect(resolveDbSsl({})).toBeUndefined();
  });

  it('no rejectUnauthorized:false / NODE_TLS_REJECT_UNAUTHORIZED in backend src or tools', () => {
    const backend = path.join(__dirname, '..', '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules') walk(p);
          continue;
        }
        if (!/\.(ts|js)$/.test(e.name) || /\.spec\.ts$/.test(e.name)) continue;
        const src = fs.readFileSync(p, 'utf8');
        if (
          /rejectUnauthorized\s*:\s*false/.test(src) ||
          /process\.env\.NODE_TLS_REJECT_UNAUTHORIZED\s*=/.test(src)
        ) {
          offenders.push(path.relative(backend, p));
        }
      }
    };
    walk(path.join(backend, 'src'));
    walk(path.join(backend, 'tools'));
    expect(offenders).toEqual([]);
  });

  it('production config refuses TLS-disabling env', () => {
    const valid = {
      NODE_ENV: 'production',
      PLATFORM_BACKUP_ENABLED: 'true',
      BACKUP_ENCRYPTION_REQUIRED: 'true',
      BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
      JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
      DATABASE_URL: 'postgresql://u:p@host.example.com:5432/db',
      GMAIL_CLIENT_ID: 'a',
      GMAIL_CLIENT_SECRET: 'b',
      GMAIL_REFRESH_TOKEN: 'c',
    };
    expect(() => assertProductionConfig(valid as never)).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...valid,
        DATABASE_URL:
          'postgresql://u:p@host.example.com:5432/db?sslmode=disable',
      }),
    ).toThrow(/sslmode/);
    expect(() =>
      assertProductionConfig({
        ...valid,
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
      }),
    ).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });
});
