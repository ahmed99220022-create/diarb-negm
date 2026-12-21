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
import { timingSafeEqual } from 'crypto';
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

/** Bound-preview token for the user hard-delete: the fingerprint
 *  additionally binds the PREVIEWING actor and the issue time, and
 *  expires — a preview one actor saw cannot be executed by another,
 *  and a stale approval cannot be replayed later. Format:
 *  `<issuedAtMs>.<sha256>`; the hash covers action + input + actor +
 *  issuedAt + live state, so tampering with the timestamp breaks it. */
export const LEGACY_PREVIEW_TTL_MS = 10 * 60 * 1000;

export function issueLegacyPreviewToken(
  actionId: string,
  input: Record<string, unknown>,
  state: unknown,
  actorId: string,
  now: number = Date.now(),
): string {
  const hash = legacyPreviewHash(
    actionId,
    { ...input, actorId, issuedAt: now },
    state,
  );
  return `${now}.${hash}`;
}

export function assertLegacyPreviewToken(
  actionId: string,
  input: Record<string, unknown>,
  state: unknown,
  actorId: string,
  given: unknown,
  now: number = Date.now(),
): void {
  const stale = () =>
    new ConflictException({
      code: 'PREVIEW_STALE',
      message:
        'المعاينة دي قديمة أو البيانات اتغيرت بعدها — اعمل معاينة جديدة وراجعها قبل التنفيذ',
    });
  if (typeof given !== 'string') throw stale();
  const dot = given.indexOf('.');
  const issuedAt = dot > 0 ? Number(given.slice(0, dot)) : NaN;
  if (
    !Number.isInteger(issuedAt) ||
    issuedAt > now + 60_000 ||
    now - issuedAt > LEGACY_PREVIEW_TTL_MS
  ) {
    throw stale();
  }
  const expected = issueLegacyPreviewToken(
    actionId,
    input,
    state,
    actorId,
    issuedAt,
  );
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw stale();
}
