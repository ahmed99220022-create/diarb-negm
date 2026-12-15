// Phase8-A (Ahmed 2026-12-15): financial reports must filter by
// time/date, vendor name, activity, customer, courier and company.
// Pure resolution helpers — the admin report service feeds them the
// already-loaded vendor/user/courier/company rows and intersects
// every supplied filter (a supplied filter that matches nothing
// matches NOTHING, never "no restriction").
export interface ReportFilterOpts {
  category?: string; vendorId?: string; ownerId?: string;
  from?: string; to?: string;
  /** Owner-person name search (also matches the activity name, so a
   *  search by the name the owner reads on screen still hits). */
  vendorName?: string;
  /** Activity (business) name search, or an exact vendor/activity id. */
  activity?: string; activityId?: string;
  customerId?: string; customerName?: string;
  /** Courier row id OR the courier's user id, or name search. */
  courierId?: string; courierName?: string;
  /** Delivery company id, name search, or «حر»/freelance. */
  companyId?: string; companyName?: string; company?: string;
  /** Cairo clock-time window HH:MM (creation time), inclusive. */
  timeFrom?: string; timeTo?: string;
  __scopeVendorId?: string;
}

// Arabic-insensitive folding for owner name search (priorities
// audit 2026-12-15): «احمد» must find «أحمد», «صيدليه» finds
// «صيدلية», «موسى»/«موسي» and diacritics/tatweel never hide a row.
// Folding is search-only — stored/displayed names are untouched.
export const normName = (s: unknown): string =>
  String(s ?? '').trim().toLowerCase()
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
  if (raw == null || String(raw).trim() === '') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(String(raw).trim());
  if (!m) throw new Error('INVALID_CLOCK_TIME');
  return `${m[1]}:${m[2]}`;
}

export interface ResolvedReportFilters {
  /** Vendor/activity id allow-list from vendorName/activity (null = inactive). */
  vendorNameIds: Set<string> | null;
  customerIds: string[] | null;
  courierIds: string[] | null;
  timeFrom: string | null;
  timeTo: string | null;
  /** Any of customer/courier/company/time active (suppresses zero rows). */
  narrowActive: boolean;
}

type VendorRow = { id: string; ownerId: string; nameAr?: string | null; nameEn?: string | null };
type UserRow = { id: string; fullName?: string | null };
type CourierRow = { id: string; userId: string; company?: string | null; companyId?: string | null };
type CompanyRow = { id: string; name?: string | null };

const intersect = (a: Set<string> | null, b: Set<string>): Set<string> =>
  a ? new Set([...a].filter((x) => b.has(x))) : b;

