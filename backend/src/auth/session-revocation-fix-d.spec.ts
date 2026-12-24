// Fix D (2026-12-15) — regression tests for the session-revocation
// FAILs in diarb-negm-phase56-detailed-D-session-revocation:
//  §7 updateRole / company-courier permission changes must close
//     affected SSE streams (permissions-changed resync);
//  §8 impersonation tokens bound to owner sid+tv — owner revoke-all
//     / per-device revoke / disable kills them immediately;
//  §10 revoke atomicity + login-racing-revoke cannot refresh;
//  §9 DB-backed lockout counter shared across instances;
//  cap UNSET / idle OFF unchanged.
import { JwtService } from '@nestjs/jwt';
import { Reflector, ModuleRef } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.module';
import { revokeAllUserSessions } from './session-revoke';
import { sessionPolicyExpired } from './session-policy';
import { JwtAuthGuard } from '../common';
import { User, AuthSession } from '../entities';
import { AdminService } from '../admin/admin.module';
import { PeopleService } from '../people/people.module';
import { RealtimeService } from '../push/push.module';
import { DbSharedLimiter } from '../scale/shared-limiter';

const OWNER = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OWNER_SID = '33333333-3333-4333-8333-333333333333';
const EMP_SID = '44444444-4444-4444-8444-444444444444';
const ROLE_ID = '55555555-5555-4555-8555-555555555555';
const COURIER_ID = '66666666-6666-4666-8666-666666666666';
const PW = 'Pass2026!x';

// ---------- §7a updateRole closes every holder ----------
describe('Fix D §7: updateRole SSE resync', () => {
  const world = (roleName: string) => {
    const closeUser = jest.fn();
    const role = {
      id: ROLE_ID,
      name: roleName,
      permissions: ['a'],
      description: null,
    };
    const usersFind = jest.fn((q: { where: unknown[] }) => {
      void q;
      return Promise.resolve([{ id: 'h1' }, { id: 'h2' }, { id: 'h1' }]);
    });
    const fakeThis: Record<string, unknown> = {
      assertGrantOwnerOnly: () => Promise.resolve(undefined),
      ds: {
        query: () =>
          Promise.resolve([
            {
              authTimeAt: new Date(),
              stepUpRequired: false,
              revokedAt: null,
              expiresAt: new Date(Date.now() + 1e9),
              createdAt: new Date(),
              lastUsedAt: new Date(),
              userRole: 'admin',
            },
          ]),
      },
      roles: {
        findOne: () => Promise.resolve(role),
        save: (r: unknown) => Promise.resolve(r),
      },
      users: { find: usersFind },
      audit: {
        create: (x: unknown) => x,
        save: (x: unknown) => Promise.resolve(x),
      },
      realtime: { closeUser },
      permsOf: (p: unknown) => p,
      presentRole: (r: unknown) => r,
      auditBackupPermissionChange: () => Promise.resolve(undefined),
      assertBackupNotOnBaseRole: (
        AdminService.prototype as never as Record<string, unknown>
      ).assertBackupNotOnBaseRole,
    };
    return { fakeThis, closeUser, usersFind };
  };
  const admin = { id: OWNER, sid: OWNER_SID, role: 'admin' } as never;
  type UpdateRole = (
    this: Record<string, unknown>,
    id: string,
    dto: { permissions: string[] },
    admin: unknown,
  ) => Promise<unknown>;

  it('custom role: every holder (id + legacy name) closed once', async () => {
    const w = world('role-support');
    await (AdminService.prototype.updateRole as unknown as UpdateRole).call(
      w.fakeThis,
      ROLE_ID,
      { permissions: ['b'] },
      admin,
    );
    expect(w.closeUser.mock.calls).toEqual([
      ['h1', 'permissions-changed'],
      ['h2', 'permissions-changed'],
    ]);
    const where = w.usersFind.mock.calls[0][0].where;
    expect(where).toContainEqual({ customRoleId: ROLE_ID });
    expect(where).toContainEqual({ customRoleId: 'role-support' });
  });

  it('base role: holders by DB role are included too', async () => {
    const w = world('vendor');
    await (AdminService.prototype.updateRole as unknown as UpdateRole).call(
      w.fakeThis,
      ROLE_ID,
      { permissions: ['orders.view'] },
      admin,
    );
    const where = w.usersFind.mock.calls[0][0].where;
    expect(where).toContainEqual({ role: 'vendor' });
    expect(w.closeUser).toHaveBeenCalledTimes(2);
  });
});

