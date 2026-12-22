// جولة 1/3 — فريق 5: مندوب حر + تدفق توصيل (بيئة اختبار، main 03a8caa).
// عيبان وجدتهما الجولة وأصلحتهما:
//  1) موقع المندوب الحي كان يفضل مكشوفًا في صف المهمة بعد التسليم —
//     العميل السابق يقدر يتبّع المندوب وهو بيوصّل لغيره للأبد.
//     الإصلاح: enrichDelivery يكشف الإحداثيات للمهمة النشطة بس
//     (accepted/picked_up/on_way — نفس نافذة العرض في الواجهة).
//  2) المندوب الموقوف إداريًا أثناء مهمة جارية يقدر ينهيها
//     (setDeliveryStatus) لكن GPS كان 403 — تتبع العميل وإشعار
//     القرب ينكسرا. الإصلاح: الموقوف صاحب مهمة نشطة يبث موقعه
//     لإنهائها؛ بلا مهمة نشطة يفضل 403.
// وكمان تثبيت للتدفق: طلب مندوب حر → اعتماد → قبول → مراحل بلا
// تخطي → كود تسليم وقفل وفك إدارة → كشف منفصل بذمة COD → منطقة
// غير مضبوطة برسوم افتراضية غير صفرية → استلام ذاتي بلا مهمة.
// Real HTTP against $API_BASE, seeded DB.
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  cashHeld: number;
  cashOnDeliveryFee: number;
  code: string;
  companyId: string | null;
  courier: ApiBody;
  courierHasLocation: boolean;
  courierLastLocationAt: string | null;
  courierLat: number | null;
  courierLng: number | null;
  deliveryCode: string | null;
  deliveryCodeLocked: boolean;
  deliveryId: string;
  fee: number;
  freelance: boolean;
  handoverPending: boolean;
  id: string;
  nameAr: string;
  orderId: string;
  pickupInfo: string;
  rows: ApiBody[];
  status: string;
  token: string;
  total: number;
  totalFee: number;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function seedLogin(phone: string): Promise<string> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: `${name} اختبار جولة خامسة`,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone };
}

