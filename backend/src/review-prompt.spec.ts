// F32-DELIVERY (Ahmed follow-up) — unit spec for the automatic
// review-prompt eligibility helpers (src/review-prompt.ts). Pure
// functions — no Nest, no DB.
import { isOrderReviewComplete, isReviewPromptEligible } from './review-prompt';

describe('automatic review prompt after receipt (F32-DELIVERY)', () => {
  it('a delivered order is review-complete', () => {
    expect(isOrderReviewComplete({ status: 'delivered' })).toBe(true);
  });

  it('no other order status is review-complete', () => {
    for (const status of [
      'awaiting_payment_confirmation',
      'new',
      'confirmed',
      'preparing',
      'with_courier',
      'on_way',
      'cancelled',
      'picked_up',
      'completed',
      '',
    ]) {
      expect(isOrderReviewComplete({ status })).toBe(false);
    }
    expect(isOrderReviewComplete({})).toBe(false);
  });

  it('the prompt shows for a delivered order not yet reviewed for it', () => {
    expect(
      isReviewPromptEligible(
        { status: 'delivered', reviewSubmittedAt: null },
        true,
      ),
    ).toBe(true);
    // canReview default (true / unset) also prompts.
    expect(isReviewPromptEligible({ status: 'delivered' }, undefined)).toBe(
      true,
    );
  });

  it('the prompt does NOT show before delivery', () => {
    for (const status of ['confirmed', 'preparing', 'with_courier', 'on_way']) {
      expect(isReviewPromptEligible({ status }, true)).toBe(false);
    }
  });

  it('the prompt does NOT repeat for the same order once reviewed', () => {
    expect(
      isReviewPromptEligible(
        { status: 'delivered', reviewSubmittedAt: new Date() },
        true,
      ),
    ).toBe(false);
    expect(
      isReviewPromptEligible(
        { status: 'delivered', reviewSubmittedAt: '2026-12-08T09:00:00.000Z' },
        true,
      ),
    ).toBe(false);
  });

  it('the prompt does NOT show when reviews are disabled for the account', () => {
    expect(isReviewPromptEligible({ status: 'delivered' }, false)).toBe(false);
  });

  it('a cancelled delivered-then-cancelled order never prompts', () => {
    expect(isReviewPromptEligible({ status: 'cancelled' }, true)).toBe(false);
  });
});
