// Diarb Negm backend — entities (TypeORM + PostgreSQL)
// Design follows diarb-negm-phase1-analysis.md §4 (table names kept close to the
// analysis where practical). Money is stored as integer piasters? No — as numeric
// EGP with 2 decimals (type 'decimal'), matching the spec currency EGP.
import {
  Entity,
  PrimaryGeneratedColumn,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
  Check,
  ManyToOne,
  OneToMany,
  JoinColumn,
} from 'typeorm';

/** TIMESTAMP RULE (fix round 15, R-17, 2026-11-30) — every column that
 *  stores an INSTANT is `timestamptz`, never naive `timestamp` and never
 *  a bare @Column()/@CreateDateColumn() (whose Postgres default is
 *  naive `timestamp`). Root cause of the ~2h skew: the app pins
 *  TZ=Africa/Cairo while Postgres runs Etc/UTC. `createdAt`/`updatedAt`
 *  are written by Postgres `now()` (UTC wall) but node-postgres reads a
 *  naive wall back as process-local (Cairo) time, so every instant read
 *  −2h; columns written from a JS `new Date()` round-tripped correctly
 *  only by accident (pg serialises the Cairo wall, Postgres ignores the
 *  offset on naive input, the same mis-read subtracts it back). With
 *  `timestamptz` both write paths read back the exact instant whatever
 *  the session/process timezone is. Calendar DAYS stay `type: 'date'`
 *  (string) — they are not instants. A pre-boot converter in main.ts
 *  migrates pre-existing live rows with the correct USING clause per
 *  write path (see main.ts `convertLegacyTimestamps`). */
export type Role = 'customer' | 'vendor' | 'courier' | 'admin';
export type UserStatus = 'active' | 'blocked' | 'suspended' | 'banned';
export type PaymentMethod =
  | 'vodafone_cash'
  | 'etisalat_cash'
  | 'orange_cash'
  | 'instapay'
  | 'bank_transfer'
  | 'cash_on_delivery'
  | 'cash_on_site'
  | 'card_gateway';
// 'visa' | 'mastercard' are NOT method codes. Ahmed 2026-12-16:
// card payment is a hosted-gateway foundation, OFF and hidden from
// everyone until he personally activates it after a real gateway is
// ready. Only then may a vendor include/exclude 'card_gateway' in his
// own payment methods (new vendors see the option while activated),
// for all transaction types. While OFF it is never offered.
/** Current visible methods: cash, wallet, InstaPay, bank account.
 *  'card_gateway' exists in the type only for the hidden foundation;
 *  every offer path gates it on owner activation + vendor inclusion. */
export type OrderStatus =
  | 'awaiting_payment_confirmation'
  | 'new'
  | 'confirmed'
  | 'preparing'
  | 'with_courier'
  | 'on_way'
  | 'delivered'
  | 'cancelled';
export type PaymentStatus =
  | 'awaiting_payment_confirmation'
  | 'receipt_submitted'
  | 'paid'
  | 'partially_paid'
  | 'pending_cod'
  | 'refunded';
export type BookingStatus =
  | 'awaiting_payment_confirmation'
  | 'confirmed'
  | 'cancelled'
  | 'completed'
  | 'no_show';
export type DeliveryStatus =
  'pending' | 'accepted' | 'picked_up' | 'on_way' | 'delivered' | 'cancelled';
export type VendorStatus = 'pending' | 'approved' | 'rejected' | 'suspended';
export type CourierStatus =
  'pending_approval' | 'approved' | 'rejected' | 'suspended';
export type SubscriptionStatus =
  'active' | 'grace' | 'past_due' | 'suspended' | 'cancelled';
export type BadgeStatus =
  'unverified' | 'docs_pending' | 'verified' | 'trusted' | 'premium_partner';
export type TicketType =
  | 'order_issue'
  | 'booking_issue'
  | 'payment'
  | 'delivery'
  | 'account'
  | 'other';
/** R47 (a) — the ticket's own category as the user chose it in the Help
 *  Center form: complaint (شكوى) / suggestion (اقتراح) / inquiry (استفسار).
 *  This is NOT the problem kind (TicketType: order/booking/payment/…) —
 *  it is the label both «تذاكري» and the admin «الدعم» list display. */
export type TicketCategory = 'complaint' | 'suggestion' | 'inquiry';
export type TicketStatus =
  | 'new'
  | 'under_review'
  | 'in_progress'
  | 'waiting_customer'
  | 'resolved'
  | 'closed';
export type TicketPriority = 'low' | 'medium' | 'high' | 'urgent';
export type TaskStatus =
  'open' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
export type TaskSourceType = 'complaint' | 'order' | 'booking' | 'ops_issue';
export type AdStatus =
  'pending' | 'approved' | 'rejected' | 'stopped' | 'banned';
export type AdPackage = 'weekly' | 'monthly';
/** Ad payment state (D-05 campaigns): the payment state of a paid
 *  campaign's package. 'unpaid' = package price due and not yet
 *  evidenced; 'receipt_submitted' = the poster sent a transfer
 *  receipt, waiting for the owner to confirm; 'verified' = the
 *  owner confirmed the receipt; 'paid' = legacy value (kept for
 *  existing rows). Estate listings are free (no per-ad fee) and
 *  always carry 'unpaid' with no price due — nothing is gated on it. */
export type AdPaymentStatus =
  'unpaid' | 'receipt_submitted' | 'verified' | 'paid';
/** R35 (D-01) — the «النوع» values the estate form offers. An ad is an
 *  estate listing iff its targetSectionId is the real-estate category
 *  OR its adType is one of these (the frontend estate form only
 *  offers these five; the classified form's AD_TYPES has none of
 *  them, so the two signals never collide). */
export const ESTATE_AD_TYPES: string[] = [
  'شقة للبيع',
  'شقة للإيجار',
  'أرض للبيع',
  'محل للإيجار',
  'مكتب إداري',
  // adv5 classifieds P1-9: free-listings.ts already counted these
  // three inside the free-two estate scope; omitting them here made
  // a resident «عقارات» listing pay the package AND consume a free
  // slot. One classification list for both rules.
  'عقارات',
  'أراضي',
  'محلات',
];
/** قسم السيارات (أحمد 2026-12-09) — «النوع» بتاع إعلانات بيع
 *  السيارات (مستعملة/جديدة): إعلان بيع سيارة بلا رسم نشر زي
 *  العقارات (معفي من باقة D-05) تحت اشتراك التاجر — بلا رسم لكل
 *  إعلان؛ التواصل مجاني للعميل. التأجير والورشة مش إعلانات بيع
 *  أصلًا (حجز/تواصل). */
export const CARS_SALE_AD_TYPES: string[] = ['سيارات ومركبات', 'سيارات جديدة'];
/** Fix round 14 (B4 — notes 36 + 12): the ONE ads section (merged
 *  «الإعلانات المبوبة», fix round 15 R-18 — it replaced the two legacy
 *  activities «إعلانات أهالي ديرب» + «سوق ديرب المستعمل») carries a
 *  «النوع» (type) field. The list is deliberately LONG and GENERAL
 *  (~26 types) so ANY ad can pick a suitable type title — never just
 *  5–6. The frontend reads it from GET /ads/types; createAd rejects a
 *  type outside this list (400). */
export const AD_TYPES: string[] = [
  'بيع',
  'شراء',
  'إيجار',
  'خدمة',
  'عرض عمل',
  'مطلوب موظف',
  'مفقودات',
  'موجودات',
  'مناسبة',
  'سيارات ومركبات',
  'سيارات جديدة',
  'موبايلات',
  'أثاث مستعمل',
  'أجهزة كهربائية',
  'إلكترونيات',
  'ملابس',
  'عقارات',
  'أراضي',
  'محلات',
  'حيوانات',
  'مستلزمات أطفال',
  'أدوات منزلية',
  'كتب وتعليم',
  'رياضة',
  'صحة',
  'إعلان عام',
  'أخرى',
];
/** Viewing-request status: pending (new) / confirmed (owner confirmed
 *  the slot) / cancelled (customer or owner cancelled) / rejected
 *  (owner declined). Only pending/confirmed block the slot. */
export type ViewingStatus =
  | 'pending'
  | 'confirmed'
  | 'cancelled'
  | 'rejected'
  // adv5 classifieds P1-8: a past pending/confirmed request expires
  // instead of counting against the user forever.
  | 'expired';
export type EmployeeAccountStatus =
  'active' | 'suspended' | 'on_leave' | 'terminated';

/** Vendor direct-payment details (Ahmed 2026-11-25 20:07).
 *  The vendor registers ONLY the methods he actually has. Money goes
 *  DIRECTLY to the vendor — the platform never holds customer money.
 *  S4b (Ahmed) — every method carries TWO fields: the NUMBER and the
 *  NAME as it appears on the wallet/account (the account-holder name
 *  the payer sees when paying). The name is required with the number:
 *  the system checks the OCR-read recipient name against it.
 *  فكرة 3 (أحمد 2026-12-10): «اسم صاحب الحساب لازم يظهر للعميل لان
 *  العميل لما بييجي يدفع بيكتب اول اسمين م اسم صاحب الحساب دا لو
 *  تحويل بنكي» — the BANK account-holder name (bankAccountName) IS
 *  shown to the paying customer with the bank name + account number.
 *  Wallet / InstaPay holder names stay private (never returned to a
 *  customer — see paymentDetailForMethod).
 *  Legacy rows with a number but no name skip the name check quietly
 *  (no false warning) and the vendor is nudged to complete the name. */
export interface PaymentDetails {
  bankAccount?: string;
  /** اسم البنك (مثال: البنك الأهلي المصري) — يكتبه التاجر مع رقم
   *  الحساب واسم صاحب الحساب (أحمد 2026-12-08). يظهر للعميل مع رقم
   *  الحساب في شاشة الدفع عشان يعرف يحوّل على أنهو بنك. واسم صاحب
   *  الحساب (bankAccountName) يظهر للعميل معاه كمان (أحمد 2026-12-10
   *  فكرة 3) عشان يكتب أول اسمين منه وهو بيحوّل. */
  bankName?: string;
  bankAccountName?: string;
  wallets?: { vodafone?: string; etisalat?: string; orange?: string };
  walletNames?: { vodafone?: string; etisalat?: string; orange?: string };
  instapay?: string;
  instapayName?: string;
}

/** The ONLY direct-payment methods (customer transfers from his own app). */
export const DIRECT_PAYMENT_METHODS: PaymentMethod[] = [
  'vodafone_cash',
  'etisalat_cash',
  'orange_cash',
  'instapay',
  'bank_transfer',
];

/** R63 — the methods a vendor may explicitly enable: the five direct
 *  methods + cash on delivery. `cash_on_site` is never offered
 *  (availablePaymentMethods never returns it) and is not enableable;
 *  no card / Fawry code exists anywhere. */
export const CARD_GATEWAY_METHOD: PaymentMethod = 'card_gateway';
/** Online methods once card is activated and vendor-included. Card is
 *  deliberately NOT in DIRECT_PAYMENT_METHODS: no vendor number, no
 *  receipt/OCR flow — hosted checkout + signed webhook only. */
export const ONLINE_PAYMENT_METHODS: PaymentMethod[] = [
  ...DIRECT_PAYMENT_METHODS,
  CARD_GATEWAY_METHOD,
];
export const ENABLEABLE_PAYMENT_METHODS: PaymentMethod[] = [
  ...DIRECT_PAYMENT_METHODS,
  CARD_GATEWAY_METHOD,
  'cash_on_delivery',
];

/** سياسة دفع الحجوزات للتاجر (Ahmed 2026-12-08 20:24 + 20:29):
 *  4 اختيارات يختار التاجر واحدًا منها — كله أونلاين، كله كاش،
 *  جزء أونلاين + الباقي كاش عند الحضور، جزء أونلاين + الباقي
 *  أونلاين عند الحضور. */
export type VendorPaymentMode =
  'online_full' | 'cash_full' | 'split_cash' | 'split_online';
export const VENDOR_PAYMENT_MODES: VendorPaymentMode[] = [
  'online_full',
  'cash_full',
  'split_cash',
  'split_online',
];
/** طريقة تحصيل الباقي في التقسيم: كاش عند الحضور أو أونلاين عند الحضور. */
export type BalanceMethod = 'cash_on_delivery' | 'online';
/** حدود مبلغ العربون اللي التاجر بيحدده (جنيه): 10 حد أدنى معقول
 *  (يمنع عربون رمزي بجنيه)، و100000 حد أعلى (يمنع غلطة كتابة). */
export const VENDOR_DEPOSIT_MIN_EGP = 10;
export const VENDOR_DEPOSIT_MAX_EGP = 100000;
/** R3-D206 — قرار السقف لا الرفض: العربون المضبوط (10–100000)
 *  قد يفوق إجمالي حجز بعينه (خدمة رخيصة عند تاجر عربونه كبير
 *  لحجوزات أغلى)؛ الرفض عند الإعداد مستحيل بلا إجمالي، وعند
 *  الحجز يعاقب العميل على ضبط التاجر ويكسر سابقة القاعة
 *  المسقوفة. فالعربون الفعلي لأي حجز = min(المضبوط، الإجمالي)
 *  في اللقطة والعرض وتوقع الإيصال — لا مستحق أونلاين فوق
 *  الإجمالي أبدًا، وعند التساوي يصير الدفع كاملًا بلا باقٍ. */
export function cappedDepositAmount(deposit: unknown, total: unknown): number {
  const dep = Number(deposit ?? 0);
  const tot = Number(total ?? 0);
  if (!Number.isFinite(dep) || dep <= 0) return 0;
  if (!Number.isFinite(tot) || tot <= 0) return 0;
  return Math.min(dep, tot);
}
/** الوضع الافتراضي لتاجر لسه محددش سياسته: كله أونلاين. */
export const DEFAULT_VENDOR_PAYMENT_MODE: VendorPaymentMode = 'online_full';
/** الوضع الفعلي لتاجر: NULL (لسه محددش) = الافتراضي. */
export function vendorPaymentMode(
  v: { paymentMode?: VendorPaymentMode | null } | null | undefined,
): VendorPaymentMode {
  return v && VENDOR_PAYMENT_MODES.includes(v.paymentMode as VendorPaymentMode)
    ? (v.paymentMode as VendorPaymentMode)
    : DEFAULT_VENDOR_PAYMENT_MODE;
}
/** هل الوضع ده تقسيم (عربون + باقي)؟ */
export function isSplitPaymentMode(
  mode: VendorPaymentMode | null | undefined,
): boolean {
  return mode === 'split_cash' || mode === 'split_online';
}
/** طريقة تحصيل الباقي لوضعٍ ما (null للكامل — مفيش باقي أصلًا). */
export function balanceMethodForMode(
  mode: VendorPaymentMode | null | undefined,
): BalanceMethod | null {
  if (mode === 'split_cash') return 'cash_on_delivery';
  if (mode === 'split_online') return 'online';
  return null;
}

/** أنواع أماكن الألعاب (قسم «الخروجات والألعاب»، 2026-12-09):
 *  ملاهي أطفال، بلايستيشن، بولينج — والقائمة قابلة للإضافة: أي نص
 *  حر (حتى 40 حرفًا) يتقبل كنوع جديد، فيظهر كخيار تصفية في القسم.
 *  القيم المخزنة مفاتيح لاتينية؛ العربي للعرض بس. */
export const OUTINGS_VENUE_TYPES = [
  'kids_play',
  'playstation',
  'bowling',
  'other',
] as const;
export type OutingsVenueType = (typeof OUTINGS_VENUE_TYPES)[number];
export const OUTINGS_VENUE_TYPE_LABELS_AR: Record<string, string> = {
  kids_play: 'ملاهي أطفال',
  playstation: 'بلايستيشن',
  bowling: 'بولينج',
  other: 'نوع آخر',
};
/** طوّل النوع الحر: أي نوع جديد أطول من كده يترفض (400) عند الحفظ. */
export const OUTINGS_SUBTYPE_MAX_LEN = 40;
/** وحّد نوع مكان الألعاب: مفتاح معروف يرجع كمفتاح، والتسمية العربية
 *  المعروفة ترجع لمفتاحها، وأي نص حر نظيف يرجع كما هو (ليظهر كما كُتب).
 *  فاضي/غير نص = null (بلا نوع). الطول يُفحص عند الحفظ، مش هنا. */
export function normalizeOutingsSubtype(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (!t) return null;
  if ((OUTINGS_VENUE_TYPES as readonly string[]).includes(t)) return t;
  for (const [key, label] of Object.entries(OUTINGS_VENUE_TYPE_LABELS_AR)) {
    if (label === t) return key;
  }
  return t;
}
/** التسمية العربية لنوع مكان ألعاب مخزّن (مفتاح معروف أو نص حر). */
export function outingsSubtypeLabelAr(
  subtype: string | null | undefined,
): string | null {
  if (!subtype) return null;
  return OUTINGS_VENUE_TYPE_LABELS_AR[subtype] ?? subtype;
}

/** Return ONLY the vendor payment detail for the chosen method — never the whole object. */
export function paymentDetailForMethod(
  method: PaymentMethod,
  d: PaymentDetails | null | undefined,
  /** R63 — the vendor's explicit enabled list (null/undefined =
   *  legacy derive mode: no gate). A method that is explicitly
   *  disabled returns null even when its number is still stored
   *  (D2: disabling keeps the number). */
  enabled?: PaymentMethod[] | null,
): {
  method: PaymentMethod;
  label: string;
  value: string;
  bankName?: string;
  bankAccountName?: string;
} | null {
  if (!d) return null;
  if (enabled && !enabled.includes(method)) return null;
  switch (method) {
    case 'vodafone_cash':
      return d.wallets?.vodafone
        ? { method, label: 'Vodafone Cash', value: d.wallets.vodafone }
        : null;
    case 'etisalat_cash':
      return d.wallets?.etisalat
        ? { method, label: 'Etisalat Cash', value: d.wallets.etisalat }
        : null;
    case 'orange_cash':
      return d.wallets?.orange
        ? { method, label: 'Orange Cash', value: d.wallets.orange }
        : null;
    case 'instapay':
      return d.instapay
        ? { method, label: 'InstaPay', value: d.instapay }
        : null;
    case 'bank_transfer': {
      // اسم البنك + اسم صاحب الحساب يرجعوا مع الرقم — العميل يشوف
      // «البنك + رقم الحساب + اسم صاحب الحساب» في شاشة الدفع (اسم
      // البنك: أحمد 2026-12-08؛ اسم صاحب الحساب: أحمد 2026-12-10
      // فكرة 3 — بيكتب أول اسمين منه وهو بيحوّل).
      // Audit R1-A (F-A1): a legacy NESTED bankAccount object must
      // never be returned as `value`. Emit only the account-number
      // string (+ bank name + holder name as flat fields).
      const raw: unknown = d.bankAccount;
      const nested =
        raw && typeof raw === 'object'
          ? (raw as {
              accountNumber?: unknown;
              bankName?: unknown;
              accountHolderName?: unknown;
            })
          : null;
      const num = typeof raw === 'string' ? raw : nested?.accountNumber;
      if (!num || typeof num !== 'string') return null;
      const out: {
        method: PaymentMethod;
        label: string;
        value: string;
        bankName?: string;
        bankAccountName?: string;
      } = { method, label: 'Bank account', value: num };
      const bn =
        d.bankName?.trim() ||
        (typeof nested?.bankName === 'string' ? nested.bankName.trim() : '');
      if (bn) out.bankName = bn;
      const holder =
        d.bankAccountName?.trim() ||
        (typeof nested?.accountHolderName === 'string'
          ? nested.accountHolderName.trim()
          : '');
      if (holder) out.bankAccountName = holder;
      return out;
    }
    default:
      return null;
  }
}

/** S4b — the REGISTERED account-holder name for one method, or null
 *  when the vendor never recorded it (legacy rows) or the method is
 *  explicitly disabled. Used by the vendor himself, the owner, and
 *  the server-side OCR payee check. (The BANK holder name is ALSO
 *  shown to the paying customer — فكرة 3، أحمد 2026-12-10 — via
 *  paymentDetailForMethod; wallet/InstaPay names never are.) */
export function paymentDetailNameForMethod(
  method: PaymentMethod,
  d: PaymentDetails | null | undefined,
  enabled?: PaymentMethod[] | null,
): string | null {
  if (!d) return null;
  if (enabled && !enabled.includes(method)) return null;
  switch (method) {
    case 'vodafone_cash':
      return d.walletNames?.vodafone?.trim() || null;
    case 'etisalat_cash':
      return d.walletNames?.etisalat?.trim() || null;
    case 'orange_cash':
      return d.walletNames?.orange?.trim() || null;
    case 'instapay':
      return d.instapayName?.trim() || null;
    case 'bank_transfer': {
      const raw: unknown = d.bankAccount;
      const nested =
        raw && typeof raw === 'object'
          ? (raw as { accountHolderName?: unknown })
          : null;
      return (
        d.bankAccountName?.trim() ||
        (typeof nested?.accountHolderName === 'string'
          ? nested.accountHolderName.trim() || null
          : null)
      );
    }
    default:
      return null;
  }
}

export function availablePaymentMethods(
  d: PaymentDetails | null | undefined,
  /** R63 — the vendor's explicit enabled list (null/undefined =
   *  legacy derive mode: cash + every direct method with a number).
   *  An explicit list returns enabled ∩ has-number, in canonical
   *  order (cash first, then the DIRECT_PAYMENT_METHODS order), so a
   *  kept number can never leak into checkout while disabled (D2). */
  enabled?: PaymentMethod[] | null,
  /** Card appears ONLY when Ahmed has activated the gateway AND the
   *  vendor explicitly included it. Default false = hidden. Legacy
   *  null lists never gain card implicitly; the vendor opts in. */
  cardGatewayActive = false,
): PaymentMethod[] {
  if (enabled) {
    const out: PaymentMethod[] = [];
    if (enabled.includes('cash_on_delivery')) out.push('cash_on_delivery');
    for (const m of DIRECT_PAYMENT_METHODS) {
      if (enabled.includes(m) && paymentDetailForMethod(m, d)) out.push(m);
    }
    if (cardGatewayActive && enabled.includes(CARD_GATEWAY_METHOD))
      out.push(CARD_GATEWAY_METHOD);
    return out;
  }
  const out: PaymentMethod[] = ['cash_on_delivery'];
  if (!d) return out;
  if (d.wallets?.vodafone) out.push('vodafone_cash');
  if (d.wallets?.etisalat) out.push('etisalat_cash');
  if (d.wallets?.orange) out.push('orange_cash');
  if (d.instapay) out.push('instapay');
  if (d.bankAccount) out.push('bank_transfer');
  return out;
}

/** R63 (D6) — payment-number formats, permissive: wallets are
 *  Egyptian mobiles (01 + 9 digits); InstaPay is a mobile OR a
 *  handle (3–64 chars, letters/digits/._-, optional @ — the seed's
 *  `chef@instapay` shape); a bank account is 8–34 alphanumerics
 *  (EG IBAN or account no.). */
