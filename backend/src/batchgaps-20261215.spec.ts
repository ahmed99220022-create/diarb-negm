// Batch gaps 2026-12-15 — targeted proof for: (a) Excel team
// permissions import, (b) audit append-only + redaction, (c)
// dashboard zero-vs-unavailable, (d) wallet accounts / ledger
// totals / dues grace context, (e) literal .xlsx exports.
// Pure functions + source guards; DB trigger behaviour is proven
// on a throwaway PG (see evidence), not by jest.
import * as fs from 'fs';
import * as path from 'path';
import {
  planPermissionsImport,
  buildPermissionsTemplateXlsx,
  PermissionImportFileError,
} from './permissions-excel';
import { parseProductImportFile, parseXlsx } from './catalog/product-excel';
import { buildXlsx } from './xlsx';
import {
  reportExportCsv,
  reportExportXlsx,
  ledgerExportCsv,
  ledgerExportXlsx,
} from './finance/budget-export';
import type { ExportReportInput } from './finance/budget-export';
import { walletAccountsOverview } from './finance/wallet-reconciliation';
import { duesContext } from './dues-context';
import { redactAuditDetails, redactAuditText } from './observability';
import { AUDIT_APPEND_ONLY_SQL } from './audit-append-only';
import { SENSITIVE_TEAM_PERMISSIONS } from './role-permissions';

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const readRoot = (p: string) =>
  fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const readFe = () =>
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf8',
  );

const MEMBERS = [
  { id: 'm1', userId: 'u1', name: 'موظف واحد', permissions: ['orders.view'] },
  { id: 'm2', userId: 'u2', name: 'موظفة اتنين', permissions: [] as string[] },
];
const CTX = {
  vendorId: 'v1',
  members: MEMBERS,
  // rbac.ts imports @nestjs/typeorm (ESM) — unit specs cannot load
  // it; the service wiring guard below pins the real set passed in.
  grantable: new Set([
    'orders.view',
    'orders.cancel',
    'products.view',
    'payments.view',
    'bookings.view',
  ]),
  sensitive: SENSITIVE_TEAM_PERMISSIONS,
  now: new Date('2026-12-15T10:00:00Z'),
};
const HEAD = [
  'رقم العضو (memberId) *',
  'كود الصلاحية *',
  'الإجراء *',
  'تأكيد صريح للحساسة',
  'بداية المنع المؤقت',
  'نهاية المنع المؤقت',
];

