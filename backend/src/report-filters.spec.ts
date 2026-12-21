import {
  resolveReportFilters,
  parseClockTime,
  financeRowMatches,
  hasNarrowReportFilters,
  resolveCategoryId,
  assertScalarReportFilters,
  courierByOrderId,
  pickOrderDelivery,
} from './report-filters';

const data = {
  vendors: [
    {
      id: 'v1',
      ownerId: 'u1',
      categoryId: 'cat-rest',
      nameAr: 'مطعم الشيف',
      nameEn: 'Chef',
    },
    {
      id: 'v2',
      ownerId: 'u1',
      categoryId: 'cat-pharm',
      nameAr: 'صيدلية الشيف',
      nameEn: null,
    },
    {
      id: 'v3',
      ownerId: 'u2',
      categoryId: 'cat-rest',
      nameAr: 'محل النور',
      nameEn: null,
    },
  ],
  categories: [
    { id: 'cat-rest', slug: 'restaurants', nameAr: 'المطاعم' },
    { id: 'cat-pharm', slug: 'pharmacies', nameAr: 'الصيدليات' },
  ],
  users: [
    { id: 'u1', fullName: 'أحمد الشيف' },
    { id: 'u2', fullName: 'محمود النور' },
    { id: 'u3', fullName: 'عميل الاختبار' },
    { id: 'u4', fullName: 'مندوب الشركة' },
    { id: 'u5', fullName: 'مندوب حر' },
  ],
  couriers: [
    {
      id: 'c1',
      userId: 'u4',
      company: 'شركة التوصيل السريع',
      companyId: 'co1',
    },
    { id: 'c2', userId: 'u5', company: null, companyId: null },
  ],
  companies: [{ id: 'co1', name: 'شركة التوصيل السريع' }],
};

