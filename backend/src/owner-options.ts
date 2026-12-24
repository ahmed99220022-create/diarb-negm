// Owner feature options registry (Ahmed 2026-12-15): every platform
// option must be something the owner can enable, disable, enable for
// a duration, or disable for a duration — from one place, enforced
// server-side, with automatic revert when the duration ends.
//
// Model per option (stored in app_config key `owner_options`, no new
// table): { baseEnabled, override: { enabled, startsAt, endsAt } | null,
// updatedBy, updatedAt }. Effective state = the override while
// startsAt <= now < endsAt, otherwise baseEnabled. Expiry/revert is
// therefore automatic and lazy (time comparison on every read) — no
// cron, no missed job can leave an option stuck. A permanent
// enable/disable sets baseEnabled and clears any override.
//
// Safe defaults: every default below equals today's behaviour, so an
// absent/corrupt stored row changes nothing (fail-open to the status
// quo, never fail-closed into a broken platform — and never
// fail-open past an explicit owner disable: a stored entry is always
// honoured). Money safety: payment-method options gate only NEW
// orders/bookings choosing that method; refunds, settlements,
// confirmations of existing orders and wallet balances are never
// gated. Idempotent replays of an existing order/booking are never
// gated either (callers check after their replay check).
import { ForbiddenException } from '@nestjs/common';
import { AppConfig, AuditLog } from './entities';

export const OWNER_OPTIONS_KEY = 'owner_options';

export interface OwnerOptionDef {
  key: string;
  labelAr: string;
  descriptionAr: string;
  groupAr: string;
  defaultEnabled: boolean;
  /** Effective state is ANDed with these options' effective states. */
  dependsOn: string[];
  /** Safe to expose the effective state in GET /public-settings. */
  public: boolean;
  /** Arabic message shown to users while effectively disabled. */
  disabledMessageAr: string;
}

export const OWNER_OPTION_DEFS: OwnerOptionDef[] = [
  {
    key: 'orders_new',
    labelAr: 'استقبال طلبات جديدة',
    descriptionAr:
      'إيقافه يمنع إنشاء طلبات شراء جديدة من كل الأنشطة (الطلبات الحالية تكمل عادي).',
    groupAr: 'الطلبات والحجوزات',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'استقبال الطلبات الجديدة واقف دلوقتي من إدارة المنصة — جرّب بعد شوية',
  },
  {
    key: 'open_requests',
    labelAr: '«اطلب أي حاجة»',
    descriptionAr: 'الطلبات المفتوحة اللي بيبعتها العميل لأي محل.',
    groupAr: 'الطلبات والحجوزات',
    defaultEnabled: true,
    dependsOn: ['orders_new'],
    public: true,
    disabledMessageAr: 'خدمة «اطلب أي حاجة» واقفة دلوقتي من إدارة المنصة',
  },
  {
    key: 'bookings_new',
    labelAr: 'حجوزات جديدة',
    descriptionAr: 'حجز الملاعب والدكاترة والقاعات والطاولات.',
    groupAr: 'الطلبات والحجوزات',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'الحجوزات الجديدة واقفة دلوقتي من إدارة المنصة — جرّب بعد شوية',
  },
  {
    key: 'pay_cash',
    labelAr: 'الدفع كاش (طلبات وحجوزات جديدة)',
    descriptionAr:
      'الكاش عند الاستلام/في المكان للطلبات والحجوزات الجديدة بس — لا يمس أي فلوس أو استرداد قائم.',
    groupAr: 'طرق الدفع للطلبات الجديدة',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'الدفع كاش واقف دلوقتي من إدارة المنصة — اختر طريقة دفع تانية',
  },
  {
    key: 'pay_wallet',
    labelAr: 'الدفع بالمحفظة (طلبات وحجوزات جديدة)',
    descriptionAr: 'فودافون/اتصالات/أورنج كاش للطلبات والحجوزات الجديدة بس.',
    groupAr: 'طرق الدفع للطلبات الجديدة',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'الدفع بالمحفظة واقف دلوقتي من إدارة المنصة — اختر طريقة دفع تانية',
  },
  {
    key: 'pay_instapay',
    labelAr: 'الدفع إنستاباي (طلبات وحجوزات جديدة)',
    descriptionAr: 'إنستاباي للطلبات والحجوزات الجديدة بس.',
    groupAr: 'طرق الدفع للطلبات الجديدة',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'الدفع إنستاباي واقف دلوقتي من إدارة المنصة — اختر طريقة دفع تانية',
  },
  {
    key: 'pay_bank',
    labelAr: 'الدفع بالحساب البنكي (طلبات وحجوزات جديدة)',
    descriptionAr: 'التحويل البنكي للطلبات والحجوزات الجديدة بس.',
    groupAr: 'طرق الدفع للطلبات الجديدة',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'الدفع بالحساب البنكي واقف دلوقتي من إدارة المنصة — اختر طريقة دفع تانية',
  },
  {
    key: 'ads_new',
    labelAr: 'إعلانات جديدة',
    descriptionAr: 'نشر إعلانات/إعلانات مبوبة جديدة (الحالية تفضل ظاهرة).',
    groupAr: 'المحتوى والمجتمع',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr: 'نشر إعلانات جديدة واقف دلوقتي من إدارة المنصة',
  },
  {
    key: 'reviews_new',
    labelAr: 'تقييمات جديدة',
    descriptionAr: 'إرسال تقييمات جديدة للأنشطة والمناديب.',
    groupAr: 'المحتوى والمجتمع',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr: 'التقييمات واقفة دلوقتي من إدارة المنصة',
  },
  {
    key: 'news_section',
    labelAr: 'قسم الأخبار',
    descriptionAr:
      'ظهور قسم الأخبار للزوار (نفس مفتاح ظهور الأخبار القديم — ده مكانه الموحّد).',
    groupAr: 'المحتوى والمجتمع',
    defaultEnabled: false,
    dependsOn: [],
    public: true,
    disabledMessageAr: 'قسم الأخبار مش متاح دلوقتي',
  },
  {
    key: 'registration_new',
    labelAr: 'تسجيل حسابات جديدة',
    descriptionAr:
      'إنشاء حسابات عملاء جديدة (تسجيل الدخول للحسابات الحالية شغال دايمًا).',
    groupAr: 'الحسابات',
    defaultEnabled: true,
    dependsOn: [],
    public: true,
    disabledMessageAr:
      'تسجيل حسابات جديدة واقف دلوقتي من إدارة المنصة — جرّب بعد شوية',
  },
];

