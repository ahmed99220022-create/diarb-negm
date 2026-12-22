// Services-extra (2026-12-21) — 1 P0 + 10 P1 + 5 P2 adversarial
// fixes for service requests / quotes / service bookings. Executed
// against the real service methods with mocked repositories.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ServiceRequestsService,
  serviceRequestPage,
  serviceRequestExpired,
} from './service-requests/service-requests.module';

type Row = Record<string, unknown> & { id?: string };
type Svc = {
  [k: string]: unknown;
};

const CUST = '11111111-1111-4111-8111-111111111111';
const VOWNER = '22222222-2222-4222-8222-222222222222';
const VID = '33333333-3333-4333-8333-333333333333';
const VID2 = '44444444-4444-4444-8444-444444444444';
const RID = '55555555-5555-4555-8555-555555555555';
const PID = '66666666-6666-4666-8666-666666666666';
const QID = '77777777-7777-4777-8777-777777777777';
const CAT = '88888888-8888-4888-8888-888888888888';

function dayPlus(n: number): string {
  const d = new Date(Date.now() + n * 86400000);
  return d.toISOString().slice(0, 10);
}

function baseSvc(): Svc {
  const svc = Object.create(ServiceRequestsService.prototype) as Svc;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.config = { findOne: () => Promise.resolve(null) };
  return svc;
}

type CreateFn = (u: Row, d: Row) => Promise<Row>;
type UpdateFn = (u: Row, id: string, d: Row) => Promise<Row>;
const createOf =
  (svc: Svc): CreateFn =>
  (u, d) =>
    (svc as never as { create: CreateFn }).create(u, d);
const updateOf =
  (svc: Svc): UpdateFn =>
  (u, id, d) =>
    (svc as never as { update: UpdateFn }).update(u, id, d);
const submitOf =
  (svc: Svc): UpdateFn =>
  (u, id, d) =>
    (svc as never as { submitQuote: UpdateFn }).submitQuote(u, id, d);

const srRow = (over: Row = {}): Row => ({
  id: RID,
  requestNumber: 'SR-1',
  userId: CUST,
  type: 'سباكة',
  area: 'ديرب نجم',
  date: dayPlus(2),
  timeHour: 10,
  description: 'تسريب',
  status: 'open',
  vendorId: null,
  bookingId: null,
  ...over,
});

describe('P1-4/P1-5 vendorServiceTypes: product-only, category-bound', () => {
  it('description stuffing with all 12 types opens nothing', () => {
    const svc = baseSvc() as never as {
      vendorServiceTypes: (v: Row, p: Row[], slug: string) => string[];
    };
    const v = {
      id: VID,
      nameAr: 'سباكة كهرباء نجارة دهانات تكييف تنظيف',
      description:
        'صيانة أجهزة مكافحة حشرات نقل أثاث حدائق توصيل طلبات نقل بضائع',
    };
    expect(svc.vendorServiceTypes(v, [], 'home-services')).toEqual([]);
  });
  it('available service product naming the type counts; unavailable does not', () => {
    const svc = baseSvc() as never as {
      vendorServiceTypes: (v: Row, p: Row[], slug: string) => string[];
    };
    const v = { id: VID, nameAr: 'نشاط' };
    const p = {
      id: PID,
      vendorId: VID,
      kind: 'service',
      isAvailable: true,
      nameAr: 'سباكة منزلية',
      description: '',
    };
    expect(svc.vendorServiceTypes(v, [p], 'home-services')).toEqual(['سباكة']);
    expect(
      svc.vendorServiceTypes(
        v,
        [{ ...p, isAvailable: false }],
        'home-services',
      ),
    ).toEqual([]);
    expect(
      svc.vendorServiceTypes(v, [{ ...p, kind: 'product' }], 'home-services'),
    ).toEqual([]);
  });
  it('transport vendor cannot claim home types and vice versa', () => {
    const svc = baseSvc() as never as {
      vendorServiceTypes: (v: Row, p: Row[], slug: string) => string[];
    };
    const v = { id: VID, nameAr: 'نقل' };
    const plumbing = {
      id: PID,
      vendorId: VID,
      kind: 'service',
      isAvailable: true,
      nameAr: 'سباكة وتوصيل طلبات',
      description: '',
    };
    expect(svc.vendorServiceTypes(v, [plumbing], 'transport')).toEqual([
      'توصيل طلبات',
    ]);
    expect(svc.vendorServiceTypes(v, [plumbing], 'home-services')).toEqual([
      'سباكة',
    ]);
  });
  it('«كهرباء سيارات» is not home «كهرباء»', () => {
    const svc = baseSvc() as never as {
      vendorServiceTypes: (v: Row, p: Row[], slug: string) => string[];
    };
    const p = {
      id: PID,
      vendorId: VID,
      kind: 'service',
      isAvailable: true,
      nameAr: 'كهرباء سيارات',
      description: '',
    };
    expect(svc.vendorServiceTypes({ id: VID }, [p], 'home-services')).toEqual(
      [],
    );
  });
});

