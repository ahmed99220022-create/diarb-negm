// R64 (D25–D26) — وضعا إعادة التعيين: خريطة الوضع ← الاستثناء
// الافتراضي، وقائمة المرشحين المسمين، وتحقق keepIds.
// يبني ResetService بمستودعات وهمية (find() يرد صفوفًا جاهزة
// حسب اسم الكيان) — لا قاعدة بيانات هنا.
import { ResetService } from './reset.module';

const ADMIN = {
  id: 'u-admin',
  role: 'admin',
  phone: '01000000000',
  email: 'ahmed99220022@gmail.com', // platform owner (R5: factory spares owner alone)
  fullName: 'المالك',
};
const COURIER = {
  id: 'u-courier',
  role: 'courier',
  phone: '01000000004',
  email: null,
  fullName: 'مسؤول توصيل',
};
const AAA = {
  id: 'u-aaa',
  role: 'customer',
  phone: null,
  email: 'aaa@aaa.com',
  fullName: 'عميل اختبار',
};
// R64-followup W1: 01000000007 is an ORDINARY user now — the number
// never existed as a live account, so it is neither protected nor
// spared; demo reset deletes it like any other ordinary account.
const SEVEN = {
  id: 'u-7',
  role: 'customer',
  phone: '01000000007',
  email: null,
  fullName: 'عميل عادي',
};
const SEED_VENDOR = {
  id: 'u-seed-vendor',
  role: 'vendor',
  phone: '01000000001',
  email: null,
  fullName: 'بائع البذرة',
};
const FIXTURE = {
  id: 'u-fix',
  role: 'customer',
  phone: null,
  email: 'ahmed99220022+r50live@gmail.com',
  fullName: 'عميل اختبار',
};
const EMPLOYEE = {
  id: 'u-emp',
  role: 'employee',
  phone: '01000000200',
  email: null,
  fullName: 'منى عبد الله',
};
const REGULAR = {
  id: 'u-regular',
  role: 'customer',
  phone: '01012345678',
  email: null,
  fullName: 'عميل عادي',
};

const V_ARABIYAT = { id: 'v-arabiyat', nameAr: 'عربيات', ownerId: 'u-regular' };
const V_KHEIR = {
  id: 'v-kheir',
  nameAr: 'سوبر ماركت الخير',
  ownerId: 'u-seed-vendor',
};
const V_FIELD = {
  id: 'v-field',
  nameAr: 'ملعب النجوم الخماسي',
  ownerId: 'u-seed-vendor',
};
const V_CLASSIFIEDS = {
  id: 'v-classifieds',
  nameAr: 'الإعلانات المبوبة',
  ownerId: 'u-admin',
};
const V_DEMO = { id: 'v-demo', nameAr: 'نشاط تجريبي', ownerId: 'u-regular' };

const O_SPARED = {
  id: 'o-spared',
  orderNumber: 'DN-MX22B4JM-BM0R',
  vendorId: 'v-kheir',
  userId: 'u-regular',
};
const O_REGULAR = {
  id: 'o-regular',
  orderNumber: 'DN-OTHER-0001',
  vendorId: 'v-demo',
  userId: 'u-regular',
};
// R64-followup-2 — الشكل الحي الحقيقي لحجز مورد: vendorId ‏null‏
// إطلاقًا والنشاط يُشتق من المورد (resourceId)؛ هكذا تُنشأ كل
// حجوزات الموارد عبر POST /bookings (انظر commerce.module.ts)،
// وهكذا كان حجز أحمد الحي BK-MX24JDYP-7ZVQ وقت الفشل (vendorId
// null على الخادم — تحقق حي 2026-12-06: كل حجوزات الموارد التسع
// vendorId=null). الاختبارات القديمة وضعت vendorId مباشرةً فأخفت
// العطل: اسم الملعب كان يأتي من vendorById لا من المورد.
const B_SPARED = {
  id: 'b-spared',
  bookingNumber: 'BK-MX24JDYP-7ZVQ',
  vendorId: null,
  resourceId: 'r-field',
  userId: 'u-regular',
  date: '2026-12-09',
};
const B_REGULAR = {
  id: 'b-regular',
  bookingNumber: 'BK-OTHER-0001',
  vendorId: 'v-demo',
  userId: 'u-regular',
  date: '2026-12-10',
};
// مورد الملعب: اسمه هو ما يجب أن يظهر في شاشة التأكيد.
const R_FIELD = {
  id: 'r-field',
  vendorId: 'v-field',
  type: 'field',
  nameAr: 'ملعب النجوم الخماسي',
};