// ---------- §7b company-courier permission set/remove ----------
describe('Fix D §7: company-courier SSE resync', () => {
  const world = () => {
    const closeUser = jest.fn();
    const user = { id: OWNER, role: 'vendor', sid: OWNER_SID };
    const courier = {
      id: COURIER_ID,
      userId: EMP,
      companyId: 'co-1',
      company: 'x',
      affiliationSource: 'company',
    };
    const fakeThis: Record<string, unknown> = {
      vendorCompanyOrThrow: () =>
        Promise.resolve({
          vendor: {
            id: 'v-1',
            ownerId: OWNER,
            activityFrozen: false,
            nameAr: 'نشاط',
          },
          company: { id: 'co-1', name: 'شركة', ownerUserId: OWNER },
        }),
      couriers: {
        findOne: () => Promise.resolve(courier),
        save: (c: unknown) => Promise.resolve(c),
      },
      team: {
        findOne: () =>
          Promise.resolve({ id: 't-1', permissions: [], status: 'active' }),
        save: (r: Record<string, unknown>) =>
          Promise.resolve({ id: 't-1', ...r }),
        delete: () => Promise.resolve({ affected: 1 }),
      },
      cleanTeamPermissions: () => [],
      // Unified locked-tx path: ds.transaction with advisory lock +
      // pessimistic row lock; fake tx mirrors the team/audit repos.
      // ds.query serves the Tier-1 step-up session lookup (fresh).
      ds: {
        query: () =>
          Promise.resolve([
            {
              authTimeAt: new Date(),
              stepUpRequired: false,
              revokedAt: null,
              expiresAt: new Date(Date.now() + 1e9),
              createdAt: new Date(),
              lastUsedAt: new Date(),
              userRole: 'vendor',
            },
          ]),
        transaction: (fn: (tx: unknown) => Promise<unknown>) =>
          Promise.resolve(
            fn({
              query: () => Promise.resolve([]),
              findOne: (e: { name?: string }) =>
                Promise.resolve(
                  e?.name === 'Courier'
                    ? courier
                    : {
                        id: 't-1',
                        vendorId: 'v-1',
                        userId: EMP,
                        role: 'courier',
                        permissions: [],
                        permissionWindows: [],
                        status: 'active',
                        expiresAt: null,
                      },
                ),
              create: (_e: unknown, dto: Record<string, unknown>) => ({
                ...dto,
              }),
              delete: () => Promise.resolve({ affected: 1 }),
              save: (r: Record<string, unknown>) =>
                Promise.resolve({ id: 't-1', ...r }),
            }),
          ),
      },
      notify: () => Promise.resolve(undefined),
      audit: {
        create: (x: unknown) => x,
        save: (x: unknown) => Promise.resolve(x),
      },
      auditActorName: () => Promise.resolve('مالك'),
      courierView: (c: unknown) => c,
      realtime: { closeUser },
    };
    return { fakeThis, closeUser, user };
  };

  it('setCompanyCourierPermissions closes the courier stream', async () => {
    const w = world();
    type SetPerms = (
      this: Record<string, unknown>,
      vendorId: string,
      user: unknown,
      courierId: string,
      perms: unknown[],
    ) => Promise<unknown>;
    await (
      PeopleService.prototype
        .setCompanyCourierPermissions as unknown as SetPerms
    ).call(w.fakeThis, 'v-1', w.user, COURIER_ID, []);
    expect(w.closeUser.mock.calls).toEqual([[EMP, 'permissions-changed']]);
  });

  it('removeCompanyCourier closes the courier stream', async () => {
    const w = world();
    type RemoveCourier = (
      this: Record<string, unknown>,
      vendorId: string,
      user: unknown,
      courierId: string,
    ) => Promise<unknown>;
    await (
      PeopleService.prototype.removeCompanyCourier as unknown as RemoveCourier
    ).call(w.fakeThis, 'v-1', w.user, COURIER_ID);
    expect(w.closeUser.mock.calls).toEqual([[EMP, 'permissions-changed']]);
  });
});

