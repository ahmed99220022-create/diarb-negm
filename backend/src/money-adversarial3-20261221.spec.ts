// Money-adversarial-3 (2026-12-21) — negative/concurrency pins
// for the 3 P0 + 7 P1 + 7 P2 fixes. Service fakes only; no DB.
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CardGatewayService,
  reservedCardRefundMinor,
} from './card-gateway/card-gateway.module';
import { SettlementsService } from './settlements/settlements.module';
import { CommerceService } from './commerce/commerce.module';
import { PeopleService } from './people/people.module';
import { orderCollectedAmount } from './refund-rules';
import { orderMoney } from './finance/finance-buckets';
import { courierCashHeldForOrder } from './people/courier-statement';
import { codCashHeld } from './finance/budget-receivables';
import { refundParentLockKey } from './money-locks';

type Row = Record<string, unknown> & { id?: string };

function fakeRepo(rows: Row[] = []) {
  let seq = 0;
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
          r.id = `66666666-6666-4666-8666-${String(++seq).padStart(12, '0')}`;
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
    count: () => Promise.resolve(rows.length),
  };
}

describe('adv3 pure money rules', () => {
  it('P1-2: stale requested card refund still reserves', () => {
    const now = Date.now();
    expect(
      reservedCardRefundMinor(
        [
          {
            status: 'requested',
            amountMinor: 10000,
            createdAt: new Date(now - 5 * 3600_000),
          },
          { status: 'failed', amountMinor: 500, createdAt: new Date(now) },
        ],
        now,
      ),
    ).toBe(10000);
  });

  it('P1-5: delivered split_online unpaid balance is not collected', () => {
    const base = {
      status: 'delivered',
      paymentStatus: 'partially_paid',
      paymentModeSnapshot: 'split_online',
      amountDueNow: 50,
      balanceDue: 150,
      total: 200,
    };
    expect(orderCollectedAmount(base)).toBe(50);
    expect(orderCollectedAmount({ ...base, balancePaidAt: new Date() })).toBe(
      200,
    );
    expect(
      orderCollectedAmount({ ...base, paymentModeSnapshot: 'split_cash' }),
    ).toBe(200);
    const m = orderMoney({
      status: 'delivered',
      paymentMethod: 'instapay',
      paymentStatus: 'partially_paid',
      total: 200,
      subtotal: 200,
      cashOnDeliveryFee: 0,
      approvedRefundAmount: 0,
      paymentModeSnapshot: 'split_online',
      amountDueNow: 50,
      balanceDue: 150,
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.paid).toBe(50);
    expect(m.paidOnline).toBe(50);
    expect(m.hold).toBe(150);
    expect(m.commission).toBe(5);
  });

  it('P2-6: courier cash debt clears on vendor confirmation / paid', () => {
    const o = {
      status: 'delivered',
      paymentStatus: 'partially_paid',
      paymentModeSnapshot: 'split_cash',
      balanceMethod: 'cash_on_delivery',
      balanceDue: 150,
      total: 200,
    };
    expect(courierCashHeldForOrder(o)).toBe(150);
    expect(
      courierCashHeldForOrder({ ...o, courierCashSettledAt: new Date() }),
    ).toBe(0);
    expect(courierCashHeldForOrder({ ...o, paymentStatus: 'paid' })).toBe(0);
    expect(
      codCashHeld({
        orderId: 'o1',
        orderNumber: '1',
        total: 200,
        vendorId: 'v1',
        vendorName: 'x',
        orderStatus: 'delivered',
        paymentStatus: 'partially_paid',
        paymentMethod: 'instapay',
        paymentModeSnapshot: 'split_cash',
        balanceMethod: 'cash_on_delivery',
        balanceDue: 150,
        courierCashSettledAt: new Date(),
        delivery: { courierId: 'c1', deliveredAt: new Date() },
        courierName: 'c',
        companyName: null,
        today: '2026-12-21',
      }),
    ).toBeNull();
  });

  it('shared parent lock key is one namespace for all exits', () => {
    expect(refundParentLockKey('order', 'o1')).toBe('refund-parent:order:o1');
    const commerce = readFileSync(
      join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf8',
    );
    const card = readFileSync(
      join(__dirname, 'card-gateway', 'card-gateway.module.ts'),
      'utf8',
    );
    const settlements = readFileSync(
      join(__dirname, 'settlements', 'settlements.module.ts'),
      'utf8',
    );
    expect(commerce).toContain('lockRefundParent');
    expect(card).toContain('sessionMoneyLockKeys');
    expect(settlements).toContain('lockRefundParent(tx, kind, id)');
  });

  it('P2-4/P1-5: paidByDay deposit excludes wallet, balance gated', () => {
    const admin = readFileSync(
      join(__dirname, 'admin', 'admin.module.ts'),
      'utf8',
    );
    expect(admin).toContain(
      'o."amountDueNow" - COALESCE(o."walletCreditApplied", 0)',
    );
    expect(admin).toContain(
      `(o."paymentModeSnapshot" = 'split_cash' AND o.status = 'delivered') OR o."balancePaidAt" IS NOT NULL`,
    );
  });

  it('P2-5: finance reversal base is actually-collected, COD delivered only', () => {
    const fin = readFileSync(
      join(__dirname, 'finance', 'finance.module.ts'),
      'utf8',
    );
    expect(fin).toContain('orderCollectedAmount(o)');
    expect(fin).not.toContain('collectedForReversal || entry.amount');
    expect(fin).not.toContain('bookingCollected || entry.amount');
  });
});

// ---- card gateway harness ----
function cardSvc(seed: Record<string, Row[]> = {}) {
  const repos: Record<string, ReturnType<typeof fakeRepo>> = {
    Order: fakeRepo(seed.Order ?? []),
    Booking: fakeRepo(seed.Booking ?? []),
    Vendor: fakeRepo(seed.Vendor ?? []),
    AdCampaign: fakeRepo(seed.AdCampaign ?? []),
    AdPayment: fakeRepo([]),
    SubscriptionPayment: fakeRepo([]),
    SubscriptionPaymentReceipt: fakeRepo(seed.SubscriptionPaymentReceipt ?? []),
    CardGatewayRefund: fakeRepo(seed.CardGatewayRefund ?? []),
    CardGatewayDispute: fakeRepo(seed.CardGatewayDispute ?? []),
    RefundRequest: fakeRepo(seed.RefundRequest ?? []),
  };
  const svc = Object.create(CardGatewayService.prototype) as Record<
    string,
    unknown
  >;
  const sessions = fakeRepo(seed.sessions ?? []);
  const events = fakeRepo(seed.events ?? []);
  const audit = fakeRepo(seed.audit ?? []);
  Object.assign(svc, {
    sessions,
    events,
    audit,
    users: fakeRepo([{ id: 'cust-1', fullName: 'عميل' }]),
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
    }),
    providerFromEnv: () => 'kashier',
    assertOwner: () => Promise.resolve(undefined),
  });
  return {
    svc: svc as never as CardGatewayService,
    repos,
    sessions,
    events,
    audit,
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
const kashierBody = (data: Row, extra: Row = {}) => ({
  ...extra,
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

describe('adv3 P0-1 Kashier unsigned fields', () => {
  const sessionA: Row = {
    id: 'sess-a',
    userId: 'cust-1',
    purpose: 'advertisement',
    referenceId: 'ad-1',
    amountMinor: 10000,
    currency: 'EGP',
    status: 'pending',
    provider: 'kashier',
    providerSessionId: 'sess-a',
    refundedMinor: 0,
    disputedMinor: 0,
    settlementStatus: 'pending',
    metadata: { vendorId: 'v1' },
  };
  const sessionB: Row = {
    ...sessionA,
    id: 'sess-b',
    referenceId: 'ad-2',
    providerSessionId: 'sess-b',
  };

  it('replayed signed webhook re-aimed via unsigned sessionId is rejected', async () => {
    const { svc, sessions } = cardSvc({
      sessions: [{ ...sessionA }, { ...sessionB }],
      AdCampaign: [
        { id: 'ad-1', vendorId: 'v1', paymentStatus: 'unpaid', paidAmount: 0 },
        { id: 'ad-2', vendorId: 'v1', paymentStatus: 'unpaid', paidAmount: 0 },
      ],
    });
    const data = {
      merchantOrderId: 'sess-a',
      amount: '100.00',
      status: 'SUCCESS',
      transactionId: 'tx-1',
      currency: 'EGP',
      sessionId: 'sess-b', // unsigned re-aim
    };
    await expect(
      svc.receiveWebhook(
        kashierBody(data, { id: 'new-event' }),
        undefined,
        kashierSign(data),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(sessions.rows.find((r) => r.id === 'sess-b')?.status).toBe(
      'pending',
    );
  });

  it('unsigned amountMinor/type cannot inflate or flip a refund', async () => {
    const paid = {
      ...sessionA,
      status: 'paid',
      paidAt: new Date(),
      settlementStatus: 'settled',
    };
    const { svc, sessions } = cardSvc({
      sessions: [paid],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    const data = {
      merchantOrderId: 'sess-a',
      amount: '10.00',
      status: 'REFUNDED',
      transactionId: 'tx-r1',
      currency: 'EGP',
      amountMinor: 10000, // unsigned inflation attempt
    };
    await expect(
      svc.receiveWebhook(
        kashierBody(data, { id: 'x', type: 'refund.succeeded' }),
        undefined,
        kashierSign(data),
      ),
    ).rejects.toMatchObject({ status: 403 });
    // Without the unsigned field: exactly the signed 10 EGP lands.
    const clean = { ...data };
    delete (clean as Row).amountMinor;
    const res = await svc.receiveWebhook(
      kashierBody(clean, { id: 'y', type: 'checkout.paid' }),
      undefined,
      kashierSign(clean),
    );
    expect(res.status).toBe('partially_refunded');
    expect(sessions.rows[0].refundedMinor).toBe(1000);
  });
});

describe('adv3 P1-1/P1-6 webhook concurrency + dispute machine', () => {
  function genericSvc() {
    const ctx = cardSvc({
      sessions: [
        {
          id: 'sess-1',
          userId: 'cust-1',
          purpose: 'advertisement',
          referenceId: 'ad-1',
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
        },
      ],
      AdCampaign: [
        {
          id: 'ad-1',
          vendorId: 'v1',
          paymentStatus: 'verified',
          paidAmount: 100,
        },
      ],
    });
    ctx.raw.readSettings = () =>
      Promise.resolve({
        enabled: true,
        provider: 'generic_hosted',
        mode: 'live',
      });
    ctx.raw.storedCredentials = () => null;
    ctx.raw.providerFromEnv = () => 'generic_hosted';
    process.env.CARD_GATEWAY_WEBHOOK_SECRET = 'test-webhook-value-1234567890';
    const send = (body: Row) => {
      const raw = Buffer.from(JSON.stringify(body));
      const sig = createHmac('sha256', process.env.CARD_GATEWAY_WEBHOOK_SECRET!)
        .update(raw)
        .digest('hex');
      return ctx.svc.receiveWebhook(body, raw, sig);
    };
    return { ...ctx, send };
  }

  it('two concurrent 60+60 refunds cap at 100 total', async () => {
    const { send, sessions } = genericSvc();
    const mk = (id: string) => ({
      id,
      type: 'refund.succeeded',
      data: { sessionId: 'prov-1', amountMinor: 6000, currency: 'EGP' },
    });
    await Promise.all([send(mk('ev-1')), send(mk('ev-2'))]);
    expect(sessions.rows[0].refundedMinor).toBe(10000);
  });

  it('dispute won then lost is ignored; duplicate open does not double-count', async () => {
    const { send, sessions } = genericSvc();
    const mk = (id: string, type: string) => ({
      id,
      type,
      data: {
        sessionId: 'prov-1',
        amountMinor: 10000,
        currency: 'EGP',
        disputeId: 'disp-1',
      },
    });
    await send(mk('d1', 'dispute.open'));
    await send(mk('d2', 'dispute.open'));
    expect(sessions.rows[0].disputedMinor).toBe(10000);
    await send(mk('d3', 'dispute.won'));
    expect(sessions.rows[0].disputedMinor).toBe(0);
    const late = await send(mk('d4', 'dispute.lost'));
    expect(late.ignored).toBe(true);
    expect(sessions.rows[0].refundedMinor).toBe(0);
  });

  it('P1-4: crash-retry of a subscription refund does not double-apply (marker)', async () => {
    const ctx = genericSvc();
    // Session purpose subscription with a people stub that records calls.
    ctx.sessions.rows[0].purpose = 'subscription';
    ctx.sessions.rows[0].referenceId = 'sub-1';
    let calls = 0;
    const markers = new Set<string>();
    ctx.raw.people = {
      reverseCardGatewayReceiptRefund: (
        _id: string,
        _amt: number,
        opts: { marker?: string },
      ) => {
        if (opts.marker && markers.has(opts.marker)) return Promise.resolve();
        if (opts.marker) {
          markers.add(opts.marker);
          ctx.audit.rows.push({
            id: `m-${markers.size}`,
            action: 'card_gateway.refund_applied',
            details: { marker: opts.marker },
          });
        }
        calls++;
        return Promise.resolve();
      },
    };
    const body = {
      id: 'ev-sub-1',
      type: 'refund.succeeded',
      data: { sessionId: 'prov-1', amountMinor: 3000, currency: 'EGP' },
    };
    await ctx.send(body);
    expect(calls).toBe(1);
    expect(ctx.sessions.rows[0].refundedMinor).toBe(3000);
    // Simulate crash-retry: claim row flipped to failed-retryable,
    // same payload re-sent.
    const claim = ctx.events.rows[0];
    claim.reason = 'failed-retryable';
    claim.status = 'ignored';
    await ctx.send(body);
    expect(calls).toBe(1);
    expect(ctx.sessions.rows[0].refundedMinor).toBe(3000);
  });
});

describe('adv3 P1-2/P1-7 createRefund ambiguity + checkout zombie', () => {
  it('ambiguous gateway failure keeps reserve; same-key retry resolves', async () => {
    const ctx = cardSvc({
      sessions: [
        {
          id: 'sess-1',
          userId: 'cust-1',
          purpose: 'order',
          referenceId: 'order-1',
          amountMinor: 10000,
          currency: 'EGP',
          status: 'paid',
          provider: 'kashier',
          providerSessionId: 'prov-1',
          refundedMinor: 0,
          disputedMinor: 0,
          settlementStatus: 'settled',
          metadata: { vendorId: 'v1' },
        },
      ],
      Order: [{ id: 'order-1', vendorId: 'v1', userId: 'cust-1' }],
    });
    let fail = true;
    ctx.raw.injectedAdapter = {
      provider: 'kashier',
      createRefund: () =>
        fail
          ? Promise.reject(new Error('timeout after execute'))
          : Promise.resolve({ providerRefundId: 'ref-9', status: 'pending' }),
    };
    const owner = { id: 'owner-1', sid: 's' } as never;
    await expect(
      ctx.svc.createRefund(owner, 'sess-1', {
        amountMinor: 10000,
        idempotencyKey: 'refund-key-1',
      }),
    ).rejects.toThrow(/محجوز/);
    expect(ctx.repos.CardGatewayRefund.rows[0].status).toBe('requested');
    // A new key cannot pay the same money again.
    await expect(
      ctx.svc.createRefund(owner, 'sess-1', {
        amountMinor: 10000,
        idempotencyKey: 'refund-key-2',
      }),
    ).rejects.toThrow(/أكبر من المدفوع/);
    fail = false;
    const row = await ctx.svc.createRefund(owner, 'sess-1', {
      amountMinor: 10000,
      idempotencyKey: 'refund-key-1',
    });
    expect(row.status).toBe('pending');
    expect(ctx.repos.CardGatewayRefund.rows).toHaveLength(1);
  });

  it('live sibling at a different amount blocks a second payable page', async () => {
    const ctx = cardSvc({
      sessions: [
        {
          id: 'sess-old',
          userId: 'cust-1',
          purpose: 'order',
          referenceId: 'order-1',
          amountMinor: 5000,
          currency: 'EGP',
          status: 'pending',
          provider: 'kashier',
          providerSessionId: 'prov-old',
          hostedCheckoutUrl: 'https://gateway.example.test/pay/old',
          expiresAt: new Date(Date.now() - 1000),
          refundedMinor: 0,
          disputedMinor: 0,
          settlementStatus: 'pending',
          metadata: { vendorId: 'v1', stage: 'initial' },
          idempotencyKey: 'old-key-123',
          requestHash: 'x',
        },
      ],
    });
    ctx.raw.resolveDue = () =>
      Promise.resolve({
        amountMinor: 10000,
        meta: { vendorId: 'v1', stage: 'initial' },
      });
    ctx.raw.sanitizeMetadata = () => ({});
    ctx.raw.injectedAdapter = {
      provider: 'kashier',
      createHostedCheckout: () =>
        Promise.resolve({
          providerSessionId: 'prov-new',
          hostedCheckoutUrl: 'https://gateway.example.test/pay/new',
        }),
      getPaymentStatus: () => Promise.resolve({ status: 'pending' }),
    };
    const dto = {
      purpose: 'order',
      referenceId: 'order-1',
      currency: 'EGP',
      successUrl: 'https://app.example.test/ok',
      cancelUrl: 'https://app.example.test/cancel',
      idempotencyKey: 'new-key-12345',
    } as never;
    await expect(
      ctx.svc.createCheckout({ id: 'cust-1' } as never, dto),
    ).rejects.toThrow(/صفحة دفع سابقة/);
    // Gateway confirms the old page expired: replacement mints.
    ctx.raw.injectedAdapter = {
      provider: 'kashier',
      createHostedCheckout: () =>
        Promise.resolve({
          providerSessionId: 'prov-new',
          hostedCheckoutUrl: 'https://gateway.example.test/pay/new',
        }),
      getPaymentStatus: () => Promise.resolve({ status: 'expired' }),
    };
    const view = (await ctx.svc.createCheckout(
      { id: 'cust-1' } as never,
      dto,
    )) as Row;
    expect(view.providerSessionId ?? view.id).toBeTruthy();
    expect(ctx.sessions.rows.find((r) => r.id === 'sess-old')?.status).toBe(
      'expired',
    );
  });

  it('P2-7: reconciliation reports truncation instead of cutting silently', async () => {
    const ctx = cardSvc({
      sessions: [
        {
          id: 'sess-x',
          status: 'paid',
          amountMinor: 100,
          refundedMinor: 0,
          paidAt: new Date(),
          settlementStatus: 'exception',
          purpose: 'order',
          createdAt: new Date(),
        },
      ],
    });
    ctx.sessions.count = () => Promise.resolve(5000);
    const out = (await ctx.svc.reconciliation({
      id: 'owner-1',
      sid: 's1',
    } as never)) as Row;
    const window = out.window as Row;
    expect(window.truncated).toBe(true);
    expect((window.counts as Row).sessions).toBe(5000);
    expect(
      ((out.exceptions as Row).paidNotSettled as string[]).includes('sess-x'),
    ).toBe(true);
  });
});

// ---- settlements harness ----
const VID = '22222222-2222-4222-8222-222222222222';
const UID = '33333333-3333-4333-8333-333333333333';
const OID = '11111111-1111-4111-8111-111111111111';
process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';

function settlementSvc(seed: Record<string, Row[]> = {}) {
  const store = new Map<string, Row[]>();
  const rowsOf = (name: string) => {
    if (!store.has(name)) store.set(name, [...(seed[name] ?? [])]);
    return store.get(name)!;
  };
  const repoFor = (entity: { name: string }) => {
    const repo = fakeRepo(rowsOf(entity.name));
    // fakeRepo closes over the array; keep store in sync by sharing it.
    return repo;
  };
  const tx = {
    query: () => Promise.resolve([]),
    getRepository: repoFor,
  };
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
const admin = { id: UID, role: 'admin' } as never;
const period = {
  vendorId: VID,
  periodStart: '2026-12-01',
  periodEnd: '2026-12-31',
};

describe('adv3 P0-2/P1-3/P2-1/P2-2 settlements', () => {
  it('pending card refund reserves against payout', async () => {
    const { svc } = settlementSvc({
      Order: [cardOrder()],
      CardGatewayCheckoutSession: [
        {
          id: 'cs-1',
          purpose: 'order',
          referenceId: OID,
          amountMinor: 10000,
          settlementStatus: 'settled',
        },
      ],
      CardGatewayRefund: [
        {
          id: 'cr-1',
          checkoutSessionId: 'cs-1',
          amountMinor: 10000,
          status: 'pending',
        },
      ],
    });
    await expect(svc.create(admin, { ...period })).rejects.toThrow(
      /محصّل لدى المنصة/,
    );
  });

  it('open dispute reserves; partial reserve reduces net', async () => {
    const { svc } = settlementSvc({
      Order: [cardOrder()],
      CardGatewayCheckoutSession: [
        {
          id: 'cs-1',
          purpose: 'order',
          referenceId: OID,
          amountMinor: 10000,
          settlementStatus: 'settled',
        },
      ],
      CardGatewayDispute: [
        {
          id: 'd-1',
          checkoutSessionId: 'cs-1',
          amountMinor: 4000,
          status: 'open',
        },
      ],
    });
    const created = (await svc.create(admin, { ...period })) as Row;
    expect(created.net).toBe(60);
  });

  it('refund settled after periodEnd changes fingerprint at mark-paid', async () => {
    const seed: Record<string, Row[]> = {
      Order: [cardOrder()],
      RefundRequest: [],
    };
    const { svc, rowsOf } = settlementSvc(seed);
    const created = (await svc.create(admin, { ...period })) as Row;
    expect(created.net).toBe(100);
    rowsOf('RefundRequest').push({
      id: 'rr-1',
      vendorId: VID,
      kind: 'order',
      orderId: OID,
      status: 'settled_customer',
      originalMethod: 'card_gateway',
      originalReference: 'card-session:cs-1:event:e1',
      amount: 100,
      createdAt: new Date('2027-01-05T10:00:00Z'), // after periodEnd
    });
    await expect(svc.markPaid(String(created.id), admin)).rejects.toMatchObject(
      { status: 409 },
    );
  });

  it('card balance on an InstaPay-deposit order is held; undelivered is not', async () => {
    const order = cardOrder({
      paymentMethod: 'instapay',
      paymentModeSnapshot: 'split_online',
      amountDueNow: 50,
      balanceDue: 150,
      total: 200,
      subtotal: 200,
      balancePaidAt: new Date('2026-12-11T10:00:00Z'),
    });
    const { svc } = settlementSvc({
      Order: [order],
      CardGatewayCheckoutSession: [
        {
          id: 'cs-1',
          purpose: 'order',
          referenceId: OID,
          amountMinor: 15000,
          settlementStatus: 'settled',
          metadata: { stage: 'balance' },
        },
      ],
    });
    const created = (await svc.create(admin, { ...period })) as Row;
    expect(created.net).toBe(150);

    const early = settlementSvc({
      Order: [cardOrder({ status: 'confirmed' })],
    });
    await expect(early.svc.create(admin, { ...period })).rejects.toThrow(
      /محصّل لدى المنصة/,
    );
  });

  it('period cutoff uses paidAt, not createdAt', async () => {
    const { svc } = settlementSvc({
      Order: [
        cardOrder({
          createdAt: new Date('2026-12-31T10:00:00Z'),
          paidAt: new Date('2027-01-02T10:00:00Z'),
        }),
      ],
    });
    await expect(svc.create(admin, { ...period })).rejects.toThrow(
      /محصّل لدى المنصة/,
    );
  });

  it('v1 review does not reserve; v1 paid deducts on a declared line', async () => {
    const { svc, rowsOf } = settlementSvc({
      Order: [cardOrder({ total: 200, subtotal: 200 })],
      Settlement: [
        {
          id: 'v1-review',
          vendorId: VID,
          period: '2026-10',
          periodStart: '2026-10-01',
          periodEnd: '2026-10-31',
          net: 500,
          status: 'review',
          fingerprint: null,
          calcVersion: 1,
        },
        {
          id: 'v1-paid',
          vendorId: VID,
          period: '2026-09',
          periodStart: '2026-09-01',
          periodEnd: '2026-09-30',
          net: 50,
          status: 'paid',
          fingerprint: null,
          calcVersion: 1,
        },
      ],
    });
    const created = (await svc.create(admin, { ...period })) as Row;
    expect(created.net).toBe(150);
    const lines = rowsOf('SettlementLine');
    expect(
      lines.some((l) => l.kind === 'prior_paid_settlement_legacy_v1'),
    ).toBe(true);
    expect(lines.some((l) => l.kind === 'review_reserved')).toBe(false);
  });
});

describe('adv3 P0-3 cancel x pending card refund', () => {
  it('auto-approved cancel credits only above the card reserve', async () => {
    const svc = Object.create(CommerceService.prototype) as Record<
      string,
      unknown
    >;
    const credited: number[] = [];
    Object.assign(svc, {
      merchantNameOf: () => Promise.resolve('نشاط'),
      creditWalletForApproved: (r: Row) => {
        credited.push(Number(r.amount));
        return Promise.resolve(undefined);
      },
    });
    const sessions = [{ id: 'cs-1', purpose: 'order', referenceId: 'order-1' }];
    const cardRefunds = [
      {
        id: 'cr-1',
        checkoutSessionId: 'cs-1',
        amountMinor: 15000,
        status: 'pending',
      },
    ];
    const saved: Row[] = [];
    const em = {
      query: () => Promise.resolve([]),
      findOne: (entity: { name: string }) =>
        Promise.resolve(
          entity.name === 'Order'
            ? { id: 'order-1', orderNumber: '1', total: 200 }
            : null,
        ),
      find: (entity: { name: string }) =>
        Promise.resolve(
          entity.name === 'CardGatewayCheckoutSession'
            ? sessions
            : entity.name === 'CardGatewayRefund'
              ? cardRefunds
              : [],
        ),
      create: (_e: unknown, x: Row) => ({ ...x }),
      save: (_e: unknown, x: Row) => {
        if (!x.id) x.id = `rr-${saved.length + 1}`;
        saved.push(x);
        return Promise.resolve(x);
      },
    };
    const commerce = svc as unknown as {
      createCancelRefundTx: (em: unknown, i: Row) => Promise<{ request: Row }>;
    };
    const { request } = await commerce.createCancelRefundTx(em, {
      userId: 'cust-1',
      vendorId: 'v1',
      kind: 'order',
      orderId: 'order-1',
      comp: {
        amount: 200,
        rule: 'vendor_cancel',
        ruleLabelAr: 'إلغاء',
        deliveryFeeIncluded: false,
      },
      actorId: 'vend-1',
      autoApprove: true,
    });
    // 200 entitlement - 150 card in flight = 50 wallet, never 200+150.
    expect(Number(request.amount)).toBe(50);
    expect(credited).toEqual([50]);
  });
});

describe('adv3 P1-4/P2-3 people subscription reversal + manual guard', () => {
  function peopleSvc() {
    const svc = Object.create(PeopleService.prototype) as Record<
      string,
      unknown
    >;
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

  it('full card refund shrinks coverage, writes negative ledger, marker blocks retry', async () => {
    const { svc, payments, subs } = peopleSvc();
    await svc.reverseCardGatewayReceiptRefund('sub-1', 100, {
      marker: 'card-session:cs-1:event:e1',
      full: true,
    });
    expect(payments.rows.some((r) => Number(r.amount) === -100)).toBe(true);
    expect(String(subs.rows[0].endsAt) < '2026-12-31').toBe(true);
    const before = payments.rows.length;
    await svc.reverseCardGatewayReceiptRefund('sub-1', 100, {
      marker: 'card-session:cs-1:event:e1',
      full: true,
    });
    expect(payments.rows.length).toBe(before);
  });

  it('manual recording without a key conflicts on identical repeat (adv4 P2-4)', async () => {
    const { raw, audit } = peopleSvc();
    audit.rows.push({
      id: 'a1',
      action: 'subscription.paid',
      resourceId: '11111111-1111-4111-8111-111111111111',
      actorId: 'owner-1',
      details: { vendorId: 'v1', method: 'cash', receiptNumber: '' },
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
    const subId = '11111111-1111-4111-8111-111111111111';
    (raw.subs as ReturnType<typeof fakeRepo>).rows[0].id = subId;
    await expect(
      people.recordSubscriptionPaymentLocked(
        subId,
        { id: 'owner-1' },
        { method: 'cash' },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(finalized).toBe(0);
  });
});