describe('report-filters (Phase8-A)', () => {
  it('no filters = inactive', () => {
    const r = resolveReportFilters({}, data);
    expect(r.vendorNameIds).toBeNull();
    expect(r.customerIds).toBeNull();
    expect(r.courierIds).toBeNull();
    expect(r.narrowActive).toBe(false);
  });
  it('vendorName matches owner across ALL his activities (multi-activity)', () => {
    expect(
      [
        ...resolveReportFilters({ vendorName: 'أحمد' }, data).vendorNameIds!,
      ].sort(),
    ).toEqual(['v1', 'v2']);
  });
  it('activity matches business name only, intersected with vendorName', () => {
    expect([
      ...resolveReportFilters({ activity: 'صيدلية' }, data).vendorNameIds!,
    ]).toEqual(['v2']);
    expect([
      ...resolveReportFilters({ vendorName: 'محمود', activity: 'صيدلية' }, data)
        .vendorNameIds!,
    ]).toEqual([]);
    expect([
      ...resolveReportFilters({ activityId: 'v3' }, data).vendorNameIds!,
    ]).toEqual(['v3']);
  });
  it('unknown name matches nothing, never everything', () => {
    expect(
      resolveReportFilters({ vendorName: 'لا يوجد' }, data).vendorNameIds!.size,
    ).toBe(0);
    expect(
      resolveReportFilters({ customerName: 'لا يوجد' }, data).customerIds,
    ).toEqual([]);
    expect(
      resolveReportFilters({ companyName: 'لا يوجد' }, data).courierIds,
    ).toEqual([]);
  });
  it('customer by id and by name intersect', () => {
    expect(
      resolveReportFilters({ customerId: 'u3' }, data).customerIds,
    ).toEqual(['u3']);
    expect(
      resolveReportFilters({ customerName: 'عميل' }, data).customerIds,
    ).toEqual(['u3']);
    expect(
      resolveReportFilters({ customerId: 'u3', customerName: 'محمود' }, data)
        .customerIds,
    ).toEqual([]);
  });
  it('courier by row id, user id and name', () => {
    expect(resolveReportFilters({ courierId: 'c1' }, data).courierIds).toEqual([
      'c1',
    ]);
    expect(resolveReportFilters({ courierId: 'u4' }, data).courierIds).toEqual([
      'c1',
    ]);
    expect(
      resolveReportFilters({ courierName: 'مندوب الشركة' }, data).courierIds,
    ).toEqual(['c1']);
  });
  it('company by id/name; حر = freelance only; courier+company intersect', () => {
    expect(resolveReportFilters({ companyId: 'co1' }, data).courierIds).toEqual(
      ['c1'],
    );
    expect(
      resolveReportFilters({ companyName: 'السريع' }, data).courierIds,
    ).toEqual(['c1']);
    expect(
      resolveReportFilters({ companyName: 'حر' }, data).courierIds,
    ).toEqual(['c2']);
    expect(
      resolveReportFilters({ courierId: 'c2', companyId: 'co1' }, data)
        .courierIds,
    ).toEqual([]);
  });
  it('companyId ∩ companyName is a true intersection (never OR-union)', () => {
    // Both supplied and agreeing -> the company courier.
    expect(
      resolveReportFilters({ companyId: 'co1', companyName: 'السريع' }, data)
        .courierIds,
    ).toEqual(['c1']);
    // Disagreeing name -> nothing, not the union.
    expect(
      resolveReportFilters({ companyId: 'co1', companyName: 'لا يوجد' }, data)
        .courierIds,
    ).toEqual([]);
    // «حر» must not ignore a supplied companyId.
    expect(
      resolveReportFilters({ companyId: 'co1', companyName: 'حر' }, data)
        .courierIds,
    ).toEqual([]);
    expect(
      resolveReportFilters(
        { companyId: 'unknown-co', companyName: 'السريع' },
        data,
      ).courierIds,
    ).toEqual([]);
    // Courier ∩ companyId ∩ companyName all intersect.
    expect(
      resolveReportFilters(
        { courierId: 'c2', companyId: 'co1', companyName: 'السريع' },
        data,
      ).courierIds,
    ).toEqual([]);
  });
  it('clock time validation', () => {
    expect(parseClockTime('09:05')).toBe('09:05');
    expect(parseClockTime('')).toBeNull();
    expect(() => parseClockTime('25:00')).toThrow();
    expect(() => parseClockTime('9am')).toThrow();
    expect(() =>
      resolveReportFilters({ timeFrom: '18:00', timeTo: '09:00' }, data),
    ).toThrow();
    expect(resolveReportFilters({ timeFrom: '09:00' }, data).narrowActive).toBe(
      true,
    );
  });
});

