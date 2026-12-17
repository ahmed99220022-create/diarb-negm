// Gap audit 2026-12-15: (1) dashboard/report counts must not leak
// money to roles without money/report permission; (2) audit-log
// details redacted recursively on every read surface.
import * as fs from 'fs';
import * as path from 'path';
import { redactAuditDetails } from './observability';
import { dashboardCounterVisibility } from './role-permissions';

interface RedactedAuditFacts {
  amount: number;
  method: string;
  paymentMethod: string;
  paymentStatus: string;
  orderNumber: string;
  receiptNumber: string;
  vendorId: string;
}

interface CyclicAuditDetails {
  a: number;
  ok: boolean;
  none: null;
  empty: string;
  self?: CyclicAuditDetails;
}

interface RedactedCyclicAuditDetails {
  a: number;
  ok: boolean;
  none: null;
}

describe('audit details recursive redaction', () => {
  it('masks secrets/tokens/passwords/phones/payment details at any depth', () => {
    const out = redactAuditDetails({
      amount: 250,
      method: 'wallet',
      paymentMethod: 'instapay',
      paymentStatus: 'paid',
      orderNumber: 'DN-1',
      receiptNumber: 'R-9',
      vendorId: 'v1',
      idempotencyKey: 'k-secret',
      nested: {
        password: 'hunter2',
        refreshToken: 'dnr.a.b',
        apiKey: 12345,
        phone: '01001234567',
        contact: { mobile: '+201001234567', email: 'a@b.com' },
        paymentDetails: {
          bankAccount: 'EG001234567890123456789',
          bankName: 'Bank',
          wallets: { vodafone: '01001234567' },
          instapay: 'chef@instapay',
        },
        cardNumber: '4111 1111 1111 1111',
        cvv: 123,
        iban: 'EG380019000500000000263180002',
      },
      list: [{ token: 'abc' }, { note: 'call 01001234567 or a@b.com' }],
      maskedOld: { bank: '***6789' },
    }) as RedactedAuditFacts;
    const s = JSON.stringify(out);
    for (const leak of [
      'hunter2',
      'dnr.a.b',
      '12345',
      '01001234567',
      'a@b.com',
      'EG001234567890123456789',
      'chef@instapay',
      '4111',
      'EG380019',
      'k-secret',
    ]) {
      expect(s).not.toContain(leak);
    }
    // Non-sensitive audit facts survive (approvals/report reconciliation).
    expect(out.amount).toBe(250);
    expect(out.method).toBe('wallet');
    expect(out.paymentMethod).toBe('instapay');
    expect(out.paymentStatus).toBe('paid');
    expect(out.orderNumber).toBe('DN-1');
    expect(out.receiptNumber).toBe('R-9');
    expect(out.vendorId).toBe('v1');
  });

  it('is cycle-safe and preserves null/boolean/empty', () => {
    const cyc: CyclicAuditDetails = { a: 1, ok: true, none: null, empty: '' };
    cyc.self = cyc;
    const out = redactAuditDetails(cyc) as RedactedCyclicAuditDetails;
    expect(out.a).toBe(1);
    expect(out.ok).toBe(true);
    expect(out.none).toBeNull();
    expect(JSON.stringify(out)).not.toContain('0100');
  });
});

describe('counts/money gate', () => {
  it('counter visibility: no money counter exists; users needs admin.reports', () => {
    expect(
      dashboardCounterVisibility(['orders.view', 'bookings.view']),
    ).toEqual({ users: false, orders: true, bookings: true });
    expect(
      dashboardCounterVisibility(['payments.view', 'wallet.view']),
    ).toEqual({ users: false, orders: false, bookings: false });
    expect(Object.keys(dashboardCounterVisibility(['*'])).sort()).toEqual([
      'bookings',
      'orders',
      'users',
    ]);
  });

  it('source guard: money report routes stay admin.reports-gated, counters scoped + veto-checked, audit reads redacted', () => {
    const read = (p: string) =>
      fs.readFileSync(path.join(__dirname, p), 'utf8');
    const admin = read('admin/admin.module.ts');
    for (const route of [
      'reports/bookings-counts',
      'reports/dues',
      'reports/revenue',
      'reports/bookings-counts.csv',
    ]) {
      expect(admin).toMatch(
        new RegExp(
          `@RequirePermissions\\('admin\\.reports'\\)\\s+@Get\\('${route.replace(/\//g, '\\/')}`,
        ),
      );
    }
    // Counters: scoped to scopeVendorId, custom-role codes only, and a
    // timed option-toggle veto (global/user disable) hides the counter
    // even though the route carries no @RequirePermissions metadata.
    const counters = admin.slice(
      admin.indexOf('async dashboardCounters'),
      admin.indexOf('async duesSummaryViaPeople'),
    );
    expect(counters).toContain('scopeVendorId');
    expect(counters).toContain('customRolePermissions');
    expect(counters).toContain('platformOptionVeto');
    expect(counters).not.toMatch(/revenue|amount|totalOwed|commission/);
    // Both audit read surfaces redact details recursively.
    expect(admin).toContain('details: redactAuditDetails(');
    const finance = read('finance/finance.module.ts');
    expect(finance).toContain('details: redactAuditDetails(');
  });
});
