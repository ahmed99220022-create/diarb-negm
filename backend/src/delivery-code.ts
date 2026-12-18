// F32-DELIVERY — delivery confirmation code (OTP): pure helpers, no Nest,
// no DB, so the unit spec covers them without booting anything.
//
// The code is the handover PIN for ONE delivery job (Delivery row):
// generated when the order goes out for delivery (courier accepts /
// order dispatched), shown to the CUSTOMER only (his order view +
// notification), and entered by the courier at handover to mark the
// order delivered. Wrong codes are rejected; the code is invalidated
// after delivery (or cancel).
//
// Pattern (NOT the same codes): the 6-digit activation-code flow
// (auth.module.ts issuePhoneCode/verifyPhoneOtp) — 6 digits, attempt
// budget, expiry. Two deliberate differences, both forced by the
// display requirement:
//   1. The activation code is shown ONCE at issue and then only
//      verified against a bcrypt hash. The delivery code must be
//      RE-DISPLAYED on demand (the customer re-opens his order view
//      any time before handover), which a one-way hash cannot do —
//      so the code is stored as a short-lived PIN on the Delivery
//      row (see entities.ts) and compared directly. Mitigations:
//      single-use, invalidated on delivery/cancel, 5-attempt lockout
//      (a locked code is voided and the next handover attempt issues
//      a fresh one to the customer), 7-day expiry, and read-scoping —
//      it is returned ONLY to the customer who owns the order
//      (GET /orders/:id, GET /orders/:id/tracking, and the
//      customer-scoped GET /deliveries/my-orders); vendor, courier,
//      owner-list and pool reads carry only `deliveryCodeSet`.
//   2. The code is per DELIVERY JOB, not per order: a NEAR group job
//      delivers all its member orders in one handover with one code,
//      and every member order's customer view shows that same code
//      (group members share one customer/checkout).
import { randomInt } from 'crypto';

/** 6 numeric digits, like the activation code. */
export const DELIVERY_CODE_LENGTH = 6;
/** Wrong guesses before the code is voided (same budget as the OTP flow). */
export const DELIVERY_CODE_MAX_ATTEMPTS = 5;
/** A code outlives any real delivery many times over; expiry is a
 *  backstop so a stale code from an abandoned job can never verify. */
export const DELIVERY_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** One 6-digit code, crypto-random (never Math.random — this is a
 *  verification secret, even a short-lived one). */
export function makeDeliveryCode(): string {
  return String(randomInt(100000, 1000000));
}

/** Strict shape check for a courier-supplied code: exactly 6 digits,
 *  nothing else (no spaces, no letters — a pasted code with a space
 *  is rejected, not silently trimmed into a different value). */
export function isDeliveryCodeFormat(code: unknown): code is string {
  return typeof code === 'string' && /^\d{6}$/.test(code);
}

/** The Delivery-row fields the code state depends on. Dates may arrive
 *  as strings from the driver — both are accepted. */
export interface DeliveryCodeState {
  deliveryCode?: string | null;
  deliveryCodeUsedAt?: Date | string | null;
  deliveryCodeExpiresAt?: Date | string | null;
  deliveryCodeAttempts?: number | null;
}

/** A code is usable only while it is set, unused, unexpired, and
 *  under the attempt budget. */
export function deliveryCodeActive(
  d: DeliveryCodeState,
  now = new Date(),
): boolean {
  if (!d.deliveryCode || !isDeliveryCodeFormat(d.deliveryCode)) return false;
  if (d.deliveryCodeUsedAt) return false;
  if ((d.deliveryCodeAttempts ?? 0) >= DELIVERY_CODE_MAX_ATTEMPTS) return false;
  if (
    d.deliveryCodeExpiresAt &&
    new Date(d.deliveryCodeExpiresAt).getTime() <= now.getTime()
  )
    return false;
  return true;
}

/** Locked = the attempt budget is spent. A locked code is void, never
 *  verifiable again; the next handover attempt issues a fresh code to
 *  the customer (see CommerceService.verifyDeliveryCode). */
export function deliveryCodeLocked(d: DeliveryCodeState): boolean {
  return (d.deliveryCodeAttempts ?? 0) >= DELIVERY_CODE_MAX_ATTEMPTS;
}

/** Expiry for a freshly issued code. */
export function deliveryCodeExpiryFrom(issuedAt: Date): Date {
  return new Date(issuedAt.getTime() + DELIVERY_CODE_TTL_MS);
}