describe('(a) Excel permissions import — preview/all-or-nothing/escalation', () => {
  it('plans grant/revoke/deny with diff summary, writing nothing', () => {
    const plan = planPermissionsImport(
      [
        HEAD,
        ['m1', 'products.view', 'منح', '', '', ''],
        ['m1', 'orders.view', 'سحب', '', '', ''],
        [
          'm2',
          'orders.cancel',
          'منع مؤقت',
          '',
          '2026-12-20T00:00:00+02:00',
          '2026-12-27T00:00:00+02:00',
        ],
        ['m2', 'orders.view', 'grant', '', '', ''],
      ],
      CTX,
    );
    expect(plan.summary).toEqual({
      grants: 2,
      revokes: 1,
      denies: 1,
      noChange: 0,
      sensitiveGrants: 0,
    });
    expect(plan.rows[2].startsAt).toBe('2026-12-19T22:00:00.000Z');
  });

  it('sensitive grant needs explicit yes; without it whole file rejects as escalation', () => {
    expect(() =>
      planPermissionsImport(
        [
          HEAD,
          ['m2', 'orders.view', 'منح', '', '', ''],
          ['m2', 'payments.view', 'منح', '', '', ''],
        ],
        CTX,
      ),
    ).toThrow(PermissionImportFileError);
    try {
      planPermissionsImport(
        [HEAD, ['m2', 'payments.view', 'منح', '', '', '']],
        CTX,
      );
      throw new Error('should reject');
    } catch (e) {
      expect((e as PermissionImportFileError).escalation).toBe(true);
    }
    const ok = planPermissionsImport(
      [HEAD, ['m2', 'payments.view', 'منح', 'نعم', '', '']],
      CTX,
    );
    expect(ok.summary.sensitiveGrants).toBe(1);
  });

  it('escalation attempts reject the WHOLE file (admin code, *, other activity member, unknown column, role column)', () => {
    for (const grid of [
      [
        HEAD,
        ['m2', 'orders.view', 'منح', '', '', ''],
        ['m2', 'admin.users', 'منح', 'نعم', '', ''],
      ],
      [HEAD, ['m2', '*', 'منح', 'نعم', '', '']],
      [HEAD, ['other-activity-member', 'orders.view', 'منح', '', '', '']],
      [
        [...HEAD, 'عمود سري'],
        ['m2', 'orders.view', 'منح', '', '', '', 'x'],
      ],
      [
        [...HEAD, 'الدور'],
        ['m2', 'orders.view', 'منح', '', '', '', 'owner'],
      ],
      [
        [...HEAD, 'رقم النشاط'],
        ['m2', 'orders.view', 'منح', '', '', '', 'v-other'],
      ],
      [HEAD, ['m2', 'invented.code', 'منح', '', '', '']],
    ]) {
      expect(() => planPermissionsImport(grid, CTX)).toThrow(/الملف كله اترفض/);
    }
  });

  it('conflicting duplicates and bad deny windows reject whole file', () => {
    expect(() =>
      planPermissionsImport(
        [
          HEAD,
          ['m1', 'orders.view', 'منح', '', '', ''],
          ['m1', 'orders.view', 'سحب', '', '', ''],
        ],
        CTX,
      ),
    ).toThrow(/الملف كله اترفض/);
    expect(() =>
      planPermissionsImport(
        [
          HEAD,
          [
            'm1',
            'orders.view',
            'منع مؤقت',
            '',
            '2026-12-27T00:00:00+02:00',
            '2026-12-20T00:00:00+02:00',
          ],
        ],
        CTX,
      ),
    ).toThrow(/الملف كله اترفض/);
  });

  it('template is a real .xlsx that round-trips through the parser', () => {
    const buf = buildPermissionsTemplateXlsx();
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    const grid = parseXlsx(buf);
    expect(grid[0][0]).toContain('memberId');
    // Empty template (headers only) is rejected, never a no-op grant.
    expect(() => planPermissionsImport(grid, CTX)).toThrow(/العناوين بس/);
  });

  it('service wiring: activity-owner only, step-up, tx lock, audit rows, preview writes no permissions', () => {
    const ops = read('ops/ops.module.ts');
    expect(ops).toContain('permissions-import/preview');
    expect(ops).toContain('permissions-import/template');
    expect(ops).toContain('vendor_team.permissions_imported');
    expect(ops).toContain('grantable: TEAM_GRANTABLE_PERMISSIONS');
    expect(ops).toContain('sensitive: SENSITIVE_TEAM_PERMISSIONS');
    expect(ops).toContain('vendor_team.permissions_import_escalation_rejected');
    const apply = ops.slice(
      ops.indexOf('async applyPermissionsImport'),
      ops.indexOf('async addTeamMember'),
    );
    expect(apply).toContain('assertActivityOwnerOnly');
    expect(apply).toContain('assertStepUpFor');
    expect(apply).toContain('pessimistic_write');
    expect(apply).toContain('mergeTeamPermissionWindow');
    const preview = ops.slice(
      ops.indexOf('async previewPermissionsImport'),
      ops.indexOf('async permissionsImportTemplate'),
    );
    expect(preview).toContain('executed: false');
    expect(preview).not.toContain('tx.save');
  });
});

describe('(b) audit append-only + redaction complete', () => {
  it('trigger SQL forbids update/delete/truncate, keeps insert', () => {
    expect(AUDIT_APPEND_ONLY_SQL).toMatch(
      /BEFORE UPDATE OR DELETE ON public\.audit_log/,
    );
    expect(AUDIT_APPEND_ONLY_SQL).toMatch(
      /BEFORE TRUNCATE ON public\.audit_log/,
    );
    expect(AUDIT_APPEND_ONLY_SQL).not.toMatch(/BEFORE INSERT/);
    const migration = readRoot('migrations/audit-append-only.sql');
    expect(migration).toContain('trg_audit_log_append_only');
    expect(readRoot('migrations/run-all.sh')).toContain(
      'audit-append-only.sql',
    );
    const main = read('main.ts');
    expect(main).toContain('enforceAuditAppendOnly');
  });

  it('redaction covers national id, coordinates, signed urls, holder; names scrubbed', () => {
    const out = redactAuditDetails({
      nationalIdNumber: '29901011234567',
      location: { lat: 30.1, lng: 31.2 },
      proofUrl: 'https://x.example/p?sig=abc',
      accountHolder: 'فلان',
      amount: 10,
      vendorId: 'v1',
    }) as { amount: number };
    const s = JSON.stringify(out);
    for (const leak of ['29901011234567', '30.1', 'sig=abc', 'فلان']) {
      expect(s).not.toContain(leak);
    }
    expect(out.amount).toBe(10);
    expect(redactAuditText('أحمد 01001234567')).not.toContain('01001234567');
    expect(redactAuditText('مطعم الشيف')).toBe('مطعم الشيف');
    expect(redactAuditText(null)).toBeNull();
    // Both read surfaces scrub display names too.
    expect(read('admin/admin.module.ts')).toContain('redactAuditText(');
    expect(read('finance/finance.module.ts')).toContain('redactAuditText(');
  });
});

