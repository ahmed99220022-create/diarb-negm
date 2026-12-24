// بوابة البطاقة: OFF ومخفية افتراضيًا، تفعيل المالك بس، hosted
// checkout + webhook موقّع + idempotency — بمحول وهمي وبيئة وهمية.
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CardGatewayService,
  GenericHostedCheckoutAdapter,
  cardGatewayEffectivelyActive,
  type CreateCardCheckoutDto,
  type SaveCardGatewayCredentialsDto,
} from './card-gateway.module';
import type { AuthedUser } from '../common';
import { cardGatewayCredentialsFingerprint } from './card-gateway-credentials';

type Row = {
  id?: string;
  key?: string;
  value?: { enabled?: boolean; [key: string]: unknown };
  status?: string;
  action?: string;
  [key: string]: unknown;
};
import {
  availablePaymentMethods,
  validateVendorPaymentSave,
} from '../entities';

const OWNER = { id: 'owner-1', sid: 'sid-1' } as AuthedUser;
const EMPLOYEE = { id: 'emp-1', sid: 'sid-2' } as AuthedUser;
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
    find: jest.fn(() => Promise.resolve([...rows])),
    create: jest.fn((x: T) => ({ ...x })),
    save: jest.fn((x: T) => {
      // Mirror the DB unique (provider, providerEventId) on webhook
      // events so concurrent-duplicate tests exercise the claim.
      const ev = x as Row;
      if (
        ev.provider &&
        ev.providerEventId &&
        rows.some(
          (r) =>
            r !== x &&
            r.id !== ev.id &&
            (r as Row).provider === ev.provider &&
            (r as Row).providerEventId === ev.providerEventId,
        )
      ) {
        return Promise.reject(
          Object.assign(new Error('unique'), { code: '23505' }),
        );
      }
      if (!x.id) x.id = `id-${++seq}`;
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = x;
      else rows.push(x);
      return Promise.resolve(x);
    }),
    update: jest.fn(
      (criteria: Record<string, unknown>, partial: Record<string, unknown>) => {
        let affected = 0;
        for (const r of rows) {
          if (Object.entries(criteria).every(([k, v]) => (r as Row)[k] === v)) {
            Object.assign(r as Row, partial);
            affected++;
          }
        }
        return Promise.resolve({ affected });
      },
    ),
  };
}

