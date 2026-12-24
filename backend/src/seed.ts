// Seed data — DEMO ONLY, clearly labelled. Runs on first boot when the
// users table is empty (see main.ts), or via `npm run seed`.
// R35 (D-40): NO hard-coded seed passwords anywhere. The owner password
// comes from OWNER_PASSWORD; every other seed account from
// SEED_DEFAULT_PASSWORD. In local dev (NODE_ENV development/test or
// LOCAL_DEV=true) with either var unset, random passwords are generated
// and returned in the seed result — main.ts logs [seed] once at boot,
// so they are visible in the boot log and nowhere else. Outside local
// dev with either var unset, seed() THROWS and the boot fails loudly
// rather than creating accounts with known passwords.
// Demo accounts (phone): admin 01000000000 (email ahmed99220022@gmail.com,
// username `admin` also works as the login identifier), vendor 01000000001,
// staff 01000000002, customer 01000000003, courier 01000000004,
// demo owners 01000000010/11/12.
// Delivery fees follow Ahmed's fixed schedule (city 15 / near villages 25 /
// far villages 35 / hamlet 45 EGP) — see CITY_CONFIG in the frontend.
import { DataSource, In } from 'typeorm';
import { withEnsureAdvisoryLock } from './ensure-lock';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import {
  User,
  Category,
  Vendor,
  Product,
  BookableResource,
  Courier,
  SubscriptionPlan,
  DeliveryFee,
  DeliveryFeeMatrix,
  AppConfig,
  RoleEntity,
  Job,
  ALL_ENTITIES,
  AdCampaign,
  Subscription,
  SubscriptionPayment,
  Booking,
  Order,
  VendorTeamMember,
  VendorVerification,
  VendorViolation,
  Department,
  Employee,
  userSelectWithPasswordHash,
} from './entities';
import { BASE_ROLE_PERMISSIONS, ADMIN_PERMISSIONS } from './rbac';
import {
  STAFF_ROLE_DEFS,
  VENDOR_RECEPTIONIST_PERMISSIONS,
} from './role-permissions';
import { ORDER_CATEGORY_SLUGS } from './commission';
import { JOBS_R8, ALL_R8_PRODUCTS } from './round8-seed-data';
import { areaZoneId, DELIVERY_ZONE_IDS } from './delivery-math';
import { autoPlaceNameEn } from './place-name-en';
import { isLocalDevEnv, isProductionLike } from './prod-env';

/** اشتراك قسم الخروجات والألعاب الشهري (جنيه) — باقة قياسية،
 *  المالك يقدر يغيّرها من لوحته. */
export const OUTINGS_SUBSCRIPTION_TIER_EGP = 500;
/** قائمة الأقسام الـ19 (قسم الخروجات والألعاب، 2026-12-09):
 *  الترتيب = sortOrder؛ الخروجات آخر قسم عشان ترتيب القديم ميتغيرش. */
export const CATEGORIES_19: [string, string, string][] = [
  ['sports', 'الملاعب والرياضة', 'Sports & Fields'],
  ['restaurants', 'المطاعم والكافيهات', 'Restaurants & Cafes'],
  ['fashion', 'الملابس والأزياء', 'Fashion'],
  ['mobiles', 'الموبايلات والإلكترونيات', 'Mobiles & Electronics'],
  ['doctors', 'الأطباء والعيادات', 'Doctors & Clinics'],
  ['pharmacies', 'الصيدليات', 'Pharmacies'],
  ['supermarkets', 'السوبر ماركت والمواد الغذائية', 'Supermarkets'],
  ['real-estate', 'العقارات', 'Real Estate'],
  ['cars', 'السيارات والمركبات', 'Cars & Vehicles'],
  ['jobs', 'الوظائف والتوظيف', 'Jobs'],
  ['education', 'التعليم', 'Education'],
  ['home-services', 'الخدمات المنزلية', 'Home Services'],
  ['events', 'المناسبات والأفراح', 'Events & Weddings'],
  ['transport', 'النقل والتوصيل', 'Transport & Delivery'],
  ['shops', 'المحلات والمولات', 'Shops & Malls'],
  ['government', 'الخدمات الحكومية والمجتمعية', 'Government Directory'],
  ['classifieds', 'الإعلانات المبوبة', 'Classifieds'],
  ['news', 'الأخبار والفعاليات المحلية', 'Local News & Events'],
  ['outings', 'الخروجات والألعاب', 'Outings & Games'],
];

/** Fix round 15, R-18 (parent ruling: ONE merged ads activity — Ahmed
 *  «قسم واحد بس»): the classifieds section has exactly ONE activity
 *  vendor, named «الإعلانات المبوبة» (the same name as the section).
 *  The seed used to plant TWO («سوق ديرب المستعمل» + «إعلانات أهالي
 *  ديرب»), and the server sync re-published both on every boot.
 *  `healMergedAdsActivity` converges any existing database to the same
 *  single activity: legacy-named rows are merged into the one merged
 *  row (their products, ads, resources, bookings, orders, team and
 *  verifications are re-pointed at it; their subscription terms/ledger
 *  rows — which belong to the removed demo row, not to the merged
 *  activity — are deleted), and if no merged row exists at all one is
 *  created (owned by the admin account). Idempotent: a converged DB
 *  changes nothing. Runs on boot (main.ts, BEFORE the subscription
 *  terms heal so no terms are ever created for a row about to be
 *  merged away) and lazily at the top of GET /vendors (catalog), so a
 *  legacy row created through the API is merged on the next list read.
 *  Only the two exact legacy seed names are ever touched — a real
 *  merchant's own classifieds business under any other name is left
 *  alone. */
export const MERGED_ADS_ACTIVITY_NAME = 'الإعلانات المبوبة';
export const LEGACY_ADS_ACTIVITY_NAMES = [
  'سوق ديرب المستعمل',
  'إعلانات أهالي ديرب',
];
/** Fix round 16 (R-18 seed): the merged activity's description used to
 *  read «الإعلانات المبوبة لأهالي ديرب نجم» — the old activity name
 *  «إعلانات أهالي ديرب» inside a description. One shared constant so
 *  the seed row and both heal paths can never drift apart again. */
export const MERGED_ADS_DESCRIPTION =
  'الإعلانات المبوبة في ديرب نجم: بيع وشراء الأثاث والأجهزة المستعملة، إعلانات محلية، خدمات، مفقودات، ومنتجات منزلية.';

/** Fix round 16 (D-ROL-6) + finish-line GAPS (item 4, «13 sections»):
 *  the fresh seed planted ZERO company departments, so the owner's
 *  employee form was dead-ended out of the box — its save button is
 *  disabled while the department list is empty and `saveEmployeeForm`
 *  requires a department. The starter departments are the SAME 13 the
 *  spec (§employee records: «13 قسمًا تُدار من الإدارة») and the
 *  frontend demo seed / migrateEmployees() already list — the seed
 *  used to plant only 3 of them (المحتوى، المحاسبة، الدعم), so the
 *  «13 sections» claim was NOT-VERIFIED on a fresh DB (full-audit
 *  §3.16: «3 seed departments exist»). Seeds ONLY when the
 *  departments table is completely empty — never duplicates on
 *  re-boot, and never adds to a table the owner already manages
 *  (even if one of the thirteen names is missing there). Called at
 *  the end of seed() AND from the boot heal in main.ts — but the heal
 *  also only seeds an EMPTY table, so a DB seeded by an older build
 *  keeps its existing departments by design and does NOT gain the
 *  missing ten on boot; only a fresh DB gets all 13. */
export const DEFAULT_DEPARTMENTS = [
  'خدمة المستخدمين',
  'المبيعات والأنشطة التجارية',
  'متابعة الطلبات',
  'العمليات والتشغيل',
  'إدارة فريق التوصيل',
  'الحسابات والمالية',
  'التسويق والإعلانات',
  'مراجعة وتوثيق الأنشطة',
  'الدعم الفني',
  'إدارة الشكاوى',
  'إدارة الاشتراكات',
  'إدارة البيانات',
  'الموارد البشرية',
];
export async function seedDefaultDepartments(ds: DataSource) {
  // Sweep 2026-12-22: count-then-insert with no unique on nameAr —
  // concurrent boots (synchronize-on / gate-off) duplicated all 13.
  return withEnsureAdvisoryLock(ds, 'departments.ensure', () =>
    seedDefaultDepartmentsInner(ds),
  );
}

async function seedDefaultDepartmentsInner(ds: DataSource) {
  const deps = ds.getRepository(Department);
  if (await deps.count())
    return { seeded: false, reason: 'departments already exist' };
  for (const nameAr of DEFAULT_DEPARTMENTS) {
    await deps.save(deps.create({ nameAr }));
  }
  return { seeded: true, names: [...DEFAULT_DEPARTMENTS] };
}

/** Zone-to-zone fees (2026-12-08 — Ahmed: «مفيش من منطقة لمنطقة»):
 *  one-time backfill of the CITY row of the fee matrix from the live
 *  per-place fee table: the current city → zone fees BECOME the row
 *  for origin = Diarb Negm city, so nothing the owner already set is
 *  lost or silently changed. For each destination zone, the fee comes
 *  from that zone's TIER row (placeType center/near/far/hamlet with
 *  the zone link) — the row the owner last touched wins when two rows
 *  share a zone (the live «داخل مدينة ديرب نجم» 20 vs the untouched
 *  «ديرب نجم» 15: the edited row is the live city fee), then the
 *  longer name. Only MISSING cells are created: a cell the owner
 *  already set in the matrix editor is never overwritten, and a cell
 *  he deleted stays deleted (the pair returns to the fallback chain).
 *  Guarded by the AppConfig key below, so it runs ONCE ever — a later
 *  owner edit of a tier row moves the cell through the admin sync
 *  (see AdminService.syncTierToCityCell), never through a reboot.
 *  A failure here must never fail the boot (see main.ts). */
// تعبئة صف المدينة في المصفوفة من جدول الرسوم الحي (مرة واحدة فقط).
export const DELIVERY_FEE_MATRIX_BACKFILL_KEY =
  'delivery_fee_matrix_backfill_v1';
export async function backfillDeliveryFeeMatrix(ds: DataSource) {
  const cfg = ds.getRepository(AppConfig);
  if (await cfg.findOne({ where: { key: DELIVERY_FEE_MATRIX_BACKFILL_KEY } })) {
    return { backfilled: false, reason: 'already done', created: 0 };
  }
  const fees = ds.getRepository(DeliveryFee);
  const matrix = ds.getRepository(DeliveryFeeMatrix);
  const TIER_TYPES = ['center', 'near', 'far', 'hamlet'];
  let created = 0;
  for (const destZone of DELIVERY_ZONE_IDS) {
    const existing = await matrix.findOne({
      where: { originZoneId: 'z-city', destinationZoneId: destZone },
    });
    if (existing) continue;
    const rows = await fees.find({
      where: { zoneId: destZone, isActive: true },
    });
    const tier = rows
      .filter((r) => TIER_TYPES.includes(r.placeType))
      .sort(
        (a, b) =>
          +new Date(b.updatedAt) - +new Date(a.updatedAt) ||
          b.placeName.length - a.placeName.length,
      )[0];
    if (!tier) continue;
    await matrix.save(
      matrix.create({
        originZoneId: 'z-city',
        destinationZoneId: destZone,
        fee: Number(tier.fee),
      }),
    );
    created++;
  }
  // فريق ٤ جولة ١ (2026-12-12): لو صفوف رسوم المناطق لسه ما
  // اتزرعتش (بذرة اتقطعت في النص) created=0 والمصفوفة فاضية —
  // ختم «تم» هنا كان بيقفل الباب نهائيًا وكل الأسعار تقع على
  // الاحتياطي. ما نختمش إلا لو اتعملت خلية أو فيه خلايا أصلًا
  // (حذف المالك المتعمد بعد ختم سابق ما يرجعش).
  if (created === 0 && (await matrix.count()) === 0) {
    return { backfilled: false, reason: 'no tier rows yet', created: 0 };
  }
  await cfg.save(
    cfg.create({
      key: DELIVERY_FEE_MATRIX_BACKFILL_KEY,
      value: { doneAt: new Date().toISOString(), created },
    }),
  );
  return { backfilled: true, created };
}

/** R65 — one-time revenue-model backfill (Ahmed 2026-12-06: subscription
 *  AND commission both exist, owner chooses per vendor). The new
 *  `revenueModel` column defaults every pre-existing vendor to
 *  'subscription' on synchronize — but vendors that were DE FACTO
 *  accruing commission (a stored % above 0 on a buy-online section)
 *  were subscription+commission in the old world, and silently
 *  dropping their commission accrual on deploy would be a behaviour
 *  change the owner never asked for. This heal flips exactly those
 *  rows to 'both' (stored % > 0 + one of the six order sections).
 *  Vendors with a stored 0 stay 'subscription': their reports used
 *  to show the global rate, but the subscribers list accrued 0 and
 *  nothing was ever collected — the owner sets their model (and the
 *  % is written by setVendorTerms when he does). Guarded by the
 *  AppConfig key below, so it runs ONCE ever: a later owner decision
 *  to set a vendor back to 'subscription' is never re-flipped by a
 *  reboot. A failure here must never fail the boot (see main.ts). */
