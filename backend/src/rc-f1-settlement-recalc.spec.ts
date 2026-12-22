// RC-F1 — settlement amounts are recomputed by the server, never
// trusted from the client. RED first: on 79f5b62c create() stored the
// client-sent sales/refundsAmt/net verbatim (a fake net of 99999 was
// accepted for a vendor whose real balance is 800). These specs pin
// the approved minimal-safe design: canonical recalculation
// (orderMoney/bookingMoney paid − approved refunds − commission owed
// from PeopleService.subscriptionSummary − prior paid settlements −
// review-reserved), signed settlement_lines, SHA-256 fingerprint
// re-verified at mark-paid, period overlap 409s, atomic audit.
import { SettlementsService } from './settlements/settlements.module';
import { User } from './entities';

const VID = '22222222-2222-4222-8222-222222222222';
const UID = '33333333-3333-4333-8333-333333333333';
const OID = '11111111-1111-4111-8111-111111111111';
const BID = '44444444-4444-4444-8444-444444444444';
const RID = '55555555-5555-4555-8555-555555555555';
const admin = { id: UID, role: 'admin' } as never;
// Platform-owner identity is email-bound; the fake owner row
// carries this address (four-eyes exemption is owner-only).
process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';

type Row = Record<string, unknown>;

function build(
  seed: Record<string, Row[]> = {},
  commission = { accrued: 130, paid: 30 },
) {
  const store = new Map<string, Row[]>();
  let seq = 0;
  const rowsOf = (name: string) => {
    if (!store.has(name)) store.set(name, [...(seed[name] ?? [])]);
    return store.get(name)!;
  };
  const match = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const repoFor = (entity: { name: string }) => ({
    find: (opts: { where?: Row } = {}) =>
      Promise.resolve(rowsOf(entity.name).filter((r) => match(r, opts.where))),
    findOne: (opts: { where?: Row } = {}) => {
      if (entity === (User as never))
        return Promise.resolve({
          id: UID,
          role: 'admin',
          status: 'active',
          accountStatus: 'active',
          fullName: 'مالك',
          email: 'owner@example.test',
          customRoleId: null,
          scopeVendorId: null,
        });
      return Promise.resolve(
        rowsOf(entity.name).find((r) => match(r, opts.where)) ?? null,
      );
    },
    create: (x: Row) => x,
    save: (x: Row | Row[]) => {
      const saveOne = (r: Row) => {
        if (!r.id)
          r.id = `66666666-6666-4666-8666-${String(++seq).padStart(12, '0')}`;
        r.createdAt = r.createdAt ?? new Date();
        r.updatedAt = new Date();
        const rows = rowsOf(entity.name);
        const i = rows.findIndex((y) => y.id === r.id);
        if (i >= 0) rows[i] = r;
        else rows.push(r);
        return r;
      };
      return Promise.resolve(Array.isArray(x) ? x.map(saveOne) : saveOne(x));
    },
    update: (criteria: Row, partial: Row) => {
      let affected = 0;
      for (const r of rowsOf(entity.name))
        if (match(r, criteria)) {
          Object.assign(r, partial);
          affected++;
        }
      return Promise.resolve({ affected });
    },
    delete: (criteria: Row) => {
      const rows = rowsOf(entity.name);
      const kept = rows.filter((r) => !match(r, criteria));
      store.set(entity.name, kept);
      return Promise.resolve({ affected: rows.length - kept.length });
    },
    count: () => Promise.resolve(rowsOf(entity.name).length),
  });
  const tx = {
    query: () => Promise.resolve([]),
    getRepository: repoFor,
    find: (e: { name: string }, o?: { where?: Row }) => repoFor(e).find(o),
    findOne: (e: { name: string }, o?: { where?: Row }) =>
      repoFor(e).findOne(o),
    create: (_e: unknown, x: Row) => x,
    save: (e: { name: string } | Row, x?: Row) =>
      x ? repoFor(e as { name: string }).save(x) : Promise.resolve(e),
    update: (e: { name: string }, c: Row, p: Row) => repoFor(e).update(c, p),
    delete: (e: { name: string }, c: Row) => repoFor(e).delete(c),
  };
  const svc = Object.create(SettlementsService.prototype) as Record<
    string,
    unknown
  > & {
    create: (u: never, dto: Row) => Promise<Row>;
    markPaid: (id: string, u: never) => Promise<Row>;
    deleteSettlement: (id: string, u: never) => Promise<Row>;
  };
  Object.assign(svc, {
    settlements: repoFor({ name: 'Settlement' }),
    vendors: {
      findOne: () =>
        Promise.resolve({
          id: VID,
          ownerId: 'owner-9',
          nameAr: 'نشاط',
          categoryId: 'c1',
        }),
    },
    users: { findOne: () => Promise.resolve({ id: UID, fullName: 'مالك' }) },
    audit: repoFor({ name: 'AuditLog' }),
    notifications: repoFor({ name: 'Notification' }),
    push: { sendToUser: () => Promise.resolve(undefined) },
    notifyVendorOwner: () => Promise.resolve(undefined),
    people: {
      subscriptionSummary: () =>
        Promise.resolve({
          commissionAccrued: commission.accrued,
          commissionPaid: commission.paid,
          commissionOwed: Math.max(0, commission.accrued - commission.paid),
        }),
    },
    ds: {
      getRepository: repoFor,
      transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  });
  return { svc, store, rowsOf };
}

const orderRow = (): Row => ({
  id: OID,
  vendorId: VID,
  status: 'delivered',
  paymentMethod: 'card_gateway',
  paymentStatus: 'paid',
  total: 1000,
  subtotal: 1000,
  cashOnDeliveryFee: 0,
  deliveryFee: 0,
  createdAt: new Date('2026-12-10T10:00:00Z'),
});
const bookingRow = (): Row => ({
  id: BID,
  vendorId: VID,
  status: 'completed',
  paymentMethod: 'card_gateway',
  paymentStatus: 'paid',
  totalPrice: 500,
  paidAmount: 500,
  paidOnlineAmount: 500,
  paidCashAmount: 0,
  createdAt: new Date('2026-12-11T10:00:00Z'),
});
const refundRow = (): Row => ({
  id: RID,
  vendorId: VID,
  kind: 'order',
  orderId: OID,
  status: 'approved',
  amount: 200,
  originalTotal: 1000,
  createdAt: new Date('2026-12-12T10:00:00Z'),
});

describe('RC-F1 settlement server recalculation', () => {
  it('ignores fake client amounts and stores the recomputed net + signed lines', async () => {
    const { svc, rowsOf } = build({
      Order: [orderRow()],
      Booking: [bookingRow()],
      RefundRequest: [refundRow()],
      Settlement: [
        {
          id: 'prior-paid',
          vendorId: VID,
          period: '2026-11-01..2026-11-30',
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
          net: 300,
          status: 'paid',
          fingerprint: 'a'.repeat(64),
          calcVersion: 2,
        },
        {
          id: 'prior-review',
          vendorId: VID,
          period: '2026-10-01..2026-10-31',
          periodStart: '2026-10-01',
          periodEnd: '2026-10-31',
          net: 100,
          status: 'review',
          fingerprint: 'b'.repeat(64),
          calcVersion: 2,
        },
      ],
    });
    const created = await svc.create(admin, {
      vendorId: VID,
      period: '2026-12',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      sales: 99999,
      refundsAmt: 0,
      net: 99999,
    });
    // Calc v2 (money-adversarial 2026-12-21; adv2 P1): 1500
    // platform-held (card) − 300 prior paid − 100 review reserved
    // = 1100. The 200 approved WALLET refund does NOT reduce the
    // payout — it is the vendor's own debt to the customer, and
    // deducting it here charged him twice. Commission owed 100 is informational
    // only (still payable via dues, never netted). Client 99999
    // must not survive.
    expect(created).toMatchObject({
      sales: 1500,
      refundsAmt: 200,
      commissionAmt: 100,
      net: 1100,
      period: '2026-12',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      calcVersion: 2,
    });
    expect(String(created.fingerprint)).toMatch(/^[0-9a-f]{64}$/);
    const lines = rowsOf('SettlementLine').filter(
      (l) => l.settlementId === created.id,
    );
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(
      Math.round(lines.reduce((a, l) => a + Number(l.amount), 0) * 100) / 100,
    ).toBe(1100);
    expect(
      rowsOf('AuditLog').some((a) => a.action === 'settlement.created'),
    ).toBe(true);
  });

  it('rejects when the computed net is not positive, whatever the client claims', async () => {
    const { svc } = build({
      Order: [],
      Booking: [],
      RefundRequest: [],
      Settlement: [],
    });
    await expect(
      svc.create(admin, {
        vendorId: VID,
        period: '2026-12',
        sales: 5000,
        net: 5000,
      }),
    ).rejects.toThrow(/محصّل لدى المنصة/);
  });

  it('duplicate create after a review reserve is 409, not net-zero 400', async () => {
    // The review row reserves the whole platform-held amount, so
    // the duplicate recomputes net 0. The honest answer is the
    // existing settlement (409) — concurrent losers and sequential
    // retries alike — never "nothing collected" (400).
    const { svc } = build(
      { Order: [orderRow()], Booking: [], RefundRequest: [], Settlement: [] },
      { accrued: 0, paid: 0 },
    );
    const created = await svc.create(admin, {
      vendorId: VID,
      period: '2026-12',
    });
    expect(created).toMatchObject({ net: 1000, status: 'review' });
    await expect(
      svc.create(admin, { vendorId: VID, period: '2026-12' }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      svc.create(admin, { vendorId: VID, period: '2026-12' }),
    ).rejects.toThrow(/قيد المراجعة بالفعل/);
  });

  it('blocks overlapping paid/review periods and legacy undated review with 409', async () => {
    const overlap = build({
      Order: [orderRow()],
      Settlement: [
        {
          id: 'x1',
          vendorId: VID,
          period: '2026-12-15..2027-01-15',
          periodStart: '2026-12-15',
          periodEnd: '2027-01-15',
          net: 10,
          status: 'paid',
        },
      ],
    });
    await expect(
      overlap.svc.create(admin, {
        vendorId: VID,
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      }),
    ).rejects.toMatchObject({ status: 409 });

    const legacy = build({
      Order: [orderRow()],
      Settlement: [
        {
          id: 'x2',
          vendorId: VID,
          period: 'الشهر الحالي',
          net: 10,
          status: 'review',
        },
      ],
    });
    await expect(
      legacy.svc.create(admin, {
        vendorId: VID,
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('mark-paid re-verifies the fingerprint: changed source 409s, unchanged pays', async () => {
    const order = orderRow();
    const { svc, rowsOf } = build(
      { Order: [order], Booking: [], RefundRequest: [], Settlement: [] },
      { accrued: 0, paid: 0 },
    );
    const created = await svc.create(admin, {
      vendorId: VID,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });
    expect(created.net).toBe(1000);
    order.total = 1200;
    order.subtotal = 1200;
    await expect(svc.markPaid(String(created.id), admin)).rejects.toMatchObject(
      {
        status: 409,
      },
    );
    order.total = 1000;
    order.subtotal = 1000;
    const paid = await svc.markPaid(String(created.id), admin);
    expect(paid.status).toBe('paid');
    expect(
      rowsOf('AuditLog').some((a) => a.action === 'settlement.marked_paid'),
    ).toBe(true);
  });

  it('P0: vendor-collected sales are never paid out again (1000 sales, 100 commission owed)', async () => {
    const order = { ...orderRow(), paymentMethod: 'instapay' };
    const { svc, rowsOf } = build(
      { Order: [order], Booking: [], RefundRequest: [], Settlement: [] },
      { accrued: 100, paid: 0 },
    );
    // The vendor already collected the 1000 from the customer and
    // owes 100 commission via dues — a 900 payout would pay his
    // sales twice. No platform-held money = no settlement at all.
    await expect(
      svc.create(admin, {
        vendorId: VID,
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      }),
    ).rejects.toThrow(/محصّل لدى المنصة/);
    expect(rowsOf('Settlement')).toHaveLength(0);
    expect(rowsOf('SettlementLine')).toHaveLength(0);
  });

  it('delete of a review settlement removes its lines and audits atomically', async () => {
    const { svc, rowsOf } = build(
      { Order: [orderRow()], Booking: [], RefundRequest: [], Settlement: [] },
      { accrued: 0, paid: 0 },
    );
    const created = await svc.create(admin, {
      vendorId: VID,
      period: '2026-12',
    });
    expect(rowsOf('SettlementLine').length).toBeGreaterThan(0);
    await svc.deleteSettlement(String(created.id), admin);
    expect(rowsOf('Settlement')).toHaveLength(0);
    expect(rowsOf('SettlementLine')).toHaveLength(0);
    expect(
      rowsOf('AuditLog').some((a) => a.action === 'settlement.deleted'),
    ).toBe(true);
  });
  it('adv2 P0: split_cash held is the card deposit only, wallet credit excluded', async () => {
    const order = {
      ...orderRow(),
      status: 'delivered',
      total: 200,
      subtotal: 200,
      paymentModeSnapshot: 'split_cash',
      amountDueNow: 50,
      balanceDue: 150,
      walletCreditApplied: 20,
    };
    const { svc } = build(
      { Order: [order], Booking: [], RefundRequest: [], Settlement: [] },
      { accrued: 0, paid: 0 },
    );
    const created = await svc.create(admin, {
      vendorId: VID,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });
    // Deposit 50 by card minus 20 wallet credit = 30 held; the
    // 150 cash balance is already the vendor's.
    expect(created.net).toBe(30);
  });

  it('adv2 P0: older period after a later paid settlement does not pay twice', async () => {
    const { svc } = build(
      {
        Order: [orderRow()],
        Booking: [],
        RefundRequest: [],
        Settlement: [
          {
            id: 'feb-paid',
            vendorId: VID,
            period: '2027-02-01..2027-02-28',
            periodStart: '2027-02-01',
            periodEnd: '2027-02-28',
            net: 1000,
            status: 'paid',
            fingerprint: 'x'.repeat(64),
            calcVersion: 2,
          },
        ],
      },
      { accrued: 0, paid: 0 },
    );
    await expect(
      svc.create(admin, {
        vendorId: VID,
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      }),
    ).rejects.toThrow(/محصّل لدى المنصة/);
  });

  it('adv2 P0: legacy v1 review settlement never pays its stored net', async () => {
    const { svc } = build(
      {
        Order: [orderRow()],
        Booking: [],
        RefundRequest: [],
        Settlement: [
          {
            id: '77777777-7777-4777-8777-777777777777',
            vendorId: VID,
            period: '2026-11',
            net: 900,
            status: 'review',
            fingerprint: null,
            calcVersion: 1,
            createdBy: 'someone-else',
          },
        ],
      },
      { accrued: 0, paid: 0 },
    );
    await expect(
      svc.markPaid('77777777-7777-4777-8777-777777777777', admin),
    ).rejects.toMatchObject({
      status: 409,
    });
  });

  it('adv2 P1: card refund paid by platform deducts; wallet refund does not', async () => {
    const cardRefund = {
      ...refundRow(),
      status: 'settled_customer',
      originalMethod: 'card_gateway',
      originalReference: 'card-session:abc:event:e1',
    };
    const { svc } = build(
      {
        Order: [orderRow()],
        Booking: [],
        RefundRequest: [cardRefund],
        Settlement: [],
      },
      { accrued: 0, paid: 0 },
    );
    const created = await svc.create(admin, {
      vendorId: VID,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });
    expect(created.net).toBe(800);
  });

  it('adv2: cancelled card order held money is not paid to vendor', async () => {
    const order = { ...orderRow(), status: 'cancelled' };
    const { svc } = build(
      { Order: [order], Booking: [], RefundRequest: [], Settlement: [] },
      { accrued: 0, paid: 0 },
    );
    await expect(
      svc.create(admin, {
        vendorId: VID,
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
      }),
    ).rejects.toThrow(/محصّل لدى المنصة/);
  });
});
