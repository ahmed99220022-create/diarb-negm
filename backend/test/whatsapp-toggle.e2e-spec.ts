// تنبيهات واتساب — زرّا تفعيل/عدم تفعيل (Ahmed 2026-12-08 22:33).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true).
//
// المغطى هنا: الحالة الافتراضية (غير مفعّل/غير متربط)، تفعيل بلا
// ربط يفتح صفحة التفعيل ولا يفعّل، عدم تفعيل، تغيير الرقم (صح/غلط)،
// الحالة محفوظة بعد إعادة القراءة، غير المالك 403، بلا توكن 401،
// تحقق الـ webhook (توكن غلط 403، وصح يرد التحدي)، واستقبال الـ
// webhook. مسار «متربط» (توكن حقيقي) يُغطى في وحدات الخدمة بمُرسل
// مزيف — الـ e2e لا يتصل بـ Meta أبدًا.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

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

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

let phoneSeq = 0;
async function freshCustomer(): Promise<{ token: string; phone: string }> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل واتساب اختبار عام',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { token: v.body.token as string, phone };
}

describe('WhatsApp toggle (owner panel)', () => {
  let owner: string;
  let customer: string;

  beforeAll(async () => {
    owner = await ownerToken();
    customer = (await freshCustomer()).token;
  });

  it('الحالة الافتراضية: غير مفعّل، غير متربط، حزمة تفعيل جاهزة', async () => {
    const { status, body }: any = await get('/admin/whatsapp/status', owner);
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.connected).toBe(false);
    expect(body.senderNumber).toBe('01091463109');
    expect(body.activationUrl).toContain('facebook.com');
    expect(body.webhookUrl).toMatch(/\/whatsapp\/webhook$/);
    expect(typeof body.verifyToken).toBe('string');
    expect(body.verifyToken.length).toBeGreaterThan(10);
    expect(Array.isArray(body.templates)).toBe(true);
    expect(body.templates.length).toBeGreaterThanOrEqual(7);
    expect(body.templates[0].name).toBe('diarbnegm_update');
    expect(body.checklist.find((c: any) => c.key === 'connection').ready).toBe(
      false,
    );
    expect(body.checklist.find((c: any) => c.key === 'templates').ready).toBe(
      true,
    );
  });

  it('تفعيل بلا ربط: 200 مع needsConnection، ولا يتفعّل شيء', async () => {
    const { status, body }: any = await req(
      'POST',
      '/admin/whatsapp/enable',
      owner,
      {},
    );
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.needsConnection).toBe(true);
    expect(body.activationUrl).toContain('facebook.com');
    const after: any = await get('/admin/whatsapp/status', owner);
    expect(after.body.enabled).toBe(false);
  });

  it('عدم تفعيل: 200 وال حالة تبقى غير مفعّلة', async () => {
    const { status, body }: any = await req(
      'POST',
      '/admin/whatsapp/disable',
      owner,
      {},
    );
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
  });

  it('تغيير الرقم: غلط 400، وصح يُحفظ ويظهر في الحالة', async () => {
    const bad: any = await req('POST', '/admin/whatsapp/sender-number', owner, {
      number: '12345',
    });
    expect(bad.status).toBe(400);
    const ok: any = await req('POST', '/admin/whatsapp/sender-number', owner, {
      number: '01123456789',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.senderNumber).toBe('01123456789');
    const st: any = await get('/admin/whatsapp/status', owner);
    expect(st.body.senderNumber).toBe('01123456789');
    // إعادة الرقم الافتراضي حتى لا تتأثر سويتات أخرى بنفس القاعدة.
    const back: any = await req(
      'POST',
      '/admin/whatsapp/sender-number',
      owner,
      { number: '01091463109' },
    );
    expect(back.status).toBe(200);
    expect(back.body.senderNumber).toBe('01091463109');
  });

  it('تحقق الربط: 200 ويعكس عدم الربط', async () => {
    const { status, body }: any = await req(
      'POST',
      '/admin/whatsapp/check-connection',
      owner,
      {},
    );
    expect(status).toBe(200);
    expect(body.connected).toBe(false);
    expect(body.enabled).toBe(false);
  });

  it('غير المالك: 403 على الحالة والتفعيل وعدم التفعيل', async () => {
    expect((await get('/admin/whatsapp/status', customer)).status).toBe(403);
    expect(
      (await req('POST', '/admin/whatsapp/enable', customer, {})).status,
    ).toBe(403);
    expect(
      (await req('POST', '/admin/whatsapp/disable', customer, {})).status,
    ).toBe(403);
    expect(
      (
        await req('POST', '/admin/whatsapp/sender-number', customer, {
          number: '01123456789',
        })
      ).status,
    ).toBe(403);
  });

  it('بلا توكن: 401 على الحالة', async () => {
    expect((await get('/admin/whatsapp/status')).status).toBe(401);
  });

  it('تحقق الـ webhook: توكن غلط 403، وصح يرد التحدي نصًا', async () => {
    const st: any = await get('/admin/whatsapp/status', owner);
    const token = st.body.verifyToken as string;
    const bad = await fetch(
      BASE +
        '/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHAL-1',
    );
    expect(bad.status).toBe(403);
    const ok = await fetch(
      BASE +
        `/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=CHAL-9`,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('CHAL-9');
  });

  it('استقبال الـ webhook: 200 {received:true}', async () => {
    const res = await fetch(BASE + '/whatsapp/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ object: 'whatsapp_business_account', entry: [] }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).received).toBe(true);
  });

  it('عودة الـ Embedded Signup: كود صحيح 200 بصفحة خطوات بلا كود، وحالة غلط 403', async () => {
    const ok = await fetch(
      BASE +
        '/whatsapp/embedded-signup-return?code=CODE-SECRET-123&state=whatsapp-activation',
    );
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toContain('تم استلام رمز التفعيل');
    expect(html).toContain('WHATSAPP_ACCESS_TOKEN');
    expect(html).toContain('diarbnegm_update');
    expect(html).not.toContain('CODE-SECRET-123');
    const bad = await fetch(
      BASE + '/whatsapp/embedded-signup-return?code=x&state=nope',
    );
    expect(bad.status).toBe(403);
    const err = await fetch(
      BASE +
        '/whatsapp/embedded-signup-return?error=access_denied&state=whatsapp-activation',
    );
    expect(err.status).toBe(200);
    expect(await err.text()).toContain('عملية الربط اتلغت في Meta');
  });
});
