// R4-D462/D463/D464 — shared API input limits.
//
// The audit (round4/api-input-limits-audit.md) found the modern paths
// (product/order) cap money at the decimal(10,2) column ceiling while
// most other money fields had NO ceiling: a value like 1e12 reached
// Postgres, overflowed numeric(10,2) and came back as a generic Arabic
// 500 instead of a named 400. The same gap existed for impossible
// dates (2026-02-30 -> 500 / silent rollover to Mar 2), unbounded
// pagination offsets, and passwords past bcrypt's 72-BYTE truncation
// point (two passwords differing only after byte 72 are equivalent).
//
// One home for the constants + guards so every module enforces the
// SAME ceiling with the SAME Arabic message. DTO decorators use the
// constants where a DTO exists; service guards cover the inline /
// scalar / Partial bodies that bypass the ValidationPipe.
import { BadRequestException } from '@nestjs/common';

/** Ceiling of a decimal(10,2) money column (65 such columns). */
export const MAX_MONEY_EGP = 99999999.99;

/** ADV5 catalog P1-1: a duplicated query param (?q=a&q=b) or a
 *  bracket param (?q[x]=a) arrives as array/object — .trim() on it
 *  500'd public search. Normalise at the boundary: first string of
 *  an array wins; anything else is an honest Arabic 400. */
export function scalarQueryParam(
  value: unknown,
  label = 'قيمة البحث',
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find((v) => typeof v === 'string');
    if (first !== undefined) return first;
  }
  throw new BadRequestException(`${label} مش صحيحة — اكتبها مرة واحدة كنص`);
}

/** Pagination offset ceiling — far past any real list, far below the
 *  int4 overflow a raw `?offset=1e30` used to risk in OFFSET. */
export const MAX_OFFSET = 1000000;

/** bcrypt only reads the first 72 BYTES of a password. */
export const MAX_PASSWORD_BYTES = 72;

/** Reject a money value above the decimal(10,2) ceiling with a named
 *  Arabic 400 (never let it reach Postgres and 500). Only the UPPER
 *  bound lives here — sign rules stay with each field's own check. */
export function assertMoneyCap(value: unknown, labelAr: string): void {
  const n = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(n) && n > MAX_MONEY_EGP) {
    throw new BadRequestException(
      `«${labelAr}» كبير أوي — الحد الأقصى ${MAX_MONEY_EGP} جنيه، راجع الرقم`,
    );
  }
}

/** Same shape for non-money numeric ceilings (days, percent, …). */
export function assertNumericCap(
  value: unknown,
  max: number,
  labelAr: string,
): void {
  const n = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(n) && n > max) {
    throw new BadRequestException(
      `«${labelAr}» كبير أوي — الحد الأقصى ${max}، راجع الرقم`,
    );
  }
}

/** Clamp a raw ?offset= into [0, MAX_OFFSET]. Garbage/negative -> 0,
 *  huge -> MAX_OFFSET (an empty page, not a Postgres overflow 500). */
export function clampOffset(raw: unknown): number {
  // Number(), not parseInt(): parseInt('1e30') is 1, Number is 1e30.
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), MAX_OFFSET);
}

/** A REAL calendar date in YYYY-MM-DD form (2026-02-30 is not), with
 *  a sane year window. `Date.parse('2026-02-30')` silently rolls
 *  over to Mar 2 in JS, and a regex alone lets it reach a `date`
 *  column and 500 — the round-trip check catches both. */
export function isRealDateStr(date: unknown): boolean {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return false;
  const [y, m, d] = date.split('-').map(Number);
  if (y < 2000 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/** Arabic 400 for an impossible/out-of-window date. */
export function assertRealDateStr(date: unknown, labelAr = 'التاريخ'): void {
  if (!isRealDateStr(date)) {
    throw new BadRequestException(
      `«${labelAr}» غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD`,
    );
  }
}

/** Minimum length for a NEW password (security review 2026-12-21:
 *  6 was too weak). SET/CHANGE only — login/current-password checks
 *  never apply it, so existing accounts keep signing in. */
export const MIN_PASSWORD_LENGTH = 8;

/** Small common-password blocklist (no external service / dependency).
 *  Compared case-insensitively, and again with trailing digits/symbols
 *  stripped, so `Password123!` is caught as `password`. */
const COMMON_PASSWORDS = new Set([
  'password',
  'passw0rd',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty',
  'qwerty123',
  'abc12345',
  '11111111',
  '00000000',
  'iloveyou',
  'admin123',
  'letmein1',
  'welcome1',
  'football',
  'baseball',
  'sunshine',
  'princess',
  'dragon123',
  'monkey123',
  'shadow12',
  'superman',
  'batman123',
  'login123',
  'starwars',
  'whatever',
  'freedom1',
  'trustno1',
  'diarbnegm',
  'diarb123',
  'egypt123',
  'cairo123',
  'ahmed123',
  'mohamed1',
  'mahmoud1',
  'password1',
  'password123',
  'p@ssw0rd',
  'changeme',
  'secret123',
  'abcd1234',
]);

/** Password SET/CHANGE strength guard: length + common-password +
 *  trivial-pattern rejection. Deliberately NOT applied at login. */
export function assertPasswordStrength(password: unknown): void {
  assertPasswordByteCap(password);
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new BadRequestException(
      `كلمة المرور لازم تكون ${MIN_PASSWORD_LENGTH} حروف على الأقل — اختر كلمة أطول`,
    );
  }
  const lower = password.toLowerCase();
  const stripped = lower.replace(/[0-9!@#$%^&*._-]+$/g, '');
  const allSame = /^(.)\1+$/.test(password);
  const sequentialDigits =
    /^\d+$/.test(password) &&
    ('01234567890'.includes(password) ||
      '09876543210'.includes(password) ||
      /^0+$/.test(password));
  if (
    COMMON_PASSWORDS.has(lower) ||
    COMMON_PASSWORDS.has(stripped) ||
    allSame ||
    sequentialDigits
  ) {
    throw new BadRequestException(
      'كلمة المرور دي شائعة وسهلة التخمين — اختر كلمة مختلفة مش معروفة',
    );
  }
}

/** Password SET/CHANGE guard: reject past bcrypt's 72-byte truncation
 *  point so two different passwords can never become equivalent, and
 *  a giant input never reaches the hasher. Deliberately NOT applied
 *  at login / current-password verification — an account whose
 *  password was set before this cap must still be able to sign in. */
export function assertPasswordByteCap(password: unknown): void {
  if (
    typeof password === 'string' &&
    Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES
  ) {
    throw new BadRequestException(
      `كلمة المرور طويلة أوي — الحد الأقصى ${MAX_PASSWORD_BYTES} بايت، اختر كلمة أقصر`,
    );
  }
}