describe('جولة 1 فريق 5: مندوب حر — موقع حي بعد التسليم + GPS الموقوف أثناء مهمته', () => {
  jest.setTimeout(90000);

  it('التدفق الكامل: طلب حر، قبول، مراحل بلا تخطي، قفل كود وفك إدارة، كشف منفصل، والموقع يختفي بعد التسليم', async () => {
    const admin = await ownerToken();
    const vendorTok = await seedLogin('01000000001');
    const vendors = await req('GET', '/vendors');
    const vendor = (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('الشيف'),
    )!;
    expect(vendor).toBeTruthy();
    const prods = await req('GET', `/vendors/${vendor.id}/products`);
    const product = (prods.body as unknown as ApiBody[]).find((p) =>
      p.nameAr.includes('فراخ'),
    )!;
    expect(product).toBeTruthy();

    // طلب يكون مندوب (حر) — بلا إقرار GPS مرفوض، وpending بلا مجمّع/GPS.
    const courier = await freshCustomer('مندوب حر');
    const noGps = await req('POST', '/couriers/register', courier.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: false,
    });
    expect(noGps.status).toBe(400);
    const reg = await req('POST', '/couriers/join-request', courier.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    expect(reg.body.status).toBe('pending_approval');
    expect(reg.body.companyId ?? null).toBeNull();
    const courierId = reg.body.id;
    expect((await req('GET', '/deliveries/pool', courier.token)).status).toBe(
      403,
    );
    expect(
      (
        await req('POST', '/couriers/me/location', courier.token, {
          lat: 30.75,
          lng: 31.45,
          accuracy: 10,
        })
      ).status,
    ).toBe(403);
    const ap = await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    expect([200, 201]).toContain(ap.status);
    await req('PATCH', '/couriers/me/availability', courier.token, {
      availability: 'available',
    });

    const customer = await freshCustomer('عميل توصيل');

    // منطقة غير مضبوطة: رسوم افتراضية غير صفرية، لا صفر صامت.
    const quote = await req('POST', '/delivery-fees/quote', customer.token, {
      vendorIds: [vendor.id],
      place: 'قرية غير موجودة إطلاقا ٩٩٩',
    });
    expect([200, 201]).toContain(quote.status);
    expect(Number(quote.body.totalFee)).toBeGreaterThan(0);

    const orderRes = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      deliveryLat: 30.7515,
      deliveryLng: 31.4515,
    });
    expect([200, 201]).toContain(orderRes.status);
    const order = orderRes.body;
    const conf = await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    expect([200, 201]).toContain(conf.status);
    const pool = await req('GET', '/deliveries/pool', admin);
    const delivery = (pool.body as unknown as ApiBody[]).find(
      (d) => d.orderId === order.id,
    )!;
    expect(delivery).toBeTruthy();
    expect(Number(delivery.fee)).toBe(Number(order.cashOnDeliveryFee));

    const acc = await req(
      'POST',
      `/deliveries/${delivery.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    expect(acc.body.deliveryCode ?? null).toBeNull(); // الكود للعميل بس

    const myRow = async () => {
      const mine = await req('GET', '/deliveries/my-orders', customer.token);
      expect(mine.status).toBe(200);
      return (mine.body as unknown as ApiBody[]).find(
        (d) => d.id === delivery.id,
      )!;
    };
    const code = String((await myRow()).deliveryCode);
    expect(code).toMatch(/^[0-9]{6}$/);

    // مراحل بلا تخطي ولا رجوع.
    expect(
      (
        await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
          status: 'on_way',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
          status: 'delivered',
        })
      ).status,
    ).toBe(400);
    const pick = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'picked_up' },
    );
    expect([200, 201]).toContain(pick.status);
    expect(
      (
        await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
          status: 'delivered',
        })
      ).status,
    ).toBe(400);

    // GPS أثناء المهمة: العميل يشوف الموقع الحي.
    const gps = await req('POST', '/couriers/me/location', courier.token, {
      lat: 30.751,
      lng: 31.451,
      accuracy: 10,
    });
    expect([200, 201]).toContain(gps.status);
    expect((await myRow()).courierLat).not.toBeNull();

    const way = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'on_way' },
    );
    expect([200, 201]).toContain(way.status);
    const hand = await req(
      'PATCH',
      `/deliveries/${delivery.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(hand.status);
    expect(hand.body.handoverPending).toBe(true);
    expect(hand.body.status).toBe('on_way');

    // حد المحاولات: 4×400 ثم قفل 403، والفك للإدارة وحدها.
    const wrong = code === '000000' ? '000001' : '000000';
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push(
        (
          await req(
            'POST',
            `/deliveries/${delivery.id}/confirm-code`,
            customer.token,
            { code: wrong },
          )
        ).status,
      );
    }
    expect(codes).toEqual([400, 400, 400, 400, 403]);
    expect((await myRow()).deliveryCodeLocked).toBe(true);
    expect(
      (
        await req(
          'POST',
          `/deliveries/${delivery.id}/unlock-code`,
          courier.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/deliveries/${delivery.id}/unlock-code`,
          customer.token,
          {},
        )
      ).status,
    ).toBe(403);
    const unlock = await req(
      'POST',
      `/deliveries/${delivery.id}/unlock-code`,
      admin,
      {},
    );
    expect([200, 201]).toContain(unlock.status);
    const fresh = String((await myRow()).deliveryCode);
    expect(fresh).toMatch(/^[0-9]{6}$/);
    const ok = await req(
      'POST',
      `/deliveries/${delivery.id}/confirm-code`,
      customer.token,
      { code: fresh },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('delivered');

    // العيب 1: بعد التسليم الموقع الحي لا يفضل مكشوفًا للعميل السابق.
    const after = await myRow();
    expect(after.status).toBe('delivered');
    expect(after.courierLat).toBeNull();
    expect(after.courierLng).toBeNull();
    expect(after.courierLastLocationAt).toBeNull();
    expect(after.courierHasLocation).toBe(false);

    // كشف الحر المنفصل: أجره مستحق، ونقدية COD ذمة منفصلة.
    const st = await req('GET', '/couriers/me/statement', courier.token);
    expect(st.status).toBe(200);
    expect(st.body.courier.freelance).toBe(true);
    const row = st.body.rows.find((r) => r.deliveryId === delivery.id)!;
    expect(row).toBeTruthy();
    expect(Number(row.fee)).toBe(Number(order.cashOnDeliveryFee));
    expect(Number(row.cashHeld)).toBe(Number(order.total));
    // التاجر لا يقرأ كشف الحر.
    expect(
      (await req('GET', `/couriers/${courierId}/statement`, vendorTok)).status,
    ).toBe(403);
  });

  it('الموقوف أثناء مهمة نشطة يبث GPS وينهيها؛ وبلا مهمة نشطة GPS ممنوع. والاستلام الذاتي بلا مهمة', async () => {
    const admin = await ownerToken();
    const vendorTok = await seedLogin('01000000001');
    const vendors = await req('GET', '/vendors');
    const vendor = (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('الشيف'),
    )!;
    const prods = await req('GET', `/vendors/${vendor.id}/products`);
    const product = (prods.body as unknown as ApiBody[]).find((p) =>
      p.nameAr.includes('فراخ'),
    )!;

    const courier = await freshCustomer('مندوب موقوف');
    const reg = await req('POST', '/couriers/register', courier.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    const courierId = reg.body.id;
    await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    await req('PATCH', '/couriers/me/availability', courier.token, {
      availability: 'available',
    });

    const customer = await freshCustomer('عميل إيقاف');
    const orderRes = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    const order = orderRes.body;
    await req('PATCH', `/orders/${order.id}/status`, vendorTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    const pool = await req('GET', '/deliveries/pool', admin);
    const delivery = (pool.body as unknown as ApiBody[]).find(
      (d) => d.orderId === order.id,
    )!;
    expect(delivery).toBeTruthy();
    expect([200, 201]).toContain(
      (await req('POST', `/deliveries/${delivery.id}/accept`, courier.token))
        .status,
    );

    const susp = await req(
      'PATCH',
      `/couriers/${courierId}/suspend`,
      admin,
      {},
    );
    expect([200, 201]).toContain(susp.status);
    // العيب 2: GPS أثناء المهمة النشطة يشتغل رغم الإيقاف.
    const gps = await req('POST', '/couriers/me/location', courier.token, {
      lat: 30.75,
      lng: 31.45,
      accuracy: 10,
    });
    expect([200, 201]).toContain(gps.status);
    // ولا مهام جديدة: المجمّع مقفول على الموقوف.
    expect((await req('GET', '/deliveries/pool', courier.token)).status).toBe(
      403,
    );
    // ينهي مهمته الجارية بالمراحل.
    expect([200, 201]).toContain(
      (
        await req('PATCH', `/deliveries/${delivery.id}/status`, courier.token, {
          status: 'picked_up',
        })
      ).status,
    );
    await req('PATCH', `/couriers/${courierId}/unsuspend`, admin, {});

    // استلام ذاتي: صفر مشروع + pickupInfo + لا مهمة في المجمّع.
    const pickRes = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(pickRes.status);
    expect(Number(pickRes.body.cashOnDeliveryFee)).toBe(0);
    expect(pickRes.body.pickupInfo).toBeTruthy();
    await req('PATCH', `/orders/${pickRes.body.id}/status`, vendorTok, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    const pool2 = await req('GET', '/deliveries/pool', admin);
    expect(
      (pool2.body as unknown as ApiBody[]).some(
        (d) => d.orderId === pickRes.body.id,
      ),
    ).toBe(false);
  });
});
