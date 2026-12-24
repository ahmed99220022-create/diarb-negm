// ADV8 bookings/catalog/delivery fix (2026-12-22): new P1=4, P2=9.
// Source-contract tests for the DB-bound paths (same style as
// bookings7-adv7.spec.ts). Race closure is NOT proven by this
// file — live PG race proof is separate evidence; NOT RUN is
// never counted as success (Hassan closure standard).
import * as fs from 'fs';
import * as path from 'path';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');
const catalog = () => read('catalog/catalog.module.ts');
const people = () => read('people/people.module.ts');
const seg = (s: string, marker: string, len = 14000) => {
  const i = s.indexOf(marker);
  expect(i).toBeGreaterThanOrEqual(0);
  return s.slice(i, i + len);
};

describe('ADV8 P1-1 refundOrder is not a fourth cancel door', () => {
  it('member-order + delivery locks, stage guard, in-tx detach', () => {
    const s = seg(commerce(), 'async refundOrder(', 22000);
    expect(s).toContain('refundHintMembers');
    expect(s).toContain('lockOrdersSortedTx');
    expect(s).toContain('lockDeliveriesForOrderTx');
    expect(s).toContain('assertDeliveryMembershipLocked');
    expect(s).toContain("['picked_up', 'on_way', 'delivered']");
    expect(s).toContain(
      'الاسترداد الكلي اللي بيلغي الطلب ممنوع بعد استلام المندوب',
    );
    expect(s).toContain('detachFromGroupDeliveryTx');
    expect(s).toContain('notifyDetachedCourier');
  });
});

describe('ADV8 P1-2 one freed seat, one offer', () => {
  it('coordinated helper: emergency first, general only if none', () => {
    const s = commerce();
    const h = seg(s, 'offerFreedBookingCoordinated', 3000);
    expect(h).toContain('if (emergency) return true;');
    expect(s).toContain('offerFreedSlotCoordinated');
    // no door fires both offers unconditionally anymore
    expect(s).not.toContain(
      'await this.offerFreedSlotToWaitlist(b);\n      await this.offerFreedSlotToGeneralWaitlist(b);',
    );
    expect(s).not.toContain(
      'await this.offerFreedSlotToWaitlist(b).catch(() => undefined);\n      await this.offerFreedSlotToGeneralWaitlist(b)',
    );
  });
  it('general offer re-proves capacity incl. emergency holds', () => {
    const s = seg(
      commerce(),
      'private async offerFreedSlotToGeneralWaitlist',
      9000,
    );
    expect(s).toContain('lockAdvisoryKeys');
    expect(s).toContain('recoverySlotFree');
    expect(s).toContain('generalServiceSlotFreeTx');
  });
  it('recoverySlotFree counts general holds on the resource', () => {
    const s = seg(commerce(), 'private async recoverySlotFree', 5000);
    expect(s).toContain('generalWaitlistHoldIntervals');
    expect(s).toContain('h.resourceId === r.id');
  });
});

describe('ADV8 P1-3/P2-3 edit-order stock aggregate + size union', () => {
  it('one net delta per product, checked once, applied once', () => {
    const s = seg(commerce(), 'private async editOrderLocked', 26000);
    expect(s).toContain('netDeltaByProduct');
    expect(s).toContain('lockedProducts');
    expect(s).not.toContain('if (delta > 0 && p.stock < delta)');
  });
  it('size check uses sizes ∪ sizePrices like create', () => {
    const s = seg(commerce(), 'private async editOrderLocked', 26000);
    expect(s).toContain('ADV8 P2-3');
    expect(s).toContain('p.sizePrices.map((x) => x.size)');
  });
});

describe('ADV8 P1-4 createDeliveryForOrder life check', () => {
  it('fresh re-read + order-row lock on join and create', () => {
    const s = seg(commerce(), 'private async createDeliveryForOrder', 18000);
    expect(s).toContain('ADV8 P1-4');
    expect(s).toContain("fresh.status === 'cancelled'");
    expect(s).toContain("return 'dead' as const");
    expect(s).toContain('lockedOrder.status');
  });
});

describe('ADV8 P2-1/P2-6 waitlist hold scope + scan caps', () => {
  it('claim stamps offered resource/product onto the hold', () => {
    const s = seg(
      commerce(),
      'private async offerFreedSlotToGeneralWaitlist',
      9000,
    );
    expect(s).toContain('resourceId: w.resourceId ?? slot.resourceId ?? null');
    expect(s).toContain('productId: w.productId ?? slot.productId ?? null');
  });
  it('no silent 50/100 caps', () => {
    const s = commerce();
    const offer = seg(s, 'private async offerFreedSlotToGeneralWaitlist', 9000);
    expect(offer).toContain('const BATCH = 200;');
    expect(offer).not.toContain('take: 50');
    const holds = seg(s, 'private async generalWaitlistHoldIntervals', 3000);
    expect(holds).not.toContain('take: 100');
    expect(holds).toContain('productId: w.productId ?? null');
  });
  it('plain-service capacity is product-scoped', () => {
    const s = commerce();
    expect(s).toContain('ADV8 P2-1: plain service capacity is the PRODUCT');
    expect(s).toContain('ADV8 P2-1: plain-service reschedule capacity');
  });
});