function make(adapter?: ReturnType<typeof fakeAdapter>, people?: never) {
  const config = repo<Row>();
  const audit = repo<Row>();
  const users = repo<Row>([
    {
      id: 'owner-1',
      role: 'admin',
      fullName: 'المالك',
      email: 'owner@example.test',
    },
    { id: 'emp-1', role: 'customer', fullName: 'موظف' },
    { id: 'cust-1', role: 'customer', fullName: 'عميل' },
    { id: 'vend-1', role: 'vendor', fullName: 'تاجر' },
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
      total: 123.45,
      amountDueNow: 123.45,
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
  const bookings = repo<Row>([
    {
      id: 'booking-1',
      userId: 'cust-1',
      vendorId: 'v1',
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      paymentMethod: 'card_gateway',
      totalPrice: 200,
      paidAmount: 0,
      paidOnlineAmount: 0,
      vendorDepositAmount: 50,
      balanceMethod: 'online',
    },
  ]);
  const subReceipts = repo<Row>([
    {
      id: 'sub-1',
      vendorId: 'v1',
      subscriptionId: 's1',
      kind: 'subscription',
      amount: 300,
      method: 'card_gateway',
      status: 'pending',
    },
    {
      id: 'comm-1',
      vendorId: 'v1',
      subscriptionId: null,
      kind: 'commission',
      amount: 80,
      method: 'card_gateway',
      status: 'pending',
    },
  ]);
  const subs = repo<Row>([
    { id: 's1', vendorId: 'v1', status: 'past_due', endsAt: '2026-12-01' },
  ]);
  const subPayments = repo<Row>();
  const ads = repo<Row>([
    {
      id: 'ad-1',
      vendorId: 'v1',
      price: 200,
      paymentStatus: 'unpaid',
      status: 'pending', // adv5 P1-2: only pending unpaid ads are card-payable
    },
  ]);
  const adPayments = repo<Row>();
  const refunds = repo<Row>();
  const disputes = repo<Row>();
  const refundRequests = repo<Row>();
  const byName: Record<string, ReturnType<typeof repo<Row>>> = {
    Order: orders,
    Vendor: vendors,
    Booking: bookings,
    SubscriptionPaymentReceipt: subReceipts,
    Subscription: subs,
    SubscriptionPayment: subPayments,
    AdCampaign: ads,
    AdPayment: adPayments,
    CardGatewayRefund: refunds,
    CardGatewayDispute: disputes,
    RefundRequest: refundRequests,
  };
  const ds = {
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
    getRepository: jest.fn((e: { name?: string }) =>
      e?.name ? (byName[e.name] ?? config) : config,
    ),
  };
  const svc = new CardGatewayService(
    config as never,
    audit as never,
    users as never,
    sessions as never,
    events as never,
    ds as never,
    adapter,
    people,
  );
  return {
    svc,
    config,
    audit,
    sessions,
    events,
    orders,
    bookings,
    subReceipts,
    subs,
    subPayments,
    ads,
    adPayments,
    refunds,
    disputes,
    refundRequests,
  };
}

function fakeAdapter() {
  return {
    provider: 'generic_hosted',
    createHostedCheckout: jest.fn((input: { referenceId: string }) =>
      Promise.resolve({
        providerSessionId: 'prov-' + input.referenceId,
        hostedCheckoutUrl: 'https://gateway.example.test/pay/1',
      }),
    ),
    createRefund: jest.fn(() =>
      Promise.resolve({
        providerRefundId: 'ref-1',
        status: 'pending',
      }),
    ),
    getPaymentStatus: jest.fn(() =>
      Promise.resolve({
        status: 'paid',
        amountMinor: 12345,
        currency: 'EGP',
      }),
    ),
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
  // Platform-owner identity is email-bound (2026-12-21): the fake
  // owner row carries this address.
  process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});
function setFakeEnv() {
  process.env.CARD_GATEWAY_PROVIDER = 'generic_hosted';
  process.env.CARD_GATEWAY_MODE = 'live';
  process.env.CARD_GATEWAY_API_KEY = 'test-api-key-1234567890';
  process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET'] =
    'test-webhook-' + 'value-1234567890';
  process.env.CARD_GATEWAY_CHECKOUT_BASE_URL = 'https://gateway.example.test';
}
const DTO: CreateCardCheckoutDto = {
  purpose: 'order',
  referenceId: 'order-1',
  amountMinor: 12345,
  currency: 'EGP',
  successUrl: 'https://app.example.test/ok',
  cancelUrl: 'https://app.example.test/cancel',
  idempotencyKey: 'checkout-key-1',
  metadata: { vendorId: 'v1' },
};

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
    expect(
      config.rows.find((r) => r.key === 'card_gateway')?.value?.enabled,
    ).not.toBe(true);
  });

  it('checkout and webhook are 404 while OFF', async () => {
    const { svc } = make(fakeAdapter());
    await expect(svc.createCheckout(CUSTOMER, DTO)).rejects.toThrow();
    await expect(
      svc.receiveWebhook({}, Buffer.from('{}'), 'sha256=x'),
    ).rejects.toThrow();
  });

  it('owner enables with fake env+adapter, audits once, disable audits', async () => {
    setFakeEnv();
    const { svc, audit } = make(fakeAdapter());
    const on = await svc.enable(OWNER);
    expect(on.enabled).toBe(true);
    expect(on.visibleToCustomers).toBe(true);
    await svc.enable(OWNER);
    expect(
      audit.rows.filter((r) => r.action === 'card_gateway.enabled'),
    ).toHaveLength(1);
    const off = await svc.disable(OWNER);
    expect(off.enabled).toBe(false);
    expect(
      audit.rows.filter((r) => r.action === 'card_gateway.disabled'),
    ).toHaveLength(1);
  });

  it('production helper: OFF by default, active only owner-enabled + env ready', async () => {
    setFakeEnv();
    const off = repo<Row>([
      { id: 'c1', key: 'card_gateway', value: { enabled: false } },
    ]);
    await expect(cardGatewayEffectivelyActive(off as never)).resolves.toBe(
      false,
    );
    // Coverage-card P1-7: env live without a fingerprint-bound
    // passing connection test is NOT active.
    const untested = repo<Row>([
      { id: 'c1', key: 'card_gateway', value: { enabled: true } },
    ]);
    await expect(cardGatewayEffectivelyActive(untested as never)).resolves.toBe(
      false,
    );
    const on = repo<Row>([
      {
        id: 'c1',
        key: 'card_gateway',
        value: {
          enabled: true,
          lastTest: {
            ok: true,
            fingerprint: cardGatewayCredentialsFingerprint({
              provider: 'generic_hosted',
              mode: 'live',
              apiKey: 'test-api-key-1234567890',
              webhookSecret: 'test-webhook-' + 'value-1234567890',
              checkoutBaseUrl: 'https://gateway.example.test',
            }),
          },
        },
      },
    ]);
    await expect(cardGatewayEffectivelyActive(on as never)).resolves.toBe(true);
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
    await expect(
      svc.createCheckout(CUSTOMER, {
        ...DTO,
        successUrl: 'https://app.example.test/other',
      }),
    ).rejects.toThrow('مفتاح منع التكرار');
    await expect(
      svc.createCheckout(CUSTOMER, {
        ...DTO,
        idempotencyKey: 'checkout-key-2',
        metadata: { cvv: '123' },
      }),
    ).rejects.toThrow('ممنوع إرسال بيانات بطاقة');
    await expect(
      svc.createCheckout(CUSTOMER, {
        ...DTO,
        idempotencyKey: 'checkout-key-3',
        currency: 'USD',
      }),
    ).rejects.toThrow('EGP');
  });

  it('webhook verifies HMAC, pays once, duplicate/mismatch/late events do not downgrade', async () => {
    setFakeEnv();
    const { svc, sessions, audit } = make(fakeAdapter());
    await svc.enable(OWNER);
    const created = await svc.createCheckout(CUSTOMER, DTO);
    const body = {
      id: 'evt-1',
      type: 'checkout.paid',
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig =
      'sha256=' +
      createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
        .update(raw)
        .digest('hex');
    await expect(svc.receiveWebhook(body, raw, 'sha256=bad')).rejects.toThrow(
      'توقيع',
    );
    const res = await svc.receiveWebhook(body, raw, sig);
    expect(res).toMatchObject({
      received: true,
      duplicate: false,
      status: 'paid',
    });
    expect(sessions.rows[0].id).toBe(created.id);
    expect(sessions.rows[0].status).toBe('paid');
    const dup = await svc.receiveWebhook(body, raw, sig);
    expect(dup).toMatchObject({ received: true, duplicate: true });
    expect(
      audit.rows.filter((r) => r.action === 'card_gateway.checkout_paid'),
    ).toHaveLength(1);
    const late = {
      id: 'evt-2',
      type: 'checkout.failed',
      data: { sessionId: 'prov-order-1' },
    };
    const raw2 = Buffer.from(JSON.stringify(late));
    const sig2 =
      'sha256=' +
      createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
        .update(raw2)
        .digest('hex');
    await svc.receiveWebhook(late, raw2, sig2);
    expect(sessions.rows[0].status).toBe('paid');
  });

  it('money-adversarial: second checkout for same transaction reuses live session; concurrent duplicate webhook settles once', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    const bookingDto = {
      ...DTO,
      purpose: 'booking' as never,
      referenceId: 'booking-1',
      amountMinor: undefined,
      idempotencyKey: 'key-book-1',
    };
    const a = await ctx.svc.createCheckout(CUSTOMER, bookingDto);
    const b = await ctx.svc.createCheckout(CUSTOMER, {
      ...bookingDto,
      idempotencyKey: 'key-book-2',
    });
    // No parallel payable page for the same deposit stage.
    expect(b.id).toBe(a.id);
    expect(ctx.sessions.rows).toHaveLength(1);
    const body = {
      id: 'evt-conc',
      type: 'checkout.paid',
      data: { sessionId: 'prov-booking-1', amountMinor: 5000, currency: 'EGP' },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig =
      'sha256=' +
      createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
        .update(raw)
        .digest('hex');
    const results = await Promise.all([
      ctx.svc.receiveWebhook(body, raw, sig),
      ctx.svc.receiveWebhook(body, raw, sig),
    ]);
    expect(results.filter((r) => r.duplicate)).toHaveLength(1);
    // Deposit credited exactly once, not twice.
    expect(ctx.bookings.rows[0].paidAmount).toBe(50);
    expect(ctx.sessions.rows[0].settlementStatus).toBe('settled');
  });

  it('money-adversarial: sibling session paid later does not settle twice; wallet refund caps card refund', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    const c = await ctx.svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-sib-1',
    });
    const signBody = (body: unknown) => {
      const raw = Buffer.from(JSON.stringify(body));
      return {
        raw,
        sig:
          'sha256=' +
          createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
            .update(raw)
            .digest('hex'),
      };
    };
    let body = {
      id: 'evt-sib-1',
      type: 'checkout.paid',
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    let x = signBody(body);
    await ctx.svc.receiveWebhook(body, x.raw, x.sig);
    expect(ctx.orders.rows[0].paymentStatus).toBe('paid');
    // A parallel session minted before the guard (or at the
    // gateway) also gets paid: exception, no second settlement.
    ctx.sessions.rows.push({
      ...ctx.sessions.rows[0],
      id: 'session-sibling',
      providerSessionId: 'prov-sibling',
      status: 'pending',
      settlementStatus: 'pending',
      paidAt: null,
    });
    body = {
      id: 'evt-sib-2',
      type: 'checkout.paid',
      data: { sessionId: 'prov-sibling', amountMinor: 12345, currency: 'EGP' },
    };
    x = signBody(body);
    await ctx.svc.receiveWebhook(body, x.raw, x.sig);
    const sibling = ctx.sessions.rows.find((r) => r.id === 'session-sibling')!;
    expect(sibling.settlementStatus).toBe('exception');
    // Wallet already refunded the full amount: card refund refused.
    ctx.refundRequests.rows.push({
      id: 'rf-wallet-1',
      kind: 'order',
      orderId: 'order-1',
      amount: 123.45,
      status: 'settled_wallet',
      originalReference: 'receipt-1',
    });
    await expect(
      ctx.svc.createRefund(OWNER, c.id, {
        amountMinor: 100,
        idempotencyKey: 'r-after-wallet',
      }),
    ).rejects.toThrow('أكبر من المدفوع');
  });

  it('adv2 P0/P1 + adv3 P1-2: pending reserves; concurrent one wins; stale requested still reserves, same-key retry resolves', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    const c = await ctx.svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-adv2-ref',
    });
    const body = {
      id: 'evt-adv2-pay',
      type: 'checkout.paid',
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig =
      'sha256=' +
      createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
        .update(raw)
        .digest('hex');
    await ctx.svc.receiveWebhook(body, raw, sig);
    const results = await Promise.allSettled([
      ctx.svc.createRefund(OWNER, c.id, {
        amountMinor: 12345,
        idempotencyKey: 'adv2-r1',
      }),
      ctx.svc.createRefund(OWNER, c.id, {
        amountMinor: 12345,
        idempotencyKey: 'adv2-r2',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    // Stale requested (crash, lost gateway answer) STILL reserves
    // (adv3 P1-2: it may have executed) — a fresh key is refused,
    // the same key retries the gateway and resolves it.
    const ctx2 = make(fakeAdapter());
    await ctx2.svc.enable(OWNER);
    const c2 = await ctx2.svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-adv2-stale',
    });
    await ctx2.svc.receiveWebhook(body, raw, sig);
    ctx2.refunds.rows.push({
      id: 'stale-req',
      checkoutSessionId: c2.id,
      amountMinor: 12345,
      status: 'requested',
      providerRefundId: null,
      idempotencyKey: 'stale-key',
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    await expect(
      ctx2.svc.createRefund(OWNER, c2.id, {
        amountMinor: 12345,
        idempotencyKey: 'adv2-fresh',
      }),
    ).rejects.toThrow('أكبر من المدفوع');
    const ok = await ctx2.svc.createRefund(OWNER, c2.id, {
      amountMinor: 12345,
      idempotencyKey: 'stale-key',
    });
    expect(ok.status).toBe('pending');
    const rec = await ctx2.svc.reconciliation(OWNER);
    expect(rec.exceptions.refundPending).toContain('stale-req');
  });

  it('adv2 P1: two card sessions settling concurrently credit once; cancelled order is exception with refund path', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    const c = await ctx.svc.createCheckout(CUSTOMER, {
      ...DTO,
      purpose: 'booking',
      referenceId: 'booking-1',
      amountMinor: undefined,
      idempotencyKey: 'key-adv2-book',
    });
    ctx.sessions.rows.push({
      ...ctx.sessions.rows[0],
      id: 'session-adv2-sib',
      providerSessionId: 'prov-adv2-sib',
      status: 'pending',
      settlementStatus: 'pending',
      paidAt: null,
    });
    const mk = (id: string, sid: string) => {
      const body = {
        id,
        type: 'checkout.paid',
        data: { sessionId: sid, amountMinor: 5000, currency: 'EGP' },
      };
      const raw = Buffer.from(JSON.stringify(body));
      return {
        body,
        raw,
        sig:
          'sha256=' +
          createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
            .update(raw)
            .digest('hex'),
      };
    };
    const a = mk('evt-adv2-a', 'prov-booking-1');
    const b = mk('evt-adv2-b', 'prov-adv2-sib');
    await Promise.all([
      ctx.svc.receiveWebhook(a.body, a.raw, a.sig),
      ctx.svc.receiveWebhook(b.body, b.raw, b.sig),
    ]);
    expect(ctx.bookings.rows[0].paidAmount).toBe(50);
    expect(
      ctx.sessions.rows.filter((r) => r.settlementStatus === 'settled'),
    ).toHaveLength(1);
    expect(
      ctx.sessions.rows.filter((r) => r.settlementStatus === 'exception'),
    ).toHaveLength(1);
    void c;
    // Cancelled order: no resurrection, refund path open.
    const ctx2 = make(fakeAdapter());
    await ctx2.svc.enable(OWNER);
    const c2 = await ctx2.svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-adv2-cancel',
    });
    ctx2.orders.rows[0].status = 'cancelled';
    const w = mk('evt-adv2-cancel', 'prov-order-1');
    const body2 = {
      ...w.body,
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    const raw2 = Buffer.from(JSON.stringify(body2));
    const sig2 =
      'sha256=' +
      createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
        .update(raw2)
        .digest('hex');
    await ctx2.svc.receiveWebhook(body2, raw2, sig2);
    expect(ctx2.orders.rows[0].status).toBe('cancelled');
    expect(ctx2.sessions.rows[0].settlementStatus).toBe('exception');
    const refund = await ctx2.svc.createRefund(OWNER, c2.id, {
      amountMinor: 12345,
      idempotencyKey: 'adv2-cancel-refund',
    });
    expect(refund.status).toBe('pending');
  });

  it('adv2 P1: failed/stale webhook claim is reprocessed on retry, not duplicate forever', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    await ctx.svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-adv2-wh',
    });
    ctx.events.rows.push({
      id: 'evt-row-stale',
      provider: 'generic_hosted',
      providerEventId: 'evt-adv2-retry',
      eventType: 'checkout.paid',
      status: 'ignored',
      reason: 'failed-retryable',
      createdAt: new Date(),
    });
    const body = {
      id: 'evt-adv2-retry',
      type: 'checkout.paid',
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    const raw = Buffer.from(JSON.stringify(body));
    const sig =
      'sha256=' +
      createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
        .update(raw)
        .digest('hex');
    const res = await ctx.svc.receiveWebhook(body, raw, sig);
    expect(res.duplicate).toBe(false);
    expect(ctx.orders.rows[0].paymentStatus).toBe('paid');
  });

  const sign = (body: unknown) => {
    const raw = Buffer.from(JSON.stringify(body));
    return {
      raw,
      sig:
        'sha256=' +
        createHmac('sha256', process.env['CARD_GATEWAY_WEBHOOK_' + 'SECRET']!)
          .update(raw)
          .digest('hex'),
    };
  };

  it('server-derived amount: client amount mismatch rejected, order settled on webhook', async () => {
    setFakeEnv();
    const { svc, orders } = make(fakeAdapter());
    await svc.enable(OWNER);
    await expect(
      svc.createCheckout(CUSTOMER, {
        ...DTO,
        amountMinor: 1,
        idempotencyKey: 'key-mismatch-1',
      }),
    ).rejects.toThrow('المبلغ لا يساوي');
    const c = await svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-order-1',
    });
    expect(c.amountMinor).toBe(12345);
    const body = {
      id: 'e-ord',
      type: 'checkout.paid',
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    const { raw, sig } = sign(body);
    await svc.receiveWebhook(body, raw, sig);
    expect(orders.rows[0].paymentStatus).toBe('paid');
    expect(orders.rows[0].status).toBe('confirmed');
  });

  it('booking deposit, subscription, commission and ad settle via webhook', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    const VEND = { id: 'vend-1' } as AuthedUser;
    const cases = [
      {
        user: CUSTOMER,
        dto: {
          ...DTO,
          purpose: 'booking',
          referenceId: 'booking-1',
          amountMinor: undefined,
          idempotencyKey: 'key-book-1',
        },
        amount: 5000,
      },
      {
        user: VEND,
        dto: {
          ...DTO,
          purpose: 'subscription',
          referenceId: 'sub-1',
          amountMinor: undefined,
          idempotencyKey: 'key-sub-1',
        },
        amount: 30000,
      },
      {
        user: VEND,
        dto: {
          ...DTO,
          purpose: 'commission',
          referenceId: 'comm-1',
          amountMinor: undefined,
          idempotencyKey: 'key-comm-1',
        },
        amount: 8000,
      },
      {
        user: VEND,
        dto: {
          ...DTO,
          purpose: 'advertisement',
          referenceId: 'ad-1',
          amountMinor: undefined,
          idempotencyKey: 'key-ad-1',
        },
        amount: 20000,
      },
    ];
    for (const [i, c] of cases.entries()) {
      const created = await ctx.svc.createCheckout(c.user, c.dto);
      expect(created.amountMinor).toBe(c.amount);
      const body = {
        id: 'e-' + i,
        type: 'checkout.paid',
        data: {
          sessionId: 'prov-' + c.dto.referenceId,
          amountMinor: c.amount,
          currency: 'EGP',
        },
      };
      const { raw, sig } = sign(body);
      await ctx.svc.receiveWebhook(body, raw, sig);
    }
    expect(ctx.bookings.rows[0].paymentStatus).toBe('partially_paid');
    expect(ctx.bookings.rows[0].paidAmount).toBe(50);
    expect(ctx.subReceipts.rows.every((r) => r.status === 'confirmed')).toBe(
      true,
    );
    expect(ctx.subPayments.rows).toHaveLength(2);
    expect(ctx.subs.rows[0].status).toBe('past_due'); // التفعيل عبر finalize الأصلية (اختبار PeopleService تحت)
    expect(ctx.ads.rows[0].paymentStatus).toBe('verified');
    expect(ctx.adPayments.rows).toHaveLength(1);
    const rec = await ctx.svc.reconciliation(OWNER);
    expect(rec.exceptions.paidNotSettled).toHaveLength(0);
    expect(rec.totalsMinor.paid).toBe(5000 + 30000 + 8000 + 20000);
  });

  it('partial refund only settles on webhook; over-refund rejected; chargeback lifecycle', async () => {
    setFakeEnv();
    const ctx = make(fakeAdapter());
    await ctx.svc.enable(OWNER);
    const c = await ctx.svc.createCheckout(CUSTOMER, {
      ...DTO,
      amountMinor: undefined,
      idempotencyKey: 'key-ref-1',
    });
    let body: { id: string; type: string; data: Record<string, unknown> } = {
      id: 'e-pay',
      type: 'checkout.paid',
      data: { sessionId: 'prov-order-1', amountMinor: 12345, currency: 'EGP' },
    };
    let x = sign(body);
    await ctx.svc.receiveWebhook(body, x.raw, x.sig);
    await expect(
      ctx.svc.createRefund(EMPLOYEE, c.id, {
        amountMinor: 100,
        idempotencyKey: 'r-emp-1',
      }),
    ).rejects.toThrow('مالك المنصة بس');
    await expect(
      ctx.svc.createRefund(OWNER, c.id, {
        amountMinor: 99999,
        idempotencyKey: 'r-big-1',
      }),
    ).rejects.toThrow('أكبر من المدفوع');
    const refund = await ctx.svc.createRefund(OWNER, c.id, {
      amountMinor: 2345,
      idempotencyKey: 'r-1',
    });
    expect(refund.status).toBe('pending');
    expect(ctx.sessions.rows[0].status).toBe('paid');
    body = {
      id: 'e-ref',
      type: 'refund.succeeded',
      data: {
        sessionId: 'prov-order-1',
        providerRefundId: 'ref-1',
        amountMinor: 2345,
        currency: 'EGP',
      },
    };
    x = sign(body);
    await ctx.svc.receiveWebhook(body, x.raw, x.sig);
    expect(ctx.sessions.rows[0].status).toBe('partially_refunded');
    expect(ctx.sessions.rows[0].refundedMinor).toBe(2345);
    expect(ctx.orders.rows[0].refundAmount).toBe(23.45);
    // Partial card refund enters the one refund ledger (settled,
    // no wallet credit) so wallet cap + commission see it.
    expect(ctx.refundRequests.rows).toHaveLength(1);
    expect(ctx.refundRequests.rows[0]).toMatchObject({
      kind: 'order',
      orderId: 'order-1',
      amount: 23.45,
      status: 'settled_customer',
      originalMethod: 'card_gateway',
    });
    body = {
      id: 'e-disp',
      type: 'dispute.created',
      data: {
        sessionId: 'prov-order-1',
        providerDisputeId: 'disp-1',
        amountMinor: 10000,
        currency: 'EGP',
      },
    };
    x = sign(body);
    await ctx.svc.receiveWebhook(body, x.raw, x.sig);
    expect(ctx.sessions.rows[0].status).toBe('disputed');
    body = {
      id: 'e-disp2',
      type: 'dispute.won',
      data: {
        sessionId: 'prov-order-1',
        providerDisputeId: 'disp-1',
        amountMinor: 10000,
        currency: 'EGP',
      },
    };
    x = sign(body);
    await ctx.svc.receiveWebhook(body, x.raw, x.sig);
    expect(ctx.sessions.rows[0].status).toBe('partially_refunded');
    const rec = await ctx.svc.reconciliation(OWNER);
    expect(rec.totalsMinor.refunded).toBe(2345);
    const one = await ctx.svc.reconcileOne(OWNER, c.id);
    expect(one.match).toBe(true);
  });

  it('generic adapter posts hosted checkout with idempotency and no card fields', async () => {
    // Audit3 P2-4: the adapter now goes through the pinned SSRF
    // guard — exercise it against a loopback fake gateway
    // (allowLoopback is the explicit test seam).
    const seen: Array<{
      url?: string;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const { createServer } = await import('http');
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'p1',
            url: 'https://gateway.example.test/pay/p1',
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const addr = server.address() as { port: number };
      const adapter = new GenericHostedCheckoutAdapter(
        `http://127.0.0.1:${addr.port}`,
        'test-key',
        { allowLoopback: true },
      );
      const out = await adapter.createHostedCheckout({
        sessionId: 's1',
        userId: 'u1',
        purpose: 'order',
        referenceId: 'o1',
        amountMinor: 100,
        currency: 'EGP',
        successUrl: 'https://app.example.test/ok',
        cancelUrl: 'https://app.example.test/no',
        idempotencyKey: 'key-12345678',
        metadata: {},
      });
      expect(out.providerSessionId).toBe('p1');
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('/checkout/sessions');
      expect(seen[0].headers['idempotency-key']).toBe('key-12345678');
      expect(seen[0].headers.authorization).toBe('Bearer test-key');
      expect(seen[0].body).not.toMatch(/card|cvv|pan/i);
    } finally {
      server.close();
    }
  });
});

