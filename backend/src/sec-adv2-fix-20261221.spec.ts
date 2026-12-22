// Adversarial audit2 security fixes (2026-12-21) — negative tests.
// P0 duplicate isPlatformOwnerRow, P0 legacy-high case bypass,
// P1 impersonation case bypass + impersonate-to-any-admin,
// P1 sensitive delete leaving the other bucket's copy, and the
// P2 security list: storage preview corrupt JSON + sortBy,
// GET backup metadata reapStale, preparer scope in executor,
// assertCanActOnUser team grants, upload ban windows, Kashier
// signatureKeys, refresh catch-null, private-photo link revocation.
import * as fs from 'fs';
import * as path from 'path';
import { createHmac } from 'crypto';
import { of } from 'rxjs';
import {
  Employee,
  OptionToggle,
  RoleEntity,
  User,
  Vendor,
  VendorTeamMember,
} from './entities';
import { assertCanActOnUser, DEFAULT_PLATFORM_OWNER_EMAIL } from './rbac';
import {
  LegacyHighOwnerInterceptor,
  legacyOwnerOnlyRouteFor,
  legacyRouteMatches,
} from './action-registry/legacy-high-owner.interceptor';
import { ActionExecutorService } from './action-registry/action-executor.service';
import type { ActionDef } from './action-registry/action-registry';
import { JwtAuthGuard, impersonationLive } from './common';
import type { AuthedUser } from './common';
import { AuthService } from './auth/auth.module';
import { hashRefreshToken, mintRefreshToken } from './auth/session-policy';
import {
  PHOTO_BUCKET,
  PRIVATE_PHOTO_BUCKET,
  SIGNED_TTL_MS,
  UploadsService,
  signPrivatePhoto,
  verifyPrivatePhoto,
} from './uploads/uploads.module';
import { BackupService } from './backup/backup.service';
import { CardGatewayService } from './card-gateway/card-gateway.module';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const DELEGATE_ID = '22222222-2222-4222-8222-222222222222';
const TARGET_ID = '33333333-3333-4333-8333-333333333333';
const authed = (id: string): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role: 'customer',
});
const userRow = (over: Record<string, unknown> = {}) => ({
  id: DELEGATE_ID,
  role: 'customer',
  email: 'delegate@example.com',
  fullName: 'Delegate',
  status: 'active',
  statusExpiresAt: null,
  customRoleId: null,
  scopeVendorId: null,
  customRoleExpiresAt: null,
  ...over,
});

