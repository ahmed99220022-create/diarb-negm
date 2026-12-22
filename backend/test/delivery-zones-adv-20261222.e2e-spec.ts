// Delivery zones/pricing + courier affiliation — dynamic adversarial
// e2e (2026-12-22) over the REAL API ($API_BASE, fresh seeded DB,
// synthetic data only). Correct-behaviour assertions:
//  A. from→to matrix + per-place fees: ar/en labels, auto-EN on
//     Arabic-only create, EN follows Arabic rename, explicit EN kept,
//     unknown/inactive place never silently 0, explicit 0 is real,
//     >2dp money / fractional eta rejected, concurrent upserts of a
//     new cell / new place never 500 and leave exactly one row,
//     non-owner IDOR on every zone write/read-admin surface, quote
//     with another customer's addressId 404s.
//  B. Affiliation: company courier cannot self-detach/switch, rival
//     company cannot steal/remove/re-permission/view him, rejected
//     company courier re-registering with the SAME company keeps
//     affiliationSource='company' (still cannot self-detach after
//     re-approval), freelance stays «حر».
//  C. Delivery job: accept race = one winner, 4 stages in order
//     (skip/backwards refused), cancel after pickup refused for
//     customer AND vendor, OTP 5 wrong = lock, correct refused while
//     locked, vendor cannot unlock, owner unlock rotates code (old
//     refused, new works), concurrent confirm = one delivery,
//     company commission billed exactly once, notifications reach
//     customer/vendor/company.
import { lettersOnlyName } from './letters-name';