it('wizard: owner pastes Kashier fields, stored encrypted, test then one activate', async () => {
  process.env.JWT_SECRET = 'wizard-test-jwt-secret-0123456789abcdef';
  const { svc, config, audit } = make();
  const dto: SaveCardGatewayCredentialsDto = {
    provider: 'kashier',
    mode: 'test',
    merchantId: 'MID-123-456',
    apiKey: 'kashier-payment-key-123456',
    secretKey: 'ksk_test_secret-123456',
  };
  await expect(svc.saveCredentials(EMPLOYEE, dto)).rejects.toThrow(
    'مالك المنصة بس',
  );
  const saved = await svc.saveCredentials(OWNER, dto);
  expect(saved.enabled).toBe(false);
  expect(saved.credentialsSaved).toBe(true);
  expect(saved.credentialMeta!.merchantId).toBe('MID-123-456');
  const stored = JSON.stringify(config.rows);
  expect(stored).not.toContain('kashier-payment-key');
  expect(stored).not.toContain('ksk_test_secret');
  expect(JSON.stringify(saved)).not.toContain('ksk_test_secret');
  // Not tested yet: activation stays OFF/hidden.
  const early = await svc.enable(OWNER);
  expect(early.enabled).toBe(false);
  const realFetch = global.fetch;
  global.fetch = jest.fn(() =>
    Promise.resolve({ status: 404 }),
  ) as unknown as typeof fetch;
  try {
    const tested = await svc.testConnection(
      OWNER,
      {} as SaveCardGatewayCredentialsDto,
    );
    expect(tested.testOk).toBe(true);
  } finally {
    global.fetch = realFetch;
  }
  // Test mode: connection test passed but activation is blocked (backend).
  const blocked = await svc.enable(OWNER);
  expect(blocked.enabled).toBe(false);
  expect(blocked.visibleToCustomers).toBe(false);
  expect(blocked.canActivate).toBe(false);
  expect(blocked.ready).toBe(false);
  expect(blocked.checklist.find((c) => c.key === 'liveMode')?.ready).toBe(
    false,
  );
  expect(blocked.messageAr).toContain('الوضع التجريبي');
  await expect(cardGatewayEffectivelyActive(config as never)).resolves.toBe(
    false,
  );
  // Switch to live keys, re-test, then one activate works.
  await svc.saveCredentials(OWNER, {
    ...dto,
    mode: 'live',
    secretKey: 'ksk_live_secret_value_123456',
  });
  global.fetch = jest.fn(() =>
    Promise.resolve({ status: 404 }),
  ) as unknown as typeof fetch;
  try {
    const testedLive = await svc.testConnection(
      OWNER,
      {} as SaveCardGatewayCredentialsDto,
    );
    expect(testedLive.testOk).toBe(true);
    expect(testedLive.canActivate).toBe(true);
  } finally {
    global.fetch = realFetch;
  }
  const on = await svc.enable(OWNER);
  expect(on.enabled).toBe(true);
  expect(on.visibleToCustomers).toBe(true);
  await expect(cardGatewayEffectivelyActive(config as never)).resolves.toBe(
    true,
  );
  expect(
    audit.rows.some((r) => r.action === 'card_gateway.credentials_saved'),
  ).toBe(true);
  expect(
    audit.rows.some((r) => r.action === 'card_gateway.connection_tested'),
  ).toBe(true);
  expect(JSON.stringify(audit.rows)).not.toContain('ksk_test_secret');
});

