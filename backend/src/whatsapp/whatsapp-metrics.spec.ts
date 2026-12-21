// تنبيهات واتساب — اختبارات الدوال النقية (بلا شبكة وبلا قاعدة بيانات).
import {
  toE164Egyptian,
  isEgyptianMobile,
  buildActivationPackage,
  WHATSAPP_TEMPLATES,
  WHATSAPP_DEFAULT_SENDER,
} from './whatsapp-metrics';

describe('whatsapp-metrics — E.164 مصري', () => {
  it('01XXXXXXXXX → +20...', () => {
    expect(toE164Egyptian('01091463109')).toBe('+201091463109');
    expect(toE164Egyptian('01123456789')).toBe('+201123456789');
  });
  it('صيغ +20 و20 تمر كما هي', () => {
    expect(toE164Egyptian('+201091463109')).toBe('+201091463109');
    expect(toE164Egyptian('201091463109')).toBe('+201091463109');
  });
  it('أرقام ناقصة/زائدة/فارغة → null', () => {
    expect(toE164Egyptian('0109146310')).toBeNull();
    expect(toE164Egyptian('011123456789')).toBeNull();
    expect(toE164Egyptian('')).toBeNull();
    expect(toE164Egyptian('12345')).toBeNull();
    expect(toE164Egyptian('+442071234567')).toBeNull();
  });
  it('isEgyptianMobile يطابق التحويل', () => {
    expect(isEgyptianMobile('01091463109')).toBe(true);
    expect(isEgyptianMobile('0109146310')).toBe(false);
  });
});

describe('whatsapp-metrics — كتالوج القوالب', () => {
  it('القالب العام موجود أولًا وكل القوالب Utility بالعربية', () => {
    expect(WHATSAPP_TEMPLATES[0].name).toBe('diarbnegm_update');
    expect(WHATSAPP_TEMPLATES.length).toBe(2); // ar+en of the one used template, no dead catalog
    for (const t of WHATSAPP_TEMPLATES) {
      expect(t.category).toBe('UTILITY');
      expect(['ar', 'en']).toContain(t.language);
      expect(t.body).toBeTruthy();
      expect(t.params.length).toBeGreaterThan(0);
    }
  });
  it('لا قالب تسويقي في الكتالوج', () => {
    const names = WHATSAPP_TEMPLATES.map((t) => t.name).join(' ');
    expect(names).not.toMatch(/market|promo|offer/i);
  });
});

describe('whatsapp-metrics — حزمة التفعيل', () => {
  const base = {
    senderNumber: WHATSAPP_DEFAULT_SENDER,
    verifyToken: 'wa-verify-test',
    connected: false,
  };
  it('بلا APP_ID: مدير واتساب + webhook من PUBLIC_BACKEND_URL', () => {
    const p = buildActivationPackage({
      ...base,
      publicBackendUrl: 'https://api.example.test/',
    });
    expect(p.activationKind).toBe('manager');
    expect(p.activationUrl).toBe('https://business.facebook.com/wa/manage');
    expect(p.webhookUrl).toBe('https://api.example.test/whatsapp/webhook');
    expect(p.connected).toBe(false);
    expect(p.checklist.find((c) => c.key === 'connection')?.ready).toBe(false);
    expect(p.checklist.find((c) => c.key === 'templates')?.ready).toBe(true);
    expect(p.checklist.find((c) => c.key === 'webhook')?.ready).toBe(true);
  });
  it('بلا PUBLIC_BACKEND_URL: احتياطي رابط Railway الحيّ', () => {
    const p = buildActivationPackage(base);
    expect(p.webhookUrl).toBe(
      'https://diarb-negm-production.up.railway.app/whatsapp/webhook',
    );
  });
  it('مع APP_ID: Embedded Signup بكل البارامترات', () => {
    const p = buildActivationPackage({
      ...base,
      connected: true,
      appId: '123456789',
    });
    expect(p.activationKind).toBe('embedded-signup');
    expect(p.activationUrl).toContain('facebook.com/v21.0/dialog/oauth');
    expect(p.activationUrl).toContain('client_id=123456789');
    expect(p.activationUrl).toContain('whatsapp_business_messaging');
    // العودة لمسار عام في وحدة الـ webhook (بلا حراس) — لا 404.
    expect(p.activationUrl).toContain(
      'redirect_uri=' +
        encodeURIComponent(
          'https://diarb-negm-production.up.railway.app/whatsapp/embedded-signup-return',
        ),
    );
    expect(p.checklist.find((c) => c.key === 'connection')?.ready).toBe(true);
  });
  it('رقم غير صالح يعلّم خانة الرقم غير جاهزة', () => {
    const p = buildActivationPackage({ ...base, senderNumber: '12345' });
    expect(p.checklist.find((c) => c.key === 'number')?.ready).toBe(false);
  });
});