describe('P0 duplicate definition', () => {
  it('isPlatformOwnerRow is defined exactly once in rbac.ts', () => {
    const src = fs.readFileSync(path.join(__dirname, 'rbac.ts'), 'utf8');
    expect(src.match(/export function isPlatformOwnerRow\(/g)).toHaveLength(1);
  });
});

describe('P0 legacy-high case bypass', () => {
  it('matches inventoried routes case-insensitively', () => {
    expect(
      legacyRouteMatches(
        '/admin/users/:id/reset-password',
        '/ADMIN/USERS/abc/RESET-PASSWORD',
      ),
    ).toBe(true);
    const route = legacyOwnerOnlyRouteFor(
      'post',
      '/ADMIN/USERS/44444444-4444-4444-8444-444444444444/RESET-PASSWORD',
    );
    expect(route?.path).toBe('/admin/users/:id/reset-password');
    expect(route?.risk).toBe('high');
  });

  it('interceptor refuses a delegate on the uppercase path, owner passes', async () => {
    const auditRows: unknown[] = [];
    const dsFor = (row: Record<string, unknown>) => ({
      getRepository: (e: unknown) =>
        e === User
          ? { findOne: () => Promise.resolve(row) }
          : {
              create: (x: unknown) => x,
              save: (x: unknown) => {
                auditRows.push(x);
                return Promise.resolve(x);
              },
            },
    });
    const ctxFor = (user: AuthedUser) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            path: `/ADMIN/USERS/${TARGET_ID}/RESET-PASSWORD`,
            url: `/ADMIN/USERS/${TARGET_ID}/RESET-PASSWORD`,
            user,
            ip: '127.0.0.1',
          }),
        }),
      }) as never;
    const next = { handle: () => of('handler-ran') };
    const delegate = new LegacyHighOwnerInterceptor(dsFor(userRow()) as never);
    await expect(
      delegate.intercept(ctxFor(authed(DELEGATE_ID)), next as never),
    ).rejects.toMatchObject({ status: 403 });
    expect(auditRows).toHaveLength(1);
    const owner = new LegacyHighOwnerInterceptor(
      dsFor(
        userRow({
          id: OWNER_ID,
          role: 'admin',
          email: DEFAULT_PLATFORM_OWNER_EMAIL,
        }),
      ) as never,
    );
    await expect(
      owner.intercept(ctxFor(authed(OWNER_ID)), next as never),
    ).resolves.toBeDefined();
  });

  it('HEAD resolves as GET (Express dispatches HEAD to the GET handler)', () => {
    // Verified 2026-12-22 against express 5.2.1: HEAD reached the
    // GET download handler; the matcher must not be narrower.
    const route = legacyOwnerOnlyRouteFor(
      'HEAD',
      '/admin/backups/44444444-4444-4444-8444-444444444444/download',
    );
    expect(route?.path).toBe('/admin/backups/:id/download');
    expect(route?.risk).toBe('high');
    // HEAD on a read route stays unclaimed (no owner-only widening).
    expect(legacyOwnerOnlyRouteFor('HEAD', '/admin/backups')).toBeUndefined();
  });

  it('storage wildcard claims empty/trailing-slash paths owner-only', () => {
    // Verified 2026-12-22 against express 5.2.1/router 2.3.0/
    // path-to-regexp 8.4.2 (synthetic): DELETE /admin/storage and
    // /admin/storage/ 404 before the handler, but
    // DELETE /admin/storage// DOES dispatch to
    // @Delete('storage/*path') with params ['', '']. The matcher
    // must not be narrower than the router, and stays fail-closed
    // for the empty forms too, so all of them are claimed
    // destructive owner-only here (the service re-checks owner
    // first, then rejects the empty path).
    for (const p of [
      '/admin/storage',
      '/admin/storage/',
      '/admin/storage//',
      '/ADMIN/STORAGE/',
      '/admin/storage/receipt/u1/a.jpg',
    ]) {
      const route = legacyOwnerOnlyRouteFor('DELETE', p);
      expect(route?.path).toBe('/admin/storage/*path');
      expect(route?.risk).toBe('destructive');
    }
    // No widening past the prefix or to other methods.
    expect(legacyOwnerOnlyRouteFor('DELETE', '/admin')).toBeUndefined();
    expect(
      legacyOwnerOnlyRouteFor('DELETE', '/admin/storage-preview'),
    ).toBeUndefined();
    expect(legacyOwnerOnlyRouteFor('GET', '/admin/storage/')).toBeUndefined();
  });
});

