// تنبيهات واتساب — اختبارات الخدمة (بلا شبكة وبلا قاعدة بيانات).
// التوكن والـ phoneNumberId يُضبطان في process.env لكل اختبار؛
// المرسل مزيف يسجل الاستدعاءات ولا يتصل بـ Meta أبدًا.
import { WhatsappService } from './whatsapp.module';
import { WHATSAPP_DEFAULT_SENDER } from './whatsapp-metrics';

function fakeConfigRepo(store: Map<string, unknown>) {
  return {
    findOne: jest.fn(async ({ where }: any) => {
      const v = store.get(where.key);
      return v === undefined ? null : { key: where.key, value: v };
    }),
    create: jest.fn((dto: any) => ({ ...dto })),
    save: jest.fn(async (row: any) => {
      store.set(row.key, row.value);
      return row;
    }),
  };
}

describe('WhatsappService', () => {
  const OLD_ENV = { ...process.env };
  let store: Map<string, unknown>;
  let auditRows: any[];
  let users: any[];
  let senderCalls: any[];
  let svc: WhatsappService;

  beforeEach(() => {
    store = new Map();
    auditRows = [];
    users = [
      { id: 'owner-1', role: 'admin', fullName: 'مالك المنصة', phone: '01000000000' },
      { id: 'cust-1', role: 'customer', fullName: 'عميل اختبار عام', phone: '01091463109' },
      { id: 'nophone-1', role: 'customer', fullName: 'عميل بلا هاتف عام', phone: null },
    ];
    senderCalls = [];
    process.env = { ...OLD_ENV };
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.WHATSAPP_APP_ID;
    delete process.env.WHATSAPP_APP_SECRET;
    delete process.env.PUBLIC_BACKEND_URL;
    const config: any = fakeConfigRepo(store);
    const audit: any = {
      create: jest.fn((dto: any) => ({ ...dto })),
      save: jest.fn(async (row: any) => { auditRows.push(row); return row; }),
    };
    const usersRepo: any = {
      findOne: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null),
      count: jest.fn(async () => 0),
      find: jest.fn(async () => []),
    };
    const sender = jest.fn(async (args: any) => { senderCalls.push(args); return { ok: true, status: 200 }; });
    svc = new WhatsappService(config, audit, usersRepo, { getRepository: () => usersRepo } as any, sender as any);
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  const owner = { id: 'owner-1', role: 'admin' } as any;
  const customer = { id: 'cust-1', role: 'customer' } as any;

  it('الحالة الافتراضية: غير مفعّل، غير متربط، الرقم الافتراضي، حزمة جاهزة', async () => {
    const st: any = await svc.getStatus(owner);
    expect(st.enabled).toBe(false);
    expect(st.senderNumber).toBe(WHATSAPP_DEFAULT_SENDER);
    expect(st.connected).toBe(false);
    expect(st.activationKind).toBe('manager');
    expect(st.activationUrl).toContain('facebook.com');
    expect(st.webhookUrl).toMatch(/\/whatsapp\/webhook$/);
    expect(st.verifyToken).toMatch(/^wa-verify-/);
    expect(st.templates.length).toBeGreaterThanOrEqual(7);
    expect(st.checklist.find((c: any) => c.key === 'connection').ready).toBe(false);
    expect(st.checklist.find((c: any) => c.key === 'templates').ready).toBe(true);
  });

  it('غير المالك: 403 على الحالة والتفعيل', async () => {
    await expect(svc.getStatus(customer)).rejects.toThrow('الإجراء ده لمالك المنصة بس');
    await expect(svc.enable(customer)).rejects.toThrow('الإجراء ده لمالك المنصة بس');
    await expect(svc.disable(customer)).rejects.toThrow('الإجراء ده لمالك المنصة بس');
  });

  it('تفعيل بلا ربط: لا يتغير شيء، والرد يحمل صفحة التفعيل', async () => {
    const res: any = await svc.enable(owner);
    expect(res.enabled).toBe(false);
    expect(res.needsConnection).toBe(true);
    expect(res.activationUrl).toContain('facebook.com');
    const st: any = await svc.getStatus(owner);
    expect(st.enabled).toBe(false);
    expect(auditRows.filter((r) => r.action === 'whatsapp.enabled')).toHaveLength(0);
  });

  it('تفعيل مع الربط: يفعّل فورًا ويُسجَّل في التدقيق', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    const res: any = await svc.enable(owner);
    expect(res.enabled).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.needsConnection).toBe(false);
    expect(auditRows.filter((r) => r.action === 'whatsapp.enabled')).toHaveLength(1);
    // تفعيل ثانٍ متماثل بلا صف تدقيق ثانٍ.
    await svc.enable(owner);
    expect(auditRows.filter((r) => r.action === 'whatsapp.enabled')).toHaveLength(1);
  });

  it('عدم تفعيل: يلغي فورًا ويُسجَّل في التدقيق', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    await svc.enable(owner);
    const res: any = await svc.disable(owner);
    expect(res.enabled).toBe(false);
    expect(auditRows.filter((r) => r.action === 'whatsapp.disabled')).toHaveLength(1);
    const st: any = await svc.getStatus(owner);
    expect(st.enabled).toBe(false);
  });

  it('تغيير الرقم: غلط 400، وصح يُحفظ ويُسجَّل', async () => {
    await expect(svc.setSenderNumber(owner, '12345')).rejects.toThrow();
    await expect(svc.setSenderNumber(owner, '0109146310')).rejects.toThrow();
    const res: any = await svc.setSenderNumber(owner, '01123456789');
    expect(res.senderNumber).toBe('01123456789');
    expect(auditRows.filter((r) => r.action === 'whatsapp.sender_changed')).toHaveLength(1);
    const st: any = await svc.getStatus(owner);
    expect(st.senderNumber).toBe('01123456789');
  });

  it('الحالة محفوظة: التفعيل يبقى بعد إعادة القراءة', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    await svc.enable(owner);
    const again: any = await svc.getStatus(owner);
    expect(again.enabled).toBe(true);
  });

  it('إرسال الإشعار: مغلق → تخطٍّ صامت بلا أي استدعاء', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    const r: any = await svc.sendNotification('cust-1', 'عنوان', 'نص');
    expect(r.skipped).toBe('disabled');
    expect(senderCalls).toHaveLength(0);
  });

  it('إرسال الإشعار: مفعّل + متربط → قالب عام على رقم E.164', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '999888777';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    await svc.enable(owner);
    const r: any = await svc.sendNotification('cust-1', 'تم تأكيد طلبك', 'طلبك DN-1 مؤكد');
    expect(r.ok).toBe(true);
    expect(senderCalls).toHaveLength(1);
    expect(senderCalls[0].url).toContain('graph.facebook.com/v21.0/999888777/messages');
    expect(senderCalls[0].token).toBe('test-token');
    expect(senderCalls[0].body.to).toBe('+201091463109');
    expect(senderCalls[0].body.template.name).toBe('diarbnegm_update');
    expect(senderCalls[0].body.template.language.code).toBe('ar');
    expect(senderCalls[0].body.template.components[0].parameters[0].text).toBe('تم تأكيد طلبك');
  });

  it('إرسال الإشعار: بلا هاتف → تخطٍّ صامت', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '999888777';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    await svc.enable(owner);
    const r: any = await svc.sendNotification('nophone-1', 'عنوان', 'نص');
    expect(r.skipped).toBe('no-phone');
    expect(senderCalls).toHaveLength(0);
  });

  it('إرسال الإشعار: فشل المرسل لا يرمي أبدًا', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '999888777';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
    const config: any = fakeConfigRepo(store);
    const audit: any = { create: jest.fn((d: any) => d), save: jest.fn(async (r: any) => r) };
    const usersRepo: any = { findOne: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null) };
    const failing = new WhatsappService(config, audit, usersRepo, { getRepository: () => usersRepo } as any, (async () => { throw new Error('boom'); }) as any);
    await failing.enable(owner);
    const r: any = await failing.sendNotification('cust-1', 'عنوان', 'نص');
    expect(r.ok).toBe(false);
  });

  it('تحقق الـ webhook: توكن غلط 403 منطقيًا، وصح يرد التحدي', async () => {
    const st: any = await svc.getStatus(owner);
    expect(await svc.verifyWebhook('subscribe', 'wrong', 'CHAL')).toBeNull();
    expect(await svc.verifyWebhook('unsubscribe', st.verifyToken, 'CHAL')).toBeNull();
    expect(await svc.verifyWebhook('subscribe', st.verifyToken, 'CHAL-123')).toBe('CHAL-123');
  });

  it('checkConnection يعكس البيئة لحظيًا', async () => {
    const before: any = await svc.checkConnection(owner);
    expect(before.connected).toBe(false);
    process.env.WHATSAPP_ACCESS_TOKEN = 't';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1';
    const after: any = await svc.checkConnection(owner);
    expect(after.connected).toBe(true);
  });

  it('عودة الـ Embedded Signup: كود صحيح 200 بصفحة خطوات بلا كود', () => {
    const p = svc.embeddedSignupReturnPage({ code: 'CODE-SECRET-123', state: 'whatsapp-activation' });
    expect(p.status).toBe(200);
    expect(p.html).toContain('تم استلام رمز التفعيل');
    expect(p.html).toContain('WHATSAPP_ACCESS_TOKEN');
    expect(p.html).toContain('diarbnegm_update');
    expect(p.html).not.toContain('CODE-SECRET-123');
  });

  it('عودة الـ Embedded Signup: حالة غلط أو بلا كود 403', () => {
    expect(svc.embeddedSignupReturnPage({ code: 'x', state: 'nope' }).status).toBe(403);
    expect(svc.embeddedSignupReturnPage({ state: 'whatsapp-activation' }).status).toBe(403);
    expect(svc.embeddedSignupReturnPage({}).status).toBe(403);
  });

  it('عودة الـ Embedded Signup: إلغاء من Meta 200 برسالة إعادة محاولة', () => {
    const p = svc.embeddedSignupReturnPage({ error: 'access_denied', state: 'whatsapp-activation' });
    expect(p.status).toBe(200);
    expect(p.html).toContain('عملية الربط اتلغت');
  });

  it('Phase8-C: تفعيل بتوكن وهاتف بلا سر تطبيق = ممنوع، والتشيك ليست توضح', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
    delete process.env.WHATSAPP_APP_SECRET;
    const res: any = await svc.enable(owner);
    expect(res.enabled).toBe(false);
    expect(res.needsConnection).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.appSecretConfigured).toBe(false);
    expect(res.checklist.find((c: any) => c.key === 'webhook-secret').ready).toBe(false);
    expect(senderCalls).toHaveLength(0);
    const st: any = await svc.getStatus(owner);
    expect(st.enabled).toBe(false);
  });

  it('Phase8-C: قيم مسافات فقط ليست ربطًا (توكن/هاتف/سر)', async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = '   ';
    process.env.WHATSAPP_PHONE_NUMBER_ID = ' 123456789 ';
    process.env.WHATSAPP_APP_SECRET = '   ';
    const res: any = await svc.enable(owner);
    expect(res.enabled).toBe(false);
    expect(res.connected).toBe(false);
    expect(res.appSecretConfigured).toBe(false);
    const r: any = await svc.sendNotification('cust-1', 'عنوان', 'نص');
    expect(r.skipped).toBe('disabled');
    expect(senderCalls).toHaveLength(0);
  });
});