describe('ADV8 P2-2 refundBooking frees the seat properly', () => {
  it('sync + emergency closure in tx, coordinated offer after', () => {
    const s = seg(commerce(), 'async refundBooking(', 24000);
    expect(s).toContain('refundFreedBooking');
    expect(s).toContain('syncServiceRequestOnBookingCancel(b.id, em)');
    expect(s).toContain("recState.choice = 'cancel_refund'");
    expect(s).toContain('offerFreedBookingCoordinated(refundFreedBooking)');
  });
});

describe('ADV8 P2-4/P2-5 catalog product delete/update races', () => {
  it('deleteProduct: product lock + recount + waitlist cleanup in tx', () => {
    const s = seg(catalog(), 'async deleteProduct(', 9000);
    expect(s).toContain('ADV8 P2-4');
    expect(s).toContain("lock: { mode: 'pessimistic_write' }");
    expect(s).toContain('BookingWaitlist');
    expect(s).toContain('اتلغى انتظارك لموعد');
  });
  it('updateProduct: only sent fields written, re-derived on locked row', () => {
    const s = seg(catalog(), 'async updateProduct(', 26000);
    expect(s).toContain('ADV8 P2-5');
    expect(s).toContain('if (rest.nameAr === undefined) delete patch.nameAr;');
    expect(s).toContain('if (rest.price === undefined) delete patch.price;');
    expect(s).toContain('lockedContractErr');
  });
  it('service booking + waitlist join lock the product/resource row', () => {
    const s = commerce();
    expect(s).toContain('ADV8 P2-4: lock the service product row');
    expect(s).toContain(
      'ADV8 P2-4/P2-8: lock the target resource/product rows',
    );
  });
});

describe('ADV8 P2-7 reminder stamps reset on every move', () => {
  it('regroup + emergency choice + payment stamp', () => {
    const s = commerce();
    expect(s).toContain('ADV8 P2-7 + stage5 audit P2 union: a regrouped');
    expect(s).toContain('ADV8 P2-7 + stage5 audit P2: emergency-choice move');
    expect(s).toContain('b.paymentReminderSentAt = null;');
  });
});

describe('ADV8 P2-8 resource delete/deactivate orphans', () => {
  it('deleteResource cancels + notifies waitlist rows', () => {
    const s = seg(commerce(), 'async deleteResource(', 9000);
    expect(s).toContain('cancelledWaitlist');
    expect(s).toContain('اتلغى انتظارك لموعد');
  });
  it('updateResource refuses deactivation under live bookings/pool', () => {
    const s = seg(commerce(), 'async updateResource(', 30000);
    expect(s).toContain('ADV8 P2-8');
    expect(s).toContain('ألغِها أو انقلها الأول قبل تعطيله');
    expect(s).toContain('deactivatedWaitlist');
  });
});

describe('ADV8 P2-9 courier status/delete race with accept', () => {
  it('both under courier row lock with live-job re-check', () => {
    const s = people();
    const status = seg(s, 'async setCourierStatus(', 7000);
    expect(status).toContain('ADV8 P2-9');
    expect(status).toContain('courierAssignedAt: null');
    const del = seg(s, 'async deleteCourier(', 9000);
    expect(del).toContain('ADV8 P2-9');
    expect(del).toContain('courierAssignedAt: null');
  });
});

describe('D24-10 package-claim race (shape-independent claim)', () => {
  it('claim key inserted after session 0, amount=sessions, conflict 409', () => {
    const s = commerce();
    expect(s).toContain('export function packageClaimIdempotencyKey');
    expect(s).toContain('packageClaimIdempotencyKey(pkgIdemKey)');
    expect(s).toContain('amount: sessions');
    expect(s).toContain('Number(claim.amount) !== sessions');
    // claim precedes createdSessions.push(one) in the package loop
    const claimAt = s.indexOf('atomic shape claim BEFORE extra sessions');
    const pushAt = s.indexOf('createdSessions.push(one);', claimAt);
    expect(claimAt).toBeGreaterThan(-1);
    expect(pushAt).toBeGreaterThan(claimAt);
  });
});