describe('(c) dashboard zero vs unavailable (TPL-DASHBOARD)', () => {
  it('frontend template distinguishes loading/unavailable/zero; load errors never become empty lists', () => {
    const fe = readFe();
    expect(fe).toContain('function dnDashKind');
    expect(fe).toContain('data-dash-state');
    expect(fe).toContain('ده مش صفر');
    expect(fe).toContain('W3.myDeliveriesErr=true');
    expect(fe).toContain('W3.vendorDeliveriesErr=true');
    expect(fe).toContain('W3.myOrderDeliveriesErr=true');
    expect(fe).toContain('W3.deliveryCompaniesErr=true');
    expect(fe).not.toContain('catch(function(){ W3.myDeliveries=[]; })');
    expect(fe).toContain("dnDashEmptyHTML('unavailable')");
    expect(fe).toContain("dnDashEmptyHTML('loading')");
  });
});

describe('(d) wallet accounts / ledger totals / dues context', () => {
  it('wallet accounts derive only from ledger rows and reconcile', () => {
    const rows = [
      {
        id: '1',
        userId: 'u1',
        vendorId: 'v1',
        kind: 'refund_credit',
        amount: '100.00',
        balanceAfter: '100.00',
        createdAt: '2026-12-01T00:00:00Z',
      },
      {
        id: '2',
        userId: 'u1',
        vendorId: 'v1',
        kind: 'wallet_spend',
        amount: '-30.50',
        balanceAfter: '69.50',
        createdAt: '2026-12-02T00:00:00Z',
      },
      {
        id: '3',
        userId: 'u2',
        vendorId: 'v1',
        kind: 'refund_credit',
        amount: '10.00',
        balanceAfter: '10.00',
        createdAt: '2026-12-03T00:00:00Z',
      },
      {
        id: '4',
        userId: 'u2',
        vendorId: 'v2',
        kind: 'cash_payout',
        amount: '-5.00',
        balanceAfter: '0.00',
        createdAt: '2026-12-04T00:00:00Z',
      },
    ];
    const o = walletAccountsOverview(rows);
    expect(o.totals).toEqual({
      accounts: 3,
      entries: 4,
      totalCredit: 110,
      totalDebit: 35.5,
      totalBalance: 74.5,
      negativeAccounts: 1,
    });
    expect(o.accounts.reduce((a, x) => a + x.balance, 0)).toBeCloseTo(74.5);
    expect(o.accounts.find((a) => a.userId === 'u1')?.balance).toBe(69.5);
    expect(o.accounts.find((a) => a.vendorId === 'v2')?.negative).toBe(true);
    expect(walletAccountsOverview([]).totals.totalBalance).toBe(0);
  });

  it('dues phases: pending grace vs due vs suspended vs settled', () => {
    expect(
      duesContext(
        {
          status: 'grace',
          owedAmount: 350,
          endsAt: '2026-12-10',
          graceUntil: '2026-12-17',
        },
        '2026-12-15',
      ),
    ).toMatchObject({
      phase: 'pending_grace',
      daysToGraceEnd: 2,
      dueDate: '2026-12-10',
    });
    expect(
      duesContext(
        {
          status: 'owed',
          owedAmount: 350,
          endsAt: '2026-12-01',
          graceUntil: '2026-12-08',
        },
        '2026-12-15',
      ).phase,
    ).toBe('due');
    expect(
      duesContext(
        { status: 'suspended', owedAmount: 350, graceUntil: '2026-12-08' },
        '2026-12-15',
      ).phase,
    ).toBe('suspended');
    expect(
      duesContext({ status: 'paid', owedAmount: 0 }, '2026-12-15').phase,
    ).toBe('settled');
    const people = read('people/people.module.ts');
    expect(people).toContain('pendingGraceOwed');
    expect(people).toContain('dueNowOwed');
  });

  it('ledger screen totals + wallet-accounts endpoint are scoped like reconciliation', () => {
    const fin = read('finance/finance.module.ts');
    expect(fin.replace(/\s+/g, ' ')).toContain(
      'totals: { count: rows.length, inTotal, outTotal,',
    );
    expect(fin).toContain("@Get('wallet-accounts')");
    const svc = fin.slice(
      fin.indexOf('async walletAccounts'),
      fin.indexOf('async exportReportXlsx'),
    );
    expect(svc).toContain("scope.kind === 'courier'");
    expect(svc).toContain('eff.scopeVendorId');
    expect(svc).not.toContain('phone');
  });
});