export const OWNER_OPTION_BY_KEY = new Map(
  OWNER_OPTION_DEFS.map((d) => [d.key, d]),
);

/** Payment-method string (orders/bookings) -> governing option key. */
export const PAYMENT_METHOD_OPTION: Record<string, string> = {
  cash_on_delivery: 'pay_cash',
  cash_on_site: 'pay_cash',
  vodafone_cash: 'pay_wallet',
  etisalat_cash: 'pay_wallet',
  orange_cash: 'pay_wallet',
  instapay: 'pay_instapay',
  bank_transfer: 'pay_bank',
};

export interface OwnerOptionOverride {
  enabled: boolean;
  startsAt: string;
  endsAt: string;
}
export interface OwnerOptionState {
  baseEnabled: boolean;
  override: OwnerOptionOverride | null;
  updatedBy?: string | null;
  updatedAt?: string | null;
}
export type OwnerOptionsStore = Record<string, OwnerOptionState>;

/** Parse the stored app_config value defensively: anything malformed
 *  is dropped per-option (that option falls back to its safe
 *  default), never a crash and never a platform-wide reset. */
export function parseOwnerOptionsStore(value: unknown): OwnerOptionsStore {
  const out: OwnerOptionsStore = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const opts = (value as Record<string, unknown>).options;
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return out;
  for (const [key, raw] of Object.entries(opts as Record<string, unknown>)) {
    if (!OWNER_OPTION_BY_KEY.has(key)) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.baseEnabled !== 'boolean') continue;
    let override: OwnerOptionOverride | null = null;
    const ov = r.override as Record<string, unknown> | null | undefined;
    if (
      ov &&
      typeof ov === 'object' &&
      typeof ov.enabled === 'boolean' &&
      typeof ov.startsAt === 'string' &&
      typeof ov.endsAt === 'string' &&
      Number.isFinite(Date.parse(ov.startsAt)) &&
      Number.isFinite(Date.parse(ov.endsAt)) &&
      Date.parse(ov.endsAt) > Date.parse(ov.startsAt)
    ) {
      override = {
        enabled: ov.enabled,
        startsAt: ov.startsAt,
        endsAt: ov.endsAt,
      };
    }
    out[key] = {
      baseEnabled: r.baseEnabled,
      override,
      updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    };
  }
  return out;
}