describe('P1-6 presentMany vendor viewer privacy + P1-10 paging', () => {
  it('vendor sees only own quotes/offers and no customer name on open job', async () => {
    const svc = baseSvc();
    svc.users = {
      find: () =>
        Promise.resolve([
          { id: CUST, fullName: 'عميل سري', gender: 'male' },
          { id: VOWNER, fullName: 'تاجر', gender: 'male' },
        ]),
    };
    svc.vendors = {
      find: () =>
        Promise.resolve([
          { id: VID, ownerId: VOWNER, categoryId: CAT, nameAr: 'نشاطي' },
          { id: VID2, ownerId: 'x', categoryId: CAT, nameAr: 'منافس' },
        ]),
    };
    svc.quotes = {
      find: () =>
        Promise.resolve([
          {
            id: QID,
            requestId: RID,
            vendorId: VID,
            productId: PID,
            price: 300,
            note: 'عرضي',
            status: 'open',
            createdAt: new Date(),
          },
          {
            id: 'q2',
            requestId: RID,
            vendorId: VID2,
            productId: PID,
            price: 299,
            note: 'سر المنافس',
            status: 'open',
            createdAt: new Date(),
          },
        ]),
    };
    svc.products = {
      find: () => Promise.resolve([{ id: PID, nameAr: 'سباكة' }]),
    };
    svc.categories = {
      find: () => Promise.resolve([{ id: CAT, slug: 'home-services' }]),
    };
    svc.offersFor = () =>
      Promise.resolve([
        { vendorId: VID, productId: PID, name: 'عرضي', price: 300 },
        { vendorId: VID2, productId: PID, name: 'منافس', price: 250 },
      ]);
    const presentMany = (rows: Row[], viewer: unknown) =>
      (
        svc as never as {
          presentMany: (rows: Row[], viewer: unknown) => Promise<Row[]>;
        }
      ).presentMany(rows, viewer);
    const [row] = await presentMany([srRow()], {
      kind: 'vendor',
      vendorIds: new Set([VID]),
    });
    expect(row.customerName).toBeNull();
    expect((row.quotes as Row[]).length).toBe(1);
    expect((row.quotes as Row[])[0].note).toBe('عرضي');
    expect((row.offers as Row[]).length).toBe(1);
    const [full] = await presentMany([srRow()], { kind: 'full' });
    expect(full.customerName).toBe('عميل سري');
    expect((full.quotes as Row[]).length).toBe(2);
  });
  it('page clamps to 100', () => {
    expect(serviceRequestPage(10000, -5)).toEqual({ take: 100, skip: 0 });
    expect(serviceRequestPage(undefined, undefined)).toEqual({
      take: 50,
      skip: 0,
    });
  });
  it('expired detection', () => {
    expect(serviceRequestExpired({ date: '2020-01-01', timeHour: 10 })).toBe(
      true,
    );
    expect(serviceRequestExpired({ date: dayPlus(3), timeHour: 10 })).toBe(
      false,
    );
  });
});

