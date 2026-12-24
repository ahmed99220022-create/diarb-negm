// D24-12 explicitTermsEdit (regenerated over 805c687d, where the
// pending fee_change clear was unconditional and null
// commissionPercent stored null). Textual pins; service needs DB.
import { readFileSync } from 'fs';
import { join } from 'path';

const catalog = readFileSync(
  join(__dirname, 'catalog', 'catalog.module.ts'),
  'utf8',
);

describe('D24-12 explicitTermsEdit null/equal (textual pins)', () => {
  it('null is not an edit; equal commission/model is not an edit', () => {
    const at = catalog.indexOf('const explicitTermsEdit =');
    expect(at).toBeGreaterThan(-1);
    const body = catalog.slice(at, at + 600);
    expect(body).toContain('dto.amountMonthly != null');
    expect(body).toContain('dto.commissionPercent != null');
    expect(body).toContain(
      'Number(dto.commissionPercent) !== beforeTerms.commissionPercent',
    );
    expect(body).toContain('dto.revenueModel != null');
    expect(body).toContain('dto.revenueModel !== beforeTerms.revenueModel');
    expect(body).toContain('!!dto.planId');
    expect(catalog).toContain(
      "if (pending?.kind === 'fee_change' && explicitTermsEdit)",
    );
  });

  it('null commissionPercent no longer stores null / sets explicit', () => {
    expect(catalog).toContain('if (dto.commissionPercent != null) {');
    expect(catalog).not.toContain('if (dto.commissionPercent !== undefined) {');
  });

  it('amount/planId bound is stated, not silently claimed fixed', () => {
    expect(catalog).toContain('BOUND, not');
    expect(catalog).toContain('prevSubRow is');
  });
});
