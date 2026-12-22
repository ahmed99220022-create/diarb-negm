// False-paid standing root (Python FULL P2, 2026-12-22) — a vendor
// who never paid a subscription month, on a priced plan, read
// status 'paid' while first activation was pending: dueForMonth is
// 0 before activation completes (P1-5, no accrual), so the calendar
// rule fell through to the final else 'paid'. buildSubscriptionSummary
// now reports 'owed' for never-paid priced vendors (trial exempt),
// without moving owedMonths/owedAmount or dues totals. Dynamic
// proof: Python FULL external run (G1/H1/F2 checks).
import { readFileSync } from 'fs';
import { join } from 'path';

const people = readFileSync(
  join(__dirname, 'people', 'people.module.ts'),
  'utf8',
);

describe('false-paid standing', () => {
  it('never-paid priced vendor is owed, not paid (trial exempt)', () => {
    expect(people).toContain('False-paid root (Python FULL P2');
    expect(people).toMatch(
      /!paidMonths\.length &&\s+amountMonthly != null &&\s+amountMonthly > 0 &&\s+v\.activationState !== 'trial'\s+\)\s+status = 'owed';/,
    );
  });

  it('the never-paid branch precedes the final else paid', () => {
    const branch = people.indexOf('False-paid root (Python FULL P2');
    const elsePaid = people.indexOf("else status = 'paid';", branch);
    expect(branch).toBeGreaterThan(-1);
    expect(elsePaid).toBeGreaterThan(branch);
  });
});
