// Phase8-A (Ahmed 2026-12-15): financial reports must filter by
// time/date, vendor name, activity, customer, courier and company.
// Pure resolution helpers — the admin report service feeds them the
// already-loaded vendor/user/courier/company rows and intersects
// every supplied filter (a supplied filter that matches nothing
// matches NOTHING, never "no restriction").
export interface ReportFilterOpts {
  category?: string;
  vendorId?: string;
  ownerId?: string;
  from?: string;
  to?: string;
  /** Owner-person name search (also matches the activity name, so a
   *  search by the name the owner reads on screen still hits). */
  vendorName?: string;
  /** Activity (business) name search, or an exact vendor/activity id. */
  activity?: string;
  activityId?: string;
  customerId?: string;
  customerName?: string;
  /** Courier row id OR the courier's user id, or name search. */
  courierId?: string;
  courierName?: string;
  /** Delivery company id, name search, or «حر»/freelance. */
  companyId?: string;
  companyName?: string;
  company?: string;
  /** Cairo clock-time window HH:MM (creation time), inclusive. */
  timeFrom?: string;
  timeTo?: string;
  __scopeVendorId?: string;
}

/** Every scalar report-filter query field. A repeated param
 *  (`?vendorId=a&vendorId=b`) or bracket param (`?vendorId[]=a`)
 *  reaches the service as an array/object — every `.trim()` below
 *  then threw TypeError = 500 on a trivial input (adv-extra P2-3).
 *  Callers validate with this first and answer an Arabic 400. */
export const REPORT_FILTER_FIELDS = [
  'category',
  'vendorId',
  'ownerId',
  'from',
  'to',
  'vendorName',
  'activity',
  'activityId',
  'customerId',
  'customerName',
  'courierId',
  'courierName',
  'companyId',
  'companyName',
  'company',
  'timeFrom',
  'timeTo',
] as const;

export function assertScalarReportFilters(
  opts: ReportFilterOpts | null | undefined,
): void {
  if (!opts || typeof opts !== 'object') return;
  for (const field of REPORT_FILTER_FIELDS) {
    const v = (opts as Record<string, unknown>)[field];
    if (v !== undefined && v !== null && typeof v !== 'string')
      throw new Error(`INVALID_REPORT_FILTER_PARAM:${field}`);
  }
}

