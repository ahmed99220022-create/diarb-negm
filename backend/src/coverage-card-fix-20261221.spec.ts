// Coverage-card fix (2026-12-21): targeted regressions for the
// card-gateway / expansion-center / hosting adversarial report
// (0 P0 / 8 P1 / 15 P2). Fakes only — no provider contact, the
// gateway stays OFF unless a test enables it with a fake adapter.
import { createHmac } from 'crypto';
import { ValidationPipe } from '@nestjs/common';
import {
  CardGatewayService,
  classifyCardEvent,
  hostedCheckoutUrlOk,
} from './card-gateway/card-gateway.module';
import { cardGatewayEffectivelyActive } from './card-gateway/card-gateway-state';
import {
  ExpansionCenterService,
  ExpansionActionDto,
  EXPANSION_EFFECT_AR,
} from './expansion-center/expansion-center.module';
import { HostingService } from './hosting/hosting.module';
import { assertProbeRateLimit } from './probe-rate-limit';
import type { AuthedUser } from './common';

type Row = { id?: string; [key: string]: unknown };
const OWNER = { id: 'owner-1', sid: 'sid-1' } as AuthedUser;
const CUSTOMER = { id: 'cust-1' } as AuthedUser;

function repo<T extends Row>(rows: T[] = []) {
  let seq = 0;
  return {
    rows,
    findOne: jest.fn(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(
        rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ??
          null,
      ),
    ),
    find: jest.fn((opts?: { where?: Record<string, unknown> }) =>
      Promise.resolve(
        opts?.where && !Array.isArray(opts.where)
          ? rows.filter((r) =>
              Object.entries(opts.where as Record<string, unknown>).every(
                ([k, v]) => r[k] === v,
              ),
            )
          : [...rows],
      ),
    ),
    create: jest.fn((x: T) => ({ ...x })),
    save: jest.fn((x: T) => {
      const ev = x as Row;
      if (
        ev.provider &&
        ev.providerEventId &&
        rows.some(
          (r) =>
            r !== x &&
            r.id !== ev.id &&
            r.provider === ev.provider &&
            r.providerEventId === ev.providerEventId,
        )
      )
        return Promise.reject(
          Object.assign(new Error('unique'), { code: '23505' }),
        );
      if (!x.id) x.id = `id-${++seq}`;
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = x;
      else rows.push(x);
      return Promise.resolve(x);
    }),
    update: jest.fn(
      (criteria: Record<string, unknown>, partial: Record<string, unknown>) => {
        let affected = 0;
        for (const r of rows)
          if (Object.entries(criteria).every(([k, v]) => r[k] === v)) {
            Object.assign(r, partial);
            affected++;
          }
        return Promise.resolve({ affected });
      },
    ),
    count: jest.fn(() => Promise.resolve(rows.length)),
  };
}

const stepUpDs = (extra: Record<string, unknown> = {}) => ({
  query: jest.fn(() =>
    Promise.resolve([
      {
        authTimeAt: new Date(),
        stepUpRequired: false,
        revokedAt: null,
        expiresAt: null,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        userRole: 'admin',
      },
    ]),
  ),
  ...extra,
});