const ROWS: Record<string, unknown[]> = {
  User: [ADMIN, COURIER, AAA, SEVEN, SEED_VENDOR, FIXTURE, EMPLOYEE, REGULAR],
  Vendor: [V_ARABIYAT, V_KHEIR, V_FIELD, V_CLASSIFIEDS, V_DEMO],
  Order: [O_SPARED, O_REGULAR],
  Booking: [B_SPARED, B_REGULAR],
  BookableResource: [R_FIELD],
};

function stubRepo(entityName: string, rows: Record<string, unknown[]>) {
  return {
    find: () => Promise.resolve((rows[entityName] ?? []) as never),
    findOne: () => Promise.resolve(null),
    save: (x: unknown) => Promise.resolve(x),
    create: (x: unknown) => x,
    delete: () => Promise.resolve({ affected: 0 }),
    update: () => Promise.resolve({}),
    remove: (x: unknown) => Promise.resolve(x),
  };
}

function makeService(rows: Record<string, unknown[]> = ROWS) {
  const ds = {
    getRepository: (c: { name: string }) => stubRepo(c.name, rows),
    transaction: () => Promise.resolve(undefined),
  } as never;
  return new ResetService(
    ds,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('R64 reset modes (D25–D26)', () => {
  it('demo mode spares the D16 set by default (no keepIds needed)', async () => {
    const svc = makeService();
    const plan = await svc.computeResetPlan({ mode: 'demo' });
    expect(plan.sparedUsers.map((u) => u.id)).toEqual(
      expect.arrayContaining([
        'u-admin',
        'u-courier',
        'u-aaa',
        'u-seed-vendor',
        'u-fix',
        'u-emp',
      ]),
    );
    // u-regular ليس في D16 لكنه مالك «عربيات» المستثناة —
    // الاستكمال المرجعي يستثنيه أيضًا (وإلا كُسر مفتاح ownerId).
    // R64-followup W1: u-7 (01000000007) مستخدم عادي الآن —
    // يُحذف في demo كأي حساب عادي (لا حماية ولا استثناء).
    expect(plan.deletedUserIds).toEqual(['u-7']);
    expect(plan.sparedUsers.map((u) => u.id)).toEqual(
      expect.arrayContaining(['u-regular']),
    );
    expect(plan.sparedVendors.map((v) => v.nameAr)).toEqual(
      expect.arrayContaining([
        'عربيات',
        'سوبر ماركت الخير',
        'ملعب النجوم الخماسي',
        'الإعلانات المبوبة',
      ]),
    );
    expect(plan.deletedVendorIds).toEqual(['v-demo']);
    expect(plan.sparedOrders).toEqual(['DN-MX22B4JM-BM0R']);
    expect(plan.deletedOrderIds).toEqual(['o-regular']);
    expect(plan.sparedBookings).toEqual(['BK-MX24JDYP-7ZVQ']);
    expect(plan.deletedBookingIds).toEqual(['b-regular']);
    expect(plan.spareCandidates.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        'order:DN-MX22B4JM-BM0R',
        'booking:BK-MX24JDYP-7ZVQ',
        'vendor:v-arabiyat',
        'user:01000000004',
        'user:aaa@aaa.com',
      ]),
    );
    // R64-followup W1: 01000000007 ليس مرشحًا أصلًا — لا يُستثنى
    // ولا يُبلَّغ غيابه كمفقود.
    expect(plan.spareCandidates.map((c) => c.id)).not.toContain(
      'user:01000000007',
    );
    expect(plan.sparedMissing).not.toContain('user:01000000007');
    expect(plan.spareCandidates.every((c) => c.checkedByDefault)).toBe(true);
    expect(plan.standingAccountsRule).toBe('kept');
    expect(plan.standingAccountsCount).toBe(3);
    // العناصر المسماة كلها موجودة؛ الغائب فقط حسابات بذرة/اختبار
    // لم تُدرج في الصفوف الوهمية — تُبلَّغ ولا تُفترض (D18).
    expect(plan.sparedMissing).not.toEqual(
      expect.arrayContaining([
        'order:DN-MX22B4JM-BM0R',
        'booking:BK-MX24JDYP-7ZVQ',
        'vendor:عربيات',
      ]),
    );
    expect(plan.sparedMissing).toEqual(
      expect.arrayContaining(['user:01000000002', 'user:01000000003']),
    );
  });

  it('demo mode: a missing named keep-item is flagged in sparedMissing, never silently assumed (D18)', async () => {
    // الصفوف بلا الطلب المستثنى — المعاينة يجب أن تُبلِّغ غيابه.
    const rowsWithoutOrder: Record<string, unknown[]> = {
      ...ROWS,
      Order: [O_REGULAR],
    };
    const svc = makeService(rowsWithoutOrder);
    const plan = await svc.computeResetPlan({ mode: 'demo' });
    expect(plan.sparedMissing).toContain('order:DN-MX22B4JM-BM0R');
    expect(plan.sparedOrders).toEqual([]);
    // والباقي كما هو: الحجز والنشاطان والحسابان المحميان موجودون.
    expect(plan.sparedMissing).not.toContain('booking:BK-MX24JDYP-7ZVQ');
    expect(plan.sparedMissing).not.toContain('user:01000000004');
    expect(plan.sparedMissing).not.toContain('user:aaa@aaa.com');
  });

  it('demo mode with keepIds: unchecked named items are deleted, checked ones spared (merge fix, D26)', async () => {
    const svc = makeService();
    // كل المرشحين محددون إلا «عربيات» — إلغاء تحديدها الصريح
    // يجب أن يحذفها، لا أن يُبقيها افتراضي demo. (01000000007
    // لم يعد مرشحًا أصلًا — يُحذف كحساب عادي في كل الأحوال.)
    const plan = await svc.computeResetPlan({
      mode: 'demo',
      keepIds: [
        'order:DN-MX22B4JM-BM0R',
        'booking:BK-MX24JDYP-7ZVQ',
        'user:01000000004',
        'user:aaa@aaa.com',
      ],
    });
    expect(plan.sparedOrders).toEqual(['DN-MX22B4JM-BM0R']);
    expect(plan.sparedBookings).toEqual(['BK-MX24JDYP-7ZVQ']);
    expect(plan.sparedVendors.map((v) => v.nameAr)).toEqual(
      expect.arrayContaining([
        'سوبر ماركت الخير',
        'ملعب النجوم الخماسي',
        'الإعلانات المبوبة',
      ]),
    );
    expect(plan.sparedVendors.map((v) => v.nameAr)).not.toContain('عربيات');
    expect(plan.deletedVendorIds).toEqual(
      expect.arrayContaining(['v-arabiyat', 'v-demo']),
    );
    expect(plan.sparedUsers.map((u) => u.id)).toEqual(
      expect.arrayContaining([
        'u-admin',
        'u-courier',
        'u-aaa',
        'u-seed-vendor',
        'u-fix',
        'u-emp',
      ]),
    );
    expect(plan.deletedUserIds).toEqual(['u-7']);
    // غير المحددَين حُذفا قصدًا — لا يُبلَّغ غيابهما كمفقود (D18).
    expect(plan.sparedMissing).not.toEqual(
      expect.arrayContaining(['vendor:عربيات', 'order:DN-MX22B4JM-BM0R']),
    );
    expect(plan.sparedMissing).not.toContain('user:01000000007');
    expect(plan.sparedMissing).toEqual(
      expect.arrayContaining(['user:01000000002']),
    );
  });

  it('demo mode with keepIds: unchecking the order deletes it and its vendor whole', async () => {
    const svc = makeService();
    const plan = await svc.computeResetPlan({
      mode: 'demo',
      keepIds: [
        'booking:BK-MX24JDYP-7ZVQ',
        'vendor:v-arabiyat',
        'user:01000000004',
        'user:aaa@aaa.com',
      ],
    });
    expect(plan.sparedOrders).toEqual([]);
    expect(plan.deletedOrderIds).toEqual(expect.arrayContaining(['o-spared']));
    expect(plan.sparedVendors.map((v) => v.nameAr)).not.toContain(
      'سوبر ماركت الخير',
    );
    expect(plan.deletedVendorIds).toEqual(expect.arrayContaining(['v-kheir']));
    expect(plan.sparedBookings).toEqual(['BK-MX24JDYP-7ZVQ']);
    expect(plan.sparedVendors.map((v) => v.nameAr)).toEqual(
      expect.arrayContaining([
        'ملعب النجوم الخماسي',
        'عربيات',
        'الإعلانات المبوبة',
      ]),
    );
    expect(plan.sparedMissing).not.toContain('order:DN-MX22B4JM-BM0R');
  });

  it('factory mode spares only admin + structural config (named items deleted)', async () => {
    const svc = makeService();
    const plan = await svc.computeResetPlan({ mode: 'factory' });
    expect(plan.sparedUsers.map((u) => u.id)).toEqual(['u-admin']);
    expect(plan.deletedUserIds).toEqual(
      expect.arrayContaining([
        'u-courier',
        'u-aaa',
        'u-7',
        'u-seed-vendor',
        'u-fix',
        'u-emp',
        'u-regular',
      ]),
    );
    expect(plan.sparedVendors).toEqual([]);
    expect(plan.deletedVendorIds).toEqual(
      expect.arrayContaining([
        'v-arabiyat',
        'v-kheir',
        'v-field',
        'v-classifieds',
        'v-demo',
      ]),
    );
    expect(plan.sparedOrders).toEqual([]);
    expect(plan.deletedOrderIds).toEqual(
      expect.arrayContaining(['o-spared', 'o-regular']),
    );
    expect(plan.sparedBookings).toEqual([]);
    expect(plan.deletedBookingIds).toEqual(
      expect.arrayContaining(['b-spared', 'b-regular']),
    );
    expect(plan.spareCandidates.every((c) => !c.checkedByDefault)).toBe(true);
    expect(plan.standingAccountsRule).toBe('deleted');
    expect(plan.sparedMissing).toEqual([]);
  });

  it('factory keepIds: keeping the order spares its vendor whole', async () => {
    const svc = makeService();
    const plan = await svc.computeResetPlan({
      mode: 'factory',
      keepIds: ['order:DN-MX22B4JM-BM0R'],
    });
    expect(plan.sparedOrders).toEqual(['DN-MX22B4JM-BM0R']);
    expect(plan.sparedVendors.map((v) => v.id)).toEqual(['v-kheir']);
    expect(plan.deletedVendorIds).toEqual(
      expect.arrayContaining(['v-arabiyat', 'v-field', 'v-demo']),
    );
    expect(plan.sparedBookings).toEqual([]);
  });

  it('booking candidate label resolves the field name when the booking has no vendorId (R64-followup-2)', async () => {
    // الانحدار الحي: حجز مورد بلا vendorId كان يظهر في شاشة التأكيد
    // «حجز BK-MX24JDYP-7ZVQ — — 2026-12-09» (الاسم فارغ) لأن التسمية
    // قرأت vendorById فقط. الاسم الصحيح يأتي من مورد الحجز.
    const svc = makeService();
    for (const mode of ['demo', 'factory'] as const) {
      const plan = await svc.computeResetPlan({ mode });
      const cand = plan.spareCandidates.find(
        (c) => c.id === 'booking:BK-MX24JDYP-7ZVQ',
      );
      expect(cand).toBeTruthy();
      expect(cand!.label).toBe(
        'حجز BK-MX24JDYP-7ZVQ — ملعب النجوم الخماسي — 2026-12-09',
      );
    }
  });

  it('booking candidate label names an orphaned booking «مورد محذوف», never blank (AF1-W2)', async () => {
    // AF1-W2 — حجز مورد حُذف مورده بعد إلغائه (تنظيف التدقيق: إلغاء
    // ثم حذف المورد يترك صف حجز بـ resourceId لا يشير إلى شيء).
    // التسمية القديمة رجعت '' (لا مورد ولا vendorId مباشر) فظهر
    // المرشح «حجز BK-… — — تاريخ» بلا اسم في شاشة التأكيد.
    const rowsOrphanSpared: Record<string, unknown[]> = {
      ...ROWS,
      Booking: [{ ...B_SPARED, resourceId: 'r-gone' }, B_REGULAR],
      BookableResource: [],
    };
    const svc = makeService(rowsOrphanSpared);
    for (const mode of ['demo', 'factory'] as const) {
      const plan = await svc.computeResetPlan({ mode });
      const cand = plan.spareCandidates.find(
        (c) => c.id === 'booking:BK-MX24JDYP-7ZVQ',
      );
      expect(cand).toBeTruthy();
      expect(cand!.label).toBe(
        'حجز BK-MX24JDYP-7ZVQ — مورد محذوف — 2026-12-09',
      );
    }
  });

  it('booking candidate label falls back to the vendor name when an orphan still carries a vendorId (AF1-W2)', async () => {
    // الترتيب: اسم المورد أولًا، ثم اسم النشاط المباشر إن وُجد، ثم
    // «مورد محذوف» فقط حين لا يُعرف شيء عن الحجز.
    const rowsOrphanVendor: Record<string, unknown[]> = {
      ...ROWS,
      Booking: [
        { ...B_SPARED, resourceId: 'r-gone', vendorId: 'v-demo' },
        B_REGULAR,
      ],
      BookableResource: [],
    };
    const svc = makeService(rowsOrphanVendor);
    const plan = await svc.computeResetPlan({ mode: 'demo' });
    const cand = plan.spareCandidates.find(
      (c) => c.id === 'booking:BK-MX24JDYP-7ZVQ',
    );
    expect(cand).toBeTruthy();
    expect(cand!.label).toBe('حجز BK-MX24JDYP-7ZVQ — نشاط تجريبي — 2026-12-09');
  });

  it('reset plan counts orphaned bookings in deleted.bookings — the preview is the true raw count (AF1-W2)', async () => {
    // AF1-W2 — المعاينة تعدّ صفوف الحجز الخام كلها، ومنها اليتيم
    // (مورده محذوف): حذف إعادة التعيين سيحذفه فعلًا، فاستثناؤه من
    // العدّ كان سيكذب على المالك. تبويب المالك هو الذي كان يُخفيه
    // (مرآة الواجهة — تُصلَح بملف التصحيح الأمامي المرفق)، لا الخطة.
    const B_ORPHAN = {
      id: 'b-orphan',
      bookingNumber: 'BK-ORPH-0001',
      vendorId: null,
      resourceId: 'r-gone',
      userId: 'u-regular',
      date: '2026-12-11',
    };
    const rowsWithOrphan: Record<string, unknown[]> = {
      ...ROWS,
      Booking: [B_SPARED, B_REGULAR, B_ORPHAN],
    };
    const svc = makeService(rowsWithOrphan);
    const demo = await svc.computeResetPlan({ mode: 'demo' });
    expect(demo.deletedBookingIds).toEqual(
      expect.arrayContaining(['b-regular', 'b-orphan']),
    );
    expect(demo.deleted.bookings).toBe(2);
    expect(demo.sparedBookings).toEqual(['BK-MX24JDYP-7ZVQ']);
    const factory = await svc.computeResetPlan({ mode: 'factory' });
    expect(factory.deletedBookingIds).toEqual(
      expect.arrayContaining(['b-spared', 'b-regular', 'b-orphan']),
    );
    expect(factory.deleted.bookings).toBe(3);
  });

  it('factory keepIds: keeping the booking spares its field vendor whole', async () => {
    const svc = makeService();
    const plan = await svc.computeResetPlan({
      mode: 'factory',
      keepIds: ['booking:BK-MX24JDYP-7ZVQ'],
    });
    expect(plan.sparedBookings).toEqual(['BK-MX24JDYP-7ZVQ']);
    // النشاط يُستثنى عبر مورد الحجز لا عبر vendorId المباشر (null حيًا).
    expect(plan.sparedVendors.map((v) => v.id)).toEqual(['v-field']);
    expect(plan.deletedOrderIds).toEqual(expect.arrayContaining(['o-spared']));
  });

  it('factory keepIds: keeping a vendor / a protected account spares only it', async () => {
    const svc = makeService();
    const plan = await svc.computeResetPlan({
      mode: 'factory',
      keepIds: ['vendor:v-arabiyat', 'user:01000000004'],
    });
    expect(plan.sparedVendors.map((v) => v.id)).toEqual(['v-arabiyat']);
    expect(plan.sparedUsers.map((u) => u.id)).toEqual(
      expect.arrayContaining(['u-admin', 'u-courier']),
    );
    expect(plan.deletedUserIds).toEqual(
      expect.arrayContaining(['u-aaa', 'u-7']),
    );
    expect(plan.sparedOrders).toEqual([]);
  });

  it('factory keepIds: keeping a vendor also spares its owner (FK ownerId→users)', async () => {
    const svc = makeService();
    // «عربيات» مالكه u-regular (مستخدم عادي) — إبقاء النشاط وحده
    // كان يكسر مفتاح vendors الخارجي عند حذف مالكه.
    const plan = await svc.computeResetPlan({
      mode: 'factory',
      keepIds: ['vendor:v-arabiyat'],
    });
    expect(plan.sparedVendors.map((v) => v.id)).toEqual(['v-arabiyat']);
    expect(plan.sparedUsers.map((u) => u.id)).toEqual(
      expect.arrayContaining(['u-admin', 'u-regular']),
    );
    expect(plan.deletedUserIds).not.toContain('u-regular');
  });

  it('keepIds must come from the preview candidate list — anything else is 400', async () => {
    const svc = makeService();
    await expect(
      svc.computeResetPlan({ mode: 'factory', keepIds: ['user:01012345678'] }),
    ).rejects.toThrow('المعرّف ده مش مرشح احتياطي');
    await expect(
      svc.computeResetPlan({ mode: 'demo', keepIds: ['order:DN-NOPE-1'] }),
    ).rejects.toThrow('المعرّف ده مش مرشح احتياطي');
    await expect(
      svc.computeResetPlan({ mode: 'factory', keepIds: ['bogus'] }),
    ).rejects.toThrow('المعرّف ده مش مرشح احتياطي');
  });
});