export const WALLET_NUMBER_RE = /^01[0-9]{9}$/;
export const INSTAPAY_VALUE_RE = /^@?[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/;
export const BANK_ACCOUNT_RE = /^[A-Za-z0-9]{8,34}$/;

/** R63 (D6) — is this value well-formed for the method? Cash has
 *  no number and is never checked here. */
export function paymentMethodValueValid(
  method: PaymentMethod,
  value: string,
): boolean {
  const v = (value ?? '').trim();
  switch (method) {
    case 'vodafone_cash':
    case 'etisalat_cash':
    case 'orange_cash':
      return WALLET_NUMBER_RE.test(v);
    case 'instapay':
      return v.length >= 3 && v.length <= 64 && INSTAPAY_VALUE_RE.test(v);
    case 'bank_transfer':
      return BANK_ACCOUNT_RE.test(v);
    default:
      return false;
  }
}

/** R63 — validate a payment-details save (server, authoritative).
 *  `enabled` is the explicit list when supplied (null/undefined =
 *  legacy derive mode). Returns the first problem as a message, or
 *  null when the save is valid. Checks, in order: the list is an
 *  array of known enableable codes only (no cash_on_site / fawry /
 *  card / duplicates); at least one method stays enabled (D3);
 *  every enabled non-cash method has a number; every number that
 *  will actually be offered is well-formed (D6). A number kept for
 *  a DISABLED method is inert data and is never format-checked, so
 *  disabling never forces a re-type (D2). */
/** سياسة دفع الحجوزات للتاجر (Ahmed 2026-12-08 20:24 + 20:29) —
 *  تحقق خادم من اختيار التاجر. `mode` هو الوضع الجديد (null /
 *  undefined = «سيب الوضع الحالي» — مفيش تحقق إضافي على وضع قديم
 *  متسجّل). `depositAmount` مبلغ العربون الجديد (null = سيبه).
 *  القواعد: الوضع لازم من الأربعة؛ التقسيم لازم معاه عربون
 *  (10–100000 جنيه) ولازم طريقة أونلاين مفعّلة (العربون بيتدفع
 *  أونلاين دائمًا)؛ كله-كاش لازم الكاش يكون مفعّل؛ كله-أونلاين
 *  لازم طريقة أونلاين مفعّلة. بترمي Error برسالة عربية عند أول
 *  مشكلة (موقع الاستدعاء بيحوّلها لـ BadRequestException) وبتكمل
 *  من غير خطأ لو السياسة سليمة. */
export function validateVendorPaymentPolicy(
  mode: unknown,
  depositAmount: unknown,
  details: PaymentDetails | null | undefined,
  enabled?: PaymentMethod[] | null,
  cardGatewayActive = false,
): void {
  // Gap audit 2026-12-15 (money): a deposit value being stored is
  // bounded 10–100000 EGP whatever the mode — before this, setting
  // depositAmount=5 (or 200000) with mode null/online_full/cash_full
  // stored it unchecked, and it later snapshotted into split orders
  // once the mode flipped without re-typing the amount. Null/absent
  // stays «no deposit». A legacy out-of-bound stored value surfaces
  // here on the next payment save with this named message (set a
  // valid amount or clear it) instead of silently pricing orders.
  if (
    depositAmount !== undefined &&
    depositAmount !== null &&
    depositAmount !== ''
  ) {
    const dep = Number(depositAmount);
    if (!Number.isFinite(dep)) throw new Error('مبلغ العربون لازم يكون رقمًا');
    if (dep < VENDOR_DEPOSIT_MIN_EGP)
      throw new Error(
        `مبلغ العربون لازم يكون ${VENDOR_DEPOSIT_MIN_EGP} جنيه على الأقل`,
      );
    if (dep > VENDOR_DEPOSIT_MAX_EGP)
      throw new Error(
        `مبلغ العربون لازم يكون ${VENDOR_DEPOSIT_MAX_EGP} جنيه على الأكثر`,
      );
  }
  if (mode === undefined || mode === null) return;
  if (
    typeof mode !== 'string' ||
    !VENDOR_PAYMENT_MODES.includes(mode as VendorPaymentMode)
  ) {
    throw new Error(
      `طريقة دفع غير معروفة: ${typeof mode === 'string' || typeof mode === 'number' ? String(mode) : typeof mode}`,
    );
  }
  const m = mode as VendorPaymentMode;
  const offered = availablePaymentMethods(
    details ?? {},
    enabled ?? null,
    cardGatewayActive,
  );
  const hasDirect = offered.some((x) => ONLINE_PAYMENT_METHODS.includes(x));
  const hasCash = offered.includes('cash_on_delivery');
  if (m === 'online_full' && !hasDirect) {
    throw new Error(
      'الدفع الكامل أونلاين يحتاج طريقة أونلاين مفعّلة واحدة على الأقل',
    );
  }
  if (m === 'cash_full' && !hasCash) {
    throw new Error('الدفع الكامل كاش يحتاج «الدفع عند الاستلام» مفعّلًا');
  }
  if (isSplitPaymentMode(m)) {
    if (!hasDirect) {
      throw new Error(
        'الدفع الجزئي يحتاج طريقة أونلاين مفعّلة — العربون بيتدفع أونلاين دائمًا',
      );
    }
    if (
      depositAmount === undefined ||
      depositAmount === null ||
      depositAmount === ''
    ) {
      throw new Error('الدفع الجزئي يحتاج مبلغ عربون — حدد مبلغ العربون');
    }
    // Bounds already enforced above for any stored deposit value.
  }
}

export function validateVendorPaymentSave(
  d: PaymentDetails | null | undefined,
  enabled?: PaymentMethod[] | null,
): string | null {
  const details = d ?? {};
  if (enabled !== undefined && enabled !== null) {
    if (!Array.isArray(enabled))
      return 'قائمة طرق الدفع المفعّلة يجب أن تكون قائمة';
    const seen = new Set<string>();
    for (const m of enabled) {
      if (typeof m !== 'string' || !ENABLEABLE_PAYMENT_METHODS.includes(m)) {
        return `طريقة دفع غير معروفة: ${String(m)}`;
      }
      if (seen.has(m)) return `طريقة دفع مكررة: ${m}`;
      seen.add(m);
    }
    if (enabled.length === 0) return 'يجب تفعيل طريقة دفع واحدة على الأقل';
    for (const m of enabled) {
      if (m === 'cash_on_delivery' || m === CARD_GATEWAY_METHOD) continue;
      if (!paymentDetailForMethod(m, details)) {
        return `طريقة الدفع '${m}' تحتاج رقمًا مسجلًا`;
      }
    }
  }
  for (const m of availablePaymentMethods(details, enabled ?? null, true)) {
    if (m === 'cash_on_delivery' || m === CARD_GATEWAY_METHOD) continue;
    const detail = paymentDetailForMethod(m, details);
    if (detail && !paymentMethodValueValid(m, detail.value)) {
      return `الرقم المسجل لطريقة الدفع '${m}' غير صحيح`;
    }
    // S4b (Ahmed) — the account-holder NAME is mandatory with the
    // number: the OCR payee check compares the receipt's recipient
    // name against it. A number without a name is refused on save
    // (legacy rows already stored without a name keep working — the
    // name check simply skips them — but any fresh save must complete
    // the name, so legacy gaps close the next time the vendor edits).
    if (detail && !paymentDetailNameForMethod(m, details, enabled ?? null)) {
      return `طريقة الدفع '${m}' تحتاج اسم صاحب الحساب كما يظهر على المحفظة/الحساب`;
    }
    // اسم البنك (أحمد 2026-12-08) — التاجر يكتب البنك مع رقم الحساب
    // واسم صاحب الحساب؛ العميل لازم يشوف اسم البنك مع الرقم عشان
    // يعرف يحوّل على أنهو بنك. نفس قاعدة S4b: إجباري في أي حفظ جديد
    // لما الطريقة معروضة (صفوف قديمة بلا اسم بنك تفضل شغالة لحد ما
    // التاجر يعدّل — والحفظ الجديد لازم يكمّلها).
    if (m === 'bank_transfer' && detail) {
      const bn = (details.bankName ?? '').trim();
      if (!bn) {
        // F-I1 (audit-decisions-6): رسالتا حارس البنك عربي متسق
        // مع باقي رسائل التحقق دي — الإنجليزي كان الاستثناء الوحيد.
        return `طريقة الدفع 'bank_transfer' تحتاج اسم البنك`;
      }
      if (bn.length < 2 || bn.length > 60) {
        return `اسم البنك غير صحيح لطريقة الدفع 'bank_transfer'`;
      }
    }
  }
  return null;
}

@Entity('users')
@Index(['phone'], { unique: true })
// Fix round 10 (duplicate-email race): the email had NO unique
// constraint, so two parallel POST /auth/register-email calls both
// passed the check-then-insert guard and created two accounts for one
// address (verified live 2026-11-29: two parallel registers -> two
// 201s). The DB constraint is the backstop; registerEmail also maps
// the 23505 violation to 400 'Email already registered'. A boot heal
// (main.ts, dedupeDuplicateEmails) nulls pre-existing duplicates
// BEFORE synchronize creates this index, so the deploy cannot fail
// on a duplicate left behind by the race.
@Index(['email'], { unique: true })
@Index('IDX_arch2_users_custom_role', ['customRoleId'])
@Index('IDX_dbh_users_scope_vendor', ['scopeVendorId'])
export class User {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  /** Phone is the login identity for the phone path. NULL for email-only
   *  accounts (registered by name + email, the app's signup form). */
  @Column({ type: 'varchar', nullable: true }) phone?: string | null;
  // Adv5-sec P2-5: select:false — a future `return user` /
  // relation load must not silently leak the hash. The ONLY
  // readers (bcrypt.compare sites) load explicitly via
  // userSelectWithPasswordHash(); save() skips undefined
  // properties, so entities loaded without it never wipe it.
  @Column({ select: false }) passwordHash!: string;
  @Column() fullName!: string;
  /** Vendor titles + customer honorifics (Ahmed 2026-12-06): the
   *  recorded gender of this person — 'male' | 'female' | null
   *  (NULL = unknown, no backfill, NEVER inferred from a name).
   *  Lives on User, not Vendor: one user can own several vendors
   *  (different professions → different titles per vendor), and the
   *  same field serves the customer honorific («السيد/السيدة»).
   *  Added by synchronize (house style, no SQL migration). */
  @Column({ type: 'varchar', nullable: true }) gender?:
    'male' | 'female' | null;
  /** P1-6 i18n-extra: لغة واجهة المستخدم على الخادم (push/بريد).
   *  NULL = عربي افتراضيًا؛ الواجهة تحدّثها مع تبديل اللغة. */
  @Column({ type: 'varchar', nullable: true }) preferredLang?:
    'ar' | 'en' | null;
  @Column({ type: 'varchar', default: 'customer' }) role!: Role;
  @Column({ type: 'varchar', default: 'active' }) status!: UserStatus;
  /** R35 (D-23) — owner toggle: may this user write reviews/ratings?
   *  Default true. The owner flips it from the admin panel («الأدوار
   *  والصلاحيات»); POST /reviews enforces it SERVER-side — the old
   *  browser-only `canReview` flag could not affect what anyone else
   *  saw, because reviews never left localStorage. */
  @Column({ default: true }) canReview!: boolean;
  /** إيقاف التقييم لمدة (أحمد 2026-12-15): تاريخ انتهاء الإيقاف —
   *  بعده canReview يرجع مسموحًا تلقائيًا. NULL = إيقاف دائم.
   *  Migration: prio-roles-grant-duration.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  canReviewExpiresAt?: Date | null;
  /** True once the user completed the 6-digit email activation code flow
   *  (POST /auth/verify-email). Email login is rejected until then. */
  @Column({ default: false }) emailVerified!: boolean;
  /** R35 (S11-D-01) — phone-path activation, the mirror of emailVerified:
   *  true once the user completed the 6-digit PHONE activation code flow
   *  (POST /auth/verify-phone). Phone login is rejected until then, and
   *  the JwtAuthGuard refuses service to any unactivated account, so a
   *  phone-registered account can no longer order/book via direct API
   *  without ever activating. Owner-vouched accounts (seed fixtures,
   *  owner-created employee accounts) are created with this true. */
  @Column({ default: false }) phoneVerified!: boolean;
  /** Role-audit fix round (F27) — HOW this account was activated, so the
   *  UI never claims «مفعّل بكود التفعيل» for an account the owner
   *  activated by hand. 'code' = the 6-digit email/phone code flow
   *  (POST /auth/verify-email | verify-phone); 'manual' = an owner
   *  vouch (manual activation, owner password reset, owner-seeded
   *  fixture, owner-created employee account). NULL = unknown (rows
   *  created before this column) — the UI then says just «مفعّل».
   *  First activation wins: a later vouch/code never overwrites the
   *  method that first activated the account. Added by synchronize
   *  (house style, no SQL migration). */
  @Column({ type: 'varchar', nullable: true }) activationMethod?:
    'code' | 'manual' | null;
  /** True while a temporary password (employee temp password or an admin
   *  reset) is in force — the user MUST change it on next login. */
  @Column({ default: false }) mustChangePassword!: boolean;
  /** R56 (NEW-3) — token version: bumped by POST /auth/logout so the
   *  JWTs of the ended session stop working. Every issued JWT carries
   *  `tv` = this value at sign time; JwtAuthGuard rejects a token whose
   *  `tv` no longer matches (a token without `tv` — issued before this
   *  change — counts as version 0, so pre-existing sessions survive the
   *  deploy untouched and are still killed by their next logout). One
   *  integer column, no revocation table, no per-token rows to clean up.
   *  A logout revokes ALL of the user's sessions at once (all devices),
   *  which matches the spec's single-session-per-account logout model. */
  @Column({ default: 0 }) tokenVersion!: number;
  /** Team B (offline logout) — sha256 of the current session's
   *  revocation nonce (JWT `lo` claim); the nonce itself is never
   *  stored. Lets POST /auth/logout-pending complete an offline
   *  logout after the client destroyed its bearer token. Cleared on
   *  logout, overwritten on every sign-in. Migration:
   *  offline-logout-nonce.sql (run before deploying this code). */
  @Column({ type: 'varchar', nullable: true, select: false })
  logoutNonceHash?: string | null;
  /** R35 F-Ads — owner toggle for one user's right to post classified/
   *  estate/car ads (PATCH /admin/users/:id/can-ads). Mirrors
   *  F-Reviews' User.canReview pattern exactly. Default true; the
   *  owner account can never be switched off. POST /ads enforces it
   *  server-side on every create. */
  @Column({ default: true }) canAds!: boolean;
  /** إيقاف الإعلانات لمدة — زي canReviewExpiresAt بالظبط. */
  @Column({ type: 'timestamptz', nullable: true })
  canAdsExpiresAt?: Date | null;
  /** S4b — fake-receipt strikes: how many of this customer's payment
   *  confirmations were rejected AS FAKE (reasonCode 'fake' — a forged
   *  / someone-else's receipt, not a merely unclear one). 2 strikes →
   *  flagged for the owner; 3rd → online payment locked (cash only)
   *  until the owner reviews (POST /admin/users/:id/unlock-online-pay).
   *  Every strike is also an audit-log row (customer.receipt_strike).
   *  Added by synchronize (house style, no SQL migration). */
  @Column({ default: 0 }) receiptFraudStrikes!: number;
  /** S4b — online payment locked for this customer (cash only): set
   *  automatically on the 3rd fake-receipt strike; cleared only by the
   *  owner. Enforced server-side at order/booking creation with a
   *  direct method AND at receipt submission; /auth/me exposes it so
   *  the UI hides online methods for a locked customer. */
  @Column({ default: false }) onlinePayLocked!: boolean;
  @Column({ type: 'timestamptz', nullable: true })
  onlinePayLockedAt?: Date | null;
  @Column({ type: 'varchar', nullable: true }) onlinePayLockReason?:
    string | null;
  /** Custom staff role (e.g. vendor receptionist with limited permissions).
   *  When set, the user's effective permissions come from this role instead
   *  of the base role — Ahmed manages these roles from the admin panel. */
  @Column({ type: 'varchar', nullable: true }) customRoleId?: string | null;
  /** Vendor this staff user is scoped to (null = no vendor scope). */
  @Column({ type: 'varchar', nullable: true }) scopeVendorId?: string | null;
  /** مدة منح الدور المخصص (أحمد 2026-12-15): تاريخ انتهاء إسناد
   *  الدور — بعده effectivePermissions تتجاهل الدور ونطاقه وصاحبه
   *  يرجع لقدراته العادية. NULL = منح دائم (كل الصفوف القديمة).
   *  Migration: prio-roles-grant-duration.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  customRoleExpiresAt?: Date | null;
  /** إيقاف حساب لمدة (أحمد 2026-12-15): تاريخ انتهاء الإيقاف —
   *  بعده الحساب يرجع نشطًا تلقائيًا (effectiveAccountStatus).
   *  يسري على 'suspended' بس؛ الحظر ما بينتهيش من نفسه. NULL =
   *  إيقاف دائم لحد ما المالك يفكّه. Migration:
   *  prio-roles-grant-duration.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  statusExpiresAt?: Date | null;
  @Column({ type: 'varchar', nullable: true }) email?: string | null;
  @Column({ nullable: true }) city?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
  @OneToMany(() => Address, (a) => a.user) addresses!: Address[];
  @OneToMany(() => Vendor, (v) => v.owner) vendors!: Vendor[];

  /** Adv5-sec P2-5 (defence in depth beside select:false): even
   *  an entity explicitly loaded WITH the hash (login paths)
   *  can never serialise it — JSON.stringify / Nest responses
   *  strip both secret columns. Spread {...user} bypasses
   *  toJSON, so handlers still strip manually where they spread. */
  toJSON(): Record<string, unknown> {
    const rest = { ...(this as unknown as Record<string, unknown>) };
    delete rest.passwordHash;
    delete rest.logoutNonceHash;
    return rest;
  }
}

/** Explicit find-options `select` naming EVERY User column
 *  (incl. the select:false passwordHash) for the few credential
 *  checks that compare bcrypt. Derived from entity metadata so
 *  a new column can never silently drop out of login loads.
 *  Returns undefined for metadata-less fakes (unit mocks whose
 *  findOne ignores options) — real repositories always carry
 *  metadata. */
export function userSelectWithPasswordHash(
  metadata: { columns: Array<{ propertyName: string }> } | undefined | null,
): Record<string, true> | undefined {
  if (!metadata?.columns?.length) return undefined;
  const select: Record<string, true> = {};
  for (const c of metadata.columns) select[c.propertyName] = true;
  return select;
}

@Entity('otp_codes')
@Index('IDX_arch_otp_phone_purpose_created', ['phone', 'purpose', 'createdAt'])
@Index('IDX_arch_otp_email_purpose_created', ['email', 'purpose', 'createdAt'])
export class OtpCode {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Phone path (login OTP) — null for email codes. */
  @Column({ type: 'varchar', nullable: true }) phone?: string | null;
  /** Email path (registration activation code) — null for phone codes. */
  @Column({ type: 'varchar', nullable: true }) email?: string | null;
  @Column() codeHash!: string;
  @Column() purpose!: string; // 'login' | 'activation'
  @Column({ type: 'timestamptz' }) expiresAt!: Date;
  @Column({ default: 0 }) attempts!: number;
  @Column({ type: 'timestamptz', nullable: true }) usedAt?: Date;
  /** Team L (auth deep audit — pre-hijack): credentials supplied on a
   *  RE-registration of a still-unverified account are NOT written to
   *  the user row. They ride THIS code row as pending values and are
   *  applied only when the code is verified together with the same
   *  password — so whoever set the password must also hold the code
   *  (inbox/phone) before that password can ever sign in. Null on a
   *  first registration / plain resend (account password already set). */
  @Column({ type: 'varchar', nullable: true }) pendingPasswordHash?:
    string | null;
  @Column({ type: 'varchar', nullable: true }) pendingFullName?: string | null;
  @Column({ type: 'varchar', nullable: true }) pendingPhone?: string | null;
  @Column({ type: 'varchar', nullable: true }) pendingGender?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Auth-extra P1-1 (2026-12-21) — phone-number claim with objection
 *  period. An email-verified holder (phone never verified — no SMS
 *  provider is connected, so email proof is NOT phone proof) is never
 *  detached instantly by a later claimant who merely verified his own
 *  email. Instead a claim row opens, the holder is notified in-app,
 *  and the number moves only after objectionDeadline passes with no
 *  objection from the holder (POST /auth/phone-claim/object), or the
 *  owner resolves it manually. Fully unverified squatters are still
 *  detached immediately (no verified identity to protect) with a
 *  notification. RLS enabled in its own migration
 *  (auth-extra-phone-claims.sql), no policies. */
@Entity('phone_claims')
@Index('IDX_phone_claims_phone_status', ['phone', 'status'])
@Index('IDX_phone_claims_claimant', ['claimantId', 'status'])
@Index('IDX_phone_claims_holder', ['holderId', 'status'])
export class PhoneClaim {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar' }) phone!: string;
  @Column({ type: 'uuid' }) claimantId!: string;
  @Column({ type: 'uuid' }) holderId!: string;
  /** pending | objected | approved | cancelled */
  @Column({ type: 'varchar', default: 'pending' }) status!: string;
  /** What the claimant proved: 'email_verified' | 'phone_verified' |
   *  'activated' — recorded for the holder/owner, never sufficient
   *  alone to detach an email-verified holder. */
  @Column({ type: 'varchar', default: 'email_verified' }) proofType!: string;
  @Column({ type: 'timestamptz' }) objectionDeadline!: Date;
  @Column({ type: 'timestamptz', nullable: true }) resolvedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('categories')
@Index(['slug'], { unique: true })
export class Category {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() nameAr!: string;
  @Column({ nullable: true }) nameEn?: string;
  @Column() slug!: string;
  @Column({ nullable: true }) icon?: string;
  @Column({ nullable: true }) parentId?: string;
  @Column({ default: 0 }) sortOrder!: number;
  @Column({ default: true }) isActive!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('vendors')
@Index(['ownerId'])
@Index(['categoryId'])
// ULTIMATE-PERF (2026-12-12): list/search order by createdAt DESC
// under status (+category) filters with SQL LIMIT — without these
// the page query sorts the whole table. Migration:
// migrations/ultimate-perf-indexes.sql (same names).
@Index('IDX_uperf_vendors_status_created', ['status', 'createdAt'])
@Index('IDX_uperf_vendors_cat_status_created', [
  'categoryId',
  'status',
  'createdAt',
])
export class Vendor {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @ManyToOne(() => User, (u) => u.vendors)
  @JoinColumn({ name: 'ownerId' })
  owner!: User;
  @Column() ownerId!: string;
  @Column() nameAr!: string;
  @Column({ nullable: true }) nameEn?: string;
  @Column() categoryId!: string;
  /** Short description shown on the business page (from the app's demo catalog). */
  @Column({ nullable: true }) description?: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionAr?: string | null;
  /** Photo shown on the business card and business page (D9 — seed
   *  businesses reuse their verified product photos). */
  @Column({ nullable: true }) imageUrl?: string;
  /** Working hours as shown on the business page, e.g. '10 صباحًا — 10 مساءً'. */
  @Column({ nullable: true }) hours?: string;
  @Column({ type: 'varchar', nullable: true }) hoursEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) hoursAr?: string | null;
  /** «فاتح دلوقتي» (better-features فكرة 5) — الحد الأدنى من ميزة
   *  «مغلق/إجازة + مواعيد عمل» (فرع fix-f32-feat-vendorops غير
   *  المدموج): workingDays أرقام أيام الأسبوع 0 = الأحد … 6 = السبت،
   *  null = كل يوم؛ workingHours {from, to} "HH:MM" بتوقيت القاهرة،
   *  null = بلا قيد ساعات؛ closedFrom/closedUntil نطاق إجازة
   *  YYYY-MM-DD شامل الطرفين؛ closedReason يظهر للعميل والمحل في
   *  إجازة. نفس الأسماء والدلالات في vendorops عشان الدمج الجاي.
   *  Added by synchronize (NULL لكل الصفوف القديمة = فاتح على طول). */
  @Column({ type: 'jsonb', nullable: true }) workingDays?: number[] | null;
  @Column({ type: 'jsonb', nullable: true }) workingHours?: {
    from: string;
    to: string;
  } | null;
  @Column({ type: 'varchar', nullable: true }) closedFrom?: string | null;
  @Column({ type: 'varchar', nullable: true }) closedUntil?: string | null;
  @Column({ type: 'varchar', nullable: true }) closedReason?: string | null;
  @Column({ type: 'varchar', nullable: true }) closedReasonEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) closedReasonAr?: string | null;
  @Column({ nullable: true }) city?: string;
  @Column({ nullable: true }) area?: string;
  @Column({ type: 'varchar', nullable: true }) areaEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) areaAr?: string | null;
  /** Business contact mobile (mandatory at join-request time: 01 + 9 digits).
   *  Shown on the business page; also the number Ahmed is notified about on
   *  ad views / contact taps. Stored separately from paymentDetails. */
  @Column({ type: 'varchar', nullable: true }) phone?: string | null;
  @Column({ type: 'varchar', default: 'pending' }) status!: VendorStatus;
  /** Fix round 6, I2 — the owner's explicit activation intent. True only
   *  when the owner switched this business OFF with the activation
   *  toggle (PATCH /vendors/:id/active {active:false}) or the status
   *  endpoint. Payment-driven reactivation (mark-cash-paid, grace
   *  extension, reactivate) must NOT clear an owner toggle-off: it
   *  records the money but leaves the vendor suspended until the owner
   *  toggles it back on. A real approval (status 'approved') clears it.
   *  Added by synchronize (default false for all pre-existing rows). */
  @Column({ default: false }) manuallySuspended!: boolean;
  /** تجميد النشاط لتأخر العمولة (أحمد 2026-12-11): زر «تجميد
   *  النشاط» عند أحمد/صاحب صلاحية subscriptions.manage — التاجر
   *  وفريقه قراءة فقط (تقارير ومنتجات)، لا رفع ولا تغيير سعر ولا
   *  استقبال طلبات ولا إشعارات نشاط؛ يدفعوا المستحقات ويتمتعوا
   *  بصلاحيات العميل العادي بس. فك التجميد عند سداد كل الكشوف
   *  المفتوحة أو يدويًا بنفس الزر. مختلف عن الإيقاف (status/
   *  manuallySuspended): النشاط يفضل معتمَدًا وظاهرًا، والكتابة
   *  بس هي المقفولة. Added by synchronize (false للصفوف القديمة). */
  @Column({ default: false }) activityFrozen!: boolean;
  /** لحظة التجميد ومن جمّد وسببه (null = مش مجمّد). */
  @Column({ type: 'timestamptz', nullable: true }) frozenAt?: Date | null;
  @Column({ type: 'varchar', nullable: true }) frozenById?: string | null;
  @Column({ type: 'varchar', nullable: true }) freezeReason?: string | null;
  // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09) — أُلغي
  // 2026-12-10 وحلّ محله تدفق اعتماد/تفعيل التاجر تحت: مفيش سماح
  // نشر قبل التفعيل. العمود باقي للتوافق مع الصفوف القديمة بس،
  // ومفيش مسار بيقرأه كبوابة بعد اليوم.
  @Column({ default: false }) firstListingAllowed!: boolean;
  /** تدفق اعتماد/تفعيل التاجر الجديد (أحمد 2026-12-10):
   *  'active' صلاحيات كاملة؛ 'pending_agreement' مستني ضغطة
   *  «موافق» على الشروط؛ 'pending_payment' وافق ومستني دفع
   *  الاشتراك + «تم الاستلام» من المالك؛ 'trial' فترة تجربة
   *  بصلاحيات كاملة لحد trialEndsAt؛ 'paused_terms' وقف مؤقت
   *  (تجربة خلصت أو تاريخ تنفيذ رسوم عدى بلا موافقة/دفع).
   *  الافتراضي 'active' لكل الصفوف القديمة — التجار الشغالين
   *  ما يتوقفوش فجأة عند النشر. Added by synchronize. */
  @Column({ type: 'varchar', default: 'active' }) activationState!: string;
  /** نهاية فترة التجربة (YYYY-MM-DD، شامل اليوم ده) أو null. */
  @Column({ type: 'date', nullable: true }) trialEndsAt?: string | null;
  @Column({ type: 'int', nullable: true }) trialDays?: number | null;
  /** الشروط المعلّقة اللي التاجر لازم يوافق عليها (ويدفع لو
   *  اشتراكها > 0): {kind:'initial'|'trial'|'fee_change',
   *  amountMonthly, commissionPercent, revenueModel,
   *  effectiveDate, agreedAt, paidConfirmedAt}. null = مفيش
   *  شروط معلّقة. jsonb صريح (درس R60). */
  @Column({ type: 'jsonb', nullable: true }) pendingTerms?: Record<
    string,
    unknown
  > | null;
  @Column({ type: 'timestamptz', nullable: true }) termsAgreedAt?: Date | null;
  /** بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08): وقت تجهيز
   *  الطلب الافتراضي بالدقائق — الطلب يكون جاهزًا بعد هذه المدة من
   *  تأكيد التاجر. يحدده التاجر بنفسه من لوحته (PATCH /vendors/:id/prep)
   *  ويمكن تعديله لكل طلب عند التأكيد. افتراضي 30 دقيقة. */
  @Column({ type: 'int', default: 30 }) prepMinutes!: number;
  /** بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08): نافذة
   *  الاستلام بالدقائق بعد الجاهزية — خلالها يأتي المندوب ليستلم،
   *  حتى لا يروح ينتظر. افتراضي 30 دقيقة. */
  @Column({ type: 'int', default: 30 }) pickupWindowMinutes!: number;
  /** Owner-set commission % on online-buy sections (Ahmed 2026-11-26:
   *  fixed at 10%, adjustable any time, owner-only). 0 = no commission. */
  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  commissionPercent!: number;
  /** R35 (S12-D-03) — true once the owner has explicitly set this vendor's
   *  commission via setVendorTerms (any value incl. 0%). Distinguishes an
   *  owner-approved 0% from "no per-vendor rate set" (the column default
   *  is 0), so the global commission rate applies only to the latter.
   *  Added by synchronize (default false for all pre-existing rows). */
  @Column({ default: false }) commissionExplicit!: boolean;
  /** R65 — the per-vendor revenue model (Ahmed 2026-12-06: subscription
   *  AND commission both exist; the OWNER chooses per vendor):
   *  'subscription' (dues accrue, commission never), 'commission'
   *  (no subscription row/dues/reminders/suspension, commission
   *  accrues on buy-online orders only), or 'both' (both accrue).
   *  Booking sections must be 'subscription' (enforced in
   *  setVendorTerms / approveVendorJoin). Default 'subscription' =
   *  today's behaviour for every existing vendor. Added by
   *  synchronize (default for all pre-existing rows). */
  @Column({ type: 'varchar', default: 'subscription' }) revenueModel!:
    'subscription' | 'commission' | 'both';
  /** قسم السيارات — النوع الفرعي للنشاط (أحمد 2026-12-09: السيارات
   *  4 أنواع: مستعملة للبيع / جديدة للبيع / تأجير / ورش صيانة).
   *  معنى بس لما تكون فئة التاجر هي السيارات؛ null = قديم/غير
   *  محدد = يُعامل معاملة المستعملة (تواصل بس، بلا دفع) — آمن
   *  للصفوف القديمة. التأجير بس هو اللي مدفوع (حجز بسياسة دفع
   *  التاجر)؛ التلاتة التانيين تواصل بس تحت اشتراك التاجر. */
  @Column({ type: 'varchar', nullable: true }) carsKind?: string | null;
  /** Real coordinates, collected later at REAL vendor registration.
   *  Ahmed 2026-11-25 21:50 («مش هادخل بطاقات خالص»): Google Maps is
   *  REJECTED entirely — no Maps key field/setting anywhere in this backend
   *  or API. Geography stays PostGIS-only (no external key); the frontend
   *  draws its own map from the city-centre coordinates, no external library. */
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true }) lat?:
    number | null;
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true }) lng?:
    number | null;
  @Column({ type: 'jsonb', default: {} }) paymentDetails!: PaymentDetails;
  /** R63 — the vendor's EXPLICITLY enabled payment methods (server
   *  codes), or NULL = legacy derive mode: cash always on + every
   *  direct method with a stored number (exactly today's
   *  availablePaymentMethods behaviour). A non-null array is the
   *  explicit list; disabling a method NEVER deletes its number
   *  (D2) — availablePaymentMethods is enabled ∩ has-number, so a
   *  kept number can never leak into checkout while disabled.
   *  Explicit `type: 'jsonb'` (R60 lesson: a typeless nullable
   *  column makes TypeORM infer `Object` and refuse to boot).
   *  No SQL migration (house style: synchronize: true). */
  @Column({ type: 'jsonb', nullable: true }) enabledPaymentMethods!:
    PaymentMethod[] | null;
  /** S4b — wrongful-rejection strikes: how many of this vendor's
   *  receipt rejections the OWNER later overturned as wrong (dispute
   *  upheld for the customer, or the receipt confirmed after a
   *  vendor rejection). The mirror of the customer's fake-receipt
   *  strikes — protection runs BOTH ways. 2 strikes → flagged for the
   *  owner (audit row vendor.wrongful_reject_strike). Added by
   *  synchronize (house style, no SQL migration). */
  @Column({ default: 0 }) wrongfulRejectStrikes!: number;
  /** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
   *  الموظف اللي جاب التاجر ده (Employee.id)، يُختار من dropdown عند
   *  اعتماد طلب التحويل لتاجر، أو «مباشر / مفيش موظف» = NULL. يظهر في
   *  ملف التاجر، ويغيّره المالك بس (تصحيح، مع تدقيق). التقرير
   *  «عمولات الموظفين» يجمع طلبات كل تاجر على جالبه. Added by
   *  synchronize (NULL لكل الصفوف القديمة = مباشر). */
  @Column({ type: 'varchar', nullable: true }) recruitedByEmployeeId?:
    string | null;
  /** سياسة دفع الحجوزات (Ahmed 2026-12-08 20:24 + 20:26 + 20:29 —
   *  يلغي قاعدة «ملعب/دكتور = كامل بس» الصلبة من فرع
   *  fix-field-booking-fullpay): التاجر هو اللي يحدد. 4 اختيارات:
   *  'online_full' (كله أونلاين مقدمًا)، 'cash_full' (كله كاش عند
   *  الحضور)، 'split_cash' (جزء أونلاين + الباقي كاش عند الحضور)،
   *  'split_online' (جزء أونلاين + الباقي أونلاين عند الحضور).
   *  NULL = لسه محددش = كله أونلاين (الافتراضي). السياسة تسري على كل المعاملات (Design216 ease c): طلبات المنتجات
   *  زي الحجوزات — كامل/جزئي حسب اختيار التاجر. تاجر لسه محددش
   *  (NULL) طلباته على السلوك القديم: الطريقة اللي العميل اختارها. */
  @Column({ type: 'varchar', nullable: true })
  paymentMode?: VendorPaymentMode | null;
  /** مبلغ العربون اللي التاجر حدده بنفسه (جنيه) — إجباري لما يفعّل
   *  التقسيم (split_cash / split_online)، وبيسري على الحجوزات اللي
   *  ملهاش عربون محدد من نوعها (ملعب/كشف/خدمة/درس). القاعة عربونها
   *  من المورد نفسه (BookableResource.depositAmount)، والطاولة
   *  إجماليها هو العربون نفسه — فالمبلغ ده مبيسريش عليهم. */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  depositAmount?: number | null;
  /** Gap ops G (2026-12-17): pending-join escalation stamp — set by
   *  the CAS claim in OpsService.escalatePendingOps when a vendor
   *  sat 'pending' past the threshold and the owner was reminded.
   *  NULL = never escalated; the claim (pending + stamp IS NULL) is
   *  what makes the reminder exactly-once. Migration:
   *  gap-ops-g-pending-escalation.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  pendingEscalatedAt?: Date | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  ratingAvg!: number;
  @Column({ default: 0 }) ratingCount!: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
  @OneToMany(() => Product, (p) => p.vendor) products!: Product[];
}

@Entity('products')
@Index(['vendorId'])
@Index('IDX_arch_products_category_available', ['categoryId', 'isAvailable'])
// ULTIMATE-PERF (2026-12-12): catalog list orders by createdAt DESC
// with SQL LIMIT; vendor page lists by (vendorId, createdAt).
@Index('IDX_uperf_products_created', ['createdAt'])
@Index('IDX_uperf_products_vendor_created', ['vendorId', 'createdAt'])
export class Product {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @ManyToOne(() => Vendor, (v) => v.products)
  @JoinColumn({ name: 'vendorId' })
  vendor!: Vendor;
  @Column() vendorId!: string;
  @Column() categoryId!: string;
  // بلا length عمدًا: العمودان varchar بلا حد في القاعدة الحية من
  // الأصل، وإضافة length تجعل synchronize يحاول تصغيرهما عند
  // الإقلاع فيفشل النشر (23502 في إعادة كتابة الجدول — ثبت محليًا
  // 2026-12-10). حدود 255/2000 تُفرض في التطبيق (DTO/خدمة/Excel).
  @Column() nameAr!: string;
  /** وصف المنتج — حده التطبيقي PRODUCT_DESCRIPTION_MAX (2000). */
  @Column({ type: 'varchar', nullable: true }) description?: string | null;
  @Column({ type: 'decimal', precision: 10, scale: 2 })
  price!: number; /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionAr?: string | null;

  /** Price before discount (shown struck through on the product card). */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  oldPrice?: number | null;
  @Column({ nullable: true }) imageUrl?: string;
  /** الصورة الحالية مولّدة بالذكاء الاصطناعي — وسمها يصل للعميل
   *  ولا يضيع عند النشر (فحص المساعد P1-3). أي صورة يرفعها التاجر
   *  بنفسه تُصفّر العلم في مسار الكتابة. */
  @Column({ type: 'boolean', default: false }) imageAiGenerated!: boolean;
  @Column({ default: 'piece' }) unit!: string;
  /** Food-extra F-14: fractional stock for kilo/liter (half kilo of
   *  cheese) — numeric(12,3) with a number transformer so every
   *  existing `stock += qty` read stays numeric, never string concat. */
  @Column({
    type: 'decimal',
    precision: 12,
    scale: 3,
    default: 0,
    transformer: {
      to: (v: number) => v,
      from: (v: string | number | null) => (v == null ? v : Number(v)),
    },
  })
  stock!: number;
  /** Food-extra F-15: menu section inside the vendor's own menu
   *  (مشويات/مشروبات/حلويات) + explicit display order. Null section =
   *  ungrouped; sortOrder 0 = legacy createdAt order within section. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  menuSection?: string | null;
  /** ADV6 P2-26: English twin of menuSection. */
  @Column({ type: 'varchar', nullable: true })
  menuSectionEn?: string | null;
  @Column({ type: 'int', default: 0 }) sortOrder!: number;
  /** Food-extra F-15: per-size prices [{size, price}] — «صغير/كبير»
   *  no longer share one price. Null = sizes (if any) at base price. */
  @Column({ type: 'jsonb', nullable: true }) sizePrices?:
    { size: string; price: number }[] | null;
  /** Food-extra F-15: vendor-defined extras for THIS product
   *  [{code, nameAr, price}]. Null = platform catalogue fallback
   *  (restaurants only); [] = no extras offered on this item. */
  @Column({ type: 'jsonb', nullable: true }) extras?:
    { code: string; nameAr: string; nameEn?: string; price: number }[] | null;
  /** Food-extra F-14: grocery expiry + batch. An expired product
   *  (expiryDate before today, Cairo) cannot be ordered/booked. */
  @Column({ type: 'date', nullable: true }) expiryDate?: string | null;
  @Column({ type: 'varchar', length: 80, nullable: true })
  batchCode?: string | null;
  /** نوع الكمية (أحمد 2026-12-10): 'limited' مخزون حقيقي ينقص مع
   *  الطلب ويقف عند الصفر (صيدلية)؛ 'open' بلا حد — stock محفوظ
   *  لكنه لا ينقص ولا يحجب (مطعم). الافتراضي 'limited' يحفظ سلوك
   *  كل البيانات القديمة حرفيًا. الخدمات تُخزَّن 'open' (سعتها من
   *  الحجوزات). انظر product-quantity.ts لعقد API/Excel. */
  @Column({ type: 'varchar', default: 'limited' }) quantityType!:
    'limited' | 'open';
  @Column({ default: true }) isAvailable!: boolean;
  /** F32 DISCOVERY — back-in-stock notify-me: the moment this product
   *  last went out of stock (stock hit 0, or isAvailable flipped
   *  false). A restock is a transition OUT of that state; each
   *  watcher is notified once per stockout event (StockWatcher.
   *  lastNotifiedStockoutAt records which event it already got), so a
   *  second restock without a new out-of-stock period notifies nobody.
   *  Set on every transition into out-of-stock (product update, order
   *  sell-out) and at watch-subscribe time when missing. */
  @Column({ type: 'timestamptz', nullable: true }) lastStockoutAt?: Date | null;
  /** Fix round 15 follow-up (R-26) — clothing sizes from real data,
   *  not a hardcoded list: e.g. ['S','M','L','XL'] or abaya sizes
   *  ['52','54','56','58','60']. Settable on product create/update
   *  (owner/vendor) and returned on every product read. Null = the
   *  product has no sizes (not a sized good). */
  @Column({ type: 'jsonb', nullable: true }) sizes?: string[] | null;
  @Column({ type: 'jsonb', nullable: true }) sizesEn?: string[] | null;
  /** Fix round 10 follow-up (2026-11-29) — product vs service flag for
   *  the cars maintenance dropdown (and any service picker): 'service'
   *  for a priced service (car maintenance, courses, home services),
   *  'product' for a sellable good. Default 'product'; the value is
   *  set ONLY by the seed / explicit product writes — never guessed
   *  from the name at runtime. */
  @Column({ type: 'varchar', default: 'product' }) kind!: 'service' | 'product';
  /** صالونات/مواعيد (2026-12-21): مدة الخدمة الحقيقية بالدقائق
   *  (قص 30، باقة عروسة 180) — يحددها التاجر، والعميل لا يصغّرها
   *  عند الحجز. null = 60 دقيقة (السلوك القديم). */
  @Column({ type: 'int', nullable: true }) serviceDurationMinutes?:
    number | null;
  /** عربون خاص بهذه الخدمة (P2-4): يتقدم على عربون التاجر العام
   *  في التقسيم. null = عربون التاجر. */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  depositAmount?: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('addresses')
