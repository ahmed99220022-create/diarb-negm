// i18n8 stale-rest (2026-12-22): explicit limit of the i18n8 fix
// closed — stale manual twins are masked on every remaining
// customer/counterpart read path, not only products/vendors/
// categories/coupons/ads/news. Policy unchanged: ordinary reader
// gets original + language label (twin null), the author/owner/
// full manager keeps the stored manual text + stale marker, and
// the stored text itself is never modified. Synthetic rows only.
import * as fs from 'fs';
import * as path from 'path';
import { fillRowsWithStaleMask } from './content-i18n';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

const ID = '22222222-2222-4222-8222-222222222222';

/** ds stub whose lifecycle table holds one stale record per field. */
const staleDs = (fields: Record<string, string>) => ({
  query: jest.fn((_sql: string, params?: unknown[]) => {
    void params;
    return Promise.resolve(
      Object.entries(fields).map(([field, translatedText]) => ({
        entityId: ID,
        field,
        translatedText,
      })),
    );
  }),
});

// table, row (original + stale manual twin), twin field(s)
const CASES: Array<{
  table: string;
  row: Record<string, unknown>;
  twins: string[];
}> = [
  {
    table: 'banners',
    row: {
      id: ID,
      title: 'عرض جديد',
      titleEn: 'Old offer',
      text: 'خصم كبير',
      textEn: 'Old discount',
    },
    twins: ['titleEn', 'textEn'],
  },
  {
    table: 'jobs',
    row: {
      id: ID,
      title: 'محاسب',
      titleEn: 'Old accountant',
      companyName: 'شركة النور',
      companyNameEn: 'Old Co',
      description: 'خبرة سنتين',
      descriptionEn: 'Old desc',
      location: 'ديرب نجم',
      locationEn: 'Old place',
      type: 'دوام كامل',
      typeEn: 'Old type',
      salaryText: '٥٠٠٠ جنيه',
      salaryTextEn: 'Old salary',
      specialization: 'محاسبة',
      specializationEn: 'Old spec',
    },
    twins: [
      'titleEn',
      'companyNameEn',
      'descriptionEn',
      'locationEn',
      'typeEn',
      'salaryTextEn',
      'specializationEn',
    ],
  },
  {
    table: 'seeker_profiles',
    row: {
      id: ID,
      title: 'باحث عن عمل',
      titleEn: 'Old seeker',
      specialization: 'نجارة',
      specializationEn: 'Old carpentry',
      experience: 'عشر سنين',
      experienceEn: 'Old exp',
    },
    twins: ['titleEn', 'specializationEn', 'experienceEn'],
  },
  {
    table: 'bookable_resources',
    row: { id: ID, nameAr: 'دكتور أحمد', nameEn: 'Old doctor' },
    twins: ['nameEn'],
  },
  {
    table: 'delivery_companies',
    row: { id: ID, name: 'شركة السرعة', nameEn: 'Old Speed Co' },
    twins: ['nameEn'],
  },
  {
    table: 'subscription_plans',
    row: { id: ID, nameAr: 'الباقة الذهبية', nameEn: 'Old Gold' },
    twins: ['nameEn'],
  },
  {
    table: 'delivery_fees',
    row: { id: ID, placeName: 'قرية جديدة', placeNameEn: 'Old Village' },
    twins: ['placeNameEn'],
  },
  {
    table: 'service_requests',
    row: {
      id: ID,
      type: 'سباكة',
      typeEn: 'Old plumbing',
      area: 'المدينة',
      areaEn: 'Old area',
      description: 'تسريب في الحمام',
      descriptionEn: 'Old leak',
    },
    twins: ['typeEn', 'areaEn', 'descriptionEn'],
  },
  {
    table: 'notifications',
    row: {
      id: ID,
      titleAr: 'طلب جديد',
      titleEn: 'Old order',
      bodyAr: 'وصل طلبك',
      bodyEn: 'Old body',
    },
    twins: ['titleEn', 'bodyEn'],
  },
  {
    table: 'support_tickets',
    row: {
      id: ID,
      subject: 'مشكلة في الطلب',
      subjectEn: 'Old problem',
      description: 'الطلب اتأخر',
      descriptionEn: 'Old late',
    },
    twins: ['subjectEn', 'descriptionEn'],
  },
  {
    table: 'ticket_replies',
    row: { id: ID, body: 'هنراجع الطلب', bodyEn: 'Old reply' },
    twins: ['bodyEn'],
  },
  {
    table: 'company_tasks',
    row: {
      id: ID,
      titleAr: 'مراجعة الحسابات',
      titleEn: 'Old review',
      description: 'قبل نهاية الشهر',
      descriptionEn: 'Old desc',
    },
    twins: ['titleEn', 'descriptionEn'],
  },
  {
    table: 'roles',
    row: {
      id: ID,
      name: 'مشرف',
      nameEn: 'Old supervisor',
      description: 'إشراف عام',
      descriptionEn: 'Old desc',
    },
    twins: ['nameEn', 'descriptionEn'],
  },
  {
    table: 'expense_categories',
    row: { id: ID, name: 'مواصلات', nameEn: 'Old transport' },
    twins: ['nameEn'],
  },
  {
    table: 'addresses',
    row: { id: ID, label: 'البيت', labelEn: 'Old home' },
    twins: ['labelEn'],
  },
];