// WGF1 — the four "truly empty" gaps found by the wipe-test round
// (§3.1): owner-inbox notifications, orphan payment receipts,
// orphan ad payments, and settlements missing from the plan.
const N_ADMIN = { id: 'n-admin', userId: 'u-admin', data: {} };
const N_DELETED_USER = { id: 'n-7user', userId: 'u-7', data: {} };
const N_DELETED_ORDER = {
  id: 'n-order',
  userId: 'u-admin',
  data: { orderId: 'o-regular' },
};
const N_SPARED_ORDER = {
  id: 'n-spared-order',
  userId: 'u-admin',
  data: { orderId: 'o-spared' },
};
const RCPT_SPARED_ORDER = {
  id: 'rc-spared-order',
  orderId: 'o-spared',
  bookingId: null,
  adId: null,
};
const RCPT_REGULAR_ORDER = {
  id: 'rc-regular-order',
  orderId: 'o-regular',
  bookingId: null,
  adId: null,
};
const RCPT_ORPHAN_ORDER = {
  id: 'rc-orphan-order',
  orderId: 'o-gone',
  bookingId: null,
  adId: null,
};
const RCPT_SPARED_BOOKING = {
  id: 'rc-spared-booking',
  orderId: null,
  bookingId: 'b-spared',
  adId: null,
};
const RCPT_ORPHAN_BOOKING = {
  id: 'rc-orphan-booking',
  orderId: null,
  bookingId: 'b-gone',
  adId: null,
};
const RCPT_ORPHAN_AD = {
  id: 'rc-orphan-ad',
  orderId: null,
  bookingId: null,
  adId: 'a-gone',
};
const RCPT_NOREF = {
  id: 'rc-noref',
  orderId: null,
  bookingId: null,
  adId: null,
};
const A_DEMO = { id: 'a-demo', vendorId: 'v-demo', createdById: null };
const A_KHEIR = { id: 'a-kheir', vendorId: 'v-kheir', createdById: null };
const AP_DELETED_AD = {
  id: 'ap-deleted-ad',
  adId: 'a-demo',
  vendorId: 'v-demo',
};
const AP_SPARED_AD = {
  id: 'ap-spared-ad',
  adId: 'a-kheir',
  vendorId: 'v-kheir',
};
const AP_ORPHAN = { id: 'ap-orphan', adId: 'a-gone', vendorId: 'v-demo' };
const AP_NULL = { id: 'ap-null', adId: null, vendorId: 'v-demo' };
const S_DEMO_VENDOR = {
  id: 's-demo-vendor',
  vendorId: 'v-demo',
  createdBy: 'u-admin',
  paidBy: null,
};
const S_SPARED_VENDOR = {
  id: 's-spared-vendor',
  vendorId: 'v-kheir',
  createdBy: 'u-admin',
  paidBy: null,
};
const S_SPARED_VENDOR_DELETED_CREATOR = {
  id: 's-deleted-creator',
  vendorId: 'v-kheir',
  createdBy: 'u-7',
  paidBy: null,
};
// Finish-line DATA — orphan subscriptions (the known gap): a row whose
// vendor is already gone (v-gone matches no vendor at all) survived
// BOTH wipe modes, because the old filter only matched vendors deleted
// in THIS wipe. Same WGF1 orphan rule for its payment + receipt rows.
const SUB_SPARED = { id: 'sub-spared', vendorId: 'v-kheir', planId: 'p1' };
const SUB_DELETED_VENDOR = {
  id: 'sub-demo-vendor',
  vendorId: 'v-demo',
  planId: 'p1',
};
const SUB_ORPHAN = { id: 'sub-orphan', vendorId: 'v-gone', planId: 'p1' };
const SUBPAY_SPARED = {
  id: 'spay-spared',
  vendorId: 'v-kheir',
  subscriptionId: 'sub-spared',
};
const SUBPAY_DELETED_VENDOR = {
  id: 'spay-demo-vendor',
  vendorId: 'v-demo',
  subscriptionId: 'sub-demo-vendor',
};
const SUBPAY_ORPHAN = {
  id: 'spay-orphan',
  vendorId: 'v-gone',
  subscriptionId: 'sub-orphan',
};
const SUBRCPT_SPARED = {
  id: 'srcpt-spared',
  vendorId: 'v-kheir',
  subscriptionId: 'sub-spared',
  submittedBy: 'u-admin',
};
const SUBRCPT_DELETED_VENDOR = {
  id: 'srcpt-demo-vendor',
  vendorId: 'v-demo',
  subscriptionId: 'sub-demo-vendor',
  submittedBy: 'u-admin',
};
const SUBRCPT_ORPHAN = {
  id: 'srcpt-orphan',
  vendorId: 'v-gone',
  subscriptionId: 'sub-orphan',
  submittedBy: 'u-admin',
};

