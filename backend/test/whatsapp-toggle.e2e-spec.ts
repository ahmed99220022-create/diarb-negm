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
import { createHmac } from 'crypto';
import { embeddedSignupState } from '../src/whatsapp/whatsapp-metrics';

const BASE = process.env.API_BASE || 'http://localhost:3000';
// Synthetic CI secret: stack.sh boots the test backend with this
// fake value (never a real Meta secret) so the signed-webhook path
// is exercised exactly as Meta calls it.
const WA_SECRET = process.env.WHATSAPP_APP_SECRET || 'ci-fake-whatsapp-secret';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  activationUrl?: string;
  category?: string;
  language?: string;
  checklist?: ApiRow[];
  connected?: boolean;
  enabled?: boolean;
  key?: string;
  name?: string;
  needsConnection?: boolean;
  ready?: boolean;
  received?: boolean;
  senderNumber?: string;
  status?: string;
  templates?: ApiRow[];
  verifyToken?: string;
  webhookUrl?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['connected', 'enabled', 'needsConnection', 'ready', 'received'],
  rows: ['checklist', 'templates'],
  string: [
    'activationUrl',
    'category',
    'code',
    'language',
    'key',
    'name',
    'senderNumber',
    'status',
    'token',
    'verifyToken',
    'webhookUrl',
  ],
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function checkApiRecord(record: Record<string, unknown>, top: boolean): void {
  for (const [kind, names] of Object.entries(API_FIELD_KINDS)) {
    for (const name of names) {
      if (!top && (name === 'token' || name === 'code')) continue;
      const value = record[name];
      if (value === undefined || kind === 'unknown') continue;
      const bad = (want: string): TypeError =>
        new TypeError(`API field ${name}: expected ${want}`);
      switch (kind) {
        case 'string':
          if (typeof value !== 'string') throw bad('string');
          break;
        case 'nullableString':
          if (value !== null && typeof value !== 'string')
            throw bad('string | null');
          break;
        case 'number':
          if (typeof value !== 'number') throw bad('number');
          break;
        case 'numeric':
          if (typeof value !== 'number' && typeof value !== 'string')
            throw bad('number | string');
          break;
        case 'nullableNumeric':
          if (
            value !== null &&
            typeof value !== 'number' &&
            typeof value !== 'string'
          )
            throw bad('number | string | null');
          break;
        case 'nullableNumber':
          if (value !== null && typeof value !== 'number')
            throw bad('number | null');
          break;
        case 'boolean':
          if (typeof value !== 'boolean') throw bad('boolean');
          break;
        case 'message':
          if (
            typeof value !== 'string' &&
            !(Array.isArray(value) && value.every((v) => typeof v === 'string'))
          )
            throw bad('string | string[]');
          break;
        case 'strings':
          if (
            !Array.isArray(value) ||
            !value.every((v) => typeof v === 'string')
          )
            throw bad('string[]');
          break;
        case 'rows':
          if (!Array.isArray(value)) throw bad('array');
          for (const row of value) {
            if (!isRecord(row)) throw bad('array of objects');
            checkApiRecord(row, false);
          }
          break;
        case 'record':
          if (value !== null) {
            if (!isRecord(value)) throw bad('object | null');
            checkApiRecord(value, false);
          }
          break;
        case 'sections':
          if (!isRecord(value)) throw bad('object');
          for (const v of Object.values(value))
            if (typeof v !== 'number') throw bad('Record<string, number>');
          break;
      }
    }
  }
}
function parseApiBody(value: unknown): ApiBody {
  if (Array.isArray(value)) {
    for (const row of value) {
      if (!isRecord(row)) throw new TypeError('API list row: expected object');
      checkApiRecord(row, false);
    }
    return value as ApiBody;
  }
  if (isRecord(value)) {
    checkApiRecord(value, true);
    return value as ApiBody;
  }
  return parseApiBody({});
}

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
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
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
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
    const { status, body } = await get('/admin/whatsapp/status', owner);
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.connected).toBe(false);
    expect(body.senderNumber).toBe('01091463109');
    expect(body.activationUrl).toContain('facebook.com');
    expect(body.webhookUrl).toMatch(/\/whatsapp\/webhook$/);
    expect(typeof body.verifyToken).toBe('string');
    expect(body.verifyToken?.length).toBeGreaterThan(10);
    expect(Array.isArray(body.templates)).toBe(true);
    // Coverage-mail P2-3: ONE utility template, ar+en versions only —
    // no dead catalog entries counted as ready.
    expect(body.templates?.length).toBe(2);
    expect(body.templates?.map((t) => t.name)).toEqual([
      'diarbnegm_update',
      'diarbnegm_update',
    ]);
    expect(body.templates?.map((t) => t.language)).toEqual(['ar', 'en']);
    expect(body.templates?.every((t) => t.category === 'UTILITY')).toBe(true);
    expect(body.checklist?.find((c) => c.key === 'connection')?.ready).toBe(
      false,
    );
    expect(body.checklist?.find((c) => c.key === 'templates')?.ready).toBe(
      true,
    );
  });

  it('تفعيل بلا ربط: 200 مع needsConnection، ولا يتفعّل شيء', async () => {
    const { status, body } = await req(
      'POST',
      '/admin/whatsapp/enable',
      owner,
      {},
    );
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.needsConnection).toBe(true);
    expect(body.activationUrl).toContain('facebook.com');
    const after = await get('/admin/whatsapp/status', owner);
    expect(after.body.enabled).toBe(false);
  });

  it('عدم تفعيل: 200 وال حالة تبقى غير مفعّلة', async () => {
    const { status, body } = await req(
      'POST',
      '/admin/whatsapp/disable',
      owner,
      {},
    );
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
  });

  it('تغيير الرقم: غلط 400، وصح يُحفظ ويظهر في الحالة', async () => {
    const bad = await req('POST', '/admin/whatsapp/sender-number', owner, {
      number: '12345',
    });
    expect(bad.status).toBe(400);
    const ok = await req('POST', '/admin/whatsapp/sender-number', owner, {
      number: '01123456789',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.senderNumber).toBe('01123456789');
    const st = await get('/admin/whatsapp/status', owner);
    expect(st.body.senderNumber).toBe('01123456789');
    // إعادة الرقم الافتراضي حتى لا تتأثر سويتات أخرى بنفس القاعدة.
    const back = await req('POST', '/admin/whatsapp/sender-number', owner, {
      number: '01091463109',
    });
    expect(back.status).toBe(200);
    expect(back.body.senderNumber).toBe('01091463109');
  });

  it('تحقق الربط: 200 ويعكس عدم الربط', async () => {
    const { status, body } = await req(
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
    const st = await get('/admin/whatsapp/status', owner);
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

  it('استقبال الـ webhook: موقّع 200 {received:true}، وبلا توقيع/بتوقيع غلط 403', async () => {
    const payload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [],
    });
    // Coverage-mail P2-12: unsigned POSTs fail closed, always.
    const unsigned = await fetch(BASE + '/whatsapp/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    expect(unsigned.status).toBe(403);
    expect(parseApiBody(await unsigned.json()).received).toBe(false);
    const badSig = await fetch(BASE + '/whatsapp/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64),
      },
      body: payload,
    });
    expect(badSig.status).toBe(403);
    const sig =
      'sha256=' + createHmac('sha256', WA_SECRET).update(payload).digest('hex');
    const res = await fetch(BASE + '/whatsapp/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': sig,
      },
      body: payload,
    });
    expect(res.status).toBe(200);
    expect(parseApiBody(await res.json()).received).toBe(true);
  });

  it('عودة الـ Embedded Signup: كود صحيح 200 بصفحة خطوات بلا كود، وحالة غلط 403', async () => {
    // Coverage-mail P2-12: state is a nonce derived from the server
    // verify token, never the old fixed guessable string.
    const st = await get('/admin/whatsapp/status', owner);
    const state = embeddedSignupState(st.body.verifyToken as string);
    expect(state).not.toBe('whatsapp-activation');
    const fixed = await fetch(
      BASE +
        '/whatsapp/embedded-signup-return?code=CODE-SECRET-123&state=whatsapp-activation',
    );
    expect(fixed.status).toBe(403);
    const ok = await fetch(
      BASE +
        `/whatsapp/embedded-signup-return?code=CODE-SECRET-123&state=${encodeURIComponent(state)}`,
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
        `/whatsapp/embedded-signup-return?error=access_denied&state=${encodeURIComponent(state)}`,
    );
    expect(err.status).toBe(200);
    expect(await err.text()).toContain('عملية الربط اتلغت في Meta');
  });
});