export const REVENUE_MODEL_BACKFILL_KEY = 'revenue_model_backfill_v1';
export async function backfillRevenueModels(ds: DataSource) {
  const cfg = ds.getRepository(AppConfig);
  const done = await cfg.findOne({
    where: { key: REVENUE_MODEL_BACKFILL_KEY },
  });
  if (done) return { backfilled: false, reason: 'already done', flipped: 0 };
  const cats = ds.getRepository(Category);
  const orderCats = await cats.find({
    where: { slug: In(ORDER_CATEGORY_SLUGS as unknown as string[]) },
  });
  const orderCatIds = orderCats.map((c) => c.id);
  let flipped = 0;
  if (orderCatIds.length) {
    const vendors = ds.getRepository(Vendor);
    const rows = await vendors
      .createQueryBuilder('v')
      .where('v.revenueModel = :m', { m: 'subscription' })
      .andWhere('v.commissionPercent > 0')
      .andWhere('v.categoryId IN (:...ids)', { ids: orderCatIds })
      .getMany();
    for (const v of rows) {
      v.revenueModel = 'both';
      await vendors.save(v);
      flipped++;
    }
  }
  await cfg.save(
    cfg.create({
      key: REVENUE_MODEL_BACKFILL_KEY,
      value: { doneAt: new Date().toISOString(), flipped },
    }),
  );
  return { backfilled: true, flipped };
}

/** سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29) — heal: تجار
 *  اتعملوا قبل السياسة (paymentMode NULL) وعندهم مورد قاعة بعربون
 *  بيحتفظوا بسلوكهم القديم (عربون + باقي) لو وضعهم بقى
 *  'split_online' — الافتراضي 'online_full' كان هيتجاوز العربون
 *  من غير ما حد يطلب. الأوضاع الصريحة مبتتلمسش أبدًا؛ وتاجر قاعة
 *  عايز الكامل أونلاين يظبط 'online_full' بنفسه. Idempotent: صفوف
 *  NULL بس اللي بتتقلب. */
export async function healVendorPaymentModes(ds: DataSource) {
  const resources = ds.getRepository(BookableResource);
  const halls = await resources.find({ where: { type: 'hall' } });
  const hallVendorIds = [
    ...new Set(
      halls
        .filter((r) => Number(r.depositAmount ?? 0) > 0)
        .map((r) => r.vendorId),
    ),
  ];
  if (!hallVendorIds.length)
    return {
      healed: false,
      reason: 'no hall vendor with a deposit',
      flipped: 0,
    };
  const vendors = ds.getRepository(Vendor);
  let flipped = 0;
  let filled = 0;
  for (const id of hallVendorIds) {
    const v = await vendors.findOne({ where: { id } });
    if (!v) continue;
    // The hall's own deposit IS the vendor's split deposit: a hall
    // vendor flipped to split_online with a NULL vendor deposit can
    // never save payment details again — updatePaymentDetails merges
    // the stored mode + deposit and 400s «الدفع الجزئي يحتاج مبلغ
    // عربون» (and split bookings read vendor.depositAmount ?? 0).
    const dep = Math.max(
      ...halls
        .filter((r) => r.vendorId === id)
        .map((r) => Number(r.depositAmount ?? 0)),
    );
    let touched = false;
    if (v.paymentMode == null) {
      v.paymentMode = 'split_online';
      flipped += 1;
      touched = true;
    }
    if (
      (v.paymentMode === 'split_online' || v.paymentMode === 'split_cash') &&
      (v.depositAmount == null || Number(v.depositAmount) <= 0) &&
      dep > 0
    ) {
      v.depositAmount = dep;
      filled += 1;
      touched = true;
    }
    if (touched) await vendors.save(v);
  }
  return { healed: flipped > 0 || filled > 0, flipped };
}

/** نشاط الإعلانات المدمجة نشاط المنصة نفسه (مالكه أحمد): لا اشتراك
 *  ولا عمولة عليه أبدًا — بعد المسح الشامل كان يرجع بشروط افتراضية
 *  فيظهر مستحق 100 جنيه على المالك نفسه. تصفير الشروط + حذف أي
 *  اشتراك غير مدفوع (سجل المدفوعات الحقيقي لا يُمس). */
async function zeroMergedAdsTerms(
  ds: DataSource,
  target: Vendor,
): Promise<boolean> {
  let touched = false;
  if (Number(target.commissionPercent) !== 0) {
    target.commissionPercent = 0;
    touched = true;
  }
  if (!target.commissionExplicit) {
    target.commissionExplicit = true;
    touched = true;
  }
  if (target.revenueModel !== 'commission') {
    target.revenueModel = 'commission';
    touched = true;
  }
  if (target.pendingTerms != null) {
    target.pendingTerms = null;
    touched = true;
  }
  if (touched) await ds.getRepository(Vendor).save(target);
  const subs = ds.getRepository(Subscription);
  const unpaid = (await subs.find({ where: { vendorId: target.id } })).filter(
    (s) => !s.paidAt,
  );
  for (const s of unpaid) await subs.delete({ id: s.id });
  return touched || unpaid.length > 0;
}

// Heal calls race each other (boot + GET /vendors + reset): after a
// factory wipe several concurrent calls each saw NO merged row and
// each created one — live showed 5 duplicate «الإعلانات المبوبة»
// activities (2026-12-12). Serialize in-process, and converge any
// same-name duplicates a cross-process race already created.
//
// ULTIMATE-PERF (2026-12-12, measured local): the old promise QUEUE
// made every GET /vendors wait behind every earlier list request's
// heal (~4 queries each) — a hard ~10-17 rps ceiling on the vendor
// list at ANY concurrency (conc=10 p50 979ms, conc=100 p50 5.4s,
// conc=500: 220/500 client timeouts), even though the heal is a
// no-op once converged. Now: single-flight (concurrent callers share
// ONE run — the duplicate-creation race stays closed) + a 30s TTL
// cache of the converged result, so the hot list path pays nothing.
// State is keyed by DataSource identity (tests use fake DS objects).
// Boot and factory-reset pass { force: true }: a wipe must recreate
// the activity immediately, never wait out a cached "already merged".
export const HEAL_MERGED_ADS_TTL_MS = 30_000;
interface HealMergedAdsState {
  inFlight: Promise<unknown> | null;
  lastOkAt: number;
  lastResult: unknown;
}
const healMergedAdsStates = new WeakMap<object, HealMergedAdsState>();
export async function healMergedAdsActivity(
  ds: DataSource,
  opts?: { force?: boolean },
): Promise<unknown> {
  let st = healMergedAdsStates.get(ds);
  if (!st) {
    st = { inFlight: null, lastOkAt: 0, lastResult: undefined };
    healMergedAdsStates.set(ds, st);
  }
  if (!opts?.force) {
    if (st.inFlight) return st.inFlight;
    if (st.lastOkAt && Date.now() - st.lastOkAt < HEAL_MERGED_ADS_TTL_MS) {
      return st.lastResult;
    }
  } else {
    // A forced heal (boot/reset) must observe state AFTER any run
    // that started before the wipe — wait out in-flight runs, then
    // run fresh (a newer run may have started while we waited).
    let pending: Promise<unknown> | null = st.inFlight;
    while (pending) {
      await pending.catch(() => undefined);
      pending = st.inFlight === pending ? null : st.inFlight;
    }
  }
  const run = healMergedAdsActivityInner(ds).then((r) => {
    st.lastOkAt = Date.now();
    st.lastResult = r;
    return r;
  });
  st.inFlight = run;
  const clear = () => {
    if (st.inFlight === run) st.inFlight = null;
  };
  run.then(clear, clear);
  return run;
}

async function healMergedAdsActivityInner(ds: DataSource) {
  const cats = ds.getRepository(Category);
  const cls = await cats.findOne({ where: { slug: 'classifieds' } });
  if (!cls) return { healed: false, reason: 'no classifieds category' };
  const vendors = ds.getRepository(Vendor);
  // AUDIT-PERF: الاستعلامين مستقلين — بالتوازي (ده بيحصل على كل
  // GET /vendors، فكل round-trip تسلسلي بيبان في زمن القائمة).
  const [legacy, mergedRows] = await Promise.all([
    vendors.find({
      where: { categoryId: cls.id, nameAr: In(LEGACY_ADS_ACTIVITY_NAMES) },
      order: { createdAt: 'ASC' },
    }),
    vendors.find({
      where: { categoryId: cls.id, nameAr: MERGED_ADS_ACTIVITY_NAME },
      order: { createdAt: 'ASC' },
    }),
  ]);
  let target = mergedRows[0] ?? null;
  const duplicateMerged = mergedRows.slice(1);
  let renamed = false;
  if (!legacy.length && !duplicateMerged.length) {
    if (target) {
      const zeroed = await zeroMergedAdsTerms(ds, target);
      return {
        healed: zeroed,
        reason: zeroed ? 'terms zeroed' : 'already merged',
        keptId: target.id,
      };
    }
    // No merged row and no legacy rows (both were deleted): recreate the
    // single activity so the section is never empty.
    const users = ds.getRepository(User);
    const owner =
      (await users.findOne({ where: { role: 'admin' } })) ??
      (await users.findOne({ where: {} }));
    if (!owner) return { healed: false, reason: 'no owner user found' };
    target = await vendors.save(
      vendors.create({
        ownerId: owner.id,
        nameAr: MERGED_ADS_ACTIVITY_NAME,
        categoryId: cls.id,
        city: 'ديرب نجم',
        area: 'أونلاين',
        status: 'approved',
        description: MERGED_ADS_DESCRIPTION,
        hours: 'على مدار الساعة',
        phone: null,
        commissionPercent: 0,
        commissionExplicit: true,
        revenueModel: 'commission',
        pendingTerms: null,
        paymentDetails: {},
      }),
    );
    return { healed: true, created: true, keptId: target.id, removed: 0 };
  }
  if (!target) {
    // No merged row yet: the earliest legacy row BECOMES it.
    target = legacy[0];
    target.nameAr = MERGED_ADS_ACTIVITY_NAME;
    target.description = MERGED_ADS_DESCRIPTION;
    await vendors.save(target);
    renamed = true;
  }
  const doomed = [
    ...legacy.filter((v) => v.id !== target.id),
    ...duplicateMerged,
  ];
  let removed = 0;
  for (const dup of doomed) {
    await ds.transaction(async (tx) => {
      // Content follows the merged activity…
      await tx.update(Product, { vendorId: dup.id }, { vendorId: target.id });
      await tx.update(
        AdCampaign,
        { vendorId: dup.id },
        { vendorId: target.id },
      );
      await tx.update(
        BookableResource,
        { vendorId: dup.id },
        { vendorId: target.id },
      );
      await tx.update(Booking, { vendorId: dup.id }, { vendorId: target.id });
      await tx.update(Order, { vendorId: dup.id }, { vendorId: target.id });
      await tx.update(
        VendorTeamMember,
        { vendorId: dup.id },
        { vendorId: target.id },
      );
      await tx.update(
        VendorVerification,
        { vendorId: dup.id },
        { vendorId: target.id },
      );
      await tx.update(
        VendorViolation,
        { vendorId: dup.id },
        { vendorId: target.id },
      );
      // …but the removed row's own subscription terms/ledger die with it:
      // re-pointing them would give the merged activity two terms ledgers.
      await tx.delete(SubscriptionPayment, { vendorId: dup.id });
      await tx.delete(Subscription, { vendorId: dup.id });
      await tx.query(
        "DELETE FROM notifications WHERE data ->> 'vendorId' = $1",
        [dup.id],
      );
      await tx.delete(Vendor, { id: dup.id });
    });
    removed += 1;
  }
  await zeroMergedAdsTerms(ds, target);
  return { healed: true, created: false, keptId: target.id, removed, renamed };
}

/** قسم الخروجات والألعاب (2026-12-09) — heal لقاعدة موجودة أصلًا:
 *  قاعدة اتبذرت قبل القسم الجديد مفيهاش فئة 'outings' ولا باقتها ولا
 *  شريحتها، فالـ boot يضيفها (idempotent): الفئات المفقودة تُنشأ
 *  بالترتيب، والموجودة مبتتلمسش أبدًا (المالك ممكن يكون غيّر اسمها).
 *  وباقة «باقة الخروجات والألعاب» 500 جنيه تُنشأ لو مفيش باقة
 *  بفئة outings، والشريحة تُلحق بجدول `subscription_tiers` لو ناقصة.
 *  الفشل هنا مبيفشلش البوت أبدًا (main.ts بيلتقطه). */
