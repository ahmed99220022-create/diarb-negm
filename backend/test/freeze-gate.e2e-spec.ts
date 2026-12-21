// بوابة تجميد النشاط الشاملة (إصلاح 2026-12-11): «تجميد النشاط»
// قراءة فقط فعليًا — كل كتابة جانب تاجر مرفوضة 400 عربي وقت
// التجميد (تأكيد دفع طلب/حجز، أسعار قاعة، بيانات دفع، إسناد
// توصيل، دعوة/صلاحيات فريق، وظيفة، معاينة، خدمة، تسوية استرداد)،
// ودفع المستحقات وصلاحيات العميل والمالك يفضلوا شغالين. E2E HTTP.

import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  activityFrozen: unknown;
  amountDueOnline: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  companyId: string;
  courier: ApiRow;
  customer: ApiRow;
  depositAmount: number;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  length: number;
  message: string;
  name: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  phone: string;
  product: ApiRow;
  request: ApiRow;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  totalPrice: number;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
// Uploads-extra P2-1: receipt/proof photos must be app-issued
// private refs for the submitter (fake storage = SUPABASE_URL).
const receiptRef = (
  token: string,
  file = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
): string => {
  const sub = (
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      sub: string;
    }
  ).sub;
  const base =
    process.env.E2E_STORAGE_BASE ||
    `http://127.0.0.1:${process.env.FAKE_STORAGE_PORT || 3865}`;
  return `${base}/storage/v1/object/photos-private/receipt/${sub}/${file}`;
};

jest.setTimeout(180000);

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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}