function makeCard(people?: unknown) {
  const config = repo<Row>();
  const audit = repo<Row>();
  const users = repo<Row>([
    { id: 'owner-1', role: 'admin', email: 'owner@example.test' },
    { id: 'cust-1', role: 'customer' },
    { id: 'vend-1', role: 'vendor' },
  ]);
  const sessions = repo<Row>();
  const events = repo<Row>();
  const orders = repo<Row>([
    {
      id: 'order-1',
      userId: 'cust-1',
      vendorId: 'v1',
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      paymentMethod: 'card_gateway',
      total: 100,
      amountDueNow: 100,
      balanceDue: 0,
      walletCreditApplied: 0,
    },
  ]);
  const vendors = repo<Row>([
    {
      id: 'v1',
      ownerId: 'vend-1',
      enabledPaymentMethods: ['cash_on_delivery', 'card_gateway'],
    },
  ]);
  const bookings = repo<Row>();
  const subReceipts = repo<Row>([
    {
      id: 'sub-1',
      vendorId: 'v1',
      kind: 'subscription',
      amount: 300,
      method: 'card_gateway',
      status: 'pending',
    },
  ]);
  const refunds = repo<Row>();
  const byName: Record<string, ReturnType<typeof repo<Row>>> = {
    Order: orders,
    Vendor: vendors,
    Booking: bookings,
    SubscriptionPaymentReceipt: subReceipts,
    CardGatewayRefund: refunds,
    CardGatewayDispute: repo<Row>(),
    RefundRequest: repo<Row>(),
    AdCampaign: repo<Row>(),
    AdPayment: repo<Row>(),
    SubscriptionPayment: repo<Row>(),
  };
  const adapter = {
    provider: 'generic_hosted',
    createHostedCheckout: jest.fn((input: { referenceId: string }) =>
      Promise.resolve({
        providerSessionId: 'prov-' + input.referenceId + '-' + Math.random(),
        hostedCheckoutUrl: 'https://gateway.example.test/pay/1',
      }),
    ),
    createRefund: jest.fn(() =>
      Promise.resolve({ providerRefundId: 'ref-1', status: 'pending' }),
    ),
    getPaymentStatus: jest.fn(() =>
      Promise.resolve({ status: 'paid', amountMinor: 10000, currency: 'EGP' }),
    ),
  };
  const ds = stepUpDs({
    getRepository: jest.fn((e: { name?: string }) =>
      e?.name ? (byName[e.name] ?? config) : config,
    ),
  });
  const svc = new CardGatewayService(
    config as never,
    audit as never,
    users as never,
    sessions as never,
    events as never,
    ds as never,
    adapter,
    people as never,
  );
  return {
    svc,
    config,
    audit,
    sessions,
    events,
    orders,
    vendors,
    adapter,
    refunds,
  };
}

const ENV_KEYS = [
  'CARD_GATEWAY_PROVIDER',
  'CARD_GATEWAY_MODE',
  'CARD_GATEWAY_API_KEY',
  'CARD_GATEWAY_WEBHOOK_SECRET',
  'CARD_GATEWAY_CHECKOUT_BASE_URL',
  'CARD_GATEWAY_CREDENTIALS_ENCRYPTION_KEY',
  'JWT_SECRET',
  'PLATFORM_OWNER_EMAIL',
];
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';
  process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-chars-long!!';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  jest.restoreAllMocks();
});
function setEnv() {
  process.env.CARD_GATEWAY_PROVIDER = 'generic_hosted';
  process.env.CARD_GATEWAY_MODE = 'live';
  process.env.CARD_GATEWAY_API_KEY = 'test-api-key-1234567890';
  process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET'] =
    'test-webhook-' + 'value-1234567890';
  process.env.CARD_GATEWAY_CHECKOUT_BASE_URL = 'https://gateway.example.test';
}
const DTO = {
  purpose: 'order',
  referenceId: 'order-1',
  amountMinor: 10000,
  currency: 'EGP',
  successUrl: 'https://app.example.test/ok',
  cancelUrl: 'https://app.example.test/cancel',
  idempotencyKey: 'checkout-key-1',
  metadata: {},
};
async function webhook(
  svc: CardGatewayService,
  id: string,
  type: string,
  sessionId: string,
  amountMinor = 10000,
) {
  const body = { id, type, data: { sessionId, amountMinor, currency: 'EGP' } };
  const raw = Buffer.from(JSON.stringify(body));
  const sig =
    'sha256=' +
    createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
      .update(raw)
      .digest('hex');
  return svc.receiveWebhook(body, raw, sig);
}

