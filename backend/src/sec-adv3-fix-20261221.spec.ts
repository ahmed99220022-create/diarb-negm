// Adversarial audit3 security fixes (2026-12-21) — negative tests.
// P1 impersonation trailing-slash bypass (normalise + equality,
// HTTP negatives), P2-1 upload owner-path veto via unheld codes,
// P2-2 assertCanActOnUser windows/delegation/toggles, P2-3
// allowlist + PrivatePhotoInterceptor slash spellings, P2-4
// generic card gateway SSRF (pinned fetch), P2-5 receipt veto.
import { Controller, Get, Patch, Post, Delete } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { of } from 'rxjs';
import { createServer } from 'http';
import {
  AuthSession,
  Employee,
  OptionToggle,
  RoleEntity,
  User,
  Vendor,
  VendorTeamMember,
} from './entities';
import { JwtAuthGuard } from './common';
import { DEFAULT_PLATFORM_OWNER_EMAIL } from './platform-owner';
import type { AuthedUser } from './common';
import { assertCanActOnUser } from './rbac';
import {
  PrivatePhotoInterceptor,
  UploadsService,
} from './uploads/uploads.module';
import { GenericHostedCheckoutAdapter } from './card-gateway/card-gateway.module';
import { isPrivateOrReservedIp, SsrfBlockedError } from './ssrf-guard';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const DELEGATE_ID = '22222222-2222-4222-8222-222222222222';
const TARGET_ID = '33333333-3333-4333-8333-333333333333';
const SID = '55555555-5555-4555-8555-555555555555';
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
  tokenVersion: 0,
  mustChangePassword: false,
  emailVerified: true,
  phoneVerified: true,
  phone: null,
  ...over,
});

// ----------------------------------------------------------------
// P1 + P2-3 (allowlist): real HTTP through Express routing.
// ----------------------------------------------------------------
@Controller()
class ProbeController {
  @Post('auth/logout') logout() {
    return { ran: 'logout' };
  }
  @Post('auth/change-password') changePassword() {
    return { ran: 'change-password' };
  }
  @Post('auth/impersonate') impersonate() {
    return { ran: 'impersonate' };
  }
  @Post('auth/step-up') stepUp() {
    return { ran: 'step-up' };
  }
  @Patch('auth/me') patchMe() {
    return { ran: 'patch-me' };
  }
  @Get('auth/me') getMe() {
    return { ran: 'get-me' };
  }
  @Get('auth/sessions') sessions() {
    return { ran: 'sessions' };
  }
  @Post('auth/sessions/revoke-all') revokeAll() {
    return { ran: 'revoke-all' };
  }
  @Post('push/subscriptions') pushSub() {
    return { ran: 'push-sub' };
  }
  @Delete('push/subscriptions') pushUnsub() {
    return { ran: 'push-unsub' };
  }
  @Post('push/test') pushTest() {
    return { ran: 'push-test' };
  }
  @Get('orders') orders() {
    return { ran: 'orders' };
  }
}

