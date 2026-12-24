// Settlement catch fail-closed (2026-12-23): a failure fetching
// card sessions / in-flight refunds / open disputes must abort
// the payout calculation, never fall back to paying the full
// paidOnline cap or skipping deductions. Synthetic fakes only.
import { SettlementsService } from './settlements/settlements.module';

type Row = Record<string, unknown>;
const order: Row = {
  id: 'o1',
  vendorId: 'v1',
  status: 'delivered',
  paymentMethod: 'card_gateway',
  paymentStatus: 'paid',
  total: 500,
  subtotal: 500,
  deliveryFee: 0,
  cashOnDeliveryFee: 0,
  walletCreditApplied: 0,
  paidAt: new Date(),
  createdAt: new Date(),
};
const settled = (amountMinor: number): Row => ({
  id: 's1',
  purpose: 'order',
  referenceId: 'o1',
  settlementStatus: 'settled',
  amountMinor,
  paidAt: new Date(),
  settledAt: new Date(),
  createdAt: new Date(),
});

function calc(opts: {
  sessions?: Row[] | Error;
  refunds?: Row[] | Error;
  disputes?: Row[] | Error;
}) {
  const repo = (rows: Row[] | Error | undefined) => ({
    find: () =>
      rows instanceof Error
        ? Promise.reject(rows)
        : Promise.resolve(rows ?? []),
  });
  const byName: Record<string, Row[] | Error | undefined> = {
    Order: [order],
    Booking: [],
    RefundRequest: [],
    Settlement: [],
    CardGatewayCheckoutSession: opts.sessions,
    CardGatewayRefund: opts.refunds,
    CardGatewayDispute: opts.disputes,
  };
  const tx = {
    query: () => Promise.resolve([]),
    getRepository: (e: { name: string }) => repo(byName[e.name]),
  };
  const svc = Object.create(SettlementsService.prototype) as {
    computeSettlement: (
      tx: unknown,
      vendor: Row,
      a: null,
      b: null,
    ) => Promise<{ net: number }>;
  };
  return svc.computeSettlement(tx, { id: 'v1' }, null, null);
}

describe('settlement card-fetch failures fail closed', () => {
  it('session fetch error rejects instead of paying full paidOnline', async () => {
    await expect(
      calc({ sessions: new Error('session fetch boom') }),
    ).rejects.toThrow('session fetch boom');
  });

  it('in-flight refund fetch error rejects (disputes not skipped silently)', async () => {
    await expect(
      calc({
        sessions: [settled(50000)],
        refunds: new Error('refund fetch boom'),
      }),
    ).rejects.toThrow('refund fetch boom');
  });

  it('dispute fetch error rejects after a refund deduction was read', async () => {
    await expect(
      calc({
        sessions: [settled(50000)],
        refunds: [{ id: 'r1', checkoutSessionId: 's1', amountMinor: 10000 }],
        disputes: new Error('dispute fetch boom'),
      }),
    ).rejects.toThrow('dispute fetch boom');
  });

  it('partial row-processing error rejects (no capped payout with skipped in-flight)', async () => {
    const bad: Row = { id: 's2', referenceId: 'o1' };
    Object.defineProperty(bad, 'purpose', {
      get() {
        throw new Error('row boom');
      },
    });
    await expect(
      calc({
        sessions: [settled(50000), bad],
        refunds: [{ id: 'r1', checkoutSessionId: 's1', amountMinor: 10000 }],
      }),
    ).rejects.toThrow('row boom');
  });

  it('healthy: settled 500 minus in-flight 100 nets 400', async () => {
    const r = await calc({
      sessions: [settled(50000)],
      refunds: [{ id: 'r1', checkoutSessionId: 's1', amountMinor: 10000 }],
      disputes: [],
    });
    expect(r.net).toBe(400);
  });

  it('healthy legacy: no sessions still pays paidOnline 500', async () => {
    const r = await calc({ sessions: [] });
    expect(r.net).toBe(500);
  });

  it('healthy: settled cap 100 limits payout', async () => {
    const r = await calc({
      sessions: [settled(10000)],
      refunds: [],
      disputes: [],
    });
    expect(r.net).toBe(100);
  });
});