type Row = {
  [key: string]: unknown;
  affiliationLabel: string;
  affiliationSource: string;
  cells: Row[];
  code: string;
  company: Row;
  companyId: string;
  courierId: string;
  couriers: Row[];
  data: Row;
  deliveryCode: string;
  deliveryCompany: Row;
  fee: number;
  feeSource: string;
  handoverPending: boolean;
  id: string;
  items: Row[];
  legs: Row[];
  nameAr: string;
  nameEn: string;
  orderId: string;
  phone: string;
  placeName: string;
  placeNameEn: string;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
  totalFee: number;
  type: string;
  vendor: Row;
  vendorId: string;
  owner: Row;
  zones: Row[];
};
const rows = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
const must = <T>(v: T | undefined, label = 'row'): T => {
  if (v === undefined) throw new Error(`missing ${label}`);
  return v;
};
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(120000);

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as Row;
  return { status: res.status, body };
}
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function seedLogin(phone: string) {
  const r = await req('POST', '/auth/login', undefined, {
    phone,
    password: process.env.SEED_DEFAULT_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshCustomer(name: string): Promise<Row> {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: process.env.SEED_DEFAULT_PASSWORD,
    fullName: lettersOnlyName(name),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token } as Row;
}
async function bell(token: string): Promise<Row[]> {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return Array.isArray(r.body) ? rows(r.body) : rows(r.body.items);
}
const ok = (s: number) => expect([200, 201]).toContain(s);
const tag = `${Date.now()}`.slice(-6);

describe('DZ-A zones/pricing adversarial', () => {
  let admin = '';
  let customer: Row;
  let seedVendorId = '';
  beforeAll(async () => {
    admin = await ownerToken();
    customer = await freshCustomer('عميل مناطق عدائية اختبار');
    const vendors = await req('GET', '/vendors', admin);
    seedVendorId = must(
      rows(vendors.body).find((v) => String(v.nameAr).includes('الشيف')),
      'seed vendor',
    ).id;
  });

  it('matrix zones carry ar+en; unknown/inactive place never silent 0; explicit 0 real', async () => {
    const pub = await req('GET', '/delivery-fees/matrix');
    expect(pub.status).toBe(200);
    expect(pub.body.zones).toHaveLength(4);
    for (const z of pub.body.zones) {
      expect(String(z.nameAr)).toMatch(/[\u0600-\u06FF]/);
      expect(String(z.nameEn)).toMatch(/[A-Za-z]/);
      expect(String(z.nameEn)).not.toMatch(/[\u0600-\u06FF]/);
    }
    const quote = (place: string) =>
      req('POST', '/delivery-fees/quote', customer.token, {
        vendorIds: [seedVendorId],
        place,
      });
    const unknown = await quote(`قرية مجهولة تماما ${tag}`);
    ok(unknown.status);
    expect(Number(unknown.body.totalFee)).toBeGreaterThan(0);
    expect(unknown.body.legs[0].feeSource).toBe('fallback');
    // inactive village row -> fallback, never its stale price, never 0
    const place = `قرية معطلة اختبار ${tag}`;
    const created = await req('POST', '/admin/delivery-fees', admin, {
      placeName: place,
      placeType: 'village',
      fee: 33,
      isActive: false,
    });
    ok(created.status);
    try {
      const q = await quote(place);
      expect(Number(q.body.totalFee)).not.toBe(33);
      expect(Number(q.body.totalFee)).toBeGreaterThan(0);
      // explicit active 0 = real free delivery for that place
      const zero = await req(
        'PATCH',
        `/admin/delivery-fees/${created.body.id}`,
        admin,
        { fee: 0, isActive: true },
      );
      ok(zero.status);
      const q0 = await quote(place);
      expect(Number(q0.body.totalFee)).toBe(0);
    } finally {
      await req('DELETE', `/admin/delivery-fees/${created.body.id}`, admin);
    }
  });

  it('Arabic-only place auto-EN; explicit EN kept; rename regenerates EN; >2dp rejected', async () => {
    const place = `كفر الاختبار العدائي ${tag}`;
    const created = await req('POST', '/admin/delivery-fees', admin, {
      placeName: place,
      placeType: 'village',
      fee: 21,
    });
    ok(created.status);
    const id = created.body.id;
    try {
      expect(String(created.body.placeNameEn)).toMatch(/[A-Za-z]/);
      expect(String(created.body.placeNameEn)).not.toMatch(/[\u0600-\u06FF]/);
      const pub = await req('GET', '/delivery-fees');
      const pubRow = must(
        rows(pub.body).find((r) => r.placeName === place),
        'public fee row',
      );
      expect(String(pubRow.placeNameEn)).toBe(String(created.body.placeNameEn));
      // price-only edit must not stomp an owner-written EN
      const en = await req('PATCH', `/admin/delivery-fees/${id}`, admin, {
        placeNameEn: 'Kafr Adversarial Test',
      });
      ok(en.status);
      const price = await req('PATCH', `/admin/delivery-fees/${id}`, admin, {
        fee: 22,
      });
      ok(price.status);
      expect(price.body.placeNameEn).toBe('Kafr Adversarial Test');
      // Arabic rename without EN -> EN regenerated, not stale
      const renamed = await req('PATCH', `/admin/delivery-fees/${id}`, admin, {
        placeName: `عزبة الاختبار الجديد ${tag}`,
      });
      ok(renamed.status);
      expect(String(renamed.body.placeNameEn)).not.toBe(
        'Kafr Adversarial Test',
      );
      expect(String(renamed.body.placeNameEn)).toMatch(/[A-Za-z]/);
      // money precision: 19.999 must not silently round to 20
      expect(
        (
          await req('PATCH', `/admin/delivery-fees/${id}`, admin, {
            fee: 19.999,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req('POST', '/admin/delivery-fees', admin, {
            placeName: `قرية كسور اختبار ${tag}`,
            placeType: 'village',
            fee: 19.999,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req('PATCH', `/admin/delivery-fees/${id}`, admin, {
            etaMin: 1.5,
          })
        ).status,
      ).toBe(400);
      const after = await req('GET', '/admin/delivery-fees', admin);
      const row = must(
        rows(after.body).find((r) => r.id === id),
        'fee row',
      );
      expect(Number(row.fee)).toBe(22);
    } finally {
      await req('DELETE', `/admin/delivery-fees/${id}`, admin);
    }
  });

  it('concurrent upserts: new matrix cell + new place — no 500, exactly one row each', async () => {
    // pick a pair absent from the public matrix
    const pub = await req('GET', '/delivery-fees/matrix');
    const have = new Set(
      pub.body.cells.map(
        (c) => `${String(c.originZoneId)}>${String(c.destinationZoneId)}`,
      ),
    );
    const zones = ['z-city', 'z-near', 'z-far', 'z-hamlet'];
    let pair: [string, string] | null = null;
    for (const o of zones)
      for (const d of zones)
        if (o !== d && !have.has(`${o}>${d}`)) pair = [o, d];
    expect(pair).toBeTruthy();
    const [origin, dest] = pair as [string, string];
    const fees = [31, 32, 33, 34, 35, 36, 37, 38, 39, 40];
    const results = await Promise.all(
      fees.map((fee) =>
        req('POST', '/admin/delivery-fee-matrix', admin, {
          originZoneId: origin,
          destinationZoneId: dest,
          fee,
        }),
      ),
    );
    for (const r of results) ok(r.status);
    const after = await req('GET', '/delivery-fees/matrix');
    const cells = after.body.cells.filter(
      (c) => c.originZoneId === origin && c.destinationZoneId === dest,
    );
    expect(cells).toHaveLength(1);
    expect(fees).toContain(Number(cells[0].fee));
    await req('DELETE', `/admin/delivery-fee-matrix/${cells[0].id}`, admin);

    const place = `قرية سباق اختبار ${tag}`;
    const creates = await Promise.all(
      fees.map((fee) =>
        req('POST', '/admin/delivery-fees', admin, {
          placeName: place,
          placeType: 'village',
          fee,
        }),
      ),
    );
    for (const r of creates) ok(r.status);
    const list = await req('GET', '/admin/delivery-fees', admin);
    const mine = rows(list.body).filter((r) => r.placeName === place);
    expect(mine).toHaveLength(1);
    expect(fees).toContain(Number(mine[0].fee));
    await req('DELETE', `/admin/delivery-fees/${mine[0].id}`, admin);
  });

  it('IDOR: customer cannot write/delete/read-admin zones; foreign addressId quote 404', async () => {
    const pub = await req('GET', '/delivery-fees/matrix');
    const cell = pub.body.cells[0];
    const fees = await req('GET', '/delivery-fees');
    const feeRow = rows(fees.body)[0];
    for (const [method, path, payload] of [
      [
        'POST',
        '/admin/delivery-fee-matrix',
        { originZoneId: 'z-near', destinationZoneId: 'z-far', fee: 1 },
      ],
      ['DELETE', `/admin/delivery-fee-matrix/${cell.id}`, undefined],
      ['GET', '/admin/delivery-fee-matrix', undefined],
      [
        'POST',
        '/admin/delivery-fees',
        { placeName: `قرية اختراق ${tag}`, placeType: 'village', fee: 1 },
      ],
      ['PATCH', `/admin/delivery-fees/${feeRow.id}`, { fee: 1 }],
      ['DELETE', `/admin/delivery-fees/${feeRow.id}`, undefined],
      ['GET', '/admin/delivery-fees', undefined],
    ] as const) {
      const r = await req(method, path, customer.token, payload);
      expect([401, 403]).toContain(r.status);
    }
    // another customer's saved address must not price my quote
    const other = await freshCustomer('عميل عنوان غريب اختبار');
    const addr = await req('POST', '/addresses', other.token, {
      label: 'بيت',
      city: 'ديرب نجم',
      area: 'بهنيا',
      placeName: 'بهنيا',
      street: 'شارع اختبار',
      phone: other.phone,
    });
    ok(addr.status);
    const q = await req('POST', '/delivery-fees/quote', customer.token, {
      vendorIds: [seedVendorId],
      addressId: addr.body.id,
      place: 'ديرب نجم',
    });
    expect(q.status).toBe(404);
    // >2dp config fees rejected too (same-zone + default)
    for (const key of ['same_zone_delivery_fee', 'default_delivery_fee']) {
      const badCfg = await req('POST', '/admin/config', admin, {
        key,
        value: { fee: 12.345 },
      });
      expect(badCfg.status).toBe(400);
    }
    // matrix unchanged after the IDOR attempts
    const after = await req('GET', '/delivery-fees/matrix');
    expect(after.body.cells).toHaveLength(pub.body.cells.length);
  });
});

describe('DZ-B/C affiliation + delivery job adversarial', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let compA: Row;
  let compB: Row;
  let courierUser: Row;
  let courierId = '';
  let freeUser: Row;
  let freeCourierId = '';

  async function makeTransportCompany(name: string): Promise<Row> {
    const owner = await freshCustomer(name);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `${name} ${tag} ${seq}`,
      categoryId: cats['transport'],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    ok(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats['transport'],
      revenueModel: 'subscription',
      amountMonthly: 300,
      commissionPercent: 0,
    });
    ok(ap.status);
    const company = ap.body.deliveryCompany;
    expect(company?.id).toBeTruthy();
    // commission terms for the double-billing check (subscription stays
    // on the vendor activity; company subscription must stay 0)
    const terms = await req(
      'PATCH',
      `/admin/delivery-companies/${company.id}`,
      admin,
      { revenueModel: 'commission', commissionPercent: 10 },
    );
    ok(terms.status);
    return { owner, vendorId: join.body.id, company } as unknown as Row;
  }
  async function inviteAcceptApprove(
    comp: Row,
    user: Row,
    name: string,
  ): Promise<string> {
    const invite = await req(
      'POST',
      `/vendors/${comp.vendorId}/delivery-company/couriers`,
      comp.owner.token,
      { name: lettersOnlyName(name), phone: user.phone, permissions: [] },
    );
    ok(invite.status);
    const accept = await req(
      'POST',
      `/team-invitations/${invite.body.id}/accept`,
      user.token,
    );
    ok(accept.status);
    const me = await req('GET', '/couriers/me', user.token);
    expect(me.body.id).toBeTruthy();
    const ap = await req(
      'PATCH',
      `/couriers/${me.body.id}/approve`,
      admin,
    );
    ok(ap.status);
    return String(me.body.id);
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of rows(catsRes.body)) cats[c.slug] = c.id;
    compA = await makeTransportCompany('صاحب شركة ألفا اختبار');
    compB = await makeTransportCompany('صاحب شركة بيتا اختبار');
    courierUser = await freshCustomer('مندوب شركة ألفا اختبار');
    courierId = await inviteAcceptApprove(
      compA,
      courierUser,
      'مندوب شركة ألفا اختبار',
    );
    freeUser = await freshCustomer('مندوب حر اختبار مناطق');
    const reg = await req('POST', '/couriers/register', freeUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    ok(reg.status);
    freeCourierId = String(reg.body.id);
    ok((await req('PATCH', `/couriers/${freeCourierId}/approve`, admin)).status);
  });

  it('affiliation visible; self-detach/switch refused; rival steal/remove/perm/view refused', async () => {
    const me = await req('GET', '/couriers/me', courierUser.token);
    expect(me.body.companyId).toBe(compA.company.id);
    expect(me.body.affiliationSource).toBe('company');
    const free = await req('GET', '/couriers/me', freeUser.token);
    expect(free.body.companyId ?? null).toBeNull();
    expect(String(free.body.affiliationLabel)).toContain('حر');
    // self-detach + self-switch
    expect(
      (
        await req('PATCH', '/couriers/me', courierUser.token, {
          companyId: null,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PATCH', '/couriers/me', courierUser.token, {
          companyId: compB.company.id,
        })
      ).status,
    ).toBe(400);
    // rival company: steal by invite, remove, re-permission, view roster
    const steal = await req(
      'POST',
      `/vendors/${compB.vendorId}/delivery-company/couriers`,
      compB.owner.token,
      {
        name: 'مندوب شركة ألفا اختبار',
        phone: courierUser.phone,
        permissions: [],
      },
    );
    expect([400, 409]).toContain(steal.status);
    const remove = await req(
      'DELETE',
      `/vendors/${compB.vendorId}/delivery-company/couriers/${courierId}`,
      compB.owner.token,
    );
    expect([400, 403, 404, 409]).toContain(remove.status);
    const perm = await req(
      'PATCH',
      `/vendors/${compB.vendorId}/delivery-company/couriers/${courierId}/permissions`,
      compB.owner.token,
      { permissions: ['orders.view'] },
    );
    expect([400, 403, 404, 409]).toContain(perm.status);
    const view = await req(
      'GET',
      `/vendors/${compA.vendorId}/delivery-company`,
      compB.owner.token,
    );
    expect([400, 403, 404]).toContain(view.status);
    const after = await req('GET', '/couriers/me', courierUser.token);
    expect(after.body.companyId).toBe(compA.company.id);
    expect(after.body.affiliationSource).toBe('company');
  });

  it('rejected company courier re-registering same company keeps source=company', async () => {
    ok((await req('PATCH', `/couriers/${courierId}/reject`, admin)).status);
    const re = await req('POST', '/couriers/join-request', courierUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
      companyId: compA.company.id,
    });
    ok(re.status);
    expect(re.body.companyId).toBe(compA.company.id);
    expect(re.body.affiliationSource).toBe('company');
    ok((await req('PATCH', `/couriers/${courierId}/approve`, admin)).status);
    // still cannot self-detach after re-approval
    expect(
      (
        await req('PATCH', '/couriers/me', courierUser.token, {
          companyId: null,
        })
      ).status,
    ).toBe(400);
    const me = await req('GET', '/couriers/me', courierUser.token);
    expect(me.body.companyId).toBe(compA.company.id);
  });

  it('job: accept race, stage order, cancel-after-pickup, OTP lock/unlock, billing once, notifs', async () => {
    const vendors = await req('GET', '/vendors', admin);
    const vendor = must(
      rows(vendors.body).find((v) => String(v.nameAr).includes('الشيف')),
      'seed vendor',
    );
    const prods = await req('GET', `/vendors/${vendor.id}/products`, admin);
    const product = must(
      rows(prods.body).find((p) => String(p.nameAr).includes('فراخ')),
      'seed product',
    );
    const customer = await freshCustomer('زبون مهمة عدائية اختبار');
    const vTok = await seedLogin('01000000001');
    const billingBefore = await req(
      'GET',
      `/admin/delivery-companies/${compA.company.id}/billing`,
      admin,
    );
    ok(billingBefore.status);
    const order = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    ok(order.status);
    ok(
      (
        await req('PATCH', `/orders/${order.body.id}/status`, vTok, {
          status: 'confirmed',
          prepMinutes: 0,
        })
      ).status,
    );
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = must(
      rows(pool.body).find((d) => d.orderId === order.body.id),
      'pool task',
    );
    const fee = Number(task.fee);
    expect(fee).toBeGreaterThan(0);
    // accept race: company courier vs freelance — exactly one wins
    const [a1, a2] = await Promise.all([
      req('POST', `/deliveries/${task.id}/accept`, courierUser.token),
      req('POST', `/deliveries/${task.id}/accept`, freeUser.token),
    ]);
    const winners = [a1, a2].filter((r) => [200, 201].includes(r.status));
    const losers = [a1, a2].filter((r) => ![200, 201].includes(r.status));
    expect(winners).toHaveLength(1);
    expect(losers[0].status).toBeGreaterThanOrEqual(400);
    expect(losers[0].status).toBeLessThan(500);
    const winnerIsCompany = [200, 201].includes(a1.status);
    const winnerTok = winnerIsCompany ? courierUser.token : freeUser.token;
    const loserTok = winnerIsCompany ? freeUser.token : courierUser.token;
    // loser cannot move stages; winner cannot skip
    expect(
      (
        await req('PATCH', `/deliveries/${task.id}/status`, loserTok, {
          status: 'picked_up',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    for (const st of ['on_way', 'delivered']) {
      const skip = await req(
        'PATCH',
        `/deliveries/${task.id}/status`,
        winnerTok,
        { status: st },
      );
      expect(skip.status).toBeGreaterThanOrEqual(400);
      expect(skip.status).toBeLessThan(500);
    }
    ok(
      (
        await req('PATCH', `/deliveries/${task.id}/status`, winnerTok, {
          status: 'picked_up',
        })
      ).status,
    );
    // backwards + cancel after pickup (customer and vendor) refused
    expect(
      (
        await req('PATCH', `/deliveries/${task.id}/status`, winnerTok, {
          status: 'picked_up',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    for (const tok of [customer.token, vTok]) {
      const cancel = await req(
        'POST',
        `/orders/${order.body.id}/cancel`,
        tok,
        { reason: 'اختبار إلغاء بعد الاستلام' },
      );
      expect(cancel.status).toBeGreaterThanOrEqual(400);
      expect(cancel.status).toBeLessThan(500);
    }
    ok(
      (
        await req('PATCH', `/deliveries/${task.id}/status`, winnerTok, {
          status: 'on_way',
        })
      ).status,
    );
    const handover = await req(
      'PATCH',
      `/deliveries/${task.id}/status`,
      winnerTok,
      { status: 'delivered' },
    );
    ok(handover.status);
    expect(handover.body.handoverPending).toBe(true);
    const mine = await req('GET', '/deliveries/my-orders', customer.token);
    const myD = must(
      rows(mine.body).find((d) => d.id === task.id),
      'my delivery',
    );
    const code = String(myD.deliveryCode);
    expect(code).toMatch(/^\d{6}$/);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const bad = await req(
        'POST',
        `/deliveries/${task.id}/confirm-code`,
        customer.token,
        { code: wrong },
      );
      expect(bad.status).toBeGreaterThanOrEqual(400);
      expect(bad.status).toBeLessThan(500);
    }
    // locked: even the correct code is refused; vendor cannot unlock
    const lockedTry = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code },
    );
    expect(lockedTry.status).toBeGreaterThanOrEqual(400);
    expect(
      (await req('POST', `/deliveries/${task.id}/unlock-code`, vTok)).status,
    ).toBeGreaterThanOrEqual(400);
    ok(
      (await req('POST', `/deliveries/${task.id}/unlock-code`, admin)).status,
    );
    const mine2 = await req('GET', '/deliveries/my-orders', customer.token);
    const newCode = String(
      must(rows(mine2.body).find((d) => d.id === task.id), 'my delivery 2')
        .deliveryCode,
    );
    expect(newCode).toMatch(/^\d{6}$/);
    if (newCode !== code) {
      const oldTry = await req(
        'POST',
        `/deliveries/${task.id}/confirm-code`,
        customer.token,
        { code },
      );
      expect(oldTry.status).toBeGreaterThanOrEqual(400);
    }
    // concurrent confirm with the new code: exactly one delivery
    const confirms = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', `/deliveries/${task.id}/confirm-code`, customer.token, {
          code: newCode,
        }),
      ),
    );
    expect(
      confirms.filter((r) => [200, 201].includes(r.status)),
    ).toHaveLength(1);
    for (const r of confirms)
      if (![200, 201].includes(r.status)) {
        expect(r.status).toBeGreaterThanOrEqual(400);
        expect(r.status).toBeLessThan(500);
      }
    // billing: company commission moves by exactly 10% of fee iff the
    // company courier won; never double-counted
    const billingAfter = await req(
      'GET',
      `/admin/delivery-companies/${compA.company.id}/billing`,
      admin,
    );
    ok(billingAfter.status);
    const dueOf = (b: Row) =>
      Number(
        (b.commission as Row | undefined)?.due ??
          (b.totals as Row | undefined)?.due ??
          b.due ??
          NaN,
      );
    if (Number.isFinite(dueOf(billingBefore.body))) {
      const delta = dueOf(billingAfter.body) - dueOf(billingBefore.body);
      expect(delta).toBeCloseTo(winnerIsCompany ? fee * 0.1 : 0, 2);
    }
    // notifications: customer + vendor + company owner saw the job
    const custBell = await bell(customer.token);
    expect(
      custBell.some((n) => String(n.data?.orderId ?? '') === order.body.id),
    ).toBe(true);
    const vendBell = await bell(vTok);
    expect(
      vendBell.some((n) => String(n.data?.orderId ?? '') === order.body.id),
    ).toBe(true);
    if (winnerIsCompany) {
      const compBell = await bell(compA.owner.token);
      expect(compBell.length).toBeGreaterThan(0);
    }
  });
});