export interface EffectiveOption {
  key: string;
  /** Own state ignoring dependencies. */
  ownEnabled: boolean;
  /** Own state ANDed with dependencies — what enforcement uses. */
  enabled: boolean;
  source: 'default' | 'base' | 'override' | 'dependency';
  blockedBy: string[];
  overrideActive: boolean;
  overrideUpcoming: boolean;
}

export function effectiveOption(
  key: string,
  store: OwnerOptionsStore,
  now: Date = new Date(),
  seen: Set<string> = new Set(),
): EffectiveOption {
  const def = OWNER_OPTION_BY_KEY.get(key);
  if (!def) throw new Error(`unknown owner option: ${key}`);
  const st = store[key];
  let own = def.defaultEnabled;
  let source: EffectiveOption['source'] = 'default';
  let overrideActive = false;
  let overrideUpcoming = false;
  if (st) {
    own = st.baseEnabled;
    source = 'base';
    if (st.override) {
      const t = now.getTime();
      if (
        t >= Date.parse(st.override.startsAt) &&
        t < Date.parse(st.override.endsAt)
      ) {
        own = st.override.enabled;
        source = 'override';
        overrideActive = true;
      } else if (t < Date.parse(st.override.startsAt)) {
        overrideUpcoming = true;
      }
      // Expired override: silently reverts to baseEnabled (by design).
    }
  }
  const blockedBy: string[] = [];
  if (own && !seen.has(key)) {
    seen.add(key);
    for (const dep of def.dependsOn) {
      if (!effectiveOption(dep, store, now, seen).enabled) blockedBy.push(dep);
    }
  }
  const enabled = own && blockedBy.length === 0;
  if (own && !enabled) source = 'dependency';
  return {
    key,
    ownEnabled: own,
    enabled,
    source,
    blockedBy,
    overrideActive,
    overrideUpcoming,
  };
}

export function effectiveOwnerOptions(
  store: OwnerOptionsStore,
  now: Date = new Date(),
): Record<string, EffectiveOption> {
  const out: Record<string, EffectiveOption> = {};
  for (const def of OWNER_OPTION_DEFS)
    out[def.key] = effectiveOption(def.key, store, now);
  return out;
}

/** Minimal repo shape so any module can enforce with the AppConfig
 *  repository (or DataSource repository) it already has. */
export interface OwnerOptionsConfigRepo {
  findOne(opts: { where: { key: string } }): Promise<{ value: unknown } | null>;
}

export async function loadOwnerOptionsStore(
  repo: OwnerOptionsConfigRepo | null | undefined,
): Promise<OwnerOptionsStore> {
  if (!repo) return {};
  try {
    const row = await repo.findOne({ where: { key: OWNER_OPTIONS_KEY } });
    return parseOwnerOptionsStore(row?.value);
  } catch {
    // A config-read failure must not take ordering down with it:
    // defaults equal today's behaviour. (An explicit owner disable
    // is in the row; if the DB itself is down nothing works anyway.)
    return {};
  }
}

/** Effective news-section visibility (adv5-sections P2-1): the
 *  registry (incl. timed overrides) when the owner ever wrote it,
 *  else the legacy news_visible key — the same truth GET /news and
 *  public-settings enforce, so public catalog reads (categories /
 *  vendor cards) cannot diverge from it during a timed toggle. */