@Index(['userId'])
export class Address {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @ManyToOne(() => User, (u) => u.addresses)
  @JoinColumn({ name: 'userId' })
  user!: User;
  @Column() userId!: string;
  @Column({ default: 'البيت' }) label!: string;
  @Column({ type: 'varchar', nullable: true }) labelEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) labelAr?: string | null;
  @Column({ nullable: true }) governorate?: string;
  @Column({ nullable: true }) city?: string;
  @Column({ nullable: true }) area?: string;
  @Column() street!: string;
  @Column({ nullable: true }) building?: string;
  @Column({ nullable: true }) floor?: string;
  @Column({ nullable: true }) apartment?: string;
  @Column({ nullable: true }) phone?: string;
  @Column({ default: false }) isDefault!: boolean;
  /** Fix round 2 (D6) — the delivery zone/place the customer CHOSE in
   *  the address form, stored verbatim so the choice survives reloads
   *  instead of being re-derived from the free-text district (which
   *  fell back to z-city and mis-priced the address). `zoneId` is the
   *  tier id (z-city / z-near / z-far / z-hamlet); `placeName` is the
   *  exact live fee-table place (e.g. «صفط زريق والقرى القريبة» or an
   *  owner-added village) — pricing exact-matches it first. Both
   *  nullable: legacy rows predate the columns and keep the old
   *  keyword derivation as their fallback. Added by synchronize
   *  (NULL for all pre-existing rows); backend/migrations/
   *  fix-r2-fees-address-zone.sql is the backstop for a
   *  DB_SYNCHRONIZE=false deploy. */
  @Column({ type: 'varchar', nullable: true }) zoneId?: string | null;
  @Column({ type: 'varchar', nullable: true }) placeName?: string | null;
  /** ADV5-GEO P1-4: optional destination pin for this address —
   *  checkout copies it to the order (deliveryLat/Lng) so the
   *  courier-nearby notice and destination pin actually exist in
   *  real use. Migration: delivery-geo-adv5-20261221.sql. */
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  lat?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  lng?: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('orders')
@Index(['orderNumber'], { unique: true })
// R2-OBS-DOUBLE-SUBMIT — مفتاح عدم تكرار نية الشراء: فريد لكل عميل
// (NULL للطلبات القديمة وبلا مفتاح — Postgres يسمح بتعدد NULL في
// الفهرس الفريد). الاسم صريح ليتطابق إنشاء synchronize مع هجرة
// backend/migrations/r2fix-order-idempotency.sql.
@Index('IDX_orders_user_idempotency', ['userId', 'idempotencyKey'], {
  unique: true,
})
@Index(['vendorId'])
@Index(['userId'])
// Finish-line perf slice (2026-12-07): the report/list hot paths filter
// and sort by these columns — see perf-REPORT.md. Explicit names so the
// synchronize-created index and backend/migrations/perf-report-indexes.sql
// converge on the same object (no duplicate index on a live deploy).
@Index('IDX_perf_orders_created_at', ['createdAt'])
@Index('IDX_perf_orders_status', ['status'])
@Index('IDX_perf_orders_payment_status', ['paymentStatus'])
@Index('IDX_perf_orders_vendor_created', ['vendorId', 'createdAt'])
export class Order {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @Column() orderNumber!: string;
  @Column() userId!: string;
  /** «اطلب أي حاجة» — طلب مفتوح بلا تاجر مسجل: vendorId null حين
   *  يكون الطلب مفتوحًا (isOpenRequest). الطلبات العادية دايمًا لها
   *  تاجر؛ الـ null هنا معناه «من أي محل مش على التطبيق» مش بيانات
   *  ناقصة. كل قراءة تتعامل مع null (presentOrder/enrichDelivery
   *  يعرضان اسم المحل shopName بدل اسم التاجر). */
  @Column({ type: 'varchar', nullable: true }) vendorId: string | null;
  @Column({ nullable: true }) addressId?: string;
  /** «اطلب أي حاجة» (مقترح المميزات (ب) فكرة 1): طلب مفتوح من محل
   *  مش مسجل — العميل يكتب اللي عاوزه ومنين، والمندوب يشتري بفلوسه
   *  والعميل يدفع كاش عند التسليم (ثمن الحاجة + الأجرة الثابتة حسب
   *  المنطقة، بلا مزاد وبلا تفاوض). كاش بس: paymentMethod دايمًا
   *  cash_on_delivery وpaymentStatus pending_cod، ومفيش خصم محفظة
   *  ولا دفع إلكتروني في الطلب ده أبدًا. */
  @Column({ type: 'boolean', default: false }) isOpenRequest!: boolean;
  /** نص الطلب المفتوح: اللي العميل عاوزه (3–500 حرف). */
  @Column({ type: 'text', nullable: true }) openRequestText?: string | null;
  /** اسم المحل/المكان اللي المندوب يشتري منه (2–120 حرف). */
  @Column({ type: 'varchar', nullable: true }) shopName?: string | null;
  /** المبلغ اللي دفعه المندوب فعلًا من جيبه عند الشراء (جنيه) —
   *  null قبل ما يشتري. يظهر للعميل قبل/عند التسليم عشان مفيش
   *  مفاجأة؛ والكاش المستحق = المبلغ ده + أجرة التوصيل الثابتة. */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  purchaseAmount?: number | null;
  /** صورة إيصال المحل (اختياري) — رابط/ـdata URL زي receiptPhotoUrl. */
  @Column({ type: 'text', nullable: true }) purchaseReceiptPhotoUrl?:
    string | null;
  /** وقت تسجيل المندوب مبلغ الشراء. */
  @Column({ type: 'timestamptz', nullable: true }) purchasedAt?: Date | null;
  /** R61 — the recipient's mobile for THIS order, supplied at checkout
   *  (POST /orders `deliveryPhone`). Per-order, NOT on the address: a
   *  customer may send each order to a different person. Nullable —
   *  absent means the presenters fall back to the chosen address's
   *  phone, then the account phone. Added by synchronize (NULL for all
   *  pre-existing rows); backend/migrations/r61-order-delivery-phone.sql
   *  is the backstop for a DB_SYNCHRONIZE=false deploy. */
  @Column({ type: 'varchar', nullable: true }) deliveryPhone?: string | null;
  /** تنبيه «المندوب قرب منك» (فكرة 8) — إحداثيات مكان التوصيل لهذا
   *  الطلب، تُرسل اختياريًا من العميل عند إنشاء الطلب (الدفع). بلا
   *  إحداثيات لا يُحسب قربٌ أبدًا: لا إشعار يُبنى على عنوان نصي.
   *  Nullable — كل الطلبات السابقة بلا إحداثيات (synchronize). */
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  deliveryLat?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true })
  deliveryLng?: number | null;
  @Column({ type: 'varchar', default: 'awaiting_payment_confirmation' })
  status!: OrderStatus;
  @Column({ type: 'varchar', default: 'delivery' }) deliveryType!: string;
  /** Fix round 10 follow-up (2026-11-29) — Rx prescription orders have
   *  NO payment method yet: the customer uploads the prescription with
   *  empty items and the pharmacist prices it later, so paymentMethod
   *  is null until a method is chosen. Normal orders (items present)
   *  still REQUIRE a paymentMethod (enforced in createOrder). */
  @Column({ type: 'varchar', nullable: true })
  paymentMethod?: PaymentMethod | null;
  @Column({ type: 'varchar', default: 'awaiting_payment_confirmation' })
  paymentStatus!: PaymentStatus;
  /** Snapshot of ONLY the chosen method's vendor payment detail (audit + re-display). */
  @Column({ type: 'jsonb', nullable: true }) vendorPaymentDetail?: {
    method: string;
    label: string;
    value: string;
    bankName?: string;
    bankAccountName?: string;
  } | null;
  /** S4b — full snapshot of the vendor's payment setup at ORDER time:
   *  `{ details: PaymentDetails, enabled: PaymentMethod[] | null }`.
   *  The pay modal compares the vendor's CURRENT details against
   *  this snapshot: if the vendor changed his payment details after
   *  the order, the customer sees a clear warning BEFORE paying
   *  («بيانات دفع التاجر اتغيرت بعد الطلب — راجع الرقم قبل الدفع»).
   *  Names are stripped before the snapshot reaches the customer.
   *  Added by synchronize (house style, no SQL migration). */
  @Column({ type: 'jsonb', nullable: true }) payDetailsSnapshot?: {
    details: PaymentDetails;
    enabled: PaymentMethod[] | null;
  } | null;
  /** قرار منتج 3 (Subs F3) — لقطة شروط عمولة التاجر وقت إنشاء الطلب:
   *  النسبة الفعالة + هل تستحق أصلًا (حسب نموذجه يومها). تغيير نموذج
   *  التاجر/نسبته لاحقًا يسري من تاريخ التغيير وبس — الطلبات القديمة
   *  تفضل على لقطتها، فلا عمولة بأثر رجعي. null = طلب قديم بلا لقطة
   *  (يُحسب بشروط التاجر الحالية كما كان). */
  @Column({ type: 'decimal', precision: 5, scale: 2, nullable: true })
  commissionRateSnapshot?: number | null;
  @Column({ type: 'boolean', nullable: true }) commissionAccruesSnapshot?:
    boolean | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  subtotal!: number;
  /** Fix round 2 (D7) — server-side coupons: the discount the server
   *  computed at creation from the coupon code (never a client claim),
   *  and the code itself. `total` is subtotal − discount. Added by
   *  synchronize (0 / NULL for pre-existing rows); the migration
   *  backend/migrations/r2-forms-coupons.sql is the backstop for a
   *  DB_SYNCHRONIZE=false deploy. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  discount!: number;
  @Column({ type: 'varchar', nullable: true }) couponCode?: string | null;
  /** Wallet-extra P1-4: coupon terms snapshot at creation, so a
   *  partial accept re-prices the discount on the remaining basket
   *  (pct) even if the coupon was later edited/deleted. */
  @Column({ type: 'varchar', nullable: true }) couponType?: string | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  couponValue?: number | null;
  /** Money-adv5 P2-1: coupon IDENTITY stamped at creation — usage
   *  caps count by id, so renaming the code cannot reset maxUses.
   *  Legacy rows are NULL and fall back to the code. */
  @Column({ type: 'uuid', nullable: true }) couponId?: string | null;
  /** Money-adv5 P2-4: minSubtotal snapshot, so a partial accept
   *  that drops the basket below the coupon floor drops the
   *  discount instead of keeping it. */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  couponMinSubtotal?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  deliveryFee!: number;
  /** Fix round 14 (note 31, Ahmed 2026-11-29 21:50 — delivery fee is
   *  CASH on delivery, all sections): the delivery fee is NEVER part of
   *  the online payable total. `total` is merchant money ONLY (what the
   *  customer transfers online); this field is the cash the customer
   *  hands the courier on delivery. For a multi-merchant NEAR group it
   *  is charged on the anchor order only — later orders in the same
   *  group carry 0 here (one trip = one fee). 0 for pickup. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  cashOnDeliveryFee!: number;
  /** Fix round 14 (notes 27 + 31): client-generated checkout-group id
   *  (one UUID per multi-merchant checkout). Orders sharing it are one
   *  checkout; when their merchants are near each other they are served
   *  by ONE courier on ONE delivery job (see Delivery.groupOrderIds). */
  @Column({ type: 'varchar', nullable: true }) deliveryGroupId?: string | null;
  /** R2-OBS-DOUBLE-SUBMIT — مفتاح idempotency من العميل لنية شراء
   *  واحدة (POST /orders `idempotencyKey`): نفس العميل + نفس
   *  المفتاح = نفس الطلب دائمًا، مهما تكرر الإرسال أو تزامن.
   *  نية شراء جديدة = مفتاح جديد. NULL = طلب قديم أو عميل لم
   *  يرسل مفتاحًا (يظل محميًا بحارس deliveryGroupId إن أرسله).
   *  Added by synchronize; backend/migrations/
   *  r2fix-order-idempotency.sql is the DB_SYNCHRONIZE=false backstop. */
  @Column({ type: 'varchar', nullable: true }) idempotencyKey?: string | null;
  /** R3-D503 — SHA-256 بصمة محتوى نية الشراء وقت الإنشاء
   *  (order-idempotency.ts): نفس المفتاح بمحتوى مختلف = 409 عربي
   *  بدل رجوع الأصلي بصمت. NULL = طلب قديم/بلا مفتاح (تُقارن
   *  حقوله المخزنة عند إعادة المفتاح). لا تُعرض في أي قراءة
   *  (presentOrder يحذفها). Added by synchronize; backend/
   *  migrations/r3fix-order-idempotency-fingerprint.sql is the
   *  DB_SYNCHRONIZE=false backstop. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  idempotencyFingerprint?: string | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  total!: number;
  @Column({ nullable: true }) notes?: string;
  /** R35 (D-13) — the prescription photo itself, as a resized data URL
   *  (max 880px, JPEG — the same pattern as the cash-proof image):
   *  text column, because a base64 data URL is far over varchar(255).
   *  The pharmacist opens the real image; no file-storage infra. */
  @Column({ type: 'text', nullable: true }) rxImageDataUrl?: string | null;
  @Column({ nullable: true }) place?: string;
  /** Cancellation / refund detail (unified «طلباتي وحجوزاتي» view). */
  @Column({ nullable: true }) cancelReason?: string;
  @Column({ type: 'timestamptz', nullable: true }) cancelledAt?: Date;
  /** Ahmed 2026-12-09 — «الإلغاء بيلغي الطلب كامل ويتكتب جنبه مين
   *  اللي لغاه والسبب ايه»: مين اللي لغى الطلب (user id) — يُعرض
   *  جنب الطلب مع cancelReason (cancelledByName في presentOrder).
   *  يُسجَّل في doCancelOrder لكل مسارات الإلغاء. */
  @Column({ type: 'uuid', nullable: true }) cancelledBy?: string | null;
  /** Fix round 21 (Z3) — stock-restore guard. Cancelling an order
   *  returns its reserved stock exactly once; an owner hard-delete of
   *  an already-cancelled order must NOT restore it a second time,
   *  and a direct admin refund after a cancel must not either.
   *  False for every pre-existing row (synchronize default). */
  @Column({ type: 'boolean', default: false }) stockRestored!: boolean;
  /** Fix round 14 (receipt flow, notes 1 + 21): the customer's payment
   *  receipt for this order — the ONLY customer payment-confirmation
   *  path. The customer submits {method, receiptNumber, amount} after
   *  transferring to the vendor's details; the vendor confirms (or
   *  rejects) it. `receiptStatus` is 'pending' while the vendor has
   *  not acted; `paymentStatus` is 'receipt_submitted' in that window
   *  (it becomes 'paid' only when the vendor confirms receipt).
   *  The full receipt row lives in `payment_receipts`; these columns
   *  are the order's snapshot so every order read carries them. */
  @Column({ type: 'varchar', nullable: true }) receiptNumber?: string | null;
  /** R60 — receipt photo (Supabase public URL from POST /uploads/photo
   *  kind 'receipt'): the customer may send a photo instead of, or in
   *  addition to, the receipt number. Text column: a public URL is
   *  short, but text costs nothing and matches the Rx photo precedent. */
  @Column({ type: 'text', nullable: true }) receiptPhotoUrl?: string | null;
  @Column({ type: 'varchar', nullable: true })
  receiptMethod?: PaymentMethod | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  receiptAmount?: number | null;
  @Column({ type: 'varchar', nullable: true }) receiptStatus?:
    'pending' | 'confirmed' | 'rejected' | null;
  @Column({ type: 'timestamptz', nullable: true })
  receiptSubmittedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true })
  receiptConfirmedAt?: Date | null;
  /** Fix round 8 (D3/N8) — when the payment was confirmed as received
   *  (vendor confirm-payment). GET /payments/mine reads this as the
   *  payment date; without it the date fell back to updatedAt, which
   *  also moves on status changes. */
  @Column({ type: 'timestamptz', nullable: true }) paidAt?: Date | null;
  /** الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09): آخر تذكير دوري
   *  أُرسل عن هذا الطلب + عدّاده — الفحص كل 6 ساعات يذكّر فقط إن
   *  مرّت 6 ساعات على آخر تذكير (أول تذكير عند أول اكتشاف للتأخر).
   *  الإلغاء/الدفع/الاكتمال يخرج الطلب من قاعدة «متأخر» فيوقف
   *  التذكير وحده. Added by synchronize (NULL/0 للصفوف السابقة). */
  @Column({ type: 'timestamptz', nullable: true })
  staleRemindedAt?: Date | null;
  /** F32 delivery (restored 2026-12-10) — automatic rating prompt:
   *  stamped when the customer submits the vendor review FROM this
   *  delivered order's prompt, so the prompt shows once per order.
   *  A later delivered order prompts again and updates the same
   *  single Review row. Added by synchronize (NULL for old rows). */
  @Column({ type: 'timestamptz', nullable: true })
  reviewSubmittedAt?: Date | null;
  @Column({ default: 0 }) staleReminderCount!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  refundAmount?: number | null;
  @Column({ nullable: true }) refundReason?: string;
  @Column({ type: 'timestamptz', nullable: true }) refundedAt?: Date;
  /** Fix round 14 (refunds-only wallet, notes 4–7/15/18) — wallet credit
   *  from an approved refund that was auto-applied to THIS order at
   *  creation (the customer's next invoice from the same business is
   *  reduced by his refund balance with that business — note 5's
   *  «السيستم تلقائي يخصم المبلغ اللي من حق العميل من فاتورة التاجر
   *  الجديدة»). 0 = no credit applied. The amount the customer still
   *  has to transfer is total − walletCreditApplied. Never set by the
   *  client — computed server-side from the wallet ledger. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  walletCreditApplied!: number;
  /** Design216 ease (c) — vendor full/partial policy snapshot for
   *  product orders (order-payment-policy.ts): the explicit mode at
   *  creation (null = legacy vendor, method decided), the online
   *  amount due NOW (receipt must equal amountDueNow - wallet
   *  credit), and the balance due on delivery/pickup + how it is
   *  collected. Legacy rows: null mode, 0 amounts — presenters fall
   *  back to total/cash by method, exactly the old behaviour. */
  @Column({ type: 'varchar', nullable: true })
  paymentModeSnapshot?: VendorPaymentMode | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  amountDueNow!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  balanceDue!: number;
  @Column({ type: 'varchar', nullable: true })
  balanceMethod?: BalanceMethod | null;
  /** Split-online second receipt: how/when the remaining balance
   *  was actually collected ('online' + timestamp on vendor
   *  confirm of the balance receipt). Null until then. */
  @Column({ type: 'varchar', nullable: true }) balancePaidMethod?:
    'cash_on_delivery' | 'online' | null;
  @Column({ type: 'timestamptz', nullable: true }) balancePaidAt?: Date | null;
  /** Money-adversarial-3 P2-6: when the vendor confirmed the
   *  courier handed over the cash he collected at the door
   *  (split_cash balance / COD total). Null = courier still
   *  holds it (debt in his statement); set = debt cleared. */
  @Column({ type: 'timestamptz', nullable: true })
  courierCashSettledAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
  @OneToMany(() => OrderItem, (i) => i.order, { cascade: true })
  items!: OrderItem[];
  @OneToMany(() => OrderStatusHistory, (h) => h.order, { cascade: true })
  history!: OrderStatusHistory[];
}

@Entity('order_items')
// Finish-line perf slice (2026-12-07): every order-items read is keyed
// by orderId (GET /orders relations, GET /finance/report) and the table
// had no index on it — a sequential scan per read.
@Index('IDX_perf_order_items_order', ['orderId'])
@Index('IDX_dbh_order_items_product', ['productId'])
export class OrderItem {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @ManyToOne(() => Order, (o) => o.items)
  @JoinColumn({ name: 'orderId' })
  order!: Order;
  @Column() orderId!: string;
  @Column() productId!: string;
  @Column() nameSnapshot!: string;
  @Column({ type: 'varchar', nullable: true }) nameSnapshotEn?: string | null;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) priceSnapshot!: number;
  /** Food-extra F-14: fractional quantity for kilo/liter items. */
  @Column({
    type: 'decimal',
    precision: 12,
    scale: 3,
    transformer: {
      to: (v: number) => v,
      from: (v: string | number | null) => (v == null ? v : Number(v)),
    },
  })
  quantity!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) total!: number;
  /** R35 fix (S1-D3) — chosen size for sized (fashion) products;
   *  null when the product has no sizes. Swapped by the exchange flow. */
  @Column({ type: 'varchar', nullable: true }) size?: string | null;
  /** لقطة نوع كمية المنتج وقت إنشاء البند: الإلغاء/الاسترداد يرجّع
   *  المخزون فقط لو البند اتحجز من مخزون محدود فعلًا — حتى لو
   *  التاجر غيّر نوع المنتج بعد الطلب. الافتراضي 'limited' لأن كل
   *  الطلبات القديمة حجزت من المخزون. */
  @Column({ type: 'varchar', default: 'limited' }) quantityType!:
    'limited' | 'open';
  /** Design216 ease (a) — server-priced cart extras snapshot
   *  [{code,nameAr,price}] (order-extras.ts catalogue) + per-unit
   *  total. Item total = (priceSnapshot + extrasTotal) x quantity;
   *  subtotal/commission/refund all read the item total, so the
   *  vendor is paid for extras. Null/0 = no extras (legacy rows). */
  @Column({ type: 'jsonb', nullable: true }) extras?:
    { code: string; nameAr: string; nameEn?: string; price: number }[] | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  extrasTotal!: number;
}

@Entity('order_status_history')
@Index('IDX_arch_order_history_order_created', ['orderId', 'createdAt'])
export class OrderStatusHistory {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @ManyToOne(() => Order, (o) => o.history)
  @JoinColumn({ name: 'orderId' })
  order!: Order;
  @Column() orderId!: string;
  @Column() status!: string;
  @Column({ nullable: true }) changedBy?: string;
  @Column({ nullable: true }) note?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** شات الطلب (فكرة 2 من القسم (ب) — better-features-PROPOSAL.md):
 *  محادثة قصيرة مربوطة بالطلب النشط بين العميل والمندوب المكلَّف،
 *  تحل «مش لاقي العنوان» من غير تبادل أرقام برّه التطبيق. رسالة
 *  واحدة = طلب + مرسل (userId) + دوره وقت الإرسال + نص حتى 500
 *  حرف + وقت الإرسال. لا يُخزَّن أي رقم تليفون هنا أبدًا (التحقق
 *  في order-chat.ts يرفض الرسائل الحاملة رقمًا)، ولا يُحذف سجل
 *  المحادثة بانتهاء الطلب — يبقى للقراءة فقط. */
@Entity('order_messages')
@Index(['orderId', 'createdAt'])
export class OrderMessage {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() orderId!: string;
  /** users.id للمرسل. */
  @Column() senderId!: string;
  /** دور المرسل وقت الإرسال: 'customer' (عميل الطلب) أو 'courier'
   *  (المندوب المكلَّف). المالك لا يرسل أبدًا — يقرأ فقط. */
  @Column({ type: 'varchar' }) senderRole!: 'customer' | 'courier';
  @Column({ type: 'text' }) body!: string;
  @Column({ type: 'text', nullable: true }) bodyEn?: string | null;
  @Column({ type: 'text', nullable: true }) bodyAr?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Doctor follow-up settings (fix round 14, 2026-11-29 — Ahmed notes
 *  19/20/37): every doctor sets his own consultation price (the
 *  resource's pricePerUnit), working days + hours, days off, how many
 *  follow-ups («إعادات») each patient gets, and the price of EACH
 *  follow-up separately (index 0 = 1st follow-up, 1 = 2nd, ...). The
 *  1st follow-up may be FREE (0); the 2nd free or paid — per doctor.
 *  Stored on the doctor's bookable resource (the doctor profile), not
 *  on the vendor: a vendor may own several clinics/resources. */
export interface DoctorSettings {
  /** Weekday numbers the doctor works: 0 = Sunday … 6 = Saturday
   *  (JS getUTCDay). null/undefined = every day (no restriction). */
  workingDays?: number[] | null;
  /** Days off as YYYY-MM-DD — booking on one is rejected server-side. */
  daysOff?: string[] | null;
  /** Follow-ups allowed per patient per consultation. null = default. */
  followUpCount?: number | null;
  /** EGP price per follow-up ordinal: [1st, 2nd, ...]. null = default. */
  followUpPrices?: number[] | null;
  /** R35 (D5) — doctor working hours {from: "HH:MM", to: "HH:MM",
   *  slotMinutes}. Required for doctor resources; validated in
   *  validateDoctorSettings (never passed through unvalidated). */
  workingHours?: { from: string; to: string; slotMinutes: number } | null;
  /** R35 (D6) — disabled slot start-hours (0–23) for this doctor:
   *  the doctor switched those hours off in his panel; no booking
   *  may start in one. null/undefined = none disabled. */
  disabledSlots?: number[] | null;
}
/** Defaults for doctors that predate round 14 (seed + boot heal):
 *  2 follow-ups per consultation; 1st free, 2nd 50 EGP. */
export const DOCTOR_FOLLOW_UP_DEFAULT_COUNT = 2;
export const DOCTOR_FOLLOW_UP_DEFAULT_PRICES: number[] = [0, 50];
export type VisitReason = 'new' | 'followup';

@Entity('bookable_resources')
@Index(['vendorId'])
export class BookableResource {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @Column() vendorId!: string;
  @Column() categoryId!: string;
  @Column({ type: 'varchar' }) type!: string; // field | table | doctor | hall | lesson | outings
  /** نوع مكان الألعاب (type='outings' بس): مفتاح من
   *  OUTINGS_VENUE_TYPES أو نص حر لنوع جديد (حتى 40 حرفًا).
   *  null = بلا نوع (أو مورد مش مكان ألعاب). */
  @Column({ type: 'varchar', nullable: true }) subtype?: string | null;
  /** سعة الحجوزات (أحمد 2026-12-09 — 3 تعديلات): أقصى عدد
   *  حجوزات متزامنة في كل نص ساعة / كل ساعة لهذا المورد.
   *  null = الافتراضي 1. الملاعب دايمًا 1 (منع الحجز المزدوج
   *  للملاعب فقط)؛ غيرها من إعداد صاحب النشاط (مثال: بلايستيشن
   *  4 حجوزات في الساعة). */
  @Column({ type: 'int', nullable: true }) maxBookingsPerHalfHour?:
    number | null;
  @Column({ type: 'int', nullable: true }) maxBookingsPerHour?: number | null;
  /** Food-extra F-04/F-17: persons this table seats (null = no seat
   *  cap configured; guests then capped at 30 by the DTO). Distinct
   *  from the concurrent-bookings capacity above. */
  @Column({ type: 'int', nullable: true }) seats?: number | null;
  /** Food-extra F-08: vendor-set max booking length in hours
   *  (null = platform default per type; table default 4). */
  @Column({ type: 'int', nullable: true }) maxBookingHours?: number | null;
  @Column() nameAr!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 })
  pricePerUnit!: number; /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;