export async function healCategories(
  ds: DataSource,
): Promise<{ healed: boolean; created: string[] }> {
  const cats = ds.getRepository(Category);
  const created: string[] = [];
  for (let i = 0; i < CATEGORIES_19.length; i++) {
    const [slug, nameAr, nameEn] = CATEGORIES_19[i];
    const existing = await cats.findOne({ where: { slug } });
    if (!existing) {
      await cats.save(
        cats.create({
          slug,
          nameAr,
          nameEn,
          sortOrder: i + 1,
          // Dynamic-API audit P2-4: news is owner-hidden by default
          // (18 visible sections) — never plant it active.
          isActive: slug !== 'news',
        }),
      );
      created.push(slug);
    }
  }
  // باقة + شريحة الخروجات: تُنشأ لو ناقصة (حتى لو الفئة كانت موجودة
  // أصلًا من إنشاء يدوي — الباقة والشريحة ممكن يكونوا اتنسوا).
  const plans = ds.getRepository(SubscriptionPlan);
  const allPlans = await plans.find();
  if (
    !allPlans.some(
      (p) =>
        (p.features as { category?: string } | null)?.category === 'outings',
    )
  ) {
    const outCat = await cats.findOne({ where: { slug: 'outings' } });
    await plans.save(
      plans.create({
        nameAr: outCat ? `باقة ${outCat.nameAr}` : 'باقة الخروجات والألعاب',
        priceMonthly: OUTINGS_SUBSCRIPTION_TIER_EGP,
        features: { category: 'outings', size: 'standard', defaultTier: true },
      }),
    );
    created.push('plan:outings');
  }
  const cfg = ds.getRepository(AppConfig);
  const tiersRow = await cfg.findOne({ where: { key: 'subscription_tiers' } });
  if (tiersRow && Array.isArray(tiersRow.value)) {
    const tiers = tiersRow.value as {
      category: string;
      size: string;
      amount: number;
    }[];
    if (!tiers.some((t) => t.category === 'outings')) {
      tiers.push({
        category: 'outings',
        size: 'standard',
        amount: OUTINGS_SUBSCRIPTION_TIER_EGP,
      });
      tiersRow.value = tiers;
      await cfg.save(tiersRow);
      created.push('tier:outings');
    }
  }
  return { healed: created.length > 0, created };
}

export const SEED_COMPLETED_KEY = 'seed_completed_v1';
// gap-security: table identifiers are quoted, never raw-interpolated.
const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** Coverage-seed S4: seed is atomic (one transaction — a failure
 *  rolls every row back, so a retry on empty users resumes cleanly)
 *  and completion is marked; a non-empty DB without the marker is
 *  reported as partial/foreign explicitly, never silently treated
 *  as seeded. Everything seed creates is flagged isDemo (owner
 *  account excepted: it is the real platform owner). */