export async function newsSectionEffectivelyVisible(
  repo: OwnerOptionsConfigRepo | null | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  // D24-02/03: a present-but-malformed registry row (non-object
  // value, non-object options, or a malformed news_section entry)
  // must hide, never fall through to legacy news_visible=true.
  // Only an absent row/value (or a valid store that never wrote
  // news_section) keeps the legacy fall-through.
  if (repo) {
    try {
      const rawRow = await repo.findOne({ where: { key: OWNER_OPTIONS_KEY } });
      const rawValue: unknown = rawRow?.value;
      if (rawValue != null) {
        if (typeof rawValue !== 'object' || Array.isArray(rawValue))
          return false;
        const rawOpts = (rawValue as { options?: unknown }).options;
        if (rawOpts != null) {
          if (typeof rawOpts !== 'object' || Array.isArray(rawOpts))
            return false;
          if ('news_section' in rawOpts) {
            const entry = (rawOpts as Record<string, unknown>).news_section;
            if (
              !entry ||
              typeof entry !== 'object' ||
              Array.isArray(entry) ||
              typeof (entry as { baseEnabled?: unknown }).baseEnabled !==
                'boolean'
            )
              return false;
          }
        }
      }
    } catch {
      return false;
    }
  }
  const store = await loadOwnerOptionsStore(repo);
  if (store.news_section)
    return effectiveOption('news_section', store, now).enabled;
  if (!repo) return false;
  try {
    const row = await repo.findOne({ where: { key: 'news_visible' } });
    return (row?.value as { visible?: unknown } | undefined)?.visible === true;
  } catch {
    return false;
  }
}

export async function isOwnerOptionEnabled(
  repo: OwnerOptionsConfigRepo | null | undefined,
  key: string,
  now: Date = new Date(),
): Promise<boolean> {
  return effectiveOption(key, await loadOwnerOptionsStore(repo), now).enabled;
}

/** Server-side gate: 403 Arabic while the option is effectively off. */
export async function assertOwnerOptionEnabled(
  repo: OwnerOptionsConfigRepo | null | undefined,
  key: string,
  now: Date = new Date(),
): Promise<void> {
  const eff = effectiveOption(key, await loadOwnerOptionsStore(repo), now);
  if (!eff.enabled) {
    const def = OWNER_OPTION_BY_KEY.get(key)!;
    throw new ForbiddenException({
      code: 'OWNER_OPTION_DISABLED',
      option: key,
      message: def.disabledMessageAr,
    });
  }
}

/** Payment-method gate for NEW orders/bookings only. Unknown methods
 *  are left to the existing supported-method validation. */
export async function assertPaymentMethodOptionEnabled(
  repo: OwnerOptionsConfigRepo | null | undefined,
  paymentMethod: string | null | undefined,
  now: Date = new Date(),
): Promise<void> {
  if (!paymentMethod) return;
  const key = PAYMENT_METHOD_OPTION[paymentMethod];
  if (key) await assertOwnerOptionEnabled(repo, key, now);
}

export interface OwnerOptionUpdateInput {
  /** Permanent state (clears override) when mode='permanent';
   *  override state when mode='timed'. */
  enabled: boolean;
  mode: 'permanent' | 'timed' | 'clear_override';
  startsAt?: string | null;
  endsAt?: string | null;
  durationMinutes?: number | null;
}

export const MAX_OVERRIDE_MINUTES = 366 * 24 * 60; // ~1 year sanity cap

/** Validate + apply one update to a store copy. Throws Error with an
 *  Arabic message on bad input (service maps it to 400). */
