import * as fs from 'fs';
import * as path from 'path';
import {
  bookingRefundAppointmentAt,
  rescheduleExcessAmount,
} from './commerce/commerce.module';
import { normalizeSizePrices } from './catalog/catalog.module';

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');

describe('money-adv6 P0-1 customer day<->night cycle cannot mint wallet', () => {
  it('full cycle night->day->night->day: total refunds never exceed paid-total', () => {
    // Night field 200, paid in full (confirmed receipt).
    const paid = 200;
    const refunds: Array<{ amount: number; status: string }> = [];
    let walletCredited = 0;
    const move = (newTotal: number) => {
      const excess = rescheduleExcessAmount(paid, newTotal, refunds);
      if (excess > 0) {
        // Customer self-move: pending vendor review (not auto-approved);
        // pending still consumes the net cap.
        refunds.push({ amount: excess, status: 'pending' });
      }
      return excess;
    };
    expect(move(150)).toBe(50); // night -> day: 50 owed back
    expect(move(200)).toBe(0); // day -> night: no payment, no refund
    expect(move(150)).toBe(0); // night -> day again: NOT another 50
    expect(move(200)).toBe(0);
    expect(move(150)).toBe(0);
    // Even after the vendor approves the one real excess, further
    // cycles mint nothing.
    refunds[0].status = 'approved';
    walletCredited += refunds[0].amount;
    expect(move(150)).toBe(0);
    expect(walletCredited).toBe(50);
    expect(walletCredited).toBeLessThanOrEqual(paid - 150);
  });

  it('customer self-reschedule never auto-approves; excess is locked+net in tx', () => {
    const src = commerce();
    expect(src).toContain('!isOwnCustomer');
    expect(src).toContain('booking-excess:${updated.id}');
    expect(src).toContain('pg_advisory_xact_lock');
    const fn = src.slice(src.indexOf('private async refundBookingExcess'));
    expect(fn.slice(0, 4000)).toContain('createCancelRefundTx(tx,');
    expect(fn.slice(0, 4000)).toContain('rescheduleExcessAmount(');
  });
});

describe('money-adv6 P1-1 cancel bands anchor to original appointment', () => {
  it('earlier of original/current wins', () => {
    const moved = bookingRefundAppointmentAt({
      date: '2027-01-08',
      startTime: '10:00',
      originalAppointmentAt: new Date('2027-01-01T08:00:00.000Z'),
    });
    expect(moved.toISOString()).toBe('2027-01-01T08:00:00.000Z');
    const plain = bookingRefundAppointmentAt({
      date: '2027-01-08',
      startTime: '10:00',
      originalAppointmentAt: null,
    });
    expect(plain.getTime()).toBeGreaterThan(moved.getTime());
  });
  it('stamp only on customer self-move, under row lock', () => {
    const src = commerce();
    expect(src).toContain('stampOriginal: isOwnCustomer');
    expect(src).toContain('preview?.stampOriginal && !b.originalAppointmentAt');
    expect(src).toContain('bookingRefundAppointmentAt(b)');
  });
});

describe('money-adv6 P1-5/P1-6 salon snapshot + complete guard', () => {
  it('salon policy stamped at booking, read from snapshot only', () => {
    const src = commerce();
    expect(src).toContain("r.type === 'hall' || r.type === 'salon'");
    expect(src).toContain('isSalon && b.depositRefundPolicySnapshot');
    expect(src).not.toContain('isSalon && r?.depositRefundPolicy');
  });
  it('completeBooking refuses a pending receipt', () => {
    const src = commerce();
    const at = src.indexOf('async completeBooking(');
    expect(src.slice(at, at + 4000)).toContain("b.receiptStatus === 'pending'");
  });
});

describe('money-adv6 P2-1 size price scale', () => {
  it('0.004 is rejected, 10.25 accepted', () => {
    expect(() =>
      normalizeSizePrices([{ size: 'كبير', price: 0.004 }]),
    ).toThrow();
    expect(normalizeSizePrices([{ size: 'كبير', price: 10.25 }])).toEqual([
      { size: 'كبير', price: 10.25 },
    ]);
  });
});

describe('money-adv6 P2-2/P2-3/P2-8 source pins', () => {
  it('hall effective deposit checked on price-only PATCH', () => {
    expect(commerce()).toContain('const effectiveDeposit =');
  });
  it('lesson price multiplied by hours, quote never multiplied', () => {
    expect(commerce()).toContain(
      'Number(product.price) * (svcIsLesson ? svcHours : 1)',
    );
  });
  it('salon product attach reachable + honest price note', () => {
    const src = commerce();
    expect(src).toContain("['field', 'outings', 'salon', 'lesson']");
    expect(src).not.toContain('السعر ثابت زي ما اتحجز');
  });
  it('firstOrderOnly: cancelled-but-paid still counts', () => {
    const src = read('coupons/coupons.module.ts');
    expect(src).toContain('Money-adv6 P2-8');
    expect(src).toContain(
      `"paymentStatus" IN ('paid','partially_paid','refunded')`,
    );
  });
  it('migration registered in chain', () => {
    expect(read('../migrations/money-adv6-20261221.sql')).toContain(
      'originalAppointmentAt',
    );
    for (const f of ['run-all.sh', 'verify-chain.sh', 'README.md']) {
      expect(read(`../migrations/${f}`)).toContain('money-adv6-20261221.sql');
    }
  });
});