describe('P1/P2-3 HTTP: impersonation deny + allowlist path spellings', () => {
  let app: INestApplication;
  let payload: Record<string, unknown>;
  const target = userRow({ id: TARGET_ID, email: 't@example.com' });
  const owner = userRow({
    id: OWNER_ID,
    role: 'admin',
    email: DEFAULT_PLATFORM_OWNER_EMAIL,
  });
  const sessionRow = {
    id: SID,
    userId: TARGET_ID,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(),
    lastUsedAt: new Date(),
    authTimeAt: new Date(),
    stepUpRequired: false,
    tokenVersion: 0,
  };
  const ds = {
    getRepository: (e: unknown) => ({
      findOne: (opts: { where: { id?: string } }) => {
        if (e === User)
          return Promise.resolve(opts.where.id === OWNER_ID ? owner : target);
        if (e === AuthSession)
          return Promise.resolve({
            ...sessionRow,
            userId: payload.imp ? OWNER_ID : TARGET_ID,
          });
        return Promise.resolve(null);
      },
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
    }),
  };
  const impPayload = {
    sub: TARGET_ID,
    role: 'customer',
    imp: true,
    impBy: OWNER_ID,
    impSid: SID,
    impTv: 0,
  };

  beforeAll(async () => {
    const guard = new JwtAuthGuard(
      { verify: () => payload } as never,
      new Reflector(),
      { get: () => ds } as never,
    );
    const mod = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useValue: guard }],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });

  it('imp token is denied on every spelling of the denied routes', async () => {
    payload = { ...impPayload };
    const denied: Array<[string, string]> = [
      ['post', '/auth/logout/'],
      ['post', '//auth/logout'],
      ['post', '/auth/logout;x=1'],
      ['post', '/AUTH/LOGOUT/'],
      ['post', '/auth/./logout'],
      ['post', '/auth/%6cogout'],
      ['patch', '/auth/me/'],
      ['post', '/push/subscriptions/'],
      ['delete', '/push/subscriptions/'],
      ['post', '/push/test/'],
      ['post', '/auth/change-password/'],
      ['post', '/auth/step-up/'],
      ['post', '/auth/impersonate/'],
      ['post', '/auth/sessions/revoke-all/'],
      ['get', '/auth/sessions/'],
    ];
    for (const [method, url] of denied) {
      const res = await (
        request(app.getHttpServer() as never) as unknown as Record<
          string,
          (u: string) => {
            set: (
              k: string,
              v: string,
            ) => Promise<{ status: number; body: unknown }>;
          }
        >
      )
        [method](url)
        .set('Authorization', 'Bearer x');
      // Trailing-slash / case spellings ARE routed by Express and
      // must hit the guard 403 (the audit3 P1). '//', ';param',
      // dot-segment and encoded spellings are not routed by Nest
      // at all today (404, handler never runs — asserted below);
      // the guard normalisation covers them too if a proxy ever
      // collapses them before routing.
      const routed = /\/$/.test(url) || url === url.toUpperCase();
      const expected = routed ? [403] : [403, 404];
      expect({ method, url, ok: expected.includes(res.status) }).toEqual({
        method,
        url,
        ok: true,
      });
      expect(JSON.stringify(res.body)).not.toContain('ran');
    }
  });

  it('imp token still reaches a non-denied route (positive control)', async () => {
    payload = { ...impPayload };
    const res = await request(app.getHttpServer() as never)
      .get('/auth/me/')
      .set('Authorization', 'Bearer x');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ran: 'get-me' });
  });

  it('mustChangePassword allowlist survives trailing slash (P2-3)', async () => {
    target.mustChangePassword = true;
    try {
      payload = {
        sub: TARGET_ID,
        role: 'customer',
        typ: 'access',
        sid: SID,
        tv: 0,
      };
      const res = await request(app.getHttpServer() as never)
        .post('/auth/change-password/')
        .set('Authorization', 'Bearer x');
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ ran: 'change-password' });
      const blocked = await request(app.getHttpServer() as never)
        .get('/orders/')
        .set('Authorization', 'Bearer x');
      expect(blocked.status).toBe(403);
      expect(JSON.stringify(blocked.body)).not.toContain('ran');
    } finally {
      target.mustChangePassword = false;
    }
  });
});

// ----------------------------------------------------------------
// P2-3: PrivatePhotoInterceptor upload-response exemption spellings
// ----------------------------------------------------------------
describe('P2-3 PrivatePhotoInterceptor slash spellings', () => {
  it('upload response stays unrewritten for every spelling', async () => {
    const interceptor = new PrivatePhotoInterceptor();
    const data = {
      url: 'https://x.supabase.co/storage/v1/object/photos-private/receipt/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444.jpg',
    };
    for (const p of [
      '/uploads/photo',
      '/uploads/photo/',
      '//uploads/photo',
      '/UPLOADS/PHOTO/',
      '/uploads/photo;x=1',
      '/uploads/%70hoto',
    ]) {
      const ctx = {
        switchToHttp: () => ({
          getRequest: () => ({ method: 'POST', path: p, url: p, headers: {} }),
        }),
      } as never;
      const out = await new Promise((resolve) =>
        interceptor
          .intercept(ctx, { handle: () => of(data) })
          .subscribe(resolve),
      );
      expect({ p, out }).toEqual({ p, out: data });
    }
  });
});