describe('i18n8 stale-rest: every remaining entity masks stale twins', () => {
  it.each(CASES.map((c) => [c.table, c] as const))(
    '%s: customer read = original + label, stored twin untouched',
    async (_table, c) => {
      const fields = Object.fromEntries(
        c.twins.map((f) => [f, String(c.row[f])]),
      );
      const [out] = await fillRowsWithStaleMask(staleDs(fields), c.table, [
        { ...c.row },
      ]);
      for (const f of c.twins) {
        expect(out[f]).toBeNull();
        expect(out[`${f}TranslationStale`]).toBe(true);
        // stored manual text on the source row is never modified
        expect(c.row[f]).toBe(fields[f]);
      }
      expect(out.translationStaleFields).toEqual(
        expect.arrayContaining(c.twins),
      );
      // original text still present for the label fallback
      const original = Object.entries(c.row).find(
        ([k, v]) => !c.twins.includes(k) && k !== 'id' && typeof v === 'string',
      );
      expect(out[original![0]]).toBe(original![1]);
    },
  );

  it.each(CASES.map((c) => [c.table, c] as const))(
    '%s: privileged author/owner keeps text + marker',
    async (_table, c) => {
      const fields = Object.fromEntries(
        c.twins.map((f) => [f, String(c.row[f])]),
      );
      const [out] = await fillRowsWithStaleMask(
        staleDs(fields),
        c.table,
        [{ ...c.row }],
        true,
      );
      for (const f of c.twins) {
        expect(out[f]).toBe(fields[f]);
        expect(out[`${f}TranslationStale`]).toBe(true);
      }
    },
  );

  it('a newer manual edit is not masked by an old stale record', async () => {
    const [out] = await fillRowsWithStaleMask(
      staleDs({ titleEn: 'Old offer' }),
      'banners',
      [{ id: ID, title: 'عرض جديد', titleEn: 'New manual offer' }],
    );
    expect(out.titleEn).toBe('New manual offer');
    expect(out.translationStaleFields).toBeUndefined();
  });

  it('missing lifecycle table / no ds never breaks the read', async () => {
    const broken = {
      query: jest.fn(() => Promise.reject(new Error('no table'))),
    };
    const [a] = await fillRowsWithStaleMask(broken, 'jobs', [
      { id: ID, title: 'محاسب', titleEn: 'Accountant' },
    ]);
    expect(a.titleEn).toBe('Accountant');
    const [b] = await fillRowsWithStaleMask(null, 'jobs', [
      { id: ID, title: 'محاسب', titleEn: 'Accountant' },
    ]);
    expect(b.titleEn).toBe('Accountant');
  });
});

describe('i18n8 stale-rest: read paths are wired', () => {
  it('each module consumes stale state for its entities', () => {
    const expectWired = (file: string, tables: string[]) => {
      const src = read(file);
      expect(src).toContain('fillRowsWithStaleMask');
      for (const t of tables) expect(src).toContain(`'${t}'`);
    };
    expectWired('banners/banners.module.ts', ['banners']);
    expectWired('jobs/jobs.module.ts', ['jobs', 'seeker_profiles']);
    expectWired('commerce/commerce.module.ts', [
      'bookable_resources',
      'delivery_fees',
      'addresses',
    ]);
    expectWired('people/people.module.ts', [
      'delivery_companies',
      'subscription_plans',
      'notifications',
      'addresses',
    ]);
    expectWired('service-requests/service-requests.module.ts', [
      'service_requests',
    ]);
    expectWired('ops/ops.module.ts', [
      'support_tickets',
      'ticket_replies',
      'company_tasks',
    ]);
    expectWired('admin/admin.module.ts', ['roles', 'delivery_fees']);
    expectWired('finance/finance.module.ts', ['expense_categories']);
  });

  it('documented non-applicable twins never reach the customer', () => {
    // Reviews: presenter exposes the original comment only, never
    // commentEn — EN screen already gets original + label.
    const reviews = read('reviews/reviews.module.ts');
    const presentReview = reviews.slice(
      reviews.indexOf('function presentReview'),
      reviews.indexOf('function presentReview') + 500,
    );
    expect(presentReview).not.toContain('commentEn');
    // Order chat: messages expose body (original) only, never bodyEn.
    const commerce = read('commerce/commerce.module.ts');
    const chat = commerce.slice(
      commerce.indexOf('messages: rows.map'),
      commerce.indexOf('messages: rows.map') + 400,
    );
    expect(chat).not.toContain('bodyEn');
    // Order-item / recurring nameSnapshotEn and courier
    // coverageAreasEn / product sizesEn are not CONTENT_I18N_PAIRS:
    // snapshots are historical copies of what was ordered, array
    // twins are regenerated on every save — no manual stale record
    // exists for them, so there is nothing to mask.
    const contentI18n = read('content-i18n.ts');
    const pairs = contentI18n.slice(
      contentI18n.indexOf('CONTENT_I18N_PAIRS'),
      contentI18n.indexOf('function arabicTwinKey'),
    );
    expect(pairs).not.toContain('nameSnapshotEn');
    expect(pairs).not.toContain('coverageAreasEn');
    expect(pairs).not.toContain('sizesEn');
  });
});