  /** Night rate for field-type resources (e.g. floodlit hours). When set,
   *  bookings starting at/after nightFromHour are charged this instead of
   *  pricePerUnit (the daytime rate). Single source of truth for the
   *  booking price — it must match the matching products' day/night
   *  prices (field: 150 day / 200 night). */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  nightPricePerUnit?: number | null;
  /** Hour (0–23) from which the night rate applies. Default 18. */
  @Column({ type: 'int', nullable: true }) nightFromHour?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  depositAmount!: number;
  /** R35 — ONE disabled-slots column, TWO shapes by resource type
   *  (jsonb, so the DB holds either): doctor rows store slot
   *  start-HOURS as numbers (D6 — set from toggleDocSlot /
   *  saveDoctorHours, read via doctorSettingsOf); field rows store
   *  "HH:MM" strings (Fields D4 — set from PATCH /resources/:id,
   *  read by createBooking + availability). Readers must coerce:
   *  doctorSettingsOf maps strings to hours, availability maps
   *  numbers to "HH:00". */
  @Column({ type: 'jsonb', nullable: true }) disabledSlots?: Array<
    string | number
  > | null;
  @Column({ nullable: true }) depositRefundPolicy?: string;
  /** Doctor/field working hours: { from: "09:00", to: "17:00", slotMinutes: 30 } */
  @Column({ type: 'jsonb', nullable: true }) workingHours?: {
    from: string;
    to: string;
    slotMinutes: number;
  } | null;
  /** Fix round 14 — doctor profile settings (Ahmed notes 19/37).
   *  Only meaningful on type='doctor' rows; null = unrestricted /
   *  defaults (see DoctorSettings + healDoctorFollowUpDefaults). */
  @Column({ type: 'jsonb', nullable: true }) workingDays?: number[] | null;
  /** Days off (YYYY-MM-DD) — booking on one is rejected server-side. */
  @Column({ type: 'jsonb', nullable: true }) daysOff?: string[] | null;
  /** Follow-ups allowed per patient per consultation (null = default 2). */
  @Column({ type: 'int', nullable: true }) followUpCount?: number | null;
  /** EGP price per follow-up ordinal: [1st, 2nd, ...] (null = default [0, 50]). */
  @Column({ type: 'jsonb', nullable: true }) followUpPrices?: number[] | null;
  @Column({ default: true }) isActive!: boolean;
  /** Clinic sequence (Ahmed 2026-12-16): the employee account this
   *  resource belongs to (the doctor himself). Null = unassigned.
   *  Assignment lets that employee reach his OWN schedule under a
   *  granted booking/resource permission; it grants nothing alone. */
  @Column({ type: 'varchar', nullable: true }) assignedUserId?: string | null;
  /** Emergency absence windows for THIS resource only
   *  [{id,startsAt,endsAt,reason,createdBy,createdAt}] — one doctor
   *  away never closes the whole clinic. [] = none. */
  @Column({ type: 'jsonb', default: [] }) absenceWindows!: Array<{
    id: string;
    startsAt: string;
    endsAt: string;
    reason: string | null;
    createdBy: string;
    createdAt: string;
  }>;
  /** Emergency recovery (Ahmed 2026-12-16): voluntary extra slots the
   *  doctor/secretary opened for emergency-affected patients
   *  [{id,date,startTime,createdBy,usedByBookingId}]. [] = none.
   *  Stripped from public presentation. */
  @Column({ type: 'jsonb', default: [] }) emergencyExtraSlots!: Array<{
    id: string;
    date: string;
    startTime: string;
    durationMins?: number;
    insertBetween?: boolean;
    createdBy: string;
    usedByBookingId: string | null;
  }>;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('bookings')
@Index(['bookingNumber'], { unique: true })
// DB-level double-booking guard (phase-1 §4.6): one confirmed/awaiting booking
// per resource+date+start_time. Cancelled/completed bookings do not block.
// أحمد 2026-12-09 (3 تعديلات): القيد ده للملاعب بس —
// «الملاعب فقط هي اللي ممنوع حجز مزدوج لنفس الوقت». باقي الأنواع
// (قاعات، طاولات، أطباء، دروس، خروجات) سعتها من إعداد صاحب النشاط
// (maxBookingsPerHalfHour/maxBookingsPerHour) وفحص السعة في
// createBooking؛ القيد هنا backstop للملاعب بس عبر عمود resourceType
// (لقطة من نوع المورد وقت الإنشاء؛ null لحجوزات الخدمة بلا مورد).
// R35-HALLS: this index is only the exact-startTime backstop. A hall is
// sold per DAY/NIGHT period, not per hour, so two hall bookings on the
// same date at different startTimes inside one period are a conflict too —
// that period guard lives in createBooking() (app-level, in-transaction);
// a period cannot be expressed in this index without a generated column.
// Named (blocker-drift): three-changes-booking-capacity.sql created
// this same partial unique under a stale auto name; one name only now.
@Index(
  'IDX_bookings_field_double_booking',
  ['resourceId', 'date', 'startTime'],
  {
    unique: true,
    where: `"status" IN ('confirmed','awaiting_payment_confirmation') AND "resourceType" = 'field'`,
  },
)
@Index(['userId'])
// Finish-line perf slice (2026-12-07): report/list hot paths filter by
// vendor + creation day and by status (see perf-REPORT.md).
@Index('IDX_perf_bookings_vendor', ['vendorId'])
@Index('IDX_perf_bookings_created_at', ['createdAt'])
@Index('IDX_perf_bookings_status', ['status'])
@Index('IDX_perf_bookings_vendor_created', ['vendorId', 'createdAt'])
@Index('IDX_arch2_bookings_resource', ['resourceId'])
@Index('IDX_arch2_bookings_product', ['productId'])
export class Booking {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @Column() bookingNumber!: string;
  @Column() userId!: string;
  /** Fix round 8 (service bookings) — NULL for service bookings (a
   *  priced product booked directly from a vendor, with no bookable
   *  resource: home services, courses, car maintenance). The partial
   *  UNIQUE index on (resourceId, date, startTime) treats NULLs as
   *  distinct, so service bookings never false-conflict with each
   *  other. Every read path must tolerate a null resourceId. */
  @Column({ type: 'varchar', nullable: true }) resourceId?: string | null;
  /** نوع المورد وقت الحجز (لقطة من BookableResource.type — أحمد
   *  2026-12-09): يدعم القيد الفريد الجزئي للملاعب فقط (منع الحجز
   *  المزدوج للملاعب بس). null لحجوزات الخدمة بلا مورد. */
  @Column({ type: 'varchar', nullable: true }) resourceType?: string | null;
  /** Fix round 8 (service bookings) — the booked vendor, set directly
   *  on service bookings (and derivable from the resource otherwise).
   *  The vendor's bookings list and the owner hard-delete use it, so a
   *  service booking is visible to its vendor without a resource. */
  @Column({ type: 'varchar', nullable: true }) vendorId?: string | null;
  /** Customer note (service bookings: address / problem description). */
  @Column({ nullable: true }) notes?: string;
  /** Food-extra F-04: party size for table bookings (the UI always
   *  asked; the server never stored it). Null = legacy/non-table. */
  @Column({ type: 'int', nullable: true }) guests?: number | null;
  /** Fix round 8 — optional product driving the price (per-service
   *  home-services pricing): when set, the product must belong to the
   *  resource's vendor and the booking price/deposit come from it. */
  @Column({ type: 'varchar', nullable: true }) productId?: string | null;
  @Column({ type: 'date' }) date!: string;
  @Column() startTime!: string; // "HH:MM"
  @Column() endTime!: string;
  @Column({ default: 1 }) hoursCount!: number;
  /** مدة الحجز الفعلية بالدقائق (لقطة: صالون/خدمة قد تكون 30 أو
   *  180؛ null لصفوف قديمة = hoursCount×60 أو slot الطبيب). */
  @Column({ type: 'int', nullable: true }) durationMinutes?: number | null;
  /** تذكير قبل الموعد (P2-1): ختم الإرسال مرة واحدة (CAS). */
  @Column({ type: 'timestamptz', nullable: true }) reminderSentAt?: Date | null;
  /** ADV7 P2-8: payment-deadline reminder stamp (CAS, once) —
   *  separate from reminderSentAt so it never eats the appointment
   *  reminder. Migration: bookings-adv7-columns.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  paymentReminderSentAt?: Date | null;
  /** ADV7 P2-7: extra service product ids chosen with this booking
   *  (sorted); null = legacy row created before storage existed.
   *  Migration: bookings-adv7-columns.sql. */
  @Column({ type: 'jsonb', nullable: true })
  extraProductIds?: string[] | null;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) totalPrice!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  depositPaid!: number;
  /** R35-HALLS (D-02 staged deposit): cumulative CONFIRMED receipt
   *  money on this booking (deposit + any balance paid). depositPaid
   *  tracks only the deposit portion; paidAmount tracks everything, so
   *  the remaining balance is totalPrice - paidAmount and the refund
   *  engine prices what was actually paid (not the full total). 0
   *  until a receipt is vendor-confirmed; legacy rows stay 0 and the
   *  refund path falls back to paymentStatus='paid' => totalPrice. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  paidAmount!: number;
  /** سياسة الدفع اللي اتحجز بيها (لقطة من التاجر وقت الإنشاء —
   *  تغيير التاجر لسياسته بعدها مبيغيّرش حجوزات قديمة):
   *  'online_full' | 'cash_full' | 'split_cash' | 'split_online'.
   *  NULL = حجز قديم قبل الميزة = كله أونلاين. */
  @Column({ type: 'varchar', nullable: true })
  paymentMode?: VendorPaymentMode | null;
  /** طريقة تحصيل الباقي (لقطة — للتقسيم بس): 'cash_on_delivery'
   *  (كاش عند الحضور) أو 'online' (أونلاين عند الحضور). NULL
   *  للكامل (مفيش باقي أصلًا) وللحجوزات القديمة. */
  @Column({ type: 'varchar', nullable: true }) balanceMethod?:
    'cash_on_delivery' | 'online' | null;
  /** لقطة عمولة التاجر وقت الحجز (أحمد 2026-12-09 — تأجير
   *  السيارات باشتراك وعمولة): نفس قرار منتج 3 بتاع الطلبات —
   *  حجز أُنشئ قبل تغيير النموذج/النسبة يفضل على لقطته (لا
   *  رجعية). حجز قديم بلا لقطة (null) يُحسب بالشروط الحالية.
   *  null = قبل الميزة أو بلا عمولة مستحقة. */
  @Column({ type: 'decimal', precision: 5, scale: 2, nullable: true })
  commissionRateSnapshot?: number | null;
  @Column({ type: 'boolean', nullable: true }) commissionAccruesSnapshot?:
    boolean | null;
  /** مبلغ العربون اللي اتحجز بيه (لقطة وقت الإنشاء: من التاجر
   *  للتقسيم، ومن المورد للقاعة/الطاولة — مجمدة، تعديل التاجر/
   *  المورد بعدها لا يغيّر حجزًا قائمًا). NULL للكامل بلا عربون
   *  وللحجوزات القديمة (ترجع للقيم الحية). */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  vendorDepositAmount?: number | null;
  /** لقطة سياسة استرداد عربون القاعة وقت الحجز (adv-extra P1-9):
   *  تعديل التاجر لنص السياسة بعد الحجز لا يغيّر استرداد حجز قائم.
   *  NULL = حجز قديم/غير قاعة (يرجع لنص المورد الحي). */
  @Column({ type: 'text', nullable: true })
  depositRefundPolicySnapshot?: string | null;
  /** Money-adv6 P1-1: appointment BEFORE the customer's first
   *  self-reschedule. Cancel-refund bands price from the EARLIER of
   *  this and the current appointment, so moving a booking out of a
   *  late-cancel band cannot manufacture a full refund. NULL = never
   *  self-rescheduled (vendor moves never stamp it). */
  @Column({ type: 'timestamptz', nullable: true })
  originalAppointmentAt?: Date | null;
  /** طريقة تحصيل الباقي فعلًا (لما يتحصّل): 'cash_on_delivery' أو
   *  'online'. NULL لحد ما الباقي يتحصّل. التقارير بتقسم المدفوع
   *  بيها (paidOnline / paidCash). */
  @Column({ type: 'varchar', nullable: true }) balancePaidMethod?:
    'cash_on_delivery' | 'online' | null;
  /** وقت تحصيل الباقي (لعمولة الموظف على كل دفعة: العربون بعمولة
   *  وقت دفعه paidAt، والباقي بعمولة وقت دفعه balancePaidAt). */
  @Column({ type: 'timestamptz', nullable: true }) balancePaidAt?: Date | null;
  /** المدفوع أونلاين فعلًا (إيصالات مؤكدة) والمدفوع كاش فعلًا
   *  (تأكيد التاجر لاستلام الكاش) — مجموعهما = paidAmount دائمًا.
   *  صفوف قديمة (قبل الميزة) بصفر في الاتنين: التقارير بترجع
   *  لطريقة الدفع (paymentMethod) في الحالة دي. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  paidOnlineAmount!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  paidCashAmount!: number;
  /** Wallet-extra P2-4: refund-wallet credit spent on THIS booking at
   *  creation (same per-vendor wallet as orders) — part of paidAmount,
   *  reversed if the booking is cancelled before payment completes.
   *  Never set by the client. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  walletCreditApplied!: number;
  @Column({ type: 'varchar', default: 'awaiting_payment_confirmation' })
  status!: BookingStatus;
  @Column({ type: 'varchar' }) paymentMethod!: PaymentMethod;
  @Column({ type: 'varchar', default: 'awaiting_payment_confirmation' })
  paymentStatus!: PaymentStatus;
  /** Fix round 14 — doctor visit (Ahmed notes 19/20/37). The PATIENT
   *  chooses «كشف جديد» ('new') or «إعادة» ('followup') at booking;
   *  the price follows the choice (consultation price vs the
   *  per-follow-up price for that ordinal — 0 when that follow-up is
   *  free). Null on non-doctor bookings (the field is meaningless
   *  there); null on pre-round-14 doctor rows (treated as 'new'). */
  @Column({ type: 'varchar', nullable: true }) visitReason?: VisitReason | null;
  /** Fix round 14 — the patient's FOUR-PART name (الاسم الرباعي) as
   *  given at booking. Follow-ups are counted BY THIS NAME per doctor
   *  (note 19, corrected 20:51 — four-part, not three-part): the
   *  account's fullName is used when the caller sends none, but it
   *  must itself be four-part for a doctor booking. Normalized
   *  (trimmed, single spaces) at write time. */
  @Column({ type: 'varchar', nullable: true }) patientName?: string | null;
  /** Fix round 14 — 1-based ordinal of this follow-up (1 = first
   *  إعادة after the consultation). Null for «كشف جديد» bookings. */
  @Column({ type: 'int', nullable: true }) followUpOrdinal?: number | null;
  /** Fix round 8 (D3/N8) — stamped by POST /bookings/:id/mark-paid
   *  (customer declared the transfer) and by confirm-payment (vendor
   *  confirmed receipt). GET /payments/mine reads this as the payment
   *  date. The method snapshot is paymentMethod (chosen at booking). */
  @Column({ type: 'timestamptz', nullable: true }) paidAt?: Date | null;
  /** Fix round 14 (receipt flow, notes 1 + 21) — same receipt
   *  snapshot as Order: the customer's submitted receipt for this
   *  booking, confirmed/rejected by the vendor. Bookings are
   *  prepaid-only, so `receiptAmount` must equal `totalPrice`. */
  @Column({ type: 'varchar', nullable: true }) receiptNumber?: string | null;
  /** R60 — receipt photo, same shape as Order.receiptPhotoUrl. */
  @Column({ type: 'text', nullable: true }) receiptPhotoUrl?: string | null;
  @Column({ type: 'varchar', nullable: true })
  receiptMethod?: PaymentMethod | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  receiptAmount?: number | null;
  @Column({ type: 'varchar', nullable: true }) receiptStatus?:
    'pending' | 'confirmed' | 'rejected' | null;
  @Column({ type: 'timestamptz', nullable: true })
  receiptSubmittedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true })
  receiptConfirmedAt?: Date | null;
  @Column({ type: 'jsonb', nullable: true }) vendorPaymentDetail?: {
    method: string;
    label: string;
    value: string;
    bankName?: string;
    bankAccountName?: string;
  } | null;
  /** S4b — full snapshot of the vendor's payment setup at BOOKING
   *  time (same purpose as Order.payDetailsSnapshot: warn the
   *  customer if the vendor changed his payment details after the
   *  booking was created). Added by synchronize (house style). */
  @Column({ type: 'jsonb', nullable: true }) payDetailsSnapshot?: {
    details: PaymentDetails;
    enabled: PaymentMethod[] | null;
  } | null;
  /** Emergency recovery (Ahmed 2026-12-16): when a doctor emergency
   *  hits this booking, the customer's options live here (substitute
   *  doctor / earliest / extra slot / priority waitlist / full
   *  refund). Nothing moves without the customer's choice. */
  @Column({ type: 'jsonb', nullable: true }) emergencyRecovery?:
    import('./emergency-recovery').EmergencyRecoveryState | null;
  /** Gap-ops E (2026-12-17) — past-confirmed sweep stamps: when the
   *  vendor was reminded to close a confirmed booking whose
   *  appointment already passed (completed / no-show), and when it
   *  was escalated to the owner. NULL = not yet reminded/escalated;
   *  the CAS claim on these columns is the once-only guard. Added
   *  by synchronize + migrations/gap-ops-e-past-booking-columns.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  pastDueRemindedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true })
  pastDueEscalatedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('couriers')
@Index(['userId'])
@Index('IDX_arch_couriers_company', ['companyId'])
@Index('IDX_arch_couriers_status_availability', ['status', 'availability'])
export class Courier {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  /** Delivery company the courier belongs to (fix round 3, 2026-11-28,
   *  F16 «courier affiliation»). Nullable: null/empty = freelance («حر»).
   *  Couriers stay platform-wide (pooled jobs) — this is a visible
   *  attribute on the courier, NOT a private company roster. */
  @Column({ type: 'varchar', nullable: true }) company?: string | null;
  /** Link to the registered delivery company (courier-affiliation
   *  billing, 2026-12-08): the company the courier picked from the
   *  registration dropdown («تبع شركة ولا حر»). Null = freelance.
   *  `company` (the name string) stays as the display value and is
   *  kept in sync with this link, so every existing surface that reads
   *  the name keeps working; the id is the truth for billing. */
  @Column({ type: 'uuid', nullable: true }) companyId?: string | null;
  /** فكرة 2 (أحمد 2026-12-10) — مين قرّر الانتماء: 'company' = الشركة
   *  (تاجر قسم النقل والتوصيل) ضافته بنفسها كموظف تابع لها، فالمندوب
   *  نفسه ما يقدرش يغيّر انتماءه ولا يفكّه — الشركة بس اللي تضيف
   *  وتشيل. 'self' = المندوب اختار الشركة بنفسه عند التسجيل/تعديل
   *  ملفه (السلوك القديم). 'owner' = مالك المنصة ضبطه. NULL = حر
   *  أو صف قديم قبل العمود (يُعامل معاملة 'self' — ما يكسرش حد).
   *  Added by synchronize (NULL لكل الصفوف القديمة). */
  @Column({ type: 'varchar', nullable: true }) affiliationSource?:
    'company' | 'self' | 'owner' | null;
  /** Free-text note the courier wrote with his join request (fix round 4,
   *  G7: the join page's «عايز توصّل طلبات؟» form has only an optional
   *  detail field — the note is kept so the owner sees it with the
   *  request). Nullable; null when registered via the full setup form. */
  @Column({ type: 'varchar', nullable: true }) note?: string | null;
  @Column({ nullable: true }) vehicleType?: string;
  @Column({ nullable: true }) licenseNo?: string;
  @Column({ type: 'jsonb', default: [] }) coverageAreas!: string[];
  @Column({ type: 'jsonb', nullable: true }) coverageAreasEn?: string[] | null;
  @Column({ type: 'varchar', default: 'pending_approval' })
  status!: CourierStatus;
  @Column({ type: 'varchar', default: 'available' }) availability!:
    'available' | 'busy';
  /** Why the flag has its current value: 'delivery' = set by accept/deliver
   *  (delivery-driven), 'manual' = the courier toggled himself off duty.
   *  The read-side availability check heals a 'delivery' busy flag when
   *  no active delivery exists (stale busy after a delivery completed
   *  through another path); a 'manual' busy flag is never healed — the
   *  courier chose to be off duty. */
  @Column({ type: 'varchar', nullable: true }) availabilitySource?:
    'manual' | 'delivery' | null;
  /** Courier GPS acknowledgement (Ahmed 2026-11-26): the courier must keep
   *  location ON at all times so the merchant sees the nearest courier.
   *  Registration is REJECTED without it. */
  @Column({ default: false }) gpsAcknowledged!: boolean;
  @Column({ type: 'timestamptz', nullable: true }) gpsAckAt?: Date;
  /** Live position (free browser geolocation API — no key, no card).
   *  Updated by the courier himself via POST /couriers/me/location;
   *  surfaced to vendors/owner in the available-couriers and team lists.
   *  timestamptz (NOT naive timestamp): the freshness check compares
   *  instants, and a naive column reads back in the READER's TZ — a
   *  value written DB-side in +03 read by a Cairo (+02) process skews
   *  +1h and a stale location looks fresh (F17 failed on the merge
   *  run for exactly this reason). */
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true }) lat?:
    number | null;
  @Column({ type: 'decimal', precision: 10, scale: 7, nullable: true }) lng?:
    number | null;
  @Column({ type: 'timestamptz', nullable: true }) lastLocationAt?: Date | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  ratingAvg!: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** A registered delivery company (courier-affiliation billing,
 *  2026-12-08 — Ahmed: the courier picks his company (or «حر») from
 *  a dropdown at registration, and the owner bills the company for
 *  its couriers' work). Companies are registered by the OWNER only;
 *  couriers never create one — they only pick from the registered
 *  list. A courier whose `company` name has no row here is a legacy
 *  free-text affiliation: visible, but not billable until the owner
 *  registers the company. */
@Entity('delivery_companies')
@Index(['name'], { unique: true })
// فكرة 2 (أحمد 2026-12-10): شركة واحدة لكل نشاط تاجر (NULLs متميزة
// في Postgres فشركات المالك القديمة بلا نشاط ما تتعارضش).
// Name matches idea2-delivery-company-couriers.sql (blocker-drift).
@Index('IDX_delivery_companies_vendorId', ['vendorId'], { unique: true })
// FK-support index (fk-support-indexes.sql, chain 47): parent user
// DELETE ... SET NULL must not seq-scan delivery_companies.
@Index('IDX_dbh_delivery_companies_owner', ['ownerUserId'])
export class DeliveryCompany {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** فكرة 2 (أحمد 2026-12-10) — الشركة تسجّل كعميل وتطلب تكون تاجر:
   *  لما يُعتمد نشاطها في قسم «النقل والتوصيل» يتربط صف الشركة
   *  بالنشاط (vendorId) وبصاحب الحساب (ownerUserId)، وصاحب النشاط
   *  هو اللي يضيف مناديبه ويشيلهم بنفسه من لوحته. NULL = شركة
   *  سجّلها مالك المنصة بالطريق القديم (بلا حساب/نشاط) — تفضل شغالة
   *  زي ما هي. محاسبة الشركة المربوطة بنشاط هي محاسبة التاجر نفسه
   *  (اشتراك/عمولة النشاط) — مفيش فاتورة شركة تانية فوقها، عشان
   *  كده revenueModel بتاعها يفضل NULL لحد ما المالك يضبطه.
   *  R1-D302: فوترة الشركة المرتبطة = عمولة أجرة التوصيل بس
   *  (نموذج/نسبة الشركة)، واشتراكها الشهري صفر دائمًا لأن
   *  اشتراكها هو اشتراك النشاط — بلا فوترة مزدوجة. Added by
   *  synchronize. */
  @Column({ type: 'uuid', nullable: true }) vendorId?: string | null;
  @Column({ type: 'uuid', nullable: true }) ownerUserId?: string | null;
  /** Company name — unique, the same name couriers see in the
   *  registration dropdown and in their affiliation label. */
  @Column() name!: string;
  @Column({ type: 'varchar', nullable: true }) phone?:
    | string
    | null; /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) nameAr?: string | null;

  @Column({ type: 'varchar', nullable: true }) email?: string | null;
  @Column({ type: 'varchar', nullable: true }) address?: string | null;
  /** Billing model, exactly like a vendor's (R65): 'subscription' =
   *  monthly fee only, 'commission' = % of delivered-order delivery
   *  fees only, 'both' = both. Null = no billing model yet — the
   *  company is registered but NOT billable (billing reads billable
   *  false and recording a payment 400s) until the owner sets terms. */
  @Column({ type: 'varchar', nullable: true }) revenueModel?:
    'subscription' | 'commission' | 'both' | null;
  /** Monthly subscription amount (EGP) when the model includes it. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  subscriptionAmountMonthly!: number;
  /** Commission % of the delivery fees of delivered orders executed
   *  by the company's couriers, when the model includes it. */
  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  commissionPercent!: number;
  @Column({ default: true }) isActive!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Delivery-company terms history (same D-17 rule as PlanPriceHistory):
 *  a terms edit NEVER rewrites past dues — it closes the open row
 *  (validTo = now) and opens a new one (validFrom = now). Subscription
 *  months are priced from the row in effect during that month and each
 *  delivered order takes the commission % in effect at its delivery
 *  time, so a change applies forward only, never retroactively. */
@Entity('delivery_company_rate_history')
@Index(['companyId'])
@Index(['validFrom'])
export class DeliveryCompanyRateHistory {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() companyId!: string;
  @Column({ type: 'varchar', nullable: true }) revenueModel?:
    'subscription' | 'commission' | 'both' | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  subscriptionAmountMonthly!: number;
  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  commissionPercent!: number;
  @Column({ type: 'timestamptz' }) validFrom!: Date;
  @Column({ type: 'timestamptz', nullable: true }) validTo?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** One recorded payment from a delivery company to the owner — the
 *  company ledger, mirroring SubscriptionPayment for vendors. Every
 *  payment is written here at the moment the owner records it; the
 *  finance report reads these rows as platform-revenue lines, and the
 *  company billing endpoint subtracts them from accrued dues. A
 *  subscription payment covers ONE calendar month (periodStart/End);
 *  paying an already-paid month again is a 409. */
@Entity('delivery_company_payments')
@Index(['companyId'])
@Index(['paidAt'])
export class DeliveryCompanyPayment {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() companyId!: string;
  /** 'subscription' = monthly fee; 'commission' = commission on delivered-order delivery fees. */
  @Column({ type: 'varchar' }) kind!: 'subscription' | 'commission';
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  /** cash | wallet | instapay | bank_transfer — the four real methods. */
  @Column({ type: 'varchar', nullable: true }) method?: string | null;
  @Column({ type: 'timestamptz' }) paidAt!: Date;
  /** Calendar month the subscription payment covers. Null for commission. */
  @Column({ type: 'date', nullable: true }) periodStart?: string | null;
  @Column({ type: 'date', nullable: true }) periodEnd?: string | null;
  @Column({ type: 'varchar', default: 'live' }) source!: 'live' | 'backfill';
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

@Entity('deliveries')
@Index(['orderId'], { unique: true })
@Index(['courierId'])
// Finish-line perf slice (2026-12-07): the courier finance report reads
// a courier's deliveries in creation order.
@Index('IDX_perf_deliveries_courier_created', ['courierId', 'createdAt'])
@Index('IDX_arch_deliveries_status_created', ['status', 'createdAt'])
export class Delivery {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() orderId!: string;
  /** Fix round 14 (note 31 — ONE courier rule): a multi-merchant NEAR
   *  order is ONE delivery job, not one per merchant. The anchor order
   *  stays in `orderId` (unique); EVERY order in the job — anchor
   *  included — is listed here. A single-merchant delivery holds
   *  exactly [orderId]. */
  @Column({ type: 'jsonb', default: [] }) groupOrderIds!: string[];
  /** R35 (D2) — couriers who REFUSED this job (spec: the vendor picks
   *  ANOTHER courier). A refuser is never re-offered the same job: he
   *  is excluded from his own pool view of it and from assign() for
   *  it. The legacy local flow tracked `declinedBy` per task; the
   *  server migration lost it — this restores it. Default [] for all
   *  pre-existing rows (synchronize default). */
  @Column({ type: 'jsonb', default: [] }) declinedCourierIds!: string[];
  @Column({ type: 'uuid', nullable: true }) courierId?: string | null;
  /** لحظة إسناد المندوب الحالي — شات الطلب يحجب عن البديل ما قبلها
   *  (P1-6). null في صفوف قديمة = بلا حجب (لا تاريخ معروف). */
  @Column({ type: 'timestamptz', nullable: true })
  courierAssignedAt?: Date | null;
  @Column({ type: 'varchar', default: 'pending' }) status!: DeliveryStatus;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  fee!: number;
  @Column({ nullable: true }) pickupAddress?: string;
  @Column({ nullable: true }) deliveryAddress?: string;
  /** R35 (D-56/D3) — delivery contact phone from the chosen address
   *  (addr.phone, else the customer's account phone), stored with the
   *  job so the courier can reach the customer without a second lookup.
   *  The stored deliveryAddress is the FULL formatted address (see
   *  formatDeliveryAddress in commerce.module.ts — parts + phone). */
  @Column({ nullable: true }) deliveryPhone?: string;
  /** R35 (sections item 10 / D-13) — text, not varchar(255): the
   *  courier photographs the delivery and the frontend sends a base64
   *  data URL (typically 60–200 KB); varchar(255) rejected it and the
   *  proof could never be saved. No new file-storage infra in R35. */
  @Column({ type: 'text', nullable: true }) proofImageUrl?: string;
  @Column({ type: 'timestamptz', nullable: true }) deliveredAt?: Date;
  /** بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08): لحظة جاهزية
   *  الطلب للاستلام — تُحسب عند إنشاء المهمة (تأكيد الطلب) = وقت
   *  التأكيد + وقت تجهيز التاجر. تُعرض على بطاقة المهمة («جاهز الساعة
   *  HH:MM»)، والقبول قبلها مسموح، أما تأكيد «تم الاستلام» قبلها
   *  فيمنعه السيستم (مفيش حاجة يستلمها أصلًا). null في صفوف قديمة =
   *  بلا قيد (تُعامل كجاهزة). */
  @Column({ type: 'timestamptz', nullable: true }) readyAt?: Date | null;
  /** لقطة وقت التجهيز (دقائق) الساري على هذه المهمة — من إعدادات
   *  التاجر وقت إنشاء المهمة، أو من تعديله لكل طلب عند التأكيد. */
  @Column({ type: 'int', nullable: true }) prepMinutes?: number | null;
  /** لقطة نافذة الاستلام (دقائق بعد الجاهزية) السارية على المهمة. */
  @Column({ type: 'int', nullable: true }) pickupWindowMinutes?: number | null;
  /** كود تأكيد التسليم (F32-delivery، منقول هنا — انظر delivery-code.ts):
   *  PIN من 6 أرقام لمهمة التوصيل الواحدة، يُولد عند قبول المندوب،
   *  يظهر للعميل صاحب الطلب فقط (عرض طلبه + إشعار)، ويدخله العميل
   *  في تطبيقه بعد ضغطة المندوب «تم التسليم» ليُؤكَّد التسليم.
   *  استخدام واحد، يُبطل بعد التسليم/الإلغاء، 5 محاولات كحد أقصى،
   *  وصلاحية 7 أيام كحد أقصى. لا يظهر أبدًا للمندوب أو التاجر أو في
   *  المجمّع — يظهر فقط `deliveryCodeSet` (هل يوجد كود فعّال). */
  @Column({ type: 'varchar', nullable: true }) deliveryCode?: string | null;
  @Column({ type: 'timestamptz', nullable: true })
  deliveryCodeIssuedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true })
  deliveryCodeExpiresAt?: Date | null;
  @Column({ type: 'int', default: 0 }) deliveryCodeAttempts!: number;
  @Column({ type: 'timestamptz', nullable: true })
  deliveryCodeUsedAt?: Date | null;
  /** قفل الكود (أحمد 2026-12-08 §5 — يختلف عن تصميم F32-delivery
   *  الذي كان يعيد إصدار كود جديد تلقائيًا عند استنفاد المحاولات):
   *  بعد 5 محاولات خاطئة يُقفل الكود ويُصعَّد للإدارة (إشعار + تدقيق)
   *  ولا يُقبل أي كود حتى يفك المالك القفل (POST /deliveries/:id/unlock-code). */
  @Column({ type: 'timestamptz', nullable: true })
  deliveryCodeLockedAt?: Date | null;
  /** لحظة ضغطة المندوب «تم التسليم» — من هنا ينتظر السيستم كود العميل
   *  (handoverPending). تُمسح عند تأكيد الكود (تسليم) أو الإلغاء. */
  @Column({ type: 'timestamptz', nullable: true })
  handoverRequestedAt?: Date | null;
  /** تنبيه «المندوب قرب منك» (فكرة 8) — علَم مرة-واحدة: لحظة إرسال
   *  إشعار القرب لعميل هذه المهمة. null = لم يُرسل بعد؛ غير null =
   *  أُرسل ولن يُرسل مجددًا مهما تحدّث موقع المندوب بعدها. علَم واحد
   *  لكل مهمة توصيل (لا لكل طلب): مهمة المجموعة القريبة مشوار واحد
   *  لعنوان واحد (قاعدة ONE courier، جولة 14)، فإشعار واحد يكفي
   *  العميل بدل N إشعارات متطابقة. يُحجز ذرّيًا (UPDATE بشرط
   *  IS NULL) قبل الإرسال، فيفوز به أول تحديث موقع يعبر الحد فقط. */
  @Column({ type: 'timestamptz', nullable: true })
  courierNearbyNotifiedAt?: Date | null;
  /** Gap-ops D (2026-12-17): accept-time snapshots. Company billing
   *  used the courier's CURRENT affiliation, so switching companies
   *  (or deleting the courier) rewrote past commissions; the job now
   *  carries the company + courier name as they were when he
   *  accepted it. Null on pre-snapshot rows (billing falls back to
   *  the current affiliation for those, and deleteCourier backfills
   *  the snapshot before unlinking). */
  @Column({ type: 'uuid', nullable: true }) companyIdSnapshot?: string | null;
  @Column({ type: 'varchar', nullable: true }) companyNameSnapshot?:
    string | null;
  @Column({ type: 'varchar', nullable: true }) courierNameSnapshot?:
    string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('subscription_plans')
export class SubscriptionPlan {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() nameAr!: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;
  @Column({ nullable: true }) categoryId?: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) priceMonthly!: number;
  @Column({ type: 'jsonb', default: {} }) features!: Record<string, unknown>;
  @Column({ type: 'jsonb', nullable: true }) featuresEn?: Record<
    string,
    unknown
  > | null;
  @Column({ default: true }) isActive!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

@Entity('subscriptions')
@Index(['vendorId'])
@Index('IDX_arch_subscriptions_status_ends', ['status', 'endsAt'])
@Index('IDX_arch2_subscriptions_plan', ['planId'])
export class Subscription {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() planId!: string;
  @Column({ type: 'date' }) startsAt!: string;
  @Column({ type: 'date' }) endsAt!: string;
  @Column({ type: 'varchar', default: 'active' }) status!: SubscriptionStatus;
  /** How the subscription was paid: cash | wallet | instapay | bank_transfer
   *  (the four real methods — customer->merchant and merchant->Ahmed). */
  @Column({ nullable: true }) paymentMethod?: string;
  @Column({ type: 'timestamptz', nullable: true }) paidAt?: Date;
  @Column({ type: 'date', nullable: true }) graceUntil?: string | null;
  /** R35 (D-2) — last time the due-sweep sent this vendor a payment
   *  reminder (null = never). The sweep reminds at most once per day
   *  per vendor, so the owner-load sweep can run on every dues read
   *  without spamming the vendor. */
  @Column({ type: 'timestamptz', nullable: true }) lastReminderAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** One recorded payment from a vendor to the owner — the subscription /
 *  commission ledger (fix round 2, 2026-11-28, R18 «المشتركين»).
 *  Before this table existed, payments were only an audit-log line
 *  (subscription.cash_paid carried NO amount; commission.cash_paid did)
 *  and a subscription row kept only its LAST paidAt — so «total paid
 *  over the lifetime» and «which months were paid» could not be answered
 *  from the database at all. Every payment is now written here at the
 *  moment it is recorded (markCashPaid, markCommissionCashPaid), and the
 *  first read of the subscribers endpoint backfills older payments from
 *  the audit log + subscription rows (source='backfill', amount = the
 *  plan price at the time — never invented). */
@Entity('subscription_payments')
@Index(['vendorId'])
@Index(['subscriptionId'])
@Index(['paidAt'])
export class SubscriptionPayment {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column({ type: 'varchar', nullable: true }) subscriptionId?: string | null;
  /** 'subscription' = monthly subscription fee; 'commission' = commission paid to the owner. */
  @Column({ type: 'varchar' }) kind!: 'subscription' | 'commission';
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  /** cash | wallet | instapay | bank_transfer — the four real methods. */
  @Column({ type: 'varchar', nullable: true }) method?: string | null;
  @Column({ type: 'timestamptz' }) paidAt!: Date;
  /** Calendar month the subscription payment covers (first/last day). Null for commission. */
  @Column({ type: 'date', nullable: true }) periodStart?: string | null;
  @Column({ type: 'date', nullable: true }) periodEnd?: string | null;
  /** 'live' = recorded at payment time; 'backfill' = reconstructed from audit log / subscription rows. */
  @Column({ type: 'varchar', default: 'live' }) source!: 'live' | 'backfill';
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** R35 (D-17) — plan price history. A plan-price edit must NOT
 *  reprice past unpaid months: updatePlan closes the open row
 *  (validTo = now) and opens a new one (validFrom = now) instead of
 *  silently mutating priceMonthly. buildSubscriptionSummary prices
 *  each unpaid month from the row in effect during that month; a plan
 *  with no history rows (legacy / seed plan) falls back to its
 *  current price, so legacy dues are unchanged. */
@Entity('plan_price_history')
@Index(['planId'])
@Index(['validFrom'])
export class PlanPriceHistory {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() planId!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) priceMonthly!: number;
  @Column({ type: 'timestamptz' }) validFrom!: Date;
  @Column({ type: 'timestamptz', nullable: true }) validTo?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** سجل شروط التاجر التاريخي (إصلاح فلوس 2026-12-11 — نفس قاعدة
 *  DeliveryCompanyRateHistory): تغيير الرسوم أو تبديل نموذج
 *  الإيراد لا يسري بأثر رجعي أبدًا. كل تغيير بيقفل الصف المفتوح
 *  (validTo = لحظة التطبيق) ويفتح صفًا جديدًا، فشهر الاشتراك
 *  يُسعَّر من الصف الساري فيه وعمولة الطلب بلا لقطة من صف لحظته.
 *  فترة التجربة صف kind='trial' بمبلغ/عمولة صفر وvalidTo = اليوم
 *  بعد نهايتها — شهورها لا تستحق اشتراكًا ولا عمولة ولا توقّف
 *  النشاط. أول تغيير على تاجر بلا سجل بيزرع صف الشروط القديمة
 *  من بداية اشتراكه حتى تتجمّد متأخراته بسعرها. يُنشئه
 *  synchronize؛ وRLS بيتلقط تلقائيًا عند الإقلاع (rls.ts —
 *  ALTER TABLE ... ENABLE ROW LEVEL SECURITY لكل جدول كيان). */
@Entity('vendor_terms_history')
@Index(['vendorId'])
@Index(['validFrom'])
export class VendorTermsHistory {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  /** 'terms' = شروط سارية؛ 'trial' = فترة تجربة بلا رسوم. */
  @Column({ type: 'varchar', default: 'terms' }) kind!: 'terms' | 'trial';
  @Column({ type: 'varchar', nullable: true }) revenueModel?:
    'subscription' | 'commission' | 'both' | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  amountMonthly!: number;
  @Column({ type: 'decimal', precision: 5, scale: 2, default: 0 })
  commissionPercent!: number;
  @Column({ type: 'timestamptz' }) validFrom!: Date;
  @Column({ type: 'timestamptz', nullable: true }) validTo?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** R35 (D-1) — a merchant's subscription-payment receipt, pending the
 *  owner's confirmation. The merchant pays OUTSIDE the app (transfer
 *  from his own wallet/InstaPay/bank app to Ahmed's registered details,
 *  or cash handed to Ahmed) and submits {method, receiptNumber, amount}
 *  as the evidence; NOTHING is written to the money ledger until the
 *  owner confirms it — the confirm step is the only writer, exactly
 *  like the customer receipt flow (PaymentReceipt). One pending receipt
 *  per vendor at a time (a second submit while one is pending -> 409);
 *  a confirmed receipt for a month already paid in the ledger -> 409,
 *  so a subscription month can never be paid twice. Cash has no
 *  receipt number (receiptNumber null); non-cash methods require one.
 *  Lives in its own table — NOT payment_receipts (that table and its
 *  duplicate-receipt guard/index belong to W-R15; this table never
 *  shares a receipt number with it). */
@Entity('subscription_payment_receipts')
@Index(['vendorId'])
@Index(['subscriptionId'])
@Index(['status'])
// S4 — same normalised per-method uniqueness as PaymentReceipt
// (vendor subscription/commission receipts share the fraud surface:
// the same old reference could re-prove a second month's fee).
@Index('IDX_sub_receipts_live_method_ref', ['method', 'receiptNumberNorm'], {
  unique: true,
  where: `"status" IN ('pending','confirmed') AND "receiptNumberNorm" IS NOT NULL`,
})
// Phase2 track C: same live photo-hash uniqueness payment_receipts
// has (S4) — this table only had a check-then-insert service guard,
// so the same dues-receipt image raced across vendors/kinds/
// instances could land twice and settle two obligations. Created
// on existing DBs by migrations/phase2-track-c-data-finance.sql
// (fails loudly on pre-existing live duplicates — human decision);
// the pre-boot detector in main.ts groups this key too.
@Index('IDX_sub_receipts_live_photo_hash', ['receiptPhotoHash'], {
  unique: true,
  where: `"status" IN ('pending','confirmed') AND "receiptPhotoHash" IS NOT NULL`,
})
export class SubscriptionPaymentReceipt {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column({ type: 'varchar', nullable: true }) subscriptionId?: string | null;
  /** R65 — which money this receipt is evidence for: 'subscription'
   *  (a monthly subscription fee — the original R35 flow) or
   *  'commission' (commission owed to the owner). A confirmed
   *  commission receipt writes a ledger row kind='commission' with
   *  NO subscription-month binding and NO reactivation. One pending
   *  receipt per vendor PER KIND (a pending commission receipt never
   *  blocks a subscription receipt, and vice versa). Default
   *  'subscription' = every pre-existing row. Added by synchronize. */
  @Column({ type: 'varchar', default: 'subscription' }) kind!:
    'subscription' | 'commission';
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  /** cash | wallet | instapay | bank_transfer — the four real methods. */
  @Column({ type: 'varchar' }) method!: string;
  /** Transfer receipt / transaction number. Null for cash. */
  // Explicit varchar: `string | null` without a type makes
  // reflect-metadata report Object and TypeORM refuses to boot
  // (DataTypeNotSupportedError — caught by the timestamptz spec).
  @Column({ type: 'varchar', nullable: true }) receiptNumber?: string | null;
  /** S4 — normalised reference, the dedup key (same rule as
   *  PaymentReceipt.receiptNumberNorm). Backfilled by the S4
   *  migration. */
  @Column({ type: 'varchar', nullable: true }) receiptNumberNorm?:
    string | null;
  /** دفع المستحقات (أحمد 2026-12-08): التاجر يرفق رقم الإيصال أو
   *  صورته — صورة الإيصال (رابط عام) وبصمتها SHA-256 لتدقيق S4.3
   *  (صورة واحدة لا تثبت دفعتين). Null للكاش ولكل صف قديم. */
  @Column({ type: 'varchar', nullable: true }) receiptPhotoUrl?: string | null;
  @Column({ type: 'varchar', length: 64, nullable: true }) receiptPhotoHash?:
    string | null;
  /** بند 11: صورة الإيصال تعذّر جلبها فتخطّى فحص تكرار الصورة —
   *  علم ظاهر للمراجع على الصف نفسه لا تدقيق مالك فقط. */
  @Column({ default: false }) receiptPhotoUnfetchable!: boolean;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'confirmed' | 'rejected';
  @Column() submittedBy!: string;
  @Column({ type: 'varchar', nullable: true }) rejectReason?: string | null;
  @Column({ type: 'varchar', nullable: true }) confirmedBy?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) confirmedAt?: Date | null;
  /** Gap ops F (2026-12-17) — 1-hour escalation claim stamp, same
   *  guard as PaymentReceipt.escalationNotifiedAt: the sweep CAS-
   *  claims (pending + stamp NULL) before notifying, so concurrent
   *  sweeps escalate once and a receipt decided mid-sweep never
   *  escalates. NULL = never escalated. Added by synchronize;
   *  backstop migrations/gap-ops-f-escalation-stamps.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  escalationNotifiedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('delivery_fees')
@Index(['placeName'], { unique: true })
@Index('IDX_arch2_delivery_fees_zone', ['zoneId'])
export class DeliveryFee {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() placeName!: string; // village / hamlet / center name
  /** الاسم بالإنجليزية (أحمد 2026-12-15): يتعبّى تلقائيًا عند
   *  الحفظ من الاسم العربي (place-name-en.ts — قاموس + نطق)،
   *  والمالك يقدر يعدّله. NULL في الصفوف القديمة حتى أول حفظ. */
  @Column({ type: 'varchar', nullable: true }) placeNameEn?: string | null;
  @Column({ type: 'varchar' }) placeType!: string; // village | hamlet | center
  /** R35 (S12/F-D6, D-08/D-35) — explicit zone link (z-city /
   *  z-near / z-far / z-hamlet), derived from placeType on
   *  create/update. Tier matching reads this, not display-name
   *  substrings, so renaming a tier row no longer breaks fee
   *  resolution. Per-village rows keep NULL (the exact place-name
   *  match handles them). Added by synchronize (NULL for all
   *  pre-existing rows — resolved at read time from
   *  placeType/keywords, see zoneIdOfRow). */
  @Column({ type: 'varchar', nullable: true }) zoneId?: string | null;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) fee!: number;
  @Column({ default: true }) isActive!: boolean;
  /** R35 (settings F-D7): expected delivery time in minutes for this
   *  place — owner-editable in the server fee table (the admin city
   *  form has no ETA input). Null = fall back to the zone ETA. */
  @Column({ type: 'int', nullable: true }) etaMin?: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Zone-to-zone delivery fees (2026-12-08 — Ahmed: «مفيش من منطقة
 *  لمنطقة»): the owner-set price of ONE trip from an origin zone to a
 *  destination zone (z-city / z-near / z-far / z-hamlet). The origin is
 *  the vendor's registered area (automatic, never typed by the
 *  customer); the destination is the customer's address zone. One row
 *  per pair (unique); an UNSET pair is not an error — the resolver
 *  falls back (same-zone fee when origin == destination, else the
 *  reverse pair, else the legacy city → destination fee), so deleting
 *  a cell returns that pair to the published price. A fee of 0 is a
 *  real price (free delivery for that pair). The row for origin
 *  z-city is seeded/backfilled from the live per-place fee table, so
 *  nothing the owner already set is lost; the owner edits any cell
 *  from the delivery tab (POST /admin/delivery-fee-matrix).
 *  Added by synchronize. */
// رسم توصيل من منطقة لمنطقة (صف واحد لكل زوج؛ الغائب يرجع للقاعدة الاحتياطية لا للصفر).
@Entity('delivery_fee_matrix')
@Index(['originZoneId', 'destinationZoneId'], { unique: true })
export class DeliveryFeeMatrix {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Origin zone id (z-city / z-near / z-far / z-hamlet) — the vendor's zone. */
  @Column({ type: 'varchar' }) originZoneId!: string;
  /** Destination zone id — the customer's address zone. */
  @Column({ type: 'varchar' }) destinationZoneId!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) fee!: number;
  @Column({ default: true }) isActive!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('notifications')
@Index(['userId'])
@Index('IDX_arch_notifications_user_read_created', [
  'userId',
  'isRead',
  'createdAt',
])
export class Notification {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() type!: string;
  @Column() titleAr!: string;
  @Column() bodyAr!: string;
  // EN residue 2026-12-15: English twin filled on save by
  // ContentI18nSubscriber (titleAr/bodyAr pairs); old rows null ->
  // frontend falls back to Arabic + DICT.
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ type: 'text', nullable: true }) bodyEn?: string | null;
  @Column({ type: 'jsonb', default: {} }) data!: Record<string, unknown>;
  @Column({ default: false }) isRead!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** R55 — Web Push subscription (VAPID, RFC 8030 / RFC 8292).
 * One row per browser/device: the browser vendor's push service
 * (Google FCM for Chrome, Mozilla for Firefox, Apple for Safari)
 * hands the browser an endpoint URL + encryption keys; the backend
 * stores them and POSTs encrypted payloads to the endpoint. No
 * third-party push vendor, no account, no card — the VAPID key pair
 * is generated once locally (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY /
 * VAPID_SUBJECT env vars) and the push services are free to send to.
 * A subscription is keyed by endpoint (unique): re-subscribing the
 * same browser updates the keys instead of duplicating the row.
 * Endpoints that answer 404/410 (user uninstalled / revoked) are
 * pruned on send. */
@Entity('push_subscriptions')
@Index(['userId'])
@Index(['endpoint'], { unique: true })
export class PushSubscription {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** users.id of the subscriber (the account that opted in). */
  @Column() userId!: string;
  /** Push-service endpoint URL (e.g. https://fcm.googleapis.com/fcm/send/…). */
  @Column({ type: 'text' }) endpoint!: string;
  /** Browser's ECDH public key (p256dh), URL-safe base64. */
  @Column({ type: 'text' }) p256dh!: string;
  /** Browser's auth secret, URL-safe base64. */
  @Column({ type: 'text' }) auth!: string;
  /** Browser / device label sent by the client (display only). */
  @Column({ nullable: true }) userAgent?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** F32 DISCOVERY — customer favorite (pin/star). One row per
 *  (customer, target): targetType 'vendor' | 'product', targetId the
 *  vendor/product UUID. The SAME mechanism as the frontend's category
 *  favorites (S.favCats star + «أقسامك المفضلة» home section), extended
 *  to vendors + products and persisted server-side so the pin survives
 *  reinstall / another device. Pinned vendors sort first on the home
 *  view and inside their category; pinned products sort first in their
 *  lists; GET /favorites is the customer's «مفضلتي» list. */
@Entity('favorites')
@Index(['userId', 'targetType', 'targetId'], { unique: true })
@Index(['userId'])
@Index('IDX_dbh_favorites_target', ['targetType', 'targetId'])
export class Favorite {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column({ type: 'varchar' }) targetType!: 'vendor' | 'product';
  @Column() targetId!: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** F32 DISCOVERY — back-in-stock watcher («نبّهني عند التوفر»). One
 *  row per (customer, product); subscribing is allowed only while the
 *  product is out of stock. lastNotifiedStockoutAt records WHICH
 *  stockout event this watcher was already notified for (the
 *  product's lastStockoutAt at notify time): a restock notifies only
 *  watchers whose recorded event differs, so repeated restocks
 *  without a new out-of-stock period never spam. */
@Entity('stock_watchers')
@Index(['userId', 'productId'], { unique: true })
@Index(['productId'])
export class StockWatcher {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() productId!: string;
  @Column({ type: 'timestamptz', nullable: true })
  lastNotifiedStockoutAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

@Entity('roles')
@Index(['name'], { unique: true })
export class RoleEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() name!: string;
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) nameAr?: string | null;
  @Column({ type: 'jsonb', default: [] }) permissions!: string[];
  @Column({ nullable: true }) description?: string;
  @Column({ type: 'varchar', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionAr?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

@Entity('audit_log')
@Index(['action'])
// Finish-line perf slice (2026-12-07): GET /finance/report approvals
// and GET /admin/audit-log read ORDER BY createdAt DESC LIMIT 500 —
// the table had no createdAt index (sequential scan + sort per read).
@Index('IDX_perf_audit_log_created_at', ['createdAt'])
@Index('IDX_arch_audit_actor_created', ['actorId', 'createdAt'])
@Index('IDX_arch_audit_resource', ['resourceType', 'resourceId'])
export class AuditLog {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ nullable: true }) actorId?: string;
  /** Actor display name, stored at write time when known (so the audit
   *  list never shows a bare id). The GET endpoint also resolves names
   *  for older rows that predate this column. */
  @Column({ type: 'varchar', nullable: true }) actorName?: string | null;
  /** جولة إصلاح الأدوار (F12b) — دور الفاعل وقت الحدث (المسمى
   *  الوظيفي للموظف أولًا، ثم اسم الدور المخصص، ثم الدور الأساسي)،
   *  حتى يرى المالك «مين اللي ادى موافقة» بالاسم والدور والوقت.
   *  تُحلّ وقت القراءة أيضًا للصفوف القديمة (listAudit)، مثل
   *  actorName تمامًا. تُضاف بـ synchronize (لا هجرة SQL). */
  @Column({ type: 'varchar', nullable: true }) actorRole?: string | null;
  @Column() action!: string;
  @Column() resourceType!: string;
  @Column({ nullable: true }) resourceId?: string;
  /** Fix round 14, B6 (note 49) — the resource's human name, stored at
   *  write time when the caller knows it (e.g. vendor name, plan name),
   *  so every audit row can be shown as «name + title» instead of a bare
   *  code. Older rows are resolved at read time in AdminService.listAudit. */
  @Column({ type: 'varchar', nullable: true }) resourceName?: string | null;
  @Column({ type: 'jsonb', default: {} }) details!: Record<string, unknown>;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  /** Hash chain (2026-12-19): assigned by the DB trigger on INSERT —
   *  monotonic seq, prevHash link, entryHash over row content.
   *  NULL on legacy rows written before the chain existed. */
  @Column({ type: 'bigint', nullable: true }) seq?: string | null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  prevHash?: string | null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  entryHash?: string | null;
  /** Environment + build SHA that wrote the row (sensitive ops). */
  @Column({ type: 'varchar', length: 64, nullable: true })
  environment?: string | null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  buildSha?: string | null;
}

@Entity('app_config')
@Index(['key'], { unique: true })
export class AppConfig {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() key!: string;
  @Column({ type: 'jsonb' }) value!: unknown;
  @Column({ nullable: true }) description?: string;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

// ---------------------------------------------------------------------------
// Friend-prompt expansion (2026-11-25): trusted badges, support tickets,
// vendor team, internal company tasks, ads, employees/departments.
// Points & rewards stay HIDDEN (Ahmed 2026-11-25 20:16) — ledger foundation
// only (PointsLedgerEntry below), OFF, owner-only, no customer surface.
// ---------------------------------------------------------------------------

/** R35 (D-23) — a customer rating of one business. ONE review per
 *  (customer, vendor): a second submit UPDATES the row instead of
 *  duplicating it (least-disruptive rule; the vendor's ratingAvg /
 *  ratingCount are recomputed from this table, never from the
 *  browser). A row may exist ONLY after a real completed transaction
 *  with the vendor AND while the customer's canReview flag is true —
 *  both checks are enforced server-side in ReviewsService. */
@Entity('reviews')
@Index(['vendorId'])
@Index('IDX_arch_reviews_courier', ['courierId'])
@Index('IDX_arch_reviews_order', ['orderId'])
@Index(['userId', 'vendorId'], { unique: true })
@Index('IDX_reviews_user_order_unique', ['userId', 'orderId'], {
  unique: true,
  where: '"orderId" IS NOT NULL',
})
export class Review {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  /** تقييم تاجر (المسار الأصلي) — null في تقييم المندوب عن طلب
   *  «اطلب أي حاجة» المفتوح (بلا تاجر). القيد الفريد (userId,
   *  vendorId) يبقى ساريًا لتقييمات التجار؛ الـ NULLات مميزة في
   *  Postgres فلا تتصادم تقييمات المناديب مع بعضها. */
  @Column({ type: 'varchar', nullable: true }) vendorId: string | null;
  /** «اطلب أي حاجة» — تقييم المندوب بعد تسليم طلب مفتوح: المندوب
   *  المقيَّم والطلب اللي اتقيّم عليه (تقييم واحد لكل طلب — يفرضه
   *  ReviewsService مش القيد الفريد). */
  @Column({ type: 'uuid', nullable: true }) courierId?: string | null;
  @Column({ type: 'uuid', nullable: true }) orderId?: string | null;
  /** 1..5 stars. */
  @Column({ type: 'int' }) stars!: number;
  @Column({ nullable: true }) comment?: string;
  @Column({ type: 'text', nullable: true }) commentEn?: string | null;
  @Column({ type: 'text', nullable: true }) commentAr?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Trusted-merchant verification per vendor.
 *  RULE (friend prompt §12, enforced in code): a badge is NEVER granted for
 *  paying a subscription or an ad. Grant requires the verification criteria
 *  below (documents complete + phone verified + clean record); the grant
 *  endpoint rejects any request that mentions payment/subscription/ad. */
@Entity('vendor_verifications')
@Index(['vendorId'], { unique: true })
export class VendorVerification {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column({ type: 'varchar', default: 'unverified' }) status!: BadgeStatus;
  /** Verification criteria (all must be true for `verified` and above). */
  @Column({ default: false }) documentsComplete!: boolean;
  @Column({ default: false }) phoneVerified!: boolean;
  @Column({ default: 0 }) completedOrders!: number;
  /** Fix round 8 (ratings honesty) — null when the vendor has zero
   *  reviews (ratingCount === 0); a 4.x average with no reviews is a
   *  self-contradiction. Mirrors the vendor ratingAvg rule. */
  @Column({ type: 'decimal', precision: 3, scale: 2, nullable: true })
  avgRating?: number | null;
  @Column({ default: 0 }) openComplaints!: number;
  @Column({ default: 0 }) violationsCount!: number;
  @Column({ nullable: true }) grantedBy?: string;
  @Column({ type: 'timestamptz', nullable: true }) grantedAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) revokedAt?: Date;
  @Column({ nullable: true }) revokeReason?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** One submitted verification document (ID, trade licence, ...). */
@Entity('verification_documents')
@Index('IDX_arch_verif_docs_vendor', ['vendorId'])
export class VerificationDocument {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() docType!: string; // national_id | trade_license | tax_card | shop_photo | other
  // Blocker-documents: text (was varchar(255) while the DTO allowed
  // 2048 — a long ref failed at the DB). Holds only an app-issued
  // private 'document' upload ref; see parseVerificationDocumentRef.
  @Column({ type: 'text', nullable: true }) fileUrl?: string;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'approved' | 'rejected';
  @Column({ nullable: true }) reviewedBy?: string;
  @Column({ type: 'timestamptz', nullable: true }) reviewedAt?: Date;
  @Column({ nullable: true }) reviewNote?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Vendor violation log — a proven violation can revoke a badge. */
@Entity('vendor_violations')
@Index('IDX_arch_vendor_violations_vendor_created', ['vendorId', 'createdAt'])
export class VendorViolation {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() reason!: string;
  @Column({ type: 'varchar', default: 'minor' }) severity!:
    'minor' | 'major' | 'critical';
  @Column({ nullable: true }) reportedBy?: string;
  @Column({ nullable: true }) ticketId?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Support ticket (friend prompt §17). Internal notes live in a SEPARATE
 *  table (TicketInternalNote) and are never returned to customers. */
@Entity('support_tickets')
@Index(['ticketNumber'], { unique: true })
@Index('IDX_tickets_creator_idempotency', ['createdById', 'idempotencyKey'], {
  unique: true,
})
@Index(['createdById'])
@Index('IDX_arch_tickets_status_created', ['status', 'createdAt'])
@Index('IDX_arch_tickets_assignee_status', ['assigneeId', 'status'])
@Index('IDX_arch_tickets_order', ['orderId'])
@Index('IDX_dbh_tickets_booking', ['bookingId'])
export class SupportTicket {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() ticketNumber!: string;
  @Column() createdById!: string;
  @Column({ type: 'varchar' }) type!: TicketType;
  /** R47 (a) — server-persisted category (see TicketCategory). The label
   *  used to live only in the creator's in-memory frontend ticketMeta, so
   *  every other session (admin included) fell back to «شكوى». Nullable:
   *  tickets created before R47 carry no category. */
  @Column({ type: 'varchar', nullable: true }) category?: TicketCategory;
  /** Reviews-extra P1-1 (2026-12-21): financial-dispute marker, set
   *  ONLY by the commerce dispute flows ('receipt' | 'refund'),
   *  never by the public ticket create. Ordinary type='payment'
   *  support tickets carry NULL here, so they can neither block nor
   *  impersonate a real dispute. disputeRefId is the PaymentReceipt
   *  id (receipt) or RefundRequest id (refund) the dispute is about.
   *  Migration: reviews-extra-20261221.sql (backfills legacy rows
   *  from refund_requests.disputeTicketId + the dispute audit rows). */
  @Column({ type: 'varchar', nullable: true }) disputeKind?:
    'receipt' | 'refund' | null;
  @Column({ type: 'varchar', nullable: true }) disputeRefId?: string | null;
  @Column({ nullable: true }) orderId?: string;
  @Column({ nullable: true }) bookingId?: string;
  @Column() subject!: string;
  @Column({ type: 'varchar', nullable: true }) subjectEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) subjectAr?: string | null;
  @Column({ nullable: true }) description?: string;
  @Column({ type: 'text', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'text', nullable: true }) descriptionAr?: string | null;
  @Column({ type: 'varchar', default: 'medium' }) priority!: TicketPriority;
  @Column({ type: 'varchar', default: 'new' }) status!: TicketStatus;
  @Column({ nullable: true }) assigneeId?: string;
  /** Gap ops G (2026-12-17): client idempotency key for POST
   *  /tickets (same contract as orders): same creator + same key
   *  replays the original ticket instead of a duplicate complaint
   *  + duplicate owner bell. Unique (createdById, idempotencyKey);
   *  NULLs never collide. Migration:
   *  gap-ops-g-pending-escalation.sql. */
  @Column({ type: 'varchar', nullable: true }) idempotencyKey?: string | null;
  /** Gap ops G: stale-ticket escalation stamp (see Vendor.
   *  pendingEscalatedAt). Cleared on reopen so a reopened ticket
   *  can escalate again in its new episode. */
  @Column({ type: 'timestamptz', nullable: true })
  pendingEscalatedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) firstResponseAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) resolvedAt?: Date;
  @Column({ type: 'timestamptz', nullable: true }) closedAt?: Date;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('ticket_replies')
@Index(['ticketId'])
export class TicketReply {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() ticketId!: string;
  @Column() authorId!: string;
  @Column() body!: string;
  @Column({ type: 'text', nullable: true }) bodyEn?: string | null;
  @Column({ type: 'text', nullable: true }) bodyAr?: string | null;
  @Column({ default: true }) visibleToCustomer!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Internal staff notes — invisible to customers by construction (separate
 *  table, separate endpoint, never joined into the customer ticket view). */
@Entity('ticket_internal_notes')
@Index(['ticketId'])
export class TicketInternalNote {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() ticketId!: string;
  @Column() authorId!: string;
  @Column() body!: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** نافذة صلاحية مؤقتة لموظف نشاط (أحمد 2026-12-15): سماح أو منع
 *  لصلاحية واحدة (code) أو للعضوية كلها (code=null) بين startsAt
 *  وendsAt. الحكم وقت القراءة في rbac.ts — المنع يكسب دايمًا. */
export interface TeamPermissionWindow {
  id: string;
  code: string | null;
  effect: 'allow' | 'deny';
  startsAt: string;
  endsAt: string;
  createdBy: string;
  createdAt: string;
}

/** Vendor team member (friend prompt §27 item 8): staff log in with their
 *  OWN account linked to the vendor — passwords are never shared. */
@Entity('vendor_team_members')
@Index(['vendorId', 'userId'], { unique: true })
@Index(['userId'])
export class VendorTeamMember {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() userId!: string;
  @Column({ default: 'staff' }) role!: string; // manager | cashier | receptionist | staff
  @Column({ type: 'jsonb', default: [] }) permissions!: string[];
  /** خيارات الموظف بمدة (أحمد 2026-12-15): نوافذ سماح/منع مؤقتة
   *  لصلاحية واحدة أو للعضوية كلها (code=null) — الحكم وقت القراءة
   *  في rbac (effectiveTeamPermissions)، والمنع يكسب. [] = السلوك
   *  القديم بالظبط. الشكل: {id, code, effect, startsAt, endsAt,
   *  createdBy, createdAt} — الكتابة لصاحب النشاط بس. */
  @Column({ type: 'jsonb', default: [] })
  permissionWindows!: TeamPermissionWindow[];
  /** Resource scope per booking/resource permission (Ahmed
   *  2026-12-16): {code: ['*'] | [resourceId...] | []}. Absent code =
   *  legacy activity-wide; secretary may hold named doctors or '*'. */
  @Column({ type: 'jsonb', default: {} }) resourceScopes!: Record<
    string,
    string[]
  >;
  /** Emergency delegation (R6 2026-12-17): owner-granted, resource-
   *  scoped, max-72h authority to manage OTHER members' scheduling
   *  permissions inside the named resources (see
   *  src/emergency-delegation.ts). NULL = no delegation. Written by
   *  the activity owner only; read fresh on every request so revoke/
   *  expiry bite immediately on the same token. Migration:
   *  emergency-delegation.sql. */
  @Column({ type: 'jsonb', nullable: true }) emergencyDelegation?: Record<
    string,
    unknown
  > | null;
  @Column({ type: 'varchar', default: 'active' }) status!:
    'active' | 'inactive';
  /** مدة منح عضوية الفريق (أحمد 2026-12-15): تاريخ انتهاء
   *  الصلاحيات عند النشاط — بعده الصف ما يمنحش حاجة في أي نقطة
   *  فرض (teamGrantActive) وصاحبه يفضل عميلًا عاديًا. NULL =
   *  عضوية دائمة. Migration: prio-roles-grant-duration.sql. */
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  @Column({ nullable: true }) addedBy?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** دعوة انضمام لفريق نشاط (فكرة 2 — توضيحات أحمد 2026-12-10):
 *  الموظف/المندوب التابع لازم يكون مسجّل أصلًا كعميل، والتاجر يبحث
 *  عنه بالاسم + رقم الموبايل بالظبط ويبعت دعوة، والعميل يقبلها
 *  فيبقى تابعًا — مفيش إضافة من غير قبول، على كل التجار عمومًا
 *  (شركة التوصيل تاجر زي غيرها، ودعوتها بدور 'courier'). الدعوة
 *  المعلّقة ما تمنحش أي حاجة: لا صف فريق، لا انتماء، لا صلاحيات —
 *  كل ده بيحصل لحظة القبول بس. جدول جديد: RLS بتتفعّل عليه في
 *  الهجرة (idea2-delivery-company-couriers.sql) وعلى الإقلاع
 *  (enforceRlsOnAllTables) زي كل الجداول. */
@Entity('vendor_team_invitations')
// Explicit names MUST match idea2-delivery-company-couriers.sql, which
// creates this table on a fresh DB before synchronize ever runs —
// unnamed indexes made the SQL-created table drift (blocker-drift).
@Index('IDX_vendor_team_invitations_vendor_invitee_status', [
  'vendorId',
  'inviteeUserId',
  'status',
])
@Index('IDX_vendor_team_invitations_invitee_status', [
  'inviteeUserId',
  'status',
])
export class VendorTeamInvitation {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() inviteeUserId!: string;
  @Column() invitedBy!: string;
  /** الدور المعروض: 'courier' لمندوب شركة توصيل، وغيره أدوار فريق
   *  النشاط (manager | cashier | receptionist | staff). */
  @Column({ default: 'staff' }) role!: string;
  /** الصلاحيات المعروضة مع الدعوة — من جانب التاجر بس، وadmin-only
   *  مرفوضة عند الإنشاء (قائمة rbac القابلة للمنح). */
  @Column({ type: 'jsonb', default: [] }) permissions!: string[];
  /** نوافذ الصلاحيات المؤقتة المعروضة مع الدعوة — تُنسخ لصف الفريق
   *  لحظة القبول بس؛ الدعوة المعلّقة ما تمنحش حاجة. */
  @Column({ type: 'jsonb', default: [] })
  permissionWindows!: TeamPermissionWindow[];
  /** Offered resource scopes — copied to the team row only on accept. */
  @Column({ type: 'jsonb', default: {} }) resourceScopes!: Record<
    string,
    string[]
  >;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'accepted' | 'rejected' | 'cancelled';
  /** مدة المنح المعروضة مع الدعوة — تنتقل لصف الفريق لحظة
   *  القبول. NULL = عضوية دائمة. Migration:
   *  prio-roles-grant-duration.sql. */
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  /** Gap ops G (2026-12-17): pending-invitation reminder stamp
   *  (see Vendor.pendingEscalatedAt). */
  @Column({ type: 'timestamptz', nullable: true })
  pendingEscalatedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) respondedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Internal company task (friend prompt §27 item 9): a complaint, order or
 *  ops issue turned into a task for a named employee. */
@Entity('company_tasks')
@Index('IDX_arch_company_tasks_assignee_status', ['assigneeId', 'status'])
@Index('IDX_arch_company_tasks_status_due', ['status', 'dueDate'])
export class CompanyTask {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar' }) sourceType!: TaskSourceType;
  @Column({ nullable: true }) sourceId?: string;
  @Column() titleAr!: string;
  @Column({ nullable: true }) description?: string;
  @Column({ nullable: true }) assigneeId?: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionAr?: string | null;
  @Column({ type: 'varchar', default: 'medium' }) priority!: TicketPriority;
  @Column({ type: 'date', nullable: true }) dueDate?: string | null;
  @Column({ type: 'varchar', default: 'open' }) status!: TaskStatus;
  /** R35 (S11-D-14) — nullable: when the creating user is deleted the
   *  task is KEPT (it may be another assignee's work) and this is nulled
   *  instead of dangling at a deleted user id. The explicit type is
   *  required: `string | null` reflects as Object without it. */
  @Column({ type: 'varchar', nullable: true }) createdById?: string | null;
  /** Gap ops G (2026-12-17): overdue-task escalation stamp (see
   *  Vendor.pendingEscalatedAt). Cleared when dueDate/status moves
   *  in updateTask so a re-dated task can escalate again. */
  @Column({ type: 'timestamptz', nullable: true })
  pendingEscalatedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** R35 F-Ads (D1/D12) — local news item, published by the owner only.
 *  Before R35 there was NO news entity/endpoint: the frontend kept
 *  published news in memory only and re-seeded 4 demo items on every
 *  boot, so owner-published news vanished on reload and never reached
 *  another user. Rows here are real published news (source mandatory,
 *  enforced in the service); the demo seed is gone from the frontend. */
/** R35 F-Ads (D-75) — user report (بلاغ) about an ad or about a
 *  vendor's content. Before R35 there was NO backend reports endpoint
 *  at all: the frontend kept reports in S.reports (local only), so a
 *  report filed on one device never reached the owner on any other
 *  device, and owner actions (ban / disable / dismiss) never touched
 *  the server. Rows here are real reports; the owner acts on them
 *  from the admin panel (POST /reports/:id/action) and the action
 *  hits the server object (ad banned / vendor suspended). */
@Entity('user_reports')
@Index(['status'])
@Index(['createdAt'])
// adv8 P2-6: one OPEN report per (reporter, kind, target) — DB
// backstop behind the advisory-locked dedupe in createReport.
// Migration: classifieds8-20261222.sql (dismisses later duplicates).
@Index('UQ_reports_open_dup', ['reporterId', 'kind', 'targetId'], {
  unique: true,
  where: `"status" = 'new'`,
})
export class Report {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Display number, e.g. RP-101. adv5 admin P2-2: minted from a
   *  sequence under a lock now, with this unique backstop — the old
   *  RP-(101+count) duplicated under concurrency/deletion. */
  @Index('UQ_reports_no', { unique: true })
  @Column({ type: 'varchar' })
  no!: string;
  @Column({ type: 'varchar' }) kind!: 'ad' | 'content';
  /** Ad id (kind 'ad') or vendor id (kind 'content'). */
  @Column({ type: 'varchar' }) targetId!: string;
  @Column({ type: 'varchar', nullable: true }) targetLabel?: string | null;
  @Column({ type: 'text' }) reason!: string;
  @Column({ type: 'varchar' }) reporterId!: string;
  @Column({ type: 'varchar' }) reporterName!: string;
  @Column({ type: 'varchar', default: 'new' }) status!:
    'new' | 'actioned' | 'dismissed';
  @Column({ type: 'varchar', nullable: true }) actionTaken?:
    'ban' | 'disable' | 'dismiss' | null;
  @Column({ type: 'varchar', nullable: true }) actionBy?: string | null;
  @Column({ type: 'text', nullable: true }) actionNote?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('news_items')
@Index(['createdAt'])
export class NewsItem {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @Column() title!: string;
  @Column({ type: 'text' }) body!: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) titleAr?: string | null;
  @Column({ type: 'text', nullable: true }) bodyEn?: string | null;
  @Column({ type: 'text', nullable: true }) bodyAr?: string | null;
  @Column() source!: string;
  @Column({ type: 'varchar', nullable: true }) sourceEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) sourceAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) cat?: string | null;
  @Column({ type: 'varchar', nullable: true }) catEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) catAr?: string | null;
  /** فعالية: تاريخ/مكان/انتهاء (news-events-extra P2-3) — خبر عادي
   *  بلا قيم؛ فعالية منتهية (expiresAt فات) لا تظهر للعامة. */
  @Column({ type: 'timestamptz', nullable: true }) eventDate?: Date | null;
  @Column({ type: 'varchar', nullable: true }) location?: string | null;
  @Column({ type: 'varchar', nullable: true }) locationEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) locationAr?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  @Column({ nullable: true }) publishedBy?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Ad / sponsorship campaign (friend prompt §14). Revenue is tracked
 *  separately from subscriptions; commissions stay disabled. */
@Entity('ad_campaigns')
@Index(['vendorId'])
@Index(['idempotencyKey'], { unique: true })
// adv8 P1-1: normalised receipt reference, the dedup key (same rule
// as PaymentReceipt.receiptNumberNorm). The SQL candidate query used
// to fold only Arabic/fullwidth digits, so a Devanagari-digit receipt
// evaded same-owner duplicate detection. Migration:
// classifieds8-20261222.sql.
@Index('IDX_ad_campaigns_receipt_norm', ['receiptNumberNorm'])
export class AdCampaign {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @Column() vendorId!: string;
  @Column({ type: 'varchar' }) package!: AdPackage; // weekly | monthly
  @Column() titleAr!: string;
  @Column({ nullable: true }) imageUrl?: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ nullable: true }) targetSectionId?: string;
  @Column({ nullable: true }) targetZone?: string;
  /** Fix round 14 (B4 — note 36): the «النوع» of the ad in the ONE
   *  merged ads section. Must be one of AD_TYPES (enforced in
   *  createAd); null = created before the merge / no type chosen.
   *  The type is what distinguishes a market ad (بيع/شراء/…) from a
   *  general community ad inside the single unified list. */
  @Column({ type: 'varchar', nullable: true }) adType?: string | null;
  /** Fix round 14 (B4 — note 12): the ad's target area — one of the
   *  values GET /ads/areas returns ('الكل' or a village/city name).
   *  Null = the ad targets everywhere (same as 'الكل'). */
  @Column({ type: 'varchar', nullable: true }) area?: string | null;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) price!: number;
  /** R35 F-Ads (D2-D5, D15) — the LISTING's own fields, distinct from
   *  the campaign package `price` above. A classified/car listing
   *  pays the package price while creating like every other ad
   *  (D-05); an estate listing is free — it publishes under the
   *  vendor's subscription/commission, with no per-ad fee (the
   *  estate listing fee was removed 2026-12-09 per Ahmed «شيلها من
   *  الكود»). The ITEM price lives in `itemPrice`; before R35 the
   *  frontend sent price: 0 and no description/contact/size at all,
   *  so buyers and the approving owner saw no price, no description,
   *  the vendor's phone instead of the seller's, and size null.
   *  `kind` separates a market listing from a sponsored campaign, so
   *  a paid campaign's package price can never render as an item's
   *  sale price (D15). */
  @Column({ type: 'varchar', default: 'campaign' }) kind!:
    'campaign' | 'listing';
  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true })
  itemPrice?: number | null;
  @Column({ type: 'text', nullable: true }) description?: string | null;
  @Column({ type: 'varchar', nullable: true }) contactPhone?: string | null;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'text', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'text', nullable: true }) descriptionAr?: string | null;
  @Column({ type: 'int', nullable: true }) sizeSqm?: number | null;
  @Column({ type: 'text', nullable: true }) features?: string | null;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'text', nullable: true }) featuresEn?: string | null;
  @Column({ type: 'text', nullable: true }) featuresAr?: string | null;
  /** Who submitted the ad (user id). Needed for resident listings:
   *  a listing is filed under the shared merged-ads activity (owned
   *  by the admin), so vendor ownership alone cannot show a resident
   *  his own listing in GET /ads. */
  @Column({ type: 'varchar', nullable: true }) createdById?: string | null;
  /** R35 F-Ads (D8) — payment evidence for a paid campaign. A
   *  paidAmount > 0 is accepted ONLY with a receipt number + method
   *  (the direct-transfer receipt, same standard as orders); the
   *  ledger row is written only for such receipt-backed payments, so
   *  an unverified self-asserted paid claim can never inflate
   *  revenue. Owner approval remains the only gate to visibility. */
  @Column({ type: 'varchar', nullable: true }) receiptNumber?: string | null;
  /** adv8 P1-1 — normalizeReceiptRef(receiptNumber), written at
   *  creation; NULL on legacy rows (dedup scans those in JS). */
  @Column({ type: 'varchar', nullable: true }) receiptNumberNorm?:
    string | null;
  @Column({ type: 'varchar', nullable: true }) paymentMethod?: string | null;
  @Column({ type: 'varchar', default: 'unpaid' })
  paymentStatus!: AdPaymentStatus;
  // One paymentStatus for the F-Ads creation receipt flow
  // (unpaid -> receipt_submitted -> verified).
  /** R35 F-Ads (R35-SCOPE) — idempotency key for POST /ads. A retry
   *  or double-click re-sending the same key returns the original
   *  campaign instead of creating a duplicate campaign + duplicate
   *  ledger row. Unique (nulls exempt in Postgres). */
  @Column({ type: 'varchar', nullable: true }) idempotencyKey?: string | null;
  @Column({ type: 'varchar', default: 'pending' }) status!: AdStatus;
  /** Payment recorded at creation (Ahmed 2026-11-26: the customer pays
   *  while creating the ad; the ad appears ONLY after owner approval).
   *  No gateway is connected — this is the manual/direct payment record
   *  (amount + time), set when the caller passes paidAmount. */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  paidAmount?: number | null;
  @Column({ type: 'timestamptz', nullable: true }) paidAt?: Date | null;
  @Column({ type: 'date', nullable: true }) startsAt?: string | null;
  @Column({ type: 'date', nullable: true }) endsAt?: string | null;
  @Column({ default: 0 }) impressions!: number;
  @Column({ default: 0 }) clicks!: number;
  /** Gap ops F (2026-12-17) — paid-ad receipt escalation claim
   *  stamp (see SubscriptionPaymentReceipt.escalationNotifiedAt). */
  @Column({ type: 'timestamptz', nullable: true })
  escalationNotifiedAt?: Date | null;
  @Column({ nullable: true }) reviewedBy?: string;
  // adv5 P2-5: review notes run to 2000 chars in the DTO — varchar(255)
  // turned a long note into a raw DB 500.
  @Column({ type: 'text', nullable: true }) reviewNote?: string;
  /** Gap ops G (2026-12-17): pending free-ad escalation stamp (see
   *  Vendor.pendingEscalatedAt). Paid ads escalate through the
   *  receipt sweep; free listings had no path at all. */
  @Column({ type: 'timestamptz', nullable: true })
  pendingEscalatedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Ads payment ledger (fix round 7, N7; policy REVERSED in fix round 9):
 *  ONE row per paid ad campaign, written at creation (the customer pays
 *  while creating the ad). Deleting a campaign REVERSES its payment:
 *  DELETE /ads/:id removes the campaign's ledger rows too (the owner
 *  hard-delete is the reversal), and the boot heal `healAdLedger`
 *  sweeps any orphan row whose campaign is gone, keeping only the
 *  earliest one. So ledger rows exist ONLY while their campaign exists;
 *  `revenuePaidTotal` in GET /ads/report sums the payments of live
 *  campaigns. adId is kept for reference; it points at a row that
 *  always exists while the ledger row does. */