export function resolveReportFilters(
  opts: ReportFilterOpts,
  data: { vendors: VendorRow[]; users: UserRow[]; couriers: CourierRow[]; companies: CompanyRow[] },
): ResolvedReportFilters {
  const userById = new Map(data.users.map((u) => [u.id, u]));
  let vendorNameIds: Set<string> | null = null;
  if (opts.vendorName?.trim()) {
    vendorNameIds = intersect(vendorNameIds, new Set(data.vendors.filter((v) =>
      nameMatches(userById.get(v.ownerId)?.fullName, opts.vendorName!)
      || nameMatches(v.nameAr, opts.vendorName!)
      || nameMatches(v.nameEn, opts.vendorName!)).map((v) => v.id)));
  }
  const activity = (opts.activity ?? '').trim();
  if (activity) {
    vendorNameIds = intersect(vendorNameIds, new Set(data.vendors.filter((v) =>
      v.id === activity || nameMatches(v.nameAr, activity) || nameMatches(v.nameEn, activity),
    ).map((v) => v.id)));
  }
  if (opts.activityId?.trim()) {
    vendorNameIds = intersect(vendorNameIds,
      new Set(data.vendors.filter((v) => v.id === opts.activityId!.trim()).map((v) => v.id)));
  }

  let customerIds: string[] | null = null;
  if (opts.customerId?.trim() || opts.customerName?.trim()) {
    let set: Set<string> | null = null;
    if (opts.customerId?.trim()) {
      const id = opts.customerId.trim();
      set = intersect(set, new Set(data.users.filter((u) => u.id === id).map((u) => u.id)));
    }
    if (opts.customerName?.trim()) {
      set = intersect(set, new Set(data.users
        .filter((u) => nameMatches(u.fullName, opts.customerName!)).map((u) => u.id)));
    }
    customerIds = [...(set ?? new Set<string>())];
  }

  let courierSet: Set<string> | null = null;
  if (opts.courierId?.trim() || opts.courierName?.trim()) {
    if (opts.courierId?.trim()) {
      const id = opts.courierId.trim();
      courierSet = intersect(courierSet, new Set(data.couriers
        .filter((c) => c.id === id || c.userId === id).map((c) => c.id)));
    }
    if (opts.courierName?.trim()) {
      courierSet = intersect(courierSet, new Set(data.couriers
        .filter((c) => nameMatches(userById.get(c.userId)?.fullName, opts.courierName!))
        .map((c) => c.id)));
    }
  }
  const companyRaw = (opts.companyName ?? opts.company ?? '').trim();
  // companyId and companyName/company are SEPARATE filters and must
  // INTERSECT (audit 2026-12-15 finding 2: they used to OR-union, and
  // «حر» silently ignored a supplied companyId). Each supplied one
  // narrows the courier set on its own; a mismatch matches nothing.
  if (opts.companyId?.trim()) {
    const cid = opts.companyId.trim();
    const coName = data.companies.find((co) => co.id === cid)?.name;
    courierSet = intersect(courierSet, new Set(data.couriers.filter((c) =>
      c.companyId === cid || (coName ? nameMatches(c.company, coName) : false),
    ).map((c) => c.id)));
  }
  if (companyRaw) {
    let byCompany: Set<string>;
    if (normName(companyRaw) === 'حر' || normName(companyRaw) === 'freelance') {
      byCompany = new Set(data.couriers
        .filter((c) => !c.companyId && !(c.company ?? '').trim()).map((c) => c.id));
    } else {
      const companyIds = new Set(data.companies.filter((co) =>
        co.id === companyRaw || nameMatches(co.name, companyRaw),
      ).map((co) => co.id));
      byCompany = new Set(data.couriers.filter((c) =>
        (c.companyId && companyIds.has(c.companyId))
        || nameMatches(c.company, companyRaw),
      ).map((c) => c.id));
    }
    courierSet = intersect(courierSet, byCompany);
  }
  const courierIds = courierSet ? [...courierSet] : null;

  const timeFrom = parseClockTime(opts.timeFrom);
  const timeTo = parseClockTime(opts.timeTo);
  if (timeFrom && timeTo && timeFrom > timeTo) throw new Error('INVALID_CLOCK_RANGE');

  return {
    vendorNameIds, customerIds, courierIds, timeFrom, timeTo,
    narrowActive: customerIds !== null || courierIds !== null || !!timeFrom || !!timeTo,
  };
}

/** Echo shape returned in both reports' `filters`. */
export function reportFiltersEcho(opts: ReportFilterOpts, categoryId: string | null) {
  return {
    category: opts.category ?? null, categoryId: categoryId ?? null,
    vendorId: opts.vendorId ?? null, ownerId: opts.ownerId ?? null,
    from: opts.from ?? null, to: opts.to ?? null,
    vendorName: opts.vendorName ?? null, activity: opts.activity ?? null,
    activityId: opts.activityId ?? null,
    customerId: opts.customerId ?? null, customerName: opts.customerName ?? null,
    courierId: opts.courierId ?? null, courierName: opts.courierName ?? null,
    companyId: opts.companyId ?? null,
    companyName: opts.companyName ?? opts.company ?? null,
    timeFrom: opts.timeFrom ?? null, timeTo: opts.timeTo ?? null,
  };
}
