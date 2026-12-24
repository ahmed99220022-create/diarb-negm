// Money-adversarial-4 (2026-12-21) — pins for the 6 P1 + 11 P2
// fixes + security P2-1 (courier self-settlement). Service fakes
// only; no DB, no production.
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CardGatewayService } from './card-gateway/card-gateway.module';
import { SettlementsService } from './settlements/settlements.module';
import { CommerceService } from './commerce/commerce.module';
import { PeopleService } from './people/people.module';
import { orderEverSold, bookingEverSold } from './finance/finance-buckets';

type Row = Record<string, unknown> & { id?: string };

let fakeSeq = 0;
function fakeRepo(rows: Row[] = []) {
  const match = (r: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      const op = v as { _value?: unknown[] } | null;
      if (op && typeof op === 'object' && Array.isArray(op._value))
        return op._value.includes(r[k]);
      return r[k] === v;
    });
  return {
    rows,
    findOne: (o: { where?: Row } = {}) =>
      Promise.resolve(rows.find((r) => match(r, o.where)) ?? null),
    find: (o: { where?: Row | Row[] } = {}) =>
      Promise.resolve(
        Array.isArray(o.where)
          ? rows.filter((r) => (o.where as Row[]).some((w) => match(r, w)))
          : rows.filter((r) => match(r, o.where as Row | undefined)),
      ),
    create: (x: Row) => ({ ...x }),
    save: (x: Row | Row[]) => {
      const one = (r: Row) => {
        if (!r.id)
          r.id = `77777777-7777-4777-8777-${String(++fakeSeq).padStart(12, '0')}`;
        const i = rows.findIndex((y) => y.id === r.id);
        if (i >= 0) rows[i] = r;
        else rows.push(r);
        return r;
      };
      return Promise.resolve(Array.isArray(x) ? x.map(one) : one(x));
    },
    update: (c: Row, p: Row) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, c)) {
          Object.assign(r, p);
          affected++;
        }
      return Promise.resolve({ affected });
    },
    delete: (c: Row) => {
      const kept = rows.filter((r) => !match(r, c));
      const affected = rows.length - kept.length;
      rows.length = 0;
      rows.push(...kept);
      return Promise.resolve({ affected });
    },
    count: (o: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, o.where)).length),
  };
}

// ---- card gateway harness (adv3 pattern) ----
function cardSvc(seed: Record<string, Row[]> = {}) {
  const repos: Record<string, ReturnType<typeof fakeRepo>> = {
    Order: fakeRepo(seed.Order ?? []),
    Booking: fakeRepo(seed.Booking ?? []),
    Vendor: fakeRepo(seed.Vendor ?? []),
    AdCampaign: fakeRepo(seed.AdCampaign ?? []),
    AdPayment: fakeRepo(seed.AdPayment ?? []),
    SubscriptionPayment: fakeRepo([]),
    SubscriptionPaymentReceipt: fakeRepo(seed.SubscriptionPaymentReceipt ?? []),
    CardGatewayRefund: fakeRepo(seed.CardGatewayRefund ?? []),
    CardGatewayDispute: fakeRepo(seed.CardGatewayDispute ?? []),
    RefundRequest: fakeRepo(seed.RefundRequest ?? []),
    WalletLedgerEntry: fakeRepo(seed.WalletLedgerEntry ?? []),
    AuditLog: fakeRepo(seed.audit ?? []),
    User: fakeRepo([{ id: 'cust-1', fullName: 'عميل' }]),
  };
  const svc = Object.create(CardGatewayService.prototype) as Record<
    string,
    unknown
  >;
  const sessions = fakeRepo(seed.sessions ?? []);
  const events = fakeRepo(seed.events ?? []);
  Object.assign(svc, {
    sessions,
    events,
    audit: repos.AuditLog,
    users: repos.User,
    config: fakeRepo([]),
    ds: {
      getRepository: (e: { name: string }) => repos[e.name] ?? fakeRepo([]),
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
    },
    people: undefined,
    readSettings: () =>
      Promise.resolve({ enabled: true, provider: 'kashier', mode: 'live' }),
    effectivelyEnabled: () => true,
    storedCredentials: () => ({
      provider: 'kashier',
      apiKey: 'kashier-secret',
      merchantId: 'm-1',
    }),
    providerFromEnv: () => 'kashier',
    assertOwner: () => Promise.resolve(undefined),
  });
  return {
    svc: svc as never as CardGatewayService,
    repos,
    sessions,
    events,
    audit: repos.AuditLog,
    raw: svc,
  };
}

