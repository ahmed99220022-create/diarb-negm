// بوابة البطاقة: OFF ومخفية افتراضيًا، تفعيل المالك بس، hosted
// checkout + webhook موقّع + idempotency — بمحول وهمي وبيئة وهمية.
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CardGatewayService, GenericHostedCheckoutAdapter,
  cardGatewayEffectivelyActive,
} from './card-gateway.module';
import { availablePaymentMethods, validateVendorPaymentSave } from '../entities';

const OWNER = { id: 'owner-1', sid: 'sid-1' } as any;
const EMPLOYEE = { id: 'emp-1', sid: 'sid-2' } as any;
const CUSTOMER = { id: 'cust-1' } as any;

function repo<T extends Record<string, any>>(rows: T[] = []) {
  let seq = 0;
  return {
    rows,
    findOne: jest.fn(async ({ where }: any) => rows.find((r) =>
      Object.entries(where).every(([k, v]) => r[k] === v)) ?? null),
    create: jest.fn((x: any) => ({ ...x })),
    save: jest.fn(async (x: any) => {
      if (!x.id) x.id = `id-${++seq}`;
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = x; else rows.push(x);
      return x;
    }),
  };
}

function make(adapter?: any) {
  const config = repo<any>();
  const audit = repo<any>();
  const users = repo<any>([
    { id: 'owner-1', role: 'admin', fullName: 'المالك' },
    { id: 'emp-1', role: 'customer', fullName: 'موظف' },
    { id: 'cust-1', role: 'customer', fullName: 'عميل' },
  ]);
  const sessions = repo<any>();
  const events = repo<any>();
  const ds = {
    query: jest.fn(async () => [{
      authTimeAt: new Date(), stepUpRequired: false, revokedAt: null,
      expiresAt: null, createdAt: new Date(), lastUsedAt: new Date(),
      userRole: 'admin',
    }]),
    getRepository: jest.fn(() => config),
  };
  const svc = new CardGatewayService(
    config as any, audit as any, users as any, sessions as any,
    events as any, ds as any, adapter,
  );
  return { svc, config, audit, sessions, events };
}

function fakeAdapter() {
  return {
    provider: 'generic_hosted',
    createHostedCheckout: jest.fn(async () => ({
      providerSessionId: 'prov-1',
      hostedCheckoutUrl: 'https://gateway.example.test/pay/1',
    })),
  };
}

const ENV_KEYS = [
  'CARD_GATEWAY_PROVIDER', 'CARD_GATEWAY_MODE', 'CARD_GATEWAY_API_KEY',
  'CARD_GATEWAY_WEBHOOK_SECRET', 'CARD_GATEWAY_CHECKOUT_BASE_URL',
];
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});
function setFakeEnv() {
  process.env.CARD_GATEWAY_PROVIDER = 'generic_hosted';
  process.env.CARD_GATEWAY_MODE = 'test';
  process.env.CARD_GATEWAY_API_KEY = 'test-api-key-1234567890';
  process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET'] = 'test-webhook-' + 'value-1234567890';
  process.env.CARD_GATEWAY_CHECKOUT_BASE_URL = 'https://gateway.example.test';
}
const DTO = {
  purpose: 'order', referenceId: 'order-1', amountMinor: 12345,
  currency: 'EGP', successUrl: 'https://app.example.test/ok',
  cancelUrl: 'https://app.example.test/cancel',
  idempotencyKey: 'checkout-key-1', metadata: { vendorId: 'v1' },
} as any;

