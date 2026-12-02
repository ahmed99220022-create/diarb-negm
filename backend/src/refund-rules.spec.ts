// Unit tests for the refund rules engine (fix round 14, notes 7/15).
// Pure functions — no Nest, no DB, no HTTP.
import {
  computeBookingRefund, computeOrderRefund, hoursUntil, round2,
  REFUND_POLICY, parseHallDepositBands,
} from './refund-rules';

const now = new Date('2026-11-29T12:00:00Z');
const at = (hoursFromNow: number) =>
  new Date(now.getTime() + hoursFromNow * 3600000).toISOString();

describe('refund rules — bookings (general 24h rule, note 7)', () => {
  it('cancel >24h before a doctor appointment = full refund', () => {
    const r = computeBookingRefund({ paidAmount: 150, resourceType: 'doctor', appointmentAt: at(25), now });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('booking_full_24h');
  });
  it('cancel at exactly 24h = NO refund (strictly more than 24h is required)', () => {
    const r = computeBookingRefund({ paidAmount: 150, resourceType: 'doctor', appointmentAt: at(24), now });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('booking_none_24h');
  });
  it('cancel <24h before = no refund', () => {
    const r = computeBookingRefund({ paidAmount: 150, resourceType: 'hall', appointmentAt: at(5), now });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('booking_none_24h');
  });
  it('service booking (no resource type) uses the general rule', () => {
    const r = computeBookingRefund({ paidAmount: 200, resourceType: null, appointmentAt: at(30), now });
    expect(r.amount).toBe(200);
    expect(r.rule).toBe('booking_full_24h');
  });
});

describe('refund rules — fields (48h / 50% bands, note 15)', () => {
  it('field cancel >48h = 100%', () => {
    const r = computeBookingRefund({ paidAmount: 300, resourceType: 'field', appointmentAt: at(49), now });
    expect(r.amount).toBe(300);
    expect(r.rule).toBe('field_full_48h');
  });
  it('field cancel at exactly 48h = 50% (not "more than 48h")', () => {
    const r = computeBookingRefund({ paidAmount: 300, resourceType: 'field', appointmentAt: at(48), now });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('field_half_48_24h');
  });
  it('field cancel 24–48h = 50%', () => {
    const r = computeBookingRefund({ paidAmount: 300, resourceType: 'field', appointmentAt: at(30), now });
    expect(r.amount).toBe(150);
    expect(r.rule).toBe('field_half_48_24h');
  });
  it('field cancel at exactly 24h = 0', () => {
    const r = computeBookingRefund({ paidAmount: 300, resourceType: 'field', appointmentAt: at(24), now });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('field_none_24h');
  });
  it('field cancel <24h = 0', () => {
    const r = computeBookingRefund({ paidAmount: 300, resourceType: 'field', appointmentAt: at(2), now });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('field_none_24h');
  });
});

describe('refund rules — hall deposit bands (D-18)', () => {
  const appt = new Date('2026-12-20T12:00:00Z');
  it('hall deposit: cancel >7d before = deposit full + balance full', () => {
    const r = computeBookingRefund({ paidAmount: 10000, depositAmount: 3000, resourceType: 'hall', appointmentAt: appt, now: new Date('2026-12-10T12:00:00Z'), depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 } });
    expect(r.amount).toBe(10000);
  });
  it('hall deposit: cancel 5d before = deposit 50% + balance full (balance is >24h)', () => {
    const r = computeBookingRefund({ paidAmount: 10000, depositAmount: 3000, resourceType: 'hall', appointmentAt: appt, now: new Date('2026-12-15T12:00:00Z'), depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 } });
    expect(r.amount).toBe(1500 + 7000);
  });
  it('hall deposit: cancel 12h before = deposit 0 + balance 0', () => {
    const r = computeBookingRefund({ paidAmount: 10000, depositAmount: 3000, resourceType: 'hall', appointmentAt: appt, now: new Date('2026-12-20T00:00:00Z'), depositBands: { fullBeforeHours: 7 * 24, halfBeforeHours: 3 * 24 } });
    expect(r.amount).toBe(0);
  });
  it('hall without deposit bands uses the general 24h rule for the whole amount', () => {
    const r = computeBookingRefund({ paidAmount: 10000, resourceType: 'hall', appointmentAt: appt, now: new Date('2026-12-15T12:00:00Z') });
    expect(r.amount).toBe(10000);
  });
  it('parseHallDepositBands reads the seed policy text (7d full / 3d half)', () => {
    expect(parseHallDepositBands('عربون حجز القاعة 3000 جنيه من إجمالي 10000 جنيه — يُخصم من إجمالي الحجز؛ يُسترد كاملًا عند الإلغاء قبل 7 أيام، ويُسترد 50% عند الإلغاء قبل 3 أيام، ولا يُسترد عند الإلغاء بعد ذلك.'))
      .toEqual({ fullBeforeHours: 168, halfBeforeHours: 72 });
  });
  it('parseHallDepositBands falls back to 7d/3d on missing or unparseable text', () => {
    expect(parseHallDepositBands(null)).toEqual({ fullBeforeHours: 168, halfBeforeHours: 72 });
    expect(parseHallDepositBands('لا يوجد استرداد')).toEqual({ fullBeforeHours: 168, halfBeforeHours: 72 });
    expect(parseHallDepositBands('قبل 3 أيام، قبل 7 أيام')).toEqual({ fullBeforeHours: 168, halfBeforeHours: 72 });
  });
});

