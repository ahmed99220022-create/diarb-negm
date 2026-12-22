// R4-D460 (mass assignment) + R4-D461 (negative money) regression.
//
// D460: the 11 PATCH routes that took Partial<Dto> bypassed the
// global ValidationPipe (metatype Object) and several ended in
// Object.assign(entity, dto) — vendorId/userId/id/isActive and
// negative amounts were writable by whoever held the route. They
// now take real Update*Dto classes (pipe whitelists + type-checks)
// and the services re-pick an explicit field list (pickAllowed).
// D461: negative money (resource price/deposit on create, settlement
// sales/refunds, delivery fee via edit) is an Arabic 400 everywhere.
import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { arabicValidationMessage } from './validation-ar';
import {
  pickAllowed,
  assertMoneyNotNegative,
  assertMoneyPositive,
} from './update-whitelist';
import {
  AdminService,
  UpdateRoleDto,
  UpdateDeliveryFeeDto,
} from './admin/admin.module';
import { UpdateBannerDto } from './banners/banners.module';
import { UpdateCategoryDto, UpdateProductDto } from './catalog/catalog.module';
import {
  CommerceService,
  CreateResourceDto,
  UpdateResourceDto,
} from './commerce/commerce.module';
import {
  OpsService,
  UpdateTeamMemberDto,
  UpdateTaskDto,
  UpdateDepartmentDto,
  UpdateEmployeeDto,
} from './ops/ops.module';
import { PeopleService, UpdatePlanDto } from './people/people.module';
import {
  SettlementsService,
  CreateSettlementDto,
} from './settlements/settlements.module';
import { User } from './entities';
import type { AuthedUser } from './common';

// The exact global pipe from main.ts.
const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  exceptionFactory: (errors) =>
    new BadRequestException(arabicValidationMessage(errors)),
});
const throughPipe = (
  metatype: new (...args: never[]) => unknown,
  body: Record<string, unknown>,
) =>
  pipe.transform(body, {
    type: 'body',
    metatype,
    data: undefined,
  }) as Promise<Record<string, unknown>>;

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const ARABIC = /[\u0600-\u06FF]/;