describe('coverage-card pure helpers', () => {
  it('P2-4 exact event classification: unpaid never settles', () => {
    expect(classifyCardEvent('checkout.unpaid')).toBeNull();
    expect(classifyCardEvent('checkout.paid')).toBe('paid');
    expect(classifyCardEvent('checkout.unknown')).toBeNull();
    expect(classifyCardEvent('refund.succeeded')).toBe('refund');
  });
  it('P2-3 hosted URL rejects private/credential hosts', () => {
    expect(hostedCheckoutUrlOk('https://169.254.169.254/pay')).toBe(false);
    expect(
      hostedCheckoutUrlOk('https://user:pass@gateway.example.test/pay'),
    ).toBe(false);
    expect(hostedCheckoutUrlOk('https://gateway.example.test/pay')).toBe(true);
  });
  it('P2-13 probe rate limit', () => {
    for (let i = 0; i < 15; i++) assertProbeRateLimit('t', 'actor-x');
    expect(() => assertProbeRateLimit('t', 'actor-x')).toThrow(
      /اختبارات اتصال كتير/,
    );
  });
  it('P1-1 honest effect map: push/whatsapp registration-only, card freeze real', () => {
    expect(EXPANSION_EFFECT_AR.push).toContain('لا يوقف');
    expect(EXPANSION_EFFECT_AR.whatsapp).toContain('لا يوقف');
    expect(EXPANSION_EFFECT_AR.card_payment).toContain('فعلي');
    expect(Object.keys(EXPANSION_EFFECT_AR)).toHaveLength(22);
  });
});

describe('expansion center fixes', () => {
  function makeExpansion(
    fetchFn?: (u: string) => Promise<{ status: number; body: string }>,
  ) {
    const rows = new Map<string, Row>();
    const config = {
      findOne: ({ where }: { where: { key: string } }) =>
        Promise.resolve(rows.get(where.key) ?? null),
      create: (v: Row) => v,
      save: (v: Row) => {
        rows.set(String(v.key), v);
        return Promise.resolve(v);
      },
    };
    const audit = {
      create: (v: Row) => v,
      save: (v: Row) => Promise.resolve(v),
    };
    const users = {
      findOne: ({ where }: { where: { id: string } }) =>
        Promise.resolve({
          id: where.id,
          role: 'admin',
          fullName: 'Ahmed',
          email: 'owner@example.test',
        }),
    };
    const ds = {
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'admin',
          },
        ]),
      transaction: (fn: (mgr: unknown) => Promise<unknown>) =>
        fn({
          query: (sql: string, params: unknown[] = []) => {
            if (sql.includes('FROM app_config')) {
              const row = rows.get(String(params[0]));
              return Promise.resolve(
                row ? [{ id: row.key, value: row.value }] : [],
              );
            }
            return Promise.resolve([]);
          },
          getRepository: () => ({
            update: (where: { id: string }, patch: { value: unknown }) => {
              const row = rows.get(where.id);
              if (row) row.value = patch.value;
              return Promise.resolve({ affected: row ? 1 : 0 });
            },
            create: (v: Row) => v,
            save: (v: Row) => {
              rows.set(String(v.key), v);
              return Promise.resolve(v);
            },
          }),
        }),
      getRepository: () => users,
    };
    const svc = new ExpansionCenterService(
      config as never,
      audit as never,
      users as never,
      ds as never,
      fetchFn,
    );
    return { svc, rows };
  }
  const owner = { id: 'owner-1', sid: 's1' } as AuthedUser;

  it('P1-2 unfreeze DTO survives whitelist pipe and unfreezes', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const dto = (await pipe.transform(
      { serviceId: 'ai', frozen: false },
      { type: 'body', metatype: ExpansionActionDto },
    )) as ExpansionActionDto;
    expect(dto.frozen).toBe(false);
    const { svc } = makeExpansion();
    const frozen = await svc.freeze(owner, { serviceId: 'ai', frozen: true });
    expect(frozen.services.find((x) => x.id === 'ai')?.status).toBe('frozen');
    const unfrozen = await svc.freeze(owner, dto);
    expect(unfrozen.services.find((x) => x.id === 'ai')?.status).not.toBe(
      'frozen',
    );
  });

  it('P2-6 provider change does not carry secret; account blank preserves', async () => {
    const { svc } = makeExpansion();
    await svc.saveDraft(owner, {
      serviceId: 'database',
      provider: 'Supabase',
      secret: 'postgres://u:p@db.example.com/app',
    });
    await expect(
      svc.saveDraft(owner, { serviceId: 'database', provider: 'Neon' }),
    ).rejects.toThrow(/غيّرت المزود/);
    await svc.saveAccount(owner, {
      serviceId: 'database',
      accountEmail: 'a@example.com',
      accountMobile: '+201000000000',
    });
    const st = await svc.saveAccount(owner, { serviceId: 'database' });
    const db = st.services.find((x) => x.id === 'database');
    expect(db?.accountEmail).toBe('a@example.com');
    expect(db?.accountMobile).toBe('+201000000000');
  });

  it('P2-9 config shape + link redirect fail the test', async () => {
    const { svc } = makeExpansion(() =>
      Promise.resolve({ status: 302, body: '' }),
    );
    await svc.saveDraft(owner, {
      serviceId: 'database',
      provider: 'X',
      secret: 'x',
    });
    const t1 = await svc.test(owner, { serviceId: 'database' });
    expect(t1.testOk).toBe(false);
    await svc.saveDraft(owner, {
      serviceId: 'maps',
      provider: 'M',
      link: 'https://maps.example.com',
    });
    const t2 = await svc.test(owner, { serviceId: 'maps' });
    expect(t2.testOk).toBe(false);
    expect(t2.testMessageAr).toContain('redirect');
  });

  it('P2-1 delegate preview redacts account data; P2-6 activate keeps freeze', async () => {
    const { svc } = makeExpansion(() =>
      Promise.resolve({ status: 200, body: 'ok' }),
    );
    await svc.saveDraft(owner, {
      serviceId: 'maps',
      provider: 'OpenStreetMap',
      link: 'https://maps.example.com',
      accountEmail: 'secret-owner@example.com',
      accountMobile: '+201111111111',
    });
    const preview = await svc.previewProviderAction(
      owner,
      'maps',
      'activate',
      'admin.config',
    );
    expect(JSON.stringify(preview.data)).not.toContain(
      'secret-owner@example.com',
    );
    expect(JSON.stringify(preview.data)).not.toContain('+201111111111');
    await svc.freeze(owner, { serviceId: 'maps', frozen: true });
    await svc.test(owner, { serviceId: 'maps' });
    const st = await svc.activate(owner, { serviceId: 'maps' });
    expect(st.services.find((x) => x.id === 'maps')?.status).toBe('frozen');
  });
});