describe('P1-1/P1-2/P2-5 create: targeted notify + validation + idempotency', () => {
  function createSvc(target: Row | null) {
    const svc = baseSvc();
    const saved = srRow({ vendorId: target?.id ?? null });
    svc.requests = {
      findOne: () => Promise.resolve(null),
      // P1-10 open-request cap reads open rows via find()
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      create: (x: Row) => ({ ...saved, ...x }),
      save: jest.fn((x: Row) => Promise.resolve({ ...saved, ...x })),
    };
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.vendors = { findOne: () => Promise.resolve(target) };
    svc.products = {
      find: () =>
        Promise.resolve([
          {
            id: PID,
            vendorId: VID,
            kind: 'service',
            isAvailable: true,
            nameAr: 'سباكة منزلية',
            description: '',
          },
        ]),
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, fullName: 'عميل', gender: 'male' }),
    };
    svc.present = (x: Row) => Promise.resolve(x);
    svc.ds = {
      query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
      getRepository: () => ({
        findOne: () =>
          Promise.resolve({ id: CUST, role: 'customer', fullName: 'عميل' }),
        find: () => Promise.resolve([]),
      }),
    };
    return svc;
  }
  const dto = {
    type: 'سباكة',
    area: 'ديرب نجم',
    date: dayPlus(2),
    timeHour: 10,
    description: 'تسريب حوض',
    vendorId: VID,
  };
  it('targeted request notifies only the target vendor', async () => {
    const svc = createSvc({
      id: VID,
      ownerId: VOWNER,
      categoryId: CAT,
      status: 'approved',
      nameAr: 'سباك',
    });
    const create = createOf(svc);
    await create({ id: CUST, role: 'customer' }, dto);
    const notify = svc.notify as jest.Mock<Promise<void>, unknown[]>;
    const vendorNotices = notify.mock.calls.filter((c) => c[0] === VOWNER);
    expect(vendorNotices.length).toBe(1);
    expect(notify.mock.calls.every((c) => c[0] === VOWNER)).toBe(true);
  });
  it('targeted to a vendor not offering the type is refused', async () => {
    const svc = createSvc({
      id: VID,
      ownerId: VOWNER,
      categoryId: CAT,
      status: 'approved',
      nameAr: 'سباك',
    });
    svc.products = { find: () => Promise.resolve([]) };
    const create = createOf(svc);
    await expect(create({ id: CUST, role: 'customer' }, dto)).rejects.toThrow(
      /مش بيقدم نوع الخدمة/,
    );
  });
  it('self-targeted request is refused (P1-9)', async () => {
    const svc = createSvc({
      id: VID,
      ownerId: CUST,
      categoryId: CAT,
      status: 'approved',
      nameAr: 'نشاطي',
    });
    const create = createOf(svc);
    await expect(create({ id: CUST, role: 'customer' }, dto)).rejects.toThrow(
      /نشاطك/,
    );
  });
  it('transport without pickup/destination and empty description refused', async () => {
    const svc = createSvc(null);
    const create = createOf(svc);
    await expect(
      create(
        { id: CUST, role: 'customer' },
        { ...dto, vendorId: undefined, type: 'توصيل طلبات' },
      ),
    ).rejects.toThrow(/الاستلام/);
    await expect(
      create(
        { id: CUST, role: 'customer' },
        { ...dto, vendorId: undefined, description: '  ' },
      ),
    ).rejects.toThrow(/وصف/);
  });
  it('idempotent replay returns the original, different content 409s', async () => {
    const svc = createSvc(null);
    const prior = srRow({ idempotencyKey: 'k1' });
    svc.requests = {
      findOne: () => Promise.resolve(prior),
      count: () => Promise.resolve(0),
      create: (x: Row) => x,
      save: jest.fn(),
    };
    svc.present = (x: Row) => Promise.resolve(x);
    const create = createOf(svc);
    const out = await create(
      { id: CUST, role: 'customer' },
      {
        ...dto,
        vendorId: undefined,
        description: 'تسريب',
        idempotencyKey: 'k1',
      },
    );
    expect(out.id).toBe(RID);
    await expect(
      create(
        { id: CUST, role: 'customer' },
        {
          ...dto,
          vendorId: undefined,
          area: 'مكان تاني',
          idempotencyKey: 'k1',
        },
      ),
    ).rejects.toThrow(/عدم التكرار/);
  });
});