describe('(e) literal .xlsx exports, totals = screen, sensitive gated', () => {
  const report: ExportReportInput = {
    from: '2026-12-01',
    to: '2026-12-15',
    scope: 'all',
    person: null,
    lines: [
      {
        kind: 'order',
        no: 'DN-1',
        date: '2026-12-08',
        time: '10:00',
        item: '=2+5',
        vendorName: 'مطعم الشيف',
        customerName: 'عميل',
        customerPhone: '01000000997',
        quantity: 1,
        itemsAmount: 100,
        deliveryFee: 10,
        amount: 110,
        paymentMethod: 'cash',
        status: 'مؤكد',
        bucket: 'sold',
        paid: 110,
        supplied: 110,
        hold: 0,
        refunded: 0,
        commission: 10,
        gross: 110,
        netSales: 100,
      },
    ],
    totals: {
      count: 1,
      soldCount: 1,
      pendingCount: 0,
      refundedCount: 0,
      paid: 110,
      supplied: 110,
      hold: 0,
      refunded: 0,
      gross: 110,
      commission: 10,
      subscription: 0,
      adRevenue: 0,
      costs: 5,
      employeeCommission: 0,
      profit: 5,
      profitFormula: 'x',
    },
    byVendor: [],
    byCustomer: [
      {
        name: 'عميل',
        phone: '01000000997',
        count: 1,
        paid: 110,
        supplied: 110,
        hold: 0,
        refunded: 0,
        gross: 110,
      },
    ],
    daily: [],
    approvals: [],
  };

  it('xlsx is a real zip whose cells carry the same totals as CSV; phone gated out by default', () => {
    const csv = reportExportCsv(report);
    expect(csv).not.toContain('01000000997');
    const xlsx = reportExportXlsx(report);
    expect(xlsx.subarray(0, 2).toString()).toBe('PK');
    const grid = parseProductImportFile(xlsx, 'report.xlsx');
    const flat = grid.flat().join('|');
    expect(flat).toContain('110'); // paid total, numeric cell
    expect(flat).not.toContain('01000000997');
    // Formula injection neutralised in xlsx text cells too.
    expect(flat).toContain("'=2+5");
    const withPhone = parseProductImportFile(
      reportExportXlsx(report, { includeSensitiveColumns: true }),
      'r.xlsx',
    );
    expect(withPhone.flat().join('|')).toContain('01000000997');
  });

  it('ledger xlsx totals equal csv totals', () => {
    const rows = [
      {
        date: '2026-12-01',
        time: '10:00',
        kind: 'receipt',
        label: 'أ',
        amount: 100,
        direction: 'in' as const,
        ref: 'R1',
        actorName: null,
      },
      {
        date: '2026-12-02',
        time: '10:00',
        kind: 'cost',
        label: 'ب',
        amount: 30,
        direction: 'out' as const,
        ref: null,
        actorName: null,
      },
    ];
    expect(ledgerExportCsv(rows)).toContain('70.00');
    const grid = parseProductImportFile(ledgerExportXlsx(rows), 'l.xlsx');
    expect(grid.flat()).toContain('70');
    expect(grid.flat()).toContain('100');
  });

  it('xlsx endpoints reuse the CSV export gates; bookings-counts xlsx shares rows', () => {
    const fin = read('finance/finance.module.ts');
    for (const route of [
      'export/report.xlsx',
      'export/ledger.xlsx',
      'export/costs.xlsx',
    ]) {
      expect(fin).toContain(`@Get('${route}')`);
    }
    expect(fin).toContain('assertCanExport(user)');
    const admin = read('admin/admin.module.ts');
    expect(admin).toContain('reports/bookings-counts.xlsx');
    expect(admin).toContain('bookingsCountsRows');
    const fe = readFe();
    expect(fe).toContain('wfinExportXlsx');
    expect(fe).toContain('w14ReportsExportXlsx');
  });

  it('generic xlsx writer: numeric cells, sheet-name sanitising, >26 columns', () => {
    const buf = buildXlsx([
      {
        name: 'ورقة/غير:صالحة*جدًا-طويلة-أكتر-من-واحد-وتلاتين-حرف',
        rows: [Array.from({ length: 30 }, (_, i) => i), ['=SUM(A1:A2)', -5]],
        headerRow: true,
      },
    ]);
    const grid = parseXlsx(buf);
    expect(grid[0][29]).toBe('29');
    expect(grid[1][0]).toBe("'=SUM(A1:A2)");
    expect(grid[1][1]).toBe('-5');
  });
});
