// تكامل دمج المرحلة أ (2026-12-10): عقد Excel مع الكمية/الوصف،
// حدود طول موحدة، بيانات دفع المالك للمعلن، وحارس موظف المنتجات
// في الواجهة. وحدة/مصدر — سباق آخر قطعة على PG حقيقي في e2e.
import * as fs from 'fs';
import * as path from 'path';
import {
  parseProductImportFile,
  validateProductImport,
  PRODUCT_IMPORT_HEADERS,
} from './catalog/product-excel';
import { CatalogService } from './catalog/catalog.module';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';

const empty = <T>(): T => ({}) as T;
const authed = (id: string, role: AuthedUser['role']): AuthedUser => ({
  id,
  sub: id,
  phone: null,
  role,
});
import { PeopleService } from './people/people.module';
import { PRODUCT_NAME_MAX, PRODUCT_DESCRIPTION_MAX } from './product-quantity';

const CTX = { categoryName: 'مطاعم', categorySlug: 'restaurants' };
const HEADER = PRODUCT_IMPORT_HEADERS.join(',');
const rows = (csv: string) =>
  validateProductImport(parseProductImportFile(Buffer.from(csv), 'p.csv'), CTX);

describe('Excel × نوع الكمية/الوصف', () => {
  it('القالب فيه عمود نوع الكمية بالعربي', () => {
    expect(PRODUCT_IMPORT_HEADERS).toContain('نوع الكمية');
  });
  it('مفتوحة بلا رقم مخزون: تدخل بلا تحذير ولا حجب', () => {
    const o = rows(`${HEADER}\nكفتة,320,,على الفحم,مفتوحة,,كيلو,,,منتج,نعم,`);
    expect(o.errors).toEqual([]);
    expect(o.warnings).toEqual([]);
    expect(o.valid[0].data).toMatchObject({ quantityType: 'open', stock: 0 });
  });
  it('مفتوحة برقم مخزون غريب لا تُحجب', () => {
    const o = rows(`${HEADER}\nكفتة,320,,على الفحم,مفتوحة,مش-رقم,,,,منتج,نعم,`);
    expect(o.errors).toEqual([]);
    expect(o.valid[0].data.quantityType).toBe('open');
  });
  it('محدودة تتطلب عددًا صحيحًا >= 0؛ الفراغ صفر مع تحذير', () => {
    const bad = rows(
      `${HEADER}\nعباية,650,,عباية سوداء,محدودة,-3,,,,منتج,نعم,`,
    );
    expect(bad.valid).toEqual([]);
    expect(bad.errors[0].errors.join(' ')).toMatch(/سالب/);
    const frac = rows(
      `${HEADER}\nعباية,650,,عباية سوداء,محدودة,2.5,,,,منتج,نعم,`,
    );
    expect(frac.valid).toEqual([]);
    const empty = rows(
      `${HEADER}\nعباية,650,,عباية سوداء,محدودة,,,,,منتج,نعم,`,
    );
    expect(empty.valid[0].data).toMatchObject({
      quantityType: 'limited',
      stock: 0,
    });
    expect(empty.warnings[0].warnings.join(' ')).toMatch(/صفر/);
  });
  it('نوع كمية غريب خطأ صف عربي، والخدمة تُخزَّن مفتوحة دائمًا', () => {
    const bad = rows(`${HEADER}\nمنتج,10,,وصف المنتج,نص-نص,5,,,,منتج,نعم,`);
    expect(bad.valid).toEqual([]);
    expect(bad.errors[0].errors.join(' ')).toMatch(/نوع الكمية/);
    const svc = rows(`${HEADER}\nصيانة,100,,صيانة دورية,محدودة,5,,,,خدمة,نعم,`);
    expect(svc.valid[0].data.quantityType).toBe('open');
  });
  it('حدا الاسم/الوصف = حدا العمودين (255/2000)', () => {
    const okDesc = 'و'.repeat(PRODUCT_DESCRIPTION_MAX);
    const o = rows(`${HEADER}\nمنتج,10,,${okDesc},مفتوحة,,,,,منتج,نعم,`);
    expect(o.valid).toHaveLength(1);
    const longDesc = rows(
      `${HEADER}\nمنتج,10,,${'و'.repeat(PRODUCT_DESCRIPTION_MAX + 1)},مفتوحة,,,,,منتج,نعم,`,
    );
    expect(longDesc.valid).toEqual([]);
    expect(longDesc.errors[0].errors.join(' ')).toMatch(/الوصف طويل/);
    const longName = rows(
      `${HEADER}\n${'م'.repeat(PRODUCT_NAME_MAX + 1)},10,,وصف,مفتوحة,,,,,منتج,نعم,`,
    );
    expect(longName.valid).toEqual([]);
    expect(longName.errors[0].errors.join(' ')).toMatch(/اسم المنتج طويل/);
  });
});

