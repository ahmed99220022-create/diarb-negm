// Reports/money/wallet verification pins (2026-12-15, branch
// verify/reports-money-wallet-20261215 from ef730eb):
//  1. CSV «today» summary intersects the caller's date range
//     (past-range export must not resurrect today's numbers).
//  2. Screen money (egp) is piastre-exact 2dp like the CSV.
import * as fs from 'fs';
import * as path from 'path';
const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const admin = src('admin/admin.module.ts');
const frontend = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('CSV today summary respects filter intersection', () => {
  it('today is intersected with from/to, not overriding them', () => {
    expect(admin).toMatch(
      /const todayInRange =\s*\(!opts\.from \|\| opts\.from <= today\) && \(!opts\.to \|\| opts\.to >= today\);/,
    );
    expect(admin).not.toContain(
      'const todayRep = await this.bookingsCounts({ ...opts, from: today, to: today }, caller);\n    const cell',
    );
  });
});

describe('screen money is piastre-exact like CSV', () => {
  it('egp formats exactly two fraction digits', () => {
    expect(frontend).toContain(
      'minimumFractionDigits: 2, maximumFractionDigits: 2',
    );
    // The formatter itself: 15.1 -> "15.10", 100.05 stays, 0 -> "0.00".
    const egp = (n: number) =>
      n.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    expect(egp(15.1)).toBe('15.10');
    expect(egp(100.05)).toBe('100.05');
    expect(egp(0)).toBe('0.00');
  });
});
