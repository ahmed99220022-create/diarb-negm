// F32-DELIVERY (Ahmed follow-up) — automatic review prompt after
// receipt: pure eligibility helpers, no Nest, no DB, so the unit spec
// covers them without booting anything.
//
// The review system itself already exists (reviews.module.ts: one
// Review row per customer+vendor, POST /reviews upserts it, GET
// /reviews?vendorId=… reads it, gated on a completed transaction +
// User.canReview). What was missing is the AUTOMATIC trigger: after
// the customer receives his order, the app must prompt him AT ONCE
// to rate the merchant with 5 tappable stars + an optional comment.
//
// Rule (Ahmed): the prompt appears when the order reaches a completed
// state — 'delivered' for a delivery order, and 'delivered' for a
// pickup order too (a pickup order terminates at 'delivered': the
// vendor marks it when the customer picks it up from the shop —
// «تم الاستلام» — there is no separate pickup-completed order status;
// OrderStatus has no 'picked_up'/'completed' value). The prompt shows
// ONCE per order: submitting a review for that order stamps
// Order.reviewSubmittedAt, and the prompt never shows again for THAT
// order. A LATER delivered order from the same merchant prompts again
// — and its submit UPDATES the same single Review row (the upsert),
// so «تقييم واحد لكل طلب/تاجر» + «يحدّث تقييمه» both hold.

/** Order statuses that complete an order for review purposes. */
export const REVIEW_COMPLETED_ORDER_STATUSES = ['delivered'] as const;

/** Minimal shape the eligibility check needs (Order row subset). */
export interface ReviewPromptOrderState {
  status?: string | null;
  reviewSubmittedAt?: Date | string | null;
}

/** Has this order reached a completed state (delivered / picked up)? */
export function isOrderReviewComplete(o: ReviewPromptOrderState): boolean {
  return (REVIEW_COMPLETED_ORDER_STATUSES as readonly string[]).includes(
    o.status ?? '',
  );
}

/** May the prompt be shown for this order, right now? Complete, not
 *  already reviewed for THIS order, and reviews not disabled for the
 *  account (User.canReview — the owner flips it from the admin panel). */
export function isReviewPromptEligible(
  o: ReviewPromptOrderState,
  canReview: boolean | null | undefined,
): boolean {
  if (canReview === false) return false;
  if (!isOrderReviewComplete(o)) return false;
  if (o.reviewSubmittedAt) return false;
  return true;
}