const kashierSign = (data: Record<string, unknown>) => {
  const keys = [
    'amount',
    'currency',
    'merchantOrderId',
    'status',
    'transactionId',
  ];
  return createHmac('sha256', 'kashier-secret')
    .update(
      keys.map((k) => `${k}=${encodeURIComponent(String(data[k]))}`).join('&'),
    )
    .digest('hex');
};
const kashierBody = (data: Row) => ({
  data: {
    ...data,
    signatureKeys: [
      'merchantOrderId',
      'amount',
      'status',
      'transactionId',
      'currency',
    ],
  },
});
const kashierSend = (ctx: ReturnType<typeof cardSvc>, data: Row) =>
  ctx.svc.receiveWebhook(kashierBody(data), undefined, kashierSign(data));

function genericCtx(seed: Record<string, Row[]> = {}) {
  const ctx = cardSvc(seed);
  ctx.raw.readSettings = () =>
    Promise.resolve({
      enabled: true,
      provider: 'generic_hosted',
      mode: 'live',
    });
  ctx.raw.storedCredentials = () => null;
  ctx.raw.providerFromEnv = () => 'generic_hosted';
  process.env.CARD_GATEWAY_WEBHOOK_SECRET = 'generic-secret-123456';
  const send = (body: Row) => {
    const raw = Buffer.from(JSON.stringify(body));
    const sig = createHmac('sha256', 'generic-secret-123456')
      .update(raw)
      .digest('hex');
    return ctx.svc.receiveWebhook(body, raw, sig);
  };
  return { ...ctx, send };
}

const orderSession = (over: Row = {}): Row => ({
  id: 'sess-1',
  userId: 'cust-1',
  purpose: 'order',
  referenceId: 'order-1',
  amountMinor: 10000,
  currency: 'EGP',
  status: 'paid',
  provider: 'generic_hosted',
  providerSessionId: 'prov-1',
  paidAt: new Date(),
  refundedMinor: 0,
  disputedMinor: 0,
  settlementStatus: 'settled',
  metadata: { vendorId: 'v1' },
  ...over,
});
const orderRow: Row = {
  id: 'order-1',
  vendorId: 'v1',
  userId: 'cust-1',
  total: 100,
  orderNumber: '1',
};

describe('adv4 P1-1 crash-window heal (counted but unapplied)', () => {
  it('full refund counted before crash applies on retry, counted once', async () => {
    const ctx = genericCtx({
      sessions: [orderSession({ status: 'refunded', refundedMinor: 10000 })],
      Order: [{ ...orderRow }],
      CardGatewayRefund: [
        {
          id: 'cr-1',
          checkoutSessionId: 'sess-1',
          amountMinor: 10000,
          status: 'succeeded',
          providerRefundId: 'ev-1',
        },
      ],
    });
    await ctx.send({
      id: 'ev-1',
      type: 'refund.succeeded',
      data: { sessionId: 'prov-1', amountMinor: 10000, currency: 'EGP' },
    });
    expect(ctx.sessions.rows[0].refundedMinor).toBe(10000);
    const rows = ctx.repos.RefundRequest.rows;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].amount)).toBe(100);
    expect(rows[0].status).toBe('settled_customer');
  });

  it('partial heal + fresh remainder does not double-count', async () => {
    const ctx = genericCtx({
      sessions: [
        orderSession({ status: 'partially_refunded', refundedMinor: 6000 }),
      ],
      Order: [{ ...orderRow }],
      RefundRequest: [
        {
          id: 'rr-old',
          orderId: 'order-1',
          vendorId: 'v1',
          userId: 'cust-1',
          amount: 60,
          status: 'settled_customer',
          originalReference: 'card-session:sess-1:event:old',
        },
      ],
    });
    await ctx.send({
      id: 'ev-2',
      type: 'refund.succeeded',
      data: { sessionId: 'prov-1', amountMinor: 4000, currency: 'EGP' },
    });
    expect(ctx.sessions.rows[0].refundedMinor).toBe(10000);
    const total = ctx.repos.RefundRequest.rows.reduce(
      (s, r) => s + Number(r.amount),
      0,
    );
    expect(total).toBe(100);
  });
});