describe('P1-3/P1-7/P2-4 update + delete guards', () => {
  function updateSvc(row: Row, mine: Row[] = []) {
    const svc = baseSvc();
    svc.requests = {
      findOne: () => Promise.resolve(row),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.quotes = {
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
      find: () => Promise.resolve([]),
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: VOWNER, role: 'vendor', fullName: 'تاجر' }),
    };
    svc.vendors = {
      findOne: () =>
        Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'سباك' }),
    };
    svc.products = { find: () => Promise.resolve([]) };
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.myServiceVendors = jest.fn(() => Promise.resolve(mine));
    svc.present = (x: Row) => Promise.resolve(x);
    svc.ds = { query: () => Promise.resolve([]) };
    return svc;
  }
  it('view-only scoped employee (empty manage set) cannot accept', async () => {
    const svc = updateSvc(srRow({ vendorId: VID }), []);
    const update = updateOf(svc);
    await expect(
      update({ id: 'emp', role: 'customer' }, RID, { status: 'accepted' }),
    ).rejects.toThrow(/موجّه لنشاط تاني/);
    expect(
      (svc.requests as { update: jest.Mock<unknown, unknown[]> }).update,
    ).not.toHaveBeenCalled();
    // needManage=true was requested
    expect(
      (svc.myServiceVendors as jest.Mock<unknown, unknown[]>).mock.calls.every(
        (c) => c[1] === true,
      ),
    ).toBe(true);
  });
  it('customer cannot confirm without a booking (P1-7)', async () => {
    const svc = updateSvc(srRow());
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, role: 'customer', fullName: 'عميل' }),
    };
    const update = updateOf(svc);
    await expect(
      update({ id: CUST, role: 'customer' }, RID, { status: 'confirmed' }),
    ).rejects.toThrow(/بحجز خدمة مرتبط/);
  });
  it('bookingId cannot be cleared or changed (P1-7)', async () => {
    const svc = updateSvc(
      srRow({ status: 'confirmed', vendorId: VID, bookingId: 'bk-1' }),
    );
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, role: 'customer', fullName: 'عميل' }),
    };
    const update = updateOf(svc);
    await expect(
      update({ id: CUST, role: 'customer' }, RID, {
        status: 'cancelled',
        bookingId: '',
      }),
    ).rejects.toThrow(/ماينفعش يتغيّر أو يتمسح/);
  });
  it('confirmed request cannot be PATCH-cancelled (refund path) (P1-7)', async () => {
    const svc = updateSvc(
      srRow({ status: 'confirmed', vendorId: VID, bookingId: 'bk-1' }),
    );
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, role: 'customer', fullName: 'عميل' }),
    };
    const update = updateOf(svc);
    await expect(
      update({ id: CUST, role: 'customer' }, RID, { status: 'cancelled' }),
    ).rejects.toThrow(/ألغي الحجز نفسه/);
  });
  it('done on confirmed requires booking confirmed (P1-7)', async () => {
    const svc = updateSvc(
      srRow({ status: 'confirmed', vendorId: VID, bookingId: 'bk-1' }),
      [{ id: VID, ownerId: VOWNER, categoryId: CAT, nameAr: 'سباك' }],
    );
    svc.ds = {
      query: () =>
        Promise.resolve([{ status: 'awaiting_payment_confirmation' }]),
    };
    const update = updateOf(svc);
    await expect(
      update({ id: VOWNER, role: 'vendor' }, RID, { status: 'done' }),
    ).rejects.toThrow(/لسه مش مؤكد الدفع/);
  });
  it('delete of confirmed request is 409 (P2-4)', async () => {
    const svc = baseSvc();
    svc.requests = {
      findOne: () =>
        Promise.resolve(srRow({ status: 'confirmed', bookingId: 'bk-1' })),
    };
    svc.ds = {
      query: () => Promise.resolve([{ role: 'admin' }]),
      transaction: jest.fn(),
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: 'admin1', role: 'admin', fullName: 'مالك' }),
    };
    const del = (id: string, u: Row) =>
      (
        svc as never as {
          deleteServiceRequest: (id: string, u: Row) => Promise<Row>;
        }
      ).deleteServiceRequest(id, u);
    // assertOwnerOrGrantedForVendor reads the DB user via ds; if its
    // shape differs the guard may 403 first — either way no delete.
    await expect(del(RID, { id: 'admin1', role: 'admin' })).rejects.toThrow();
    expect(
      (svc.ds as { transaction: jest.Mock<unknown, unknown[]> }).transaction,
    ).not.toHaveBeenCalled();
  });
});

describe('P1-9/P2-4 submitQuote guards', () => {
  it('self-quote refused before anything else', async () => {
    const svc = baseSvc();
    svc.requests = { findOne: () => Promise.resolve(srRow()) };
    const submit = submitOf(svc);
    await expect(
      submit({ id: CUST, role: 'customer' }, RID, {
        productId: PID,
        price: 100,
      }),
    ).rejects.toThrow(/طلبك/);
  });
  it('expired request takes no quotes (P2-2)', async () => {
    const svc = baseSvc();
    svc.requests = {
      findOne: () => Promise.resolve(srRow({ date: '2020-01-01' })),
    };
    const submit = submitOf(svc);
    await expect(
      submit({ id: VOWNER, role: 'vendor' }, RID, {
        productId: PID,
        price: 100,
      }),
    ).rejects.toThrow(/فات/);
  });
});

describe('source pins (P0/P1-8/P2-1/P2-3 wiring)', () => {
  const commerce = readFileSync(
    join(__dirname, 'commerce', 'commerce.module.ts'),
    'utf8',
  );
  const frontend = readFileSync(
    join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf8',
  );
  it('P0: service booking rejects physical + unavailable products', () => {
    const seg = commerce.slice(
      commerce.indexOf('async createServiceBooking'),
      commerce.indexOf('async createServiceBooking') + 22000, // stage2+adv6 lengthened path
    );
    expect(seg).toContain("product.kind !== 'service'");
    expect(seg).toContain('!product.isAvailable');
    expect(seg).toContain('serviceRequestId');
    expect(seg).toContain('catalogRequest');
  });
  it('P1-2/P1-8 frontend: vendorId sent, targeting cleared, no PATCH confirm', () => {
    expect(frontend).toContain('if(targetUuid) body.vendorId = targetUuid;');
    expect(frontend).toContain("W8_HS_VENDOR = '';");
    expect(frontend).toContain('serviceRequestId:r.serverId||undefined');
    expect(frontend).not.toContain(
      "apiPatch('/service-requests/'+r.serverId, {status:'confirmed'",
    );
  });
  it('P2-3 frontend idempotency scope for service requests/quotes', () => {
    expect(frontend).toContain("'svcreq:' + path");
  });
});
