// Product-rules deep audit 2026-12-15 (local synthetic only):
// 19 sections/18 guest, free classifieds twice, cars, no-payment
// sections, guest phone hidden, Excel 12-step, AI image OFF pending
// approval, price>0, points hidden owner-only, no delete-account,
// one email/mobile one account, multi-activity isolation.
import { readFileSync } from 'fs';
import { join } from 'path';
import { CATEGORIES_19 } from './seed';
import {
  NO_PAYMENT_CATEGORY_SLUGS,
  commissionCanAccrueForSection,
} from './commission';
import { FREE_LISTINGS_LIMIT, countFreeListingsUsed } from './free-listings';
import { productContractError } from './product-contract';
import {
  aiImageConfigFromEnv,
  aiImagePublishable,
  aiImageTransition,
} from './ai-product-image';
import {
  PRODUCT_IMPORT_HEADERS,
  buildProductTemplateXlsx,
} from './catalog/product-excel';

const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');
const FE = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('product rules audit 2026-12-15', () => {
  it('19 sections, news hidden by default => 18 guest; guest API filters inactive', () => {
    expect(CATEGORIES_19).toHaveLength(19);
    expect(new Set(CATEGORIES_19.map((c) => c[0])).size).toBe(19);
    const catalog = src('catalog/catalog.module.ts');
    // R3 EN residue: rows pass through fillContentI18nOnRead (shallow
    // copy, isActive preserved) before the same guest filter.
    expect(catalog).toContain(
      'const filled = rows.map((c) =>\n      fillContentI18nOnRead(c as unknown as Record<string, unknown>),\n    );',
    );
    expect(catalog).toContain(
      'return requester\n      ? filled\n      : filled.filter((c) => (c as { isActive?: boolean }).isActive !== false);',
    );
    expect(catalog).toContain(
      '@UseGuards(OptionalJwtGuard)\n  @Get()\n  list(@CurrentUser() u?: AuthedUser)',
    );
    expect(FE).toContain('newsVisible: false');
  });

  it('free classifieds twice: limit 2 shared, rejected/banned do not consume', () => {
    expect(FREE_LISTINGS_LIMIT).toBe(2);
    const ads = [
      { kind: 'listing', adType: 'شقة للبيع', status: 'approved' },
      { kind: 'listing', adType: 'سيارات ومركبات', status: 'pending' },
      { kind: 'listing', adType: 'شقة للبيع', status: 'rejected' },
      { kind: 'campaign', adType: 'شقة للبيع', status: 'approved' },
    ];
    expect(countFreeListingsUsed(ads, 'estate-id', 'cars-id')).toBe(2);
  });

  it('classifieds single merged activity cannot be duplicated by name', () => {
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain('twins.some((t) => t.id !== excludeVendorId)');
    // create paths pass no exclude id; existing-row paths pass theirs
    expect(catalog).toContain(
      'await this.assertClassifiedsSingleActivity(dto.categoryId, dto.nameAr);',
    );
    expect(catalog).toContain(
      'await this.assertClassifiedsSingleActivity(catId, v.nameAr, id);',
    );
  });

  it('no in-app payment: real-estate/jobs/gov/classifieds/news/contact cars; rental only paid cars', () => {
    expect([...NO_PAYMENT_CATEGORY_SLUGS]).toEqual([
      'real-estate',
      'jobs',
      'government',
      'classifieds',
      'news',
      'cars',
    ]);
    expect(commissionCanAccrueForSection('cars', 'used')).toBe(false);
    expect(commissionCanAccrueForSection('cars', 'workshop')).toBe(false);
    expect(commissionCanAccrueForSection('cars', 'rental')).toBe(true);
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain(
      'resourceBookingAllowedInCategory(_bkCat.slug, vendor.carsKind, r.type)',
    );
    expect(commerce).toContain('isNoPaymentCategorySlug(_svcCat.slug)');
  });

  it('guest phone hidden on vendor, ad and job-seeker reads', () => {
    expect(src('catalog/catalog.module.ts')).toContain(
      'phone: phoneVisible ? v.phone : null',
    );
    expect(src('ops/ops.module.ts')).toContain(
      'contactPhone: contactVisible ? a.contactPhone : null',
    );
    expect(src('jobs/jobs.module.ts')).toContain(
      'phone: phoneVisible ? (s.phone ?? null) : null',
    );
  });

  it('Excel mandatory: 14 columns (12 + optional EN name/description) + 12-step template instructions', () => {
    expect(PRODUCT_IMPORT_HEADERS).toHaveLength(14);
    expect(PRODUCT_IMPORT_HEADERS[12]).toContain('بالإنجليزية');
    expect(PRODUCT_IMPORT_HEADERS[13]).toContain('بالإنجليزية');
    const tpl = buildProductTemplateXlsx();
    expect(tpl.length).toBeGreaterThan(1000);
    expect(src('catalog/product-excel.ts')).toContain('١٢)');
  });

  it('AI image OFF by default, publishable only after explicit approval', () => {
    expect(aiImageConfigFromEnv({}).enabled).toBe(false);
    expect(
      aiImageConfigFromEnv({ AI_PRODUCT_IMAGE_ENABLED: 'true' }).enabled,
    ).toBe(false);
    expect(aiImagePublishable('preview')).toBe(false);
    expect(aiImagePublishable('approved')).toBe(true);
    expect(aiImageTransition('preview', 'approve')).toBe('approved');
    expect(aiImageTransition('generating', 'approve')).toBeNull();
  });

  it('product price > 0 on the shared contract', () => {
    expect(productContractError({ nameAr: 'x', price: 0 })).toBeTruthy();
    expect(productContractError({ nameAr: 'x', price: -5 })).toBeTruthy();
    expect(productContractError({ nameAr: 'x', price: 0.001 })).toBeTruthy();
    expect(productContractError({ nameAr: 'x', price: 10 })).toBeNull();
  });

  it('points hidden owner-only; no delete-account button; one email/mobile', () => {
    expect(FE).toContain('loyalty: {visible:false');
    expect(FE).not.toContain('حذف الحساب');
    // «حذف حسابي» appears only as an assistant keyword + the
    // explanation that no such button exists — never as a button.
    expect(FE).not.toContain('>احذف حسابي<');
    expect(FE).toContain('مفيش زر مسح حساب داخل التطبيق');
    const entities = src('entities.ts');
    expect(entities).toContain("@Index(['phone'], { unique: true })");
    expect(entities).toContain("@Index(['email'], { unique: true })");
    // admin email edit canonicalises case (audit fix)
    expect(src('admin/admin.module.ts')).toContain(
      'rawEmail ? rawEmail.toLowerCase() : null',
    );
    expect(src('ops/ops.module.ts')).toContain(
      'dto.email?.trim().toLowerCase() || null',
    );
  });

  it('multi-activity: vendor rows are per-activity, dedup only same owner+section+name', () => {
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain(
      'where: { ownerId, categoryId: dto.categoryId, nameAr: dto.nameAr }',
    );
    expect(src('ops/ops.module.ts')).toContain('hasActivatedVendorPowers');
  });
});
