// Prio-reports audit (2026-12-15, base 7cde92f) — regression pins.
// 1) bookings-counts.csv dropped halls/lessons/outings/rental section
//    rows and refundsOwed/pendingOwed columns, so the file could not
//    reconcile with the JSON report/screen to the piastre.
// 2) employee-commissions report summed money with plain floats.
// 3) finance resolveScope platform-wide budget branch lacked an
//    explicit !scopeVendorId guard (defence in depth).
import * as fs from 'fs';
import * as path from 'path';
import { sumMoney } from './money';

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');

describe('prio-reports fixes', () => {
  it('CSV carries every windows section + owed columns', () => {
    const s = read('admin/admin.module.ts');
    for (const label of ['قاعات', 'دروس', 'خروجات وألعاب', 'تأجير سيارات']) {
      expect(s).toContain(`line(['${label}'`);
    }
    expect(s).toContain('formatMoney(r.refundsOwed), formatMoney(r.pendingOwed)');
    expect(s).toContain('formatMoney(rep.totals.refundsOwed), formatMoney(rep.totals.pendingOwed)');
    expect(s).toContain("line(['مستردات معتمدة لسه ما اتدفعتش (مستحقة على الأنشطة)', formatMoney(rep.totals.refundsOwed)])");
    // secSum includes the four restored sections.
    expect(s).toMatch(/sec\(w\)\.halls\s*\n\s*\+ sec\(w\)\.lessons \+ sec\(w\)\.outings \+ sec\(w\)\.rental/);
  });

  it('employee-commission totals sum in exact piastres', () => {
    const s = read('ops/ops.module.ts');
    expect(s).toContain("import { sumMoney } from '../money';");
    expect(s).toContain('commission: sumMoney(perVendor.map((v) => v.commission))');
    expect(s).toContain('commission: sumMoney([grand.commission, tot.commission])');
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney([100.01, 0.02, 999.97])).toBe(1100);
  });

  it('finance platform-wide budget scope excludes scoped employees', () => {
    const s = read('finance/finance.module.ts');
    expect(s).toContain(
      "if (!eff.scopeVendorId && (eff.permissions.includes('budget.view') || eff.permissions.includes('budget.manage')))",
    );
  });
});
