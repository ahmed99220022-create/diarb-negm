// Global reports slice (2026-12-15, local only): the finance report
// catalog — one server-owned list of every money report/export with
// the access rule the endpoint actually enforces, evaluated for the
// caller. Before this the frontend hardcoded which reports exist and
// guessed who may open/export them; a permission change server-side
// silently desynced the UI (buttons that 403, exports never shown).
// Pure (no Nest/DB): the service supplies scope + permissions, this
// decides `allowed`/`exportAllowed` per entry. The catalog grants
// nothing — every endpoint still enforces its own guard/scope.

export interface CatalogCaller {
  scopeKind: 'all' | 'vendor' | 'customer' | 'courier';
  permissions: string[];
  /** Vendor-scoped employee: never platform-wide, whatever codes. */
  scopeVendorId: string | null;
  isAdmin: boolean;
  /** adv5 P2-1: every vendor in scope is owned by the caller
   *  (assertCanExport's vendor rule). Team-only scope = false. */
  ownsAllScopedVendors?: boolean;
  /** Scoped employee delegated admin.reports (may export his scope). */
  scopedReportsDelegate?: boolean;
  /** Codes vetoed for this caller (second admin; owner = none). */
  vetoedCodes?: string[];
}

type Access =
  | 'scoped' // any signed-in caller, rows confined to his scope
  | 'budget' // compare/cashflow: admin or budget.view/manage unscoped
  | 'costs' // assertCanViewCosts: admin or budget.*/expenses.* unscoped
  | 'expenses_view'
  | 'budget_view'
  | 'wallet'; // scoped, but couriers have no wallet

export interface ReportCatalogEntry {
  id: string;
  titleAr: string;
  path: string;
  exportPath: string | null;
  /** Literal .xlsx twin of exportPath (batch gaps), same gate. */
  exportXlsxPath: string | null;
  access: Access;
  /** Permission codes that open it platform-wide (empty = scope). */
  permissions: string[];
  allowed: boolean;
  exportAllowed: boolean;
  scope: CatalogCaller['scopeKind'];
}

const ENTRIES: Omit<
  ReportCatalogEntry,
  'allowed' | 'exportAllowed' | 'scope'
>[] = [
  {
    id: 'finance-report',
    titleAr: 'التقرير المالي',
    path: '/finance/report',
    exportPath: '/finance/export/report.csv',
    exportXlsxPath: '/finance/export/report.xlsx',
    access: 'scoped',
    permissions: ['admin.reports'],
  },
  {
    id: 'finance-ledger',
    titleAr: 'دفتر الحركات',
    path: '/finance/ledger',
    exportPath: '/finance/export/ledger.csv',
    exportXlsxPath: '/finance/export/ledger.xlsx',
    access: 'scoped',
    permissions: ['admin.reports'],
  },
  {
    id: 'vendor-account',
    titleAr: 'حساب النشاط',
    path: '/finance/vendor-account',
    exportPath: null,
    exportXlsxPath: null,
    access: 'scoped',
    permissions: [],
  },
  {
    id: 'finance-compare',
    titleAr: 'مقارنة الفترات',
    path: '/finance/compare',
    exportPath: null,
    exportXlsxPath: null,
    access: 'budget',
    permissions: ['budget.view', 'budget.manage'],
  },
  {
    id: 'finance-cashflow',
    titleAr: 'التدفق النقدي',
    path: '/finance/cashflow',
    exportPath: null,
    exportXlsxPath: null,
    access: 'budget',
    permissions: ['budget.view', 'budget.manage'],
  },
  {
    id: 'receivables',
    titleAr: 'المستحقات',
    path: '/finance/receivables',
    exportPath: '/finance/export/receivables.csv',
    exportXlsxPath: '/finance/export/receivables.xlsx',
    access: 'scoped',
    permissions: ['admin.reports', 'budget.view'],
  },
  {
    id: 'platform-costs',
    titleAr: 'تكاليف المنصة',
    path: '/finance/costs',
    exportPath: '/finance/export/costs.csv',
    exportXlsxPath: '/finance/export/costs.xlsx',
    access: 'costs',
    permissions: [
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
    ],
  },
  {
    id: 'company-expenses',
    titleAr: 'مصروفات الشركة',
    path: '/finance/expenses',
    exportPath: null,
    exportXlsxPath: null,
    access: 'expenses_view',
    permissions: ['expenses.view'],
  },
  {
    id: 'budget-comparison',
    titleAr: 'مقارنة الميزانية',
    path: '/finance/budget-comparison',
    exportPath: null,
    exportXlsxPath: null,
    access: 'budget_view',
    permissions: ['budget.view'],
  },
  {
    id: 'wallet-reconciliation',
    titleAr: 'مطابقة دفتر المحفظة',
    path: '/finance/wallet-reconciliation',
    exportPath: null,
    exportXlsxPath: null,
    access: 'wallet',
    permissions: ['admin.reports'],
  },
  {
    id: 'wallet-accounts',
    titleAr: 'حسابات المحفظة',
    path: '/finance/wallet-accounts',
    exportPath: null,
    exportXlsxPath: null,
    access: 'wallet',
    permissions: ['admin.reports'],
  },
];