it('wizard: incomplete fields rejected; Paymob saved but not activatable yet', async () => {
  process.env.JWT_SECRET = 'wizard-test-jwt-secret-0123456789abcdef';
  const { svc } = make();
  await expect(
    svc.saveCredentials(OWNER, {
      provider: 'kashier',
      mode: 'live',
      merchantId: 'MID-1-2',
    }),
  ).rejects.toThrow('ناقصة');
  const saved = await svc.saveCredentials(OWNER, {
    provider: 'paymob',
    mode: 'live',
    integrationId: '123456',
    publicKey: 'paymob-public-key-123456',
    secretKey: 'paymob-secret-key-123456',
    webhookSecret: 'paymob-hmac-secret-123456',
  });
  expect(saved.credentialsSaved).toBe(true);
  expect(saved.ready).toBe(false);
  const tested = await svc.testConnection(
    OWNER,
    {} as SaveCardGatewayCredentialsDto,
  );
  expect(tested.testOk).toBe(false);
  const on = await svc.enable(OWNER);
  expect(on.enabled).toBe(false);
});

it('frontend wizard labels say what is required and where to get it', () => {
  const html = readFileSync(
    join(__dirname, '../../../frontend/index.html'),
    'utf8',
  );
  for (const t of [
    'رقم التاجر Merchant ID — مطلوب',
    'من لوحة Kashier: Integrations',
    'رقم ربط البطاقة Integration ID — مطلوب',
    'Settings وبعدها Payment Integrations',
    'رابط الإشعارات Webhook URL — مطلوب: انسخه والصقه في لوحة البوابة',
    'تفعيل الآن',
    'اختبار الاتصال',
    'حفظ البيانات',
    'cg-fields-kashier',
    'cg-fields-paymob',
    'cg-fields-generic',
    'زر «تفعيل الآن» مقفول',
    'cardGatewayModeChanged',
    'التفعيل مقفول في الوضع التجريبي',
    'cg-test-note',
  ])
    expect(html).toContain(t);
});