describe('refund rules — product orders', () => {
  it('paid order still preparing, legacy shape (fee was inside the online total) = full refund including delivery fee', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 312, deliveryFeePaidOnline: 15, orderStatus: 'preparing' });
    expect(r.amount).toBe(327);
    expect(r.rule).toBe('order_preparing_full');
    expect(r.deliveryFeeIncluded).toBe(true);
  });
  it('paid order still preparing, new shape (fee is cash on delivery, never paid online) = online amount only', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 240, deliveryFeePaidOnline: 0, orderStatus: 'preparing' });
    expect(r.amount).toBe(240);
    expect(r.rule).toBe('order_preparing_full');
    expect(r.deliveryFeeIncluded).toBe(false);
  });
  it('paid order confirmed (not yet dispatched) = full refund', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 255, orderStatus: 'confirmed' });
    expect(r.amount).toBe(255);
    expect(r.rule).toBe('order_preparing_full');
  });
  it('unpaid order = nothing refundable', () => {
    const r = computeOrderRefund({ paid: false, paidAmount: 255, orderStatus: 'awaiting_payment_confirmation' });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('not_paid');
  });
  it('dispatched order = no refund', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 255, orderStatus: 'on_way' });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('order_dispatched_none');
  });
  it('delivered order, defective product = replacement, no money', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 255, orderStatus: 'delivered', defective: true });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('defective_replacement');
  });
  it('delivered order, not defective = no refund', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 255, orderStatus: 'delivered' });
    expect(r.amount).toBe(0);
    expect(r.rule).toBe('order_dispatched_none');
  });
  it('vendor-refused paid order, legacy shape = full refund including delivery fee', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 312, deliveryFeePaidOnline: 15, orderStatus: 'confirmed', vendorRefused: true });
    expect(r.amount).toBe(327);
    expect(r.rule).toBe('vendor_refused_full');
    expect(r.deliveryFeeIncluded).toBe(true);
  });
  it('vendor-refused paid order, new shape = online amount only', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 240, deliveryFeePaidOnline: 0, orderStatus: 'confirmed', vendorRefused: true });
    expect(r.amount).toBe(240);
    expect(r.rule).toBe('vendor_refused_full');
    expect(r.deliveryFeeIncluded).toBe(false);
  });
  it('already-cancelled order with no dispatch signal = full refund', () => {
    const r = computeOrderRefund({ paid: true, paidAmount: 312, deliveryFeePaidOnline: 15, orderStatus: 'cancelled', dispatched: false });
    expect(r.amount).toBe(327);
    expect(r.rule).toBe('order_preparing_full');
  });
});

describe('refund rules — helpers', () => {
  it('round2 rounds to piasters', () => {
    expect(round2(100.006)).toBe(100.01);
    expect(round2(100.004)).toBe(100);
    expect(round2(150)).toBe(150);
  });
  it('hoursUntil parses ISO dates', () => {
    expect(hoursUntil(at(30), now)).toBeCloseTo(30, 6);
    expect(hoursUntil(null, now)).toBeNull();
    expect(hoursUntil('not-a-date', now)).toBeNull();
  });
  it('policy text uses Ahmed’s corrected wording (صاحب النشاط)', () => {
    const refused = REFUND_POLICY.find((p) => p.scope === 'orders_vendor_refused');
    expect(refused).toBeTruthy();
    expect(refused!.ruleAr).toContain('صاحب النشاط');
    expect(refused!.ruleAr).not.toContain('يرفضه النشاط');
  });
});