function allowedFor(access: Access, c: CatalogCaller): boolean {
  const p = c.permissions;
  const vetoed = new Set(c.vetoedCodes ?? []);
  // adv5 P2-1: a vetoed code opens nothing, even via admin/'*'.
  const has = (...codes: string[]) => {
    const live = codes.filter((x) => !vetoed.has(x));
    if (!live.length) return false;
    if (c.isAdmin) return true;
    if (p.includes('*')) return true;
    return live.some((x) => p.includes(x));
  };
  switch (access) {
    case 'scoped':
      return true;
    case 'wallet':
      return c.scopeKind !== 'courier';
    case 'budget':
      return !c.scopeVendorId && has('budget.view', 'budget.manage');
    // Mirrors assertCanViewCosts exactly, incl. the scoped denial.
    case 'costs':
      return (
        !c.scopeVendorId &&
        has('budget.view', 'budget.manage', 'expenses.view', 'expenses.manage')
      );
    // Guard codes are platform-only: a vendor-scoped holder is
    // confined/denied by PermissionsGuard, catalog must agree.
    case 'expenses_view':
      return !c.scopeVendorId && has('expenses.view');
    case 'budget_view':
      return !c.scopeVendorId && has('budget.view');
  }
}

function exportAllowedFor(
  e: { id: string; access: Access },
  c: CatalogCaller,
): boolean {
  if (e.access === 'costs') return allowedFor('costs', c);
  // assertCanExport: all-scope sensitive; customer/courier own
  // non-sensitive (report/ledger only — receivables refuses them);
  // vendor scope only when every scoped vendor is his own, or a
  // scoped admin.reports delegate inside his scope. Team-only
  // payments.view viewing never exports.
  if (c.scopeKind === 'all') return true;
  if (c.scopeKind === 'customer' || c.scopeKind === 'courier')
    return e.id !== 'receivables';
  return !!c.ownsAllScopedVendors || !!c.scopedReportsDelegate;
}

export function reportCatalog(caller: CatalogCaller): ReportCatalogEntry[] {
  return ENTRIES.map((e) => {
    const allowed = allowedFor(e.access, caller);
    return {
      ...e,
      allowed,
      // Export auth is the same rule as the report it derives from
      // (exportReport/exportLedger reuse report/ledgerRows scope;
      // exportCosts re-runs assertCanViewCosts) — never wider.
      // Dues export is the exception: a separate sensitive gate
      // (assertCanExport) — owner, unscoped platform-reports/
      // budget holders, and activity owners only; a customer/
      // courier/scoped employee who may VIEW his dues may not
      // export them, so the catalog must not promise the button.
      exportAllowed:
        allowed && e.exportPath !== null && exportAllowedFor(e, caller),
      scope: caller.scopeKind,
    };
  });
}
