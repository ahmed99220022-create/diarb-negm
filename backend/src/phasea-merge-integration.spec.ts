// تكامل دمج المرحلة أ (2026-12-10): عقد Excel مع الكمية/الوصف،
// حدود طول موحدة، بيانات دفع المالك للمعلن، وحارس موظف المنتجات
// في الواجهة. وحدة/مصدر — سباق آخر قطعة على PG حقيقي في e2e.
import * as fs from 'fs';
import * as path from 'path';
import {
  parseProductImportFile, validateProductImport, PRODUCT_IMPORT_HEADERS,
} from './catalog/product-excel';
import { CatalogService } from './catalog/catalog.module';
import { PeopleService } from './people/people.module';
import {
  PRODUCT_NAME_MAX, PRODUCT_DESCRIPTION_MAX,
} from './product-quantity';

const CTX = { categoryName: 'مطاعم', categorySlug: 'restaurants' };
const HEADER = PRODUCT_IMPORT_HEADERS.join(',');
const rows = (csv: string) => validateProductImport(
  parseProductImportFile(Buffer.from(csv), 'p.csv'), CTX);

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
    const bad = rows(`${HEADER}\nعباية,650,,عباية سوداء,محدودة,-3,,,,منتج,نعم,`);
    expect(bad.valid).toEqual([]);
    expect(bad.errors[0].errors.join(' ')).toMatch(/سالب/);
    const frac = rows(`${HEADER}\nعباية,650,,عباية سوداء,محدودة,2.5,,,,منتج,نعم,`);
    expect(frac.valid).toEqual([]);
    const empty = rows(`${HEADER}\nعباية,650,,عباية سوداء,محدودة,,,,,منتج,نعم,`);
    expect(empty.valid[0].data).toMatchObject({ quantityType: 'limited', stock: 0 });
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
      `${HEADER}\nمنتج,10,,${'و'.repeat(PRODUCT_DESCRIPTION_MAX + 1)},مفتوحة,,,,,منتج,نعم,`);
    expect(longDesc.valid).toEqual([]);
    expect(longDesc.errors[0].errors.join(' ')).toMatch(/الوصف طويل/);
    const longName = rows(
      `${HEADER}\n${'م'.repeat(PRODUCT_NAME_MAX + 1)},10,,وصف,مفتوحة,,,,,منتج,نعم,`);
    expect(longName.valid).toEqual([]);
    expect(longName.errors[0].errors.join(' ')).toMatch(/اسم المنتج طويل/);
  });
});

describe('حدود الطول في إنشاء/تعديل المنتج الواحد', () => {
  const svc = new CatalogService(
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any,
  );
  it('اسم/وصف أطول من الحد = 400 عربي قبل أي DB', async () => {
    await expect(svc.createProduct('v', 'o', {
      nameAr: 'م'.repeat(PRODUCT_NAME_MAX + 1), categoryId: 'c', price: 10,
    } as any)).rejects.toMatchObject({ status: 400 });
    await expect(svc.updateProduct(
      '11111111-1111-4111-8111-111111111111', 'o',
      { description: 'و'.repeat(PRODUCT_DESCRIPTION_MAX + 1) } as any,
    )).rejects.toThrow(/الوصف طويل/);
  });
});

describe('بيانات دفع المالك: لمن سيدفع فعلًا بس (تدقيق أمني 2026-12-12)', () => {
  function makePeople(user: any, roleRow?: any) {
    const ds: any = {
      getRepository: (entity: any) => ({
        findOne: async (opts: any) => {
          const name = entity?.name ?? '';
          if (name === 'User') return user;
          if (name === 'RoleEntity' || name === 'Role') return roleRow ?? null;
          return null;
        },
        find: async () => [],
        count: async () => 0,
      }),
    };
    const appConfig: any = {
      findOne: async () => ({
        value: { instapay: 'owner@instapay', wallets: { vodafone: '0100' } },
      }),
    };
    // PeopleService بترتيب وسائط طويل — نملأ الوهمي ونحقن appConfig/ds
    // بمواضعهما المعروفة من تعريف المنشئ (appConfig=12، ds=قبل push).
    const args: any[] = Array.from({ length: 24 }, () => ({}));
    const svc: any = Object.create(PeopleService.prototype);
    svc.appConfig = appConfig;
    svc.ds = ds;
    svc.vendors = { findOne: async () => null };
    svc.team = { find: async () => [] };
    svc.users = { findOne: async () => user };
    void args;
    return svc as PeopleService;
  }
  it('عميل مسجل عادي (ads.create عند الكل) لا يقرأ بيانات دفع المالك', async () => {
    const svc = makePeople({ id: 'u1', role: 'customer', status: 'active' });
    await expect(svc.getOwnerPaymentDetailsFor(
      { id: 'u1', role: 'customer' } as any,
    )).rejects.toMatchObject({ status: 403 });
  });
  it('صاحب نشاط يقرأ بيانات الدفع لدفع اشتراكه', async () => {
    const svc: any = makePeople({ id: 'u1', role: 'vendor', status: 'active' });
    svc.vendors = { findOne: async () => ({ id: 'v1', ownerId: 'u1' }) };
    const out = await svc.getOwnerPaymentDetailsFor(
      { id: 'u1', role: 'vendor' } as any);
    expect(out.configured).toBe(true);
    expect(out.instapay).toBe('owner@instapay');
  });
  it('موظف بدور مخصص بلا subscriptions.view ولا ads.create يُحجب', async () => {
    const svc = makePeople(
      { id: 'u2', role: 'customer', status: 'active', customRoleId: 'r1' },
      { id: 'r1', name: 'role-support', permissions: ['tickets.view'] },
    );
    await expect(svc.getOwnerPaymentDetailsFor(
      { id: 'u2', role: 'customer' } as any,
    )).rejects.toMatchObject({ status: 403 });
  });
});

describe('واجهة: موظف المنتجات + بيانات دفع المالك في الإعلان', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');
  it('saveProduct يسمح لموظف مخوّل بصلاحية المنتج المناسبة، لا مالك-فقط', () => {
    expect(html).toContain("isTeamEmployeeOf(b.id) && (editingProd ? teamCan('updateProducts') : teamCan('createProducts'))");
    expect(html).not.toContain(
      'إدارة المنتجات وبيانات الدفع مقصورة على صاحب النشاط نفسه');
  });
  it('صندوق بيانات دفع المالك في نماذج التاجر والعميل والمبوبة', () => {
    expect(html).toContain("ownerPayDetailsBoxHTML('ar')");
    expect(html).toContain("ownerPayDetailsBoxHTML('ca')");
    expect(html).toContain('ownerPayDetailsBoxHTML(pfx)');
    expect(html).toContain('بيانات دفع مالك المنصة — حوّل قيمة الباقة هنا قبل الإرسال');
    expect(html).toContain('مالك المنصة لم يسجّل بيانات دفعه بعد');
    expect(html).toContain("apiGet('/subscriptions/owner-payment-details')");
  });
  it('شرح Excel في الواجهة يذكر نوع الكمية والوصف', () => {
    expect(html).toContain('نوع الكمية: «محدودة»');
    expect(html).toContain('«مفتوحة» بلا حد');
  });
});
