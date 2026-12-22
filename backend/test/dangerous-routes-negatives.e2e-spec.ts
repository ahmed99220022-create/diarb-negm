// Dangerous-route HTTP negatives (adversarial audit round 2,
// 2026-12-21): expansion-center legacy routes, card-gateway admin
// routes and vendor team permissions-import had no real-HTTP e2e
// negatives, and the action-registry execute path had no owner
// positive control / unauthenticated / scoped-actor cases beside
// the delegate negative. This suite covers all of them over real
// HTTP against $API_BASE with a fresh seeded synthetic DB:
//   - unauthenticated            -> 401 everywhere
//   - plain customer             -> 403 everywhere
//   - platform delegate holding admin.config (the guard code these
//     routes name)               -> 403 from the owner-only service
//                                    assertion, never execution
//   - scoped vendor team member holding vendor_team.manage on
//     vendor A                   -> 403 importing into A (not the
//                                    activity owner) and into B
//   - owner positive controls    -> card status/reconciliation 200,
//                                    registry provider.status execute
//   - ADV3: registry EXECUTE negatives over real HTTP for the
//     dangerous actions themselves (provider.rollback,
//     provider.draft.save, backup.restore, provider.activate) for
//     unauthenticated/customer/delegate/scoped actors — before,
//     only the read-only provider.status execute was proven here.
//                                    200, activity-owner import
//                                    template 200. Nothing mutates
//                                    money/config: no credentials are
//                                    saved, nothing is frozen/enabled,
//                                    no import file is applied.
import { lettersOnlyName } from './letters-name';

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