export async function seed(ds: DataSource) {
  const cfg = ds.getRepository(AppConfig);
  const marker = await cfg
    .findOne({ where: { key: SEED_COMPLETED_KEY } })
    .catch(() => null);
  const userCount = await ds.getRepository(User).count();
  if (userCount > 0) {
    return {
      seeded: false,
      reason: marker
        ? 'users already exist (seed completed)'
        : 'users already exist without seed-completion marker (partial or foreign data — not re-seeding)',
    };
  }
  const demoTables = [
    'vendors',
    'products',
    'bookable_resources',
    'orders',
    'bookings',
    'news_items',
    'ad_campaigns',
    'jobs',
  ] as const;
  const beforeIds = new Map<string, string[]>();
  for (const t of demoTables) {
    const rows = await ds
      .query<{ id: string }[]>(`SELECT id FROM ${quoteIdent(t)}`)
      .catch((): { id: string }[] => []);
    beforeIds.set(
      t,
      rows.map((r) => r.id),
    );
  }
  return ds.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('dn-seed'))`);
    const result = await seedInner(tx as unknown as DataSource);
    if ((result as { seeded?: boolean }).seeded) {
      // Flag ONLY rows this seed created (snapshot diff); any
      // pre-existing row keeps isDemo=false. Platform-owner user
      // stays unflagged (real account).
      for (const t of demoTables) {
        const before = beforeIds.get(t) ?? [];
        if (before.length)
          await tx.query(
            `UPDATE ${quoteIdent(t)} SET "isDemo" = true WHERE id <> ALL($1::uuid[])`,
            [before],
          );
        else await tx.query(`UPDATE ${quoteIdent(t)} SET "isDemo" = true`);
      }
      await tx.query(
        `UPDATE users SET "isDemo" = true WHERE email IS DISTINCT FROM 'ahmed99220022@gmail.com'`,
      );
      await tx.getRepository(AppConfig).save(
        tx.getRepository(AppConfig).create({
          key: SEED_COMPLETED_KEY,
          value: { at: new Date().toISOString() },
          description: 'Seed completion marker (coverage-seed S4)',
        }),
      );
    }
    return result;
  });
}
async function seedInner(ds: DataSource) {
  const users = ds.getRepository(User);
  if (await users.count())
    return { seeded: false, reason: 'users already exist' };

  const hash = (p: string) => bcrypt.hash(p, 10);
  const mkUser = async (
    phone: string,
    password: string,
    fullName: string,
    role: User['role'],
    email?: string,
  ) =>
    users.save(
      users.create({
        phone,
        passwordHash: await hash(password),
        fullName,
        role,
        city: 'ديرب نجم',
        email: email ?? null,
        emailVerified: !!email,
        // R35 (S11-D-01): seeded fixture accounts are pre-verified by
        // construction (owner-seeded) — new phone registrations still
        // start unverified until POST /auth/verify-phone.
        // Role-audit fix round (F27): owner-seeded = manual (owner)
        // vouch, so the UI says «مفعّل من الإدارة», never «بكود التفعيل».
        phoneVerified: true,
        activationMethod: 'manual',
      }),
    );

  // R35 (D-40): seed passwords come ONLY from env vars, or are
  // generated randomly in local dev. Never a published literal.
  // Production-like (Railway markers / NODE_ENV=production) wins
  // over LOCAL_DEV/NODE_ENV=test — random seed passwords are a
  // local-dev affordance only (prod-env.ts).
  const isLocalDev = isLocalDevEnv();
  const ownerPassword = process.env.OWNER_PASSWORD;
  const defaultPassword = process.env.SEED_DEFAULT_PASSWORD;
  let generatedPasswords: { owner: string; default: string } | undefined;
  if (!ownerPassword || !defaultPassword) {
    if (!isLocalDev) {
      throw new Error(
        'Seed passwords not configured: set OWNER_PASSWORD and SEED_DEFAULT_PASSWORD ' +
          'before booting with an empty users table (non-dev boot refuses to create accounts with known passwords)',
      );
    }
    generatedPasswords = {
      owner: crypto.randomBytes(12).toString('base64url'),
      default: crypto.randomBytes(12).toString('base64url'),
    };
  }
  if (
    (ownerPassword && ownerPassword.length < 12) ||
    (defaultPassword && defaultPassword.length < 12)
  ) {
    throw new Error(
      'Seed passwords must be at least 12 characters (OWNER_PASSWORD / SEED_DEFAULT_PASSWORD)',
    );
  }
  const ownerPw = ownerPassword ?? generatedPasswords!.owner;
  const seedPw = defaultPassword ?? generatedPasswords!.default;

  // Owner password: OWNER_PASSWORD env var when set, else (local dev
  // only) a random per-boot password reported in the [seed] log.
  const admin = await mkUser(
    '01000000000',
    ownerPw,
    'أحمد — مالك المنصة',
    'admin',
    'ahmed99220022@gmail.com',
  );
  const vendorOwner = await mkUser(
    '01000000001',
    seedPw,
    'صاحب مطعم الشيف',
    'vendor',
  );
  const staffUser = await mkUser(
    '01000000002',
    seedPw,
    'موظف استقبال المطعم',
    'vendor',
  );
  const customer = await mkUser('01000000003', seedPw, 'مستخدم', 'customer');
  const courierUser = await mkUser(
    '01000000004',
    seedPw,
    'مسؤول توصيل',
    'courier',
  );
  const doctorOwner = await mkUser(
    '01000000005',
    seedPw,
    'د. أحمد — عيادة',
    'vendor',
  );
  const fieldOwner = await mkUser(
    '01000000006',
    seedPw,
    'صاحب ملعب النجوم',
    'vendor',
  );
  // Extra demo owners for the catalog businesses below.
  const owner2 = await mkUser('01000000010', seedPw, 'صاحب نشاط 2', 'vendor');
  const owner3 = await mkUser('01000000011', seedPw, 'صاحب نشاط 3', 'vendor');
  const owner4 = await mkUser('01000000012', seedPw, 'صاحب نشاط 4', 'vendor');

  // Unified login — the fixture employee منى عبد الله (live account,
  // phone 01000000200, spared by platform reset as EMPLOYEE_PHONE in
  // reset-spare.ts). Seeded here so a FRESH test DB can sign her in
  // via POST /auth/login with the standing seed password, exactly like
  // every other seed user. Role stays 'customer': User.role has no
  // 'employee' value — the employee identity IS the Employee record
  // (sessionBinding), and createEmployeeWithUser creates employee
  // accounts with role 'customer' too. phoneVerified by construction
  // (mkUser), mustChangePassword false, no temp password — she signs
  // in directly with the seed password. Job title: none is recorded
  // for her live account, so the neutral 'موظفة'.
  const employeeUser = await mkUser(
    '01000000200',
    seedPw,
    'منى عبد الله',
    'customer',
  );
  await ds.getRepository(Employee).save(
    ds.getRepository(Employee).create({
      userId: employeeUser.id,
      jobTitle: 'موظفة',
      accountStatus: 'active',
    }),
  );

  // Roles table (single source of truth). Base roles mirror BASE_ROLE_PERMISSIONS;
  // staff role is LIMITED: view orders only — no payment confirmation, no revenue.
  const roles = ds.getRepository(RoleEntity);
  for (const [name, perms] of Object.entries(BASE_ROLE_PERMISSIONS)) {
    await roles.save(
      roles.create({
        name,
        permissions:
          name === 'admin'
            ? ['*']
            : [...perms, ...(name === 'vendor' ? [] : [])],
        description: `Base role: ${name}`,
      }),
    );
  }
  await roles.save(
    roles.create({
      name: 'vendor_receptionist',
      permissions: [...VENDOR_RECEPTIONIST_PERMISSIONS],
      description:
        'موظف استقبال: رؤية الطلبات والحجوزات فقط — بلا تأكيد دفع وبلا إيرادات',
    }),
  );
  // Fix round 15 (R-10 / D-ROL-3) — the three staff roles the owner's
  // employee form sends by name. The sets live in role-permissions.ts
  // (STAFF_ROLE_DEFS — the single source of truth shared with
  // AdminService); listRoles() also heals them on read for DBs seeded
  // before this round, so a live DB is never missing them.
  for (const def of STAFF_ROLE_DEFS) {
    await roles.save(roles.create(def));
  }
  const staffRole = await roles.findOne({
    where: { name: 'vendor_receptionist' },
  });
  // F32-employee — منى تحمل دورها الحي (موظف استقبال) في البذر نفسه،
  // كما هو مسند لها في قاعدة البيانات الحية (user.role_assigned
  // 2026-12-07 16:22، customRoleName «vendor_receptionist»). بدونه
  // كانت على قاعدة جديدة عميلةً عادية بلا أي صلاحية موظفين — فلا
  // لوحة موظفين ولا تبويب طلبات/حجوزات لها أصلًا، رغم أنها موظفة
  // الاستقبال الثابتة في كل التدقيقات. عمود الدور الأساسي يبقى
  // 'customer' (لا قيمة 'employee' فيه)؛ الدور المخصص هو ما يمنحها
  // صلاحياتها، وينطبق عليها إسقاط الدور المخصص نفسه (يستبدل قاعدة
  // العميل، ويُسحب تلقائيًا عند الإنهاء).
  employeeUser.customRoleId = staffRole!.id;
  await users.save(employeeUser);

  // Categories
  const cats = ds.getRepository(Category);
  const catBySlug = new Map<string, Category>();
  for (let i = 0; i < CATEGORIES_19.length; i++) {
    const [slug, nameAr, nameEn] = CATEGORIES_19[i];
    const c = await cats.save(
      cats.create({
        slug,
        nameAr,
        nameEn,
        sortOrder: i + 1,
        isActive: slug !== 'news',
      }),
    );
    catBySlug.set(slug, c);
  }

  // Demo catalog — the app's BIZ_SEED (frontend), reused as the DB seed so a
  // fresh deploy shows the same businesses. [bizId, nameAr, frontendCat, area,
  // rating, phone, hours, description]. b-sports1 is SKIPPED on purpose: the
  // E2E vendor 'ملعب النجوم الخماسي' below already is that business (same
  // name) and owns the field resource + its products. Seeded FIRST so the
  // four E2E vendors below stay the newest (the E2E suite looks vendors up
  // by name substring in createdAt-DESC order).
  const CAT_MAP: Record<string, string> = {
    sports: 'sports',
    food: 'restaurants',
    fashion: 'fashion',
    mobiles: 'mobiles',
    doctors: 'doctors',
    pharmacy: 'pharmacies',
    grocery: 'supermarkets',
    estate: 'real-estate',
    cars: 'cars',
    jobs: 'jobs',
    edu: 'education',
    homesvc: 'home-services',
    events: 'events',
    transport: 'transport',
    shops: 'shops',
    gov: 'government',
    classified: 'classifieds',
    news: 'news',
    outings: 'outings',
  };
  const OWNER_BY_CAT: Record<string, { id: string }> = {
    sports: fieldOwner,
    food: vendorOwner,
    fashion: vendorOwner,
    mobiles: vendorOwner,
    doctors: doctorOwner,
    pharmacy: doctorOwner,
    grocery: vendorOwner,
    estate: owner2,
    cars: owner2,
    jobs: owner2,
    edu: owner2,
    homesvc: owner3,
    events: owner3,
    transport: owner3,
    shops: vendorOwner,
    gov: owner4,
    classified: owner4,
    news: owner4,
    outings: owner3,
  };
  const BIZ_SEED: [
    string,
    string,
    string,
    string,
    number,
    string,
    string,
    string,
  ][] = [
    [
      'b-sports2',
      'أكاديمية المستقبل لكرة القدم',
      'sports',
      'طريق صفط زريق',
      4.6,
      '0100 000 0102',
      '4 عصرًا — 10 مساءً',
      'أكاديمية لتدريب الناشئين من 6 إلى 16 سنة مع مدربين معتمدين.',
    ],
    // قسم الخروجات والألعاب (2026-12-09): ملاهي أطفال + بلايستيشن —
    // مكانين تجريبيين بمورد حجز بالساعة لكل واحد (شوف موارد الحجز أدناه).
    [
      'b-out1',
      'ملاهي النجوم للأطفال',
      'outings',
      'شارع الجمهورية — بجوار مول ديرب',
      4.7,
      '0100 000 0901',
      '10 صباحًا — 11 مساءً',
      'ملاهي أطفال: ترامبولين وزحاليق ومنطقة ألعاب آمنة للأعمار من 3 إلى 12 سنة.',
    ],
    [
      'b-out2',
      'بلايستيشن النجوم',
      'outings',
      'وسط البلد — شارع النصر',
      4.6,
      '0100 000 0902',
      '12 ظهرًا — 11 مساءً',
      'أجهزة بلايستيشن 5 بشاشات كبيرة وجلسات مريحة، وحجز بالساعة.',
    ],
    [
      'b-food1',
      'مطعم دار الضيافة',
      'food',
      'وسط البلد — شارع النصر',
      4.9,
      '0100 000 0201',
      '10 صباحًا — 12 منتصف الليل',
      'مشويات وطواجن ومأكولات شرقية.',
    ],
    [
      'b-food2',
      'كافيه ليالي ديرب',
      'food',
      'شارع الجمهورية',
      4.5,
      '0100 000 0202',
      '9 صباحًا — 1 صباحًا',
      'قهوة مختصة ومشروبات وحلويات مع جلسات عائلية.',
    ],
    [
      'b-food3',
      'مشويات الحاج محمود',
      'food',
      'المناحريت',
      4.7,
      '0100 000 0203',
      '11 صباحًا — 11 مساءً',
      'كباب وكفتة وريش على الفحم، لحوم بلدية يوميًا.',
    ],
    [
      'b-fash1',
      'أزياء الأميرة',
      'fashion',
      'مول ديرب — الدور الثاني',
      4.6,
      '0100 000 0301',
      '10 صباحًا — 10 مساءً',
      'فساتين سهرة وعبايات وملابس محجبات بأحدث الموديلات.',
    ],
    [
      'b-fash2',
      'النور للملابس الرجالي',
      'fashion',
      'شارع النصر',
      4.4,
      '0100 000 0302',
      '10 صباحًا — 11 مساءً',
      'بدل وقمصان وبناطيل رجالي، خامات قطنية مصرية.',
    ],
    [
      'b-mob1',
      'فون ستور',
      'mobiles',
      'وسط البلد — شارع الجمهورية',
      4.7,
      '0100 000 0401',
      '10 صباحًا — 11 مساءً',
      'موبايلات جديدة ومستعملة بضمان، وإكسسوارات أصلية.',
    ],
    [
      'b-mob2',
      'عالم الموبايلات والصيانة',
      'mobiles',
      'بهنيا',
      4.3,
      '0100 000 0402',
      '10 صباحًا — 10 مساءً',
      'صيانة فورية للشاشات والبطاريات مع ضمان على الإصلاح.',
    ],
    [
      'b-doc1',
      'عيادة د. أحمد سامي — طب الأطفال',
      'doctors',
      'شارع النصر — برج الأطباء',
      4.9,
      '0100 000 0501',
      '5 مساءً — 10 مساءً',
      'استشاري طب الأطفال وحديثي الولادة. الحجز المسبق بالتليفون.',
    ],
    [
      'b-doc2',
      'مركز النور الطبي',
      'doctors',
      'وسط البلد',
      4.5,
      '0100 000 0502',
      '9 صباحًا — 11 مساءً',
      'عيادات باطنة وأسنان وجلدية ومعمل تحاليل في مكان واحد.',
    ],
    [
      'b-pha1',
      'صيدلية الشفاء',
      'pharmacy',
      'شارع الجمهورية',
      4.8,
      '0100 000 0601',
      '24 ساعة',
      'توصيل للمنازل داخل ديرب نجم، وقياس ضغط وسكر مجانًا.',
    ],
    [
      'b-pha2',
      'صيدلية الحياة',
      'pharmacy',
      'صفط زريق',
      4.6,
      '0100 000 0602',
      '8 صباحًا — 2 صباحًا',
      'أدوية ومستحضرات تجميل ومنتجات أطفال.',
    ],
    [
      'b-gro1',
      'سوبر ماركت الخير',
      'grocery',
      'وسط البلد — شارع النصر',
      4.7,
      '0100 000 0701',
      '7 صباحًا — 1 صباحًا',
      'بقالة وخضروات ولحوم مجمدة.',
    ],
    [
      'b-gro2',
      'خضار وفاكهة البلد',
      'grocery',
      'سوق ديرب نجم',
      4.5,
      '0100 000 0702',
      '6 صباحًا — 10 مساءً',
      'خضروات وفاكهة طازجة يوميًا من المزارع المحلية.',
    ],
    [
      'b-gro3',
      'مخبز التنور البلدي',
      'grocery',
      'المناحريت',
      4.8,
      '0100 000 0703',
      '5 صباحًا — 9 مساءً',
      'عيش بلدي وفينو ومخبوزات بالسمن البلدي.',
    ],
    [
      'b-est1',
      'مكتب النجم للعقارات',
      'estate',
      'شارع الجمهورية',
      4.4,
      '0100 000 0801',
      '10 صباحًا — 9 مساءً',
      'شقق وأراضٍ ومحلات للبيع والإيجار في ديرب نجم وقراها.',
    ],
    [
      'b-est2',
      'عقارات المستقبل',
      'estate',
      'طحا المرج',
      4.2,
      '0100 000 0802',
      '10 صباحًا — 9 مساءً',
      'تسويق عقاري وتشطيبات، مع معاينة مجانية.',
    ],
    [
      'b-car1',
      'معرض النور للسيارات',
      'cars',
      'طريق ديرب — الزقازيق',
      4.5,
      '0100 000 0901',
      '10 صباحًا — 10 مساءً',
      'سيارات مستعملة بحالة ممتازة مع إمكانية التقسيط عبر البنوك.',
    ],
    [
      'b-car2',
      'مركز الأمان لصيانة السيارات',
      'cars',
      'العصايد',
      4.6,
      '0100 000 0902',
      '9 صباحًا — 9 مساءً',
      'ميكانيكا وكهرباء وعفشة، وكشف كمبيوتر.',
    ],
    // قسم السيارات — 4 أنواع (أحمد 2026-12-09): b-car1 مستعملة،
    // b-car3 جديدة، b-car4 تأجير، b-car2 ورشة صيانة.
    [
      'b-car3',
      'معرض الفجر للسيارات الجديدة',
      'cars',
      'طريق ديرب — الزقازيق',
      4.7,
      '0100 000 0903',
      '10 صباحًا — 10 مساءً',
      'سيارات جديدة زيرو من الوكيل مع ضمان وصيانة مجانية.',
    ],
    [
      'b-car4',
      'مكتب النور لتأجير السيارات',
      'cars',
      'وسط البلد',
      4.4,
      '0100 000 0904',
      '9 صباحًا — 9 مساءً',
      'تأجير سيارات باليوم — استلام وتسليم من المكتب.',
    ],
    [
      'b-job1',
      'شركة النخبة للتوظيف',
      'jobs',
      'برج الأطباء — الدور الثالث',
      4.1,
      '0100 000 1001',
      '9 صباحًا — 5 مساءً',
      'فرص عمل داخل ديرب نجم وقراها للمؤهلات المختلفة.',
    ],
    [
      'b-job2',
      'بوابة وظائف ديرب',
      'jobs',
      'أونلاين',
      4.0,
      '0100 000 1002',
      'على مدار الساعة',
      'إعلانات وظائف محلية محدثة من أصحاب الأعمال في المدينة والقرى.',
    ],
    [
      'b-edu1',
      'مركز التفوق التعليمي',
      'edu',
      'شارع النصر',
      4.7,
      '0100 000 1101',
      '12 ظهرًا — 9 مساءً',
      'دروس تقوية لجميع المراحل، ومجموعات صغيرة.',
    ],
    [
      'b-edu2',
      'حضانة براعم المستقبل',
      'edu',
      'كفر الجنيدي',
      4.8,
      '0100 000 1102',
      '7 صباحًا — 3 عصرًا',
      'حضانة مرخصة بمنهج منتسوري وحديقة ألعاب آمنة.',
    ],
    [
      'b-hsv1',
      'أبو يوسف — كهرباء وصيانة',
      'homesvc',
      'يغطي ديرب نجم وقراها',
      4.9,
      '0100 000 1201',
      'على مدار الساعة للطوارئ',
      'تأسيس وتشطيب كهرباء وصيانة أجهزة، زيارة منزلية بنفس اليوم.',
    ],
    [
      'b-hsv2',
      'شركة اللمسة للنظافة ونقل الأثاث',
      'homesvc',
      'وسط البلد',
      4.4,
      '0100 000 1202',
      '8 صباحًا — 8 مساءً',
      'تنظيف منازل وشقق ونقل أثاث بسيارات مجهزة.',
    ],
    [
      'b-evt1',
      'قاعة ليالينا للأفراح',
      'events',
      'طريق صفط زريق',
      4.8,
      '0100 000 1301',
      'بالحجز المسبق',
      'قاعة مكيفة تسع 500 فرد مع بوفيه مفتوح وديكور كامل.',
    ],
    [
      'b-evt2',
      'استوديو النجم للتصوير',
      'events',
      'شارع الجمهورية',
      4.6,
      '0100 000 1302',
      '10 صباحًا — 10 مساءً',
      'تصوير أفراح ومناسبات وفيديو احترافي.',
    ],
    [
      'b-trn1',
      'ديرب إكسبريس للتوصيل',
      'transport',
      'يغطي المدينة والقرى',
      4.5,
      '0100 000 1401',
      '8 صباحًا — 12 منتصف الليل',
      'توصيل طلبات وطرود داخل ديرب نجم وقراها.',
    ],
    [
      'b-trn2',
      'النور لنقل الأثاث',
      'transport',
      'وسط البلد',
      4.3,
      '0100 000 1402',
      '8 صباحًا — 8 مساءً',
      'نقل أثاث داخل المحافظة بعمالة مدربة.',
    ],
    [
      'b-shp1',
      'مول ديرب التجاري',
      'shops',
      'وسط البلد',
      4.4,
      '0100 000 1501',
      '10 صباحًا — 11 مساءً',
      'أكثر من 40 محلًا: ملابس وعطور وأجهزة كهربائية وهدايا.',
    ],
    [
      'b-shp2',
      'العطور الملكية',
      'shops',
      'مول ديرب — الدور الأرضي',
      4.7,
      '0100 000 1502',
      '10 صباحًا — 10 مساءً',
      'عطور شرقية وفرنسية وتركيب عطور حسب الطلب.',
    ],
    [
      'b-gov1',
      'مكتب بريد ديرب نجم',
      'gov',
      'وسط البلد',
      4.0,
      '—',
      '8 صباحًا — 3 عصرًا',
      'خدمات بريدية وحوالات وصرف معاشات. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov2',
      'الوحدة الصحية بصفط زريق',
      'gov',
      'صفط زريق',
      4.1,
      '—',
      '8 صباحًا — 2 ظهرًا',
      'رعاية أولية وتطعيمات ومتابعة حمل. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov3',
      'مستشفى ديرب نجم المركزي',
      'gov',
      'وسط البلد — شارع المستشفى',
      4.0,
      '055 377 2000',
      '24 ساعة — طوارئ',
      'مستشفى عام: طوارئ واستقبال وعيادات خارجية. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov4',
      'مجلس مدينة ديرب نجم',
      'gov',
      'وسط البلد',
      4.0,
      '—',
      '8 صباحًا — 2 ظهرًا',
      'خدمات مجلس المدينة والتراخيص والنظافة. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov5',
      'السجل المدني بديرب نجم',
      'gov',
      'وسط البلد',
      4.0,
      '—',
      '8 صباحًا — 2 ظهرًا',
      'بطاقات رقم قومي وشهادات ميلاد ووفاة وقيد عائلي. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov6',
      'مكتب تموين ديرب نجم',
      'gov',
      'وسط البلد',
      4.0,
      '—',
      '8 صباحًا — 2 ظهرًا',
      'بطاقات التموين وإضافة المواليد وخدمات الدعم. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov7',
      'الإدارة التعليمية بديرب نجم',
      'gov',
      'وسط البلد',
      4.0,
      '—',
      '8 صباحًا — 2 ظهرًا',
      'شؤون المدارس والطلاب والمعلمين بالمركز. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-gov8',
      'ماكينة صراف آلي — البنك الأهلي المصري',
      'gov',
      'وسط البلد — شارع الجمهورية',
      4.0,
      '—',
      '24 ساعة',
      'صراف آلي للسحب والإيداع. إدخال إرشادي ضمن الدليل المجتمعي.',
    ],
    [
      'b-cls1',
      'الإعلانات المبوبة',
      'classified',
      'أونلاين',
      4.2,
      '0100 000 1701',
      'على مدار الساعة',
      MERGED_ADS_DESCRIPTION,
    ],
    [
      'b-nws1',
      'أخبار ديرب نجم',
      'news',
      'أونلاين',
      4.3,
      '—',
      'على مدار الساعة',
      'أخبار المدينة والقرى التابعة من مصادر معتمدة إداريًا قبل النشر.',
    ],
    [
      'b-nws2',
      'فعاليات ومناسبات الشرقية',
      'news',
      'أونلاين',
      4.2,
      '—',
      'على مدار الساعة',
      'فعاليات رياضية وثقافية ومبادرات مجتمعية في ديرب نجم والشرقية.',
    ],
  ];
  // Final-audit W6 (D-W4-1) — the BOOKABLE demo vendors must offer at
  // least one prepaid method: bookings are prepaid-only, and legacy
  // derive mode offers COD only when paymentDetails is empty, so a
  // lesson / hall / table / doctor / field vendor with `{}` refused
  // EVERY payment method (prepaid → 400 «Vendor does not offer this
  // payment method», COD → 400 «Bookings are prepaid only»). InstaPay
  // handles ONLY — no wallet number is invented here (a phone number
  // is not proof of a wallet, R35 D-48); the handles follow the
  // standing fixture pattern of the four hand-built vendors below
  // («chef@instapay» …) and are clearly fixtures, never a real
  // person's handle. Non-bookable demo vendors keep `{}` (COD only
  // until real details are registered). S4b — each handle carries its
  // fixture account-holder name too: a payment-details save now
  // requires the name with the number, so a nameless seed row could
  // never be re-saved (R63 (e) re-saves the field vendor's details).
  const BOOKABLE_SEED_PAYMENTS: Record<
    string,
    { instapay: string; instapayName: string }
  > = {
    'b-sports2': {
      instapay: 'academy@instapay',
      instapayName: 'أكاديمية النجوم',
    },
    'b-food1': {
      instapay: 'dar-al-diafa@instapay',
      instapayName: 'دار الضيافة',
    },
    'b-food2': {
      instapay: 'layali-deirb@instapay',
      instapayName: 'ليالي ديرب',
    },
    'b-food3': {
      instapay: 'hag-mahmoud@instapay',
      instapayName: 'الحاج محمود',
    },
    'b-doc1': {
      instapay: 'dr-ahmed-samy@instapay',
      instapayName: 'دكتور أحمد سامي',
    },
    'b-doc2': {
      instapay: 'nour-medical@instapay',
      instapayName: 'مركز النور الطبي',
    },
    'b-edu1': { instapay: 'tafawoq@instapay', instapayName: 'مركز التفوق' },
    'b-evt1': {
      instapay: 'layalina-hall@instapay',
      instapayName: 'قاعة ليالينا',
    },
    // قسم الخروجات والألعاب (2026-12-09): إنستاباي لمكاني الألعاب.
    'b-out1': {
      instapay: 'nogoum-kids@instapay',
      instapayName: 'ملاهي النجوم للأطفال',
    },
    'b-out2': {
      instapay: 'nogoum-ps@instapay',
      instapayName: 'بلايستيشن النجوم',
    },
    // قسم السيارات (2026-12-09): إنستاباي لمكتب التأجير (حجوزات
    // مدفوعة مسبقًا — بلا تفاصيل دفع مبيبقاش قابل للحجز).
    'b-car4': {
      instapay: 'nour-rental@instapay',
      instapayName: 'مكتب النور لتأجير السيارات',
    },
    // Phase4 unified gate (2026-12-14): home-service / transport
    // offers are chosen through the same prepaid service-booking
    // flow (frontend chooseOffer), so the cleaning + transport demo
    // vendors were unbookable with `{}` — a customer could never
    // confirm a توصيل طلبات / تنظيف request with a real booking.
    'b-hsv2': {
      instapay: 'lamsa-cleaning@instapay',
      instapayName: 'شركة اللمسة للنظافة ونقل الأثاث',
    },
    'b-trn1': {
      instapay: 'diarb-express@instapay',
      instapayName: 'ديرب إكسبريس للتوصيل',
    },
    'b-trn2': {
      instapay: 'nour-moving@instapay',
      instapayName: 'النور لنقل الأثاث',
    },
  };
  // قسم السيارات — النوع الفرعي لكل نشاط (أحمد 2026-12-09):
  // b-car1 مستعملة / b-car3 جديدة / b-car4 تأجير / b-car2 ورشة.
  const CARS_KIND_BY_BIZ: Record<string, string> = {
    'b-car1': 'used',
    'b-car3': 'new',
    'b-car4': 'rental',
    'b-car2': 'workshop',
  };
  const vendors = ds.getRepository(Vendor);
  const vendorByBiz = new Map<string, Vendor>();
  // Zone-to-zone (2026-12-08) — seed pins: every demo vendor gets an
  // approximate pin for his zone (city centre for in-town places; the
  // zone centroid for village rows), with a small deterministic offset
  // per row so pins are not all identical. These are DEMO pins for
  // demo rows — a real vendor pins his exact place at registration.
  // 'أونلاين' rows (online-only activities, no shop) get NO pin on
  // purpose: they never take delivery, and their locationComplete
  // stays false so the panel prompt can reach them.
  const SEED_ZONE_PINS: Record<string, [number, number]> = {
    'z-city': [30.751545, 31.457491],
    'z-near': [30.78, 31.48],
    'z-far': [30.85, 31.55],
    'z-hamlet': [30.72, 31.42],
  };
  let bizIdx = 0;
  for (const [
    bizId,
    nameAr,
    fcat,
    area,
    ,
    phone,
    hours,
    description,
  ] of BIZ_SEED) {
    const slug = CAT_MAP[fcat];
    const cleanPhone = phone.replace(/\s+/g, '');
    const bizPin =
      area.trim() === 'أونلاين'
        ? null
        : (() => {
            const zone = areaZoneId(area) ?? 'z-city';
            const [plat, plng] =
              SEED_ZONE_PINS[zone] ?? SEED_ZONE_PINS['z-city'];
            return {
              lat: plat + (bizIdx % 5) * 0.0004,
              lng: plng + (bizIdx % 7) * 0.0004,
            };
          })();
    bizIdx++;
    const v = await vendors.save(
      vendors.create({
        ownerId: OWNER_BY_CAT[fcat].id,
        nameAr,
        categoryId: catBySlug.get(slug)!.id,
        city: 'ديرب نجم',
        area,
        status: 'approved',
        description,
        hours,
        phone: cleanPhone === '—' ? undefined : cleanPhone,
        ...(bizPin ? { lat: bizPin.lat, lng: bizPin.lng } : {}),
        // Final-audit W5 (§10 item 3 / 4.17): the seed used to write the
        // display rating (4.x) with ratingCount 0 — a self-contradiction
        // (an average of no reviews) that leaked to the live fashion
        // vendor as 4.6/0. A vendor starts with NO rating until a real
        // review exists; the `rating` value from the tuple below is
        // intentionally not stored anymore.
        ratingAvg: 0,
        ratingCount: 0,
        // R35 (sections item 8 / D-48) — NO payment details here: a
        // phone number is not proof of a Vodafone Cash wallet, so the
        // old phone-derived {wallets:{vodafone: phone}} is gone. These
        // demo vendors offer cash-on-delivery only until real details
        // are registered; the four E2E fixtures below keep their
        // explicit details. Final-audit W6 (D-W4-1) — EXCEPT the
        // bookable ones: a lesson / hall / table / doctor / field
        // vendor with `{}` is unbookable (bookings are prepaid-only),
        // so those eight carry a fixture InstaPay handle from
        // BOOKABLE_SEED_PAYMENTS above.
        paymentDetails: BOOKABLE_SEED_PAYMENTS[bizId] ?? {},
        // قسم السيارات — النوع الفرعي (أحمد 2026-12-09).
        carsKind: CARS_KIND_BY_BIZ[bizId] ?? null,
      }),
    );
    vendorByBiz.set(bizId, v);
  }

  // Vendors (demo, with REAL-shaped payment details — demo numbers only).
  // These four are the E2E suite's fixtures (names + payment details are
  // asserted by test-e2e.py) — keep them exactly as they were.
  const restaurant = await vendors.save(
    vendors.create({
      ownerId: vendorOwner.id,
      nameAr: 'مطعم الشيف — ديرب نجم',
      categoryId: catBySlug.get('restaurants')!.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      status: 'approved',
      // R53: the fixture restaurant carries real place coordinates
      // (Diarb Negm centre — the same point the frontend uses as its
      // map centre), so the courier distance ordering (sort group 0,
      // nearest-first by true distance) IS exercisable from seed: one
      // runtime location post from a courier is enough for
      // GET /deliveries/available-couriers?vendorId=<restaurant> to
      // return a real distanceKm. Before this, ZERO seeded vendors had
      // coordinates and every distanceKm was null on a fresh seed.
      lat: 30.751545,
      lng: 31.457491,
      // اسم البنك (أحمد 2026-12-08) — نفس قاعدة S4b: الحفظ الجديد
      // لازم يكمّل اسم البنك مع رقم الحساب، فالصف البذري نفسه مكتمل.
      paymentDetails: {
        bankAccount: 'EG001234567890123456789',
        bankAccountName: 'محمد أحمد علي حسن',
        bankName: 'البنك الأهلي المصري',
        wallets: { vodafone: '01001234567', etisalat: '01111234567' },
        walletNames: {
          vodafone: 'محمد أحمد علي حسن',
          etisalat: 'محمد أحمد علي حسن',
        },
        instapay: 'chef@instapay',
        instapayName: 'محمد أحمد علي حسن',
      },
    }),
  );
  const pharmacy = await vendors.save(
    vendors.create({
      ownerId: vendorOwner.id,
      nameAr: 'صيدلية النور',
      categoryId: catBySlug.get('pharmacies')!.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      status: 'approved',
      // Zone-to-zone (2026-12-08): seed pin for the fixture pharmacy
      // (city centre, like the fixture restaurant above).
      lat: 30.7518,
      lng: 31.4578,
      paymentDetails: {
        wallets: { vodafone: '01007654321' },
        walletNames: { vodafone: 'صيدلية النور' },
        instapay: 'nour-pharmacy@instapay',
        instapayName: 'صيدلية النور',
      },
    }),
  );
  const clinic = await vendors.save(
    vendors.create({
      ownerId: doctorOwner.id,
      nameAr: 'عيادة د. أحمد — أطفال',
      categoryId: catBySlug.get('doctors')!.id,
      city: 'ديرب نجم',
      area: 'حي السلام',
      status: 'approved',
      // Zone-to-zone (2026-12-08): seed pin for the fixture clinic
      // (حي السلام, just north-east of the centre).
      lat: 30.758,
      lng: 31.462,
      // Fix round 8 — the clinic vendor had no description/hours at all
      // (the audit fills them from here); hours match its resource
      // (09:00–17:00). No phone on record — left unset, never invented.
      description: 'عيادة أطفال — كشف ومتابعة للأطفال وحديثي الولادة.',
      hours: '9 صباحًا — 5 مساءً',
      paymentDetails: {
        wallets: { orange: '01223456789' },
        walletNames: { orange: 'دكتور أحمد' },
        instapay: 'dr-ahmed@instapay',
        instapayName: 'دكتور أحمد',
      },
    }),
  );
  const field = await vendors.save(
    vendors.create({
      ownerId: fieldOwner.id,
      nameAr: 'ملعب النجوم الخماسي',
      categoryId: catBySlug.get('sports')!.id,
      city: 'ديرب نجم',
      area: 'أطراف المدينة',
      status: 'approved',
      // Zone-to-zone (2026-12-08): seed pin for the fixture field
      // (city outskirts, south-west of the centre).
      lat: 30.745,
      lng: 31.45,
      paymentDetails: {
        wallets: { vodafone: '01009876543' },
        walletNames: { vodafone: 'ملعب النجوم' },
      },
    }),
  );

  // Staff user is scoped to the restaurant with the limited role
  staffUser.customRoleId = staffRole!.id;
  staffUser.scopeVendorId = restaurant.id;
  await users.save(staffUser);

  // Products
  const products = ds.getRepository(Product);
  const p1 = await products.save(
    products.create({
      vendorId: restaurant.id,
      categoryId: restaurant.categoryId,
      nameAr: 'وجبة فراخ مشوية',
      description: 'فراخ مشوية + أرز + سلطة',
      price: 120,
      unit: 'piece',
      stock: 50,
      imageUrl:
        'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=640&q=70',
    }),
  );
  const p2 = await products.save(
    products.create({
      vendorId: restaurant.id,
      categoryId: restaurant.categoryId,
      nameAr: 'بيتزا خضار كبيرة',
      description: 'بيتزا خضار كبيرة بالجبن والخضار الطازج.',
      price: 150,
      unit: 'piece',
      stock: 30,
      imageUrl:
        'https://thumb.wikimedia.org/wikipedia/commons/thumb/1/13/Margarita_Pizza.jpg/960px-Margarita_Pizza.jpg',
    }),
  );
  await products.save(
    products.create({
      vendorId: pharmacy.id,
      categoryId: pharmacy.categoryId,
      nameAr: 'فيتامين سي 1000',
      description: 'فيتامين سي 1000 لدعم المناعة.',
      price: 85,
      unit: 'piece',
      stock: 100,
      imageUrl:
        'https://images.unsplash.com/photo-1471864190281-a93a3070b6de?auto=format&fit=crop&w=640&q=70',
    }),
  );

  // Products — the app's PROD_SEED (frontend), with the verified photo URLs.
  // [id, biz, nameAr, price, oldPrice|null, description, stock]
  // p17/p18 (field-hour products) belong to the E2E field vendor, which IS
  // b-sports1 ('ملعب النجوم الخماسي').
  const U = 'https://images.unsplash.com/';
  const PROD_IMG: Record<string, string> = {
    p1: U + 'photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=640&q=70',
    p2: U + 'photo-1512058564366-18510be2db19?auto=format&fit=crop&w=640&q=70',
    p3: U + 'photo-1547592180-85f173990554?auto=format&fit=crop&w=640&q=70',
    p4: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c8/K%C3%BCnefe.jpg/500px-K%C3%BCnefe.jpg',
    p5: U + 'photo-1600271886742-f049cd451bba?auto=format&fit=crop&w=640&q=70',
    p6: U + 'photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=640&q=70',
    p7: U + 'photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=640&q=70',
    p8: U + 'photo-1586201375761-83865001e31c?auto=format&fit=crop&w=640&q=70',
    p9: U + 'photo-1610725664285-7c57e6eeac3f?auto=format&fit=crop&w=640&q=70',
    p10: U + 'photo-1592924357228-91a4daadcfea?auto=format&fit=crop&w=640&q=70',
    p11: U + 'photo-1445205170230-053b83016050?auto=format&fit=crop&w=640&q=70',
    p12: U + 'photo-1441986300917-64674bd600d8?auto=format&fit=crop&w=640&q=70',
    p13: U + 'photo-1590658268037-6bf12165a8df?auto=format&fit=crop&w=640&q=70',
    p19: U + 'photo-1590658268037-6bf12165a8df?auto=format&fit=crop&w=640&q=70',
    p21: U + 'photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=640&q=70',
    p22: U + 'photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=640&q=70',
    p14: U + 'photo-1583863788434-e58a36330cf0?auto=format&fit=crop&w=640&q=70',
    p20: U + 'photo-1583863788434-e58a36330cf0?auto=format&fit=crop&w=640&q=70',
    p15: U + 'photo-1471864190281-a93a3070b6de?auto=format&fit=crop&w=640&q=70',
    p16: U + 'photo-1556228720-195a672e8a03?auto=format&fit=crop&w=640&q=70',
    p17: U + 'photo-1529900748604-07564a03e7a6?auto=format&fit=crop&w=640&q=70',
    p18: U + 'photo-1522778119026-d647f0596c20?auto=format&fit=crop&w=640&q=70',
  };
  // D9: صور الأنشطة — كل نشاط له صورة مطابقة من صوره الموثقة (صورة منتج
  // من نفس النشاط حيث أمكن؛ مول ديرب والعطور ومعرض السيارات بصور موثقة
  // جديدة من نفس البحث). تُطبَّق على البائعين المنشأين أعلاه.
  const VENDOR_IMG: Record<string, string> = {
    'b-food1': PROD_IMG['p1'],
    'b-gro1': PROD_IMG['p7'],
    'b-gro2': PROD_IMG['p10'],
    'b-fash1': PROD_IMG['p12'],
    'b-mob1': PROD_IMG['p21'],
    'b-mob2': PROD_IMG['p22'],
    'b-pha1': PROD_IMG['p15'],
    'b-sports1': PROD_IMG['p17'],
    'b-shp1':
      'https://images.pexels.com/photos/26736140/pexels-photo-26736140/free-photo-of-black-elegant-leather-handbag-against-white-background.jpeg?auto=compress&w=1260&h=750&dpr=1',
    'b-shp2':
      'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b3/Bottle_of_L%27Aimant_perfume_-_Coty_-1927-1.jpg/960px-Bottle_of_L%27Aimant_perfume_-_Coty_-1927-1.jpg',
    'b-car1':
      'https://upload.wikimedia.org/wikipedia/commons/thumb/5/52/2019_Hyundai_Elantra_Sedan.jpg/960px-2019_Hyundai_Elantra_Sedan.jpg',
  };
  for (const [bizId, imageUrl] of Object.entries(VENDOR_IMG)) {
    const v = vendorByBiz.get(bizId);
    if (v) {
      v.imageUrl = imageUrl;
      await vendors.save(v);
    }
  }
  // D-S3-05: وحدة البيع للبقالة — الكيلو/اللتر بدل «قطعة» الافتراضية.
  const PROD_SEED_UNITS: Record<string, string> = {
    p7: 'liter',
    p8: 'kilo',
    p9: 'kilo',
    p10: 'kilo',
  };
  const PROD_SEED: [
    string,
    string,
    string,
    number,
    number | null,
    string,
    number,
    string[]?,
  ][] = [
    [
      'p1',
      'b-food1',
      'مشويات مشكلة (1 كجم)',
      250,
      300,
      'كباب وكفتة وريش على الفحم مع أرز بسمتي وسلطات.',
      12,
    ],
    [
      'p2',
      'b-food1',
      'كبسة فراخ',
      120,
      null,
      'فرخة كاملة على أرز كبسة بالمكسرات.',
      20,
    ],
    [
      'p3',
      'b-food1',
      'طاجن لحمة بالبصل',
      180,
      null,
      'لحم بلدي مطهو ببطء في طاجن فخاري.',
      8,
    ],
    [
      'p4',
      'b-food1',
      'كنافة نابلسية',
      60,
      75,
      'كنافة بالجبن العكاوي وقطر خفيف.',
      15,
    ],
    [
      'p5',
      'b-food1',
      'عصير مانجو طبيعي',
      30,
      null,
      'مانجو زبدة طازجة بدون إضافات.',
      30,
    ],
    [
      'p6',
      'b-food1',
      'سلطة خضراء مشكلة',
      25,
      null,
      'خضروات طازجة مع زيت زيتون وليمون.',
      25,
    ],
    [
      'p7',
      'b-gro1',
      'زيت عباد الشمس 1 لتر',
      95,
      115,
      'زيت نقي للطهي والقلي.',
      40,
    ],
    [
      'p8',
      'b-gro1',
      'أرز مصري 5 كجم',
      185,
      null,
      'أرز أبيض فاخر حبة قصيرة.',
      22,
    ],
    ['p9', 'b-gro1', 'سكر أبيض 1 كجم', 32, null, 'سكر ناعم معبأ.', 60],
    [
      'p10',
      'b-gro2',
      'طماطم بلدي (1 كجم)',
      18,
      null,
      'طماطم طازجة من مزارع ديرب.',
      50,
    ],
    // Fix round 15 follow-up (R-26) — real sizes on the fashion
    // vendor's sized goods (the dress already carried its range in
    // its description; the abaya had none anywhere): dress 38–46,
    // abaya 52–60. Other products carry no sizes (null).
    [
      'p11',
      'b-fash1',
      'فستان سهرة',
      850,
      1100,
      'فستان سهرة بقصّة عصرية، مقاسات 38–46.',
      5,
      ['38', '40', '42', '44', '46'],
    ],
    [
      'p12',
      'b-fash1',
      'عباية خليجية',
      620,
      null,
      'عباية سوداء بتطريز ذهبي هادئ.',
      7,
      ['52', '54', '56', '58', '60'],
    ],
    [
      'p13',
      'b-mob1',
      'سماعات بلوتوث لاسلكية',
      450,
      550,
      'عزل ضوضاء وبطارية 30 ساعة.',
      14,
    ],
    [
      'p19',
      'b-mob2',
      'سماعات بلوتوث لاسلكية',
      420,
      520,
      'عزل ضوضاء وبطارية 30 ساعة.',
      9,
    ],
    [
      'p21',
      'b-mob1',
      'هاتف سمارت X5 — 128 جيجا',
      8500,
      null,
      'شاشة 6.5 بوصة، رام 8 جيجا، ضمان سنة.',
      6,
    ],
    [
      'p22',
      'b-mob2',
      'هاتف سمارت X5 — 128 جيجا',
      8299,
      null,
      'شاشة 6.5 بوصة، رام 8 جيجا، ضمان سنة.',
      4,
    ],
    [
      'p20',
      'b-mob2',
      'شاحن سريع 25 واط',
      265,
      null,
      'شاحن سريع بضمان 6 أشهر (للتجربة والمقارنة).',
      21,
    ],
    [
      'p14',
      'b-mob1',
      'شاحن سريع 25 واط',
      240,
      null,
      'شاحن أصلي بضمان سنة.',
      35,
    ],
    [
      'p15',
      'b-pha1',
      'فيتامين سي 1000 (20 قرص فوار)',
      145,
      null,
      'مكمل غذائي لدعم المناعة.',
      28,
    ],
    [
      'p16',
      'b-pha1',
      'كريم مرطب طبي 100 مل',
      95,
      null,
      'ترطيب عميق للبشرة الجافة.',
      19,
    ],
    [
      'p17',
      'b-sports1',
      'حجز ملعب خماسي — ساعة',
      150,
      null,
      'حجز ساعة في الفترة النهارية.',
      10,
    ],
    [
      'p18',
      'b-sports1',
      'حجز ملعب خماسي — ساعة ليلية',
      200,
      null,
      'حجز ساعة مع إضاءة ليلية كاملة.',
      10,
    ],
    // قسم الخروجات والألعاب (2026-12-09): منتجات ساعة لمكاني الألعاب —
    // سعر المنتج = سعر الساعة النهاري للمورد (فحص مطابقة المنتج).
    [
      'p25',
      'b-out1',
      'حجز ملاهي أطفال — ساعة',
      120,
      null,
      'حجز ساعة في ملاهي الأطفال بالفترة النهارية.',
      10,
    ],
    [
      'p26',
      'b-out2',
      'حجز بلايستيشن — ساعة',
      60,
      null,
      'حجز ساعة بلايستيشن بالفترة النهارية.',
      10,
    ],
    // R35 fix (D-28) — academy offerings so the academy page has
    // something to show and book (training sessions).
    [
      'p23',
      'b-sports2',
      'حصة تدريب ناشئين — مجموعة',
      80,
      null,
      'حصة تدريب جماعية للناشئين من 6 إلى 16 سنة مع مدرب معتمد.',
      30,
    ],
    [
      'p24',
      'b-sports2',
      'حصة تدريب خاص',
      150,
      null,
      'حصة تدريب فردية مع مدرب معتمد.',
      10,
    ],
  ];
  for (const [
    pid,
    bizId,
    nameAr,
    price,
    oldPrice,
    description,
    stock,
    sizes,
  ] of PROD_SEED) {
    const v = bizId === 'b-sports1' ? field : vendorByBiz.get(bizId)!;
    await products.save(
      products.create({
        vendorId: v.id,
        categoryId: v.categoryId,
        nameAr,
        description,
        price,
        oldPrice: oldPrice ?? null,
        unit: PROD_SEED_UNITS[pid] ?? 'piece',
        // Hour-booking products (field/outings) are services: the
        // P0-1 booking guard only attaches kind='service' products,
        // so kind='product' made seeded hour bookings unbookable.
        kind: ['p17', 'p18', 'p25', 'p26'].includes(pid)
          ? 'service'
          : 'product',
        stock,
        imageUrl: PROD_IMG[pid],
        sizes: sizes ?? null,
      }),
    );
  }

  // Bookable resources: field, restaurant table (50 EGP deposit), doctor
  const resources = ds.getRepository(BookableResource);
  await resources.save(
    resources.create({
      vendorId: field.id,
      categoryId: field.categoryId,
      type: 'field',
      nameAr: 'ملعب النجوم الخماسي',
      pricePerUnit: 150,
      nightPricePerUnit: 200,
      nightFromHour: 18,
      workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
    }),
  );
  await resources.save(
    resources.create({
      vendorId: restaurant.id,
      categoryId: restaurant.categoryId,
      type: 'table',
      nameAr: 'طاولة عائلية — مطعم الشيف',
      pricePerUnit: 0,
      depositAmount: 50,
      depositRefundPolicy:
        'يُخصم من الفاتورة عند الحضور؛ يُسترد عند الإلغاء قبل 24 ساعة؛ لا يُسترد عند عدم الحضور',
      workingHours: { from: '10:00', to: '23:00', slotMinutes: 60 },
    }),
  );
  await resources.save(
    resources.create({
      vendorId: clinic.id,
      categoryId: clinic.categoryId,
      type: 'doctor',
      nameAr: 'د. أحمد — أطفال',
      pricePerUnit: 150,
      // Fix round 10 (D-DOC-1): doctor slots are ONE HOUR (60 min) —
      // the UI books by the hour (e.g. 21:00–22:00). The old 30-min
      // slotMinutes made every doctor booking store durationMinutes 30
      // and endTime start+30 for an hour-long booking.
      workingHours: { from: '09:00', to: '17:00', slotMinutes: 60 },
      // Fix round 14 — follow-up defaults (Ahmed notes 19/37): 2
      // follow-ups per consultation; 1st free, 2nd 50 EGP. The doctor
      // changes them from his resource (PATCH /resources/:id).
      followUpCount: 2,
      followUpPrices: [0, 50],
    }),
  );

  // Extra bookable resources for the demo catalog businesses. Hours/prices
  // match the three above on purpose (the E2E suite takes resources[0] by
  // type, so any doctor here must keep 09:00–17:00 / 150 EGP).
  for (const bizId of ['b-food1', 'b-food2', 'b-food3']) {
    const v = vendorByBiz.get(bizId)!;
    await resources.save(
      resources.create({
        vendorId: v.id,
        categoryId: v.categoryId,
        type: 'table',
        nameAr: `طاولة — ${v.nameAr}`,
        pricePerUnit: 0,
        depositAmount: 50,
        depositRefundPolicy:
          'يُخصم من الفاتورة عند الحضور؛ يُسترد عند الإلغاء قبل 24 ساعة؛ لا يُسترد عند عدم الحضور',
        workingHours: { from: '10:00', to: '23:00', slotMinutes: 60 },
      }),
    );
  }
  // قسم الخروجات والألعاب (2026-12-09): مورد حجز بالساعة لكل مكان
  // ألعاب تجريبي — نفس محرك الملعب (سعر نهاري/ليلي، حد 3 ساعات،
  // نطاقات استرداد 48/24). النوع (subtype) على المورد نفسه.
  // أحمد 2026-12-09 (3 تعديلات — سعة الحجز): الملاهي تقبل 3
  // حجوزات كل نص ساعة و6 في الساعة؛ البلايستيشن 2 كل نص ساعة
  // و4 في الساعة (الملاعب سعة 1 بسبب منع الحجز المزدوج).
  const OUTINGS_RESOURCES: [
    string,
    string,
    string,
    number,
    number,
    string,
    string,
    number,
    number,
  ][] = [
    // [bizId, subtype, nameAr, dayPrice, nightPrice, from, to, capHalf, capHour]
    [
      'b-out1',
      'kids_play',
      'صالة ألعاب — ملاهي النجوم للأطفال',
      120,
      180,
      '10:00',
      '23:00',
      3,
      6,
    ],
    [
      'b-out2',
      'playstation',
      'صالة بلايستيشن — بلايستيشن النجوم',
      60,
      80,
      '12:00',
      '23:00',
      2,
      4,
    ],
  ];
  for (const [
    bizId,
    subtype,
    nameAr,
    dayPrice,
    nightPrice,
    from,
    to,
    capHalf,
    capHour,
  ] of OUTINGS_RESOURCES) {
    const v = vendorByBiz.get(bizId)!;
    await resources.save(
      resources.create({
        vendorId: v.id,
        categoryId: v.categoryId,
        type: 'outings',
        subtype,
        nameAr,
        pricePerUnit: dayPrice,
        nightPricePerUnit: nightPrice,
        nightFromHour: 18,
        workingHours: { from, to, slotMinutes: 60 },
        maxBookingsPerHalfHour: capHalf,
        maxBookingsPerHour: capHour,
      }),
    );
  }
  // قسم السيارات — التأجير (أحمد 2026-12-09): عربية واحدة للإيجار
  // باليوم (800 جنيه/يوم، استلام 09:00–21:00) من مكتب النور.
  const RENTAL_RESOURCES: [string, string, number, string, string][] = [
    // [bizId, nameAr, dayPrice, from, to]
    ['b-car4', 'تويوتا كورولا 2022 — للإيجار', 800, '09:00', '21:00'],
  ];
  for (const [bizId, nameAr, dayPrice, from, to] of RENTAL_RESOURCES) {
    const v = vendorByBiz.get(bizId)!;
    await resources.save(
      resources.create({
        vendorId: v.id,
        categoryId: v.categoryId,
        type: 'rental',
        nameAr,
        pricePerUnit: dayPrice,
        workingHours: { from, to, slotMinutes: 60 },
      }),
    );
  }
  // Fix round 8 — doctor fees/hours from the vendors' own stated hours:
  // b-doc1 (عيادة د. أحمد سامي) fee 200 + 17:00–22:00 (vendor hours
  // '5 مساءً — 10 مساءً'); b-doc2 (مركز النور الطبي) fee 150 +
  // 09:00–23:00 (vendor hours '9 صباحًا — 11 مساءً'). The kids clinic
  // resource above stays 150 / 09:00–17:00 AND is created FIRST, so the
  // E2E suite's resources[0]-by-type lookup keeps assuming those values.
  const DOCTOR_FIX: [string, number, string, string][] = [
    ['b-doc1', 200, '17:00', '22:00'],
    ['b-doc2', 150, '09:00', '23:00'],
  ];
  for (const [bizId, fee, from, to] of DOCTOR_FIX) {
    const v = vendorByBiz.get(bizId)!;
    await resources.save(
      resources.create({
        vendorId: v.id,
        categoryId: v.categoryId,
        type: 'doctor',
        nameAr: v.nameAr,
        pricePerUnit: fee,
        // Fix round 10 (D-DOC-1): 60-min doctor slots (was 30).
        workingHours: { from, to, slotMinutes: 60 },
        // Fix round 14 — same follow-up defaults as the kids clinic.
        followUpCount: 2,
        followUpPrices: [0, 50],
      }),
    );
  }
  // R35 fix (D-28) — the sports academy (b-sports2) had no bookable
  // resource and no products, so its page dead-ended (empty product
  // list, no booking action). It gets a field-resource-style booking
  // like the main field: academy pitch, vendor hours 16:00–22:00
  // (vendor hours '4 عصرًا — 10 مساءً'), day 100 / night 150.
  const academyVendor = vendorByBiz.get('b-sports2')!;
  await resources.save(
    resources.create({
      vendorId: academyVendor.id,
      categoryId: academyVendor.categoryId,
      type: 'field',
      nameAr: 'ملعب أكاديمية المستقبل',
      pricePerUnit: 100,
      nightPricePerUnit: 150,
      nightFromHour: 18,
      workingHours: { from: '16:00', to: '22:00', slotMinutes: 60 },
    }),
  );
  // R35 fix (D-43) — lesson-hours source for the tutor centre
  // (b-edu1, vendor hours '12 ظهرًا — 9 مساءً'): lesson bookings
  // enforce these hours when the resource exists.
  const eduVendor = vendorByBiz.get('b-edu1')!;
  await resources.save(
    resources.create({
      vendorId: eduVendor.id,
      categoryId: eduVendor.categoryId,
      type: 'lesson',
      nameAr: 'حصص مركز التفوق التعليمي',
      pricePerUnit: 0,
      workingHours: { from: '12:00', to: '21:00', slotMinutes: 60 },
    }),
  );

  // Events hall: fix round 8 — the total is 10000, the deposit stays
  // 3000 (30%). The old seed set pricePerUnit=3000 AND depositAmount=
  // 3000, i.e. deposit = total, contradicting «يُخصم من إجمالي الحجز».
  const hallVendor = vendorByBiz.get('b-evt1')!;
  await resources.save(
    resources.create({
      vendorId: hallVendor.id,
      categoryId: hallVendor.categoryId,
      type: 'hall',
      nameAr: 'قاعة ليالينا للأفراح',
      pricePerUnit: 10000,
      depositAmount: 3000,
      depositRefundPolicy:
        'عربون حجز القاعة 3000 جنيه من إجمالي 10000 جنيه — يُخصم من إجمالي الحجز؛ يُسترد كاملًا عند الإلغاء قبل 7 أيام، ويُسترد 50% عند الإلغاء قبل 3 أيام، ولا يُسترد عند الإلغاء بعد ذلك.',
      workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
    }),
  );

  // Round-8 products (frontend arrays ported to real products — drugs,
  // shop goods, vehicles, car maintenance, courses, home services).
  // The field-hour products p17/p18 above already cover the field vendor.
  for (const p of ALL_R8_PRODUCTS) {
    const v = vendorByBiz.get(p.bizId)!;
    await products.save(
      products.create({
        vendorId: v.id,
        categoryId: v.categoryId,
        nameAr: p.nameAr,
        description: p.description,
        price: p.price,
        oldPrice: p.oldPrice ?? null,
        unit: 'piece',
        stock: p.stock ?? 0,
        isAvailable: p.isAvailable ?? true,
        imageUrl: p.imageUrl,
        kind: p.kind ?? 'product',
      }),
    );
  }

  // Round-8 jobs (frontend JOBS_SEED as real rows).
  const jobs = ds.getRepository(Job);
  for (const j of JOBS_R8) {
    const v = vendorByBiz.get(j.bizId)!;
    await jobs.save(
      jobs.create({
        vendorId: v.id,
        title: j.title,
        companyName: j.companyName,
        location: j.location,
        salaryText: j.salaryText,
        description: j.description,
        specialization: j.specialization,
      }),
    );
  }

  // Courier (approved + available). R53: the seed courier has
  // acknowledged GPS (gpsAcknowledged: true) — an approved courier
  // must have passed the registration GPS gate; the old seed left
  // the flag false, which no real registration can produce. His
  // live position is deliberately NOT seeded: a position reported
  // at boot would go stale 10 minutes later and make freshness
  // assertions time-dependent; the courier posts it at runtime
  // (D-GPS / F17 do exactly that).
  const couriers = ds.getRepository(Courier);
  await couriers.save(
    couriers.create({
      userId: courierUser.id,
      vehicleType: 'motorcycle',
      licenseNo: 'DEMO-123',
      coverageAreas: ['ديرب نجم', 'قرية بهنيا', 'عزبة النور'],
      status: 'approved',
      availability: 'available',
      gpsAcknowledged: true,
      gpsAckAt: new Date(),
    }),
  );

  // Subscription plans (R35 S-D9/D-36) — seeded FROM the tier table,
  // never hardcoded: one «باقة <category>» plan per tier>0 category
  // at the tier's own amount, features {category, size:'standard',
  // defaultTier:true}. The old rows («باقة مطعم» 300 / «باقة محل» 200
  // / «باقة عيادة» 250) matched NO tier (restaurants 500 / shops 300
  // / doctors 400) and could be picked up by a category-only match
  // with the wrong amount. The same list is stored as the
  // AppConfig `subscription_tiers` row below (the panel-editable
  // tier table) so seed and tiers can never disagree again.
  const SEED_SUBSCRIPTION_TIERS: {
    category: string;
    size: string;
    amount: number;
  }[] = [
    { category: 'sports', size: 'standard', amount: 600 },
    { category: 'restaurants', size: 'standard', amount: 500 },
    { category: 'fashion', size: 'standard', amount: 300 },
    { category: 'mobiles', size: 'standard', amount: 350 },
    { category: 'doctors', size: 'standard', amount: 400 },
    { category: 'pharmacies', size: 'standard', amount: 350 },
    { category: 'supermarkets', size: 'standard', amount: 300 },
    { category: 'real-estate', size: 'standard', amount: 450 },
    { category: 'cars', size: 'standard', amount: 400 },
    { category: 'jobs', size: 'standard', amount: 200 },
    { category: 'education', size: 'standard', amount: 300 },
    { category: 'home-services', size: 'standard', amount: 250 },
    { category: 'events', size: 'standard', amount: 500 },
    { category: 'transport', size: 'standard', amount: 300 },
    { category: 'shops', size: 'standard', amount: 300 },
    { category: 'government', size: 'standard', amount: 0 },
    { category: 'classifieds', size: 'standard', amount: 100 },
    { category: 'news', size: 'standard', amount: 0 },
    {
      category: 'outings',
      size: 'standard',
      amount: OUTINGS_SUBSCRIPTION_TIER_EGP,
    },
  ];
  const plans = ds.getRepository(SubscriptionPlan);
  for (const t of SEED_SUBSCRIPTION_TIERS) {
    if (t.amount <= 0) continue;
    const cat = catBySlug.get(t.category);
    await plans.save(
      plans.create({
        nameAr: cat ? `باقة ${cat.nameAr}` : `باقة ${t.category}`,
        priceMonthly: t.amount,
        features: { category: t.category, size: t.size, defaultTier: true },
      }),
    );
  }

  // Fixed delivery fees per place (admin-configurable) — Ahmed's schedule:
  // city 15 / near villages 25 / far villages 35 / hamlet 45 EGP.
  // Place names match the frontend CITY_CONFIG zone names; the 'ديرب نجم'
  // row covers orders that send the city name itself as the place.
  const fees = ds.getRepository(DeliveryFee);
  await fees.save(
    fees.create({
      placeName: 'داخل مدينة ديرب نجم',
      placeNameEn: autoPlaceNameEn('داخل مدينة ديرب نجم'),
      placeType: 'center',
      fee: 15,
      zoneId: 'z-city',
      etaMin: 30,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'ديرب نجم',
      placeNameEn: autoPlaceNameEn('ديرب نجم'),
      placeType: 'center',
      fee: 15,
      zoneId: 'z-city',
      etaMin: 30,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'صفط زريق والقرى القريبة',
      placeNameEn: autoPlaceNameEn('صفط زريق والقرى القريبة'),
      placeType: 'near',
      fee: 25,
      zoneId: 'z-near',
      etaMin: 45,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'القرى البعيدة (بهنيا — المناحريت — طحا المرج — العصايد)',
      placeNameEn: autoPlaceNameEn(
        'القرى البعيدة (بهنيا — المناحريت — طحا المرج — العصايد)',
      ),
      placeType: 'far',
      fee: 35,
      zoneId: 'z-far',
      etaMin: 60,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'عزبة / تجمع سكني بعيد',
      placeNameEn: autoPlaceNameEn('عزبة / تجمع سكني بعيد'),
      placeType: 'hamlet',
      fee: 45,
      zoneId: 'z-hamlet',
      etaMin: 75,
    }),
  ); // Fix round 14 (note 10) — the per-village table: one row per village
  // named in the tier groups above, so an order for exactly that village
  // hits its own row (exact match beats the grouped tier row). The owner
  // changes any village's price with POST /admin/delivery-fees (upsert
  // by place name); the tiers stay the fallback for villages with no row.
  // R35 (F-D6): village rows carry NO zoneId — only tier rows do, so
  // zone resolution can only ever land on a tier row, never on a
  // village row by accident.
  await fees.save(
    fees.create({
      placeName: 'صفط زريق',
      placeNameEn: autoPlaceNameEn('صفط زريق'),
      placeType: 'village',
      fee: 25,
      etaMin: 45,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'بهنيا',
      placeNameEn: autoPlaceNameEn('بهنيا'),
      placeType: 'village',
      fee: 35,
      etaMin: 60,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'المناحريت',
      placeNameEn: autoPlaceNameEn('المناحريت'),
      placeType: 'village',
      fee: 35,
      etaMin: 60,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'طحا المرج',
      placeNameEn: autoPlaceNameEn('طحا المرج'),
      placeType: 'village',
      fee: 35,
      etaMin: 60,
    }),
  );
  await fees.save(
    fees.create({
      placeName: 'العصايد',
      placeNameEn: autoPlaceNameEn('العصايد'),
      placeType: 'village',
      fee: 35,
      etaMin: 60,
    }),
  );

  // App config
  const cfg = ds.getRepository(AppConfig);
  await cfg.save(
    cfg.create({
      key: 'default_delivery_fee',
      value: { fee: 15 },
      description:
        'Default delivery fee when place has no fixed fee (city rate)',
    }),
  );
  await cfg.save(
    cfg.create({
      key: 'table_deposit',
      value: { amount: 50 },
      description: 'Default restaurant table deposit (EGP)',
    }),
  );
  await cfg.save(
    cfg.create({
      key: 'payment_methods',
      value: {
        methods: ['cash', 'wallet', 'instapay', 'bank_transfer'],
        note: 'The four real payment methods, both directions (customer->merchant and merchant->owner): cash, wallet, InstaPay, bank account. No gateway, no other method.',
      },
      description: 'Payment methods (owner setting)',
    }),
  );
  // R35 (P1-6/D-36) — the subscription tier table itself: the same
  // list the seed plans above were built from. Owner-editable from
  // the panel (GET/PATCH /subscriptions/tiers); 0 = no subscription.
  await cfg.save(
    cfg.create({
      key: 'subscription_tiers',
      value: SEED_SUBSCRIPTION_TIERS,
      description:
        'Monthly subscription tiers by category + size (EGP/month). Owner-editable; 0 = no subscription.',
    }),
  );
  // Owner-configurable subscription grace period (2026-12-08): days
  // after the 1st before a vendor owing only the current month is
  // suspended. Upsert: re-seeding never overwrites a grace the owner
  // already changed via POST /admin/config.
  if (!(await cfg.findOne({ where: { key: 'subscription_grace_days' } }))) {
    await cfg.save(
      cfg.create({
        key: 'subscription_grace_days',
        value: { days: 7 },
        description:
          'Subscription payment grace period (days after the 1st before a vendor owing only the current month is suspended). Owner-editable; default 7.',
      }),
    );
  }
  // Zone-to-zone fees (2026-12-08): the same-zone rate ({fee}) — what
  // a vendor charges delivering inside his own zone when no matrix
  // cell prices that pair. Seeded 10 EGP; the owner changes it from
  // the delivery tab (POST /admin/config). Upsert: re-seeding never
  // overwrites a rate the owner already changed.
  if (!(await cfg.findOne({ where: { key: 'same_zone_delivery_fee' } }))) {
    await cfg.save(
      cfg.create({
        key: 'same_zone_delivery_fee',
        value: { fee: 10 },
        description:
          'Same-zone delivery fee (EGP) — what a vendor charges delivering inside his own zone when no matrix cell prices that pair. Owner-editable; default 10.',
      }),
    );
  }
  // R35 (D-1) — Ahmed's registered payment details: where merchants pay
  // their subscription / commission TO (bank account, wallets, InstaPay).
  // Seeded EMPTY on purpose — Ahmed fills in his real details from the
  // owner panel (PATCH /subscriptions/owner-payment-details); no value
  // is ever invented here. Until he does, merchants see «not
  // configured» and coordinate with him. Upsert: re-seeding must not
  // duplicate the row or wipe details he already saved.
  if (!(await cfg.findOne({ where: { key: 'owner_payment_details' } }))) {
    await cfg.save(
      cfg.create({
        key: 'owner_payment_details',
        value: {},
        description:
          'Ahmed’s registered payment details — where merchants pay subscription/commission (bank, wallets, InstaPay). Empty until the owner fills it in.',
      }),
    );
  }
  // R35 (Ordering D5 / settings C-D2 / sections 21) — the persisted
  // global commission rate: the server-side default % for a buy-online
  // vendor approved without an explicit % (10 = Ahmed's fixed rate,
  // 2026-11-26). Upsert: re-seeding never overwrites a rate the owner
  // already changed via POST /admin/config.
  if (!(await cfg.findOne({ where: { key: 'global_commission_rate' } }))) {
    await cfg.save(
      cfg.create({
        key: 'global_commission_rate',
        value: { percent: 10 },
        description:
          'Global commission % default for buy-online vendors approved without an explicit % (owner-editable via POST /admin/config).',
      }),
    );
  } // Points & rewards (Ahmed 2026-11-25 20:16): HIDDEN entirely — no loyalty
  // endpoints exist in this API at all. Owner-only flag; Ahmed can later
  // choose whom to show it to and what rewards exist.
  await cfg.save(
    cfg.create({
      key: 'loyalty',
      value: {
        visible: false,
        note: 'Points & rewards hidden by owner decision 2026-11-25',
      },
      description: 'Loyalty visibility — owner control only',
    }),
  );

  // Fix round 16 (D-ROL-6): starter departments so employee creation
  // works out of the box on a fresh DB (no-op when the table is not
  // empty — see seedDefaultDepartments).
  await seedDefaultDepartments(ds);

  // Zone-to-zone (2026-12-08): fill the city row of the fee matrix
  // from the live fee table (see backfillDeliveryFeeMatrix — also run
  // from main.ts on every boot for DBs seeded before this round).
  await backfillDeliveryFeeMatrix(ds);

  return {
    seeded: true,
    adminPhone: admin.phone,
    adminEmail: admin.email,
    vendorPhone: vendorOwner.phone,
    staffPhone: staffUser.phone,
    customerPhone: customer.phone,
    courierPhone: courierUser.phone,
    restaurantId: restaurant.id,
    pharmacyId: pharmacy.id,
    productIds: [p1.id, p2.id],
    demoVendors: BIZ_SEED.length + 4,
    demoProducts: PROD_SEED.length + 3,
    // R35 (D-40): only present when passwords were generated (local
    // dev, env vars unset) — main.ts logs [seed] once at boot, so the
    // generated passwords are visible in the boot log and nowhere else.
    // Never present when the env vars are set (never log a secret).
    // Coverage-seed S3: generated passwords are NEVER returned/logged
    // by default; explicit local opt-in only.
    ...(generatedPasswords
      ? process.env.SEED_LOG_GENERATED_PASSWORDS === 'true' && isLocalDevEnv()
        ? { generatedPasswords }
        : { generatedPasswordsRedacted: true }
      : {}),
  };
}

/** Owner-password upsert (Ahmed 2026-11-27): when the OWNER_PASSWORD env var
 *  is set, (re)apply it — bcrypt-hashed — to the EXISTING owner account
 *  (email ahmed99220022@gmail.com, role admin) on every boot, WITHOUT a DB
 *  reset. seed() above only runs on an empty users table, so it cannot do
 *  this by itself. When the env var is absent this is a no-op. R35 (D-69):
 *  the owner is resolved by email ONLY — never an arbitrary admin-role
 *  user. The plaintext value is never stored anywhere — only its bcrypt
 *  hash reaches the database. */
export async function applyOwnerPassword(ds: DataSource) {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) return { applied: false, reason: 'OWNER_PASSWORD not set' };
  const users = ds.getRepository(User);
  // Adv5-sec P2-5: passwordHash is select:false — load it
  // explicitly for the unchanged-env comparison below.
  const ownerSelect = userSelectWithPasswordHash(users.metadata);
  const owner = await users.findOne({
    where: { email: 'ahmed99220022@gmail.com' },
    ...(ownerSelect ? { select: ownerSelect } : {}),
  });
  if (!owner) return { applied: false, reason: 'owner account not found' };
  // Team L (owner env rotation): re-applying the same env value on
  // every boot silently reverted any in-app password change and kept
  // old sessions alive. Now: unchanged env = strict no-op; a CHANGED
  // env value is a rotation — apply it and revoke every existing
  // session (tokenVersion bump). DECISION POINT: while OWNER_PASSWORD
  // stays set, it remains the source of truth at boot, so an in-app
  // change is overridden on next boot; remove/rotate the env var
  // after using it. A short env password is refused in production.
  // Coverage-seed S3: remember the fingerprint of the env value we
  // last applied. Same env value = no-op even if the owner changed
  // the password in-app (that change must survive restarts); only a
  // CHANGED env value is a rotation.
  const cfg = ds.getRepository(AppConfig);
  const fp = crypto.createHash('sha256').update(pw).digest('hex');
  const fpRow = await cfg
    .findOne({ where: { key: 'owner_password_env_fingerprint' } })
    .catch(() => null);
  const storedFp = (fpRow?.value as { fp?: string } | null)?.fp;
  if (storedFp === fp)
    return {
      applied: false,
      reason:
        'OWNER_PASSWORD env unchanged since last apply (in-app change preserved)',
    };
  if (await bcrypt.compare(pw, owner.passwordHash)) {
    await cfg.save(
      cfg.create({
        ...(fpRow ? { id: fpRow.id } : {}),
        key: 'owner_password_env_fingerprint',
        value: { fp },
        description: 'Last applied OWNER_PASSWORD fingerprint (hash only)',
      }),
    );
    return { applied: false, reason: 'OWNER_PASSWORD unchanged' };
  }
  if (isProductionLike() && pw.length < 12) {
    return {
      applied: false,
      reason: 'OWNER_PASSWORD too short for production (need >= 12 chars)',
    };
  }
  owner.passwordHash = await bcrypt.hash(pw, 10);
  owner.mustChangePassword = false;
  owner.tokenVersion = (owner.tokenVersion ?? 0) + 1;
  await users.save(owner);
  await cfg.save(
    cfg.create({
      ...(fpRow ? { id: fpRow.id } : {}),
      key: 'owner_password_env_fingerprint',
      value: { fp },
      description: 'Last applied OWNER_PASSWORD fingerprint (hash only)',
    }),
  );
  return { applied: true, ownerId: owner.id };
}

export { ALL_ENTITIES, ADMIN_PERMISSIONS };