export function applyOwnerOptionUpdate(
  store: OwnerOptionsStore,
  key: string,
  input: OwnerOptionUpdateInput,
  actorId: string,
  now: Date = new Date(),
): {
  store: OwnerOptionsStore;
  before: OwnerOptionState | null;
  after: OwnerOptionState;
} {
  const def = OWNER_OPTION_BY_KEY.get(key);
  if (!def) throw new Error('خيار غير معروف');
  if (typeof input?.enabled !== 'boolean' && input?.mode !== 'clear_override') {
    throw new Error('حدّد الحالة: تشغيل أو إيقاف');
  }
  const before = store[key] ? { ...store[key] } : null;
  const current: OwnerOptionState = before
    ? { baseEnabled: before.baseEnabled, override: before.override }
    : { baseEnabled: def.defaultEnabled, override: null };
  let after: OwnerOptionState;
  if (input.mode === 'permanent') {
    after = { baseEnabled: input.enabled, override: null };
  } else if (input.mode === 'clear_override') {
    after = { baseEnabled: current.baseEnabled, override: null };
  } else if (input.mode === 'timed') {
    const startsAt = input.startsAt ? new Date(input.startsAt) : now;
    if (!Number.isFinite(startsAt.getTime()))
      throw new Error('وقت البداية غير صحيح');
    let endsAt: Date;
    if (input.endsAt) {
      endsAt = new Date(input.endsAt);
      if (!Number.isFinite(endsAt.getTime()))
        throw new Error('وقت النهاية غير صحيح');
    } else if (
      typeof input.durationMinutes === 'number' &&
      Number.isFinite(input.durationMinutes)
    ) {
      if (
        !Number.isInteger(input.durationMinutes) ||
        input.durationMinutes < 1 ||
        input.durationMinutes > MAX_OVERRIDE_MINUTES
      ) {
        throw new Error('المدة لازم تكون من دقيقة لحد سنة');
      }
      endsAt = new Date(startsAt.getTime() + input.durationMinutes * 60000);
    } else {
      throw new Error('حدّد مدة أو وقت نهاية');
    }
    if (endsAt.getTime() <= startsAt.getTime())
      throw new Error('وقت النهاية لازم يكون بعد وقت البداية');
    if (endsAt.getTime() - startsAt.getTime() > MAX_OVERRIDE_MINUTES * 60000) {
      throw new Error('المدة أقصاها سنة');
    }
    // Verify 2026-12-15: a window already over (or starting well in
    // the past) was silently stored as a no-op — the owner believed
    // he had paused/enabled something that never took effect. And a
    // start years ahead dodged the ~1-year cap in spirit. Reject
    // both; 5 minutes of clock-skew tolerance on the start.
    if (endsAt.getTime() <= now.getTime())
      throw new Error('وقت النهاية عدّى خلاص — اختر مدة لسه جاية');
    if (startsAt.getTime() < now.getTime() - 5 * 60000)
      throw new Error('وقت البداية في الماضي — اختر وقت لسه جاي');
    if (startsAt.getTime() > now.getTime() + MAX_OVERRIDE_MINUTES * 60000) {
      throw new Error('وقت البداية أقصاه سنة من دلوقتي');
    }
    after = {
      baseEnabled: current.baseEnabled,
      override: {
        enabled: input.enabled,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      },
    };
  } else {
    throw new Error('نوع التعديل غير معروف');
  }
  after.updatedBy = actorId;
  after.updatedAt = now.toISOString();
  return { store: { ...store, [key]: after }, before, after };
}

/** Legacy news toggle paths (POST /admin/config news_visible, news
 *  category isActive) are permanent toggles: keep the registry's
 *  news_section base in step so the two can never diverge. */
export async function syncNewsSectionBase(
  repo: {
    findOne(opts: { where: { key: string } }): Promise<AppConfig | null>;
    save(row: AppConfig): Promise<AppConfig>;
    create(partial: Partial<AppConfig>): AppConfig;
    manager?: {
      save(entity: typeof AuditLog, row: Partial<AuditLog>): Promise<AuditLog>;
    };
  },
  visible: boolean,
  actorId: string | null,
): Promise<void> {
  const row = await repo.findOne({ where: { key: OWNER_OPTIONS_KEY } });
  const store = parseOwnerOptionsStore(row?.value);
  const before = store.news_section ? { ...store.news_section } : null;
  store.news_section = {
    baseEnabled: visible,
    override: null,
    updatedBy: actorId,
    updatedAt: new Date().toISOString(),
  };
  const value = { options: store };
  if (row) {
    row.value = value;
    await repo.save(row);
  } else
    await repo.save(
      repo.create({
        key: OWNER_OPTIONS_KEY,
        value,
        description:
          'Owner feature options registry (on/off + timed overrides)',
      }),
    );
  // Verify 2026-12-15 (audit completeness): the legacy news paths
  // also write the registry (and clear any timed override) — that
  // write must leave the same owner_option.updated trail as the
  // registry endpoint, with before/after. Real TypeORM repos carry
  // a manager; bare unit mocks without one skip the audit row.
  if (repo.manager?.save) {
    await repo.manager.save(AuditLog, {
      actorId: actorId ?? undefined,
      action: 'owner_option.updated',
      resourceType: 'owner_option',
      resourceId: 'news_section',
      resourceName: OWNER_OPTION_BY_KEY.get('news_section')!.labelAr,
      details: {
        mode: 'permanent',
        source: 'legacy_news_toggle',
        before,
        after: store.news_section,
        effectiveAfter: visible,
      },
    });
  }
}
