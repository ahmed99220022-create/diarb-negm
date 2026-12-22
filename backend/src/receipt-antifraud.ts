// S4 + S4b — receipt-reference anti-fraud + two-sided payment protection.
// Pure helpers (no Nest, no DB) so they are unit-testable and shared by
// CommerceService (orders/bookings), OpsService (ad receipts) and
// PeopleService (subscription/commission receipts). The frontend mirrors
// the extraction/matching functions (w3ExtractReceiptRef /
// w3ExtractReceiptPayee / w3NamesMatch) with the same rules.
//
// SECURITY RULES (Ahmed, 2026-12-07 21:12 + follow-ups):
//  - A genuine payment reference NEVER repeats within a payment method:
//    the key is (paymentMethod, normalised reference). A repeat inside
//    the same method is REJECTED (409). The same number under a
//    DIFFERENT method is NOT rejected — it only raises a soft warning
//    flag for the reviewer (Ahmed: «ممكن يصدف ان حد دفع فودافون كاش
//    وحد تاني دفع انستا ويطلع رقم الايصالين زي بعض؟»).
//  - A receipt photo is fingerprinted by SHA-256 (GLOBAL across methods):
//    the same image re-uploaded is REJECTED even if the number is edited.
//  - A REJECTED confirmation frees its number/photo for the SAME customer
//    only; another customer may NEVER reuse it.
//  - OCR auto-fill + payee matching are UX/advisory only: the uniqueness
//    + hash checks never depend on OCR. A payee-NAME mismatch is a
//    WARNING only (Ahmed, explicit: «لو مختلف ميرفضش الطلب لكن يدي
//    تنبيه للتاجر») — the payment and the order proceed normally and the
//    vendor decides manually; the owner sees the warning too.
//  - Part-B (بند 3): the same WARNING ONLY rule for the SENDER name —
//    when the OCR-read sender on the receipt does not fuzzy-match the
//    customer's account name, the vendor (and owner) get a warning and
//    the order is NEVER rejected for the name alone.
import { createHash } from 'crypto';
import {
  fetchPinnedPublicUrl,
  loopbackEscapeAllowed,
  readResponseBodyCapped,
  resolvePublicHost,
} from './ssrf-guard';
export { isPrivateOrReservedIp } from './ssrf-guard';
import { isLocalDevEnv } from './prod-env';

/** S4b (Ahmed, 2026-12-07 21:23 — «ساعة مش ٢٤»): vendor reply deadline
 *  on a payment confirmation is ONE HOUR. Env-overridable for tests;
 *  Ahmed can change the number any time. */
export const RECEIPT_ESCALATION_HOURS =
  Number(process.env.RECEIPT_ESCALATION_HOURS ?? 1) || 1;
/** G2 (fix-s4-n1) — how often the escalation sweep runs: the deadline
 *  is 1 hour, so the sweep must run well INSIDE the hour, not once a
 *  day. Default 15 minutes (env-overridable). The sweep is idempotent
 *  (escalationNotifiedAt guard), so a short cadence is safe. */
export const RECEIPT_ESCALATION_SWEEP_MINUTES =
  Number(process.env.RECEIPT_ESCALATION_SWEEP_MINUTES ?? 15) || 15;
/** S4b — fake-receipt strikes on a customer: 2 → flagged for the owner;
 *  3rd → online payment locked (cash only) until the owner reviews.
 *  Owner-changeable numbers (Ahmed: «الافتراضات الرقمية اختياري»). */
export const FAKE_RECEIPT_FLAG_STRIKES = 2;
export const FAKE_RECEIPT_LOCK_STRIKES = 3;
/** S4b — vendor wrongful-rejection strikes: 2 → flagged for the owner. */
export const VENDOR_WRONGFUL_REJECT_FLAG_STRIKES = 2;
/** S4 — receipt-photo fetch guardrails (server-side hash). */
export const RECEIPT_PHOTO_FETCH_TIMEOUT_MS = 5000;
export const RECEIPT_PHOTO_MAX_BYTES = 5 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 1. Reference normalisation
// ---------------------------------------------------------------------------
const ARABIC_INDIC_DIGITS: Record<string, string> = {
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
};