describe('card gateway fixes', () => {
  it('P1-3 CAS writeSettings refuses a stale expected value', async () => {
    const { svc } = makeCard();
    await expect(
      (
        svc as unknown as {
          writeSettings: (s: unknown, e: string) => Promise<void>;
        }
      ).writeSettings({ enabled: true }, 'stale-token'),
    ).rejects.toThrow(/اتغيرت من مكان تاني/);
  });

  it('P1-1 expansion freeze stops checkout + visibility', async () => {
    setEnv();
    const ctx = makeCard();
    await ctx.svc.enable(OWNER);
    ctx.config.rows.push({
      id: 'exp1',
      key: 'expansion_center_v1',
      value: { services: { card_payment: { frozen: true } } },
    });
    await expect(
      ctx.svc.createCheckout(CUSTOMER, DTO as never),
    ).rejects.toThrow();
    await expect(
      cardGatewayEffectivelyActive(ctx.config as never),
    ).resolves.toBe(false);
  });

  it('P1-4 order paid by cash first: card webhook is exception, receipt untouched', async () => {
    setEnv();
    const ctx = makeCard();
    await ctx.svc.enable(OWNER);
    const created = await ctx.svc.createCheckout(CUSTOMER, DTO);
    const order = ctx.orders.rows[0];
    order.paymentStatus = 'paid';
    order.receiptMethod = 'cash_on_delivery';
    order.receiptStatus = 'confirmed';
    order.receiptAmount = 100;
    const prov = String(ctx.sessions.rows[0].providerSessionId);
    await webhook(ctx.svc, 'evt-dup', 'checkout.paid', prov);
    expect(ctx.sessions.rows[0].settlementStatus).toBe('exception');
    expect(order.receiptMethod).toBe('cash_on_delivery');
    expect(created.id).toBe(ctx.sessions.rows[0].id);
    const rec = await ctx.svc.reconciliation(OWNER);
    expect(rec.exceptions.paidNotSettled).toContain(created.id);
  });

  it('P1-8 paid then failed stays paid/settled; unpaid ignored; PAN metadata rejected', async () => {
    setEnv();
    const ctx = makeCard();
    await ctx.svc.enable(OWNER);
    await expect(
      ctx.svc.createCheckout(CUSTOMER, {
        ...DTO,
        idempotencyKey: 'pan-key-123',
        metadata: { note: '4111 1111 1111 1111' },
      }),
    ).rejects.toThrow(/ممنوع/);
    await ctx.svc.createCheckout(CUSTOMER, DTO);
    const prov = String(ctx.sessions.rows[0].providerSessionId);
    await webhook(ctx.svc, 'evt-unpaid', 'checkout.unpaid', prov);
    expect(ctx.sessions.rows[0].status).toBe('pending');
    await webhook(ctx.svc, 'evt-paid', 'checkout.paid', prov);
    await webhook(ctx.svc, 'evt-failed', 'checkout.failed', prov);
    expect(ctx.sessions.rows[0].status).toBe('paid');
    expect(ctx.sessions.rows[0].settlementStatus).toBe('settled');
  });

  it('P1-5 refund of a foreign-provider session is manual, never sent to current gateway', async () => {
    setEnv();
    const ctx = makeCard();
    await ctx.svc.enable(OWNER);
    ctx.sessions.rows.push({
      id: 'sess-kashier',
      userId: 'cust-1',
      purpose: 'order',
      referenceId: 'order-1',
      amountMinor: 10000,
      currency: 'EGP',
      status: 'paid',
      provider: 'kashier',
      providerSessionId: 'k-1',
      idempotencyKey: 'k-key',
      requestHash: 'h',
      metadata: {},
      paidAt: new Date(),
      refundedMinor: 0,
      disputedMinor: 0,
      settlementStatus: 'settled',
    });
    const row = (await ctx.svc.createRefund(OWNER, 'sess-kashier', {
      idempotencyKey: 'refund-key-1',
    })) as Row;
    expect(row.manual).toBe(true);
    expect(ctx.adapter.createRefund).not.toHaveBeenCalled();
  });

  it('P2-15 vendor exclusion blocks subscription card checkout', async () => {
    setEnv();
    const ctx = makeCard();
    await ctx.svc.enable(OWNER);
    ctx.vendors.rows[0].enabledPaymentMethods = ['cash_on_delivery'];
    await expect(
      ctx.svc.createCheckout({ id: 'vend-1' } as AuthedUser, {
        ...DTO,
        purpose: 'subscription',
        referenceId: 'sub-1',
        amountMinor: 30000,
        idempotencyKey: 'sub-key-123',
      }),
    ).rejects.toThrow(/مش بيوفّر الدفع بالبطاقة/);
  });

  it('P1-6 company recurring stage: second month mints after first settles', async () => {
    setEnv();
    let stage = 'sub:2026-12:0:0';
    const people = {
      cardGatewayCompanyCheckout: jest.fn(() =>
        Promise.resolve({ amountMinor: 5000, stage, cardAllowed: true }),
      ),
      settleCardGatewayCompanyPayment: jest.fn(() => Promise.resolve({})),
    };
    const ctx = makeCard(people);
    await ctx.svc.enable(OWNER);
    const dto = {
      ...DTO,
      purpose: 'company_subscription',
      referenceId: 'company-1',
      amountMinor: 5000,
      idempotencyKey: 'company-key-1',
    };
    const first = await ctx.svc.createCheckout(CUSTOMER, dto);
    await webhook(
      ctx.svc,
      'evt-company-1',
      'checkout.paid',
      String(ctx.sessions.rows[0].providerSessionId),
      5000,
    );
    expect(ctx.sessions.rows[0].settlementStatus).toBe('settled');
    stage = 'sub:2027-01:0:1';
    const second = await ctx.svc.createCheckout(CUSTOMER, {
      ...dto,
      idempotencyKey: 'company-key-2',
    });
    expect(second.id).not.toBe(first.id);
  });

  it('P1-7/P2-10 Kashier test: 500 fails, 404 passes; blank secret keeps same provider', async () => {
    const ctx = makeCard();
    // No injected-adapter shortcut for connection test: use a
    // service without adapter by clearing it.
    (ctx.svc as unknown as { injectedAdapter?: unknown }).injectedAdapter =
      undefined;
    await ctx.svc.saveCredentials(OWNER, {
      provider: 'kashier',
      mode: 'test',
      merchantId: 'MID-123-456',
      apiKey: 'payment-api-key-123456',
      secretKey: 'ksk_test_secretkey123456',
    });
    const fetchMock = jest.fn(() =>
      Promise.resolve({
        status: 500,
        body: null,
        headers: { get: () => null },
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as never;
    const bad = await ctx.svc.testConnection(OWNER, {} as never);
    expect(bad.testOk).toBe(false);
    fetchMock.mockResolvedValue({
      status: 404,
      body: null,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
    const good = await ctx.svc.testConnection(OWNER, {} as never);
    expect(good.testOk).toBe(true);
    // Blank secrets, same provider+mode: kept.
    const saved = await ctx.svc.saveCredentials(OWNER, {
      provider: 'kashier',
      mode: 'test',
      merchantId: 'MID-123-456',
    });
    expect(saved.credentialsSaved).toBe(true);
    // Provider change with blank secrets: refused, not silent reuse.
    await expect(
      ctx.svc.saveCredentials(OWNER, {
        provider: 'generic_hosted',
        mode: 'test',
        checkoutBaseUrl: 'https://gateway.example.test',
      }),
    ).rejects.toThrow(/ناقصة/);
    globalThis.fetch = realFetch;
  });

  it('P1-5 webhook signed with archived credentials still verifies after switch', async () => {
    const ctx = makeCard();
    (ctx.svc as unknown as { injectedAdapter?: unknown }).injectedAdapter =
      undefined;
    await ctx.svc.saveCredentials(OWNER, {
      provider: 'generic_hosted',
      mode: 'live',
      checkoutBaseUrl: 'https://old-gateway.example.test',
      apiKey: 'old-api-key-1234567890',
      webhookSecret: 'old-webhook-secret-123456',
    });
    await ctx.svc.saveCredentials(OWNER, {
      provider: 'generic_hosted',
      mode: 'live',
      checkoutBaseUrl: 'https://new-gateway.example.test',
      apiKey: 'new-api-key-1234567890',
      webhookSecret: 'new-webhook-secret-123456',
    });
    ctx.sessions.rows.push({
      id: 'sess-old',
      userId: 'cust-1',
      purpose: 'order',
      referenceId: 'order-1',
      amountMinor: 10000,
      currency: 'EGP',
      status: 'pending',
      provider: 'generic_hosted',
      providerSessionId: 'old-prov-1',
      idempotencyKey: 'old-key',
      requestHash: 'h',
      metadata: { stage: 'initial' },
      paidAt: null,
      refundedMinor: 0,
      disputedMinor: 0,
      settlementStatus: 'pending',
    });
    const body = {
      id: 'evt-old',
      type: 'checkout.paid',
      data: { sessionId: 'old-prov-1', amountMinor: 10000, currency: 'EGP' },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig =
      'sha256=' +
      createHmac('sha256', 'old-webhook-secret-123456')
        .update(raw)
        .digest('hex');
    const res = await ctx.svc.receiveWebhook(body, raw, sig);
    expect(res.status).toBe('paid');
    expect(ctx.sessions.rows[0].settlementStatus).toBe('settled');
  });
});

describe('hosting fixes', () => {
  it('P2-8 legacy healthBody is stripped from switch status', async () => {
    const config = repo<Row>([
      {
        id: 'c1',
        key: 'hosting.switch_request',
        value: { id: 'HSW-1', healthBody: { secret: 'x'.repeat(100) } },
      },
    ]);
    const users = repo<Row>([
      { id: 'owner-1', role: 'admin', email: 'owner@example.test' },
    ]);
    const ds = stepUpDs({
      getRepository: jest.fn(() => users),
    });
    const svc = new HostingService(
      config as never,
      repo<Row>() as never,
      users as never,
      ds as never,
    );
    const out = await svc.getSwitchStatus(OWNER);
    expect(JSON.stringify(out)).not.toContain('healthBody');
    expect(out.pending?.id).toBe('HSW-1');
  });
});
