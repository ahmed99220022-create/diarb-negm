// E2E clusters E-J (2026-12-22) — unit regressions for the pure
// fixes; dynamic representatives run in the e2e suites themselves.
// E: team permission resolution negatives (deny/expired stay empty).
// G: manual twin never overwritten; expense-category words translate.
// I: overnight working hours valid + status follows the window.
import { applyContentI18n } from './content-i18n';
import { validateVendorClosedInput, vendorClosedStatus } from './open-now';
import { effectiveTeamPermissions } from './rbac';
import { ratingFromUpdateReturning } from './reviews/reviews.module';

describe('G-cluster: manual translation twin', () => {
  it('source edit after a manual English edit keeps the manual text', () => {
    const e: Record<string, unknown> = {
      nameAr: 'كفتة مشوية على الفحم',
      nameEn: 'My Special Kofta',
    };
    const old = { nameAr: 'كفتة على الفحم', nameEn: 'My Special Kofta' };
    applyContentI18n(e, old);
    expect(e.nameEn).toBe('My Special Kofta');
    expect(e.nameAr).toBe('كفتة مشوية على الفحم');
  });

  it('generated twin still regenerates when the source changes', () => {
    const e: Record<string, unknown> = {
      nameAr: 'كفتة مشوية على الفحم',
      nameEn: 'Kofta on charcoal',
    };
    const old = { nameAr: 'كفتة على الفحم', nameEn: 'Kofta on charcoal' };
    applyContentI18n(e, old);
    expect(e.nameEn).toBe('Grilled Kofta on charcoal');
  });

  it('expense-category words translate instead of staying null', () => {
    const e: Record<string, unknown> = {
      name: 'مصروفات أكل 123456',
      nameAr: 'مصروفات أكل 123456',
      nameEn: null,
    };
    applyContentI18n(e);
    expect(typeof e.nameEn).toBe('string');
    expect(String(e.nameEn)).toContain('Expenses');
    expect(String(e.nameEn)).toContain('Food');
  });
});

describe('I-cluster: overnight working hours', () => {
  it('22:00-09:00 is accepted; 09:00-09:00 is rejected', () => {
    expect(
      validateVendorClosedInput({
        workingHours: { from: '22:00', to: '09:00' },
      }).workingHours,
    ).toEqual({ from: '22:00', to: '09:00' });
    expect(() =>
      validateVendorClosedInput({
        workingHours: { from: '09:00', to: '09:00' },
      }),
    ).toThrow();
    expect(() =>
      validateVendorClosedInput({
        workingHours: { from: '9:00', to: '22:00' },
      }),
    ).toThrow();
  });

  it('status: open late evening and small hours, closed midday', () => {
    const v = { workingHours: { from: '22:00', to: '09:00' } };
    // December Cairo = UTC+2.
    const at = (hh: number) => new Date(Date.UTC(2026, 11, 8, hh - 2, 0));
    expect(vendorClosedStatus(v, at(23)).closed).toBe(false);
    expect(vendorClosedStatus(v, at(3)).closed).toBe(false);
    expect(vendorClosedStatus(v, at(12)).closed).toBe(true);
  });
});

describe('E-cluster: team permissions stay fail-closed', () => {
  const base = {
    status: 'active',
    permissions: ['orders.view', 'orders.confirm_payment'],
    permissionWindows: [],
    expiresAt: null,
  };
  it('granted codes are effective for an active member', () => {
    expect(effectiveTeamPermissions(base)).toContain(
      'orders.confirm_payment',
    );
  });
  it('admin-only codes planted in the row never become effective', () => {
    expect(
      effectiveTeamPermissions({
        ...base,
        permissions: ['orders.view', 'admin.config'],
      }),
    ).toEqual(['orders.view']);
  });
  it('expired grant and inactive member grant nothing', () => {
    expect(
      effectiveTeamPermissions({
        ...base,
        expiresAt: new Date(Date.now() - 60_000),
      }),
    ).toEqual([]);
    expect(effectiveTeamPermissions({ ...base, status: 'inactive' })).toEqual(
      [],
    );
  });
});

describe('G-cluster: subscription plan period words', () => {
  it('monthly/annual plan names translate completely', () => {
    for (const nameAr of ['اشتراك شهري 123', 'اشتراك سنوي 123']) {
      const e: Record<string, unknown> = { nameAr, nameEn: null };
      applyContentI18n(e);
      expect(typeof e.nameEn).toBe('string');
      expect(String(e.nameEn)).toContain('Subscription');
    }
  });
});

describe('J-cluster: rating UPDATE…RETURNING unwrap', () => {
  it('real PG tuple [rows, affected] yields the rating', () => {
    expect(
      ratingFromUpdateReturning([[{ ratingCount: 1, ratingAvg: '5.00' }], 1]),
    ).toEqual({ ratingAvg: 5, ratingCount: 1 });
  });
  it('bare rows array (unit mocks) still works; empty is null', () => {
    expect(
      ratingFromUpdateReturning([{ ratingCount: 2, ratingAvg: '4.50' }]),
    ).toEqual({ ratingAvg: 4.5, ratingCount: 2 });
    expect(ratingFromUpdateReturning([[], 0])).toBeNull();
    expect(ratingFromUpdateReturning([])).toBeNull();
  });
});