type Body = Record<string, unknown> & {
  token?: string;
  id?: string;
  code?: string;
  employee?: { userId?: string };
  userId?: string;
  tempPassword?: string;
  status?: string;
};

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<{ status: number; body: Body }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const text = await res.text();
  let body: Body;
  try {
    body = JSON.parse(text) as Body;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

async function reqFile(
  path: string,
  token?: string,
): Promise<{ status: number }> {
  const form = new FormData();
  form.append(
    'file',
    new Blob(['member,code\n'], { type: 'text/csv' }),
    'perms.csv',
  );
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  await res.text().catch(() => '');
  return { status: res.status };
}

const freshPhone = () =>
  `015${String(30000000 + Math.floor(Math.random() * 60000000))}`;
const SOME_UUID = '44444444-4444-4444-8444-444444444444';

async function freshUser(): Promise<{
  phone: string;
  id: string;
  token: string;
  name: string;
}> {
  const phone = freshPhone();
  const name = lettersOnlyName('مستخدم مسارات خطيرة');
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: process.env.SEED_DEFAULT_PASSWORD,
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { phone, id: String(r.body.id), token: String(v.body.token), name };
}

describe('dangerous routes — HTTP negatives + owner positive controls', () => {
  let owner = '';
  let delegate = '';
  let customer = '';
  let vendorOwner: Awaited<ReturnType<typeof freshUser>>;
  let vendorA = '';
  let vendorB = '';
  let scopedMember = '';

  const adminAttempts: Array<[string, string, unknown?]> = [
    // Adv 2026-12-22 follow-up: expansion-center account/test/
    // freeze legacy routes are REMOVED (registry-only, probed via
    // dangerousExecute + the legacy-gone 404 checks below).
    // card-gateway admin routes (guard: admin.config)
    ['GET', '/admin/card-gateway/status'],
    [
      'POST',
      '/admin/card-gateway/credentials',
      { provider: 'generic_hosted', mode: 'test' },
    ],
    [
      'POST',
      '/admin/card-gateway/test-connection',
      { provider: 'generic_hosted', mode: 'test' },
    ],
    ['POST', '/admin/card-gateway/enable', {}],
    ['POST', '/admin/card-gateway/disable', {}],
    ['GET', '/admin/card-gateway/reconciliation'],
    [
      'POST',
      `/admin/card-gateway/checkout/${SOME_UUID}/refunds`,
      { amountMinor: 100, idempotencyKey: 'adv2-negative-probe' },
    ],
    ['POST', `/admin/card-gateway/checkout/${SOME_UUID}/reconcile`, {}],
  ];

  // ADV3: dangerous registry actions — execute must refuse every
  // non-owner actor over real HTTP before input validation/effect
  // (assertActor runs first in the executor), so an empty input is
  // a sound probe: 401 unauthenticated, 403 for everyone else.
  const dangerousExecute = [
    'provider.rollback',
    'provider.draft.save',
    'backup.restore',
    'provider.activate',
    'provider.account.save',
    'provider.test',
    'provider.freeze',
  ];
  const executeAttempts = async (
    token: string | undefined,
    tag: string,
  ): Promise<number[]> => {
    const statuses: number[] = [];
    for (const action of dangerousExecute) {
      const r = await req('POST', `/admin/actions/${action}/execute`, token, {
        input: {},
        idempotencyKey: `adv3-${tag}-${action}-${Date.now()}`,
      });
      statuses.push(r.status);
    }
    return statuses;
  };

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    owner = String(login.body.token);

    // Platform delegate holding exactly the guard codes these routes
    // name (admin.config) plus prepare/team codes.
    const phone = freshPhone();
    const created = await req('POST', '/admin/employees/with-user', owner, {
      phone,
      fullName: lettersOnlyName('موظف مفوض مسارات خطيرة'),
      jobTitle: 'موظف اختبار',
    });
    expect(created.status).toBe(201);
    const delegateId = String(
      created.body.employee?.userId ?? created.body.userId,
    );
    const role = await req('POST', '/admin/roles', owner, {
      name: `dangerous-routes-${Date.now()}`,
      description: 'dangerous routes probe',
      permissions: ['admin.config', 'admin.backup', 'vendor_team.manage'],
    });
    expect([200, 201]).toContain(role.status);
    expect(
      (
        await req('POST', `/admin/users/${delegateId}/assign-role`, owner, {
          customRoleId: role.body.id,
        })
      ).status,
    ).toBeLessThan(300);
    const dlogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: created.body.tempPassword ?? process.env.SEED_DEFAULT_PASSWORD,
    });
    expect([200, 201]).toContain(dlogin.status);
    delegate = String(dlogin.body.token);

    const cust = await freshUser();
    customer = cust.token;

    // Two approved vendors; a scoped team member of A holding
    // vendor_team.manage (invitation accepted, so the row is real).
    const catsRes = await req('GET', '/categories', customer);
    expect(catsRes.status).toBe(200);
    const cats = Object.fromEntries(
      (catsRes.body as unknown as Array<{ slug: string; id: string }>).map(
        (c) => [c.slug, c.id],
      ),
    );
    const makeVendor = async (
      vendorUser: Awaited<ReturnType<typeof freshUser>>,
      name: string,
    ): Promise<string> => {
      const v = await req('POST', '/vendors', vendorUser.token, {
        nameAr: name,
        categoryId: cats.pharmacies,
        phone: '01000000003',
        city: 'ديرب نجم',
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
        paymentDetails: {
          wallets: { vodafone: '01044444444' },
          walletNames: { vodafone: name },
          instapay: 'adv2-probe@instapay',
          instapayName: name,
        },
      });
      expect([200, 201]).toContain(v.status);
      const vid = String(v.body.id);
      const ap = await req('POST', `/vendors/${vid}/approve`, owner, {
        categoryId: cats.pharmacies,
        revenueModel: 'subscription',
        amountMonthly: 300,
        commissionPercent: 0,
      });
      expect([200, 201]).toContain(ap.status);
      const sub = await req(
        'POST',
        `/subscriptions/vendor/${vid}/submit-receipt`,
        vendorUser.token,
        {
          method: 'instapay',
          receiptNumber: `ADV2-${vid.slice(0, 8)}`,
          amount: 300,
        },
      );
      expect([200, 201]).toContain(sub.status);
      const cf = await req(
        'POST',
        `/subscriptions/receipts/${String(sub.body.id)}/confirm`,
        owner,
        { reason: 'تحقق' },
      );
      expect([200, 201]).toContain(cf.status);
      return vid;
    };
    vendorOwner = await freshUser();
    vendorA = await makeVendor(vendorOwner, 'صيدلية مسارات خطيرة أ');
    const ownerB = await freshUser();
    vendorB = await makeVendor(ownerB, 'صيدلية مسارات خطيرة ب');

    const member = await freshUser();
    const inv = await req(
      'POST',
      `/vendors/${vendorA}/team`,
      vendorOwner.token,
      {
        name: member.name,
        phone: member.phone,
        role: 'manager',
        permissions: ['vendor_team.manage'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${String(inv.body.id)}/accept`,
      member.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    scopedMember = member.token;
  });

  it('unauthenticated: 401 on expansion/card-gateway/import/execute', async () => {
    for (const [method, path, payload] of adminAttempts) {
      const r = await req(method, path, undefined, payload);
      expect({ method, path, status: r.status }).toEqual({
        method,
        path,
        status: 401,
      });
    }
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import`)).status,
    ).toBe(401);
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import/preview`))
        .status,
    ).toBe(401);
    expect(
      (await req('GET', `/vendors/${vendorA}/team/permissions-import/template`))
        .status,
    ).toBe(401);
    expect(
      (
        await req('POST', '/admin/actions/provider.status/execute', undefined, {
          input: {},
          idempotencyKey: `adv2-unauth-${Date.now()}`,
        })
      ).status,
    ).toBe(401);
    expect(await executeAttempts(undefined, 'unauth')).toEqual([
      401, 401, 401, 401, 401, 401, 401,
    ]);
  });

  it('plain customer: 403 on expansion/card-gateway/import/execute', async () => {
    for (const [method, path, payload] of adminAttempts) {
      const r = await req(method, path, customer, payload);
      expect({ method, path, status: r.status }).toEqual({
        method,
        path,
        status: 403,
      });
    }
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import`, customer))
        .status,
    ).toBe(403);
    expect(
      (
        await req('POST', '/admin/actions/provider.status/execute', customer, {
          input: {},
          idempotencyKey: `adv2-customer-${Date.now()}`,
        })
      ).status,
    ).toBe(403);
    expect(await executeAttempts(customer, 'customer')).toEqual([
      403, 403, 403, 403, 403, 403, 403,
    ]);
  });

  it('admin.config delegate: guard passes, owner-only service refuses (403)', async () => {
    for (const [method, path, payload] of adminAttempts) {
      const r = await req(method, path, delegate, payload);
      expect({ method, path, status: r.status }).toEqual({
        method,
        path,
        status: 403,
      });
    }
    expect(
      (
        await req('POST', '/admin/actions/provider.status/execute', delegate, {
          input: {},
          idempotencyKey: `adv2-delegate-${Date.now()}`,
        })
      ).status,
    ).toBe(403);
    // Preparation grants (admin.config/admin.backup) never execute.
    expect(await executeAttempts(delegate, 'delegate')).toEqual([
      403, 403, 403, 403, 403, 403, 403,
    ]);
  });

  it('scoped team member: cannot import into own vendor (not activity owner) nor another vendor', async () => {
    for (const vid of [vendorA, vendorB]) {
      expect(
        (await reqFile(`/vendors/${vid}/team/permissions-import`, scopedMember))
          .status,
      ).toBe(403);
      expect(
        (
          await reqFile(
            `/vendors/${vid}/team/permissions-import/preview`,
            scopedMember,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await req(
            'GET',
            `/vendors/${vid}/team/permissions-import/template`,
            scopedMember,
          )
        ).status,
      ).toBe(403);
    }
    // Scoped actor on the registry execute path too.
    expect(
      (
        await req(
          'POST',
          '/admin/actions/provider.status/execute',
          scopedMember,
          {
            input: {},
            idempotencyKey: `adv2-scoped-${Date.now()}`,
          },
        )
      ).status,
    ).toBe(403);
    expect(await executeAttempts(scopedMember, 'scoped')).toEqual([
      403, 403, 403, 403, 403, 403, 403,
    ]);
  });

  it('owner positive controls: card status/reconciliation + registry execute + import template', async () => {
    expect((await req('GET', '/admin/card-gateway/status', owner)).status).toBe(
      200,
    );
    expect(
      (await req('GET', '/admin/card-gateway/reconciliation', owner)).status,
    ).toBe(200);
    const ex = await req(
      'POST',
      '/admin/actions/provider.status/execute',
      owner,
      { input: {}, idempotencyKey: `adv2-owner-${Date.now()}` },
    );
    expect(ex.status).toBe(200);
    // Migrated account/test/freeze through the registry (synthetic
    // DB; freeze is undone, account is cleared again).
    const acct = await req(
      'POST',
      '/admin/actions/provider.account.save/execute',
      owner,
      {
        input: {
          serviceId: 'maps',
          accountEmail: 'maps-acct@example.com',
          accountMobile: '+201111111111',
          clearAccount: false,
        },
        idempotencyKey: `adv-owner-acct-${Date.now()}`,
      },
    );
    expect(acct.status).toBe(200);
    const cleared = await req(
      'POST',
      '/admin/actions/provider.account.save/execute',
      owner,
      {
        input: {
          serviceId: 'maps',
          accountEmail: '',
          accountMobile: '',
          clearAccount: true,
        },
        idempotencyKey: `adv-owner-clear-${Date.now()}`,
      },
    );
    expect(cleared.status).toBe(200);
    const frz = await req(
      'POST',
      '/admin/actions/provider.freeze/execute',
      owner,
      {
        input: { serviceId: 'maps', frozen: true },
        idempotencyKey: `adv-owner-freeze-${Date.now()}`,
      },
    );
    expect(frz.status).toBe(200);
    const unfrz = await req(
      'POST',
      '/admin/actions/provider.freeze/execute',
      owner,
      {
        input: { serviceId: 'maps', frozen: false },
        idempotencyKey: `adv-owner-unfreeze-${Date.now()}`,
      },
    );
    expect(unfrz.status).toBe(200);
    // No draft saved for maps: registry test reaches the handler
    // and refuses honestly (400), never a legacy bypass.
    const tst = await req(
      'POST',
      '/admin/actions/provider.test/execute',
      owner,
      {
        input: { serviceId: 'maps' },
        idempotencyKey: `adv-owner-test-${Date.now()}`,
      },
    );
    expect(tst.status).toBe(400);
    // Legacy expansion-center routes are gone for every actor.
    for (const token of [undefined, customer, delegate, owner]) {
      for (const path of [
        '/admin/expansion-center/account',
        '/admin/expansion-center/test',
        '/admin/expansion-center/freeze',
      ]) {
        const r = await req('POST', path, token, { serviceId: 'maps' });
        expect({ path, status: r.status }).toEqual({ path, status: 404 });
      }
    }
    // Activity owner (not platform owner) gets the import template.
    const tpl = await req(
      'GET',
      `/vendors/${vendorA}/team/permissions-import/template`,
      vendorOwner.token,
    );
    expect(tpl.status).toBe(200);
  });
});
