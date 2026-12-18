// Part-B D4 — server contract the ticket↔order links rely on: a
// ticket created with an order number (DN-…) stores the order id and
// the list/detail payloads carry the orderNumber back, so the
// frontend can render the DN- link (w4MapTicket refCode) and resolve
// the ticket for an order (w4TicketForOrder).
jest.setTimeout(30000);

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
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function get(path: string, token?: string) {
  return req('GET', path, token);
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل اختبار ديرب نجم',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, token: v.body.token as string, phone };
}

const vendorToken = () => loginAs('01000000001');

describe('Part-B D4 — ticket created by order number carries it back', () => {
  let owner: string;
  let customer: { id: string; token: string; phone: string };

  beforeAll(async () => {
    owner = await ownerToken();
    customer = await freshCustomer();
  });

  it('a ticket linked by DN- number returns orderId + orderNumber in list and detail', async () => {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) =>
      (v.nameAr as string).includes('الشيف'),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    const product = [...(prods.body as any[])].sort(
      (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
    )[0];
    const vTok = await vendorToken();
    await req('PATCH', `/products/${product.id}`, vTok, { stock: 100 });
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const orderNumber = o.body.orderNumber as string;
    expect(orderNumber).toMatch(/^DN-/);
    const t = await req('POST', '/tickets', customer.token, {
      type: 'order',
      category: 'complaint',
      orderNumber,
      subject: 'مشكلة في الطلب',
      description: 'تفاصيل المشكلة',
    });
    expect([200, 201]).toContain(t.status);
    expect(t.body.orderId).toBe(o.body.id);
    const list = await get('/tickets', owner);
    expect(list.status).toBe(200);
    const row = ((list.body as any[]) || []).find(
      (x: any) => x.id === t.body.id,
    );
    expect(row).toBeTruthy();
    expect(row.orderId).toBe(o.body.id);
    expect(row.orderNumber).toBe(orderNumber);
    const detail = await get(`/tickets/${t.body.id}`, owner);
    expect(detail.status).toBe(200);
    expect(detail.body.orderId).toBe(o.body.id);
    expect(detail.body.orderNumber).toBe(orderNumber);
    await req('POST', `/orders/${o.body.id}/cancel`, customer.token, {});
  });
});
