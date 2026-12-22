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
    // Stale literal: `idempotencyKey: undefined` was superseded by
    // the depths presenter allowlist — presentOrder never spreads
    // the entity, and the key/fingerprint are in NO viewer list
    // (stronger: a new column leaks to nobody until listed). The
    // single read additionally slims every heavy receipt photo.
    const presentStart = src.indexOf('private presentOrder(');
    const listStart = src.indexOf('private async presentOrders(');
    const singleStart = src.indexOf('private async presentOrderLoaded(');
    const singleEnd = src.indexOf(
      '// ---------------- ORDERS ----------------',
      singleStart,
    );
    expect(presentStart).toBeGreaterThan(-1);
    expect(listStart).toBeGreaterThan(presentStart);
    expect(singleStart).toBeGreaterThan(listStart);
    expect(singleEnd).toBeGreaterThan(singleStart);
    const present = src.slice(presentStart, listStart);
    const single = src.slice(singleStart, singleEnd);
    expect(present).toContain('...pickFields(o, ORDER_FIELDS[viewer]),');
    expect(present).not.toContain('...o,');
    expect(present).not.toContain('idempotencyKey:');
    expect(present).not.toContain('idempotencyFingerprint:');
    expect(single).toContain('return slimHeavyFields(');
    expect(single).toContain("rxImageDataUrl: 'hasRxImage',");
    expect(single).toContain("receiptPhotoUrl: 'hasReceiptPhoto',");
    expect(single).toContain(
      "purchaseReceiptPhotoUrl: 'hasPurchaseReceiptPhoto',",
    );
    const allow = read('presenter-allowlist.ts');
    const commonStart = allow.indexOf('const ORDER_COMMON = [');
    const fieldsEnd = allow.indexOf('export const ORDER_HISTORY_FIELDS');
    expect(commonStart).toBeGreaterThan(-1);
    expect(fieldsEnd).toBeGreaterThan(commonStart);
    const orderLists = allow.slice(commonStart, fieldsEnd);
    expect(orderLists).not.toContain("'idempotencyKey'");
    expect(orderLists).not.toContain("'idempotencyFingerprint'");
    expect(orderLists).not.toContain("'rxImageDataUrl'");
    expect(orderLists).toContain('guest: [],');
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
    const confirmEnd = src.indexOf('private async storeImportPreviewRecord(');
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
      'options?.onlyRows !== undefined && options.onlyRows.length === 0',
    );
    expect(confirm).toContain('الصفوف المختارة كلها فيها أخطاء');
  });
  it('P2-10 undo cleanup + audit', () => {
    // Stale literals: the audit action is `product.import_undone`
    // (past tense) and cleanup runs on the collected deleted-photo
    // urls after the transaction, not `cleanupProductPhoto(prodImage`.
    // Pin the whole undo contract, scoped to its own segment:
    // permission + frozen gate, own recorded batch inside 30 days,
    // advisory + row locks, edited/referenced rows skipped, audit
    // fail-closed inside the tx, cleanup only for deleted photos.
    const start = src.indexOf('async undoImportProducts(');
    const end = src.indexOf('private async presentProductRows', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const undo = src.slice(start, end);
    expect(undo).toContain(
      "teamHasProductPerm(ownerId, vendorId, 'products.delete')",
    );
    expect(undo).toContain('if (!isAdmin && isActivityFrozen(v))');
    expect(undo).toContain('rec.vendorId !== vendorId');
    expect(undo).toContain('30 * 24 * 3600_000');
    expect(undo).toContain('product-import:${vendorId}');
    expect(undo).toContain('FOR UPDATE');
    expect(undo).toContain('const edited = snap');
    expect(undo).toContain(
      'countRefs(OrderItem as never, { productId: prodId })',
    );
    expect(undo).toContain('countRefs(Favorite as never, {');
    expect(undo).toContain('deleted.push(prodId);');
    expect(undo).toContain('photos.push(prod.imageUrl);');
    expect(undo).toContain("if (typeof auditRepo?.save !== 'function')");
    expect(undo).toContain('actorId: ownerId,');
    expect(undo).toContain("action: 'product.import_undone',");
    expect(undo).not.toContain("action: 'product.import_undo',");
    expect(undo).toContain(
      'details: { batchId, deletedCount: deleted.length, skipped },',
    );
    expect(undo).toContain('undoneAt: new Date().toISOString(),');
    expect(undo).toContain('for (const url of photos)');
    expect(undo).toContain(
      'await this.cleanupProductPhoto(url, [v.ownerId, ownerId]);',
    );
    expect(undo.indexOf('photos.push(prod.imageUrl);')).toBeLessThan(
      undo.indexOf("action: 'product.import_undone',"),
    );
    expect(undo.indexOf("action: 'product.import_undone',")).toBeLessThan(
      undo.indexOf('for (const url of photos)'),
    );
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