@Entity('ad_payments')
@Index(['adId'])
// Phase2 track C: ONE ledger row per campaign was only a
// check-then-insert in reviewAd + adReport backfill — concurrent
// approves (or approve racing the report backfill) wrote two rows
// and double-counted ad revenue. Partial unique backstop (null
// adId rows stay unrestricted); writers map 23505 to "already
// recorded". Created on existing DBs by
// migrations/phase2-track-c-data-finance.sql, which fails loudly
// on pre-existing duplicates (revenue history = human decision).
@Index('UQ_ad_payments_ad_id', ['adId'], {
  unique: true,
  where: `"adId" IS NOT NULL`,
})
@Index(['vendorId'])
// Finish-line perf slice (2026-12-07): GET /finance/report filters ad
// payments by paidAt when a date range is given.
@Index('IDX_perf_ad_payments_paid_at', ['paidAt'])
export class AdPayment {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar', nullable: true }) adId?: string | null;
  @Column() vendorId!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  @Column({ type: 'timestamptz' }) paidAt!: Date;
  @Column({ type: 'varchar', default: 'live' }) source!: 'live' | 'backfill';
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Company department — CRUD from the admin panel (friend prompt §4). */ @Entity(
  'departments',
)
@Index(['nameAr'], { unique: true })
export class Department {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() nameAr!: string;
  @Column({ nullable: true }) description?: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionAr?: string | null;
  @Column({ default: true }) isActive!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Company employee record (friend prompt §4). One user account per
 *  employee; job title, department, direct manager, hire date, status. */
@Entity('employees')
@Index(['userId'], { unique: true })
@Index('IDX_arch_employees_department', ['departmentId'])
@Index('IDX_arch_employees_manager', ['managerId'])
export class Employee {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() jobTitle!: string;
  @Column({ nullable: true }) departmentId?: string;
  @Column({ nullable: true }) managerId?: string; // Employee.id of direct manager
  @Column({ type: 'date', nullable: true }) hireDate?: string | null;
  @Column({ type: 'varchar', default: 'active' })
  accountStatus!: EmployeeAccountStatus;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('employee_activity')
@Index(['employeeId'])
export class EmployeeActivity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() employeeId!: string;
  @Column() action!: string;
  @Column({ type: 'jsonb', default: {} }) details!: Record<string, unknown>;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
 *  سجل تاريخ نسبة عمولة موظف: النسبة لكل موظف على حدة يحددها المالك
 *  (1% أو 2% أو أي رقم 0–100) ويغيّرها في أي وقت. التغيير يسري من
 *  effectiveFrom لقدام مش بأثر رجعي (نفس قاعدة عمولة التاجر): النسبة
 *  السارية وقت إنشاء الطلب هي اللي تتحسب له. بلا نسبة مسجلة = 0%.
 *  Added by synchronize. */
@Entity('employee_commission_rates')
@Index(['employeeId'])
export class EmployeeCommissionRate {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() employeeId!: string;
  @Column({ type: 'decimal', precision: 5, scale: 2 }) ratePercent!: number;
  @Column({ type: 'timestamptz' }) effectiveFrom!: Date;
  @Column({ type: 'varchar', nullable: true }) createdById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** عمولة الموظف على التجار اللي جابهم — حالة سداد فترة: المالك يعلّم
 *  فترة موظف «اتدفعت» (من-إلى) عشان التقرير الشهري اللي بعده
 *  ميخلطش. الدفع نفسه برّه التطبيق (كاش/تحويل) — السجل هنا إثبات
 *  بس. فترة واحدة لكل (موظف، من، إلى): تكرار نفس الفترة 409.
 *  Added by synchronize. */
@Entity('employee_commission_payments')
@Index(['employeeId'])
export class EmployeeCommissionPayment {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() employeeId!: string;
  @Column({ type: 'date' }) fromDate!: string;
  @Column({ type: 'date' }) toDate!: string;
  @Column({ type: 'timestamptz' }) paidAt!: Date;
  @Column({ type: 'varchar', nullable: true }) paidById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Idempotency record for payment confirmations and refunds (friend prompt
 *  §22 rule 3 / §15): the same idempotency key can never execute twice.
 *  Unique on (kind, idempotencyKey). */
@Entity('payment_confirmations')
@Index(['kind', 'idempotencyKey'], { unique: true })
@Index('IDX_arch2_payment_confirmations_order', ['orderId'])
export class PaymentConfirmation {
  @PrimaryGeneratedColumn('uuid') id!: string;
  // 'booking_create' (sections audit): offline-queue replay of a
  // booking create dedupes on (kind, idempotencyKey) exactly like
  // payment confirmations/refunds — varchar column, no migration.
  @Column({ type: 'varchar' }) kind!:
    'payment_confirmation' | 'refund' | 'booking_create';
  @Column() orderId!: string;
  @Column() idempotencyKey!: string;
  @Column({ nullable: true }) actorId?: string;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  amount?: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

// ---------------------------------------------------------------------------
// Jobs board (fix round 8, 2026-11-28): the frontend carried JOBS_SEED
// locally only — jobs were never server data, so they could not be posted
// or applied to. Jobs belong to a vendor (the employer); applications are
// one per user per job (unique index); seeker profiles are the public
// «باحثون عن عمل» list. No payment, no fees — posting/applying is free.
// ---------------------------------------------------------------------------

/** A job posting. salaryText is free text (e.g. '6000 جنيه') because the
 *  frontend seed stores a plain monthly number; the API keeps the exact
 *  string the poster wrote. `type` is free text too ('دوام كامل' etc.),
 *  nullable — the frontend seed carries no employment type. */
@Entity('jobs')
@Index(['vendorId'])
@Index(['specialization'])
export class Job {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Explicit demo/seed marker (coverage-seed P0/P1): demo cleanup may only delete rows carrying this flag (plus owner constraint) — never by name/phone alone. Default false = real data. Migration: coverage-seed-demo-flag.sql. */
  @Column({ default: false }) isDemo!: boolean;
  @Column() vendorId!: string;
  @Column() title!: string;
  @Column() companyName!: string;
  @Column({ nullable: true }) location?: string;
  @Column({ nullable: true }) type?: string;
  @Column({ nullable: true }) salaryText?: string;
  // adv5 jobs P1-3: DTO allows 5000 chars; varchar(255) 500'd a normal
  // 300-char description. Text, twins included.
  @Column({ type: 'text', nullable: true }) description?: string;
  @Column({ nullable: true }) specialization?: string;
  // adv5 jobs P2-10: a filled job could never close — it received CVs
  // forever. status 'open'|'closed' + optional expiry; list/apply
  // honour both. Existing rows default open (synchronize/migration).
  @Column({ type: 'varchar', default: 'open' }) status!: 'open' | 'closed';
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) closedAt?: Date | null;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) titleAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) companyNameEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) companyNameAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) locationEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) locationAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) typeEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) typeAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) salaryTextEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) salaryTextAr?: string | null;
  @Column({ type: 'text', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'text', nullable: true }) descriptionAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) specializationEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) specializationAr?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Fix round 2 (D7) — server-side coupons. The offers tab used to be
 *  local demo data only (DIARB10 / OLD20 applied client-side, and the
 *  creation form was hidden in API mode behind a «not activated»
 *  notice). A coupon is platform-wide (vendorId null) or scoped to
 *  ONE vendor; expiresAt null means no expiry. Codes are stored
 *  uppercased; the unique index plus normalize-on-write in
 *  CouponsService makes a duplicate code a 409. The discount itself is
 *  computed server-side at order creation (see CouponsService), never
 *  trusted from the client. */