// ----------------------------------------------------------------
// P2-1 + P2-5: upload veto paths
// ----------------------------------------------------------------
describe('P2-1/P2-5 upload veto: owner codes + receipt', () => {
  const actor = userRow({ id: TARGET_ID });
  const dsFor = (vetoed: string[], owned = true) => ({
    getRepository: (e: unknown) => ({
      findOne: () => {
        if (e === User) return Promise.resolve(actor);
        if (e === Employee) return Promise.resolve(null);
        if (e === Vendor)
          return Promise.resolve(
            owned ? { id: 'vendor-1', ownerId: TARGET_ID } : null,
          );
        return Promise.resolve(null);
      },
      find: () => {
        if (e === OptionToggle)
          return Promise.resolve(
            vetoed.map((optionKey) => ({
              optionKey,
              scope: 'user',
              scopeId: TARGET_ID,
              enabled: false,
              revertTo: null,
              expiresAt: null,
            })),
          );
        return Promise.resolve([]);
      },
      count: () => Promise.resolve(0),
    }),
    query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
  });

  it('owner vetoed on vendors.update_own cannot upload document via unheld badges.manage', async () => {
    const svc = new UploadsService(
      undefined,
      dsFor(['vendors.update_own']) as never,
    );
    await expect(
      svc.assertKindAllowed({ id: TARGET_ID }, 'document'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('owner with no veto still uploads document/product (positive)', async () => {
    const svc = new UploadsService(undefined, dsFor([]) as never);
    await expect(
      svc.assertKindAllowed({ id: TARGET_ID }, 'document'),
    ).resolves.toBeUndefined();
    await expect(
      svc.assertKindAllowed({ id: TARGET_ID }, 'product'),
    ).resolves.toBeUndefined();
  });

  it('owner product: create vetoed but update held+unvetoed still uploads', async () => {
    const svc = new UploadsService(
      undefined,
      dsFor(['products.create']) as never,
    );
    await expect(
      svc.assertKindAllowed({ id: TARGET_ID }, 'product'),
    ).resolves.toBeUndefined();
    const both = new UploadsService(
      undefined,
      dsFor(['products.create', 'products.update']) as never,
    );
    await expect(
      both.assertKindAllowed({ id: TARGET_ID }, 'product'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('owner ad: ads.create vetoed blocks despite unheld ads.manage', async () => {
    const svc = new UploadsService(undefined, dsFor(['ads.create']) as never);
    await expect(
      svc.assertKindAllowed({ id: TARGET_ID }, 'ad'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('receipt: both payment purposes vetoed blocks, one vetoed does not', async () => {
    const both = new UploadsService(
      undefined,
      dsFor(['orders.create', 'bookings.create'], false) as never,
    );
    await expect(
      both.assertKindAllowed({ id: TARGET_ID }, 'receipt'),
    ).rejects.toMatchObject({ status: 403 });
    const one = new UploadsService(
      undefined,
      dsFor(['orders.create'], false) as never,
    );
    await expect(
      one.assertKindAllowed({ id: TARGET_ID }, 'receipt'),
    ).resolves.toBeUndefined();
    const none = new UploadsService(undefined, dsFor([], false) as never);
    await expect(
      none.assertKindAllowed({ id: TARGET_ID }, 'receipt'),
    ).resolves.toBeUndefined();
  });
});

// ----------------------------------------------------------------
// P2-2: assertCanActOnUser windows / delegation / toggles
// ----------------------------------------------------------------
describe('P2-2 assertCanActOnUser sees windows, delegation, toggles', () => {
  const dsFor = (
    teamRow: Record<string, unknown>,
    toggleRows: unknown[] = [],
  ) => {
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
        find: () => {
          if (e === VendorTeamMember) return Promise.resolve([teamRow]);
          if (e === OptionToggle) return Promise.resolve(toggleRows);
          return Promise.resolve([]);
        },
        count: () => Promise.resolve(0),
      }),
      query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
    };
  };
  const baseRow = {
    userId: TARGET_ID,
    vendorId: 'vendor-1',
    status: 'active',
    permissions: [],
    permissionWindows: [] as unknown[],
    expiresAt: null,
    emergencyDelegation: null as unknown,
  };
  const windowFor = (startsInMs: number, endsInMs: number) => ({
    id: 'w1',
    code: 'refunds.execute',
    effect: 'allow',
    startsAt: new Date(Date.now() + startsInMs).toISOString(),
    endsAt: new Date(Date.now() + endsInMs).toISOString(),
    createdBy: OWNER_ID,
    createdAt: new Date().toISOString(),
  });

  it('future allow window with a sensitive code makes the target privileged', async () => {
    const ds = dsFor({
      ...baseRow,
      permissionWindows: [windowFor(24 * 3600_000, 48 * 3600_000)],
    });
    await expect(
      assertCanActOnUser(ds as never, authed(DELEGATE_ID), TARGET_ID),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('expired allow window does not (positive control)', async () => {
    const ds = dsFor({
      ...baseRow,
      permissionWindows: [windowFor(-48 * 3600_000, -24 * 3600_000)],
    });
    await expect(
      assertCanActOnUser(ds as never, authed(DELEGATE_ID), TARGET_ID),
    ).resolves.toBeUndefined();
  });

  it('active emergency delegation makes the target privileged', async () => {
    const ds = dsFor({
      ...baseRow,
      emergencyDelegation: {
        id: 'd1',
        grantedBy: OWNER_ID,
        grantedAt: new Date(Date.now() - 3600_000).toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        resourceIds: ['44444444-4444-4444-8444-444444444444'],
        revokedAt: null,
      },
    });
    await expect(
      assertCanActOnUser(ds as never, authed(DELEGATE_ID), TARGET_ID),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('employee toggle enable of a sensitive code makes the target privileged', async () => {
    const ds = dsFor(baseRow, [
      {
        optionKey: 'refunds.execute',
        scope: 'employee',
        scopeId: `vendor-1:${TARGET_ID}`,
        enabled: true,
        revertTo: null,
        expiresAt: null,
      },
    ]);
    await expect(
      assertCanActOnUser(ds as never, authed(DELEGATE_ID), TARGET_ID),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('timed disable reverting to enable counts as a future grant', async () => {
    const ds = dsFor(baseRow, [
      {
        optionKey: 'refunds.execute',
        scope: 'vendor',
        scopeId: 'vendor-1',
        enabled: false,
        revertTo: true,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    ]);
    await expect(
      assertCanActOnUser(ds as never, authed(DELEGATE_ID), TARGET_ID),
    ).rejects.toMatchObject({ status: 403 });
  });
});

// ----------------------------------------------------------------
// P2-4: generic gateway SSRF pinned
// ----------------------------------------------------------------
describe('P2-4 generic gateway SSRF', () => {
  const checkout = {
    sessionId: 's1',
    userId: 'u1',
    purpose: 'order',
    referenceId: 'o1',
    amountMinor: 100,
    currency: 'EGP',
    successUrl: 'https://app.example.test/ok',
    cancelUrl: 'https://app.example.test/no',
    idempotencyKey: 'key-12345678',
    metadata: {},
  };

  it('private IP literal base URL is blocked before any fetch', async () => {
    const adapter = new GenericHostedCheckoutAdapter(
      'https://169.254.169.254',
      'test-key',
    );
    await expect(adapter.createHostedCheckout(checkout)).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
  });

  it('public name resolving to a private address is blocked (rebinding)', async () => {
    const adapter = new GenericHostedCheckoutAdapter(
      'https://gateway.example.test',
      'test-key',
      {
        lookupFn: () => Promise.resolve([{ address: '10.0.0.5', family: 4 }]),
      },
    );
    await expect(adapter.createHostedCheckout(checkout)).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
  });

  it('redirects are never followed (302 surfaces as provider error)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/internal' });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const addr = server.address() as { port: number };
      const adapter = new GenericHostedCheckoutAdapter(
        `http://127.0.0.1:${addr.port}`,
        'test-key',
        { allowLoopback: true },
      );
      await expect(adapter.createHostedCheckout(checkout)).rejects.toThrow(
        'provider-http-302',
      );
    } finally {
      server.close();
    }
  });

  it('SSRF boundary ranges from the audit3 note are reserved', () => {
    for (const ip of [
      '2001::1', // Teredo 2001::/32
      '2001:10::1', // ORCHID 2001:10::/28
      '2001:20::1', // ORCHIDv2 2001:20::/28
      'fec0::1', // site-local fec0::/10
      '192.88.99.1', // 6to4 relay
    ]) {
      expect({ ip, reserved: isPrivateOrReservedIp(ip) }).toEqual({
        ip,
        reserved: true,
      });
    }
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
  });
});