describe('R4-D460 pipe whitelist on every former Partial<> route', () => {
  const cases: Array<
    [
      string,
      new (...args: never[]) => unknown,
      Record<string, unknown>,
      string[],
    ]
  > = [
    ['role', UpdateRoleDto, { name: 'x', id: UUID2, createdAt: 'y' }, ['name']],
    [
      'delivery fee',
      UpdateDeliveryFeeDto,
      { fee: 10, id: UUID2, createdAt: 'y' },
      ['fee'],
    ],
    ['banner', UpdateBannerDto, { active: false, id: UUID2 }, ['active']],
    [
      'category',
      UpdateCategoryDto,
      { isActive: false, id: UUID2, parentId: UUID2 },
      ['isActive'],
    ],
    [
      'product',
      UpdateProductDto,
      { price: 10, vendorId: UUID2, id: UUID2 },
      ['price'],
    ],
    [
      'resource',
      UpdateResourceDto,
      { isActive: false, vendorId: UUID2, id: UUID2, type: 'doctor' },
      ['isActive'],
    ],
    [
      'team member',
      UpdateTeamMemberDto,
      {
        role: 'staff',
        userId: UUID2,
        vendorId: UUID2,
        name: 'n',
        phone: '01000000000',
      },
      ['role'],
    ],
    [
      'task',
      UpdateTaskDto,
      {
        status: 'done',
        sourceType: 'order',
        sourceId: UUID2,
        createdById: UUID2,
      },
      ['status'],
    ],
    [
      'department',
      UpdateDepartmentDto,
      { isActive: false, id: UUID2 },
      ['isActive'],
    ],
    [
      'employee',
      UpdateEmployeeDto,
      { jobTitle: 'x', userId: UUID2, id: UUID2 },
      ['jobTitle'],
    ],
    ['plan', UpdatePlanDto, { priceMonthly: 100, id: UUID2 }, ['priceMonthly']],
  ];
  it.each(cases)(
    '%s: identity/unknown fields stripped, legit kept',
    async (_n, dto, body, kept) => {
      const out = await throughPipe(dto, body);
      // identity/unknown keys are gone entirely; legit keys survive
      // (declared-but-absent DTO props ride along as undefined).
      for (const k of Object.keys(body)) {
        if (!kept.includes(k)) expect(out).not.toHaveProperty(k);
      }
      for (const k of kept) expect(out[k]).toEqual(body[k]);
    },
  );

  it('type confusion is a 400, not a stored value (fee as string, isActive as string)', async () => {
    await expect(
      throughPipe(UpdateDeliveryFeeDto, { fee: '10' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      throughPipe(UpdateCategoryDto, { isActive: 'yes' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      throughPipe(UpdateEmployeeDto, { accountStatus: 'owner' }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('DTO-whitelist sweep 2026-12-22 (frontend field stripped by pipe)', () => {
  it('CreateResourceDto: isActive=false survives, identity fields stripped', async () => {
    const out = await throughPipe(CreateResourceDto, {
      categoryId: UUID,
      type: 'table',
      nameAr: 'طاولة',
      pricePerUnit: 0,
      isActive: false,
      vendorId: UUID2,
      id: UUID2,
    });
    expect(out.isActive).toBe(false);
    expect(out).not.toHaveProperty('vendorId');
    expect(out).not.toHaveProperty('id');
  });
  it('CreateResourceDto: isActive as string is a 400, not stored', async () => {
    await expect(
      throughPipe(CreateResourceDto, {
        categoryId: UUID,
        type: 'table',
        nameAr: 'طاولة',
        pricePerUnit: 0,
        isActive: 'yes',
      }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('R4-D461 negative money rejected Arabic 400 at the pipe', () => {
  const cases: Array<
    [string, new (...args: never[]) => unknown, Record<string, unknown>]
  > = [
    ['delivery fee edit', UpdateDeliveryFeeDto, { fee: -1 }],
    [
      'resource price create',
      CreateResourceDto,
      { categoryId: UUID, type: 'field', nameAr: 'ملعب', pricePerUnit: -100 },
    ],
    [
      'resource deposit create',
      CreateResourceDto,
      {
        categoryId: UUID,
        type: 'hall',
        nameAr: 'قاعة',
        pricePerUnit: 100,
        depositAmount: -5,
      },
    ],
    ['resource deposit edit', UpdateResourceDto, { depositAmount: -5 }],
    [
      'settlement sales',
      CreateSettlementDto,
      { vendorId: UUID, period: '2026-12', sales: -5, net: 10 },
    ],
    [
      'settlement refunds',
      CreateSettlementDto,
      { vendorId: UUID, period: '2026-12', refundsAmt: -5, net: 10 },
    ],
    ['plan price edit', UpdatePlanDto, { priceMonthly: -1 }],
  ];
  it.each(cases)('%s', async (_n, dto, body) => {
    await expect(throughPipe(dto, body)).rejects.toThrow(ARABIC);
  });
});

describe('pickAllowed / money asserts', () => {
  it('keeps only listed present fields, keeps null, drops the rest', () => {
    expect(
      pickAllowed({ a: 1, b: null, vendorId: 'x', c: undefined }, [
        'a',
        'b',
        'c',
      ]),
    ).toEqual({ a: 1, b: null });
    expect(pickAllowed(null, ['a'])).toEqual({});
    expect(pickAllowed('nope' as never, ['a'])).toEqual({});
  });
  it('asserts throw Arabic on negative/NaN/string, pass on 0', () => {
    expect(() => assertMoneyNotNegative(0, 'المبلغ')).not.toThrow();
    for (const bad of [-1, NaN, '5', Infinity]) {
      expect(() => assertMoneyNotNegative(bad, 'المبلغ')).toThrow(ARABIC);
    }
    expect(() => assertMoneyPositive(0, 'السعر')).toThrow(ARABIC);
    expect(() => assertMoneyPositive(1, 'السعر')).not.toThrow();
  });
});

function svc<T>(
  cls: new (...args: never[]) => T,
  fields: Record<string, unknown>,
): T {
  const s = Object.create(cls.prototype as object) as Record<string, unknown>;
  Object.assign(s, fields);
  // Tier-1 step-up (auth/stepup-coverage): fee/plan setters require
  // a fresh proof — default the harness session to stepped-up.
  if (!s.audit) {
    s.audit = {
      create: (x: unknown) => x,
      save: (x: unknown) => Promise.resolve(x),
    };
  }
  if (!s.ds) {
    s.ds = {
      // Food-extra F-09 locked-row tx: findOne delegates to the
      // resources repo fake, save is identity.
      transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          query: () => Promise.resolve([]),
          findOne: () =>
            (
              s.resources as { findOne?: () => Promise<unknown> } | undefined
            )?.findOne?.() ?? Promise.resolve(null),
          save: (x: unknown) => Promise.resolve(x),
          create: (_e: unknown, x: unknown) => x,
          getRepository: () => ({
            findOne: () => Promise.resolve(null),
          }),
        }),
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('FROM auth_sessions')
            ? [
                {
                  authTimeAt: new Date(),
                  stepUpRequired: false,
                  revokedAt: null,
                  expiresAt: new Date(Date.now() + 3600_000),
                },
              ]
            : [],
        ),
    };
  }
  return s as T;
}
const adminUser = { id: UUID, role: 'admin', sid: UUID2 } as AuthedUser;

describe('R4-D460/D461 service layer (direct callers, no pipe)', () => {
  it('updateFee: id/createdAt not mass-assigned, negative fee Arabic 400, legit fee saved', async () => {
    const row = {
      id: UUID,
      placeName: 'قرية',
      placeType: 'village',
      fee: 20,
      isActive: true,
      createdAt: 'orig',
    };
    const s = svc<AdminService>(AdminService, {
      assertOwner: () => Promise.resolve(undefined),
      fees: {
        findOne: () => Promise.resolve(row),
        save: (r: unknown) => Promise.resolve(r),
        find: () => Promise.resolve([]),
      },
      syncTierFee: () => Promise.resolve(undefined),
      syncTierToCityCell: () => Promise.resolve(undefined),
    });
    await expect(s.updateFee(UUID, { fee: -1 }, adminUser)).rejects.toThrow(
      ARABIC,
    );
    expect(row.fee).toBe(20);
    const saved = await s.updateFee(
      UUID,
      { fee: 15, id: UUID2, createdAt: 'hacked' } as never,
      adminUser,
    );
    expect(saved.fee).toBe(15);
    expect(saved.id).toBe(UUID);
    expect(saved.createdAt).toBe('orig');
  });

  it('createFee: negative fee Arabic 400 before any save', async () => {
    const s = svc<AdminService>(AdminService, {
      assertOwner: () => Promise.resolve(undefined),
      fees: {
        findOne: () => Promise.resolve(null),
        create: (d: unknown) => d,
        save: (r: unknown) => Promise.resolve(r),
      },
    });
    await expect(
      s.createFee({ placeName: 'x', placeType: 'village', fee: -1 }, adminUser),
    ).rejects.toThrow(ARABIC);
  });

  it('updateEmployee: userId not mass-assigned', async () => {
    const emp = {
      id: UUID,
      userId: UUID,
      jobTitle: 'قديم',
      accountStatus: 'active',
    };
    const s = svc<OpsService>(OpsService, {
      employees: {
        findOne: () => Promise.resolve(emp),
        save: (r: unknown) => Promise.resolve(r),
      },
      departments: { findOne: () => Promise.resolve(null) },
      users: {
        findOne: () => Promise.resolve(null),
        save: (r: unknown) => Promise.resolve(r),
      },
      empActivity: {
        create: (d: unknown) => d,
        save: (r: unknown) => Promise.resolve(r),
      },
      log: () => Promise.resolve(undefined),
    });
    const saved = await s.updateEmployee(UUID, adminUser, {
      jobTitle: 'جديد',
      userId: UUID2,
      id: UUID2,
    } as never);
    expect(saved.jobTitle).toBe('جديد');
    expect(saved.userId).toBe(UUID);
    expect(saved.id).toBe(UUID);
  });

  it('updateResource: vendorId/type not mass-assigned, negative deposit Arabic 400', async () => {
    const r = {
      id: UUID,
      vendorId: UUID,
      categoryId: UUID,
      type: 'field',
      nameAr: 'ملعب',
      pricePerUnit: 100,
      depositAmount: 0,
      followUpCount: null,
      followUpPrices: null,
      workingHours: null,
    };
    const s = svc<CommerceService>(CommerceService, {
      resources: {
        findOne: () => Promise.resolve(r),
        save: (x: unknown) => Promise.resolve(x),
      },
      vendors: {
        findOne: () =>
          Promise.resolve({ id: UUID, ownerId: UUID, categoryId: UUID }),
      },
      categories: {
        findOne: () => Promise.resolve({ id: UUID, slug: 'sports' }),
      },
    });
    await expect(
      s.updateResource(UUID, adminUser, { depositAmount: -5 }),
    ).rejects.toThrow(ARABIC);
    const saved = await s.updateResource(UUID, adminUser, {
      pricePerUnit: 120,
      vendorId: UUID2,
      type: 'doctor',
      id: UUID2,
    } as never);
    expect(Number(saved.pricePerUnit)).toBe(120);
    expect(saved.vendorId).toBe(UUID);
    expect(saved.type).toBe('field');
    expect(saved.id).toBe(UUID);
  });

  it('createResource: negative/zero price and negative deposit Arabic 400; table price 0 ok', async () => {
    const vendor = {
      id: UUID,
      ownerId: UUID,
      categoryId: UUID,
      carsKind: null,
    };
    // نوع المورد مربوط بقسمه (P0-3): ملعب في رياضة، وطاولة في مطاعم.
    let slug = 'sports';
    const s = svc<CommerceService>(CommerceService, {
      vendors: { findOne: () => Promise.resolve(vendor) },
      categories: {
        findOne: () => Promise.resolve({ id: UUID, slug }),
      },
      people: { assertFirstSubscriptionPaid: () => Promise.resolve(undefined) },
      resources: {
        create: (d: Record<string, unknown>) => ({ id: UUID2, ...d }),
        save: (x: unknown) => Promise.resolve(x),
      },
    });
    const base = {
      categoryId: UUID,
      type: 'field',
      nameAr: 'ملعب',
      pricePerUnit: 100,
    };
    await expect(
      s.createResource(UUID, adminUser, { ...base, pricePerUnit: -100 }),
    ).rejects.toThrow(ARABIC);
    await expect(
      s.createResource(UUID, adminUser, { ...base, pricePerUnit: 0 }),
    ).rejects.toThrow(ARABIC);
    await expect(
      s.createResource(UUID, adminUser, { ...base, depositAmount: -5 }),
    ).rejects.toThrow(ARABIC);
    await expect(
      s.createResource(UUID, adminUser, { ...base, nightPricePerUnit: -5 }),
    ).rejects.toThrow(ARABIC);
    // body vendorId can never override the route vendor
    const ok = await s.createResource(UUID, adminUser, {
      ...base,
      vendorId: UUID2,
    } as never);
    expect(ok.vendorId).toBe(UUID);
    // table: price 0 + deposit is the established model
    slug = 'restaurants';
    const table = await s.createResource(UUID, adminUser, {
      categoryId: UUID,
      type: 'table',
      nameAr: 'طاولة',
      pricePerUnit: 0,
      depositAmount: 50,
    });
    expect(Number(table.pricePerUnit)).toBe(0);
    await expect(
      s.createResource(UUID, adminUser, {
        categoryId: UUID,
        type: 'table',
        nameAr: 'طاولة',
        pricePerUnit: -1,
      }),
    ).rejects.toThrow(ARABIC);
  });

  // Delta (review §6.1/§6.2, coordinator decision): price UPDATE
  // aligns with create — > 0 except table/lesson >= 0; table
  // deposit 0 explicitly accepted (free table booking, no change).
  it('updateResource: zero price Arabic 400 for field/doctor (flat, day alias, nested); table/lesson zero ok', async () => {
    const mk = (type: string) => {
      const r = {
        id: UUID,
        vendorId: UUID,
        categoryId: UUID,
        type,
        nameAr: 'مورد',
        pricePerUnit: type === 'table' || type === 'lesson' ? 0 : 100,
        depositAmount: 50,
        followUpCount: null,
        followUpPrices: null,
        workingHours:
          type === 'doctor'
            ? { from: '09:00', to: '17:00', slotMinutes: 60 }
            : null,
      };
      const s = svc<CommerceService>(CommerceService, {
        resources: {
          findOne: () => Promise.resolve(r),
          save: (x: unknown) => Promise.resolve(x),
        },
        vendors: {
          findOne: () =>
            Promise.resolve({ id: UUID, ownerId: UUID, categoryId: UUID }),
        },
        categories: {
          findOne: () => Promise.resolve({ id: UUID, slug: 'sports' }),
        },
      });
      return { r, s };
    };
    // field: every price spelling of 0 is rejected, stored price untouched
    const f = mk('field');
    await expect(
      f.s.updateResource(UUID, adminUser, { pricePerUnit: 0 }),
    ).rejects.toThrow(ARABIC);
    await expect(
      f.s.updateResource(UUID, adminUser, { dayPricePerUnit: 0 }),
    ).rejects.toThrow(ARABIC);
    await expect(
      f.s.updateResource(UUID, adminUser, { pricePerUnit: -1 }),
    ).rejects.toThrow(ARABIC);
    expect(f.r.pricePerUnit).toBe(100);
    // night/deposit stay >= 0 as on create (0 = no night rate / no deposit)
    const night0 = await f.s.updateResource(UUID, adminUser, {
      nightPricePerUnit: 0,
      depositAmount: 0,
    });
    expect(Number(night0.nightPricePerUnit)).toBe(0);
    expect(Number(night0.depositAmount)).toBe(0);
    // doctor: nested consultationPrice 0 cannot slip past the flat guard
    const d = mk('doctor');
    await expect(
      d.s.updateResource(UUID, adminUser, {
        doctorSettings: { consultationPrice: 0 },
      }),
    ).rejects.toThrow(ARABIC);
    await expect(
      d.s.updateResource(UUID, adminUser, { pricePerUnit: 0 }),
    ).rejects.toThrow(ARABIC);
    const dOk = await d.s.updateResource(UUID, adminUser, {
      doctorSettings: { consultationPrice: 200 },
    });
    expect(Number(dOk.pricePerUnit)).toBe(200);
    // table: price 0 + deposit 0 explicitly accepted; negative still 400
    const t = mk('table');
    const tOk = await t.s.updateResource(UUID, adminUser, {
      pricePerUnit: 0,
      depositAmount: 0,
    });
    expect(Number(tOk.pricePerUnit)).toBe(0);
    expect(Number(tOk.depositAmount)).toBe(0);
    await expect(
      t.s.updateResource(UUID, adminUser, { pricePerUnit: -1 }),
    ).rejects.toThrow(ARABIC);
    await expect(
      t.s.updateResource(UUID, adminUser, { depositAmount: -1 }),
    ).rejects.toThrow(ARABIC);
    // lesson: price 0 accepted (schedule source; lesson product carries price)
    const l = mk('lesson');
    const lOk = await l.s.updateResource(UUID, adminUser, {
      dayPricePerUnit: 0,
    });
    expect(Number(lOk.pricePerUnit)).toBe(0);
    await expect(
      l.s.updateResource(UUID, adminUser, { pricePerUnit: -1 }),
    ).rejects.toThrow(ARABIC);
    // unrelated PATCH (no price field) on a 0-price table row still works
    const tName = await t.s.updateResource(UUID, adminUser, {
      nameAr: 'طاولة جديدة',
    });
    expect(tName.nameAr).toBe('طاولة جديدة');
  });

  // Delta (review §6.3): createPlan service-layer negative guard.
  it('createPlan: negative priceMonthly Arabic 400 before save; zero/positive ok', async () => {
    let saves = 0;
    const s = svc<PeopleService>(PeopleService, {
      assertOwner: () => Promise.resolve(undefined),
      users: {
        findOne: () => Promise.resolve({ id: UUID, fullName: 'Admin' }),
      },
      plans: {
        find: () => Promise.resolve([]),
        create: (d: unknown) => d,
        save: (r: unknown) => {
          saves += 1;
          return Promise.resolve(r);
        },
      },
    });
    await expect(
      s.createPlan({ nameAr: 'باقة', priceMonthly: -5 }, adminUser),
    ).rejects.toThrow(ARABIC);
    await expect(
      s.createPlan({ nameAr: 'باقة', priceMonthly: NaN }, adminUser),
    ).rejects.toThrow(ARABIC);
    expect(saves).toBe(0);
    const free = await s.createPlan(
      { nameAr: 'باقة مجانية', priceMonthly: 0 },
      adminUser,
    );
    expect(free.priceMonthly).toBe(0);
    const paid = await s.createPlan(
      { nameAr: 'باقة مدفوعة', priceMonthly: 300 },
      adminUser,
    );
    expect(paid.priceMonthly).toBe(300);
    expect(saves).toBe(2);
  });

  it('settlement create: negative sales/refunds Arabic 400', async () => {
    // Phase1A.2: create() resolves effectivePermissions(ds, u) first to
    // confine a scoped holder to his vendor, so the fake ds must answer
    // getRepository(User) like the real DataSource: adminUser's DB row
    // is an active admin (scope null, no confinement), and the negative
    // amounts then hit the Arabic 400 before any transaction.
    let transactions = 0;
    const s = svc<SettlementsService>(SettlementsService, {
      vendors: { findOne: () => Promise.resolve({ id: UUID }) },
      ds: {
        getRepository: (entity: unknown) =>
          entity === User
            ? {
                findOne: ({ where }: { where: { id: string } }) =>
                  Promise.resolve(
                    where.id === UUID
                      ? {
                          id: UUID,
                          role: 'admin',
                          status: 'active',
                          customRoleId: null,
                          scopeVendorId: null,
                        }
                      : null,
                  ),
                find: () => Promise.resolve([]),
                count: () => Promise.resolve(1),
              }
            : {
                findOne: () => Promise.resolve(null),
                find: () => Promise.resolve([]),
                count: () => Promise.resolve(0),
              },
        transaction: () => {
          try {
            transactions += 1;
            throw new Error('must not reach transaction');
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
      },
    });
    await expect(
      s.create(adminUser, {
        vendorId: UUID,
        period: '2026-12',
        sales: -5,
        net: 10,
      }),
    ).rejects.toThrow(ARABIC);
    await expect(
      s.create(adminUser, {
        vendorId: UUID,
        period: '2026-12',
        refundsAmt: -5,
        net: 10,
      }),
    ).rejects.toThrow(ARABIC);
    await expect(
      s.create(adminUser, { vendorId: UUID, period: '2026-12', net: -10 }),
    ).rejects.toThrow(ARABIC);
    expect(transactions).toBe(0);
  });
});
