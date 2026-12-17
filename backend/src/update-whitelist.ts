// R4-D460 (mass assignment) + R4-D461 (negative money).
//
// The 11 PATCH routes that took `Partial<Dto>` bypassed the global
// ValidationPipe entirely (the reflected metatype is Object, so no
// decorators run and nothing is stripped), and several ended in
// `Object.assign(entity, dto)` — any real column the client named
// (vendorId, userId, id, createdAt, a negative fee…) was written.
// Each such route now has a real Update*Dto (all-optional, decorated)
// so the pipe whitelists + type-checks, AND the service re-picks the
// same explicit field list with pickAllowed() before touching the
// entity — defence in depth for direct service callers that never
// pass through HTTP/the pipe.
import { BadRequestException } from '@nestjs/common';

/** Copy ONLY `fields` (when present, i.e. !== undefined) from `dto`.
 *  Everything else — id, vendorId, userId, createdAt, unknown keys —
 *  is dropped, never assigned. Null is kept: it is a real "clear
 *  this field" value on several routes. Non-object input -> {}. */
export function pickAllowed<T extends object>(
  dto: T | null | undefined,
  fields: readonly string[],
): Partial<T> {
  const out: Record<string, unknown> = {};
  if (!dto || typeof dto !== 'object') return out as Partial<T>;
  const src = dto as Record<string, unknown>;
  for (const f of fields) {
    // Gap-security 2026-12-17: prototype-pollution keys are never
    // copied, even if a future field list names one by mistake —
    // Object.assign(entity, picked) must not swap the prototype.
    if (f === '__proto__' || f === 'constructor' || f === 'prototype') continue;
    if (src[f] !== undefined) out[f] = src[f];
  }
  return out as Partial<T>;
}

/** R4-D461: a money amount must be a finite number >= 0 (0 = free /
 *  no deposit / no fee is a real value). Anything else — negative,
 *  NaN, a string that slipped past a DTO — is an Arabic 400 naming
 *  the field, never a stored negative amount. Callers skip
 *  undefined/null (field not being written) themselves. */
export function assertMoneyNotNegative(
  value: unknown,
  labelAr: string,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new BadRequestException(
      `${labelAr} لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر`,
    );
  }
}

/** R4-D461: a price that must be strictly positive (Ahmed's rule:
 *  a price is never zero/negative where a real price is required). */
export function assertMoneyPositive(
  value: unknown,
  labelAr: string,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new BadRequestException(
      `${labelAr} لازم يكون أكبر من صفر — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ`,
    );
  }
}
