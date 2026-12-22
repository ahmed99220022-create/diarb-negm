// Synthetic adversarial: notifications/push/whatsapp-off (2026-12-22).
// Lock-screen/WhatsApp copy must never carry phone/payment/address/
// codes/names in Arabic OR English shapes, WhatsApp OFF = zero sends,
// dedupe holds under parallel races, language follows recipient.
import { maskPrivateForPush } from './push/private-mask';
import { WhatsappService } from './whatsapp/whatsapp.module';

const leaks = (input: string, forbidden: string[]) => {
  const out = maskPrivateForPush(input);
  for (const f of forbidden) expect(out).not.toContain(f);
  return out;
};

describe('mask adversarial shapes', () => {
  it('phone with colon/comma/arabic-comma separators', () => {
    leaks('رقم العميل 0101:234:5678 للتواصل', ['0101', '234:5678']);
    leaks('رقم العميل 0101,234,5678 للتواصل', ['0101', '234,5678']);
    leaks('رقم العميل 0101،234،5678 للتواصل', ['0101', '234،5678']);
    leaks('اتصل على +20:101:234:5678', ['101:234', '5678']);
  });
  it('phone with each group parenthesised', () => {
    leaks('رقم العميل (0101) (234) (5678)', ['0101', '5678']);
  });
  it('english address / customer / courier / vendor labels', () => {
    leaks('Address: 12 Nile Street, Diarb Negm', ['Nile']);
    leaks('Delivery address: 12 Nile Street', ['Nile']);
    leaks('Customer: Ahmed Samy placed an order', ['Ahmed', 'Samy']);
    leaks('Courier: Mohamed Ali is on the way', ['Mohamed', 'Ali']);
    leaks('Vendor: Fresh Market accepted', ['Fresh', 'Market']);
    leaks('Medicine: Insulin Glargine is ready', ['Insulin']);
  });
  it('english wallet/bank short account labels', () => {
    leaks('Wallet: 12345678', ['12345678']);
    leaks('Bank account: 12345678', ['12345678']);
    leaks('Account number: 12345678', ['12345678']);
  });
  it('spaced and alphanumeric codes', () => {
    leaks('كود التحقق 4 8 2 9 1 3', ['4 8 2 9']);
    leaks('كود التسليم A7B9C2', ['A7B9C2']);
    leaks('Delivery code: X9K2P7', ['X9K2P7']);
    leaks('Your PIN: 4829', ['4829']);
    leaks('PIN 4829', ['4829']);
  });
  it('dotted IBAN and spaced email', () => {
    leaks('IBAN EG38.1234.5678.9012.3456.7890.123', ['1234.5678']);
    leaks('بريد العميل ahmed.samy @ example.com', [
      'ahmed.samy',
      'example.com',
    ]);
  });
  it('double-quoted name and arabic address label without colon', () => {
    leaks('New order from "Ahmed Samy" today', ['Ahmed', 'Samy']);
    leaks("طلب جديد من 'أحمد سامي' اليوم", ['أحمد', 'سامي']);
    leaks('عنوان التوصيل شارع النيل عمارة 5', ['النيل']);
  });
  it('controls: order code and counts stay readable', () => {
    expect(maskPrivateForPush('طلب DN-123456 تم تأكيده')).toContain(
      'DN-123456',
    );
    expect(maskPrivateForPush('remaining 3 items')).toContain('3');
    expect(maskPrivateForPush('رقم العميل 01012345678')).not.toContain(
      '01012345678',
    );
    expect(maskPrivateForPush('المبلغ 5000 جنيه')).not.toContain('5000');
  });
});

type SenderCall = { url: string; body: unknown };
function makeService(state: {
  enabled: boolean;
  muted?: boolean;
  lang?: string;
  senderResult?: { ok: boolean; status: number };
  flipOffAfterFirstSettingsRead?: boolean;
}) {
  const calls: SenderCall[] = [];
  let settingsReads = 0;
  const config = {
    findOne: (arg: { where: { key: string } }) => {
      const key = arg.where.key;
      if (key.startsWith('notif-pref:'))
        return Promise.resolve({
          value: { whatsappEnabled: state.muted ? false : true },
        });
      settingsReads++;
      const enabled =
        state.flipOffAfterFirstSettingsRead && settingsReads > 1
          ? false
          : state.enabled;
      return Promise.resolve({
        value: { enabled, senderNumber: '01000000000', verifyToken: 'x' },
      });
    },
  };
  const users = {
    findOne: (arg: { where: { id: string } }) =>
      Promise.resolve({
        id: arg.where.id,
        phone: '01012345678',
        status: 'active',
        statusExpiresAt: null,
        preferredLang: state.lang ?? 'ar',
        fullName: 'Synthetic',
      }),
  };
  const audit = {
    create: (x: unknown) => x,
    save: (x: unknown) => Promise.resolve(x),
  };
  const sender = (a: SenderCall) => {
    calls.push(a);
    return Promise.resolve(state.senderResult ?? { ok: true, status: 200 });
  };
  const svc = new WhatsappService(
    config as never,
    audit as never,
    users as never,
    {} as never,
    sender,
  );
  return { svc, calls };
}

