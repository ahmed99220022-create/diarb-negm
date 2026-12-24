/**
 * Global gap P0 slice (2026-12-15, local only):
 * - approval numbering/pagination AFTER scope (finance approvals)
 * - scoped counters (dashboard counters stay inside scopeVendorId)
 * - refIds[i] openPayment ReferenceError
 * - dead payment simulation removed; DIARB10 coupon hint removed
 *   from the UI (the server coupon itself is unchanged).
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');
const fe = () =>
  readFileSync(join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');

describe('global gap P0 — approvals numbering after scope', () => {
  it('scoped approvals scan batches and slice only after scope filter', () => {
    const fin = src('finance/finance.module.ts');
    expect(fin).toContain('approval numbering AFTER scope');
    expect(fin).toContain('scopedApprovals');
    expect(fin).toContain('out.slice(offset, offset + limit)');
    expect(fin).toContain('.take(batchSize)');
    expect(fin).toContain('.skip(scanOffset)');
    // The old SQL-page-before-scope-filter shape is gone from approvals.
    const approvals = fin.slice(
      fin.indexOf('listApprovalsInternal'),
      fin.indexOf('GET /finance/receivables'),
    );
    expect(approvals).not.toContain('.take(limit)');
    expect(approvals).not.toContain('.skip(offset)');
  });
});

describe('global gap P0 — scoped counters', () => {
  it('dashboard counters count inside scopeVendorId, users hidden when scoped', () => {
    const admin = src('admin/admin.module.ts');
    expect(admin).toContain(
      'vis.users && !scope ? this.users.count() : Promise.resolve(null)',
    );
    expect(admin).toContain('scope ? { vendorId: In(scope) } : {}');
    expect(admin).toContain(
      "scope\n              ? { vendorId: In(scope), status: 'cancelled' }",
    );
    expect(admin).toContain('duesSummary(eff.scopeVendorId)');
  });
});

describe('global gap P0 — frontend payment dead code + coupon hint', () => {
  it('openPayment awaiting check uses real refIds, never undefined i', () => {
    const html = fe();
    expect(html).not.toContain('awaitingPaymentFor(ctx.refIds[i])');
    expect(html).toContain(
      'ctx.refIds.some(function(_rid){ return awaitingPaymentFor(_rid); })',
    );
  });

  it('dead payment simulation functions are removed, no caller remains', () => {
    const html = fe();
    for (const fn of [
      'payAttempt',
      'applyPaid',
      'completePending',
      'showPayPending',
      'showPayFailed',
      'showPayReceipt',
      'receiptHTML',
    ]) {
      expect(html).not.toContain(`function ${fn}(`);
      expect(html).not.toContain(`${fn}(`);
    }
    expect(html).not.toContain('محاكاة تأكيد المزوّد');
    expect(html).not.toContain('فشلت عملية الدفع (محاكاة)');
    // Real server receipt paths stay.
    expect(html).toContain('function openPayment(ctx)');
    expect(html).toContain('function openSubPayment(ctx)');
  });

  it('DIARB10 hint is gone from cart/banner UI (coupon field stays)', () => {
    const html = fe();
    expect(html).not.toContain('جرّب DIARB10');
    expect(html).not.toContain('جرّب كوبون DIARB10');
    expect(html).toContain('id="co-coupon"');
    expect(html).toContain('كوبون خصم (تديره الإدارة)');
  });
});