/** Audit finance-deep (H2) — zero codepoints of the common Unicode
 *  decimal-digit blocks. Mapping only Arabic-Indic (٠-٩) left the
 *  same reference re-usable by re-typing it in Extended Arabic-Indic
 *  (۰-۹, Persian/Urdu keyboards), fullwidth (０-９ — NFKC folds
 *  those) or any other Nd script, and zero-width/format characters
 *  split one reference into a «different» one. Every Nd digit now
 *  folds to its Western value. */
const DIGIT_BLOCK_ZEROS = [
  0x0030, 0x0660, 0x06f0, 0x07c0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66,
  0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0de6, 0x0e50, 0x0ed0, 0x0f20, 0x1040,
  0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50, 0x1bb0,
  0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0,
  0xff10,
  // Stage6 audit: supplementary-plane Nd blocks were missing, so a
  // reference typed in e.g. Osmanya/Brahmi/Adlam digits normalised
  // to itself, failed isValidReceiptRef, and — worse — a LEGACY row
  // stored in such a script never collided with its ASCII re-type.
  0x104a0, 0x10d30, 0x11066, 0x110f0, 0x11136, 0x111d0, 0x112f0, 0x11450,
  0x114d0, 0x11650, 0x116c0, 0x11730, 0x118e0, 0x11950, 0x11c50, 0x11d50,
  0x11da0, 0x11f50, 0x16a60, 0x16ac0, 0x16b50, 0x1e140, 0x1e2f0, 0x1e4f0,
  0x1e950, 0x1fbf0,
];

function foldUnicodeDigits(s: string): string {
  return [...s]
    .map((c) => {
      if (ARABIC_INDIC_DIGITS[c]) return ARABIC_INDIC_DIGITS[c];
      const cp = c.codePointAt(0) ?? 0;
      for (const zero of DIGIT_BLOCK_ZEROS) {
        if (cp >= zero && cp <= zero + 9) return String(cp - zero);
      }
      return c;
    })
    .join('');
}

/** Normalise a receipt/transaction reference so the same real payment
 *  written differently still collides: trim, strip internal spaces /
 *  dashes / dots, Arabic-Indic digits → Western, uppercase Latin.
 *  «123 456» / «123-456» / «123456» / « 123456 » are ONE reference.
 *  Returns null for an empty / non-string value. */