describe('whatsapp off / dedupe / race / language (synthetic)', () => {
  const env = { ...process.env };
  beforeAll(() => {
    process.env.WHATSAPP_ACCESS_TOKEN = 'synthetic-test-value';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '000000000000000';
    process.env.WHATSAPP_APP_SECRET = 'synthetic-test-value';
  });
  afterAll(() => {
    process.env = env;
  });

  it('OFF means zero sends: direct, template, enqueue, parallel', async () => {
    const { svc, calls } = makeService({ enabled: false });
    const rs = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        svc.sendNotification('u1', 'عنوان ' + i, 'نص ' + i),
      ),
    );
    expect(rs.every((r) => r.skipped === 'disabled')).toBe(true);
    const t = await svc.sendTemplate('201012345678', 'tpl', ['x'], 'ar');
    expect(t.skipped).toBe('disabled');
    svc.enqueueNotification('u1', 'عنوان', 'نص');
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.length).toBe(0);
  });

  it('disable race: flipped OFF before Meta call = zero sends', async () => {
    const { svc, calls } = makeService({
      enabled: true,
      flipOffAfterFirstSettingsRead: true,
    });
    const r = await svc.sendNotification('u1', 'عنوان', 'نص');
    expect(r.ok).toBe(false);
    expect(calls.length).toBe(0);
  });

  it('parallel duplicate race sends exactly once; distinct users all get it', async () => {
    const { svc, calls } = makeService({ enabled: true });
    await Promise.all(
      Array.from({ length: 10 }, () =>
        svc.sendNotification('u1', 'طلب جديد', 'تم استلام طلبك'),
      ),
    );
    expect(calls.length).toBe(1);
    await Promise.all(
      ['u2', 'u3', 'u4'].map((u) =>
        svc.sendNotification(u, 'طلب جديد', 'تم استلام طلبك'),
      ),
    );
    expect(calls.length).toBe(4);
  });

  it('ambiguous Meta 500 keeps dedupe claim (retry does not resend)', async () => {
    const { svc, calls } = makeService({
      enabled: true,
      senderResult: { ok: false, status: 500 },
    });
    await svc.sendNotification('u1', 'عنوان', 'نص');
    const r2 = await svc.sendNotification('u1', 'عنوان', 'نص');
    expect(r2.skipped).toBe('duplicate');
    expect(calls.length).toBe(1);
  });

  it('muted user gets zero even when channel ON', async () => {
    const { svc, calls } = makeService({ enabled: true, muted: true });
    const r = await svc.sendNotification('u1', 'عنوان', 'نص');
    expect(r.skipped).toBe('muted');
    expect(calls.length).toBe(0);
  });

  it('english recipient: en template, masked english params', async () => {
    const { svc, calls } = makeService({ enabled: true, lang: 'en' });
    const r = await svc.sendNotification(
      'u1',
      'طلب جديد',
      'رقم العميل 01012345678',
      {
        titleEn: 'New order',
        bodyEn: 'Customer phone 01012345678, Address: 12 Nile Street',
      },
    );
    expect(r.ok).toBe(true);
    expect(calls.length).toBe(1);
    const body = JSON.stringify(calls[0].body);
    expect(body).toContain('"code":"en"');
    expect(body).not.toContain('01012345678');
    expect(body).not.toContain('Nile');
  });

  it('arabic recipient: ar template', async () => {
    const { svc, calls } = makeService({ enabled: true, lang: 'ar' });
    await svc.sendNotification('u1', 'طلب جديد', 'تم الاستلام');
    expect(JSON.stringify(calls[0].body)).toContain('"code":"ar"');
  });
});