const ROWS_GAPS: Record<string, unknown[]> = {
  ...ROWS,
  Notification: [N_ADMIN, N_DELETED_USER, N_DELETED_ORDER, N_SPARED_ORDER],
  PaymentReceipt: [
    RCPT_SPARED_ORDER,
    RCPT_REGULAR_ORDER,
    RCPT_ORPHAN_ORDER,
    RCPT_SPARED_BOOKING,
    RCPT_ORPHAN_BOOKING,
    RCPT_ORPHAN_AD,
    RCPT_NOREF,
  ],
  AdCampaign: [A_DEMO, A_KHEIR],
  AdPayment: [AP_DELETED_AD, AP_SPARED_AD, AP_ORPHAN, AP_NULL],
  Settlement: [S_DEMO_VENDOR, S_SPARED_VENDOR, S_SPARED_VENDOR_DELETED_CREATOR],
  Subscription: [SUB_SPARED, SUB_DELETED_VENDOR, SUB_ORPHAN],
  SubscriptionPayment: [SUBPAY_SPARED, SUBPAY_DELETED_VENDOR, SUBPAY_ORPHAN],
  SubscriptionPaymentReceipt: [
    SUBRCPT_SPARED,
    SUBRCPT_DELETED_VENDOR,
    SUBRCPT_ORPHAN,
  ],
};