describe('adv4 P1-2 Kashier dispute identity is stable', () => {
  const adSession = (): Row => ({
    id: 'sess-a',
    userId: 'cust-1',
    purpose: 'advertisement',
    referenceId: 'ad-1',
    amountMinor: 10000,
    currency: 'EGP',
    status: 'paid',
    provider: 'kashier',
    providerSessionId: 'sess-a',
    paidAt: new Date(),
    refundedMinor: 0,
    disputedMinor: 0,
    settlementStatus: 'settled',
    metadata: { vendorId: 'v1' },
  });
  const data = (status: string): Row => ({
    merchantOrderId: 'sess-a',
    amount: '100.00',
    status,
    transactionId: 'tx-1',
    currency: 'EGP',
  });

  it('open then lost: same dispute, reserve clears, refund once', async () => {
    const ctx = cardSvc({
      sessions: [adSession()],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    await kashierSend(ctx, data('CHARGEBACK'));
    expect(ctx.sessions.rows[0].disputedMinor).toBe(10000);
    await kashierSend(ctx, data('CHARGEBACK_LOST'));
    expect(ctx.sessions.rows[0].disputedMinor).toBe(0);
    expect(ctx.sessions.rows[0].refundedMinor).toBe(10000);
    expect(ctx.repos.CardGatewayDispute.rows).toHaveLength(1);
    expect(ctx.repos.CardGatewayDispute.rows[0].status).toBe('lost');
  });

  it('won then lost on same identity never pays', async () => {
    const ctx = cardSvc({
      sessions: [adSession()],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    await kashierSend(ctx, data('CHARGEBACK'));
    await kashierSend(ctx, data('CHARGEBACK_WON'));
    expect(ctx.sessions.rows[0].disputedMinor).toBe(0);
    const late = await kashierSend(ctx, data('CHARGEBACK_LOST'));
    expect(late.ignored).toBe(true);
    expect(ctx.sessions.rows[0].refundedMinor).toBe(0);
  });
});

describe('adv4 P1-4 settle reclaim does not double-credit', () => {
  it('settle marker skips the effect; booking paidAmount capped', async () => {
    const ctx = genericCtx({
      sessions: [
        orderSession({
          purpose: 'booking',
          referenceId: 'book-1',
          status: 'pending',
          settlementStatus: 'pending',
        }),
      ],
      Booking: [
        {
          id: 'book-1',
          vendorId: 'v1',
          userId: 'cust-1',
          totalPrice: 100,
          paidAmount: 100,
          paidOnlineAmount: 100,
          paymentStatus: 'paid',
        },
      ],
      audit: [
        {
          id: 'a1',
          action: 'card_gateway.settle_applied',
          details: { marker: 'card-session:sess-1:settle' },
        },
      ],
    });
    await ctx.send({
      id: 'ev-paid',
      type: 'checkout.paid',
      data: { sessionId: 'prov-1', amountMinor: 10000, currency: 'EGP' },
    });
    expect(Number(ctx.repos.Booking.rows[0].paidAmount)).toBe(100);
    expect(ctx.sessions.rows[0].settlementStatus).toBe('settled');
  });

  it('ad reclaim with existing AdPayment does not insert a second', async () => {
    const ctx = genericCtx({
      sessions: [
        orderSession({
          purpose: 'advertisement',
          referenceId: 'ad-1',
          status: 'paid',
          settlementStatus: 'settling',
        }),
      ],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
      AdPayment: [{ id: 'ap-1', adId: 'ad-1', amount: 100 }],
    });
    await ctx.send({
      id: 'ev-paid-2',
      type: 'checkout.paid',
      data: { sessionId: 'prov-1', amountMinor: 10000, currency: 'EGP' },
    });
    expect(ctx.repos.AdPayment.rows).toHaveLength(1);
  });
});

describe('adv4 P1-6/P2-2/P2-10 createRefund', () => {
  it('Kashier without refund API: manual reserve holds, webhook matches', async () => {
    const ctx = cardSvc({
      sessions: [
        orderSession({ provider: 'kashier', providerSessionId: 'sess-1' }),
      ],
      Order: [{ ...orderRow }],
    });
    ctx.raw.injectedAdapter = { provider: 'kashier' };
    const owner = { id: 'owner-1', sid: 's' } as never;
    const row = (await ctx.svc.createRefund(owner, 'sess-1', {
      amountMinor: 10000,
      idempotencyKey: 'manual-key-1',
    })) as Row;
    expect(row.manual).toBe(true);
    expect(row.status).toBe('requested');
    expect(String(row.manualInstructionsAr)).toContain('محجوز');
    // Reserve blocks a second full refund under a new key.
    await expect(
      ctx.svc.createRefund(owner, 'sess-1', {
        amountMinor: 10000,
        idempotencyKey: 'manual-key-2',
      }),
    ).rejects.toThrow(/أكبر من المدفوع/);
    // Owner executes in the dashboard; signed webhook settles it.
    await kashierSend(ctx, {
      merchantOrderId: 'sess-1',
      amount: '100.00',
      status: 'REFUNDED',
      transactionId: 'tx-r1',
      currency: 'EGP',
    });
    expect(ctx.repos.CardGatewayRefund.rows[0].status).toBe('succeeded');
    expect(ctx.sessions.rows[0].refundedMinor).toBe(10000);
  });

  it('sibling-session card refund is not counted again in the cap', async () => {
    const ctx = genericCtx({
      sessions: [
        orderSession({
          id: 'sess-dep',
          providerSessionId: 'prov-dep',
          amountMinor: 5000,
          status: 'refunded',
          refundedMinor: 5000,
        }),
        orderSession({ id: 'sess-bal', amountMinor: 5000 }),
      ],
      Order: [{ ...orderRow }],
      RefundRequest: [
        {
          id: 'rr-dep',
          orderId: 'order-1',
          vendorId: 'v1',
          userId: 'cust-1',
          amount: 50,
          status: 'settled_customer',
          originalReference: 'card-session:sess-dep:event:e1',
        },
      ],
    });
    ctx.raw.injectedAdapter = {
      provider: 'generic_hosted',
      createRefund: () =>
        Promise.resolve({ providerRefundId: 'ref-1', status: 'pending' }),
    };
    const row = await ctx.svc.createRefund(
      { id: 'owner-1', sid: 's' } as never,
      'sess-bal',
      { amountMinor: 5000, idempotencyKey: 'bal-key-1' },
    );
    expect(row.status).toBe('pending');
  });

  it('disputed session refunds only the undisputed part', async () => {
    const ctx = genericCtx({
      sessions: [orderSession({ status: 'disputed', disputedMinor: 6000 })],
      Order: [{ ...orderRow }],
    });
    ctx.raw.injectedAdapter = {
      provider: 'generic_hosted',
      createRefund: () =>
        Promise.resolve({ providerRefundId: 'ref-2', status: 'pending' }),
    };
    const owner = { id: 'owner-1', sid: 's' } as never;
    const row = await ctx.svc.createRefund(owner, 'sess-1', {
      amountMinor: 4000,
      idempotencyKey: 'disp-key-1',
    });
    expect(row.status).toBe('pending');
    await expect(
      ctx.svc.createRefund(owner, 'sess-1', {
        amountMinor: 1000,
        idempotencyKey: 'disp-key-2',
      }),
    ).rejects.toThrow(/أكبر من المدفوع/);
  });

  it('disabled gateway still drains a signed refund webhook', async () => {
    const ctx = genericCtx({
      sessions: [orderSession()],
      Order: [{ ...orderRow }],
    });
    ctx.raw.readSettings = () =>
      Promise.resolve({
        enabled: false,
        provider: 'generic_hosted',
        mode: 'live',
      });
    ctx.raw.effectivelyEnabled = () => false;
    const res = await ctx.send({
      id: 'ev-drain',
      type: 'refund.succeeded',
      data: { sessionId: 'prov-1', amountMinor: 10000, currency: 'EGP' },
    });
    expect(res.status).toBe('refunded');
    expect(ctx.repos.RefundRequest.rows).toHaveLength(1);
  });
});

describe('adv4 P2-9 failed card refund compensation', () => {
  it('entitlement shortfall credits the refunds wallet once', async () => {
    const ctx = genericCtx({
      sessions: [orderSession()],
      Order: [{ ...orderRow }],
      Vendor: [{ id: 'v1', ownerId: 'vend-1', nameAr: 'نشاط' }],
      CardGatewayRefund: [
        {
          id: 'cr-1',
          checkoutSessionId: 'sess-1',
          amountMinor: 10000,
          status: 'requested',
          provider: 'generic_hosted',
          providerRefundId: 'ref-f1',
        },
      ],
      audit: [
        {
          id: 'a-ent',
          action: 'refund.request_created',
          resourceId: 'order-1',
          details: { orderId: 'order-1', entitlementAmount: 100 },
        },
      ],
    });
    await ctx.send({
      id: 'ev-fail',
      type: 'refund.failed',
      data: {
        sessionId: 'prov-1',
        amountMinor: 10000,
        currency: 'EGP',
        refundId: 'ref-f1',
      },
    });
    expect(ctx.repos.CardGatewayRefund.rows[0].status).toBe('failed');
    const comp = ctx.repos.RefundRequest.rows.find(
      (r) => r.originalReference === 'card-refund-failed:cr-1',
    );
    expect(comp).toBeTruthy();
    expect(Number(comp!.amount)).toBe(100);
    const credits = ctx.repos.WalletLedgerEntry.rows.filter(
      (r) => Number(r.amount) > 0,
    );
    expect(credits.reduce((s, r) => s + Number(r.amount), 0)).toBe(100);
  });
});

// ---- settlements harness (adv3 pattern) ----
const VID = '22222222-2222-4222-8222-222222222222';
const UID = '33333333-3333-4333-8333-333333333333';
const OID = '11111111-1111-4111-8111-111111111111';
const BID = '44444444-4444-4444-8444-444444444444';
process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';

function settlementSvc(seed: Record<string, Row[]> = {}) {
  const store = new Map<string, Row[]>();
  const rowsOf = (name: string) => {
    if (!store.has(name)) store.set(name, [...(seed[name] ?? [])]);
    return store.get(name)!;
  };
  const repoFor = (entity: { name: string }) => fakeRepo(rowsOf(entity.name));
  const tx = { query: () => Promise.resolve([]), getRepository: repoFor };
  const svc = Object.create(SettlementsService.prototype) as Record<
    string,
    unknown
  >;
  Object.assign(svc, {
    settlements: repoFor({ name: 'Settlement' }),
    vendors: {
      findOne: () =>
        Promise.resolve({ id: VID, ownerId: 'owner-9', nameAr: 'نشاط' }),
    },
    users: { findOne: () => Promise.resolve({ id: UID, fullName: 'مالك' }) },
    audit: repoFor({ name: 'AuditLog' }),
    notifications: repoFor({ name: 'Notification' }),
    push: { sendToUser: () => Promise.resolve(undefined) },
    notifyVendorOwner: () => Promise.resolve(undefined),
    assertOwner: () => Promise.resolve(undefined),
    people: {
      subscriptionSummary: () =>
        Promise.resolve({ commissionAccrued: 0, commissionPaid: 0 }),
    },
    ds: {
      getRepository: (e: { name: string }) =>
        e.name === 'User'
          ? {
              findOne: () =>
                Promise.resolve({
                  id: UID,
                  role: 'admin',
                  status: 'active',
                  accountStatus: 'active',
                  fullName: 'مالك',
                  email: 'owner@example.test',
                  customRoleId: null,
                  scopeVendorId: null,
                }),
            }
          : repoFor(e),
      transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  });
  return { svc: svc as never as SettlementsService, rowsOf };
}
const admin = { id: UID, role: 'admin' } as never;
const period = {
  vendorId: VID,
  periodStart: '2026-12-01',
  periodEnd: '2026-12-31',
};
const cardOrder = (over: Row = {}): Row => ({
  id: OID,
  vendorId: VID,
  status: 'delivered',
  paymentMethod: 'card_gateway',
  paymentStatus: 'paid',
  total: 100,
  subtotal: 100,
  cashOnDeliveryFee: 0,
  deliveryFee: 0,
  createdAt: new Date('2026-12-10T10:00:00Z'),
  paidAt: new Date('2026-12-10T10:00:00Z'),
  ...over,
});

describe('adv4 P1-3 cancelled retained money is earned when resolved', () => {
  const bookingSeed = (refundStatus: string) => ({
    Booking: [
      {
        id: BID,
        vendorId: VID,
        status: 'cancelled',
        paymentMethod: 'card_gateway',
        paymentStatus: 'partially_paid',
        totalPrice: 200,
        paidAmount: 200,
        paidOnlineAmount: 200,
        paidCashAmount: 0,
        createdAt: new Date('2026-12-10T10:00:00Z'),
        paidAt: new Date('2026-12-10T10:00:00Z'),
      },
    ],
    CardGatewayCheckoutSession: [
      {
        id: 'cs-1',
        purpose: 'booking',
        referenceId: BID,
        amountMinor: 20000,
        settlementStatus: 'settled',
        paidAt: new Date('2026-12-10T10:00:00Z'),
      },
    ],
    RefundRequest: [
      {
        id: 'rr-1',
        vendorId: VID,
        kind: 'booking',
        bookingId: BID,
        status: refundStatus,
        originalMethod: 'card_gateway',
        originalReference: 'card-session:cs-1:event:e1',
        amount: 100,
        createdAt: new Date('2026-12-12T10:00:00Z'),
      },
    ],
  });

  it('cancelled booking 200, card refund 100 settled: net 100 payable', async () => {
    const { svc } = settlementSvc(bookingSeed('settled_customer'));
    const created = (await svc.create(admin, { ...period })) as Row;
    expect(created.net).toBe(100);
    expect(created.status).toBe('review');
  });

  it('refund still pending: retained part not earned yet', async () => {
    const { svc } = settlementSvc(bookingSeed('pending'));
    await expect(svc.create(admin, { ...period })).rejects.toThrow(
      /محصّل لدى المنصة/,
    );
  });

  it('P2-10: card session settled after periodEnd is not held', async () => {
    const order = cardOrder({
      paymentMethod: 'instapay',
      paymentModeSnapshot: 'split_online',
      amountDueNow: 50,
      balanceDue: 150,
      total: 200,
      subtotal: 200,
      balancePaidAt: new Date('2026-12-11T10:00:00Z'),
    });
    const late = settlementSvc({
      Order: [order],
      CardGatewayCheckoutSession: [
        {
          id: 'cs-1',
          purpose: 'order',
          referenceId: OID,
          amountMinor: 15000,
          settlementStatus: 'settled',
          paidAt: new Date('2027-01-05T10:00:00Z'),
          metadata: { stage: 'balance' },
        },
      ],
    });
    await expect(late.svc.create(admin, { ...period })).rejects.toThrow(
      /محصّل لدى المنصة/,
    );
  });
});

describe('adv4 P1-5 clawback debt record', () => {
  it('negative net records debt, cannot pay/delete, closes on recovery', async () => {
    const { svc, rowsOf } = settlementSvc({
      Order: [cardOrder()],
      CardGatewayCheckoutSession: [
        {
          id: 'cs-1',
          purpose: 'order',
          referenceId: OID,
          amountMinor: 10000,
          settlementStatus: 'settled',
          paidAt: new Date('2026-12-10T10:00:00Z'),
        },
      ],
      Settlement: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          vendorId: VID,
          period: '2026-11',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
          net: 100,
          status: 'paid',
          fingerprint: 'fp-paid',
          calcVersion: 2,
          createdBy: UID,
        },
      ],
      RefundRequest: [
        {
          id: 'rr-1',
          vendorId: VID,
          kind: 'order',
          orderId: OID,
          status: 'settled_customer',
          originalMethod: 'card_gateway',
          originalReference: 'card-session:cs-1:event:e1',
          amount: 100,
          createdAt: new Date('2026-12-15T10:00:00Z'),
        },
      ],
    });
    const debt = (await svc.create(admin, { ...period })) as Row;
    expect(debt.status).toBe('debt');
    expect(debt.net).toBe(-100);
    expect(debt.direction).toBe('vendor_owes_platform');
    expect(debt.isDebt).toBe(true);
    // Identical debt snapshot is not recorded twice.
    await expect(svc.create(admin, { ...period })).rejects.toMatchObject({
      status: 409,
    });
    await expect(svc.markPaid(String(debt.id), admin)).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      svc.deleteSettlement(String(debt.id), admin),
    ).rejects.toMatchObject({ status: 409 });
    // New held sale 150: cumulative net 50, payout closes the debt.
    rowsOf('Order').push(
      cardOrder({
        id: '66666666-6666-4666-8666-666666666666',
        total: 150,
        subtotal: 150,
        createdAt: new Date('2027-01-10T10:00:00Z'),
        paidAt: new Date('2027-01-10T10:00:00Z'),
      }),
    );
    rowsOf('CardGatewayCheckoutSession').push({
      id: 'cs-2',
      purpose: 'order',
      referenceId: '66666666-6666-4666-8666-666666666666',
      amountMinor: 15000,
      settlementStatus: 'settled',
      paidAt: new Date('2027-01-10T10:00:00Z'),
    });
    const jan = {
      vendorId: VID,
      periodStart: '2027-01-01',
      periodEnd: '2027-01-31',
    };
    const created = (await svc.create(admin, jan)) as Row;
    expect(created.net).toBe(50);
    const paid = (await svc.markPaid(String(created.id), admin)) as Row;
    expect(paid.status).toBe('paid');
    const debtRow = rowsOf('Settlement').find((s) => s.id === debt.id);
    expect(debtRow?.status).toBe('debt_settled');
  });
});

// ---- people ----
function peopleSvc() {
  const svc = Object.create(PeopleService.prototype) as Record<string, unknown>;
  const payments = fakeRepo([
    {
      id: 'pay-1',
      vendorId: 'v1',
      subscriptionId: 's1',
      kind: 'subscription',
      amount: 100,
      method: 'card_gateway',
      paidAt: new Date('2026-12-01T10:00:00Z'),
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    },
  ]);
  const subs = fakeRepo([
    {
      id: 's1',
      vendorId: 'v1',
      planId: 'p1',
      status: 'active',
      startsAt: '2026-12-01',
      endsAt: '2026-12-31',
    },
  ]);
  const audit = fakeRepo([]);
  Object.assign(svc, {
    ds: {},
    payments,
    subs,
    audit,
    subReceipts: fakeRepo([
      {
        id: 'sub-1',
        vendorId: 'v1',
        subscriptionId: 's1',
        kind: 'subscription',
        amount: 100,
        method: 'card_gateway',
        status: 'confirmed',
      },
    ]),
    commissionStatements: fakeRepo([]),
    companyPayments: fakeRepo([]),
    vendors: fakeRepo([{ id: 'v1', ownerId: 'vend-1', nameAr: 'نشاط' }]),
    notify: () => Promise.resolve(undefined),
  });
  return {
    svc: svc as never as PeopleService,
    payments,
    subs,
    audit,
    raw: svc,
  };
}

describe('adv4 P2-3 cumulative coverage shrink', () => {
  it('partial 50 then full: shrink totals the window once', async () => {
    const { svc, subs } = peopleSvc();
    await svc.reverseCardGatewayReceiptRefund('sub-1', 50, {
      marker: 'card-session:cs-1:event:e1',
    });
    expect(String(subs.rows[0].endsAt)).toBe('2026-12-16'); // money-adv5 P2-3: periodEnd exclusive = 30d window, half = 15d
    await svc.reverseCardGatewayReceiptRefund('sub-1', 50, {
      marker: 'card-session:cs-1:event:e2',
      full: true,
    });
    expect(String(subs.rows[0].endsAt)).toBe('2026-12-01'); // full 30d once (adv5 P2-3)
  });

  it('renewal stacked after partial is not eaten by the full refund', async () => {
    const { svc, subs } = peopleSvc();
    await svc.reverseCardGatewayReceiptRefund('sub-1', 50, {
      marker: 'card-session:cs-1:event:e1',
    });
    subs.rows[0].endsAt = '2027-01-15'; // renewal bought 30 more days
    await svc.reverseCardGatewayReceiptRefund('sub-1', 50, {
      marker: 'card-session:cs-1:event:e2',
      full: true,
    });
    expect(String(subs.rows[0].endsAt)).toBe('2026-12-31');
  });
});

describe('adv4 P2-4 manual subscription recording', () => {
  it('identical no-key repeat conflicts explicitly; new receipt records', async () => {
    const { raw, audit, subs } = peopleSvc();
    const subId = '11111111-1111-4111-8111-111111111111';
    subs.rows[0].id = subId;
    audit.rows.push({
      id: 'a1',
      action: 'subscription.paid',
      resourceId: subId,
      actorId: 'owner-1',
      details: { vendorId: 'v1', method: 'cash', receiptNumber: 'R1' },
      createdAt: new Date(),
    });
    let finalized = 0;
    Object.assign(raw, {
      assertOwner: () => Promise.resolve(undefined),
      priorIdempotentAudit: () => Promise.resolve(null),
      vendors: fakeRepo([
        { id: 'v1', ownerId: 'vend-1', revenueModel: 'subscription' },
      ]),
      plans: fakeRepo([{ id: 'p1', priceMonthly: 100 }]),
      finalizeSubscriptionPayment: () => {
        finalized++;
        return Promise.resolve({});
      },
    });
    const people = raw as unknown as {
      recordSubscriptionPaymentLocked: (
        id: string,
        a: Row,
        d: Row,
      ) => Promise<Row>;
    };
    await expect(
      people.recordSubscriptionPaymentLocked(
        subId,
        { id: 'owner-1' },
        { method: 'cash', receiptNumber: 'R1' },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(finalized).toBe(0);
    await people.recordSubscriptionPaymentLocked(
      subId,
      { id: 'owner-1' },
      { method: 'cash', receiptNumber: 'R2' },
    );
    expect(finalized).toBe(1);
  });
});

describe('adv4 P2-6 ever-sold commission reversal gate', () => {
  it('never-confirmed cancellation accrues nothing to reverse', () => {
    expect(
      orderEverSold({ status: 'cancelled', receiptStatus: 'pending' }, [
        'new',
        'cancelled',
      ]),
    ).toBe(false);
    expect(
      orderEverSold({ status: 'cancelled', receiptStatus: 'confirmed' }, [
        'new',
        'confirmed',
        'cancelled',
      ]),
    ).toBe(true);
    expect(orderEverSold({ status: 'delivered' })).toBe(true);
    expect(
      bookingEverSold({ status: 'cancelled', receiptStatus: 'pending' }),
    ).toBe(false);
    expect(
      bookingEverSold({
        status: 'cancelled',
        receiptConfirmedAt: new Date(),
      }),
    ).toBe(true);
  });
});

describe('adv4 P2-8 + security P2-1 courier cash settlement', () => {
  function commerceCtx(orderOver: Row = {}) {
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    const order: Row = {
      id: OID,
      vendorId: VID,
      userId: 'cust-1',
      orderNumber: '9',
      status: 'delivered',
      paymentStatus: 'pending_cod',
      total: 200,
      walletCreditApplied: 0,
      courierCashSettledAt: null,
      ...orderOver,
    };
    const orders = fakeRepo([order]);
    const audits: Row[] = [];
    Object.assign(svc, {
      orders,
      // Delivery-extra P2-8 guard reads this.users/this.couriers
      // (DI-provided in production); the manual fixture must too.
      users: fakeRepo([
        { id: 'vend-1', role: 'vendor' },
        { id: 'courier-1', role: 'courier' },
      ]),
      couriers: fakeRepo([{ id: 'courier-1', userId: 'courier-1' }]),
      vendors: fakeRepo([{ id: VID, ownerId: 'vend-1' }]),
      deliveries: fakeRepo([
        { id: 'd1', orderId: OID, courierId: 'courier-1' },
      ]),
      ds: {
        getRepository: (e: { name: string }) =>
          e.name === 'User'
            ? {
                findOne: (o: { where?: Row }) =>
                  Promise.resolve({
                    id: o.where?.id,
                    role: 'admin',
                    email: 'staff@example.test',
                    status: 'active',
                  }),
              }
            : fakeRepo([]),
        transaction: async (fn: (tx: Row) => Promise<unknown>) => {
          const tx = {
            createQueryBuilder: () => ({
              update: () => ({
                set: (p: Row) => ({
                  where: () => ({
                    execute: () => {
                      if (!order.courierCashSettledAt) {
                        Object.assign(order, p);
                        return Promise.resolve({ affected: 1 });
                      }
                      return Promise.resolve({ affected: 0 });
                    },
                  }),
                }),
              }),
            }),
            create: (_e: unknown, x: Row) => ({ ...x }),
            save: (_e: unknown, x: Row) => {
              audits.push(x);
              return Promise.resolve(x);
            },
          };
          return fn(tx);
        },
      },
    });
    return { svc: svc as never as CommerceService, order, audits };
  }

  it('courier himself cannot clear his own cash debt (403)', async () => {
    const { svc } = commerceCtx();
    await expect(
      svc.markCourierCashSettled(OID, {
        id: 'courier-1',
        role: 'admin',
      } as never),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('non-courier vendor owner settles with amount audited', async () => {
    const { svc, order, audits } = commerceCtx();
    const out = (await svc.markCourierCashSettled(OID, {
      id: 'vend-1',
      role: 'vendor',
    } as never)) as Row;
    expect(out.amount).toBe(200);
    expect(out.courierId).toBe('courier-1');
    expect(order.courierCashSettledAt).toBeTruthy();
    expect(audits).toHaveLength(1);
    expect((audits[0].details as Row).amount).toBe(200);
    // Idempotent replay: no second audit.
    await svc.markCourierCashSettled(OID, {
      id: 'vend-1',
      role: 'vendor',
    } as never);
    expect(audits).toHaveLength(1);
  });

  it('online-paid delivered order has no courier cash to settle', async () => {
    const { svc } = commerceCtx({
      paymentStatus: 'paid',
      paymentModeSnapshot: 'split_online',
    });
    await expect(
      svc.markCourierCashSettled(OID, {
        id: 'vend-1',
        role: 'vendor',
      } as never),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('adv4 source pins (P2-1/P2-5/P2-7/P2-9/P2-10/P2-11)', () => {
  const read = (...parts: string[]) =>
    readFileSync(join(__dirname, ...parts), 'utf8');

  it('cancel takes refund-parent lock before the row claim', () => {
    const commerce = read('commerce', 'commerce.module.ts');
    const cancel = commerce.slice(
      commerce.indexOf('private async doCancelOrder'),
      commerce.indexOf('private async doCancelOrder') + 12000,
    );
    expect(cancel.indexOf('lockRefundParent')).toBeGreaterThanOrEqual(0);
    expect(cancel.indexOf('lockRefundParent')).toBeLessThan(
      cancel.indexOf('const cancelClaim'),
    );
    // Approve over cap reduces/closes instead of throwing forever.
    expect(commerce).toContain('المبلغ اتغطى باسترداد سابق');
    expect(commerce).toContain(
      'const remaining = round2(cap - approvedOthers)',
    );
  });

  it('marker lookups are targeted, never full refund_applied scans', () => {
    const card = read('card-gateway', 'card-gateway.module.ts');
    const people = read('people', 'people.module.ts');
    const locks = read('money-locks.ts');
    expect(locks).toContain("details ->> '");
    expect(card).toContain('auditMarkerExists');
    expect(people).toContain('auditRowsByDetail');
    expect(card).not.toContain(
      "find({ where: { action: 'card_gateway.refund_applied' } })",
    );
    // Atomicity: one ambient transaction context.
    expect(locks).toContain('AsyncLocalStorage');
    expect(locks).toContain('afterMoneyCommit');
    expect(card).toContain('card_gateway.settle_applied');
  });

  it('ops employee commission passes balancePaidAt', () => {
    const ops = read('ops', 'ops.module.ts');
    expect(ops).toContain('balancePaidAt: o.balancePaidAt ?? null');
  });

  it('paidByDay deposit net of refunds, balance actually collected', () => {
    const admin = read('admin', 'admin.module.ts');
    expect(admin).toContain(
      'FROM refund_requests rr WHERE rr."orderId"::text = o.id::text',
    );
    expect(admin).toContain('MAX(rr."originalTotal")');
  });

  it('settlements lock parents before reading full rows', () => {
    const st = read('settlements', 'settlements.module.ts');
    const idsAt = st.indexOf('select: { id: true }');
    const lockAt = st.indexOf('lockRefundParent(tx, kind, id)');
    expect(idsAt).toBeGreaterThanOrEqual(0);
    expect(idsAt).toBeLessThan(lockAt);
  });

  it('checkout gateway call happens outside the money lock', () => {
    const card = read('card-gateway', 'card-gateway.module.ts');
    expect(card).toContain('prepareCheckout');
    expect(card).toContain('call the gateway outside it');
  });
});