describe('financeRowMatches (Slice B finance report/ledger filters)', () => {
  const orderRow = {
    vendorId: 'v1',
    customerId: 'u3',
    courierId: 'c1',
    companyId: null,
    time: '10:30',
  };
  const costRow = {
    vendorId: null,
    customerId: null,
    courierId: null,
    companyId: null,
    time: '',
  };
  const companyPayRow = {
    vendorId: null,
    customerId: null,
    courierId: null,
    companyId: 'co1',
    time: '09:00',
  };
  it('hasNarrowReportFilters detects every dimension', () => {
    expect(hasNarrowReportFilters({})).toBe(false);
    expect(hasNarrowReportFilters({ vendorName: ' ' })).toBe(false);
    for (const k of [
      'vendorName',
      'activity',
      'activityId',
      'vendorId',
      'ownerId',
      'category',
      'customerId',
      'customerName',
      'courierId',
      'courierName',
      'companyId',
      'companyName',
      'company',
      'timeFrom',
      'timeTo',
    ]) {
      expect(hasNarrowReportFilters({ [k]: 'x' })).toBe(true);
    }
  });
  it('vendor/activity/customer intersect on row attribution', () => {
    expect(
      financeRowMatches(
        resolveReportFilters({ vendorName: 'أحمد' }, data),
        orderRow,
      ),
    ).toBe(true);
    expect(
      financeRowMatches(
        resolveReportFilters({ activity: 'صيدلية' }, data),
        orderRow,
      ),
    ).toBe(false);
    expect(
      financeRowMatches(
        resolveReportFilters({ customerName: 'عميل' }, data),
        orderRow,
      ),
    ).toBe(true);
    expect(
      financeRowMatches(
        resolveReportFilters({ customerName: 'محمود' }, data),
        orderRow,
      ),
    ).toBe(false);
    // Unattributed rows never match a supplied filter.
    expect(
      financeRowMatches(
        resolveReportFilters({ vendorName: 'أحمد' }, data),
        costRow,
      ),
    ).toBe(false);
    expect(
      financeRowMatches(
        resolveReportFilters({ customerName: 'عميل' }, data),
        costRow,
      ),
    ).toBe(false);
  });
  it('courier/company: company-only matches company payment rows, courier+company does not', () => {
    expect(
      financeRowMatches(
        resolveReportFilters({ courierName: 'مندوب الشركة' }, data),
        orderRow,
      ),
    ).toBe(true);
    expect(
      financeRowMatches(
        resolveReportFilters({ companyName: 'حر' }, data),
        orderRow,
      ),
    ).toBe(false);
    expect(
      financeRowMatches(
        resolveReportFilters({ companyName: 'السريع' }, data),
        orderRow,
      ),
    ).toBe(true);
    expect(
      financeRowMatches(
        resolveReportFilters({ companyId: 'co1' }, data),
        companyPayRow,
      ),
    ).toBe(true);
    expect(
      financeRowMatches(
        resolveReportFilters({ companyName: 'حر' }, data),
        companyPayRow,
      ),
    ).toBe(false);
    expect(
      financeRowMatches(
        resolveReportFilters({ courierId: 'c1', companyId: 'co1' }, data),
        companyPayRow,
      ),
    ).toBe(false);
    expect(
      financeRowMatches(
        resolveReportFilters({ companyName: 'لا يوجد' }, data),
        orderRow,
      ),
    ).toBe(false);
  });
  it('A2-06 vendorId/ownerId/category narrow and intersect (were echoed, never applied)', () => {
    expect([
      ...resolveReportFilters({ vendorId: 'v1' }, data).vendorNameIds!,
    ]).toEqual(['v1']);
    // vendorId as owning user id = all his activities.
    expect(
      [...resolveReportFilters({ vendorId: 'u1' }, data).vendorNameIds!].sort(),
    ).toEqual(['v1', 'v2']);
    expect([
      ...resolveReportFilters({ ownerId: 'u2' }, data).vendorNameIds!,
    ]).toEqual(['v3']);
    expect(
      [
        ...resolveReportFilters({ category: 'restaurants' }, data)
          .vendorNameIds!,
      ].sort(),
    ).toEqual(['v1', 'v3']);
    expect([
      ...resolveReportFilters({ category: 'cat-pharm' }, data).vendorNameIds!,
    ]).toEqual(['v2']);
    expect(
      [
        ...resolveReportFilters({ category: 'المطاعم' }, data).vendorNameIds!,
      ].sort(),
    ).toEqual(['v1', 'v3']);
    expect(
      resolveReportFilters({ category: 'no-such' }, data).vendorNameIds!.size,
    ).toBe(0);
    // RC 2026-12-17 (Python R15): singular + frontend local key must
    // resolve here too — the narrow filter used to intersect a
    // category the admin context had resolved down to zero rows.
    expect([
      ...resolveReportFilters({ category: 'pharmacy' }, data).vendorNameIds!,
    ]).toEqual(['v2']);
    expect(
      [
        ...resolveReportFilters({ category: 'food' }, data).vendorNameIds!,
      ].sort(),
    ).toEqual(['v1', 'v3']);
    expect(resolveCategoryId('pharmacy', data.categories)).toBe('cat-pharm');
    expect(resolveCategoryId('food', data.categories)).toBe('cat-rest');
    expect(resolveCategoryId('grocery', data.categories)).toBeNull();
    expect(resolveCategoryId('zzz-no-such', data.categories)).toBeNull();
    expect(
      resolveReportFilters({ vendorId: 'no-such' }, data).vendorNameIds!.size,
    ).toBe(0);
    expect([
      ...resolveReportFilters({ category: 'restaurants', ownerId: 'u1' }, data)
        .vendorNameIds!,
    ]).toEqual(['v1']);
    expect(
      financeRowMatches(
        resolveReportFilters({ category: 'pharmacies' }, data),
        orderRow,
      ),
    ).toBe(false);
  });
  it('time window inclusive; timeless rows excluded under a time filter', () => {
    const f = resolveReportFilters(
      { timeFrom: '10:30', timeTo: '10:30' },
      data,
    );
    expect(financeRowMatches(f, orderRow)).toBe(true);
    expect(financeRowMatches(f, costRow)).toBe(false);
    expect(
      financeRowMatches(
        resolveReportFilters({ timeFrom: '10:31' }, data),
        orderRow,
      ),
    ).toBe(false);
  });
});

