// الطلبات المتأخرة بدون دفع — وحدة الدوال النقية (stale-orders.ts).
import {
  isStaleOrderRow,
  staleReminderDue,
  STALE_ORDER_HOURS,
  STALE_ORDER_REMINDER_HOURS,
} from './stale-orders';

const H = 3600 * 1000;
const NOW = new Date('2026-12-09T12:00:00Z');

function row(over: Record<string, unknown> = {}) {
  return {
    status: 'awaiting_payment_confirmation',
    paymentStatus: 'awaiting_payment_confirmation',
    receiptStatus: null,
    createdAt: new Date(NOW.getTime() - 25 * H),
    staleRemindedAt: null,
    ...over,
  };
}

describe('stale orders — isStaleOrderRow', () => {
  it('unpaid + untouched + 25h old is stale', () => {
    expect(isStaleOrderRow(row(), NOW)).toBe(true);
  });
  it('23h old is not stale yet (a full day must pass)', () => {
    expect(
      isStaleOrderRow(
        row({ createdAt: new Date(NOW.getTime() - 23 * H) }),
        NOW,
      ),
    ).toBe(false);
  });
  it(`exactly ${STALE_ORDER_HOURS}h old is stale (boundary inclusive)`, () => {
    expect(
      isStaleOrderRow(
        row({ createdAt: new Date(NOW.getTime() - STALE_ORDER_HOURS * H) }),
        NOW,
      ),
    ).toBe(true);
  });
  it('a paid order is never stale', () => {
    expect(
      isStaleOrderRow(row({ paymentStatus: 'paid', status: 'confirmed' }), NOW),
    ).toBe(false);
  });
  it('cash-on-delivery is never stale (paying at delivery is its nature)', () => {
    expect(isStaleOrderRow(row({ paymentStatus: 'pending_cod' }), NOW)).toBe(
      false,
    );
  });
  it('partially paid is never stale (some money was paid)', () => {
    expect(isStaleOrderRow(row({ paymentStatus: 'partially_paid' }), NOW)).toBe(
      false,
    );
  });
  it('a receipt pending vendor confirmation is not stale (S4 1h escalation owns it)', () => {
    expect(isStaleOrderRow(row({ receiptStatus: 'pending' }), NOW)).toBe(false);
  });
  it('a rejected receipt goes back to stale (the customer still has not paid)', () => {
    expect(isStaleOrderRow(row({ receiptStatus: 'rejected' }), NOW)).toBe(true);
  });
  it('cancelled or delivered orders are never stale', () => {
    expect(isStaleOrderRow(row({ status: 'cancelled' }), NOW)).toBe(false);
    expect(
      isStaleOrderRow(row({ status: 'delivered', paymentStatus: 'paid' }), NOW),
    ).toBe(false);
  });

  it('a delivered order with an unpaid balance is never stale (split payment — executed, even though payment still awaits)', () => {
    // Ahmed 2026-12-09 — «من غير ما يتنفذ»: التسليم يقلب حالة الطلب
    // إلى delivered مهما كانت حالة الدفع، فطلب اتسلّم ولسه باقي عليه
    // مبلغ في دفع بالتقسيم ميدخلش في المتأخر أبدًا.
    expect(
      isStaleOrderRow(
        row({
          status: 'delivered',
          paymentStatus: 'awaiting_payment_confirmation',
        }),
        NOW,
      ),
    ).toBe(false);
  });

  it('completed / refunded statuses are never stale (explicit guard — not executed, not cancelled)', () => {
    // Ahmed 2026-12-09 — «من غير ما يتنفذ ولا يتلغي»: الحارس صريح
    // بالاسم. 'completed'/'refunded' كحالة طلب لا تقعان اليوم في
    // الكود لكن القاعدة تكتبهما دفاعًا.
    expect(isStaleOrderRow(row({ status: 'completed' }), NOW)).toBe(false);
    expect(isStaleOrderRow(row({ status: 'refunded' }), NOW)).toBe(false);
  });
  it('an order already being prepared is not stale', () => {
    expect(isStaleOrderRow(row({ status: 'preparing' }), NOW)).toBe(false);
  });
});

describe('stale orders — staleReminderDue', () => {
  it('first reminder is due as soon as the order is stale', () => {
    expect(staleReminderDue(row(), NOW)).toBe(true);
  });
  it('no second reminder inside the 6h window', () => {
    expect(
      staleReminderDue(
        row({ staleRemindedAt: new Date(NOW.getTime() - 5 * H) }),
        NOW,
      ),
    ).toBe(false);
  });
  it(`a reminder is due again after ${STALE_ORDER_REMINDER_HOURS}h`, () => {
    expect(
      staleReminderDue(
        row({ staleRemindedAt: new Date(NOW.getTime() - 6 * H) }),
        NOW,
      ),
    ).toBe(true);
    expect(
      staleReminderDue(
        row({ staleRemindedAt: new Date(NOW.getTime() - 7 * H) }),
        NOW,
      ),
    ).toBe(true);
  });
  it('a non-stale order is never due a reminder, even never reminded', () => {
    expect(
      staleReminderDue(
        row({ createdAt: new Date(NOW.getTime() - 1 * H) }),
        NOW,
      ),
    ).toBe(false);
  });
});