// Arabic-insensitive folding for owner name search (priorities
// audit 2026-12-15): «احمد» must find «أحمد», «صيدليه» finds
// «صيدلية», «موسى»/«موسي» and diacritics/tatweel never hide a row.
// Folding is search-only — stored/displayed names are untouched.
export const normName = (s: unknown): string =>
  (typeof s === 'string' || typeof s === 'number' || typeof s === 'bigint'
    ? String(s)
    : ''
  )
    .trim()
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // harakat / superscript alef
    .replace(/ـ/g, '') // tatweel
    .replace(/[إأآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ');

export const nameMatches = (haystack: unknown, needle: string): boolean => {
  const n = normName(needle);
  return !!n && normName(haystack).includes(n);
};

/** Validate HH:MM (24h). Returns the normalised value or null. */
export function parseClockTime(raw: string | undefined): string | null {
  if (raw != null && typeof raw !== 'string')
    throw new Error('INVALID_REPORT_FILTER_PARAM:time');
  if (raw == null || String(raw).trim() === '') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(
    String(raw).trim(),
  );
  if (!m) throw new Error('INVALID_CLOCK_TIME');
  // adv5 admin P2-6: seconds were silently dropped, so 10:00:45
  // filtered from 10:00:00. The one definition is whole minutes,
  // inclusive both ends — non-zero seconds are a 400, :00 is fine.
  if (m[3] && m[3] !== '00') throw new Error('INVALID_CLOCK_TIME');
  return `${m[1]}:${m[2]}`;
}

export interface ResolvedReportFilters {
  /** Vendor/activity id allow-list from vendorName/activity (null = inactive). */
  vendorNameIds: Set<string> | null;
  customerIds: string[] | null;
  courierIds: string[] | null;
  /** Real delivery-company ids matched by companyId/companyName
   *  (null = no company filter; «حر» matches no company row). */
  companyIds: Set<string> | null;
  courierFilterActive: boolean;
  companyFilterActive: boolean;
  timeFrom: string | null;
  timeTo: string | null;
  /** Any of customer/courier/company/time active (suppresses zero rows). */
  narrowActive: boolean;
}

type VendorRow = {
  id: string;
  ownerId: string;
  categoryId?: string | null;
  nameAr?: string | null;
  nameEn?: string | null;
};
type CategoryRow = { id: string; slug?: string | null; nameAr?: string | null };
type UserRow = { id: string; fullName?: string | null };
type CourierRow = {
  id: string;
  userId: string;
  company?: string | null;
  companyId?: string | null;
};
type CompanyRow = { id: string; name?: string | null };

const intersect = (a: Set<string> | null, b: Set<string>): Set<string> =>
  a ? new Set([...a].filter((x) => b.has(x))) : b;

/** Fix round 15 (R-16) — resolve a `category` filter value to a category
 *  id. Accepts, in order: the id itself, the canonical slug
 *  (`sports`, `pharmacies`, `restaurants`, … — what the UI sends), the
 *  Arabic name (`الملاعب والرياضة`), a singular/plural variant
 *  (`pharmacy` → `pharmacies`, `foods` → `food`), and the frontend's
 *  local keys, which `localToSlug()` passes through unchanged
 *  (`food` → restaurants, `grocery` → supermarkets, `gov` →
 *  government, `classified` → classifieds). Returns null for an empty
 *  or unresolvable value (the caller then matches nothing).
 *  RC fix 2026-12-17: this used to live only in AdminService while
 *  resolveReportFilters (A2-06) re-implemented a narrower id/slug/name
 *  match — `category=pharmacy`/`food` resolved in the admin context
 *  but the narrow filter then intersected with the empty set, so the
 *  report returned zero rows (Python R15). One shared resolver now. */
export function resolveCategoryId(
  raw: string | undefined,
  cats: CategoryRow[],
): string | null {
  if (raw != null && typeof raw !== 'string')
    throw new Error('INVALID_REPORT_FILTER_PARAM:category');
  if (!raw) return null;
  const v = raw.trim();
  if (!v) return null;
  const byId = cats.find((c) => c.id === v);
  if (byId) return byId.id;
  const lower = v.toLowerCase();
  const bySlug = cats.find((c) => (c.slug ?? '').toLowerCase() === lower);
  if (bySlug) return bySlug.id;
  const byName = cats.find((c) => (c.nameAr ?? '').trim() === v);
  if (byName) return byName.id;
  // Frontend local keys (see R14-FRONTEND-PATCH-SPEC-C: slugToLocal /
  // LOCAL_TO_SLUG) that reach the report endpoints unchanged.
  const aliases: Record<string, string> = {
    food: 'restaurants',
    grocery: 'supermarkets',
    gov: 'government',
    classified: 'classifieds',
  };
  // Singular/plural forms of the value: strip a trailing 's', add one,
  // and the y<->ies pair ('pharmacy' <-> 'pharmacies' — plain +'s'
  // would give the non-word 'pharmacys').
  const forms = new Set<string>([lower]);
  if (lower.endsWith('ies')) forms.add(`${lower.slice(0, -3)}y`);
  if (lower.endsWith('s')) forms.add(lower.slice(0, -1));
  else forms.add(`${lower}s`);
  if (lower.endsWith('y')) forms.add(`${lower.slice(0, -1)}ies`);
  for (const cand of forms) {
    const hit =
      cats.find((c) => (c.slug ?? '').toLowerCase() === cand) ??
      cats.find((c) => (c.slug ?? '').toLowerCase() === (aliases[cand] ?? ''));
    if (hit) return hit.id;
  }
  return null;
}

export function resolveReportFilters(
  opts: ReportFilterOpts,
  data: {
    vendors: VendorRow[];
    users: UserRow[];
    couriers: CourierRow[];
    companies: CompanyRow[];
    categories?: CategoryRow[];
  },
): ResolvedReportFilters {
  assertScalarReportFilters(opts);
  const userById = new Map(data.users.map((u) => [u.id, u]));
  let vendorNameIds: Set<string> | null = null;
  if (opts.vendorName?.trim()) {
    vendorNameIds = intersect(
      vendorNameIds,
      new Set(
        data.vendors
          .filter(
            (v) =>
              nameMatches(
                userById.get(v.ownerId)?.fullName,
                opts.vendorName!,
              ) ||
              nameMatches(v.nameAr, opts.vendorName!) ||
              nameMatches(v.nameEn, opts.vendorName!),
          )
          .map((v) => v.id),
      ),
    );
  }
  const activity = (opts.activity ?? '').trim();
  if (activity) {
    vendorNameIds = intersect(
      vendorNameIds,
      new Set(
        data.vendors
          .filter(
            (v) =>
              v.id === activity ||
              nameMatches(v.nameAr, activity) ||
              nameMatches(v.nameEn, activity),
          )
          .map((v) => v.id),
      ),
    );
  }
  if (opts.activityId?.trim()) {
    vendorNameIds = intersect(
      vendorNameIds,
      new Set(
        data.vendors
          .filter((v) => v.id === opts.activityId!.trim())
          .map((v) => v.id),
      ),
    );
  }
  // A2-06 (2026-12-17): vendorId/ownerId/category were echoed in the
  // finance report/ledger `filters` but never applied there (only in
  // receivables) — a supplied filter returned the UNFILTERED records.
  // Same intersection rule as every other dimension: a filter that
  // matches nothing matches NOTHING. Category accepts id, slug,
  // Arabic name, a singular/plural variant and the frontend local
  // keys — the SAME resolver the admin report context uses (R-16),
  // so the two can never disagree and intersect a resolved
  // category down to zero rows (RC 2026-12-17, Python R15).
  if (opts.vendorId?.trim()) {
    // A vendor row id, or an owning user's id (all his activities) —
    // the admin reports' documented spelling, kept identical here.
    const vid = opts.vendorId.trim();
    vendorNameIds = intersect(
      vendorNameIds,
      new Set(
        data.vendors
          .filter((v) => v.id === vid || v.ownerId === vid)
          .map((v) => v.id),
      ),
    );
  }
  if (opts.ownerId?.trim()) {
    vendorNameIds = intersect(
      vendorNameIds,
      new Set(
        data.vendors
          .filter((v) => v.ownerId === opts.ownerId!.trim())
          .map((v) => v.id),
      ),
    );
  }
  if (opts.category?.trim()) {
    const catId = resolveCategoryId(opts.category, data.categories ?? []);
    vendorNameIds = intersect(
      vendorNameIds,
      new Set(
        catId
          ? data.vendors.filter((v) => v.categoryId === catId).map((v) => v.id)
          : [],
      ),
    );
  }

  let customerIds: string[] | null = null;
  if (opts.customerId?.trim() || opts.customerName?.trim()) {
    let set: Set<string> | null = null;
    if (opts.customerId?.trim()) {
      const id = opts.customerId.trim();
      set = intersect(
        set,
        new Set(data.users.filter((u) => u.id === id).map((u) => u.id)),
      );
    }
    if (opts.customerName?.trim()) {
      set = intersect(
        set,
        new Set(
          data.users
            .filter((u) => nameMatches(u.fullName, opts.customerName!))
            .map((u) => u.id),
        ),
      );
    }
    customerIds = [...(set ?? new Set<string>())];
  }

  let courierSet: Set<string> | null = null;
  if (opts.courierId?.trim() || opts.courierName?.trim()) {
    if (opts.courierId?.trim()) {
      const id = opts.courierId.trim();
      courierSet = intersect(
        courierSet,
        new Set(
          data.couriers
            .filter((c) => c.id === id || c.userId === id)
            .map((c) => c.id),
        ),
      );
    }
    if (opts.courierName?.trim()) {
      courierSet = intersect(
        courierSet,
        new Set(
          data.couriers
            .filter((c) =>
              nameMatches(userById.get(c.userId)?.fullName, opts.courierName!),
            )
            .map((c) => c.id),
        ),
      );
    }
  }
  const companyRaw = (opts.companyName ?? opts.company ?? '').trim();
  const courierFilterActive = !!(
    opts.courierId?.trim() || opts.courierName?.trim()
  );
  const companyFilterActive = !!(opts.companyId?.trim() || companyRaw);
  let companyIds: Set<string> | null = null;
  // companyId and companyName/company are SEPARATE filters and must
  // INTERSECT (audit 2026-12-15 finding 2: they used to OR-union, and
  // «حر» silently ignored a supplied companyId). Each supplied one
  // narrows the courier set on its own; a mismatch matches nothing.
  if (opts.companyId?.trim()) {
    const cid = opts.companyId.trim();
    const coName = data.companies.find((co) => co.id === cid)?.name;
    companyIds = intersect(
      companyIds,
      new Set(data.companies.filter((co) => co.id === cid).map((co) => co.id)),
    );
    courierSet = intersect(
      courierSet,
      new Set(
        data.couriers
          .filter(
            (c) =>
              c.companyId === cid ||
              (coName ? nameMatches(c.company, coName) : false),
          )
          .map((c) => c.id),
      ),
    );
  }
  if (companyRaw) {
    let byCompany: Set<string>;
    if (normName(companyRaw) === 'حر' || normName(companyRaw) === 'freelance') {
      companyIds = intersect(companyIds, new Set<string>());
      byCompany = new Set(
        data.couriers
          .filter((c) => !c.companyId && !(c.company ?? '').trim())
          .map((c) => c.id),
      );
    } else {
      const matchedCompanyIds = new Set(
        data.companies
          .filter(
            (co) => co.id === companyRaw || nameMatches(co.name, companyRaw),
          )
          .map((co) => co.id),
      );
      companyIds = intersect(companyIds, matchedCompanyIds);
      byCompany = new Set(
        data.couriers
          .filter(
            (c) =>
              (c.companyId && matchedCompanyIds.has(c.companyId)) ||
              nameMatches(c.company, companyRaw),
          )
          .map((c) => c.id),
      );
    }
    courierSet = intersect(courierSet, byCompany);
  }
  const courierIds = courierSet ? [...courierSet] : null;

  const timeFrom = parseClockTime(opts.timeFrom);
  const timeTo = parseClockTime(opts.timeTo);
  if (timeFrom && timeTo && timeFrom > timeTo)
    throw new Error('INVALID_CLOCK_RANGE');

  return {
    vendorNameIds,
    customerIds,
    courierIds,
    companyIds,
    courierFilterActive,
    companyFilterActive,
    timeFrom,
    timeTo,
    narrowActive:
      customerIds !== null || courierIds !== null || !!timeFrom || !!timeTo,
  };
}

/** Echo shape returned in both reports' `filters`. */
export function reportFiltersEcho(
  opts: ReportFilterOpts,
  categoryId: string | null,
) {
  assertScalarReportFilters(opts);
  return {
    category: opts.category ?? null,
    categoryId: categoryId ?? null,
    vendorId: opts.vendorId ?? null,
    ownerId: opts.ownerId ?? null,
    from: opts.from ?? null,
    to: opts.to ?? null,
    vendorName: opts.vendorName ?? null,
    activity: opts.activity ?? null,
    activityId: opts.activityId ?? null,
    customerId: opts.customerId ?? null,
    customerName: opts.customerName ?? null,
    courierId: opts.courierId ?? null,
    courierName: opts.courierName ?? null,
    companyId: opts.companyId ?? null,
    companyName: opts.companyName ?? opts.company ?? null,
    timeFrom: opts.timeFrom ?? null,
    timeTo: opts.timeTo ?? null,
  };
}

/** True when any narrow (non-date) report filter was supplied. */
export function hasNarrowReportFilters(opts: ReportFilterOpts): boolean {
  assertScalarReportFilters(opts);
  return !!(
    opts.vendorName?.trim() ||
    opts.activity?.trim() ||
    opts.activityId?.trim() ||
    opts.vendorId?.trim() ||
    opts.ownerId?.trim() ||
    opts.category?.trim() ||
    opts.customerId?.trim() ||
    opts.customerName?.trim() ||
    opts.courierId?.trim() ||
    opts.courierName?.trim() ||
    opts.companyId?.trim() ||
    opts.companyName?.trim() ||
    opts.company?.trim() ||
    opts.timeFrom?.trim() ||
    opts.timeTo?.trim()
  );
}

export interface FinanceFilterRow {
  vendorId?: string | null;
  customerId?: string | null;
  courierId?: string | null;
  companyId?: string | null;
  /** Cairo HH:MM creation/movement time; '' = unattributed. */
  time?: string | null;
}

/** Slice B (2026-12-15): the finance report/ledger share the admin
 *  reports' filter intersection. Every supplied dimension must match
 *  the row's own attribution — an unattributed row (platform cost,
 *  subscription under a customer filter, …) never matches a supplied
 *  filter, and a filter matching nothing yields an empty report,
 *  never the unfiltered one. A company-only filter also matches the
 *  company's own payment rows (companyId, no courier); once a courier
 *  filter is also supplied those rows drop out (true intersection). */
export function financeRowMatches(
  f: ResolvedReportFilters,
  row: FinanceFilterRow,
): boolean {
  if (f.vendorNameIds && !(row.vendorId && f.vendorNameIds.has(row.vendorId)))
    return false;
  if (
    f.customerIds &&
    !(row.customerId && f.customerIds.includes(row.customerId))
  )
    return false;
  if (f.courierIds) {
    const byCourier = !!(row.courierId && f.courierIds.includes(row.courierId));
    const byCompany =
      !f.courierFilterActive &&
      f.companyFilterActive &&
      !!(row.companyId && f.companyIds?.has(row.companyId));
    if (!byCourier && !byCompany) return false;
  }
  if (f.timeFrom || f.timeTo) {
    const t = (row.time ?? '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return false;
    if (f.timeFrom && t < f.timeFrom) return false;
    if (f.timeTo && t > f.timeTo) return false;
  }
  return true;
}

/** Delivery attribution for report courier/company filters
 *  (adv-extra P1-2/P2-5). One delivery job covers the anchor order
 *  AND every groupOrderIds member — reading only the anchor dropped
 *  non-anchor members from finance courier filters while admin SQL
 *  (EXISTS over orderId OR groupOrderIds) kept them. A cancelled
 *  delivery never attributes (reassignment: cancelled courier A then
 *  delivered courier B — the order is B's, deterministically, not
 *  "last row wins" in unspecified DB order). Among live candidates
 *  the delivered one wins, then in-flight, then pending; ties break
 *  by latest createdAt, then id — same answer on every run. */
export interface DeliveryAttributionRow {
  id?: string | null;
  orderId: string;
  groupOrderIds?: string[] | null;
  courierId?: string | null;
  status?: string | null;
  deliveredAt?: Date | string | null;
  createdAt?: Date | string | null;
}

const deliveryRank = (status: string | null | undefined): number =>
  status === 'delivered'
    ? 3
    : status === 'picked_up' || status === 'on_way' || status === 'accepted'
      ? 2
      : 1;

const timeMs = (d: Date | string | null | undefined): number => {
  if (!d) return 0;
  const t = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isFinite(t) ? t : 0;
};

export function deliveryCoversOrder(
  d: DeliveryAttributionRow,
  orderId: string,
): boolean {
  return d.orderId === orderId || (d.groupOrderIds ?? []).includes(orderId);
}

/** The one delivery that attributes an order to a courier, or null. */
export function pickOrderDelivery<T extends DeliveryAttributionRow>(
  deliveries: readonly T[],
  orderId: string,
): T | null {
  let best: T | null = null;
  for (const d of deliveries) {
    if (d.status === 'cancelled' || !d.courierId) continue;
    if (!deliveryCoversOrder(d, orderId)) continue;
    if (!best) {
      best = d;
      continue;
    }
    const rankDiff = deliveryRank(d.status) - deliveryRank(best.status);
    const timeDiff = timeMs(d.createdAt) - timeMs(best.createdAt);
    const idDiff = String(d.id ?? '').localeCompare(String(best.id ?? ''));
    if (
      rankDiff > 0 ||
      (rankDiff === 0 && (timeDiff > 0 || (timeDiff === 0 && idDiff > 0)))
    )
      best = d;
  }
  return best;
}

/** orderId -> courierId for every covered order (anchor + group). */
export function courierByOrderId(
  deliveries: readonly DeliveryAttributionRow[],
  orderIds: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of orderIds) {
    const d = pickOrderDelivery(deliveries, id);
    if (d?.courierId) out.set(id, d.courierId);
  }
  return out;
}