describe('adv-extra reports 2026-12-21', () => {
  it('P2-3: repeated/bracket filter params throw INVALID_REPORT_FILTER_PARAM, not TypeError', () => {
    const bad = { vendorId: ['a', 'b'] } as never;
    expect(() => assertScalarReportFilters(bad)).toThrow(
      'INVALID_REPORT_FILTER_PARAM:vendorId',
    );
    expect(() => resolveReportFilters(bad, data)).toThrow(
      'INVALID_REPORT_FILTER_PARAM',
    );
    expect(() =>
      hasNarrowReportFilters({ vendorName: { x: 1 } } as never),
    ).toThrow('INVALID_REPORT_FILTER_PARAM:vendorName');
    expect(() => parseClockTime(['10:00'] as never)).toThrow(
      'INVALID_REPORT_FILTER_PARAM',
    );
    expect(() => resolveCategoryId(['food'] as never, data.categories)).toThrow(
      'INVALID_REPORT_FILTER_PARAM',
    );
    // scalar + absent stay fine
    expect(() =>
      assertScalarReportFilters({ vendorId: 'v1', from: undefined }),
    ).not.toThrow();
  });

  it('P1-2: group members attributed, cancelled never, deterministic pick', () => {
    const deliveries = [
      // group job: anchor o1, member o2 — same courier
      {
        id: 'd1',
        orderId: 'o1',
        groupOrderIds: ['o1', 'o2'],
        courierId: 'c1',
        status: 'delivered',
        createdAt: '2026-12-21T09:00:00Z',
      },
      // reassignment on o3: cancelled A, delivered B (B listed FIRST
      // so "last row wins" would wrongly pick A)
      {
        id: 'd3',
        orderId: 'o3',
        groupOrderIds: ['o3'],
        courierId: 'cB',
        status: 'delivered',
        createdAt: '2026-12-21T11:00:00Z',
      },
      {
        id: 'd2',
        orderId: 'o3',
        groupOrderIds: ['o3'],
        courierId: 'cA',
        status: 'cancelled',
        createdAt: '2026-12-21T10:00:00Z',
      },
      // o4: pending newer vs delivered older — delivered wins
      {
        id: 'd5',
        orderId: 'o4',
        groupOrderIds: ['o4'],
        courierId: 'cNew',
        status: 'pending',
        createdAt: '2026-12-21T12:00:00Z',
      },
      {
        id: 'd4',
        orderId: 'o4',
        groupOrderIds: ['o4'],
        courierId: 'cOld',
        status: 'delivered',
        createdAt: '2026-12-21T08:00:00Z',
      },
    ];
    const byOrder = courierByOrderId(deliveries, [
      'o1',
      'o2',
      'o3',
      'o4',
      'o5',
    ]);
    expect(byOrder.get('o1')).toBe('c1');
    expect(byOrder.get('o2')).toBe('c1'); // non-anchor member kept
    expect(byOrder.get('o3')).toBe('cB'); // not cancelled cA
    expect(byOrder.get('o4')).toBe('cOld');
    expect(byOrder.has('o5')).toBe(false);
    expect(pickOrderDelivery(deliveries, 'o2')?.id).toBe('d1');
    // order of rows must not change the answer
    const reversed = courierByOrderId([...deliveries].reverse(), [
      'o1',
      'o2',
      'o3',
      'o4',
    ]);
    expect([...reversed.entries()].sort()).toEqual(
      [...byOrder.entries()].filter(([k]) => k !== 'o5').sort(),
    );
  });
});