describe('vendor inclusion after owner activation', () => {
  it('card is hidden while inactive even if stored, offered only active+included', () => {
    expect(
      availablePaymentMethods({}, ['cash_on_delivery', 'card_gateway'], false),
    ).toEqual(['cash_on_delivery']);
    expect(
      availablePaymentMethods({}, ['cash_on_delivery', 'card_gateway'], true),
    ).toEqual(['cash_on_delivery', 'card_gateway']);
    expect(availablePaymentMethods({}, ['cash_on_delivery'], true)).toEqual([
      'cash_on_delivery',
    ]);
    // Legacy/new vendor (null list) sees the option in the form after
    // activation but is not opted in implicitly.
    expect(availablePaymentMethods({}, null, true)).toEqual([
      'cash_on_delivery',
    ]);
    expect(validateVendorPaymentSave({}, ['card_gateway'])).toBeNull();
  });

  it('frontend vendor form shows card only from public activation flag; owner card is owner-only', () => {
    const html = readFileSync(
      join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    expect(html).toContain(
      'S.settings.cardPaymentAvailable = ps.cardPaymentAvailable === true',
    );
    expect(html).toContain("code:'card_gateway'");
    expect(html).toContain('id="card-gateway-owner-card"');
    expect(html).toContain('w4IsOwner()');
    expect(html).not.toContain("{id:'visa'");
    expect(html).not.toContain("{id:'mastercard'");
  });
});