describe('P1 impersonation case bypass + any-admin', () => {
  it('guard denies imp token on uppercase account routes', async () => {
    const guard = new JwtAuthGuard(
      {
        verify: () => ({
          sub: TARGET_ID,
          role: 'customer',
          imp: true,
          impBy: OWNER_ID,
          impSid: 'sid-1',
          impTv: 0,
        }),
      } as never,
      { getAllAndOverride: () => undefined } as never,
      { get: () => ({}) } as never,
    );
    for (const [method, p] of [
      ['POST', '/AUTH/CHANGE-PASSWORD'],
      ['POST', '/Auth/Impersonate'],
      ['GET', '/AUTH/SESSIONS'],
      ['PATCH', '/AUTH/ME'],
    ]) {
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: 'Bearer x' },
            path: p,
            url: p,
            method,
          }),
        }),
      } as never;
      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        status: 403,
      });
    }
  });

  it('impersonationLive: second admin impersonator is dead, owner lives', () => {
    const payload = {
      sub: TARGET_ID,
      phone: null,
      role: 'customer',
      imp: true,
      impBy: OWNER_ID,
      impSid: 'sid-1',
      impTv: 0,
    } as never;
    const gate = (email: string) =>
      ({
        user: null,
        session: null,
        loLive: null,
        impersonator: {
          id: OWNER_ID,
          status: 'active',
          role: 'admin',
          email,
          tokenVersion: 0,
        },
        impSession: {
          id: 'sid-1',
          userId: OWNER_ID,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: new Date(),
          lastUsedAt: new Date(),
        },
      }) as never;
    expect(impersonationLive(payload, gate('other-admin@example.com'))).toBe(
      false,
    );
    expect(impersonationLive(payload, gate(DEFAULT_PLATFORM_OWNER_EMAIL))).toBe(
      true,
    );
  });

  it('impersonateEmployee refuses a second admin (owner identity only)', async () => {
    const svc = Object.create(AuthService.prototype) as unknown as AuthService;
    const internals = svc as unknown as Record<string, unknown>;
    internals.assertStepUp = () => Promise.resolve(undefined);
    internals.users = {
      findOne: () =>
        Promise.resolve(
          userRow({ id: DELEGATE_ID, role: 'admin', email: 'a2@example.com' }),
        ),
    };
    await expect(
      svc.impersonateEmployee(
        DELEGATE_ID,
        '44444444-4444-4444-8444-444444444444',
        'sid-1',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('P2 assertCanActOnUser sees team grants', () => {
  const dsFor = (teamPerms: string[]) => {
    const actor = userRow({ customRoleId: 'role-1' });
    const target = userRow({ id: TARGET_ID, email: 't@example.com' });
    return {
      getRepository: (e: unknown) => ({
        findOne: (opts: { where: { id?: string } }) => {
          if (e === User)
            return Promise.resolve(
              opts.where.id === DELEGATE_ID ? actor : target,
            );
          if (e === Employee)
            return Promise.resolve({
              accountStatus: 'active',
              managerId: null,
            });
          if (e === RoleEntity)
            return Promise.resolve({
              name: 'staff',
              permissions: ['admin.users'],
            });
          return Promise.resolve(null);
        },
        find: () =>
          Promise.resolve(
            e === VendorTeamMember
              ? [
                  {
                    userId: TARGET_ID,
                    vendorId: 'vendor-1',
                    status: 'active',
                    permissions: teamPerms,
                    permissionWindows: [],
                    expiresAt: null,
                  },
                ]
              : [],
          ),
        count: () => Promise.resolve(0),
      }),
      query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
    };
  };
  it('delegate lacking the target team code is refused', async () => {
    await expect(
      assertCanActOnUser(
        dsFor(['refunds.execute']) as never,
        authed(DELEGATE_ID),
        TARGET_ID,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('target with only base team codes stays actionable', async () => {
    await expect(
      assertCanActOnUser(
        dsFor(['products.view']) as never,
        authed(DELEGATE_ID),
        TARGET_ID,
      ),
    ).resolves.toBeUndefined();
  });
});

describe('P2 preparer scope in executor', () => {
  const def = {
    id: 'probe.high',
    risk: 'high',
    actor: 'owner-only',
    preparePermission: 'admin.backup',
  } as unknown as ActionDef;
  const executorFor = (scopeVendorId: string | null) => {
    const row = userRow({ customRoleId: 'role-1', scopeVendorId });
    const ds = {
      getRepository: (e: unknown) => ({
        findOne: () => {
          if (e === User) return Promise.resolve(row);
          if (e === Employee)
            return Promise.resolve({ accountStatus: 'active' });
          if (e === RoleEntity)
            return Promise.resolve({
              name: 'staff',
              permissions: ['admin.backup'],
            });
          return Promise.resolve(null);
        },
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      }),
      query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
    };
    return new ActionExecutorService(
      ds as never,
      {} as never,
      { findOne: () => Promise.resolve(row) } as never,
    );
  };
  it('scoped preparer is refused, unscoped preparer previews', async () => {
    await expect(
      executorFor('vendor-1').assertActor(def, authed(DELEGATE_ID), 'preview'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      executorFor(null).assertActor(def, authed(DELEGATE_ID), 'preview'),
    ).resolves.toMatchObject({ actorKind: 'preparer' });
  });
});

describe('P1/P2 uploads: both buckets, preview listing, ban windows, link revocation', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example-ref.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    process.env.JWT_SECRET = 'test-secret';
    delete process.env.PRIVATE_PHOTO_LINK_EPOCH;
  });
  afterEach(() => {
    process.env = { ...OLD };
  });
  const resp = (status: number, body: unknown) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: () =>
        typeof body === 'string'
          ? Promise.reject(new Error('not json'))
          : Promise.resolve(body),
      text: () =>
        Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
    }) as Response;
  const PATH = `receipt/${TARGET_ID}/44444444-4444-4444-8444-444444444444.jpg`;

  it('sensitive delete removes BOTH bucket copies', async () => {
    const calls: string[] = [];
    const svc = new UploadsService((url: string) => {
      calls.push(url);
      return Promise.resolve(resp(200, {}));
    });
    await expect(svc.removeObject(PATH)).resolves.toMatchObject({
      deleted: true,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(`/${PRIVATE_PHOTO_BUCKET}/`);
    expect(calls[1]).toContain(`/${PHOTO_BUCKET}/`);
  });

  it('failure in the second bucket is a 502, both still attempted', async () => {
    const calls: string[] = [];
    const svc = new UploadsService((url: string) => {
      calls.push(url);
      return Promise.resolve(
        url.includes(PRIVATE_PHOTO_BUCKET)
          ? resp(200, {})
          : resp(500, { message: 'boom' }),
      );
    });
    await expect(svc.removeObject(PATH)).rejects.toMatchObject({
      status: 502,
    });
    expect(calls).toHaveLength(2);
  });

  it('corrupt list JSON fails closed (502), listing pins sortBy', async () => {
    const bodies: Record<string, unknown>[] = [];
    const svc = new UploadsService((_url: string, init?: RequestInit) => {
      bodies.push(
        JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
          string,
          unknown
        >,
      );
      return Promise.resolve(resp(200, '<html>not json</html>'));
    });
    await expect(
      svc.listObjectsDetailed(`receipt/${TARGET_ID}/`),
    ).rejects.toMatchObject({ status: 502 });
    expect(bodies[0].sortBy).toEqual({ column: 'name', order: 'asc' });
  });

  it('upload honours a team ban window (toggle veto)', async () => {
    const actor = userRow({ id: TARGET_ID });
    const teamRow = {
      userId: TARGET_ID,
      vendorId: 'vendor-1',
      status: 'active',
      permissions: ['products.create'],
      permissionWindows: [],
      expiresAt: null,
    };
    const dsFor = (veto: boolean) => ({
      getRepository: (e: unknown) => ({
        findOne: () => {
          if (e === User) return Promise.resolve(actor);
          if (e === Employee) return Promise.resolve(null);
          if (e === Vendor) return Promise.resolve(null);
          return Promise.resolve(null);
        },
        find: () => {
          if (e === VendorTeamMember) return Promise.resolve([teamRow]);
          if (e === OptionToggle)
            return Promise.resolve(
              veto
                ? [
                    {
                      optionKey: 'products.create',
                      scope: 'employee',
                      scopeId: `vendor-1:${TARGET_ID}`,
                      enabled: false,
                      revertTo: null,
                      expiresAt: null,
                    },
                  ]
                : [],
            );
          return Promise.resolve([]);
        },
        count: () => Promise.resolve(0),
      }),
      query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
    });
    const banned = new UploadsService(undefined, dsFor(true) as never);
    await expect(
      banned.assertKindAllowed({ id: TARGET_ID }, 'product'),
    ).rejects.toMatchObject({ status: 403 });
    const allowed = new UploadsService(undefined, dsFor(false) as never);
    await expect(
      allowed.assertKindAllowed({ id: TARGET_ID }, 'product'),
    ).resolves.toBeUndefined();
  });

  it('private link: 10-min TTL, epoch rotation revokes, suspended uploader revokes', async () => {
    expect(SIGNED_TTL_MS).toBe(10 * 60 * 1000);
    const exp = Date.now() + SIGNED_TTL_MS;
    const sig = signPrivatePhoto(PRIVATE_PHOTO_BUCKET, PATH, exp);
    expect(sig).toBeTruthy();
    expect(verifyPrivatePhoto(PRIVATE_PHOTO_BUCKET, PATH, exp, sig!)).toBe(
      true,
    );
    process.env.PRIVATE_PHOTO_LINK_EPOCH = '1';
    expect(verifyPrivatePhoto(PRIVATE_PHOTO_BUCKET, PATH, exp, sig!)).toBe(
      false,
    );
    delete process.env.PRIVATE_PHOTO_LINK_EPOCH;
    const dsFor = (status: string) => ({
      getRepository: () => ({
        findOne: () =>
          Promise.resolve({ id: TARGET_ID, status, statusExpiresAt: null }),
      }),
    });
    await expect(
      new UploadsService(
        undefined,
        dsFor('suspended') as never,
      ).assertPrivatePhotoLinkLive(PATH),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      new UploadsService(
        undefined,
        dsFor('active') as never,
      ).assertPrivatePhotoLinkLive(PATH),
    ).resolves.toBeUndefined();
  });
});

describe('P2 GET backup metadata never reaps', () => {
  it('list() does not call reapStale', async () => {
    process.env.PLATFORM_BACKUP_ENABLED = 'true';
    try {
      const svc = new BackupService({
        query: () => Promise.resolve([]),
      } as never);
      const internals = svc as unknown as Record<string, unknown>;
      internals.ensureSchema = () => Promise.resolve(undefined);
      const reap = jest.fn(() => Promise.resolve(0));
      internals.reapStale = reap;
      const out = await svc.list();
      expect(out.enabled).toBe(true);
      expect(reap).not.toHaveBeenCalled();
    } finally {
      delete process.env.PLATFORM_BACKUP_ENABLED;
    }
  });
});

describe('P2 Kashier signatureKeys are not sender-chosen', () => {
  const svc = Object.create(
    CardGatewayService.prototype,
  ) as unknown as CardGatewayService;
  (svc as unknown as Record<string, unknown>).storedCredentials = () => ({
    provider: 'kashier',
    apiKey: 'kashier-secret',
  });
  type VerifyFn = (
    s: unknown,
    b: unknown,
    r: undefined,
    h: string,
  ) => { provider: string } | null;
  const verify: VerifyFn = (
    svc as unknown as { verifySignature: VerifyFn }
  ).verifySignature.bind(svc) as VerifyFn;
  const sign = (data: Record<string, unknown>, keys: string[]) =>
    createHmac('sha256', 'kashier-secret')
      .update(
        [...keys]
          .sort()
          .map((k) => `${k}=${encodeURIComponent(String(data[k]))}`)
          .join('&'),
      )
      .digest('hex');
  const data = {
    merchantOrderId: 'sess-1',
    amount: '100.00',
    status: 'SUCCESS',
    transactionId: 'tx-1',
    currency: 'EGP',
  };
  it('full signed set verifies; subset omitting amount/status is refused', () => {
    const all = Object.keys(data);
    expect(
      verify(
        {},
        { data: { ...data, signatureKeys: all } },
        undefined,
        sign(data, all),
      ),
    ).toEqual({ provider: 'kashier' });
    const subset = ['merchantOrderId', 'transactionId'];
    expect(
      verify(
        {},
        { data: { ...data, signatureKeys: subset } },
        undefined,
        sign(data, subset),
      ),
    ).toBeNull();
  });
});

describe('P2 refresh catch-null fails closed', () => {
  it('unreadable user re-read burns the minted token and refuses', async () => {
    const sessId = '55555555-5555-4555-8555-555555555555';
    const presented = mintRefreshToken(sessId);
    const user = {
      id: TARGET_ID,
      role: 'customer',
      status: 'active',
      statusExpiresAt: null,
      tokenVersion: 0,
      emailVerified: true,
      phoneVerified: true,
      email: 't@example.com',
      phone: null,
      fullName: 'T',
      gender: null,
      mustChangePassword: false,
    };
    let userReads = 0;
    const refreshUpdates: Record<string, unknown>[] = [];
    const svc = Object.create(AuthService.prototype) as unknown as AuthService;
    const internals = svc as unknown as Record<string, unknown>;
    internals.users = {
      findOne: () => {
        userReads++;
        // First read (account state) succeeds; the post-mint
        // re-read fails — the old catch-null waved it through.
        return userReads === 1
          ? Promise.resolve(user)
          : Promise.reject(new Error('db down'));
      },
    };
    internals.sessions = {
      findOne: () =>
        Promise.resolve({
          id: sessId,
          userId: TARGET_ID,
          revokedAt: null,
          client: 'web',
          tokenVersion: 0,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          expiresAt: new Date(Date.now() + 3600_000),
          fingerprintHash: null,
          stepUpRequired: false,
          authTimeAt: new Date(),
        }),
      update: () => Promise.resolve({ affected: 1 }),
    };
    internals.refreshTokens = {
      findOne: () =>
        Promise.resolve({
          id: 'rt-1',
          sessionId: sessId,
          userId: TARGET_ID,
          tokenHash: hashRefreshToken(presented),
          usedAt: null,
          expiresAt: new Date(Date.now() + 3600_000),
          generation: 0,
          graceRedemptions: 0,
        }),
      update: (_c: unknown, partial: Record<string, unknown>) => {
        refreshUpdates.push(partial);
        return Promise.resolve({ affected: 1 });
      },
      create: (x: Record<string, unknown>) => ({ id: 'rt-2', ...x }),
      save: (x: unknown) => Promise.resolve(x),
      increment: () => Promise.resolve({ affected: 1 }),
    };
    internals.jwt = { sign: () => 'access-token' };
    internals.limiter = {
      count: () => Promise.resolve(0),
      hit: () => Promise.resolve(true),
      reserve: () => Promise.resolve(true),
      reset: () => Promise.resolve(undefined),
    };
    await expect(svc.refresh(presented, null, 'cookie')).rejects.toMatchObject({
      status: 401,
    });
    // The minted generation was burned (usedAt + expiresAt stamped).
    expect(
      refreshUpdates.some((u) => u.usedAt && u.expiresAt === u.usedAt),
    ).toBe(true);
  });
});