// ---------- §8 impersonation binding ----------
describe('Fix D §8: impersonation bound to owner session + tv', () => {
  const jwt = new JwtService({ secret: 'fix-d-test-secret' });
  const world = () => {
    const owner: Record<string, unknown> = {
      id: OWNER,
      status: 'active',
      role: 'admin',
      // Platform Owner identity (audit2: act-as is owner-only).
      email: 'ahmed99220022@gmail.com',
      tokenVersion: 3,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
      phone: null,
    };
    const emp: Record<string, unknown> = {
      id: EMP,
      status: 'active',
      role: 'customer',
      tokenVersion: 0,
      mustChangePassword: false,
      emailVerified: true,
      phoneVerified: true,
      phone: null,
    };
    const ownerSess: Record<string, unknown> = {
      id: OWNER_SID,
      userId: OWNER,
      revokedAt: null,
      expiresAt: new Date(Date.UTC(9999, 11, 31)),
      createdAt: new Date(),
      lastUsedAt: new Date(),
    };
    const users = {
      findOne: ({ where }: never) =>
        Promise.resolve(
          [owner, emp].find((u) => u.id === (where as { id: string }).id) ??
            null,
        ),
    };
    const sessions = {
      findOne: ({ where }: never) =>
        Promise.resolve(
          (where as { id: string }).id === OWNER_SID ? ownerSess : null,
        ),
    };
    const ds = {
      getRepository: (e: unknown) => (e === User ? users : sessions),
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
    const impToken = (extra: Record<string, unknown> = {}) =>
      jwt.sign(
        {
          sub: EMP,
          role: 'customer',
          tv: 0,
          typ: 'access',
          imp: true,
          impBy: OWNER,
          impSid: OWNER_SID,
          impTv: 3,
          ...extra,
        },
        { expiresIn: 600 },
      );
    return { owner, emp, ownerSess, guard, ctxFor, impToken };
  };

  it('live binding passes; owner tv bump (logout-all/pw change) kills it', async () => {
    const w = world();
    await expect(w.guard.canActivate(w.ctxFor(w.impToken()))).resolves.toBe(
      true,
    );
    w.owner.tokenVersion = 4;
    await expect(w.guard.canActivate(w.ctxFor(w.impToken()))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('owner per-device revoke of impSid kills it', async () => {
    const w = world();
    w.ownerSess.revokedAt = new Date();
    await expect(w.guard.canActivate(w.ctxFor(w.impToken()))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('owner disable / demotion kills it', async () => {
    const w = world();
    w.owner.status = 'suspended';
    await expect(w.guard.canActivate(w.ctxFor(w.impToken()))).rejects.toThrow(
      'انتهت جلستك',
    );
    w.owner.status = 'active';
    w.owner.role = 'customer';
    await expect(w.guard.canActivate(w.ctxFor(w.impToken()))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('pre-fix token without impSid/impTv fails closed', async () => {
    const w = world();
    const legacy = jwt.sign(
      {
        sub: EMP,
        role: 'customer',
        tv: 0,
        typ: 'access',
        imp: true,
        impBy: OWNER,
      },
      { expiresIn: 600 },
    );
    await expect(w.guard.canActivate(w.ctxFor(legacy))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('employee revoke-all (employee tv bump) still kills it', async () => {
    const w = world();
    w.emp.tokenVersion = 1;
    await expect(w.guard.canActivate(w.ctxFor(w.impToken()))).rejects.toThrow(
      'انتهت جلستك',
    );
  });

  it('SSE: owner closeUser / closeSession(impSid) closes imp stream, own stream lives', () => {
    const rt = new RealtimeService(undefined);
    const collect = (userId: string, opts: Record<string, unknown>) => {
      let completed = false;
      const sub = rt.stream(userId, opts).subscribe({
        complete: () => {
          completed = true;
        },
      });
      return {
        sub,
        get completed() {
          return completed;
        },
      };
    };
    const imp = collect(EMP, {
      tokenVersion: 0,
      sid: null,
      impBy: OWNER,
      impSid: OWNER_SID,
      impTv: 3,
      expiresAtMs: Date.now() + 600000,
    });
    const own = collect(EMP, { tokenVersion: 0, sid: EMP_SID });
    rt.closeSession(OWNER, 'some-other-sid', 'logout');
    expect(imp.completed).toBe(false);
    rt.closeSession(OWNER, OWNER_SID, 'logout');
    expect(imp.completed).toBe(true);
    expect(own.completed).toBe(false);
    const imp2 = collect(EMP, {
      tokenVersion: 0,
      sid: null,
      impBy: OWNER,
      impSid: OWNER_SID,
      impTv: 3,
      expiresAtMs: Date.now() + 600000,
    });
    rt.closeUser(OWNER, 'logout-all');
    expect(imp2.completed).toBe(true);
    expect(own.completed).toBe(false);
    own.sub.unsubscribe();
    return Promise.resolve();
  });

  it('SSE sweep: owner tv bump closes imp stream within one sweep', async () => {
    const users = [
      {
        id: EMP,
        status: 'active',
        tokenVersion: 0,
        mustChangePassword: false,
        role: 'customer',
      },
      {
        id: OWNER,
        status: 'active',
        tokenVersion: 4,
        mustChangePassword: false,
        role: 'admin',
      },
    ];
    const sess = [
      {
        id: OWNER_SID,
        userId: OWNER,
        revokedAt: null,
        expiresAt: new Date(Date.UTC(9999, 11, 31)),
        createdAt: new Date(),
        lastUsedAt: new Date(),
      },
    ];
    const repo = (rows: Record<string, unknown>[]) => ({
      find: (opts: { where: { id: { value: unknown[] } } }) =>
        Promise.resolve(rows.filter((r) => opts.where.id.value.includes(r.id))),
    });
    const ds = {
      getRepository: (e: unknown) => (e === User ? repo(users) : repo(sess)),
    };
    const rt = new RealtimeService(ds as never);
    let completed = false;
    rt.stream(EMP, {
      tokenVersion: 0,
      sid: null,
      impBy: OWNER,
      impSid: OWNER_SID,
      impTv: 3,
      expiresAtMs: Date.now() + 600000,
    }).subscribe({
      complete: () => {
        completed = true;
      },
    });
    await rt.revalidateNow();
    expect(completed).toBe(true);
  });
});

// ---------- §10 atomicity + login race ----------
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
      x.id = `00000000-0000-4000-8000-${String(this.rows.length + 1).padStart(12, '0')}`;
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

async function authWorld() {
  const user: Record<string, unknown> = {
    id: EMP,
    email: 'a@example.test',
    phone: '01000000001',
    fullName: 'Test',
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
  const jwt = new JwtService({ secret: 'fix-d-auth-secret' });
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
    empty() as never,
  );
  const web = {
    ip: '1.2.3.4',
    userAgent: 'Mozilla/5.0 Chrome/120',
    client: 'web',
  };
  return { user, users, sessions, refreshTokens, jwt, svc, web };
}

describe('Fix D §10: login racing revoke cannot resurrect', () => {
  type AuthResult = { token: string; refreshToken: string; sessionId: string };
  it('session carries mint tv; tv bump that missed the row kills refresh + guard', async () => {
    const w = await authWorld();
    const r = (await w.svc.loginEmail(
      { email: 'a@example.test', password: PW },
      w.web,
    )) as AuthResult;
    expect(w.sessions.rows[0].tokenVersion).toBe(0);
    // Central revoke commits AFTER this session row was created but
    // its snapshot missed the row: tv moves, row stays unrevoked.
    w.user.tokenVersion = 1;
    await expect(w.svc.refresh(r.refreshToken, w.web)).rejects.toThrow(
      'انتهت جلستك',
    );
    const ds = {
      getRepository: (e: unknown) =>
        e === User ? w.users : e === AuthSession ? w.sessions : empty(),
    };
    const guard = new JwtAuthGuard(w.jwt, new Reflector(), {
      get: () => ds,
    } as unknown as ModuleRef);
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: `Bearer ${r.token}` },
          path: '/auth/me',
          method: 'GET',
          url: '/auth/me',
        }),
      }),
    } as never;
    await expect(guard.canActivate(ctx)).rejects.toThrow('انتهت جلستك');
  });

  it('normal refresh + password-change current device keep working under new tv', async () => {
    const w = await authWorld();
    const r = (await w.svc.loginEmail(
      { email: 'a@example.test', password: PW },
      w.web,
    )) as AuthResult;
    const r2 = (await w.svc.refresh(r.refreshToken, w.web)) as AuthResult;
    expect(r2.sessionId).toBe(r.sessionId);
    const changed = (await w.svc.changePassword(
      EMP,
      { currentPassword: PW, newPassword: 'NewPass2026!x' },
      r.sessionId,
      w.web,
    )) as AuthResult;
    expect(w.user.tokenVersion).toBe(1);
    expect(w.sessions.rows[0].tokenVersion).toBe(1);
    const r3 = (await w.svc.refresh(changed.refreshToken, w.web)) as AuthResult;
    expect(r3.sessionId).toBe(r.sessionId);
  });

  it('revokeAllUserSessions is one transaction on a real DS', async () => {
    const calls: string[] = [];
    const ds = {
      driver: {},
      options: {},
      query: (sql: string) => {
        calls.push(`outer:${sql.slice(0, 20)}`);
        return Promise.resolve([]);
      },
      transaction: async (
        fn: (tx: {
          query: (sql: string) => Promise<unknown[]>;
        }) => Promise<unknown>,
      ) => {
        calls.push('tx-begin');
        await fn({
          query: (sql: string) => {
            calls.push(sql.includes('auth_sessions') ? 'tx:sessions' : 'tx:tv');
            return Promise.resolve([]);
          },
        });
        calls.push('tx-commit');
      },
    };
    await expect(
      revokeAllUserSessions(ds as never, EMP, 'admin-suspended'),
    ).resolves.toBe(true);
    expect(calls).toEqual(['tx-begin', 'tx:sessions', 'tx:tv', 'tx-commit']);
  });

  it('revokeAllUserSessions tx failure falls back to tv bump (kill switch kept)', async () => {
    const calls: string[] = [];
    const ds = {
      driver: {},
      options: {},
      query: (sql: string) => {
        calls.push(sql.includes('tokenVersion') ? 'bump' : 'other');
        return Promise.resolve([]);
      },
      transaction: () => {
        return Promise.reject(
          new Error('relation auth_sessions does not exist'),
        );
      },
    };
    await expect(
      revokeAllUserSessions(ds as never, EMP, 'admin-suspended'),
    ).resolves.toBe(true);
    expect(calls).toEqual(['bump']);
  });

  it('centralRevoke runs sessions+tv+nonces in one transaction, SSE after commit', async () => {
    const w = await authWorld();
    const order: string[] = [];
    (w.sessions as never as Record<string, unknown>).manager = {
      dataSource: {},
      query: () => Promise.resolve([]),
      transaction: async (
        fn: (tx: {
          query: (sql: string) => Promise<unknown[]>;
        }) => Promise<unknown>,
      ) => {
        order.push('tx-begin');
        await fn({
          query: (sql: string) => {
            order.push(
              sql.includes('auth_sessions')
                ? 'tx:sessions'
                : sql.includes('logout_nonces')
                  ? 'tx:nonces'
                  : sql.includes('push_subscriptions')
                    ? 'tx:push'
                    : 'tx:tv',
            );
            return Promise.resolve(
              sql.includes('auth_sessions') ? [{ id: EMP_SID }] : [],
            );
          },
        });
        order.push('tx-commit');
      },
    };
    (w.svc as never as Record<string, unknown>).realtime = {
      closeSession: () => order.push('sse:session'),
      closeUser: () => order.push('sse:user'),
    };
    await w.svc.centralRevoke(EMP, 'logout-all');
    expect(order).toEqual([
      'tx-begin',
      'tx:sessions',
      'tx:tv',
      'tx:nonces',
      'tx:push', // notify-extra P1-3
      'tx-commit',
      'sse:session',
      'sse:user',
    ]);
  });
});

// ---------- §9 DB-backed lockout ----------
describe('Fix D §9: DbSharedLimiter semantics (shared store)', () => {
  // In-memory stand-in for the single upsert statement: two limiter
  // instances over ONE store = two replicas over one Postgres.
  const makeStore = () => {
    const rows = new Map<string, { count: number; start: number }>();
    const query = (sql: string, params: unknown[] = []) => {
      const [hash, a, b] = params as [string, number, number];
      if (sql.startsWith('INSERT') && sql.includes('RETURNING')) {
        const limit = sql.includes('"count" < $2') ? a : 1;
        const windowMs = sql.includes('"count" < $2') ? b : a;
        const now = Date.now();
        const row = rows.get(hash);
        if (!row || now - row.start >= windowMs) {
          rows.set(hash, { count: 1, start: now });
          return Promise.resolve([{ count: 1 }]);
        }
        if (row.count >= limit) return Promise.resolve([]);
        row.count += 1;
        return Promise.resolve([{ count: row.count }]);
      }
      if (sql.startsWith('UPDATE')) {
        const row = rows.get(hash);
        if (row && row.count > 1) {
          row.count -= 1;
          return Promise.resolve([{ count: row.count }]);
        }
        return Promise.resolve([]);
      }
      if (sql.startsWith('DELETE')) {
        const row = rows.get(hash);
        if (row && (sql.includes('"count" <= 1') ? row.count <= 1 : true))
          rows.delete(hash);
        return Promise.resolve([]);
      }
      if (sql.startsWith('SELECT')) {
        const row = rows.get(hash);
        return Promise.resolve(
          row && Date.now() - row.start < a ? [{ count: row.count }] : [],
        );
      }
      return Promise.resolve([]);
    };
    return { rows, query };
  };

  it('5 total across two instances, not 5 each; release/clear/count work', async () => {
    const store = makeStore();
    const a = new DbSharedLimiter(store.query);
    const b = new DbSharedLimiter(store.query);
    const results: boolean[] = [];
    for (let i = 0; i < 7; i++) {
      results.push(await (i % 2 ? b : a).reserve('login:x', 5, 900000));
    }
    expect(results).toEqual([true, true, true, true, true, false, false]);
    expect(await a.count('login:x', 900000)).toBe(5);
    await b.release('login:x');
    expect(await a.reserve('login:x', 5, 900000)).toBe(true);
    await a.clear('login:x');
    expect(await b.count('login:x', 900000)).toBe(0);
    expect(await b.reserve('login:x', 5, 900000)).toBe(true);
    // keys stored hashed only
    expect([...store.rows.keys()].join()).not.toContain('login:x');
  });

  it('DB failure falls back to in-process (never absent)', async () => {
    const dead = new DbSharedLimiter(() => {
      return Promise.reject(new Error('no table'));
    });
    const results: boolean[] = [];
    for (let i = 0; i < 6; i++)
      results.push(await dead.reserve('login:y', 5, 900000));
    expect(results).toEqual([true, true, true, true, true, false]);
  });
});

// ---------- cap / idle unchanged ----------
describe('Fix D: session cap UNSET / idle OFF unchanged', () => {
  it('no policy expiry by default for any role', () => {
    const keys = [
      'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN',
      'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER',
      'AUTH_IDLE_SESSION_DAYS_ADMIN',
      'AUTH_IDLE_SESSION_DAYS_CUSTOMER',
    ];
    const saved = keys.map((k) => process.env[k]);
    keys.forEach((k) => delete process.env[k]);
    try {
      const ancient = {
        createdAt: new Date(Date.now() - 4000 * 86400000),
        lastUsedAt: new Date(Date.now() - 4000 * 86400000),
        expiresAt: new Date(Date.now() - 86400000),
      };
      expect(sessionPolicyExpired('admin', ancient)).toBe(false);
      expect(sessionPolicyExpired('customer', ancient)).toBe(false);
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] !== undefined) process.env[k] = saved[i];
      });
    }
  });
});