@Entity('coupons')
// F32-MIG-4: explicit names MUST match backend/migrations/
// r2-forms-coupons.sql (IDX_coupons_code_unique, IDX_coupons_vendorId).
// Without them TypeORM generates its own auto-named indexes, so a
// synchronize boot after the SQL ran would create a SECOND index on
// the same column (verified on a seeded DB: the SQL-named
// IDX_coupons_vendorId sat beside synchronize's auto-named
// IDX_f204fd3f2e1f0ea4772d613877 on vendorId). See
// backend/migrations/README.md §3.
@Index('IDX_coupons_code_unique', ['code'], { unique: true })
@Index('IDX_coupons_vendorId', ['vendorId'])
// The type domain check r2-forms-coupons.sql creates on a fresh DB is
// authoritative, not drift: declared here so synchronize keeps it
// instead of dropping it (blocker-drift). CouponsService only ever
// writes 'pct' | 'fixed'.
@Check('coupons_type_check', `"type" IN ('pct', 'fixed')`)
export class Coupon {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() code!: string;
  @Column({ type: 'varchar' }) type!: 'pct' | 'fixed';
  @Column({ type: 'decimal', precision: 10, scale: 2 }) value!: number;
  @Column({ nullable: true }) description?: string;
  @Column({ default: true }) active!: boolean;
  @Column({ type: 'varchar', nullable: true }) vendorId?: string | null;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) descriptionAr?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  /** Wallet-extra P1-2 (2026-12-21): usage caps — null = unlimited
   *  (explicit owner choice), a number is enforced server-side at
   *  order creation under the coupon row lock, counting non-cancelled
   *  orders carrying this code. DIARB10 is seeded first-order-only,
   *  once per customer. */
  @Column({ type: 'int', nullable: true }) maxUses?: number | null;
  @Column({ type: 'int', nullable: true }) maxUsesPerUser?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  minSubtotal?: number | null;
  @Column({ type: 'boolean', default: false }) firstOrderOnly!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** One application to a job. The (jobId, userId) unique index IS the
 *  duplicate guard: a second application by the same user is a 409.
 *  R35 (S4-D02/D03): `status` is the vendor-set review state the
 *  applicant follows from «طلباتي» ('review' | 'accepted' |
 *  'rejected'); `cvFileName` is the name of the CV file the applicant
 *  named (no file upload exists yet — the file itself is NOT stored,
 *  only its name) and `summary` is the experience summary text, both
 *  visible to the employer. */