describe('حدود الطول في إنشاء/تعديل المنتج الواحد', () => {
  const svc = new CatalogService(
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
    empty(),
  );
  it('اسم/وصف أطول من الحد = 400 عربي قبل أي DB', async () => {
    await expect(
      svc.createProduct('v', 'o', {
        nameAr: 'م'.repeat(PRODUCT_NAME_MAX + 1),
        categoryId: 'c',
        price: 10,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.updateProduct('11111111-1111-4111-8111-111111111111', 'o', {
        description: 'و'.repeat(PRODUCT_DESCRIPTION_MAX + 1),
      }),
    ).rejects.toThrow(/الوصف طويل/);
  });
});

describe('بيانات دفع المالك: لمن سيدفع فعلًا بس (تدقيق أمني 2026-12-12)', () => {
  type UserRow = {
    id: string;
    role: string;
    status: string;
    customRoleId?: string;
  };
  type RoleRow = { id: string; name: string; permissions: string[] };
  type PeopleInternals = {
    appConfig: {
      findOne: () => Promise<{
        value: {
          instapay: string;
          wallets: { vodafone: string };
        };
      }>;
    };
    ds: DataSource;
    vendors: {
      findOne: () => Promise<{ id: string; ownerId: string } | null>;
    };
    team: { find: () => Promise<never[]> };
    users: { findOne: () => Promise<UserRow> };
  };

  function makePeople(
    user: UserRow,
    roleRow?: RoleRow,
    vendorRow?: { id: string; ownerId: string },
  ): PeopleService {
    const ds = {
      getRepository: (entity: { name?: string }) => ({
        findOne: (): Promise<UserRow | RoleRow | null> => {
          const name = entity.name ?? '';
          if (name === 'User') return Promise.resolve(user);
          if (name === 'RoleEntity' || name === 'Role')
            return Promise.resolve(roleRow ?? null);
          return Promise.resolve(null);
        },
        find: (): Promise<never[]> => Promise.resolve([]),
        count: (): Promise<number> => Promise.resolve(0),
      }),
    } as unknown as DataSource;
    const appConfig = {
      findOne: (): Promise<{
        value: { instapay: string; wallets: { vodafone: string } };
      }> =>
        Promise.resolve({
          value: { instapay: 'owner@instapay', wallets: { vodafone: '0100' } },
        }),
    };
    const svc = Object.create(PeopleService.prototype) as PeopleInternals;
    svc.appConfig = appConfig;
    svc.ds = ds;
    svc.vendors = {
      findOne: (): Promise<{ id: string; ownerId: string } | null> =>
        Promise.resolve(vendorRow ?? null),
      find: (): Promise<Array<{ id: string; ownerId: string }>> =>
        Promise.resolve(vendorRow ? [vendorRow] : []),
    } as never;
    svc.team = { find: (): Promise<never[]> => Promise.resolve([]) };
    svc.users = { findOne: (): Promise<UserRow> => Promise.resolve(user) };
    return svc as unknown as PeopleService;
  }
  it('عميل مسجل عادي (ads.create عند الكل) لا يقرأ بيانات دفع المالك', async () => {
    const svc = makePeople({ id: 'u1', role: 'customer', status: 'active' });
    await expect(
      svc.getOwnerPaymentDetailsFor(authed('u1', 'customer')),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('صاحب نشاط يقرأ بيانات الدفع لدفع اشتراكه', async () => {
    const svc = makePeople(
      { id: 'u1', role: 'vendor', status: 'active' },
      undefined,
      { id: 'v1', ownerId: 'u1' },
    );
    const out = await svc.getOwnerPaymentDetailsFor(authed('u1', 'vendor'));
    expect(out.configured).toBe(true);
    expect(out.instapay).toBe('owner@instapay');
  });
  it('موظف بدور مخصص بلا subscriptions.view ولا ads.create يُحجب', async () => {
    const svc = makePeople(
      { id: 'u2', role: 'customer', status: 'active', customRoleId: 'r1' },
      { id: 'r1', name: 'role-support', permissions: ['tickets.view'] },
    );
    await expect(
      svc.getOwnerPaymentDetailsFor(authed('u2', 'customer')),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('واجهة: موظف المنتجات + بيانات دفع المالك في الإعلان', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  it('saveProduct يسمح لموظف مخوّل بصلاحية المنتج المناسبة، لا مالك-فقط', () => {
    expect(html).toContain(
      "isTeamEmployeeOf(b.id) && (editingProd ? teamCan('updateProducts') : teamCan('createProducts'))",
    );
    expect(html).not.toContain(
      'إدارة المنتجات وبيانات الدفع مقصورة على صاحب النشاط نفسه',
    );
  });
  it('صندوق بيانات دفع المالك في نماذج التاجر والعميل والمبوبة', () => {
    expect(html).toContain("ownerPayDetailsBoxHTML('ar')");
    expect(html).toContain("ownerPayDetailsBoxHTML('ca')");
    expect(html).toContain('ownerPayDetailsBoxHTML(pfx)');
    expect(html).toContain(
      'بيانات دفع مالك المنصة — حوّل قيمة الباقة هنا قبل الإرسال',
    );
    expect(html).toContain('مالك المنصة لم يسجّل بيانات دفعه بعد');
    expect(html).toContain("apiGet('/subscriptions/owner-payment-details')");
  });
  it('شرح Excel في الواجهة يذكر نوع الكمية والوصف', () => {
    expect(html).toContain('نوع الكمية: «محدودة»');
    expect(html).toContain('«مفتوحة» بلا حد');
  });
});