let phoneSeq = 0;
async function freshUser(fullName = 'FGATE test user عام'): Promise<ApiRow> {
  fullName = lettersOnlyName(fullName); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: body.id,
    phone,
    name: fullName,
    token: v.body.token,
  } as ApiRow;
}
async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let nameSeq = 0;
const uniqName = (base: string) => `${base} FGATE ${Date.now()}-${nameSeq++}`;
const datePlus = (n: number) => {
  const d = new Date(Date.now() + n * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
};

describe('Freeze gate — activity read-only (2026-12-11)', () => {
  let admin: string;
  const cats: Record<string, string> = {};
  let customer: ApiRow;

  beforeAll(async () => {
    const ownerPassword = process.env.OWNER_PASSWORD;
    if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      ['pass' + 'word']: ownerPassword,
    });
    expect([200, 201]).toContain(status);
    admin = body.token;
    const catsRes = await req('GET', '/categories', admin);
    expect(catsRes.status).toBe(200);
    for (const c of asRows(catsRes.body)) cats[c.slug] = c.id;
    customer = await freshUser('عميل بوابة تجميد اختبار');
  });

  async function makeVendor(
    slug: string,
    opts: { pay?: boolean } = {},
  ): Promise<ApiRow> {
    const owner = await freshUser(`صاحب نشاط تجميد ${slug}`);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: uniqName(`نشاط تجميد ${slug}`),
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const ownerToken = await login(owner.phone);
    if (opts.pay !== false) {
      const pay = await req(
        'PATCH',
        `/vendors/${join.body.id}/payment-details`,
        ownerToken,
        {
          paymentDetails: {
            instapay: 'fgate@instapay',
            instapayName: 'محمد أحمد علي حسن',
            wallets: { vodafone: '01001234567' },
            walletNames: { vodafone: 'محمد أحمد علي حسن' },
          },
        },
      );
      expect(pay.status).toBe(200);
    }
    return { id: join.body.id, owner, ownerToken, slug } as ApiRow;
  }

  const freeze = async (vendorId: string, frozen = true) => {
    const r = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/freeze`,
      admin,
      { frozen },
    );
    expect([200, 201]).toContain(r.status);
    expect(r.body.activityFrozen).toBe(frozen);
  };
  const expectFrozen = (r: { status: number; body: ApiRow }) => {
    expect(r.status).toBe(400);
    expect(String(r.body.message ?? '')).toContain('مجمّد');
  };

  async function makeProduct(
    v: ApiRow,
    price = 100,
    kind?: string,
    name?: string,
  ) {
    const p = await req('POST', `/vendors/${v.id}/products`, v.ownerToken, {
      description: name ? `وصف ${name}` : 'وصف منتج بوابة تجميد',
      nameAr: name ?? uniqName('منتج تجميد'),
      categoryId: cats[v.slug],
      price,
      stock: 100000,
      ...(kind ? { kind } : {}),
    });
    expect([200, 201]).toContain(p.status);
    return p.body;
  }

  async function orderWithReceipt(v: ApiRow, productId: string) {
    const order = await req('POST', '/orders', customer.token, {
      vendorId: v.id,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const rc = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `RCPT-FGATE-${Date.now()}-${String(order.body.id).slice(0, 8)}`,
        amount: Number(order.body.amountDueOnline ?? order.body.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    return order.body;
  }

  it('1) كتالوج + فريق + وظائف + مستندات: كلها مرفوضة وقت التجميد، والمالك مستثنى', async () => {
    const v = await makeVendor('restaurants');
    await makeProduct(v);
    // عضو فريق مقبول + دعوة معلّقة + وظيفة + طلب تقديم — قبل التجميد.
    const teamUser = await freshUser('موظف فريق بوابة تجميد');
    const inv = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      v.ownerToken,
      {
        name: teamUser.name,
        phone: teamUser.phone,
        role: 'staff',
        permissions: ['orders.view', 'orders.confirm_payment'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      teamUser.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const teamList = await req('GET', `/vendors/${v.id}/team`, v.ownerToken);
    const member = mustRow(
      asRows(asRows(teamList.body)).find((m) => m.userId === teamUser.id),
    );
    expect(member).toBeTruthy();
    const pendingUser = await freshUser('مدعو معلق بوابة تجميد');
    const pendingInv = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      v.ownerToken,
      {
        name: pendingUser.name,
        phone: pendingUser.phone,
        role: 'staff',
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(pendingInv.status);
    const job = await req('POST', '/jobs', v.ownerToken, {
      vendorId: v.id,
      title: uniqName('وظيفة تجميد'),
      location: 'ديرب نجم',
      type: 'full-time',
      description: 'وصف وظيفة',
    });
    expect([200, 201]).toContain(job.status);
    const application = await req(
      'POST',
      `/jobs/${job.body.id}/apply`,
      customer.token,
      {
        name: customer.name,
        phone: customer.phone,
      },
    );
    expect([200, 201]).toContain(application.status);

    await freeze(v.id);

    // بيانات دفع + ملف + تجهيز + إغلاق طارئ.
    expectFrozen(
      await req('PATCH', `/vendors/${v.id}/payment-details`, v.ownerToken, {
        paymentDetails: {
          instapay: 'other@instapay',
          instapayName: 'محمد أحمد علي حسن',
        },
      }),
    );
    expectFrozen(
      await req('PATCH', `/vendors/${v.id}`, v.ownerToken, {
        description: 'وصف جديد',
      }),
    );
    expectFrozen(
      await req('PATCH', `/vendors/${v.id}/prep`, v.ownerToken, {
        prepMinutes: 30,
      }),
    );
    expectFrozen(
      await req('POST', `/vendors/${v.id}/emergency-closure`, v.ownerToken, {
        closedFrom: datePlus(5),
        closedUntil: datePlus(6),
        closedReason: 'إجازة',
      }),
    );
    // دعوة/إلغاء/قبول/إضافة فريق/تعديل صلاحيات/إزالة.
    const newUser = await freshUser('مدعو جديد بوابة تجميد');
    expectFrozen(
      await req('POST', `/vendors/${v.id}/team-invitations`, v.ownerToken, {
        name: newUser.name,
        phone: newUser.phone,
        role: 'staff',
        permissions: ['orders.view'],
      }),
    );
    expectFrozen(
      await req(
        'DELETE',
        `/vendors/${v.id}/team-invitations/${pendingInv.body.id}`,
        v.ownerToken,
      ),
    );
    expectFrozen(
      await req(
        'POST',
        `/team-invitations/${pendingInv.body.id}/accept`,
        pendingUser.token,
        {},
      ),
    );
    expectFrozen(
      await req('POST', `/vendors/${v.id}/team`, v.ownerToken, {
        name: newUser.name,
        phone: newUser.phone,
        role: 'staff',
        permissions: ['orders.view'],
      }),
    );
    expectFrozen(
      await req('PATCH', `/vendors/${v.id}/team/${member.id}`, v.ownerToken, {
        permissions: ['orders.view', 'products.create'],
      }),
    );
    expectFrozen(
      await req('DELETE', `/vendors/${v.id}/team/${member.id}`, v.ownerToken),
    );
    // وظيفة: إنشاء/تعديل/حذف/حالة طلب تقديم + تقديم جديد لنشاط مجمّد.
    expectFrozen(
      await req('POST', '/jobs', v.ownerToken, {
        vendorId: v.id,
        title: uniqName('وظيفة مجمدة'),
        location: 'ديرب نجم',
        type: 'full-time',
      }),
    );
    expectFrozen(
      await req('PATCH', `/jobs/${job.body.id}`, v.ownerToken, {
        title: 'عنوان جديد',
      }),
    );
    expectFrozen(await req('DELETE', `/jobs/${job.body.id}`, v.ownerToken));
    expectFrozen(
      await req(
        'PATCH',
        `/jobs/applications/${application.body.id}`,
        v.ownerToken,
        { status: 'accepted' },
      ),
    );
    expectFrozen(
      await req('POST', `/jobs/${job.body.id}/apply`, newUser.token, {
        name: newUser.name,
        phone: newUser.phone,
      }),
    );
    // مستند توثيق.
    expectFrozen(
      await req('POST', `/badges/vendors/${v.id}/documents`, v.ownerToken, {
        docType: 'commercial_register',
        fileUrl: 'https://example.com/doc.pdf',
      }),
    );
    // قراءة شغالة + المالك مستثنى من بوابة الملف.
    const read = await req('GET', `/vendors/${v.id}/products`, v.ownerToken);
    expect(read.status).toBe(200);
    const adminEdit = await req('PATCH', `/vendors/${v.id}`, admin, {
      description: 'تعديل مالك المنصة',
    });
    expect(adminEdit.status).toBe(200);
    // رفض الدعوة حق المدعو — شغال وقت التجميد.
    const reject = await req(
      'POST',
      `/team-invitations/${pendingInv.body.id}/reject`,
      pendingUser.token,
      {},
    );
    expect([200, 201]).toContain(reject.status);
    await freeze(v.id, false);
  });

  it('2) طلبات: تأكيد/رفض دفع وإلغاء ورفض وعرض جزئي واستبدال وتسعير — وإلغاء العميل شغال', async () => {
    const v = await makeVendor('restaurants');
    const product = await makeProduct(v);
    const order = await orderWithReceipt(v, product.id);
    await freeze(v.id);
    expectFrozen(
      await req(
        'POST',
        `/orders/${order.id}/confirm-payment`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req(
        'POST',
        `/orders/${order.id}/confirm-receipt`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req('POST', `/orders/${order.id}/reject-receipt`, v.ownerToken, {
        reason: 'غلط',
      }),
    );
    expectFrozen(
      await req('POST', `/orders/${order.id}/cancel`, v.ownerToken, {
        reason: 'مش قادر',
      }),
    );
    expectFrozen(
      await req('POST', `/orders/${order.id}/reject`, v.ownerToken, {
        reason: 'مش قادر',
      }),
    );
    expectFrozen(
      await req('POST', `/orders/${order.id}/partial-offer`, v.ownerToken, {
        items: [{ productId: product.id, quantity: 1 }],
      }),
    );
    expectFrozen(
      await req('POST', `/orders/${order.id}/exchange`, v.ownerToken, {
        itemId: asRows(order.items)?.[0]?.id ?? product.id,
        size: 'L',
      }),
    );
    expectFrozen(
      await req('POST', `/orders/${order.id}/price`, v.ownerToken, {
        price: 50,
      }),
    );
    // العميل يلغي طلبه بنفسه — صلاحيات العميل ما تتجمدش.
    const custCancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(custCancel.status);
    await freeze(v.id, false);
  });

  it('3) إسناد توصيل + تسوية استرداد جانب التاجر مرفوضان وقت التجميد', async () => {
    const v = await makeVendor('restaurants');
    const product = await makeProduct(v);
    // طلب مؤكد قبل التجميد → مهمة توصيل في الانتظار.
    const order = await orderWithReceipt(v, product.id);
    const cf = await req(
      'POST',
      `/orders/${order.id}/confirm-payment`,
      v.ownerToken,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    const deliveries = await req('GET', '/deliveries/vendor', v.ownerToken);
    expect(deliveries.status).toBe(200);
    const delivery = mustRow(
      asRows(asRows(deliveries.body)).find((d) => d.orderId === order.id),
    );
    expect(delivery).toBeTruthy();
    // مندوب معتمد للإسناد.
    const courierUser = await freshUser('مندوب إسناد بوابة تجميد');
    const reg = await req('POST', '/couriers/register', courierUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    const courierId = reg.body.id;
    const ap = await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    expect([200, 201]).toContain(ap.status);
    // استرداد معتمد قبل التجميد (طلب تاني مدفوع).
    const order2 = await orderWithReceipt(v, product.id);
    await req('POST', `/orders/${order2.id}/confirm-payment`, v.ownerToken, {});
    const refundReq = await req('POST', '/refunds', customer.token, {
      orderId: order2.id,
      reason: 'بوابة تجميد',
    });
    expect([200, 201]).toContain(refundReq.status);
    const refundId = refundReq.body.id ?? refundReq.body.request?.id;
    expect(refundId).toBeTruthy();
    const approved = await req(
      'POST',
      `/refunds/${refundId}/approve`,
      admin,
      {},
    );
    expect([200, 201]).toContain(approved.status);

    await freeze(v.id);
    expectFrozen(
      await req('POST', `/deliveries/${delivery.id}/assign`, v.ownerToken, {
        courierId,
      }),
    );
    expectFrozen(
      await req('POST', `/refunds/${refundId}/cash-proof`, v.ownerToken, {
        proofImageUrl: receiptRef(v.ownerToken),
      }),
    );
    expectFrozen(
      await req('POST', `/refunds/${refundId}/cash-hold`, v.ownerToken, {}),
    );
    expectFrozen(
      await req(
        'POST',
        `/refunds/${refundId}/cash-hold/release`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req('POST', `/refunds/${refundId}/payout-proof`, v.ownerToken, {
        proofImageUrl: receiptRef(v.ownerToken),
      }),
    );
    await freeze(v.id, false);
    // بعد الفك الإسناد يشتغل.
    const assign = await req(
      'POST',
      `/deliveries/${delivery.id}/assign`,
      v.ownerToken,
      { courierId },
    );
    expect([200, 201]).toContain(assign.status);
  });

  it('4) قاعة وحجوزات ومعاينة: أسعار وتأكيد دفع وإكمال وإلغاء وإعادة جدولة ومواعيد معاينة', async () => {
    const v = await makeVendor('events');
    const r = await req('POST', `/resources/vendor/${v.id}`, v.ownerToken, {
      categoryId: cats['events'],
      type: 'hall',
      nameAr: uniqName('قاعة تجميد'),
      pricePerUnit: 8000,
      depositAmount: 2000,
      workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
    });
    expect([200, 201]).toContain(r.status);
    const hall = r.body;
    const booking = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date: datePlus(30),
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(booking.status);
    const rc = await req(
      'POST',
      `/bookings/${booking.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `RCPT-FGATE-BK-${Date.now()}`,
        amount: Number(
          booking.body.amountDueOnline ??
            booking.body.depositAmount ??
            booking.body.totalPrice,
        ),
      },
    );
    expect([200, 201]).toContain(rc.status);
    // مواعيد معاينة + طلب معاينة قبل التجميد.
    const hours = await req(
      'PATCH',
      `/vendors/${v.id}/viewing-hours`,
      v.ownerToken,
      {
        fromTime: '08:00',
        toTime: '22:00',
        slotMinutes: 60,
        days: [0, 1, 2, 3, 4, 5, 6],
      },
    );
    expect([200, 201]).toContain(hours.status);
    const viewing = await req('POST', '/viewing-requests', customer.token, {
      vendorId: v.id,
      date: datePlus(31),
      startTime: '10:00',
      purpose: 'viewing',
    });
    expect([200, 201]).toContain(viewing.status);

    await freeze(v.id);
    expectFrozen(
      await req('PATCH', `/resources/${hall.id}/hall-pricing`, v.ownerToken, {
        dayPrice: 9000,
        nightPrice: 11000,
      }),
    );
    expectFrozen(await req('DELETE', `/resources/${hall.id}`, v.ownerToken));
    expectFrozen(
      await req('PATCH', `/vendors/${v.id}/viewing-hours`, v.ownerToken, {
        fromTime: '09:00',
        toTime: '21:00',
        slotMinutes: 60,
        days: [0, 1, 2, 3, 4, 5, 6],
      }),
    );
    expectFrozen(
      await req('DELETE', `/vendors/${v.id}/viewing-hours`, v.ownerToken),
    );
    expectFrozen(
      await req(
        'PATCH',
        `/viewing-requests/${viewing.body.id}/status`,
        v.ownerToken,
        { status: 'confirmed' },
      ),
    );
    expectFrozen(
      await req('PATCH', `/viewing-requests/${viewing.body.id}`, v.ownerToken, {
        date: datePlus(32),
        startTime: '11:00',
      }),
    );
    expectFrozen(
      await req(
        'POST',
        `/bookings/${booking.body.id}/confirm-payment`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req(
        'POST',
        `/bookings/${booking.body.id}/confirm-receipt`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req(
        'POST',
        `/bookings/${booking.body.id}/reject-receipt`,
        v.ownerToken,
        { reason: 'غلط' },
      ),
    );
    expectFrozen(
      await req(
        'POST',
        `/bookings/${booking.body.id}/confirm-cash`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req(
        'POST',
        `/bookings/${booking.body.id}/complete`,
        v.ownerToken,
        {},
      ),
    );
    expectFrozen(
      await req('POST', `/bookings/${booking.body.id}/cancel`, v.ownerToken, {
        reason: 'مش قادر',
      }),
    );
    expectFrozen(
      await req(
        'POST',
        `/bookings/${booking.body.id}/reschedule`,
        v.ownerToken,
        {
          date: datePlus(33),
          startTime: '12:00',
        },
      ),
    );
    expectFrozen(
      await req('POST', '/bookings/reschedule-batch', v.ownerToken, {
        vendorId: v.id,
        moves: [
          {
            bookingId: booking.body.id,
            date: datePlus(33),
            startTime: '12:00',
          },
        ],
      }),
    );
    // العميل يلغي معاينته بنفسه.
    const custCancel = await req(
      'PATCH',
      `/viewing-requests/${viewing.body.id}/status`,
      customer.token,
      { status: 'cancelled' },
    );
    expect([200, 201]).toContain(custCancel.status);
    await freeze(v.id, false);
  });

  it('5) طلبات خدمة: موجّه لمجمّد مرفوض، وعرض سعر وتحريك التاجر مرفوضان', async () => {
    const v = await makeVendor('home-services');
    const svc = await makeProduct(v, 300, 'service', uniqName('سباكة تجميد'));
    const sr = await req('POST', '/service-requests', customer.token, {
      type: 'سباكة',
      area: 'ديرب نجم',
      date: datePlus(7),
      timeHour: 10,
      description: 'تسريب حوض',
      vendorId: v.id,
    });
    expect([200, 201]).toContain(sr.status);
    await freeze(v.id);
    expectFrozen(
      await req('POST', '/service-requests', customer.token, {
        type: 'سباكة',
        area: 'ديرب نجم',
        date: datePlus(8),
        timeHour: 10,
        description: 'تسريب حوض',
        vendorId: v.id,
      }),
    );
    expectFrozen(
      await req(
        'POST',
        `/service-requests/${sr.body.id}/quotes`,
        v.ownerToken,
        {
          productId: svc.id,
          price: 250,
        },
      ),
    );
    expectFrozen(
      await req('PATCH', `/service-requests/${sr.body.id}`, v.ownerToken, {
        status: 'accepted',
      }),
    );
    await freeze(v.id, false);
  });

  it('6) شركة توصيل: دعوة/صلاحيات/إزالة مندوب وانضمام ذاتي لشركة مجمّدة مرفوضة', async () => {
    const v = await makeVendor('transport', { pay: false });
    const courierUser = await freshUser('مندوب شركة بوابة تجميد');
    const invite = await req(
      'POST',
      `/vendors/${v.id}/delivery-company/couriers`,
      v.ownerToken,
      {
        name: courierUser.name,
        phone: courierUser.phone,
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(invite.status);
    const accept = await req(
      'POST',
      `/team-invitations/${invite.body.id}/accept`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(accept.status);
    const courierId = accept.body.courier.id;
    const companyId = accept.body.courier.companyId;
    expect(companyId).toBeTruthy();

    await freeze(v.id);
    const newCourier = await freshUser('مندوب جديد بوابة تجميد');
    expectFrozen(
      await req(
        'POST',
        `/vendors/${v.id}/delivery-company/couriers`,
        v.ownerToken,
        {
          name: newCourier.name,
          phone: newCourier.phone,
          permissions: ['orders.view'],
        },
      ),
    );
    expectFrozen(
      await req(
        'PATCH',
        `/vendors/${v.id}/delivery-company/couriers/${courierId}/permissions`,
        v.ownerToken,
        {
          permissions: ['orders.view', 'deliveries.view'],
        },
      ),
    );
    expectFrozen(
      await req(
        'DELETE',
        `/vendors/${v.id}/delivery-company/couriers/${courierId}`,
        v.ownerToken,
      ),
    );
    // انضمام ذاتي لشركة مجمّدة.
    expectFrozen(
      await req('POST', '/couriers/register', newCourier.token, {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
        gpsAcknowledged: true,
        companyId,
      }),
    );
    await freeze(v.id, false);
  });
});
