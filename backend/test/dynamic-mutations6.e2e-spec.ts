// Dynamic API mutations round 6 (2026-12-22): mutation SUCCESS paths
// outside the UI for routes that had no e2e coverage at all on the
// stage8 backend union (872474c3) — found by diffing the route
// inventory (362 mutations) against every e2e suite's literal paths
// (27 uncovered). Real HTTP against $API_BASE, fresh seeded
// synthetic DB only. Each route: legitimate actor succeeds (2xx),
// a second customer / wrong role is refused (401/403/404), and
// self-vs-other IDOR is proven where the route carries an id
// (sessions, waitlist). Nothing here touches production data.
import { lettersOnlyName } from './letters-name';

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(240000);

type Body = Record<string, any>;

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: Body }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders ?? {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const text = await res.text();
  let body: Body;
  try {
    body = JSON.parse(text) as Record<string, unknown> as Body;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

const PW = 'TestPass2026!';
const freshPhone = () =>
  `015${String(30000000 + Math.floor(Math.random() * 60000000))}`;
const SOME_UUID = '44444444-4444-4444-8444-444444444444';

async function freshUser(label: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: PW,
    fullName: lettersOnlyName(label),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { phone, id: String(r.body.id), token: String(v.body.token) };
}

describe('dynamic mutations 6 — uncovered mutation success + IDOR', () => {
  let owner = '';
  let custA: Awaited<ReturnType<typeof freshUser>>;
  let custB: Awaited<ReturnType<typeof freshUser>>;
  let vendorId = '';

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    owner = String(login.body.token);

    custA = await freshUser('عميل طفرات أول');
    custB = await freshUser('عميل طفرات ثان');

    // One approved vendor for the waitlist success path.
    const vendorUser = await freshUser('بائع طفرات');
    const catsRes = await req('GET', '/categories', custA.token);
    expect(catsRes.status).toBe(200);
    const cats = Object.fromEntries(
      (catsRes.body as unknown as Array<{ slug: string; id: string }>).map(
        (c) => [c.slug, c.id],
      ),
    );
    const v = await req('POST', '/vendors', vendorUser.token, {
      nameAr: lettersOnlyName('نشاط طفرات'),
      categoryId: cats.pharmacies,
      phone: '01000000003',
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'نشاط طفرات' },
        instapay: 'dyn6-probe@instapay',
        instapayName: 'نشاط طفرات',
      },
    });
    expect([200, 201]).toContain(v.status);
    vendorId = String(v.body.id);
    const ap = await req('POST', `/vendors/${vendorId}/approve`, owner, {
      categoryId: cats.pharmacies,
      revenueModel: 'subscription',
      amountMonthly: 300,
      commissionPercent: 0,
    });
    expect(ap.status).toBeLessThan(300);
  });

  it('push preferences: own PUT succeeds, other user unaffected, unauth 401', async () => {
    const put = await req('PUT', '/push/preferences', custA.token, {
      pushEnabled: false,
      whatsappEnabled: true,
    });
    expect(put.status).toBeLessThan(300);
    const mine = await req('GET', '/push/preferences', custA.token);
    expect(mine.status).toBe(200);
    expect(mine.body.pushEnabled).toBe(false);
    const other = await req('GET', '/push/preferences', custB.token);
    expect(other.status).toBe(200);
    expect(other.body.pushEnabled).not.toBe(false);
    expect((await req('PUT', '/push/preferences', undefined, {})).status).toBe(
      401,
    );
    // restore
    await req('PUT', '/push/preferences', custA.token, { pushEnabled: true });
  });

  it('notifications read-all: own succeeds, unauth 401', async () => {
    const r = await req('POST', '/notifications/read-all', custA.token, {});
    expect(r.status).toBeLessThan(300);
    expect(
      (await req('POST', '/notifications/read-all', undefined, {})).status,
    ).toBe(401);
  });

  it('uploads sweep-orphans: own succeeds, unauth 401', async () => {
    const r = await req(
      'POST',
      '/uploads/photo/sweep-orphans',
      custA.token,
      {},
    );
    expect(r.status).toBeLessThan(300);
    expect(
      (await req('POST', '/uploads/photo/sweep-orphans', undefined, {})).status,
    ).toBe(401);
  });

  it('waitlist: join own, other cannot cancel (404), owner-of-row cancels', async () => {
    const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const join = await req('POST', '/bookings/waitlist', custA.token, {
      vendorId,
      date,
      startTime: '17:00',
      durationMinutes: 60,
    });
    expect(join.status).toBeLessThan(300);
    const wid = String(join.body.id);
    expect(wid).toBeTruthy();
    const mine = await req('GET', '/bookings/waitlist/mine', custA.token);
    expect(mine.status).toBe(200);
    expect(
      (mine.body as unknown as Array<{ id: string }>).some((w) => w.id === wid),
    ).toBe(true);
    const otherMine = await req('GET', '/bookings/waitlist/mine', custB.token);
    expect(
      (otherMine.body as unknown as Array<{ id: string }>).some(
        (w) => w.id === wid,
      ),
    ).toBe(false);
    const idor = await req(
      'POST',
      `/bookings/waitlist/${wid}/cancel`,
      custB.token,
      {},
    );
    expect(idor.status).toBe(404);
    const cancel = await req(
      'POST',
      `/bookings/waitlist/${wid}/cancel`,
      custA.token,
      {},
    );
    expect(cancel.status).toBeLessThan(300);
    expect(cancel.body.status).toBe('cancelled');
    expect(
      (await req('POST', '/bookings/waitlist', undefined, {})).status,
    ).toBe(401);
  });

  it('auth refresh rotation + logout-device: mobile refresh succeeds once, reuse refused, logout kills it', async () => {
    const login = await req(
      'POST',
      '/auth/login',
      undefined,
      { phone: custA.phone, password: PW },
      { 'x-dn-client': 'mobile' },
    );
    expect([200, 201]).toContain(login.status);
    const rt1 = String(login.body.refreshToken ?? '');
    expect(rt1.length).toBeGreaterThan(10);
    const refreshed = await req('POST', '/auth/refresh', undefined, {
      refreshToken: rt1,
    });
    expect(refreshed.status).toBeLessThan(300);
    expect(String(refreshed.body.token ?? '')).toBeTruthy();
    const rt2 = String(refreshed.body.refreshToken ?? '');
    expect(rt2.length).toBeGreaterThan(10);
    expect(rt2).not.toBe(rt1);
    // Rotated-away token must not work again (replay).
    const replay = await req('POST', '/auth/refresh', undefined, {
      refreshToken: rt1,
    });
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);
    // A garbage / other-shaped token is refused, never 500.
    const garbage = await req('POST', '/auth/refresh', undefined, {
      refreshToken: 'x'.repeat(64),
    });
    expect(garbage.status).toBeGreaterThanOrEqual(400);
    expect(garbage.status).toBeLessThan(500);
    const out = await req('POST', '/auth/logout-device', undefined, {
      refreshToken: rt2,
    });
    expect(out.status).toBeLessThan(300);
    const after = await req('POST', '/auth/refresh', undefined, {
      refreshToken: rt2,
    });
    expect(after.status).toBeGreaterThanOrEqual(400);
    expect(after.status).toBeLessThan(500);
  });

  it('logout-pending: bogus nonce revokes nothing and never 500s', async () => {
    const r = await req('POST', '/auth/logout-pending', undefined, {
      userId: custA.id,
      nonce: 'bogus-nonce-value-123456',
    });
    expect(r.status).toBeLessThan(500);
    expect(r.body.loggedOut).not.toBe(true);
    // custA session still alive
    expect((await req('GET', '/auth/me', custA.token)).status).toBe(200);
  });

  it('sessions: list own, delete other-user session refused, delete own second session, revoke-all except current after step-up', async () => {
    const second = await req('POST', '/auth/login', undefined, {
      phone: custA.phone,
      password: PW,
    });
    expect([200, 201]).toContain(second.status);
    const listA = await req('GET', '/auth/sessions', custA.token);
    expect(listA.status).toBe(200);
    const sessionsA = (Array.isArray(listA.body)
      ? listA.body
      : (listA.body.sessions ?? [])) as unknown as Array<{
      id: string;
      current?: boolean;
    }>;
    expect(sessionsA.length).toBeGreaterThanOrEqual(2);
    const listB = await req('GET', '/auth/sessions', custB.token);
    const sessionsB = (Array.isArray(listB.body)
      ? listB.body
      : (listB.body.sessions ?? [])) as unknown as Array<{ id: string }>;
    expect(sessionsB.length).toBeGreaterThanOrEqual(1);
    // IDOR: A tries to revoke B's session.
    const idor = await req(
      'DELETE',
      `/auth/sessions/${sessionsB[0].id}`,
      custA.token,
    );
    expect(idor.status).toBeGreaterThanOrEqual(400);
    expect(idor.status).toBeLessThan(500);
    expect((await req('GET', '/auth/me', custB.token)).status).toBe(200);
    // Own non-current session delete succeeds.
    const nonCurrent = sessionsA.find((s) => !s.current) ?? sessionsA[0];
    const del = await req(
      'DELETE',
      `/auth/sessions/${nonCurrent.id}`,
      custA.token,
    );
    expect(del.status).toBeLessThan(300);
    // step-up wrong password refused, right password succeeds.
    const badStep = await req('POST', '/auth/step-up', custA.token, {
      password: 'WrongPass2026!',
    });
    expect(badStep.status).toBeGreaterThanOrEqual(400);
    expect(badStep.status).toBeLessThan(500);
    const step = await req('POST', '/auth/step-up', custA.token, {
      password: PW,
    });
    expect(step.status).toBeLessThan(300);
    const revokeAll = await req(
      'POST',
      '/auth/sessions/revoke-all',
      custA.token,
      { exceptCurrent: true },
    );
    expect(revokeAll.status).toBeLessThan(300);
    expect((await req('GET', '/auth/me', custA.token)).status).toBe(200);
    expect(
      (await req('DELETE', `/auth/sessions/${SOME_UUID}`, undefined)).status,
    ).toBe(401);
  });

  it('email codes: resend-code, forgot-password generic, reset-password success then login with new password', async () => {
    const stamp = Date.now();
    const email = `dyn6-${stamp}@example.test`;
    const phone = `010${String(stamp).slice(-8)}`;
    const reg = await req('POST', '/auth/register-email', undefined, {
      fullName: lettersOnlyName('عميل بريد طفرات'),
      email,
      password: PW,
      phone,
    });
    expect([200, 201]).toContain(reg.status);
    const resend = await req('POST', '/auth/resend-code', undefined, {
      email,
    });
    expect(resend.status).toBeLessThan(300);
    const codeRes = await req(
      'GET',
      `/auth/_test/last-code?email=${encodeURIComponent(email)}`,
    );
    expect(codeRes.body.code).toBeTruthy();
    const verify = await req('POST', '/auth/verify-email', undefined, {
      email,
      code: codeRes.body.code,
    });
    expect([200, 201]).toContain(verify.status);
    // forgot: known and unknown email get the same generic success.
    const forgot = await req('POST', '/auth/forgot-password', undefined, {
      email,
    });
    expect(forgot.status).toBeLessThan(300);
    const forgotUnknown = await req(
      'POST',
      '/auth/forgot-password',
      undefined,
      { email: `nobody-${stamp}@example.test` },
    );
    expect(forgotUnknown.status).toBe(forgot.status);
    const resetCode = await req(
      'GET',
      `/auth/_test/last-code?email=${encodeURIComponent(email)}`,
    );
    expect(resetCode.body.code).toBeTruthy();
    const newPw = 'NewPass2026!';
    const reset = await req('POST', '/auth/reset-password', undefined, {
      email,
      code: resetCode.body.code,
      newPassword: newPw,
    });
    expect(reset.status).toBeLessThan(300);
    const loginNew = await req('POST', '/auth/login-email', undefined, {
      email,
      password: newPw,
    });
    expect([200, 201]).toContain(loginNew.status);
    const loginOld = await req('POST', '/auth/login-email', undefined, {
      email,
      password: PW,
    });
    expect(loginOld.status).toBeGreaterThanOrEqual(400);
    expect(loginOld.status).toBeLessThan(500);
    // Reusing the consumed reset code must fail, never 500.
    const reuse = await req('POST', '/auth/reset-password', undefined, {
      email,
      code: resetCode.body.code,
      newPassword: 'ThirdPass2026!',
    });
    expect(reuse.status).toBeGreaterThanOrEqual(400);
    expect(reuse.status).toBeLessThan(500);
  });

  it('phone-claim object/finalize with no open claim: clean 400, never 500', async () => {
    const obj = await req('POST', '/auth/phone-claim/object', custA.token, {});
    expect(obj.status).toBe(400);
    const objBogus = await req(
      'POST',
      '/auth/phone-claim/object',
      custA.token,
      {
        claimId: 'not-a-uuid',
      },
    );
    expect(objBogus.status).toBe(400);
    const fin = await req(
      'POST',
      '/auth/phone-claim/finalize',
      custA.token,
      {},
    );
    expect(fin.status).toBe(400);
    expect(
      (await req('POST', '/auth/phone-claim/object', undefined, {})).status,
    ).toBe(401);
  });

  it('owner sweeps succeed for owner, refused for customer', async () => {
    const sweeps = [
      '/bookings/expire-stale',
      '/bookings/sweep-past-confirmed',
      '/bookings/waitlist-escalate',
      '/ops/escalate-pending',
      '/subscriptions/admin/heal-plan-bindings',
    ];
    for (const path of sweeps) {
      const asCust = await req('POST', path, custA.token, {});
      expect([401, 403]).toContain(asCust.status);
      const asOwner = await req('POST', path, owner, {});
      expect(asOwner.status).toBeLessThan(300);
    }
  });

  it('gov-directory PUT: owner saves and restores, customer 403', async () => {
    const before = await req('GET', '/gov-directory', undefined);
    expect(before.status).toBe(200);
    const entries = (
      Array.isArray(before.body) ? before.body : (before.body.entries ?? [])
    ) as unknown[];
    const asCust = await req('PUT', '/gov-directory', custA.token, {
      entries,
    });
    expect(asCust.status).toBe(403);
    const save = await req('PUT', '/gov-directory', owner, { entries });
    expect(save.status).toBeLessThan(300);
    expect(save.body.saved).toBe(true);
  });

  it('subscription tiers PATCH: owner (stepped up) rewrites same table, customer 403', async () => {
    const tiersRes = await req('GET', '/subscriptions/tiers', owner);
    expect(tiersRes.status).toBe(200);
    const tiers = (Array.isArray(tiersRes.body)
      ? tiersRes.body
      : (tiersRes.body.tiers ?? [])) as unknown as Array<{
      category: string;
      size?: string;
      amount: number;
    }>;
    const payload = tiers.length
      ? tiers
      : [{ category: 'pharmacies', size: 'standard', amount: 0 }];
    const asCust = await req('PATCH', '/subscriptions/tiers', custA.token, {
      tiers: payload,
    });
    expect(asCust.status).toBe(403);
    const step = await req('POST', '/auth/step-up', owner, {
      password: process.env.OWNER_PASSWORD,
    });
    expect(step.status).toBeLessThan(300);
    const patch = await req('PATCH', '/subscriptions/tiers', owner, {
      tiers: payload,
    });
    expect(patch.status).toBeLessThan(300);
  });

  it('owner-options POST clear_override: owner succeeds, customer 403', async () => {
    const asCust = await req(
      'POST',
      '/admin/owner-options/orders_new',
      custA.token,
      { mode: 'clear_override' },
    );
    expect(asCust.status).toBe(403);
    const asOwner = await req(
      'POST',
      '/admin/owner-options/orders_new',
      owner,
      { mode: 'clear_override' },
    );
    expect(asOwner.status).toBeLessThan(300);
  });

  it('backup restore-cancel: owner (stepped up) succeeds with no restore running, customer 403', async () => {
    const asCust = await req(
      'POST',
      '/admin/backups/restore-cancel',
      custA.token,
      {},
    );
    expect(asCust.status).toBe(403);
    await req('POST', '/auth/step-up', owner, {
      password: process.env.OWNER_PASSWORD,
    });
    const asOwner = await req(
      'POST',
      '/admin/backups/restore-cancel',
      owner,
      {},
    );
    expect(asOwner.status).toBeLessThan(300);
    expect(asOwner.body.cancelRequested).toBe(false);
  });

  it('admin storage delete: customer 403, owner on nonexistent synthetic path clean 4xx never 500', async () => {
    const path = `/admin/storage/receipt/${SOME_UUID}/dyn6-nonexistent.jpg`;
    const asCust = await req('DELETE', path, custA.token, {
      confirmText: 'حذف',
    });
    expect(asCust.status).toBe(403);
    const asOwner = await req('DELETE', path, owner, {
      confirmText: 'حذف',
    });
    expect(asOwner.status).toBeGreaterThanOrEqual(400);
    expect(asOwner.status).toBeLessThan(500);
  });

  it('card-gateway webhook unsigned: refused cleanly, never 500, no state change claimed', async () => {
    const r = await req('POST', '/card-gateway/webhook', undefined, {
      event: 'payment.succeeded',
      id: `dyn6-${Date.now()}`,
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });
});
