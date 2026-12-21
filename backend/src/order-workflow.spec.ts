// تدقيق تسلسل الطلبات/الحجوزات (2026-12-14) — وحدة نقية.
import {
  ORDER_TRANSITIONS,
  orderTransitionAllowed,
  courierStageAllowsOrderStatus,
  groupOrderDeliveredEligible,
} from './order-workflow';

describe('orderTransitionAllowed — تسلسل حالات الطلب', () => {
  it('legal forward paths for every order section flow', () => {
    // online: awaiting → confirmed (receipt) → preparing → courier → delivered
    expect(
      orderTransitionAllowed('awaiting_payment_confirmation', 'confirmed'),
    ).toBe(true);
    expect(orderTransitionAllowed('confirmed', 'preparing')).toBe(true);
    expect(orderTransitionAllowed('preparing', 'with_courier')).toBe(true);
    expect(orderTransitionAllowed('with_courier', 'on_way')).toBe(true);
    expect(orderTransitionAllowed('on_way', 'delivered')).toBe(true);
    // COD: new → confirmed / one-step preparing
    expect(orderTransitionAllowed('new', 'confirmed')).toBe(true);
    expect(orderTransitionAllowed('new', 'preparing')).toBe(true);
    // pinned skips: pickup confirmed→delivered, accepted courier confirmed→with_courier
    expect(orderTransitionAllowed('confirmed', 'delivered')).toBe(true);
    expect(orderTransitionAllowed('confirmed', 'with_courier')).toBe(true);
    expect(orderTransitionAllowed('preparing', 'delivered')).toBe(true);
    // cancel only before preparing (service guards reason/refund)
    expect(
      orderTransitionAllowed('awaiting_payment_confirmation', 'cancelled'),
    ).toBe(true);
    expect(orderTransitionAllowed('new', 'cancelled')).toBe(true);
    expect(orderTransitionAllowed('confirmed', 'cancelled')).toBe(true);
  });

  it('no backwards moves, no escaping the payment gate, no skipping confirmation', () => {
    expect(orderTransitionAllowed('awaiting_payment_confirmation', 'new')).toBe(
      false,
    );
    expect(
      orderTransitionAllowed('awaiting_payment_confirmation', 'preparing'),
    ).toBe(false);
    expect(
      orderTransitionAllowed('awaiting_payment_confirmation', 'delivered'),
    ).toBe(false);
    expect(orderTransitionAllowed('new', 'delivered')).toBe(false);
    expect(orderTransitionAllowed('new', 'with_courier')).toBe(false);
    expect(orderTransitionAllowed('new', 'on_way')).toBe(false);
    expect(orderTransitionAllowed('confirmed', 'new')).toBe(false);
    expect(orderTransitionAllowed('preparing', 'confirmed')).toBe(false);
    expect(orderTransitionAllowed('preparing', 'new')).toBe(false);
    expect(orderTransitionAllowed('preparing', 'cancelled')).toBe(false);
    expect(orderTransitionAllowed('with_courier', 'preparing')).toBe(false);
    expect(orderTransitionAllowed('on_way', 'with_courier')).toBe(false);
    expect(orderTransitionAllowed('on_way', 'cancelled')).toBe(false);
  });

  it('terminal states only idempotent; unknown states fail closed', () => {
    expect(orderTransitionAllowed('delivered', 'delivered')).toBe(true);
    expect(orderTransitionAllowed('delivered', 'preparing')).toBe(false);
    expect(orderTransitionAllowed('cancelled', 'cancelled')).toBe(true);
    expect(orderTransitionAllowed('cancelled', 'confirmed')).toBe(false);
    expect(orderTransitionAllowed('bogus', 'confirmed')).toBe(false);
    expect(Object.keys(ORDER_TRANSITIONS)).toHaveLength(8);
  });
});

describe('courierStageAllowsOrderStatus — لا «مع المندوب» قبل الاستلام الفعلي', () => {
  it('with_courier needs pickup (picked_up/on_way), acceptance alone is not enough', () => {
    expect(courierStageAllowsOrderStatus(null, 'with_courier')).toBe(false);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'pending', courierId: null },
        'with_courier',
      ),
    ).toBe(false);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'pending', courierId: 'c1' },
        'with_courier',
      ),
    ).toBe(false);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'accepted', courierId: 'c1' },
        'with_courier',
      ),
    ).toBe(false);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'picked_up', courierId: 'c1' },
        'with_courier',
      ),
    ).toBe(true);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'cancelled', courierId: 'c1' },
        'with_courier',
      ),
    ).toBe(false);
  });
  it('on_way needs pickup first; other targets are not courier-gated', () => {
    expect(
      courierStageAllowsOrderStatus(
        { status: 'accepted', courierId: 'c1' },
        'on_way',
      ),
    ).toBe(false);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'picked_up', courierId: 'c1' },
        'on_way',
      ),
    ).toBe(true);
    expect(
      courierStageAllowsOrderStatus(
        { status: 'on_way', courierId: 'c1' },
        'on_way',
      ),
    ).toBe(true);
    expect(courierStageAllowsOrderStatus(null, 'preparing')).toBe(true);
    expect(courierStageAllowsOrderStatus(null, 'delivered')).toBe(true);
  });
});

describe('groupOrderDeliveredEligible — تسليم المجموعة لا يُحيي ملغيًا', () => {
  it('only live confirmed-or-later members flip to delivered', () => {
    for (const s of ['confirmed', 'preparing', 'with_courier', 'on_way']) {
      expect(groupOrderDeliveredEligible(s)).toBe(true);
    }
    for (const s of [
      'cancelled',
      'awaiting_payment_confirmation',
      'new',
      'delivered',
    ]) {
      expect(groupOrderDeliveredEligible(s)).toBe(false);
    }
  });
});
