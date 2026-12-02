/** R35 (Ordering D5 / settings C-D2 / sections 21) — the ONE place for
 *  the commission-rate rules, so the backend, the approval flow and the
 *  reports can never disagree about them.
 *
 *  The model (Ahmed 2026-11-26, fixed at 10%, adjustable any time,
 *  owner-only): commission accrues ONLY on online product orders, so
 *  only the six sections whose vendors sell products online can carry
 *  a % above 0 (the D-8 gate in setVendorTerms enforces this). The
 *  global rate is the server-side DEFAULT for a buy-online vendor
 *  approved without an explicit % (persisted in AppConfig key
 *  `global_commission_rate`, { percent }, seeded at 10, editable via
 *  POST /admin/config). It is applied ONCE, at approval time
 *  (CatalogService.applyCommissionDefault), and written into the
 *  vendor's STORED commissionPercent — the stored % is the truth
 *  everywhere (admin reports, commission owed, frontend), so changing
 *  the global rate affects future approvals only, never a vendor whose
 *  % the owner already set (including an explicit 0). Vendors approved
 *  before R35 keep their stored 0: the old column default (0) is
 *  indistinguishable from an owner-set 0, so no retroactive change is
 *  safe — the owner sets those from the terms UI. */
export const ORDER_CATEGORY_SLUGS = [
  'restaurants', 'fashion', 'mobiles', 'pharmacies', 'supermarkets', 'shops',
] as const;

export const DEFAULT_GLOBAL_COMMISSION_RATE = 10;

export const GLOBAL_COMMISSION_RATE_KEY = 'global_commission_rate';

/** True when the section sells products online (commission can accrue). */
export function isOrderCategorySlug(slug?: string | null): boolean {
  return !!slug && (ORDER_CATEGORY_SLUGS as readonly string[]).includes(slug);
}

/** Parse a stored global_commission_rate AppConfig value ({ percent });
 *  anything missing or out of range falls back to the 10% default. */
export function parseGlobalCommissionRate(value: unknown): number {
  const p = Number((value as any)?.percent);
  return Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : DEFAULT_GLOBAL_COMMISSION_RATE;
}