describe('WGF1 wipe gaps — notifications / orphan receipts / orphan ad payments / settlements', () => {
  it('factory deletes ALL notifications incl. the owner inbox; demo keeps the spared users’ inbox', async () => {
    const svc = makeService(ROWS_GAPS);
    const factory = await svc.computeResetPlan({ mode: 'factory' });
    expect(factory.deletedNotificationIds).toEqual(
      expect.arrayContaining([
        'n-admin',
        'n-7user',
        'n-order',
        'n-spared-order',
      ]),
    );
    expect(factory.deleted.notifications).toBe(4);
    const demo = await svc.computeResetPlan({ mode: 'demo' });
    expect(demo.deletedNotificationIds).toEqual(
      expect.arrayContaining(['n-7user', 'n-order']),
    );
    expect(demo.deletedNotificationIds).not.toContain('n-admin');
    expect(demo.deletedNotificationIds).not.toContain('n-spared-order');
    expect(demo.deleted.notifications).toBe(2);
  });

  it('orphan payment receipts are deleted in both modes; receipts of spared orders/bookings survive demo', async () => {
    const svc = makeService(ROWS_GAPS);
    const demo = await svc.computeResetPlan({ mode: 'demo' });
    expect(demo.deletedReceiptIds).toEqual(
      expect.arrayContaining([
        'rc-regular-order',
        'rc-orphan-order',
        'rc-orphan-booking',
        'rc-orphan-ad',
        'rc-noref',
      ]),
    );
    expect(demo.deletedReceiptIds).not.toContain('rc-spared-order');
    expect(demo.deletedReceiptIds).not.toContain('rc-spared-booking');
    expect(demo.deleted.paymentReceipts).toBe(5);
    const factory = await svc.computeResetPlan({ mode: 'factory' });
    expect(factory.deletedReceiptIds).toHaveLength(7);
    expect(factory.deleted.paymentReceipts).toBe(7);
  });

  it('orphan ad payments are deleted in both modes, incl. a null adId row (no campaign to spare it)', async () => {
    const svc = makeService(ROWS_GAPS);
    const demo = await svc.computeResetPlan({ mode: 'demo' });
    expect(demo.deletedAdPaymentIds).toEqual(
      expect.arrayContaining(['ap-deleted-ad', 'ap-orphan', 'ap-null']),
    );
    expect(demo.deletedAdPaymentIds).not.toContain('ap-spared-ad');
    expect(demo.deleted.adPayments).toBe(3);
    const factory = await svc.computeResetPlan({ mode: 'factory' });
    expect(factory.deletedAdPaymentIds).toEqual(
      expect.arrayContaining([
        'ap-deleted-ad',
        'ap-spared-ad',
        'ap-orphan',
        'ap-null',
      ]),
    );
    expect(factory.deleted.adPayments).toBe(4);
  });

  it('settlements: factory deletes ALL; demo deletes only the deleted vendor’s (or deleted user’s) rows', async () => {
    const svc = makeService(ROWS_GAPS);
    const factory = await svc.computeResetPlan({ mode: 'factory' });
    expect(factory.deletedSettlementIds).toEqual(
      expect.arrayContaining([
        's-demo-vendor',
        's-spared-vendor',
        's-deleted-creator',
      ]),
    );
    expect(factory.deleted.settlements).toBe(3);
    const demo = await svc.computeResetPlan({ mode: 'demo' });
    expect(demo.deletedSettlementIds).toEqual(
      expect.arrayContaining(['s-demo-vendor', 's-deleted-creator']),
    );
    expect(demo.deletedSettlementIds).not.toContain('s-spared-vendor');
    expect(demo.deleted.settlements).toBe(2);
  });

  it('finish-line DATA: orphan subscriptions/payments/receipts are deleted in BOTH modes; a spared vendor’s rows survive demo', async () => {
    const svc = makeService(ROWS_GAPS);
    const demo = await svc.computeResetPlan({ mode: 'demo' });
    // The orphan (vendor v-gone exists nowhere) goes with the deleted
    // vendor's rows — the old filter kept it in both modes.
    expect(demo.deletedSubscriptionIds).toEqual(
      expect.arrayContaining(['sub-demo-vendor', 'sub-orphan']),
    );
    expect(demo.deletedSubscriptionIds).not.toContain('sub-spared');
    expect(demo.deleted.subscriptions).toBe(2);
    expect(demo.deletedSubPaymentIds).toEqual(
      expect.arrayContaining(['spay-demo-vendor', 'spay-orphan']),
    );
    expect(demo.deletedSubPaymentIds).not.toContain('spay-spared');
    expect(demo.deleted.subscriptionPayments).toBe(2);
    expect(demo.deletedSubReceiptIds).toEqual(
      expect.arrayContaining(['srcpt-demo-vendor', 'srcpt-orphan']),
    );
    expect(demo.deletedSubReceiptIds).not.toContain('srcpt-spared');
    expect(demo.deleted.subscriptionPaymentReceipts).toBe(2);
    const factory = await svc.computeResetPlan({ mode: 'factory' });
    expect(factory.deletedSubscriptionIds).toEqual(
      expect.arrayContaining(['sub-spared', 'sub-demo-vendor', 'sub-orphan']),
    );
    expect(factory.deleted.subscriptions).toBe(3);
    expect(factory.deletedSubPaymentIds).toHaveLength(3);
    expect(factory.deletedSubReceiptIds).toHaveLength(3);
  });
});
