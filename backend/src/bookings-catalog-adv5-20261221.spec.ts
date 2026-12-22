// adv5 bookings/orders + catalog fix (2026-12-21): 6 P1 + 17 P2.
// Behavioural tests for the pure parts (translation gate/dictionary,
// scalar query params, generated-twin cap); source-contract tests
// for the DB-bound paths (no DB in unit runs — e2e NOT RUN here).
import * as fs from 'fs';
import * as path from 'path';
import {
  applyContentI18n,
  assessTranslationQuality,
  bilingualPair,
  translateArToEn,
  translateEnToAr,
  truncateAtWord,
} from './content-i18n';
import { scalarQueryParam } from './input-limits';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');
const catalog = () => read('catalog/catalog.module.ts');
const jobs = () => read('jobs/jobs.module.ts');
const html = () =>
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend/index.html'),
    'utf8',
  );

describe('ADV5 catalog P1-2 safety translation', () => {
  it('dosage example translates with meaning, complete', () => {
    const en = translateArToEn('قرص واحد كل ٨ ساعات');
    expect(en).not.toMatch(/Disk|Sa'at/i);
    expect(en).toMatch(/tablet/i);
    expect(en).toMatch(/hours/i);
    expect(assessTranslationQuality('قرص واحد كل ٨ ساعات', 'en').complete).toBe(
      true,
    );
  });
  it('allergy example translates with meaning, complete', () => {
    const en = translateArToEn('لا يصلح لمرضى الحساسية');
    expect(en).not.toMatch(/Yslh/i);
    expect(en).toMatch(/not suitable/i);
    expect(en).toMatch(/allergy/i);
    expect(
      assessTranslationQuality('لا يصلح لمرضى الحساسية', 'en').complete,
    ).toBe(true);
  });
  it('expiry example translates to Arabic with meaning, complete', () => {
    const ar = translateEnToAr('Best before 12 months from production');
    expect(ar).toContain('قبل');
    expect(ar).toContain('12');
    expect(ar).not.toMatch(/Best|before|months|production/i);
    expect(
      assessTranslationQuality('Best before 12 months from production', 'ar')
        .complete,
    ).toBe(true);
  });
  it('safety context + unknown word = incomplete, twin stays empty', () => {
    expect(
      assessTranslationQuality('ممنوع زعبوطي فلنكاتي', 'en').complete,
    ).toBe(false);
    expect(bilingualPair('ممنوع زعبوطي فلنكاتي', null).en).toBe('');
    expect(
      assessTranslationQuality('Do not take zorbax during pregnancy', 'ar')
        .complete,
    ).toBe(false);
  });
  it('known food still translates', () => {
    expect(translateArToEn('كفتة مشوية')).toBe('Grilled Kofta');
  });
});

describe('ADV5 catalog P1-1 scalar query params', () => {
  it('string passes, array takes first string, undefined stays', () => {
    expect(scalarQueryParam('abc')).toBe('abc');
    expect(scalarQueryParam(['a', 'b'])).toBe('a');
    expect(scalarQueryParam(undefined)).toBeUndefined();
    expect(scalarQueryParam(null)).toBeUndefined();
  });
  it('object / stringless array = Arabic 400', () => {
    expect(() => scalarQueryParam({ x: 'a' })).toThrow(/مش صحيحة/);
    expect(() => scalarQueryParam([1, 2])).toThrow(/مش صحيحة/);
  });
});

describe('ADV5 catalog P2-11 generated twin cap', () => {
  it('truncateAtWord caps at a word boundary', () => {
    expect(truncateAtWord('one two three', 7)).toBe('one two');
    expect(truncateAtWord('short', 255)).toBe('short');
  });
  it('applyContentI18n never generates a nameEn over 255', () => {
    const longAr = Array(60).fill('كفتة مشوية').join(' ');
    const entity: Record<string, unknown> = { nameAr: longAr, nameEn: null };
    applyContentI18n(entity);
    expect(
      typeof entity.nameEn === 'string' ? entity.nameEn.length : 0,
    ).toBeLessThanOrEqual(255);
  });
});

describe('ADV5 bookings/orders source contracts', () => {
  const src = commerce();
  it('P1-1 group fee: pickup/delivered never anchor, fee transfers', () => {
    expect(src).toContain("s.deliveryType !== 'pickup'");
    expect(src).toContain('UPDATE deliveries SET fee = $2');
    expect(src).toContain('void missedNearJoin;');
    expect(src).toContain('const groupFee = Math.max(');
  });
  it('P1-2 wallet reversal inside expiry transaction', () => {
    expect(src).toContain('reverseBookingWalletSpendTx');
    expect(src).toContain('COALESCE("walletCreditApplied", 0) > 0');
    expect(src).toContain('COALESCE("walletCreditApplied", 0) <= 0');
    expect(src).toContain('walletReversed');
  });
  it('P1-3 option veto on reschedule + emergency', () => {
    expect(src).toContain('assertOptionNotVetoed');
    expect(
      src.split("assertOptionNotVetoed(user, 'bookings.reschedule')").length,
    ).toBeGreaterThanOrEqual(3);
    expect(src).toContain('platformOptionVeto');
  });
  it('P2-1 replay presents as-is (no vendor/resource gate)', () => {
    const start = src.indexOf('private async presentPriorBooking');
    const end = src.indexOf('private async', start + 10);
    const body = src.slice(start, end);
    expect(body).not.toContain('isActivityFrozen');
    expect(body).not.toContain('مش نشط');
  });
  it('P2-2 content match + deleted-original 409', () => {
    expect(src).toContain('resourceBookingContentMatch');
    expect(src).toContain('serviceBookingContentMatch');
    expect(src).toContain('الحجز الأصلي المرتبط بمفتاح عدم التكرار');
    expect(src).toContain('dto.useWalletCredit === false');
  });
  it('P2-3 deleteOrder moves fee + voids pending partial offer', () => {
    expect(src).toContain("{ orderId, status: 'pending' }");
    expect(src).toContain("status: 'void', decidedAt: new Date()");
  });
  it('P2-4 caps recount under advisory lock inside tx', () => {
    expect(src.split('booking-caps:${user.id}').length).toBeGreaterThanOrEqual(
      3,
    );
    expect(src).toContain('assertUserBookingCaps(user.id, tx)');
  });
  it('P2-5 single order read slims receipts, hides idempotency key', () => {
    expect(src).toContain("receiptPhotoUrl: 'hasReceiptPhoto'");
    expect(src).toContain('idempotencyKey: undefined');
  });
});

describe('ADV5 catalog source contracts', () => {
  const src = catalog();
  it('P2-1 full category list is manage-gated', () => {
    expect(src).toContain("includes('categories.manage')");
  });
  it('P2-2 no guest owner-name / stranger owner-phone oracle', () => {
    expect(src).not.toContain('phoneExact');
    expect(src).toContain('no identity oracle');
  });
  it('P2-3 staff row obeys filters + page limit', () => {
    expect(src).toContain('pg.skip === 0');
    expect(src).toContain('vendorClosedStatus(scopeRow, new Date()).closed');
    expect(src).toContain('.slice(0, pg.take)');
  });
  it('P2-4 scoped staff / products.view read vendor products', () => {
    expect(src).toContain('mayReadVendorProducts');
    expect(src).toContain("'products.view'");
  });
  it('P2-5/P2-6 compare stock gate + pagination + hasMore', () => {
    expect(src).toContain('p."quantityType" = :openQty OR p.stock > 0');
    expect(src).toContain('X-Has-More');
    expect(src).toContain('parsePagination(page, 100, 100)');
    expect(src).toContain('parsePagination(page, 50, 100)');
  });
  it('P2-9 import preview fingerprint + invalid-only selection', () => {
    // previewFlow literal never existed in product (stale pin);
    // the real contract is the notify7/8 preview-record binding:
    // preview computes + stores + returns one fingerprint, confirm
    // recomputes it and requires that server record for this actor.
    const previewStart = src.indexOf('async previewImportProducts(');
    const confirmStart = src.indexOf('async importProducts(');
    const confirmEnd = src.indexOf(
      'private async storeImportPreviewRecord(',
    );
    expect(previewStart).toBeGreaterThan(-1);
    expect(confirmStart).toBeGreaterThan(previewStart);
    expect(confirmEnd).toBeGreaterThan(confirmStart);
    const preview = src.slice(previewStart, confirmStart);
    const confirm = src.slice(confirmStart, confirmEnd);
    expect(preview).toContain(
      'const previewFingerprint = this.importFingerprint(',
    );
    expect(preview).toContain('await this.storeImportPreviewRecord(');
    expect(preview).toContain('previewFingerprint,');
    expect(preview).toContain('fingerprint: previewFingerprint,');
    expect(confirm).toContain(
      'options.fingerprint !== this.importFingerprint(file, effective)',
    );
    expect(confirm).toContain('await this.importPreviewRecord(');
    expect(confirm).toContain('previewRecord.actorId !== ownerId');
    expect(confirm).toContain(
      'options.onlyRows !== undefined && options.onlyRows.length === 0',
    );
    expect(confirm).toContain('الصفوف المختارة كلها فيها أخطاء');
  });
  it('P2-10 undo cleanup + audit', () => {
    expect(src).toContain("action: 'product.import_undo'");
    expect(src).toContain('cleanupProductPhoto(prodImage');
  });
  it('P2-12 copy stock 0 + category lock + 23505 mapping', () => {
    expect(src).toContain('stock: 0,');
    expect(src.split("'category-name-slug'").length).toBeGreaterThanOrEqual(3);
    expect(src).toContain("'23505'");
  });
});

describe('ADV5 jobs + frontend source contracts', () => {
  it('P2-7 jobs fold + SQL gate + exact pagination', () => {
    const src = jobs();
    expect(src).toContain('JOB_VENDOR_POWERS_SQL');
    expect(src).toContain('activityFrozen" IS NOT TRUE');
    expect(src).not.toContain('fetchTake');
    expect(src).toContain('.take(pg.take)');
    expect(src).toContain("translate(COALESCE(${col},''), 'إأآٱةىؤئ'");
  });
  it('P1-3/P2-8 global search gates + EN twins', () => {
    const fe = html();
    expect(fe).toContain('dnCatOn(l.kind)');
    expect(fe).toContain("dnCatOn('cars')");
    expect(fe).toContain('adIsLive(a)');
    expect(fe).toContain("dnCatOn('news')");
    expect(fe).toContain('matchAr(d.nameEn,q)');
    expect(fe).toContain('matchAr(j.titleEn,q)');
    expect(fe).toContain('matchAr(n.titleEn,q)');
    expect(fe).toContain('matchAr(a.titleEn,q)');
    expect(fe).toContain('specEn: r.specializationEn');
    expect(fe).toContain('employerEn: j.companyNameEn');
  });
  it('P2-6 drugs truncation note, P2-12 recent-search quote intact', () => {
    const fe = html();
    expect(fe).toContain('عرض أول 50 نتيجة — ضيّق كلمة البحث');
    expect(fe).not.toContain("escJs(q).replace(/\\'/g,'')");
  });
});
