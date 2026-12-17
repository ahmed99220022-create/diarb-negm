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
}

type Access =
  | 'scoped' // any signed-in caller, rows confined to his scope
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
    access: 'scoped',
    permissions: ['admin.reports', 'budget.view'],
  },
  {
    id: 'finance-cashflow',
    titleAr: 'التدفق النقدي',
    path: '/finance/cashflow',
    exportPath: null,
    exportXlsxPath: null,
    access: 'scoped',
    permissions: ['admin.reports', 'budget.view'],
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
  const has = (...codes: string[]) =>
    c.isAdmin || p.includes('*') || codes.some((x) => p.includes(x));
  switch (access) {
    case 'scoped':
      return true;
    case 'wallet':
      return c.scopeKind !== 'courier';
    // Mirrors assertCanViewCosts exactly, incl. the scoped denial.
    case 'costs':
      return (
        !c.scopeVendorId &&
        has('budget.view', 'budget.manage', 'expenses.view', 'expenses.manage')
      );
    case 'expenses_view':
      return has('expenses.view');
    case 'budget_view':
      return has('budget.view');
  }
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
        allowed &&
        e.exportPath !== null &&
        (e.id !== 'receivables' ||
          caller.isAdmin ||
          caller.permissions.includes('*') ||
          (!caller.scopeVendorId &&
            (caller.scopeKind === 'vendor' ||
              caller.permissions.some((x) =>
                ['admin.reports', 'budget.view', 'budget.manage'].includes(x),
              )))),
      scope: caller.scopeKind,
    };
  });
}