@Entity('job_applications')
@Index(['jobId', 'userId'], { unique: true })
@Index('UQ_job_applications_user_idempotency', ['userId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
@Index(['userId'])
export class JobApplication {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() jobId!: string;
  @Column() userId!: string;
  @Column() name!: string;
  @Column() phone!: string;
  @Column({ type: 'text', nullable: true }) notes?: string;
  @Column({ type: 'varchar', default: 'review' }) status!:
    'review' | 'accepted' | 'rejected';
  @Column({ nullable: true }) cvFileName?: string;
  /** R35 (S4-D03/D-55): the CV FILE itself as a data URL (text column
   *  — a varchar(255) cannot hold it, same lesson as the cash-proof
   *  fix). The frontend reads the attached file with FileReader and
   *  sends the data URL (capped at 2 MB client-side); the employer
   *  opens it from the vendor inbox. No filename-only path survives. */
  @Column({ type: 'text', nullable: true }) cvData?: string;
  @Column({ type: 'text', nullable: true }) summary?: string;
  /** Coverage-service P2-5: client idempotency key. */
  @Column({ type: 'varchar', nullable: true }) idempotencyKey?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** adv5 jobs P1-5: application-attempt ledger. The 20/day cap used
 *  to count live job_applications rows, so withdraw+reapply erased
 *  the attempt and the cap (and the notification flood it guards)
 *  was unbounded. One row per ACCEPTED application attempt; the cap
 *  counts these, withdrawal never deletes them. Pruned by age in
 *  the apply path (rows older than 48h are dead weight). */
@Entity('job_application_attempts')
@Index(['userId', 'createdAt'])
@Index(['userId', 'jobId', 'createdAt'])
export class JobApplicationAttempt {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() jobId!: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** A job seeker's public profile («باحثون عن عمل»). */
@Entity('seeker_profiles')
@Index(['specialization'])
@Index('IDX_arch_seeker_user', ['userId'])
export class SeekerProfile {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() name!: string;
  @Column() title!: string;
  @Column({ nullable: true }) specialization?: string;
  @Column({ type: 'text', nullable: true }) experience?: string;
  // adv5 jobs P2-12: seeker profiles never expired, so stale phone
  // numbers stayed listed to every signed-in user forever. A profile
  // is listed for 90 days from its last save (renewed by re-saving);
  // the row itself is kept for the owner to renew.
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) titleAr?: string | null;
  @Column({ type: 'varchar', nullable: true }) specializationEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) specializationAr?: string | null;
  @Column({ type: 'text', nullable: true }) experienceEn?: string | null;
  @Column({ type: 'text', nullable: true }) experienceAr?: string | null;
  @Column({ nullable: true }) phone?: string;
  @Column({ type: 'text', nullable: true }) notes?: string;
  /** Fix round 10 (J-1/J-7): the frontend seeker form sends `area`
   *  (default 'ديرب نجم') and `note` — the DTO used to whitelist them
   *  away, so both were silently dropped. `area` is a real column now;
   *  `note` is accepted as an alias of `notes` (same column) and both
   *  names are returned by the presenter. */
  @Column({ nullable: true }) area?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Fix round 14 (receipt flow, notes 1 + 21 + 31) — one row per
 *  submitted payment receipt. The customer transfers the money himself
 *  (wallet / InstaPay / bank) to the vendor's registered details and
 *  submits {method, receiptNumber, amount} here; the vendor confirms
 *  (money received — preparation/delivery starts) or rejects it.
 *  One PENDING receipt per order/booking at a time (enforced in the
 *  service); after a rejection the customer may submit a corrected
 *  receipt, so history rows stay. Round 35 adds the DB backstop: a
 *  partial unique index on receiptNumber WHERE status IN
 *  ('pending','confirmed'), so no two live rows can ever share a
 *  number even if two submits race past the service check. `kind` + `orderId`/`bookingId` is
 *  the leg identity: in a multi-vendor checkout each leg is its own
 *  order with its own receipt (note 31 — payment is per merchant).
 *  No FK constraints (same convention as the rest of this file's
 *  loose references); owner hard-deletes remove the rows. */
@Entity('payment_receipts')
@Index(['vendorId'])
@Index(['userId'])
@Index(['status'])
// S4 — the R35 index is REPLACED (same deploy discipline: drop the
// old index in backend/migrations/s4-receipt-antifraud.sql BEFORE
// synchronize runs, and the pre-boot detector in main.ts checks the
// new (method, normalised) key). Two partial unique indexes now:
// (1) (method, receiptNumberNorm) WHERE status IN ('pending',
// 'confirmed') AND norm IS NOT NULL — the S4 rule: a reference
// never repeats WITHIN a payment method (a live pair across two
// DIFFERENT methods is legal and gets only a soft warning flag).
// (2) receiptPhotoHash WHERE status IN ('pending','confirmed') AND
// hash IS NOT NULL — the same receipt IMAGE can never prove two live
// payments, across ALL methods. A REJECTED row leaves both indexes,
// so a rejected number/photo is freed FOR THE SAME CUSTOMER ONLY —
// the service check (assertReceiptNumberFree) additionally forbids
// another customer from ever reusing a rejected number.
@Index(
  'IDX_payment_receipts_live_method_ref',
  ['method', 'receiptNumberNorm'],
  {
    unique: true,
    where: `"status" IN ('pending','confirmed') AND "receiptNumberNorm" IS NOT NULL`,
  },
)
@Index('IDX_payment_receipts_live_photo_hash', ['receiptPhotoHash'], {
  unique: true,
  where: `"status" IN ('pending','confirmed') AND "receiptPhotoHash" IS NOT NULL`,
})
// Finish-line perf slice (2026-12-07): the finance ledger resolves every
// confirmed receipt to its order/booking and filters by confirmation time.
@Index('IDX_perf_receipts_order', ['orderId'])
@Index('IDX_perf_receipts_booking', ['bookingId'])
@Index('IDX_perf_receipts_confirmed_at', ['confirmedAt'])
export class PaymentReceipt {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** R35 (D-01): 'ad' = a real-estate listing-fee receipt (adId set,
   *  orderId/bookingId null). Same global receipt-number uniqueness
   *  rule as orders/bookings: one number evidences exactly one payment. */
  @Column({ type: 'varchar' }) kind!: 'order' | 'booking' | 'ad';
  @Column({ type: 'varchar', nullable: true }) orderId?: string | null;
  @Column({ type: 'varchar', nullable: true }) bookingId?: string | null;
  @Column({ type: 'varchar', nullable: true }) adId?: string | null;
  @Column() userId!: string;
  @Column() vendorId!: string;
  @Column({ type: 'varchar' }) method!: PaymentMethod;
  /** R60 — nullable: a photo-only receipt evidences the payment with
   *  receiptPhotoUrl and no number. The live-number partial unique
   *  index above is unaffected: Postgres treats NULLs as distinct, so
   *  NULL numbers never collide with each other or with a real number. */
  @Column({ type: 'varchar', nullable: true }) receiptNumber?: string | null;
  /** S4 — normalised reference (trim, strip spaces/dashes/dots,
   *  Arabic-Indic digits → Western, uppercase): the dedup key. The
   *  variants «123 456» / «123-456» / «123456» all normalise to one
   *  value, so editing the spacing cannot bypass the uniqueness
   *  check. Backfilled from receiptNumber by the S4 migration. */
  @Column({ type: 'varchar', nullable: true }) receiptNumberNorm?:
    string | null;
  /** R60 — receipt photo (Supabase public URL), same shape as the
   *  Order/Booking snapshot columns. */
  @Column({ type: 'text', nullable: true }) receiptPhotoUrl?: string | null;
  /** S4 — SHA-256 hex of the uploaded receipt file bytes. NULL when
   *  the photo could not be fetched for hashing (fail-open: the
   *  uniqueness check skips a NULL hash, never blocks the customer).
   *  The live-photo-hash index rejects any second live receipt with
   *  the same image, even if the reference number was edited. */
  @Column({ type: 'varchar', length: 64, nullable: true }) receiptPhotoHash?:
    string | null;
  /** S4 follow-up 1 — soft warning: this reference already exists
   *  under a DIFFERENT payment method (same number, other method).
   *  Never rejects — the reviewer (vendor/owner) sees «الرقم ده ظهر
   *  قبل كده مع وسيلة دفع تانية — راجع الإيصال» in the row itself. */
  @Column({ default: false }) crossMethodDuplicate!: boolean;
  /** S4b — STRONG warning: the OCR-read recipient name on the
   *  receipt does NOT match the vendor's registered account-holder
   *  name. WARNING ONLY (Ahmed, explicit): the confirmation and the
   *  order proceed completely normally — no automatic rejection of
   *  any kind; the vendor decides himself (confirm/reject manually)
   *  and the owner sees the same flag. payeeMismatchDetail names the
   *  mismatch reason (e.g. 'name_mismatch' / 'number_mismatch'). */
  @Column({ default: false }) payeeMismatch!: boolean;
  @Column({ type: 'varchar', nullable: true }) payeeMismatchDetail?:
    string | null;
  /** Part-B (بند 3) — WARNING ONLY, same standing rule as the payee
   *  mismatch: the OCR-read SENDER name on the receipt does not
   *  fuzzy-match the customer's account name (namesMatch in
   *  receipt-antifraud.ts: tokens / transliteration / Arabic↔Latin
   *  initials). The order is NEVER rejected for the name alone; the
   *  vendor (and owner) see the warning in the pending row and in the
   *  receipt details. senderMismatchDetail holds the OCR-read sender
   *  name as-is, so the reviewer sees WHAT was read. Added by
   *  synchronize (house style, no SQL migration). */
  /** بند 11: صورة الإيصال تعذّر جلبها فتخطّى فحص تكرار الصورة —
   *  تحذير ظاهر للمراجع (قائمة الانتظار/التفاصيل/الإشعار). */
  @Column({ default: false }) receiptPhotoUnfetchable!: boolean;
  @Column({ default: false }) senderMismatch!: boolean;
  @Column({ type: 'varchar', nullable: true }) senderMismatchDetail?:
    string | null;
  /** S4b — when the owner was last notified about this receipt's
   *  1-hour escalation (guard: the daily task notifies once per
   *  receipt; a manual sweep re-notifies only when the guard is
   *  cleared). NULL = never escalated/notified. */
  @Column({ type: 'timestamptz', nullable: true })
  escalationNotifiedAt?: Date | null;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'confirmed' | 'rejected';
  @Column({ nullable: true }) rejectReason?: string;
  @Column({ nullable: true }) confirmedBy?: string;
  @Column({ type: 'timestamptz', nullable: true }) confirmedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

// ---------------------------------------------------------------------------
// Fix round 14 (B4 — Ahmed notes 22, 23, 25, 26): hall pricing matrix,
// viewing hours, viewing requests. The activity OWNER sets his own
// prices and viewing hours (never the admin); a viewing slot can
// never be double-booked (DB partial unique index, same pattern as
// the bookings guard in entities.ts); viewing requests are their own
// kind, listed under the customer's «طلباتي» — NOT under
// complaints/help (the support-ticket flow is untouched).
// ---------------------------------------------------------------------------

/** R4-D409 — cross-type payment-reference claim. The S4 rule (one
 *  reference per payment method, across order/booking/subscription/
 *  commission/ad) spans three tables, so no per-table partial unique
 *  index can backstop it. Every reference-bearing submit inserts a
 *  claim row per canonical method ('wallet' claims the three cash
 *  wallets, 'bank' claims 'bank_transfer' — see payment-reference.ts)
 *  immediately before its receipt/ad row; unique (method,
 *  receiptNumberNorm) makes exactly one submitter win, in any
 *  process. The claim stays with its submitter: after a rejection
 *  the same submitter may re-submit the number, nobody else ever
 *  may (the S4 rejected-row rule). Created by synchronize; RLS is
 *  enforced at boot for every entity table (src/rls.ts) and recorded
 *  in migrations/r4-payment-reference-claims-rls.sql. */
@Entity('payment_reference_claims')
@Index(
  'IDX_payment_reference_claims_method_norm',
  ['method', 'receiptNumberNorm'],
  { unique: true },
)
@Index(['ownerId'])
export class PaymentReferenceClaim {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Canonical method: vodafone_cash | etisalat_cash | orange_cash |
   *  instapay | bank_transfer | cash | cash_on_site | … */
  @Column({ type: 'varchar' }) method!: string;
  @Column({ type: 'varchar' }) receiptNumberNorm!: string;
  /** The submitter who holds the claim (customer / vendor owner /
   *  advertiser user id). */
  @Column() ownerId!: string;
  /** order | booking | subscription | commission | ad */
  @Column({ type: 'varchar' }) kind!: string;
  @Column({ type: 'varchar', nullable: true }) recordId?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** One hall's pricing matrix (note 22). One row per hall resource
 *  (resourceId unique). The owner sets: a day-party price vs a night
 *  wedding price, seasonal prices (winter ≠ summer ≠ spring ≠
 *  autumn — a null seasonal price falls back to the base day/night
 *  price), and a Thursday premium percent. Thursday costs MORE than
 *  any other day, every week — the premium is applied automatically
 *  by hallPriceFor() and must be > 0 (default 20%). Seasons
 *  (northern hemisphere, Egypt): winter Dec–Feb, spring Mar–May,
 *  summer Jun–Aug, autumn Sep–Nov. */
@Entity('hall_pricing')
@Index(['resourceId'], { unique: true })
export class HallPricing {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() resourceId!: string;
  /** Base prices (EGP): day party / night wedding. */
  @Column({ type: 'decimal', precision: 10, scale: 2 }) dayPrice!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) nightPrice!: number;
  /** Seasonal prices (EGP, nullable = fall back to the base price). */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  winterDayPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  winterNightPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  springDayPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  springNightPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  summerDayPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  summerNightPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  autumnDayPrice?: number | null;
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  autumnNightPrice?: number | null;
  /** Thursday premium, percent over the (seasonal) price. > 0 always. */
  @Column({ type: 'decimal', precision: 5, scale: 2, default: 20 })
  thursdayPremiumPercent!: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

// ---------------------------------------------------------------------------
// Fix round 14 (2026-11-29, notes 4–7/15/18) — refunds-only wallet.
//
// The customer wallet holds ONLY real money owed to the customer (an
// approved refund from a cancelled/paid order or booking). There is NO
// top-up anywhere in this backend: no endpoint, no column and no code
// path can increase a wallet balance except an approved refund credit.
// The balance changes ONLY when real money moves:
//   refund approved (+) | wallet spent on a later order from the SAME
//   business (−) | cash payout by the business, admin-approved (−).
// The ledger is PER BUSINESS (vendorId on every row): a refund balance
// from business A can only be spent on a later order from A or paid out
// by A — spending it at B would make B pay A's debt, and the platform
// never holds customer money (direct payment), so a cross-business
// spend is impossible by construction. Balances are always DERIVED
// (sum of ledger rows per user+vendor); no stored balance column exists
// to drift or be faked.
// ---------------------------------------------------------------------------

/** One refund request: customer asks, the owner approves/rejects.
 *  Created automatically when a paid order/booking is cancelled
 *  (cancel endpoints compute the refundable amount with the rules
 *  engine), or by the customer via POST /refunds for an already
 *  cancelled paid order/booking (note 18's live case: the cancelled
 *  order DN-MX22B4JM-BM0R had NO refund anywhere — that is impossible
 *  now: cancelling a paid order always creates one of these rows).
 *  Status flow:
 *    pending -> approved (credit lands in the wallet ledger) -> spent
 *      down by later orders from the same business -> settled_wallet
 *      (balance for this request is 0), OR
 *    approved -> vendor pays CASH + submits photo proof
 *      -> cash_pending_admin -> owner approves the proof
 *      -> settled_cash (ledger debit zeroes the balance), OR
 *    pending -> rejected (owner, with a reason; e.g. amount 0 because
 *      the cancellation was inside the no-refund window).
 *  Refund loop (2026-12-08, Ahmed — دورة الاسترداد الكاملة): a
 *  vendor/owner/employee cancel of a paid order auto-approves the
 *  request (credit lands at cancel — no owner review for a cancel
 *  the vendor himself admits), and the vendor then pays the
 *  customer OUTSIDE the system on the SAME original method and
 *  submits the receipt number and/or photo as proof
 *  (submitPayoutProof) -> the customer confirms «تم الاستلام»
 *  (confirmRefundReceived) -> settled_customer (ledger debit zeroes
 *  the balance). If the customer says «مستلمتش» the request becomes
 *  'disputed' and the owner resolves it (upheld -> back to approved,
 *  proof cleared; rejected -> settled as if confirmed).
 *  A refund is deducted from the business EXACTLY ONCE: either the
 *  customer's next invoice from that business is reduced (wallet
 *  spend) or the business pays it in cash (cash payout). Both paths
 *  write a ledger debit against the same credit, so a second deduction
 *  of the same request is impossible (balance checks reject it). */
@Entity('refund_requests')
@Index(['userId'])
@Index(['vendorId'])
@Index(['status'])
@Index(['orderId'])
@Index(['bookingId'])
export class RefundRequest {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Human-readable number (RF-…) shown to customer/business/owner. */
  @Column() requestNumber!: string;
  @Column() userId!: string;
  @Column() vendorId!: string;
  /** Fix round 26 (W2) — snapshot of the vendor's name at request
   *  time (same pattern as the round-21 WalletLedgerEntry.vendorName
   *  snapshot, and the round-25 requestNumber snapshot on the ledger).
   *  presentRefund used to resolve the name via a live join, so after
   *  the business was deleted the owner's Refunds section showed
   *  «النشاط: —» (live RF-MX4VRKMI-6O5N). New rows carry the snapshot;
   *  pre-existing rows (null) still fall back to the live join — no
   *  backfill, and the pre-existing live row keeps its blank name. */
  @Column({ type: 'varchar', nullable: true }) vendorName?: string | null;
  @Column({ type: 'varchar' }) kind!: 'order' | 'booking';
  @Column({ type: 'varchar', nullable: true }) orderId?: string | null;
  @Column({ type: 'varchar', nullable: true }) bookingId?: string | null;
  /** جولة إصلاح تدقيق الأدوار (F18) — لقطة رقم الطلب/الحجز وقت
   *  الإنشاء (نفس نمط vendorName في R26): حذف الطلب من المالك لا
   *  يحذف طلب الاسترداد بعد اليوم، فيبقى الرقم ظاهرًا في القائمة
   *  مع علامة أن الطلب حُذف — أما الصفوف القديمة (null) فتقرأ الرقم
   *  من الصف الحي إن وُجد. */
  @Column({ type: 'varchar', nullable: true }) orderNumber?: string | null;
  @Column({ type: 'varchar', nullable: true }) bookingNumber?: string | null;
  /** Refundable amount per the rules engine (EGP, 2 decimals). 0 when
   *  the rule gives no refund (e.g. cancelled <24h before the
   *  appointment) — the row still exists so the outcome is VISIBLE. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  amount!: number;
  /** True when the amount includes the delivery fee (vendor-refused
   *  paid orders and preparing-stage orders refund the fee too). */
  @Column({ default: false }) deliveryFeeIncluded!: boolean;
  /** S4b — the refund goes back on the SAME payment method and the
   *  SAME original reference ONLY (snapshotted from the confirmed
   *  receipt at request time). The payout can never be redirected to
   *  another account: the owner/vendor sees these two values on the
   *  refund row, and the audit log records them. NULL for refunds
   *  created before S4b or for cash orders (no reference exists). */
  @Column({ type: 'varchar', nullable: true }) originalMethod?: string | null;
  @Column({ type: 'varchar', nullable: true }) originalReference?:
    string | null;
  /** Rules-engine key (booking_full_24h, field_half_48_24h, …). */
  @Column({ type: 'varchar' }) rule!: string;
  @Column({ nullable: true }) ruleLabelAr?: string;
  /** Customer's reason / defective-product note. */
  // Fix round 14 (B1 cross-worker unblock — the app could not boot:
  // `@Column({ nullable: true }) reason?: string | null` makes
  // reflect-metadata report the design type as Object, and TypeORM
  // refuses it with `DataTypeNotSupportedError: Data type "Object" in
  // "RefundRequest.reason"`. Every `| null` column below needs its
  // explicit type, the same as every other `| null` column in this
  // file; the type is the only change, no behaviour changes. */
  @Column({ type: 'varchar', nullable: true }) reason?: string | null;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'cash_pending_admin'
    | 'settled_cash'
    | 'settled_wallet'
    | 'disputed'
    | 'settled_customer';
  /** R35 (refunds D7 / D-04) — cash-hold: the vendor reserves this
   *  approved refund for a cash payout BEFORE handing the cash over.
   *  While held, applyWalletCreditTx skips it, so the customer cannot
   *  spend the same money on a later order between the handover and
   *  the photo proof — the double-payment window. Set by the vendor
   *  (POST /refunds/:id/cash-hold), cleared by the vendor or the
   *  owner (…/cash-hold/release). Never set on a settled request. */
  @Column({ type: 'boolean', default: false }) cashHold!: boolean;
  /** Cash-payout proof (note 6): the business photographs the customer
   *  receiving the cash, or the payment receipt. Required before the
   *  owner can approve a cash payout. R35 (sections item 10 / D-13) —
   *  text, not varchar(255): the frontend sends a base64 data URL
   *  (typically 60–200 KB) and Postgres rejected anything over 255
   *  chars, so the proof submit failed and the refund could never
   *  reach cash_pending_admin. No new file-storage infra in R35. */
  @Column({ type: 'text', nullable: true }) proofImageUrl?: string | null;
  @Column({ type: 'varchar', nullable: true }) proofNote?: string | null;

  /** Refund loop — رقم الإيصال اللي دفع بيه التاجر للعميل (تحويل خارجي). */
  @Column({ type: 'varchar', nullable: true }) receiptNumber?: string | null;

  /** Refund loop — وسيلة دفع التاجر للعميل (لازم نفس الوسيلة الأصلية — S4). */
  @Column({ type: 'varchar', nullable: true }) payoutMethod?: string | null;

  /** Refund loop — SHA-256 لصورة إثبات التحويل (منع تكرار نفس الإيصال — S4). */
  @Column({ type: 'varchar', nullable: true }) proofImageSha?: string | null;

  /** Refund loop — وقت إرفاق التاجر إثبات التحويل (رقم/صورة). */
  @Column({ type: 'timestamptz', nullable: true })
  proofSubmittedAt?: Date | null;

  /** Refund loop — رقم تذكرة النزاع المفتوحة (العميل يقول مستلمش). */
  @Column({ type: 'varchar', nullable: true }) disputeTicketId?: string | null;

  /** Refund loop — سبب النزاع كما كتبه العميل. */
  @Column({ type: 'varchar', nullable: true }) disputeReason?: string | null;

  /** التوفير الجزئي — id عرض الأصناف غير المتوفرة اللي نتج عنه الاسترداد. */
  @Column({ type: 'varchar', nullable: true }) partialOfferId?: string | null;

  /**
   * Refund loop — المبلغ الأصلي للطلب/الحجز وقت إنشاء الاسترداد،
   * عشان محفظة العميل تعرض «المبلغ الأصلي» حتى بعد ما يتقلّل
   * إجمالي الطلب بقبول جزئي (المبلغ الأصلي لا يتغيّر).
   */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
  originalTotal?: number | null;
  @Column({ type: 'varchar', nullable: true }) reviewedBy?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) reviewedAt?: Date | null;
  @Column({ type: 'varchar', nullable: true }) rejectReason?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) settledAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** One activity's viewing/inspection hours (note 23). One row per
 *  vendor (the activity owner sets them). `days` uses JS getUTCDay
 *  numbers: 0 = Sunday … 6 = Saturday. A viewing request must fall
 *  inside these hours when a row exists; with no row, any slot may
 *  be requested (the owner has not set hours yet). */
@Entity('viewing_hours')
@Index(['vendorId'], { unique: true })
export class ViewingHours {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() fromTime!: string; // "HH:MM"
  @Column() toTime!: string; // "HH:MM"
  @Column({ type: 'int', default: 60 }) slotMinutes!: number;
  @Column({ type: 'jsonb', default: [0, 1, 2, 3, 4, 5, 6] }) days!: number[];
  @Column({ nullable: true }) notes?: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** A customer's viewing/inspection request (notes 25 + 26). The
 *  customer asks to view a place (vendor, optionally one resource)
 *  at a date + start time; a second customer CANNOT take the same
 *  slot — the partial UNIQUE index below (pending/confirmed only)
 *  is the server-side no-double-book guard, backed by a
 *  check-then-insert inside a transaction (same pattern as
 *  bookings). Cancelled/rejected rows never block. The request is
 *  listed under the customer's «طلباتي» (GET /my-orders,
 *  kind='viewing') and under GET /viewing-requests/mine — it is a
 *  separate kind from support tickets and never appears there. */
@Entity('viewing_requests')
@Index(['requestNumber'], { unique: true })
@Index(['vendorId', 'date', 'startTime'], {
  unique: true,
  where: `"status" IN ('pending','confirmed')`,
})
@Index(['userId'])
@Index(['vendorId'])
export class ViewingRequest {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() requestNumber!: string;
  @Column() userId!: string;
  @Column() vendorId!: string;
  /** The place being viewed (hall/estate/… resource). Nullable: the
   *  request may target the activity as a whole. */
  @Column({ type: 'varchar', nullable: true }) resourceId?: string | null;
  @Column({ type: 'date' }) date!: string;
  @Column() startTime!: string; // "HH:MM"
  @Column() endTime!: string; // "HH:MM" (start + slot length)
  @Column({ type: 'varchar', default: 'pending' }) status!: ViewingStatus;
  @Column({ nullable: true }) notes?: string;
  /** R35-HALLS (D-42): what the slot is for — 'viewing' (a viewing
   *  inside the vendor's viewing hours) or 'meeting' (the hall-owner
   *  meeting appointment: same slot mechanics + overlap guard, but no
   *  viewing-hours window — the owner agrees the time directly). */
  @Column({ type: 'varchar', nullable: true }) purpose?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** A home-service request (fix round 15 follow-up, BD-NEW-1 — R-20).
 *  Before this, the request lived only in the customer's localStorage
 *  (`submitSvcRequest`): it vanished on reload and never reached the
 *  owner or any vendor. The request is the PRE-OFFER step — the
 *  customer asks for a service type (one of SVC_TYPES, the frontend's
 *  «نوع الخدمة» list), vendors offering that type reply with offers,
 *  and choosing one creates the booking (POST /bookings) and flips
 *  this row to 'confirmed'. `date` is a Cairo calendar day (type
 *  'date', like Booking/ViewingRequest); instants are timestamptz. */
export const SERVICE_REQUEST_TYPES: string[] = [
  'سباكة',
  'كهرباء',
  'نجارة',
  'دهانات',
  'تكييف',
  'صيانة أجهزة',
  'تنظيف',
  'مكافحة حشرات',
  'نقل أثاث',
  'حدائق',
  'توصيل طلبات',
  'نقل بضائع',
];
/** §14 transport request types (R35 D-22): 'توصيل طلبات' and 'نقل
 *  بضائع' match transport vendors ONLY; 'نقل أثاث' is shared with
 *  home-services (it already lived in SVC_TYPES there). */
export const TRANSPORT_REQUEST_TYPES: string[] = [
  'توصيل طلبات',
  'نقل بضائع',
  'نقل أثاث',
];
export type ServiceRequestStatus =
  | 'open'
  | 'accepted'
  | 'assigned'
  | 'confirmed'
  | 'done'
  | 'cancelled'
  // ADV7 P2-S1: lazy expiry of an unanswered open request whose
  // date/hour passed (never counted against the open cap again).
  | 'expired';
/** Legal status moves. The customer may cancel his own open request
 *  and confirm it (offer chosen, bookingId attached); a matching
 *  vendor may accept/assign it; the owner may move it anywhere
 *  legal — 'open' is never re-entered once left. */
export const SERVICE_REQUEST_TRANSITIONS: Record<
  ServiceRequestStatus,
  ServiceRequestStatus[]
> = {
  open: ['accepted', 'assigned', 'confirmed', 'cancelled', 'expired'],
  accepted: ['assigned', 'confirmed', 'done', 'cancelled'],
  assigned: ['confirmed', 'done', 'cancelled'],
  confirmed: ['done', 'cancelled'],
  done: [],
  cancelled: [],
  expired: [],
};

@Entity('service_requests')
@Index('IDX_dbh_service_requests_vendor', ['vendorId'])
@Index('UQ_service_requests_booking', ['bookingId'], {
  unique: true,
  where: '"bookingId" IS NOT NULL',
})
@Index('UQ_service_requests_user_idempotency', ['userId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
@Index(['requestNumber'], { unique: true })
@Index(['userId'])
@Index(['type'])
@Index(['status'])
export class ServiceRequest {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** Public number shown in the UI ('SR-…'), the identity the
   *  frontend's local mirror keys on. */
  @Column() requestNumber!: string;
  @Column() userId!: string;
  /** One of SERVICE_REQUEST_TYPES (the frontend's SVC_TYPES list). */
  @Column() type!: string;
  @Column({ type: 'varchar', nullable: true }) typeEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) typeAr?: string | null;
  @Column() area!: string;
  @Column({ type: 'varchar', nullable: true }) areaEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) areaAr?: string | null;
  /** Cairo calendar day the service is wanted (YYYY-MM-DD). */
  @Column({ type: 'date' }) date!: string;
  /** Preferred hour of day (0–23), the frontend's `timeHour`. */
  @Column({ type: 'int' }) timeHour!: number;
  @Column({ nullable: true }) description?: string;
  @Column({ type: 'text', nullable: true }) descriptionEn?: string | null;
  @Column({ type: 'text', nullable: true }) descriptionAr?: string | null;
  /** §14 transport (R35 D-22): pickup + destination. Null for
   *  home-service requests — the transport form sends them, the
   *  home-service form never does. */
  @Column({ nullable: true }) pickup?: string;
  @Column({ nullable: true }) destination?: string;
  /** Targeted request (R35 D-22): only this vendor's owner sees it in
   *  his inbox and only he may accept/reject it. Null = broadcast to
   *  every vendor matching the type. A broadcast request has no
   *  per-vendor reject — a vendor simply does not accept it, so the
   *  job stays open for the other matching vendors. */
  @Column({ nullable: true }) vendorId?: string;
  @Column({ type: 'varchar', default: 'open' }) status!: ServiceRequestStatus;
  /** Booking created when an offer was chosen (may be null until then). */
  @Column({ type: 'varchar', nullable: true }) bookingId?: string | null;
  /** Services-extra P2-3: client idempotency key — a lost response /
   *  pendingSync replay returns the original request instead of
   *  broadcasting a duplicate. Unique per customer (partial index). */
  @Column({ type: 'varchar', nullable: true }) idempotencyKey?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** R35 (D-46): a vendor's price quote on ONE home-service (or
 *  transport — the flow is request-scoped, category-agnostic) request.
 *  The vendor names one of his own kind='service' products + his price
 *  for THIS job (it may differ from the catalog price) + an optional
 *  note. The customer chooses a quote, which creates the service
 *  booking at the quoted price (POST /bookings/service {quoteId}).
 *  Catalog offers (offersFor) still exist alongside quotes; the
 *  frontend no longer fabricates offers by local name-matching. */
@Entity('service_request_quotes')
@Index(
  'UQ_service_request_quotes_vendor_idempotency',
  ['vendorId', 'idempotencyKey'],
  {
    unique: true,
    where: '"idempotencyKey" IS NOT NULL',
  },
)
@Index(['requestId'])
@Index(['vendorId'])
@Index(['requestId', 'vendorId', 'status'])
export class ServiceRequestQuote {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() requestId!: string;
  @Column() vendorId!: string;
  /** One of the vendor's own kind='service' products — the bookable
   *  service the quote is for. */
  @Column() productId!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) price!: number;
  @Column({ nullable: true }) note?: string;
  @Column({ type: 'varchar', default: 'open' }) status!:
    'open' | 'chosen' | 'withdrawn';
  /** Services-extra P2-3: quote-submit idempotency key, unique per
   *  vendor (partial index) — replay returns the original quote. */
  @Column({ type: 'varchar', nullable: true }) idempotencyKey?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** R35 (D-44): an owner-published news item. Published ONLY by the

/** التوفير الجزئي (refund loop §7 — 2026-12-08، أحمد): عرض التاجر
 *  على العميل قبل التجهيز: أصناف موجودة وأصناف مش متوفرة، والمبلغ
 *  المسترد المقترح لقيمة الأصناف غير المتوفرة. العميل يقبل (تُلغى
 *  الأصناف غير المتوفرة بس ومبلغها يمشي في دورة الاسترداد) أو يرفض
 *  (يُلغى الطلب كله وتتم دورة الاسترداد الكاملة). عرض واحد معلّق
 *  بس لكل طلب؛ لو التاجر لغى الطلب والعرض معلّق يبقى void. */
@Entity('partial_offers')
@Index(['orderId'])
@Index(['vendorId'])
@Index(['status'])
export class PartialOffer {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() orderId!: string;
  @Column() vendorId!: string;
  /** العميل صاحب الطلب (المستلم اللي يقرر القبول/الرفض). */
  @Column() userId!: string;
  /** الأصناف غير المتوفرة: [{productId, name, quantity, unitPrice, lineTotal}]. */
  @Column({ type: 'jsonb' }) items!: Array<{
    productId: string;
    name: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    size?: string | null;
    extras?: string[] | null;
  }>;
  /** المبلغ المسترد المقترح = مجموع قيمة الأصناف غير المتوفرة. */
  @Column({ type: 'decimal', precision: 10, scale: 2 }) proposedRefund!: number;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'accepted' | 'rejected' | 'void';
  /** ملاحظة التاجر للعميل (اختياري). */
  @Column({ type: 'varchar', nullable: true }) note?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) decidedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** One wallet movement. Signed amounts; the per-business balance is
 *  the SUM of rows for (userId, vendorId). balanceAfter is the running
 *  per-business balance after this row (audit convenience — the sum
 *  is the truth, this column is a snapshot). Kinds: refund_credit (+),
 *  wallet_spend (−, credit auto-applied to a later order),
 *  cash_payout (−, business paid cash), spend_reversal (+) — a spend
 *  undone because the order it was applied to was cancelled BEFORE
 *  payment (an unpaid cancelled order must not eat the customer's
 *  refund balance), vendor_payout (−, the business paid the refund
 *  by an off-system transfer on the original method and the customer
 *  confirmed receiving it — refund loop, 2026-12-08). */
@Entity('wallet_ledger')
// balanceAfter >= 0 — entity twin of the migration constraint
// CK_dbh_wallet_ledger_balanceAfter (ultimate-db-hardening.sql), so
// schema sync and the migration describe the same check.
@Check('CK_dbh_wallet_ledger_balanceAfter', '"balanceAfter" >= 0')
@Index(['userId'])
@Index(['vendorId'])
@Index(['refundRequestId'])
@Index(['orderId'])
// Phase4 D-3 — covering indexes for the SQL SUM balance reads
// (walletBalance / remainingForRequest): index-only SUM(amount).
// Migration twin: migrations/phase4-d3-ledger-sum-indexes.sql.
@Index('IDX_wallet_ledger_user_vendor_amount', ['userId', 'vendorId', 'amount'])
@Index('IDX_wallet_ledger_request_amount', ['refundRequestId', 'amount'])
// Finance audit #12: one refund_credit per refund request, ever.
@Index('UQ_wallet_ledger_refund_credit', ['refundRequestId'], {
  unique: true,
  where: `"kind" = 'refund_credit' AND "refundRequestId" IS NOT NULL`,
})
// Subs-wallet adv5 wallet P1-3: spend/reversal indexes are
// NON-unique lookups. A second wallet spend on the same
// (order, refund request) is legitimate after a reprice (Rx
// price up / order edit), and each spend gets its own reversal;
// the old partial uniques turned that into a 500. Safety comes
// from the wallet lock + remaining recomputed inside the
// transaction, and reversal is all-or-nothing under the same
// lock with an already-reversed check. Migration twin:
// migrations/subs-wallet-adv5-20261221.sql (58Z).
@Index('IDX_wallet_ledger_wallet_spend', ['orderId', 'refundRequestId'], {
  where: `"kind" = 'wallet_spend' AND "orderId" IS NOT NULL AND "refundRequestId" IS NOT NULL`,
})
@Index('IDX_wallet_ledger_spend_reversal', ['orderId', 'refundRequestId'], {
  where: `"kind" = 'spend_reversal' AND "orderId" IS NOT NULL AND "refundRequestId" IS NOT NULL`,
})
// Wallet P2-5: booking twins declared here too (they lived only
// in the wallet-extra migration — synchronize drift).
@Index('IDX_wallet_ledger_booking_spend', ['bookingId', 'refundRequestId'], {
  where: `"kind" = 'wallet_spend' AND "bookingId" IS NOT NULL AND "refundRequestId" IS NOT NULL`,
})
@Index('IDX_wallet_ledger_booking_reversal', ['bookingId', 'refundRequestId'], {
  where: `"kind" = 'spend_reversal' AND "bookingId" IS NOT NULL AND "refundRequestId" IS NOT NULL`,
})
// Semantic2 P2-1 + Money-adv7 P2-6 (stage4 union): a
// spend_reversal links to the EXACT wallet_spend it reverses and
// that link is DB-unique, so one spend can never be reversed twice
// even by a future path that forgets the wallet lock, while N
// legitimate spends on one parent+request still get N reversals.
// Legacy reversals: NULL link. Migration twins (58AO semantic2
// uuid+kind CHECK first, 58AP money-adv7 idempotent after it).
@Index('UQ_wallet_ledger_reverses_entry', ['reversesEntryId'], {
  unique: true,
  where: `"kind" = 'spend_reversal' AND "reversesEntryId" IS NOT NULL`,
})
export class WalletLedgerEntry {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() vendorId!: string;
  /** Fix round 21 (Z4) — snapshot of the vendor's name at entry time.
   *  getWallet used to resolve the name via a live join, so after the
   *  business was deleted the history showed an empty name. New rows
   *  carry the snapshot; pre-existing rows (null) still fall back to
   *  the live join — no backfill. */
  @Column({ type: 'varchar', nullable: true }) vendorName?: string | null;
  @Column({ type: 'varchar', nullable: true }) refundRequestId?: string | null;
  /** Fix round 25 (Z4) — snapshot of the refund request's number at
   *  entry time (same pattern as the round-21 vendorName snapshot
   *  above). getWallet used to resolve it via a live join, so after
   *  the business was deleted and its refund-request rows went with
   *  it, the history showed null. New rows carry the snapshot;
   *  pre-existing rows (null) still fall back to the live join — no
   *  backfill. */
  @Column({ type: 'varchar', nullable: true }) requestNumber?: string | null;
  @Column({ type: 'varchar', nullable: true }) orderId?: string | null;
  /** Wallet-extra P2-4: booking a wallet_spend/reversal belongs to
   *  (orderId stays null for booking spends). */
  @Column({ type: 'varchar', nullable: true }) bookingId?: string | null;
  /** Semantic2 P2-1 + Money-adv7 P2-6: on a spend_reversal, the
   *  uuid of the exact wallet_spend entry it reverses (unique
   *  partial index above). Null on every other kind and on legacy
   *  reversals. uuid (semantic2) wins over money7 varchar. */
  @Column({ type: 'uuid', nullable: true }) reversesEntryId?: string | null;
  @Column({ type: 'varchar' }) kind!:
    | 'refund_credit'
    | 'wallet_spend'
    | 'cash_payout'
    | 'spend_reversal'
    | 'vendor_payout';
  /** Signed EGP: +credit, −spend, −payout. */
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) balanceAfter!: number;
  // Fix round 14 (B1 cross-worker unblock — same Object-design-type
  // boot failure as RefundRequest.reason above: explicit type).
  // R35 (sections item 10 / D-13) — text, not varchar(255): the
  // cash-payout note used to embed the full proof data URL (60–200 KB)
  // and Postgres rejected it. The note now stores the request number
  // only; the photo itself lives on the refund request row.
  @Column({ type: 'text', nullable: true }) note?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

// ---------------------------------------------------------------------------
// R35 (F-LocalOnly, D-71): home-page banners. The owner banner admin
// (addBanner/saveBanner/toggleBanner/deleteBanner) mutated local-only
// S.banners + a no-op saveState() — every edit evaporated on reload.
// Banners are public home content: a real table, a public active-only
// read for guests, and owner-only writes.
// ---------------------------------------------------------------------------
@Entity('banners')
// Coverage1 P2-2: double-submit idempotency — one banner per key
// (NULL keys, i.e. legacy/direct API creates, never collide).
// Migration: coverage1-banners-recurring.sql (same index name).
@Index('IDX_banners_idempotency_key', ['idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
export class Banner {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() title!: string;
  @Column({ type: 'text' }) text!: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) titleEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) titleAr?: string | null;
  @Column({ type: 'text', nullable: true }) textEn?: string | null;
  @Column({ type: 'text', nullable: true }) textAr?: string | null;
  @Column({ default: '#11603f' }) color!: string;
  @Column({ default: true }) active!: boolean;
  @Column({ default: 0 }) sortOrder!: number;
  /** Coverage1 P2-4: campaign window + optional https link. NULL
   *  start/end = always on (legacy rows); the public list filters
   *  to the live window so an ended campaign stops showing without
   *  a manual delete. Migration: coverage1-banners-recurring.sql. */
  @Column({ type: 'timestamptz', nullable: true })
  startsAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) endsAt?: Date | null;
  @Column({ type: 'varchar', length: 2048, nullable: true })
  linkUrl?: string | null;
  @Column({ type: 'varchar', length: 128, nullable: true })
  idempotencyKey?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

// ---------------------------------------------------------------------------
// R35 (F-LocalOnly, D-71): financial settlements. The owner finance tab
// (createSettlement/markSettlementPaid) created S.settlements rows locally
// only — the "settled / deducted from dues" claim never reached the
// server. A settlement is an owner record that a vendor's net dues for a
// period were paid out: one open-or-paid row per vendor + period.
// ---------------------------------------------------------------------------
export type SettlementStatus = 'review' | 'paid' | 'debt' | 'debt_settled';
/** كشف العمولة الشهري (أحمد 2026-12-09 — توضيح ثانٍ + مصفوفة الدفع):
 *  «العمولة بتكون آخر كل شهر» — في آخر كل شهر يُنشأ لكل تاجر عليه
 *  عمولة مستحقة كشفٌ بهذا الشهر والمبلغ المستحق لحظتها (الرصيد
 *  المستحق كاملًا: المتراكم ناقص المدفوع، كما يحسبه ملخص الاشتراك)،
 *  ويُشعَر التاجر به (إن كان المبلغ > 0 — قاعدة «الصفر = سكوت»).
 *  الكشف «معلّق» حتى يدفع التاجر؛ كل دفعة عمولة مؤكدة تُخصم من
 *  أقدم الكشوف المعلّقة أولًا (paidAmount/الحالة). وإن تأخر عن
 *  الدفع أسبوعًا بعد الكشف، يُصعَّد الأمر للمالك أو المفوَّض (قرار
 *  بشري — بلا إيقاف تلقائي أبدًا). يُنشئه synchronize؛ وهجرة SQL
 *  هنا للتشغيل الحي (مع RLS). */
@Entity('commission_statements')
// Names/types MUST match commission-statements.sql (fresh-DB creator):
// a named unique CONSTRAINT + named vendor index, vendorId varchar
// like every other vendorId column (the SQL file's uuid was the drift;
// fresh-schema-convergence.sql converts it, preserving values).
@Index('idx_commission_statements_vendor', ['vendorId'])
@Unique('uq_commission_statement_vendor_period', ['vendorId', 'period'])
export class CommissionStatement {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  /** الشهر المحاسبي 'YYYY-MM' الذي أُنشئ عنه الكشف (الشهر المنتهي). */
  @Column() period!: string;
  /** العمولة المستحقة لحظة إنشاء الكشف (جنيه) — الرصيد المستحق كاملًا. */
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  /** ما سُدد من هذا الكشف حتى الآن (جنيه) — يُخصم من أقدم كشف أولًا. */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  paidAmount!: number;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'partial' | 'paid';
  /** لحظة تصعيد التأخير للمالك/المفوَّض (null = لم يُصعَّد بعد). */
  @Column({ type: 'timestamptz', nullable: true }) escalatedAt?: Date | null;
  /** R3-D129 — آخر يوم أُرسل فيه تذكير الاستحقاق ('YYYY-MM-DD')؛
   *  مطالبة ذرّية عليه تمنع تذكيرين في اليوم نفسه تحت التزامن.
   *  يُنشئه synchronize؛ وهجرة SQL للتشغيل الحي. */
  @Column({ type: 'varchar', length: 10, nullable: true }) lastRemindedOn?:
    string | null;
  /** تمديد مهلة التاجر (أحمد 2026-12-11): آخر يوم مهلة بعد التمديد
   *  ('YYYY-MM-DD') — أحمد أو صاحب صلاحية subscriptions.manage
   *  يمدد، فالتأخر/التصعيد يتحسب من اليوم ده بدل أسبوع الكشف،
   *  ويتصفّر escalatedAt عشان يتصعّد من جديد لو عدّت المهلة
   *  الجديدة بلا دفع. null = المهلة الأصلية (أسبوع بعد الكشف).
   *  يُنشئه synchronize؛ وهجرة SQL للتشغيل الحي. */
  @Column({ type: 'varchar', length: 10, nullable: true }) extendedUntil?:
    string | null;
  /** من مدّد المهلة آخر مرة (users.id) — للتدقيق والعرض. */
  @Column({ type: 'varchar', nullable: true }) extendedById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}
@Entity('settlements')
// Non-unique on purpose: the unique backstop stays migration-only
// (r3fix-settlement-unique.sql) so synchronize can never fail boot
// over pre-existing duplicates; this index only speeds the lookup.
@Index('IDX_arch_settlements_vendor_period', ['vendorId', 'period'])
@Index('IDX_arch_settlements_created', ['createdAt'])
export class Settlement {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() vendorId!: string;
  @Column() period!: string;
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  sales!: number;
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  refundsAmt!: number;
  @Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
  net!: number;
  @Column({ type: 'varchar', default: 'review' }) status!: SettlementStatus;
  @Column({ type: 'varchar', nullable: true }) createdBy?: string | null;
  @Column({ type: 'varchar', nullable: true }) paidDate?: string | null;
  @Column({ type: 'varchar', nullable: true }) paidBy?: string | null;
  /** RC-F1 (2026-12-18): server-recomputed settlements. Nullable so
   *  legacy rows (client-snapshot era) stay valid with no backfill;
   *  a legacy review row without dates blocks new creation (its
   *  overlap is unknowable). periodStart/periodEnd are Cairo calendar
   *  days 'YYYY-MM-DD'; commissionAmt is the commission owed deducted
   *  in the calculation; fingerprint is the SHA-256 of the canonical
   *  signed source lines, re-verified at mark-paid; calcVersion pins
   *  the formula version. Migration: rc-f1-settlement-recalc.sql. */
  @Column({ type: 'date', nullable: true }) periodStart?: string | null;
  @Column({ type: 'date', nullable: true }) periodEnd?: string | null;
  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true })
  commissionAmt?: number | null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  fingerprint?: string | null;
  @Column({ type: 'int', nullable: true }) calcVersion?: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** RC-F1: one signed source line of a server-recomputed settlement
 *  (order/booking paid +, approved refund −, commission owed −,
 *  prior paid settlement −, review-reserved −). Σ amount = net.
 *  Lines are the auditable provenance of the fingerprint; deleting a
 *  review settlement deletes its lines in the same transaction. */
@Entity('settlement_lines')
@Index('IDX_settlement_lines_settlement', ['settlementId'])
export class SettlementLine {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) settlementId!: string;
  @Column({ type: 'varchar', length: 32 }) kind!: string;
  @Column({ type: 'varchar', length: 32, nullable: true })
  sourceType?: string | null;
  @Column({ type: 'varchar', nullable: true }) sourceId?: string | null;
  @Column({ type: 'decimal', precision: 12, scale: 2 }) amount!: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** تكاليف المنصة (جولة إصلاح تدقيق الأدوار 2026-12-07، S1) —
 *  دفتر تكاليف يدخله المالك فقط (إيجار، إنترنت، ...)، لتظهر
 *  التكلفة والربح في التقرير المالي. يُنشئه synchronize (بلا
 *  هجرة SQL — نفس نمط باقي الكيانات).
 *  مصروفات الشركة (Ahmed 2026-12-08 20:34): التكلفة صارت
 *  «مصروفًا» بفئة (رواتب/عمولات/إيجارات/لوازم/استضافات أو فئة
 *  يضيفها المالك) وإيصال اختياري — الفئة اختيارية حتى تبقى
 *  التكاليف القديمة بلا فئة صالحة (تظهر «غير مصنّف»). */
@Entity('platform_costs')
@Index(['date'])
// FK-support index (fk-support-indexes.sql, chain 47).
@Index('IDX_dbh_platform_costs_category', ['categoryId'])
export class PlatformCost {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** يوم التكلفة (تقويم القاهرة YYYY-MM-DD — يوم وليس لحظة). */
  @Column({ type: 'date' }) date!: string;
  @Column() label!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  /** فئة المصروف (ExpenseCategory) — null = تكلفة قديمة بلا فئة. */
  @Column({ type: 'uuid', nullable: true }) categoryId?: string | null;
  /** صورة الإيصال (اختياري — رابط عام من POST /uploads/photo). */
  @Column({ type: 'varchar', nullable: true }) receiptUrl?: string | null;
  @Column({ type: 'varchar', nullable: true }) createdById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** فئة مصروف شركة (Ahmed 2026-12-08 20:34): رواتب موظفين،
 *  عمولات، إيجارات، لوازم للشركة، استضافات — والمالك يضيف
 *  فئات ويعدّل/يمسح الفئة غير المستخدمة. الخمس الجاهزة تُزرع
 *  عند أول استخدام (ensureDefaultCategories في FinanceService). */
@Entity('expense_categories')
export class ExpenseCategory {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar', unique: true }) name!: string;
  /** ترجمة إنجليزية تلقائية (أحمد 2026-12-15) — content-i18n.ts. */
  @Column({ type: 'varchar', nullable: true }) nameEn?: string | null;
  @Column({ type: 'varchar', nullable: true }) nameAr?: string | null;
  /** true = من الخمس الجاهزة (تُزرع تلقائيًا — لا ميزة خاصة غير ذلك). */
  @Column({ type: 'boolean', default: false }) isDefault!: boolean;
  @Column({ type: 'varchar', nullable: true }) createdById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** طلب دوري متكرر — «اشتراك الطلب الأسبوعي» (فكرة 4 من القسم (ب) في
 *  better-features-PROPOSAL.md، شريحة 6 — فرع feat-bf-recurring-order).
 *
 *  العميل يضبط «كل خميس الساعة 10: نفس السلة من سوبر ماركت الخير» —
 *  يوم أسبوع + وقت (بتوقيت القاهرة) + سلة ثابتة من تاجر واحد. الفكرة
 *  تعيش جوه «سلاتي المحفوظة»: السلة هنا هي نفس شكل SavedBasket في فرع
 *  fix-f32-feat-ordering (بنود {productId, quantity, size?} — الأسعار
 *  لا تُحفظ أبدًا، وتُعاد قراءتها من الكتالوج الحي عند كل تجهيز وعند
 *  كل تأكيد)، لكن الاشتراك الدوري كيان مستقل حتى لا يعتمد على فرع
 *  لم يُدمج بعد.
 *
 *  قاعدة الفلوس الصارمة: لا خصم تلقائي أبدًا ولا طلب يتنفذ من غير
 *  موافقة صريحة كل مرة. عند الموعد يتجهز طلب «مسودة بانتظار التأكيد»
 *  (RecurringOrderDraft) ويُبعت إشعار للعميل؛ الطلب لا يروح للتاجر
 *  ولا يُدفع إلا بعد ما العميل يأكد صراحة في كل مرة (تأكيد المسودة
 *  ينشئ طلبًا عاديًا عبر createOrder — فينتظر تأكيد الدفع بالإيصال
 *  كأي طلب عادي). لو العميل ما أكدش خلال 12 ساعة (مهلة التأكيد —
 *  RECURRING_DRAFT_CONFIRM_HOURS) المسودة تنتهي ولا يتنفذ أي حاجة.
 *  الإلغاء يوقف المسودات الجاية فورًا (status='cancelled' يخرج
 *  الاشتراك من استعلام التوليد). */
@Entity('recurring_orders')
// Explicit names MUST match recurring-orders.sql (fresh-DB creator).
@Index('IDX_recurring_orders_userId', ['userId'])
@Index('IDX_recurring_orders_vendorId', ['vendorId'])
@Index('IDX_recurring_orders_status', ['status'])
@Index('IDX_recurring_orders_nextRunAt', ['nextRunAt'])
// FK-support index (fk-support-indexes.sql, chain 47).
@Index('IDX_dbh_recurring_orders_address', ['addressId'])
// Coverage1 P2-7: create idempotency — one subscription per
// (user, key); NULL keys never collide. Migration:
// coverage1-banners-recurring.sql (same index name).
@Index('IDX_recurring_orders_user_idempotency', ['userId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
export class RecurringOrder {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  @Column() vendorId!: string;
  /** اسم يعرضه العميل لاشتراكه، مثلاً «طلب الخميس من سوبر ماركت الخير». */
  @Column() name!: string;
  /** بنود السلة الثابتة: [{ productId, quantity, size? }] — بلا أسعار. */
  @Column({ type: 'jsonb', default: [] }) items!: {
    productId: string;
    quantity: number;
    size?: string | null;
  }[];
  /** يوم الأسبوع بتوقيت القاهرة: 0 = الأحد … 6 = السبت (JS getDay). */
  @Column({ type: 'int' }) dayOfWeek!: number;
  /** وقت التنفيذ بتوقيت القاهرة «HH:MM» (مثلاً «10:00»). */
  @Column({ type: 'varchar' }) timeOfDay!: string;
  @Column({ type: 'uuid', nullable: true }) addressId?: string | null;
  @Column({ type: 'varchar', default: 'delivery' }) deliveryType!: string;
  /** طريقة الدفع المفضلة للاشتراك (تُستخدم كافتراضي عند التأكيد،
   *  والعميل يقدر يغيّرها في كل مرة — التأكيد نفسه هو الموافقة). */
  @Column({ type: 'varchar', nullable: true })
  paymentMethod?: PaymentMethod | null;
  @Column({ type: 'varchar', default: 'active' }) status!:
    'active' | 'cancelled';
  /** موعد التجهيز الجاي (يُحسب عند الإنشاء ويتقدم أسبوعًا بعد كل توليد). */
  @Column({ type: 'timestamptz' }) nextRunAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) lastDraftAt?: Date | null;
  @Column({ type: 'varchar', length: 128, nullable: true })
  idempotencyKey?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** قاعدة مصروف متكرر (شريحة الميزانية 7/8 — مصروفات متكررة
 *  وتذكيرات، Ahmed 2026-12-08): المالك (أو حامل budget.manage)
 *  يعرّفها مرة واحدة — الفئة + المبلغ + يوم الشهر للاستحقاق +
 *  بيان — وتوليد الشهر ينشئ منها مصروفًا فعليًا (PlatformCost)
 *  في يوم استحقاقها. يوم الشهر 1–31؛ إن زاد عن أيام الشهر
 *  (مثلًا 31 في فبراير) يستحق في آخر يوم فيه (انظر
 *  recurring-expenses.ts: dueDateForMonth). لا مجدول داخلي
 *  في التطبيق — التوليد يدوي من زر/نقطة نهاية (موثّق في الواجهة
 *  وفي عقد التقرير المالي). */
@Entity('recurring_expense_rules')
@Index(['categoryId'])
@Index(['isActive'])
export class RecurringExpenseRule {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** فئة المصروف (ExpenseCategory) — إلزامية (بلا «غير مصنّف» هنا). */
  @Column({ type: 'uuid' }) categoryId!: string;
  /** بيان المصروف المولَّد (مثلًا «إيجار المقر»). */
  @Column() label!: string;
  @Column({ type: 'decimal', precision: 10, scale: 2 }) amount!: number;
  /** يوم الشهر للاستحقاق (1–31). */
  @Column({ type: 'int' }) dayOfMonth!: number;
  /** false = متوقفة (لا توليد ولا تذكير حتى تُفعَّل). */
  @Column({ type: 'boolean', default: true }) isActive!: boolean;
  @Column({ type: 'varchar', nullable: true }) createdById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** مسودة طلب دوري بانتظار تأكيد العميل — ليست طلبًا ولا دفعًا.
 *  تُولد عند موعد الاشتراك، وتعيش 12 ساعة فقط (expiresAt)، ثم
 *  تنتهي (status='expired') ولا يتنفذ أي حاجة. التأكيد ينشئ طلبًا
 *  عاديًا (confirmedOrderId)؛ الإلغاء يلغي مسودات الاشتراك المعلقة. */
@Entity('recurring_order_drafts')
@Index('IDX_dbh_drafts_vendor', ['vendorId'])
// Explicit names MUST match recurring-orders.sql (fresh-DB creator).
@Index('IDX_recurring_drafts_order', ['recurringOrderId'])
@Index('IDX_recurring_drafts_user', ['userId'])
@Index('IDX_recurring_drafts_status', ['status'])
@Index('IDX_recurring_drafts_expires', ['expiresAt'])
// FK-support index (fk-support-indexes.sql, chain 47).
@Index('IDX_dbh_drafts_confirmed_order', ['confirmedOrderId'])
export class RecurringOrderDraft {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() recurringOrderId!: string;
  @Column() userId!: string;
  @Column() vendorId!: string;
  /** لقطة البنود وقت التجهيز (أسماء وأسعار حية للعرض فقط — التأكيد
   *  يعيد التسعير من الكتالوج الحي عبر createOrder). */
  @Column({ type: 'jsonb', default: [] }) items!: {
    productId: string;
    nameSnapshot: string;
    nameSnapshotEn?: string | null;
    priceSnapshot: number;
    quantity: number;
    size?: string | null;
    total: number;
  }[];
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  subtotal!: number;
  /** رسوم التوصيل كاش للمندوب (لقطة للعرض — createOrder يعيد حسابها). */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  deliveryFee!: number;
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  total!: number;
  @Column({ type: 'varchar', default: 'pending' }) status!:
    'pending' | 'confirmed' | 'expired' | 'cancelled';
  /** موعد الاشتراك الذي ولّد المسودة. */
  @Column({ type: 'timestamptz' }) scheduledFor!: Date;
  /** نهاية مهلة التأكيد (الإنشاء + 12 ساعة). */
  @Column({ type: 'timestamptz' }) expiresAt!: Date;
  /** الطلب العادي المنشأ عند التأكيد (null حتى التأكيد). */
  @Column({ type: 'uuid', nullable: true }) confirmedOrderId?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** تنبيه مستحق مرسَل (متابعة شريحة المستحقات — قاعدة الإشعارات
 *  العامة Ahmed 2026-12-08 22:26: push + صف جرس لكل طرف معني).
 *  صف واحد لكل بند وكل حالة (قادم/متأخر) — القيد الفريد
 *  (receivableId + level) هو ما يمنع السبام: كل مستحق يُنبَّه مرة
 *  واحدة بس لكل حالة، وانتقاله من «قادم» إلى «متأخر» حالة جديدة
 *  تُرسَل مرة واحدة أيضًا. receivableId هو معرّف البند المستقر
 *  (مثل sub:<vendorId>:2026-11 أو ref:<refundId>)، والمبلغ والتاريخ
 *  لقطة وقت الإرسال (لا تتحدث بعدها — البند نفسه قد يتغير أو يُسدَّد).
 *  ملاحظة دمج: فروع الميزانية الشقيقة (التنبيهات/التخطيطية) لها
 *  كيان BudgetAlert الخاص بها — هذا الكيان مستقل عنه تمامًا. */
@Entity('receivable_alerts')
@Index(['receivableId', 'level'], { unique: true })
export class ReceivableAlert {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** معرّف بند المستحق المستقر (هوية التنبيه — لا يتغير مع الزمن). */
  @Column() receivableId!: string;
  /** المستوى: 'due_soon' (قادم خلال 7 أيام) أو 'overdue' (متأخر). */
  @Column({ type: 'varchar', length: 10 }) level!: string;
  /** نوع البند وقت الإرسال (للعرض — لا يُستخدم في المطابقة). */
  @Column({ type: 'varchar', length: 30 }) kind!: string;
  /** المبلغ وقت الإرسال (جنيه) — لقطة لا تتغير. */
  @Column({ type: 'decimal', precision: 12, scale: 2 }) amount!: number;
  /** تاريخ الاستحقاق وقت الإرسال (YYYY-MM-DD — يوم وليس لحظة). */
  @Column({ type: 'varchar', length: 10, nullable: true }) dueDate?:
    string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** علامة توليد شهر لقاعدة متكررة — قيد فريد (قاعدة/شهر) يجعل
 *  التوليد لا يتكرر (idempotent) حتى مع ضغط الزر مرتين أو
 *  استدعاء نقطة النهاية مرتين: التوليد الثاني يرى العلامة
 *  فيتخطى القاعدة. costId هو المصروف الفعلي المولَّد (يبقى
 *  مصروفًا عاديًا في PlatformCost حتى لو مُسحت القاعدة). */
@Entity('recurring_expense_generations')
@Index('IDX_dbh_generations_cost', ['costId'])
@Unique(['ruleId', 'month'])
export class RecurringExpenseGeneration {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) ruleId!: string;
  /** شهر التوليد بصيغة YYYY-MM. */
  @Column({ type: 'varchar', length: 7 }) month!: string;
  /** المصروف الفعلي المولَّد (PlatformCost). */
  @Column({ type: 'uuid' }) costId!: string;
  @Column({ type: 'varchar', nullable: true }) generatedById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** تنبيه تذكير مصروف متكرر مرسَل (متابعة إشعارات المتكررة — قاعدة
 *  الإشعارات العامة Ahmed 2026-12-08 22:26: push + صف جرس لكل طرف
 *  معني). صف واحد لكل قاعدة وكل حالة وكل شهر استحقاق — القيد الفريد
 *  (ruleId + level + dueMonth) هو ما يمنع السبام: كل قاعدة تُنبَّه مرة
 *  واحدة بس لكل حالة؛ وانتقالها من «قادم» إلى «متأخر» حالة جديدة
 *  تُرسَل مرة واحدة أيضًا؛ واستحقاق الشهر التالي القريب شهر جديد
 *  فيُنبَّه عنه مرة واحدة أيضًا. المبلغ والتاريخ والبيان لقطة وقت
 *  الإرسال (لا تتحدث بعدها — القاعدة نفسها قد تُعدَّل أو تُمسح).
 *  ملاحظة دمج: كيان BudgetAlert (تنبيهات الميزانية) وReceivableAlert
 *  (تنبيهات المستحقات) مستقلان عن هذا الكيان تمامًا. */
@Entity('recurring_reminder_alerts')
@Index(['ruleId', 'level', 'dueMonth'], { unique: true })
@Index(['dueMonth'])
// FK-support index (fk-support-indexes.sql, chain 47).
@Index('IDX_dbh_recurring_reminder_category', ['categoryId'])
export class RecurringReminderAlert {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** القاعدة المتكررة (recurring_expense_rules.id). */
  @Column({ type: 'uuid' }) ruleId!: string;
  /** المستوى: 'due-soon' (قادم خلال 7 أيام) أو 'overdue' (متأخر). */
  @Column({ type: 'varchar', length: 10 }) level!: string;
  /** شهر الاستحقاق YYYY-MM (شهر dueDate) — يميز استحقاقات الشهور
   *  المتتالية لنفس القاعدة عن بعضها. */
  @Column({ type: 'varchar', length: 7 }) dueMonth!: string;
  /** فئة القاعدة وقت الإرسال (للعرض — لا تُستخدم في المطابقة). */
  @Column({ type: 'uuid', nullable: true }) categoryId?: string | null;
  /** بيان القاعدة وقت الإرسال (لقطة لا تتغير). */
  @Column({ type: 'varchar', nullable: true }) label?: string | null;
  /** المبلغ وقت الإرسال (جنيه) — لقطة لا تتغير. */
  @Column({ type: 'decimal', precision: 12, scale: 2 }) amount!: number;
  /** تاريخ الاستحقاق وقت الإرسال (YYYY-MM-DD — يوم وليس لحظة). */
  @Column({ type: 'varchar', length: 10, nullable: true }) dueDate?:
    string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** ميزانية شهرية لفئة مصروف (منسق ميزانية الشركة — شريحة 6،
 *  الميزانية التخطيطية، Ahmed 2026-12-08): مبلغ مخطط لفئة في شهر
 *  تقويمي (YYYY-MM) يحدده المالك أو حامل budget.manage. الفئة
 *  الواحدة لها ميزانية واحدة في الشهر — قيد فريد (categoryId,
 *  month)؛ والتعديل PATCH على الصف نفسه لا صفًا جديدًا. الفعلي
 *  لا يُخزَّن هنا أبدًا — يُحسب وقت التقرير من المصروفات الفعلية
 *  (PlatformCost) في نفس الشهر، فلا يمكن أن يختلفا. */
@Entity('budgets')
@Index(['categoryId', 'month'], { unique: true })
export class Budget {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** فئة المصروف (ExpenseCategory). */
  @Column({ type: 'uuid' }) categoryId!: string;
  /** الشهر التقويمي YYYY-MM (تقويم القاهرة). */
  @Column({ type: 'varchar', length: 7 }) month!: string;
  /** المبلغ المخطط (جنيه). */
  @Column({ type: 'decimal', precision: 12, scale: 2 }) amount!: number;
  /** مين اللي حدّد الميزانية (تلقائي — يتحدث مع كل تعديل). */
  @Column({ type: 'varchar', nullable: true }) setById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** تنبيه ميزانية مرسَل (منسق ميزانية الشركة — شريحة 8، الأخيرة،
 *  Ahmed 2026-12-08): صف واحد لكل عتبة تُرسَل مرة واحدة في الشهر
 *  لكل فئة — قيد فريد (categoryId, month, level). المستوى 'warning'
 *  = وصل 80% من الميزانية، و'over' = تجاوز 100%. النسبة والمخطط
 *  والفعلي لقطة وقت الإرسال (لا تُحدَّث بعدها — التاريخ وقتها هو
 *  الدليل)؛ أما حالة الفئة الحالية فتُحسب وقت القراءة من تقرير
 *  المقارنة. isRead حالة مشتركة يديرها حامل budget.manage من قسم
 *  «تنبيهات الميزانية» (إشعار الجرس الشخصي لكل مستلم له isRead
 *  الخاص به في جدول notifications نفسه). */
@Entity('budget_alerts')
@Index(['categoryId', 'month', 'level'], { unique: true })
@Index(['month'])
export class BudgetAlert {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** فئة المصروف (ExpenseCategory) — التنبيه دائمًا لفئة لها ميزانية. */
  @Column({ type: 'uuid' }) categoryId!: string;
  /** الشهر التقويمي YYYY-MM (تقويم القاهرة). */
  @Column({ type: 'varchar', length: 7 }) month!: string;
  /** المستوى: 'warning' (80%) أو 'over' (تجاوز 100%). */
  @Column({ type: 'varchar', length: 10 }) level!: string;
  /** نسبة الاستهلاك وقت الإرسال (فعلي/مخطط × 100) — لقطة لا تتغير. */
  @Column({ type: 'decimal', precision: 6, scale: 2, nullable: true })
  usedPercent?: number | null;
  /** المبلغ المخطط وقت الإرسال (جنيه) — لقطة. */
  @Column({ type: 'decimal', precision: 12, scale: 2 }) planned!: number;
  /** المصروف الفعلي وقت الإرسال (جنيه) — لقطة. */
  @Column({ type: 'decimal', precision: 12, scale: 2 }) actual!: number;
  /** قُرئ من قسم التنبيهات؟ (يديرها حامل budget.manage). */
  @Column({ type: 'boolean', default: false }) isRead!: boolean;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** النسخة الاحتياطية الكاملة (أحمد 2026-12-11) — صف لكل نسخة.
 *  المحتوى نفسه في platform_backup_chunks (قطع bytea)؛ هذا الصف
 *  بيانات وصفية فقط. قفل الإنشاء الواحد = فهرس فريد جزئي على
 *  status='running' وقيد الليلة الفريد الجزئي على nightly_date_cairo
 *  (running/ready فقط) — يُنشآن في هجرة platform-backup.sql ويُفرضان
 *  عند الإقلاع من BackupService.ensureSchema (نفس درس rls.ts: لا
 *  مشغّل هجرات في مسار الإقلاع). RLS تُفعَّل في الهجرة نفسها وعند
 *  الإقلاع عبر enforceRlsOnAllTables (deny policy لـanon/authenticated، بلا FORCE). */
@Entity('platform_backups')
// status/created name MUST match platform-backup.sql (fresh-DB
// creator); kind/nightly is the non-unique lookup index the SQL file
// lacked (its partial uniques UQ_platform_backups_* stay SQL-owned).
@Index('IDX_platform_backups_status_created', ['status', 'createdAt'])
@Index('IDX_platform_backups_kind_nightly', ['kind', 'nightlyDateCairo'])
export class PlatformBackup {
  @PrimaryGeneratedColumn('uuid') id!: string;
  /** 'manual' | 'nightly' | 'safety' (restore safety, adv3) */
  @Column({ type: 'varchar', length: 10 }) kind!: string;
  /** 'running' | 'ready' | 'local-only' | 'failed' */
  @Column({ type: 'varchar', length: 10, default: 'running' }) status!: string;
  /** تاريخ الليلة بتقويم القاهرة (لليلي فقط). */
  @Column({ type: 'date', nullable: true }) nightlyDateCairo?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) finishedAt?: Date | null;
  /** المالك/الممنوح لليدوي؛ null لليلي (الفاعل system في التدقيق). */
  @Column({ type: 'uuid', nullable: true }) createdBy?: string | null;
  @Column({ type: 'varchar' }) fileName!: string;
  @Column({ type: 'bigint', default: 0 }) sizeBytes!: string;
  @Column({ type: 'varchar', length: 64, nullable: true }) sha256?:
    string | null;
  @Column({ type: 'int', default: 1 }) formatVersion!: number;
  /** إصدار التطبيق وقت النسخ — إلزامي، غيابه يُفشل الإنشاء. */
  @Column({ type: 'varchar' }) appCommit!: string;
  @Column({ type: 'int', default: 0 }) tablesCount!: number;
  @Column({ type: 'bigint', default: 0 }) rowsTotal!: string;
  /** بيان النسخة (عدّ كل جدول وبصمته والمخطط) — بلا بيانات مستخدمين. */
  @Column({ type: 'jsonb', nullable: true }) manifest?: Record<
    string,
    unknown
  > | null;
  /** سبب فشل مختصر (بلا بيانات وبلا أسرار) + كود آلي في details التدقيق. */
  @Column({ type: 'varchar', nullable: true }) error?: string | null;
  @Column({ type: 'int', default: 1 }) attemptNo!: number;
  @Column({ type: 'timestamptz', nullable: true }) heartbeatAt?: Date | null;
  /** رمز تسييج مالك صف running — كل كتابة مشروطة به وبقاء running. */
  @Column({ type: 'uuid', nullable: true }) leaseToken?: string | null;
}

/** قطعة من ملف النسخة المضغوط النهائي (~1MB). حذف النسخة يحذف
 *  قطعها (FK ON DELETE CASCADE في الهجرة؛ الخدمة تحذف صراحة أيضًا). */
@Entity('platform_backup_chunks')
export class PlatformBackupChunk {
  @Column({ type: 'uuid', primary: true }) backupId!: string;
  @Column({ type: 'int', primary: true }) seq!: number;
  @Column({ type: 'bytea' }) data!: Buffer;
}

/** Continuous-session registry (2026-12-13): one row per signed-in
 *  device. The access JWT (10 min) carries `sid` = this id and the
 *  guard checks this row on EVERY request, so revoking a device (by
 *  the user, the admin, password change, account disable, or refresh
 *  reuse detection) kills its access token immediately. No raw IP/UA
 *  and no token material here — hashes/labels only. */
@Entity('auth_sessions')
@Index('IDX_auth_sessions_user', ['userId', 'revokedAt'])
@Index('IDX_auth_sessions_family', ['familyId'])
@Index('IDX_auth_sessions_expires', ['expiresAt'])
@Index('IDX_auth_sessions_revoked', ['revokedAt'])
export class AuthSession {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) userId!: string;
  /** Rotation family: all refresh tokens minted from one sign-in. */
  @Column({ type: 'uuid' }) familyId!: string;
  @Column({ type: 'varchar', default: 'web' }) client!: string;
  @Column({ type: 'varchar', nullable: true }) deviceLabel?: string | null;
  @Column({ type: 'varchar', nullable: true }) fingerprintHash?: string | null;
  @Column({ type: 'varchar', nullable: true }) ipHash?: string | null;
  /** Last password / step-up proof instant (step-up freshness). */
  @Column({ type: 'timestamptz', nullable: true }) authTimeAt?: Date | null;
  /** Risk flag: fingerprint changed on refresh — sensitive actions
   *  need step-up, ordinary use continues (no forced logout). */
  @Column({ default: false }) stepUpRequired!: boolean;
  @Column({ type: 'varchar', nullable: true }) riskReason?: string | null;
  @Column({ type: 'timestamptz' }) expiresAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) lastUsedAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) revokedAt?: Date | null;
  @Column({ type: 'varchar', nullable: true }) revokeReason?: string | null;
  /** Fix D: users.tokenVersion at mint. Guard + refresh require
   *  equality, so a session created by a login that raced a
   *  central revoke (snapshot missed its row, tv then bumped)
   *  can never refresh into the new version. Nullable only for
   *  pre-migration rows — the fix-D migration backfills from
   *  users; code always writes it. */
  @Column({ type: 'int', nullable: true }) tokenVersion?: number | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Fix D: DB-backed login-lockout counters — one row per hashed
 *  limiter key, so the 5/15-min budget is shared by every replica
 *  and survives restarts even with scale flags OFF (Redis limiter
 *  still takes over when SCALE_RATE_LIMIT_REDIS is on). Keys are
 *  sha256 hashes only: no phone/email/IP in cleartext. RLS is
 *  enabled in the creating migration (fix-d-session-revocation.sql)
 *  and re-asserted by the boot sweep. */
@Entity('auth_lockout_counters')
@Index('IDX_auth_lockout_window', ['windowStart'])
export class AuthLockoutCounter {
  @PrimaryColumn({ type: 'varchar', length: 64 }) keyHash!: string;
  @Column({ type: 'int', default: 0 }) count!: number;
  @Column({ type: 'timestamptz' }) windowStart!: Date;
  @Column({ type: 'int' }) windowMs!: number;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** One row per refresh-token generation. Single-use: rotation stamps
 *  usedAt atomically; presenting a used token after the concurrent-tab
 *  leeway is reuse (theft signal) and revokes the family. Only the
 *  SHA-256 hash is stored — a DB leak yields no usable token. */
@Entity('auth_refresh_tokens')
@Index('IDX_auth_refresh_hash', ['tokenHash'], { unique: true })
@Index('IDX_auth_refresh_session', ['sessionId', 'generation'])
@Index('IDX_auth_refresh_user', ['userId'])
@Index('IDX_auth_refresh_expires', ['expiresAt'])
// FK-support index for the replacedById self-FK
// (fk-support-indexes.sql, chain 47).
@Index('IDX_auth_refresh_replaced_by', ['replacedById'])
export class AuthRefreshToken {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) sessionId!: string;
  @Column({ type: 'uuid' }) familyId!: string;
  @Column({ type: 'uuid' }) userId!: string;
  @Column({ type: 'varchar', length: 64 }) tokenHash!: string;
  @Column({ type: 'int', default: 0 }) generation!: number;
  @Column({ type: 'timestamptz' }) expiresAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) usedAt?: Date | null;
  @Column({ type: 'uuid', nullable: true }) replacedById?: string | null;
  /** Grace (leeway) redemptions of this already-rotated token —
   *  capped (REFRESH_GRACE_MAX_REDEMPTIONS) so one token cannot fork
   *  into unlimited parallel live branches inside the leeway. */
  @Column({ type: 'int', default: 0 }) graceRedemptions!: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** OFF-02 (2026-12-14) — per-session logout-nonce registry: ONE row
 *  per token mint (hash only), so a second device's sign-in can no
 *  longer overwrite the first device's revocation nonce (the single
 *  users.logoutNonceHash slot did exactly that, and an offline
 *  logout from device-1 could never complete). POST
 *  /auth/logout-pending stamps revokedAt on exactly this row; the
 *  guards reject a token whose `lo` row is revoked/missing, so
 *  revocation is per-device and tokenVersion stays the all-device
 *  kill switch. FKs are FK_dbh_* in the convergent
 *  ultimate-db-hardening.sql (userId CASCADE, sessionId CASCADE;
 *  mirrors auth_sessions). Final merge
 *  (2026-12-14): auth_sessions is the PRIMARY registry and this
 *  table is absorbed into it via sessionId — completing a pending
 *  logout stamps this row AND revokes that auth session (refresh
 *  burned), so the cookie cannot resurrect the device. Rows with
 *  sessionId NULL are pre-merge mints (no sid to revoke).
 *  Retention (auth-extra P2-3): revoked rows pruned >7d; unrevoked
 *  rows pruned >24h except the latest per session (offline-logout
 *  completion) — access tokens live 10 minutes, so older rows can
 *  never be presented by a live token.
 *  Migration: offline-logout-nonce-registry.sql (RLS enabled in
 *  that same migration, no policies). */
@Entity('logout_nonces')
@Index('IDX_logout_nonces_hash', ['nonceHash'], { unique: true })
@Index('IDX_logout_nonces_user', ['userId', 'revokedAt'])
@Index('IDX_logout_nonces_session', ['sessionId', 'revokedAt'])
export class LogoutNonce {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) userId!: string;
  /** auth_sessions.id this nonce was minted for (sid-primary merge). */
  @Column({ type: 'uuid', nullable: true }) sessionId?: string | null;
  @Column({ type: 'varchar', length: 64 }) nonceHash!: string; // unique via IDX_logout_nonces_hash (migration-owned name; unique:true would drift as UQ_ constraint)
  @Column({ type: 'int', default: 0 }) tokenVersion!: number;
  @Column({ type: 'timestamptz', nullable: true }) revokedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Timed option toggles (Ahmed 2026-12-15 — enable / disable /
 *  enable-for-a-duration / disable-for-a-duration, auto-reverting;
 *  vendor options over his own employees scoped to his activity).
 *  One row per (optionKey, scope, scopeId); optionKey is a
 *  permission code, scope is global|vendor|user|employee
 *  (employee scopeId = '<vendorId>:<userId>'). Engine + hierarchy
 *  (global > vendor > employee/user, veto semantics) live in
 *  option-toggles.ts; enforcement in rbac.ts PermissionsGuard.
 *  New table: RLS enabled in its own migration
 *  (option-toggles.sql) per AGENTS.md, plus boot discovery. */
@Entity('option_toggles')
@Check(
  'CHK_option_toggles_scope',
  `"scope" IN ('global', 'vendor', 'user', 'employee')`,
)
@Index('IDX_option_toggles_key_scope', ['optionKey', 'scope', 'scopeId'], {
  unique: true,
})
@Index('IDX_option_toggles_vendor', ['vendorId'])
@Index('IDX_option_toggles_user', ['userId'])
export class OptionToggle {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar', length: 128 }) optionKey!: string;
  @Column({ type: 'varchar', length: 16 }) scope!:
    'global' | 'vendor' | 'user' | 'employee';
  /** '' for global, vendorId / userId / '<vendorId>:<userId>' —
   *  NOT NULL so the unique index really is one row per scope
   *  (Postgres unique indexes treat NULLs as distinct). */
  @Column({ type: 'varchar', length: 128, default: '' }) scopeId!: string;
  @Column({ type: 'uuid', nullable: true }) vendorId?: string | null;
  @Column({ type: 'uuid', nullable: true }) userId?: string | null;
  @Column({ type: 'boolean' }) enabled!: boolean;
  /** Value the scope reverts to at expiresAt; null = inherit. */
  @Column({ type: 'boolean', nullable: true }) revertTo?: boolean | null;
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  @Column({ type: 'uuid', nullable: true }) updatedBy?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** دفتر نقاط الولاء — أساس خادمي فقط، مخفي ومقفل افتراضيًا بقرار
 *  المالك (ADM-030): لا يظهر للعميل ولا يُحتسب ولا يُستبدل إلا بعد
 *  تفعيل المالك صراحة. append-only: كل حركة صف، والرصيد مجموع
 *  الحركات، والإلغاء حركة عكسية لا حذف. idempotencyKey يمنع التكرار. */
@Entity('points_ledger_entries')
@Index('IDX_points_ledger_user', ['userId', 'createdAt'])
@Unique('UQ_points_ledger_user_idempotency', ['userId', 'idempotencyKey'])
@Check(
  'points_ledger_entries_kind_check',
  `"kind" IN ('earn','redeem','reverse','expire','adjust')`,
)
@Check('points_ledger_entries_points_check', `"points" <> 0`)
export class PointsLedgerEntry {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column() userId!: string;
  /** earn | redeem | reverse | expire | adjust */
  @Column() kind!: string;
  /** موجب كسب، سالب استبدال/انتهاء — عدد صحيح غير صفر. */
  @Column({ type: 'int' }) points!: number;
  @Column({ type: 'varchar', nullable: true }) sourceType: string | null;
  @Column({ type: 'varchar', nullable: true }) sourceId: string | null;
  /** Unique per user (wallet-extra P2-7), not globally: one user's
   *  predictable key must never block another user's entry. */
  @Column() idempotencyKey!: string;
  @Column({ type: 'varchar', nullable: true }) note: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** صورة منتج مولّدة بالذكاء الاصطناعي معلّقة للموافقة (أحمد
 *  2026-12-15): لا تُنشر أبدًا إلا بموافقة صريحة من صاحب النشاط
 *  (أو ممنوح صلاحية التعديل)؛ قبلها لا تصل لأي قراءة عامة ولا
 *  تُكتب على المنتج. imageData data-URL للمعاينة فقط؛ عند الموافقة
 *  تُرفع لتخزين الصور ويُحفظ رابطها العام في publishedUrl.
 *  الجدول يُنشأ بهجرة ai-product-image-variants.sql مع RLS في
 *  نفس الملف. */
@Entity('ai_product_image_variants')
@Check(
  'CHK_ai_image_variant_state',
  `"state" IN ('generating', 'preview', 'approved', 'rejected', 'failed', 'expired')`,
)
@Index('IDX_ai_image_variants_vendor_state', ['vendorId', 'state'])
@Index('IDX_ai_image_variants_vendor_day', ['vendorId', 'dayKey'])
export class AiProductImageVariant {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) vendorId!: string;
  /** المنتج المقصود عند التعديل؛ null عند الإضافة قبل الحفظ. */
  @Column({ type: 'uuid', nullable: true }) productId?: string | null;
  @Column({ type: 'uuid' }) requestedBy!: string;
  @Column({ type: 'varchar', length: 16, default: 'preview' })
  state!:
    'generating' | 'preview' | 'approved' | 'rejected' | 'failed' | 'expired';
  @Column({ type: 'varchar', length: 32 }) provider!: string;
  @Column({ type: 'text' }) prompt!: string;
  /** data-URL المعاينة المعلّقة — لا تُعرض إلا لصاحب النشاط/فريقه.
   *  null أثناء الحجز (generating) وبعد الفشل/الانتهاء/الرفض حتى
   *  لا تحتفظ القاعدة بصور ميتة (P1-1/P1-11). */
  @Column({ type: 'text', nullable: true }) imageData?: string | null;
  /** انتهاء المعاينة المعلّقة (7 أيام) — بعدها expired بلا صورة. */
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  /** رابط التخزين العام بعد الموافقة والنشر فقط. */
  @Column({ type: 'varchar', nullable: true }) publishedUrl?: string | null;
  /** يوم القاهرة YYYY-MM-DD لحصة التوليد اليومية الدائمة. */
  @Column({ type: 'varchar', length: 10 }) dayKey!: string;
  @Column({ type: 'uuid', nullable: true }) decidedBy?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) decidedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** بوابة دفع بالبطاقة — أساس مقفل ومخفي (أحمد 2026-12-16).
 *  لا تظهر طريقة الدفع لأي حد ولا تعمل جلسة Checkout إلا بعد ما
 *  المالك نفسه يفعّلها وبعد توفر بوابة حقيقية وبياناتها في البيئة.
 *  الدفع hosted عند البوابة فقط: لا رقم بطاقة ولا CVV يصل للمنصة
 *  أو يتخزن فيها أبدًا. الجدولان بهجرة card-gateway-off.sql مع RLS. */
@Entity('card_gateway_checkout_sessions')
@Check(
  'CHK_card_gateway_session_status',
  `"status" IN ('created','pending','paid','failed','expired','cancelled','partially_refunded','refunded','disputed')`,
)
@Check('CHK_card_gateway_session_amount', `"amountMinor" > 0`)
@Index('IDX_card_gateway_session_user', ['userId', 'createdAt'])
@Index('IDX_card_gateway_session_reference', ['purpose', 'referenceId'])
@Unique('UQ_card_gateway_session_idempotency', ['userId', 'idempotencyKey'])
// Coverage-card P2-12: provider ids are unique PER PROVIDER.
@Unique('UQ_card_gateway_session_provider_session', [
  'provider',
  'providerSessionId',
])
export class CardGatewayCheckoutSession {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) userId!: string;
  /** order | booking | subscription | other — مرجع داخلي فقط. */
  @Column({ type: 'varchar', length: 32 }) purpose!: string;
  @Column({ type: 'varchar', length: 128 }) referenceId!: string;
  /** المبلغ بالقروش لتجنب أخطاء الكسور. */
  @Column({ type: 'int' }) amountMinor!: number;
  @Column({ type: 'varchar', length: 3, default: 'EGP' }) currency!: string;
  @Column({ type: 'varchar', length: 16, default: 'created' })
  status!:
    | 'created'
    | 'pending'
    | 'paid'
    | 'failed'
    | 'expired'
    | 'cancelled'
    | 'partially_refunded'
    | 'refunded'
    | 'disputed';
  @Column({ type: 'varchar', length: 64 }) provider!: string;
  @Column({ type: 'varchar', length: 191, nullable: true })
  providerSessionId?: string | null;
  @Column({ type: 'text', nullable: true }) hostedCheckoutUrl?: string | null;
  @Column({ type: 'varchar', length: 191 }) idempotencyKey!: string;
  @Column({ type: 'varchar', length: 64 }) requestHash!: string;
  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  metadata!: Record<string, string | number | boolean>;
  @Column({ type: 'timestamptz', nullable: true }) expiresAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) paidAt?: Date | null;
  /** مسترد فعليًا من البوابة (قروش) — لا يتجاوز المدفوع أبدًا. */
  @Column({ type: 'int', default: 0 }) refundedMinor!: number;
  /** مبلغ متنازع عليه chargeback مفتوح (قروش). */
  @Column({ type: 'int', default: 0 }) disputedMinor!: number;
  /** تسوية المعاملة الداخلية بعد تأكيد الـ webhook: pending|settled|exception */
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  settlementStatus!: string;
  @Column({ type: 'timestamptz', nullable: true }) settledAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** استرداد بطاقة عبر البوابة — جزئي أو كلي، بمفتاح منع تكرار،
 *  ولا يُعد منجزًا إلا بتأكيد webhook البوابة. بلا بيانات بطاقة. */
@Entity('card_gateway_refunds')
@Check(
  'CHK_card_gateway_refund_status',
  `"status" IN ('requested','pending','succeeded','failed')`,
)
@Check('CHK_card_gateway_refund_amount', `"amountMinor" > 0`)
@Unique('UQ_card_gateway_refund_idempotency', [
  'checkoutSessionId',
  'idempotencyKey',
])
@Unique('UQ_card_gateway_refund_provider_refund', [
  'provider',
  'providerRefundId',
])
@Index('IDX_card_gateway_refund_session', ['checkoutSessionId'])
export class CardGatewayRefund {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) checkoutSessionId!: string;
  @Column({ type: 'uuid' }) requestedBy!: string;
  @Column({ type: 'int' }) amountMinor!: number;
  @Column({ type: 'varchar', length: 3, default: 'EGP' }) currency!: string;
  @Column({ type: 'varchar', length: 16, default: 'requested' })
  status!: 'requested' | 'pending' | 'succeeded' | 'failed';
  @Column({ type: 'varchar', length: 64 }) provider!: string;
  @Column({ type: 'varchar', length: 191, nullable: true })
  providerRefundId?: string | null;
  @Column({ type: 'varchar', length: 191 }) idempotencyKey!: string;
  @Column({ type: 'varchar', length: 255, nullable: true }) reason?:
    string | null;
  @Column({ type: 'timestamptz', nullable: true }) succeededAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** نزاع chargeback من البوابة — سجل مستقل لا يتحول لاسترداد تلقائي. */
@Entity('card_gateway_disputes')
@Check(
  'CHK_card_gateway_dispute_status',
  `"status" IN ('open','won','lost','closed')`,
)
@Unique('UQ_card_gateway_dispute_provider', ['provider', 'providerDisputeId'])
@Index('IDX_card_gateway_dispute_session', ['checkoutSessionId'])
export class CardGatewayDispute {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) checkoutSessionId!: string;
  @Column({ type: 'varchar', length: 64 }) provider!: string;
  @Column({ type: 'varchar', length: 191 }) providerDisputeId!: string;
  @Column({ type: 'int' }) amountMinor!: number;
  @Column({ type: 'varchar', length: 3, default: 'EGP' }) currency!: string;
  @Column({ type: 'varchar', length: 16, default: 'open' })
  status!: 'open' | 'won' | 'lost' | 'closed';
  @Column({ type: 'varchar', length: 128, nullable: true }) reason?:
    string | null;
  @Column({ type: 'timestamptz', nullable: true }) evidenceDueAt?: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) decidedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** حدث Webhook من البوابة — dedupe دائم بمفتاح المزود+الحدث.
 *  لا نخزن جسم الحدث الخام ولا أي بيانات بطاقة؛ بصمة وحالة بس. */
@Entity('card_gateway_webhook_events')
@Check('CHK_card_gateway_webhook_status', `"status" IN ('processed','ignored')`)
@Unique('UQ_card_gateway_webhook_event', ['provider', 'providerEventId'])
@Index('IDX_card_gateway_webhook_session', ['checkoutSessionId'])
export class CardGatewayWebhookEvent {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar', length: 64 }) provider!: string;
  @Column({ type: 'varchar', length: 191 }) providerEventId!: string;
  @Column({ type: 'varchar', length: 64 }) eventType!: string;
  @Column({ type: 'uuid', nullable: true }) checkoutSessionId?: string | null;
  @Column({ type: 'varchar', length: 64 }) payloadHash!: string;
  @Column({ type: 'varchar', length: 16 }) status!: 'processed' | 'ignored';
  @Column({ type: 'varchar', length: 128, nullable: true }) reason?:
    string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** دورة حياة ترجمة المحتوى (قرار حسن وسيد 2026-12-17): حالة
 *  صريحة pending/completed/failed/stale لكل ترجمة، الأصل حرفيًا،
 *  لغة المصدر والهدف، بصمة نسخة الأصل، وقت المحاولة وسبب الفشل،
 *  وعلامة التعديل اليدوي من صاحب المحتوى. سياسة العرض الافتراضية
 *  `original`: الأصل مع توضيح لغته، ولا يُخفى المحتوى أبدًا
 *  (قاعدة الباشمهندس أحمد: الترجمة لازم تنجح، وآخر حل الأصل
 *  مع توضيح لغته).
 *  هجرة translation-lifecycle.sql مع RLS في نفس الملف. */
@Entity('content_translations')
@Check(
  'CHK_content_translation_status',
  `"status" IN ('pending','completed','failed','stale')`,
)
@Check(
  'CHK_content_translation_langs',
  `"sourceLang" IN ('ar','en') AND "targetLang" IN ('ar','en') AND "sourceLang" <> "targetLang"`,
)
@Unique('UQ_content_translation_field', [
  'entityTable',
  'entityId',
  'field',
  'targetLang',
])
@Index('IDX_content_translation_status', ['status', 'attemptAt'])
export class ContentTranslation {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'varchar', length: 128 }) entityTable!: string;
  @Column({ type: 'uuid', nullable: true }) entityId?: string | null;
  @Column({ type: 'varchar', length: 128 }) field!: string;
  @Column({ type: 'text' }) sourceText!: string;
  @Column({ type: 'varchar', length: 2 }) sourceLang!: 'ar' | 'en';
  @Column({ type: 'varchar', length: 2 }) targetLang!: 'ar' | 'en';
  @Column({ type: 'text', nullable: true }) translatedText?: string | null;
  @Column({ type: 'varchar', length: 64 }) sourceVersion!: string;
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: 'pending' | 'completed' | 'failed' | 'stale';
  @Column({ type: 'boolean', default: false }) manual!: boolean;
  @Column({ type: 'timestamptz' }) attemptAt!: Date;
  @Column({ type: 'varchar', length: 500, nullable: true }) failureReason?:
    string | null;
  @Column({ type: 'uuid', nullable: true }) reviewedBy?: string | null;
  @Column({ type: 'timestamptz', nullable: true }) reviewedAt?: Date | null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  dictVersion?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** قائمة انتظار عامة (P2-2، 2026-12-21): موعد ممتلئ (صالون/خدمة/
 *  مورد) يقبل انتظارًا، وعند تحرّر موعد مطابق يُشعَر أول منتظر.
 *  لا حجز/مال هنا — إشعار فقط، والأسبق يحجز أولًا. */
@Entity('booking_waitlist')
@Index(['vendorId', 'date', 'status'])
@Index(['userId', 'status'])
// adv6-sec P2-3 belt, widened by semantic-stage3 P1-1
// (2026-12-21): one waiting row per user+vendor+slot+resource+
// product+duration — the SAME duplicate definition joinBooking-
// Waitlist uses (ADV6 P2-22), so waiting on two doctors of one
// clinic at the same hour stays legal. Partial
// (status='waiting'); the sec-backup-adv6 migration creates it
// NULLS NOT DISTINCT (TypeORM cannot express that, so a
// synchronize-built index lets NULL-resource twins through and
// the per-user advisory lock + dup check carry those); declared
// here so synchronize-built DBs match on columns/unique/where.
@Index(
  'UQ_booking_waitlist_waiting_slot',
  [
    'userId',
    'vendorId',
    'date',
    'startTime',
    'resourceId',
    'productId',
    'durationMinutes',
  ],
  {
    unique: true,
    where: `"status" = 'waiting'`,
  },
)
export class BookingWaitlist {
  @PrimaryGeneratedColumn('uuid') id!: string;
  // adv6-backup P2-10: explicit length 255 everywhere so the
  // migration-built and synchronize-built schemas produce the
  // same backup column signature (name:type).
  @Column({ type: 'varchar', length: 255 }) userId!: string;
  @Column({ type: 'varchar', length: 255 }) vendorId!: string;
  @Column({ type: 'varchar', length: 255, nullable: true })
  resourceId?: string | null;
  @Column({ type: 'varchar', length: 255, nullable: true })
  productId?: string | null;
  @Column({ type: 'date' }) date!: string;
  @Column({ type: 'varchar', length: 255 }) startTime!: string;
  @Column({ type: 'int', default: 60 }) durationMinutes!: number;
  // ADV8 P2-X1: party size for a table wait (null for other types).
  @Column({ type: 'int', nullable: true }) guests?: number | null;
  @Column({ type: 'varchar', length: 255, default: 'waiting' }) status!:
    'waiting' | 'notified' | 'cancelled' | 'expired';
  @Column({ type: 'timestamptz', nullable: true }) notifiedAt?: Date | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

/** Coverage-service P1-8: recruiter attribution HISTORY. The
 *  commission report must credit the employee who recruited the
 *  vendor AT THE TIME of each order/booking, never whoever the
 *  vendor row points at today — reassigning a recruiter used to
 *  move the whole past between employees. One open row
 *  (effectiveTo IS NULL) per vendor mirrors
 *  vendors.recruitedByEmployeeId; closed rows are immutable
 *  history. RLS enabled in the creating migration
 *  (coverage-service-20261221.sql). */
@Entity('vendor_recruiter_history')
@Index(['vendorId', 'effectiveFrom'])
@Index(['employeeId'])
export class VendorRecruiterHistory {
  @PrimaryGeneratedColumn('uuid') id!: string;
  // Adv7-backup P2-3: uuid exactly as the creating migration
  // (coverage-service-20261221.sql) — varchar(255) here made a
  // synchronize-built DB's backup signature differ from a
  // migration-built DB's for the same table.
  @Column({ type: 'uuid' }) vendorId!: string;
  @Column({ type: 'uuid', nullable: true }) employeeId?: string | null;
  @Column({ type: 'timestamptz' }) effectiveFrom!: Date;
  @Column({ type: 'timestamptz', nullable: true }) effectiveTo?: Date | null;
  @Column({ type: 'uuid', nullable: true }) createdById?: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}

/** Coverage-service P1-13: scheduler leader fencing tokens — a
 *  monotonically increasing token per lock name, bumped on every
 *  acquisition, so a holder whose connection died mid-run can be
 *  recognised as stale by any consumer that records the token.
 *  RLS enabled in the creating migration. */
@Entity('scheduler_fencing_tokens')
export class SchedulerFencingToken {
  // Adv7-backup P2-3: explicit varchar(255); the migration's
  // unbounded varchar vs synchronize varchar(255) split is
  // covered by restore type-widening/value checks both ways.
  @PrimaryColumn({ type: 'varchar', length: 255 }) name!: string;
  @Column({ type: 'bigint', default: 0 }) token!: string;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

export const ALL_ENTITIES = [
  User,
  OtpCode,
  PhoneClaim,
  Category,
  Vendor,
  Product,
  Address,
  Order,
  OrderItem,
  OrderStatusHistory,
  OrderMessage,
  BookableResource,
  Booking,
  Courier,
  Delivery,
  DeliveryCompany,
  DeliveryCompanyRateHistory,
  DeliveryCompanyPayment,
  SubscriptionPlan,
  Subscription,
  SubscriptionPayment,
  PlanPriceHistory,
  VendorTermsHistory,
  SubscriptionPaymentReceipt,
  CommissionStatement,
  DeliveryFee,
  DeliveryFeeMatrix,
  Notification,
  RoleEntity,
  AuditLog,
  AppConfig,
  VendorVerification,
  VerificationDocument,
  VendorViolation,
  SupportTicket,
  TicketReply,
  TicketInternalNote,
  VendorTeamMember,
  VendorTeamInvitation,
  CompanyTask,
  AdCampaign,
  AdPayment,
  NewsItem,
  Report,
  Department,
  Employee,
  EmployeeActivity,
  PaymentConfirmation,
  EmployeeCommissionRate,
  EmployeeCommissionPayment,
  Job,
  JobApplication,
  JobApplicationAttempt,
  SeekerProfile,
  PaymentReceipt,
  PaymentReferenceClaim,
  Coupon,
  RefundRequest,
  WalletLedgerEntry,
  HallPricing,
  ViewingHours,
  ViewingRequest,
  ServiceRequest,
  Banner,
  Settlement,
  SettlementLine,
  Review,
  PushSubscription,
  Favorite,
  StockWatcher,
  ServiceRequestQuote,
  PlatformCost,
  RecurringOrder,
  RecurringOrderDraft,
  ExpenseCategory,
  PartialOffer,
  ReceivableAlert,
  Budget,
  RecurringExpenseRule,
  RecurringExpenseGeneration,
  RecurringReminderAlert,
  BudgetAlert,
  PlatformBackup,
  PlatformBackupChunk,
  AuthSession,
  AuthRefreshToken,
  LogoutNonce,
  AuthLockoutCounter,
  OptionToggle,
  PointsLedgerEntry,
  AiProductImageVariant,
  CardGatewayCheckoutSession,
  CardGatewayWebhookEvent,
  CardGatewayRefund,
  CardGatewayDispute,
  ContentTranslation,
  BookingWaitlist,
  VendorRecruiterHistory,
  SchedulerFencingToken,
];
