// Legacy destructive routes (POST /admin/reset, DELETE
// /admin/users/:id, DELETE /admin/storage/*path) — typed phrase +
// fingerprint-bound preview, the two registry-standard pieces they
// still lacked after the P0 owner-only hardening (2026-12-21).
// The routes stay legacy and disabled in the Action Registry; this
// only binds execution to a preview the owner actually saw: the
// preview endpoint (grantable preparation) returns previewHash over
// action + input + live state, and execute recomputes it from live
// state — any drift rejects 409 PREVIEW_STALE before any effect.
import { BadRequestException, ConflictException } from '@nestjs/common';
import { previewHash } from './action-registry/action-registry';

/** Same word the reset dialog already asks the owner to type. */
export const LEGACY_DESTRUCTIVE_PHRASES = ['احذف', 'DELETE'] as const;

export function legacyPreviewHash(
  actionId: string,
  input: Record<string, unknown>,
  state: unknown,
): string {
  return previewHash(actionId, input, state);
}

/** Exact typed phrase, trimmed — anything else is a 400 before any
 *  effect (and, for reset, before idempotent replay is returned). */
export function assertLegacyTypedPhrase(confirmText: unknown): void {
  const phrase = typeof confirmText === 'string' ? confirmText.trim() : '';
  if (!(LEGACY_DESTRUCTIVE_PHRASES as readonly string[]).includes(phrase)) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'CONFIRM_PHRASE_REQUIRED',
      message: `اكتب كلمة التأكيد «${LEGACY_DESTRUCTIVE_PHRASES[0]}» بالظبط عشان نكمل`,
    });
  }
}

/** Recompute the fingerprint from live state; a missing or drifted
 *  previewHash is a 409 — re-preview, never execute blind. */
export function assertLegacyPreviewHash(
  actionId: string,
  input: Record<string, unknown>,
  state: unknown,
  given: unknown,
): void {
  const expected = legacyPreviewHash(actionId, input, state);
  if (typeof given !== 'string' || given !== expected) {
    throw new ConflictException({
      code: 'PREVIEW_STALE',
      message:
        'المعاينة دي قديمة أو البيانات اتغيرت بعدها — اعمل معاينة جديدة وراجعها قبل التنفيذ',
    });
  }
}