export function normalizeReceiptRef(
  ref: string | null | undefined,
): string | null {
  if (typeof ref !== 'string') return null;
  let s = ref.trim();
  if (!s) return null;
  // NFKC folds fullwidth/math/circled forms; Cf (zero-width, bidi
  // controls) and the separator family never distinguish a reference.
  s = foldUnicodeDigits(s.normalize('NFKC'));
  s = s.replace(/[\p{Cf}\s\-–—_.#/:;،٬']+/gu, '');
  s = s.toUpperCase();
  return s || null;
}

/** Finance audit #2 — a supplied reference must carry enough real
 *  alphanumeric content to be dedup-able. Punctuation-only ('---'),
 *  1–5 char, or symbol-laden values normalise to null/short and used
 *  to skip EVERY dedup layer (check, claim, partial indexes), so one
 *  fake '---' evidenced unlimited orders. Real wallet/InstaPay/bank
 *  references are >=6 alphanumerics (the OCR extractor already
 *  requires 6). Slash is tolerated (bank refs like 123/456789). */
export const RECEIPT_REF_MIN_ALNUM = 6;
export function isValidReceiptRef(ref: string | null | undefined): boolean {
  const norm = normalizeReceiptRef(ref);
  if (!norm || norm.length > 64) return false;
  if (!/^[A-Z0-9/]+$/.test(norm)) return false;
  return (norm.match(/[A-Z0-9]/g) ?? []).length >= RECEIPT_REF_MIN_ALNUM;
}
export const RECEIPT_REF_INVALID_AR =
  'رقم الإيصال مش واضح — اكتب رقم التحويل الحقيقي كامل زي ما هو في الإيصال';

// ---------------------------------------------------------------------------
// 2. OCR extraction (reference + payee) — best effort, advisory only
// ---------------------------------------------------------------------------
function normalizeOcrDigits(text: string): string {
  return foldUnicodeDigits(text.normalize('NFKC'));
}

/** Extract the transaction/reference number from OCR text.
 *  Method-specific labels first (InstaPay / wallets / bank share the
 *  same Arabic labels: رقم العملية / رقم التحويل / رقم المرجع / رقم
 *  الإيصال), then a generic fallback: the longest digit run (6–20
 *  digits) that is NOT an Egyptian mobile (01 + 9 digits) and NOT part
 *  of a longer run. Returns the NORMALISED reference or null. */
export function extractReceiptReference(
  ocrText: string,
  _method?: string,
): string | null {
  void _method; // kept for call-site compatibility
  if (!ocrText || typeof ocrText !== 'string') return null;
  const text = normalizeOcrDigits(ocrText);
  const labelRe =
    /(?:رقم\s*(?:العملية|التحويل|المرجع|الإيصال)|transaction\s*(?:id|no\.?|number)?|reference\s*(?:no\.?|number)?|ref\.?\s*(?:no\.?|number)?|receipt\s*(?:no\.?|number)?)\s*[:#\-–—]?\s*([A-Za-z0-9][A-Za-z0-9\- ]{5,30})/i;
  const m = labelRe.exec(text);
  if (m) {
    const norm = normalizeReceiptRef(m[1]);
    if (norm && norm.length >= 6 && norm.length <= 32 && /\d{4}/.test(norm))
      return norm;
  }
  // Generic fallback: longest digit run, skipping mobiles and dates.
  const runs = text.match(/\d{6,20}/g) ?? [];
  let best: string | null = null;
  for (const run of runs) {
    if (/^01\d{9}$/.test(run)) continue; // Egyptian mobile, not a reference
    if (run.length > 14 && /^20\d{6}/.test(run)) continue; // date-ish run
    if (!best || run.length > best.length) best = run;
  }
  return best ? normalizeReceiptRef(best) : null;
}

/** Extract the recipient (payee) from OCR text: a name and/or a wallet
 *  number / InstaPay handle near a recipient label. Returns null when
 *  nothing payee-like is found. */
export function extractReceiptPayee(
  ocrText: string,
  _method?: string,
): { name?: string; number?: string } | null {
  void _method; // kept for call-site compatibility
  if (!ocrText || typeof ocrText !== 'string') return null;
  const text = normalizeOcrDigits(ocrText);
  const out: { name?: string; number?: string } = {};
  const nameRe =
    /(?:إلى|الى|إلي|المستلم|اسم المستلم|إسم المستلم|to|recipient|beneficiary|receiver|payee)\s*[:#\-–—]?\s*([^\n,؛;]{2,60})/i;
  const nm = nameRe.exec(text);
  if (nm) {
    const name = nm[1]
      .replace(/[\d:()[\]]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (name && name.length >= 2) out.name = name;
  }
  const numRe =
    /(?:إلى|المستلم|to|recipient|beneficiary)\D{0,30}?(01[0-9]{9})/i;
  const nn = numRe.exec(text);
  if (nn) out.number = nn[1];
  if (!out.number) {
    const ipa = text.match(/([A-Za-z0-9._-]{3,64}@[A-Za-z0-9._-]{3,64})/);
    if (ipa) out.number = ipa[1];
  }
  return out.name || out.number ? out : null;
}

/** Part-B (بند 3) — Extract the SENDER (payer) from OCR text: the
 *  name near a sender label. Mirrors extractReceiptPayee; the labels
 *  cover the receipt layouts seen live (Vodafone Cash / InstaPay
 *  screenshots: «من: …» / «المرسل: …» / «From: …» / «Sender: …»).
 *  Returns null when nothing sender-like is found. */
export function extractReceiptSender(
  ocrText: string,
): { name?: string } | null {
  if (!ocrText || typeof ocrText !== 'string') return null;
  const text = normalizeOcrDigits(ocrText);
  const nameRe =
    /(?:من|المرسل|اسم المرسل|إسم المرسل|from|sender|sent by|paid by)\s*[:#\-–—]?\s*([^\n,؛;]{2,60})/i;
  const nm = nameRe.exec(text);
  if (!nm) return null;
  const name = nm[1]
    .replace(/[\d:()[\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return name && name.length >= 2 ? { name } : null;
}

/** Part-B (بند 3) — Sender-vs-customer check (WARNING ONLY, never a
 *  rejection — same standing rule as the payee mismatch: «لو مختلف
 *  ميرفضش الطلب لكن يدي تنبيه للتاجر»). The OCR-read sender name is
 *  fuzzy-matched against the customer's account name with the same
 *  S4 helpers (token overlap / transliteration / Arabic↔Latin
 *  initials). No sender found in the OCR text → no warning (the
 *  receipt may be number-only); an empty customer name → no warning
 *  either. Returns { mismatch, senderName } — senderName is the
 *  OCR-read name, kept for display in the vendor warning. */
export function checkReceiptSenderName(
  customerName: string | null | undefined,
  ocrText: string | null | undefined,
): { mismatch: boolean; senderName: string | null } {
  const sender = ocrText ? extractReceiptSender(ocrText) : null;
  if (!sender?.name || !customerName || !customerName.trim()) {
    return { mismatch: false, senderName: sender?.name ?? null };
  }
  return namesMatch(customerName, sender.name)
    ? { mismatch: false, senderName: sender.name }
    : { mismatch: true, senderName: sender.name };
}

// ---------------------------------------------------------------------------
// 3. Person-name matching (fuzzy — the name is rarely written in full)
// ---------------------------------------------------------------------------
const TASHKEEL = /[\u064B-\u0652\u0670\u0640]/g;

/** Normalise a person name for comparison: strip tashkeel/tatweel,
 *  unify alef forms (أ/إ/آ→ا), teh marbuta (ة→ه), alef maksura (ى→ي),
 *  drop punctuation, collapse spaces, lowercase Latin. */
export function normalizePersonName(name: string): string {
  return (name ?? '')
    .replace(TASHKEEL, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^A-Za-z\u0600-\u06FF ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Common Egyptian first names, Arabic ↔ Latin. Letter-by-letter
 *  transliteration cannot work (Arabic omits the vowels Latin shows),
 *  so the map covers the frequent names; anything else falls back to
 *  same-script token matching + initials. */
export const COMMON_NAME_TRANSLITERATION: Record<string, string> = {
  احمد: 'ahmed',
  محمد: 'mohamed',
  محمود: 'mahmoud',
  مصطفي: 'mostafa',
  علي: 'ali',
  حسن: 'hassan',
  ابراهيم: 'ibrahim',
  عمر: 'omar',
  خالد: 'khaled',
  سارة: 'sara',
  مني: 'mona',
  فاطمه: 'fatma',
  كريم: 'karim',
  يوسف: 'youssef',
  طه: 'taha',
  سعيد: 'saeed',
  رمضان: 'ramadan',
  عبدالله: 'abdullah',
  عبد: 'abd',
  سمير: 'samir',
  هاني: 'hany',
  وليد: 'walid',
  اشرف: 'ashraf',
  طارق: 'tarek',
  عمرو: 'amr',
  شريف: 'sherif',
  نور: 'nour',
  هدي: 'hoda',
  اماني: 'amany',
  ايمان: 'iman',
  رانيا: 'rania',
  دينا: 'dina',
};
const LATIN_TO_ARABIC: Record<string, string> = Object.fromEntries(
  Object.entries(COMMON_NAME_TRANSLITERATION).map(([ar, la]) => [la, ar]),
);

function tokensOf(normalized: string): string[] {
  return normalized.split(' ').filter((t) => t.length > 0);
}

/** First letter of an Arabic word → its Latin initial (Ahmed's rule:
 *  the vendor registers «محمد أحمد علي حسن» in Arabic, the receipt
 *  shows the recipient in English initials «M A A H»). */
export const ARABIC_INITIAL_LATIN: Record<string, string> = {
  ا: 'A',
  ب: 'B',
  ت: 'T',
  ث: 'TH',
  ج: 'G',
  ح: 'H',
  خ: 'KH',
  د: 'D',
  ذ: 'TH',
  ر: 'R',
  ز: 'Z',
  س: 'S',
  ش: 'SH',
  ص: 'S',
  ض: 'D',
  ط: 'T',
  ظ: 'Z',
  ع: 'A',
  غ: 'GH',
  ف: 'F',
  ق: 'Q',
  ك: 'K',
  ل: 'L',
  م: 'M',
  ن: 'N',
  ه: 'H',
  و: 'W',
  ي: 'Y',
};

/** Initials string of a name, always Latin: Latin words contribute
 *  their first letter; an all-caps Latin token («MAAH») contributes
 *  every letter; Arabic words contribute the mapped first letter.
 *  «محمد أحمد علي حسن» → «MAAH»; «M A A H» → «MAAH»; «M.A.A.H» → «MAAH». */
export function initialsOf(name: string): string {
  if (!name) return '';
  const out: string[] = [];
  // Tokenise the RAW name: an all-caps Latin token («MAAH») contributes
  // every letter; anything else contributes its first letter (mapped
  // when Arabic). Normalising first would lowercase «MAAH» → «maah»
  // and lose the all-caps signal, so the caps test runs on raw tokens.
  const rawTokens = String(name)
    .split(/[^A-Za-z\u0600-\u06FF]+/)
    .filter(Boolean);
  for (const raw of rawTokens) {
    if (/^[A-Z]{2,}$/.test(raw)) {
      for (const ch of raw) out.push(ch);
      continue;
    }
    const norm = normalizePersonName(raw);
    if (!norm) continue;
    const first = norm[0];
    if (/[a-z]/.test(first)) out.push(first.toUpperCase());
    else out.push(ARABIC_INITIAL_LATIN[first] ?? first.toUpperCase());
  }
  return out.join('');
}

/** Fuzzy person-name match. Accepts: exact token overlap, a shared
 *  first/last name, transliteration of a common name, initials match
 *  (exact or prefix — the receipt may show only the first two
 *  initials of a four-part name), or one name containing the other.
 *  Live examples (Ahmed): «محمد أحمد علي حسن» vs «M A A H» = MATCH;
 *  vs «M A» = MATCH (partial); vs «K S» = NO match. */
export function namesMatch(registered: string, ocr: string): boolean {
  const a = normalizePersonName(registered);
  const b = normalizePersonName(ocr);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) {
    const shorter = a.length <= b.length ? a : b;
    if (shorter.length >= 3) return true;
  }
  const aTokens = tokensOf(a);
  const bTokens = tokensOf(b);
  const translate = (t: string): string =>
    COMMON_NAME_TRANSLITERATION[t] ?? LATIN_TO_ARABIC[t] ?? t;
  for (const ta of aTokens) {
    for (const tb of bTokens) {
      if (ta === tb) return true;
      if (translate(ta) === tb || ta === translate(tb)) return true;
      if (translate(ta) === translate(tb) && translate(ta) !== ta) return true;
    }
  }
  // Cross-alphabet initials: «محمد أحمد علي حسن» → MAAH vs «M A» → MA.
  const ia = initialsOf(registered);
  const ib = initialsOf(ocr);
  if (ia && ib) {
    if (ia === ib) return true;
    const shorter = ia.length <= ib.length ? ia : ib;
    const longer = ia.length <= ib.length ? ib : ia;
    if (shorter.length >= 2 && longer.startsWith(shorter)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 4. Escalation math (pure — the deadline is derived, not stored)
// ---------------------------------------------------------------------------
export function escalationDeadline(submittedAt: Date | string): Date {
  const t = new Date(submittedAt).getTime();
  return new Date(t + RECEIPT_ESCALATION_HOURS * 60 * 60 * 1000);
}

/** Is a still-pending receipt past the vendor reply deadline? */
export function isReceiptEscalated(
  submittedAt: Date | string,
  now: Date = new Date(),
): boolean {
  return now.getTime() >= escalationDeadline(submittedAt).getTime();
}

// ---------------------------------------------------------------------------
// 5. Receipt-photo SHA-256 (server-side, fail-open on fetch failure)
// ---------------------------------------------------------------------------
export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Fetch a receipt photo's bytes for hashing, with SSRF guards
 *  (audit-api-edge M1, shared guard in ssrf-guard.ts): http(s)
 *  only, default ports only, no URL credentials, no redirects,
 *  5 s timeout, 5 MB streamed cap, and the host must resolve
 *  ONLY to public addresses — the production path connects to
 *  the validated IP itself (DNS pinning), so a rebinding host
 *  cannot answer public first and private on the fetch.
 *  Loopback/private targets are refused except in explicit
 *  local dev/test (NODE_ENV=test or ALLOW_LOOPBACK_RECEIPT_PHOTOS=1
 *  on a non-production-like env), where the local fake-storage /
 *  image servers live. Returns null on ANY failure (fail-open:
 *  the number check + vendor visual review still apply; an
 *  un-fetchable photo simply gets no hash).
 *  `fetchFn` is a test seam only — when injected, the same
 *  resolve-and-check runs first and the body is still streamed
 *  with the cap; production callers pass nothing and get the
 *  pinned fetch. */
export async function fetchReceiptPhotoBytes(
  url: string,
  fetchFn?: FetchFn,
): Promise<Buffer | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  // Adv5-sec P2-3 (same class): flag alone skipped every
  // private/reserved check — require a loopback-literal target.
  const allowLoopback = loopbackEscapeAllowed(
    url,
    isLocalDevEnv() &&
      (process.env.NODE_ENV === 'test' ||
        process.env.ALLOW_LOOPBACK_RECEIPT_PHOTOS === '1'),
  );
  try {
    if (!fetchFn) {
      const res = await fetchPinnedPublicUrl(url, {
        timeoutMs: RECEIPT_PHOTO_FETCH_TIMEOUT_MS,
        maxBytes: RECEIPT_PHOTO_MAX_BYTES,
        allowLoopback,
      });
      if (!res.ok || res.body.length === 0) return null;
      const ctype = String(res.headers?.['content-type'] ?? '').toLowerCase();
      if (
        ctype &&
        !ctype.startsWith('image/') &&
        !ctype.startsWith('application/octet-stream')
      )
        return null;
      return res.body;
    }
    await resolvePublicHost(parsed.hostname, { allowLoopback });
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => ctrl.abort(),
      RECEIPT_PHOTO_FETCH_TIMEOUT_MS,
    );
    try {
      const res = await fetchFn(url, {
        signal: ctrl.signal,
        redirect: 'manual',
      });
      if (!res.ok) return null;
      const ctype = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      if (
        ctype &&
        !ctype.startsWith('image/') &&
        !ctype.startsWith('application/octet-stream')
      )
        return null;
      const buf = await readResponseBodyCapped(res, RECEIPT_PHOTO_MAX_BYTES);
      if (!buf || buf.length === 0) return null;
      return buf;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}