describe('card gateway OFF hidden foundation', () => {
  it('defaults OFF/hidden; status is owner-only, granted employee refused', async () => {
    const { svc } = make();
    const st = await svc.getStatus(OWNER);
    expect(st.enabled).toBe(false);
    expect(st.visibleToCustomers).toBe(false);
    expect(st.ready).toBe(false);
    expect(JSON.stringify(st)).not.toContain('test-api-key');
    await expect(svc.getStatus(EMPLOYEE)).rejects.toThrow('مالك المنصة بس');
    await expect(svc.enable(EMPLOYEE)).rejects.toThrow('مالك المنصة بس');
  });

  it('enable without a ready gateway stays OFF and hidden', async () => {
    const { svc, config } = make();
    const res = await svc.enable(OWNER);
    expect(res.enabled).toBe(false);
    expect(res.needsConnection).toBe(true);
    expect(config.rows.find((r) => r.key === 'card_gateway')?.value?.enabled).not.toBe(true);
  });

  it('checkout and webhook are 404 while OFF', async () => {
    const { svc } = make(fakeAdapter());
    await expect(svc.createCheckout(CUSTOMER, DTO)).rejects.toThrow();
    await expect(svc.receiveWebhook({}, Buffer.from('{}'), 'sha256=x')).rejects.toThrow();
  });

  it('owner enables with fake env+adapter, audits once, disable audits', async () => {
    setFakeEnv();
    const { svc, audit } = make(fakeAdapter());
    const on = await svc.enable(OWNER);
    expect(on.enabled).toBe(true);
    expect(on.visibleToCustomers).toBe(true);
    await svc.enable(OWNER);
    expect(audit.rows.filter((r) => r.action === 'card_gateway.enabled')).toHaveLength(1);
    const off = await svc.disable(OWNER);
    expect(off.enabled).toBe(false);
    expect(audit.rows.filter((r) => r.action === 'card_gateway.disabled')).toHaveLength(1);
  });

  it('production helper stays inactive until transactions are integrated in code', async () => {
    setFakeEnv();
    const config = repo<any>([{ id: 'c1', key: 'card_gateway', value: { enabled: true } }]);
    await expect(cardGatewayEffectivelyActive(config as any)).resolves.toBe(false);
  });

  it('checkout is idempotent; same key different payload conflicts; card metadata rejected', async () => {
    setFakeEnv();
    const adapter = fakeAdapter();
    const { svc, sessions } = make(adapter);
    await svc.enable(OWNER);
    const a = await svc.createCheckout(CUSTOMER, DTO);
    const b = await svc.createCheckout(CUSTOMER, DTO);
    expect(b.id).toBe(a.id);
    expect(adapter.createHostedCheckout).toHaveBeenCalledTimes(1);
    expect(sessions.rows).toHaveLength(1);
    await expect(svc.createCheckout(CUSTOMER, { ...DTO, amountMinor: 999 }))
      .rejects.toThrow('مفتاح منع التكرار');
    await expect(svc.createCheckout(CUSTOMER, {
      ...DTO, idempotencyKey: 'checkout-key-2', metadata: { cvv: '123' },
    })).rejects.toThrow('ممنوع إرسال بيانات بطاقة');
    await expect(svc.createCheckout(CUSTOMER, {
      ...DTO, idempotencyKey: 'checkout-key-3', currency: 'USD',
    })).rejects.toThrow('EGP');
  });

  it('webhook verifies HMAC, pays once, duplicate/mismatch/late events do not downgrade', async () => {
    setFakeEnv();
    const { svc, sessions, audit } = make(fakeAdapter());
    await svc.enable(OWNER);
    const created = await svc.createCheckout(CUSTOMER, DTO);
    const body = {
      id: 'evt-1', type: 'checkout.paid',
      data: { sessionId: 'prov-1', amountMinor: 12345, currency: 'EGP' },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig = 'sha256=' + createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
      .update(raw).digest('hex');
    await expect(svc.receiveWebhook(body, raw, 'sha256=bad')).rejects.toThrow('توقيع');
    const res = await svc.receiveWebhook(body, raw, sig);
    expect(res).toMatchObject({ received: true, duplicate: false, status: 'paid' });
    expect(sessions.rows[0].id).toBe(created.id);
    expect(sessions.rows[0].status).toBe('paid');
    const dup = await svc.receiveWebhook(body, raw, sig);
    expect(dup).toMatchObject({ received: true, duplicate: true });
    expect(audit.rows.filter((r) => r.action === 'card_gateway.checkout_paid')).toHaveLength(1);
    const late = { id: 'evt-2', type: 'checkout.failed', data: { sessionId: 'prov-1' } };
    const raw2 = Buffer.from(JSON.stringify(late));
    const sig2 = 'sha256=' + createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
      .update(raw2).digest('hex');
    await svc.receiveWebhook(late, raw2, sig2);
    expect(sessions.rows[0].status).toBe('paid');
  });

  it('generic adapter posts hosted checkout with idempotency and no card fields', async () => {
    const fetchFn = jest.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'p1', url: 'https://gateway.example.test/pay/p1' }),
    }));
    const adapter = new GenericHostedCheckoutAdapter(
      'https://gateway.example.test', 'test-key', fetchFn as any,
    );
    const out = await adapter.createHostedCheckout({
      sessionId: 's1', userId: 'u1', purpose: 'order', referenceId: 'o1',
      amountMinor: 100, currency: 'EGP',
      successUrl: 'https://app.example.test/ok',
      cancelUrl: 'https://app.example.test/no',
      idempotencyKey: 'key-12345678', metadata: {},
    });
    expect(out.providerSessionId).toBe('p1');
    const [, init] = fetchFn.mock.calls[0] as any[];
    expect(init.headers['Idempotency-Key']).toBe('key-12345678');
    expect(init.body).not.toMatch(/card|cvv|pan/i);
  });
});

describe('vendor inclusion after owner activation', () => {
  it('card is hidden while inactive even if stored, offered only active+included', () => {
    expect(availablePaymentMethods({}, ['cash_on_delivery', 'card_gateway'], false))
      .toEqual(['cash_on_delivery']);
    expect(availablePaymentMethods({}, ['cash_on_delivery', 'card_gateway'], true))
      .toEqual(['cash_on_delivery', 'card_gateway']);
    expect(availablePaymentMethods({}, ['cash_on_delivery'], true))
      .toEqual(['cash_on_delivery']);
    // Legacy/new vendor (null list) sees the option in the form after
    // activation but is not opted in implicitly.
    expect(availablePaymentMethods({}, null, true)).toEqual(['cash_on_delivery']);
    expect(validateVendorPaymentSave({}, ['card_gateway'])).toBeNull();
  });

  it('frontend vendor form shows card only from public activation flag; owner card is owner-only', () => {
    const html = readFileSync(join(__dirname, '../../../frontend/index.html'), 'utf8');
    expect(html).toContain("S.settings.cardPaymentAvailable = ps.cardPaymentAvailable === true");
    expect(html).toContain("code:'card_gateway'");
    expect(html).toContain('id="card-gateway-owner-card"');
    expect(html).toContain('w4IsOwner()');
    expect(html).not.toContain("{id:'visa'");
    expect(html).not.toContain("{id:'mastercard'");
  });
});
