// Ahmed 2026-12-15 — سهولة رفع المنتجات: إضافة سريعة (اسم+سعر+صورة
// اختيارية، الباقي بعدين)، مسودة بتتحفظ لوحدها تنجو من الريفريش/النت،
// نسخ منتج داخل نفس النشاط، Excel بتقرير لكل صف، توجيه العميل
// للمبوبة والتاجر لمنتجات نشاطه، وعزل صلاحيات الموظف لنشاطه بس.
// خدمة بمستودعات وهمية + فحص واجهة ثابت — بلا DB/HTTP.
import * as fs from 'fs';
import * as path from 'path';
import { CatalogService } from './catalog/catalog.module';
import {
  productContractError,
  isDefaultProductImage,
} from './product-contract';
import {
  PRODUCT_IMPORT_HEADERS,
  buildProductTemplateXlsx,
  parseProductImportFile,
  validateProductImport,
} from './catalog/product-excel';
import { User, Vendor, VendorTeamMember } from './entities';

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_VENDOR_ID = '33333333-3333-4333-8333-333333333333';
const PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const HEADER = PRODUCT_IMPORT_HEADERS.join(',');

function makeService(opts: { teamPerms?: string[] | null } = {}) {
  const saved: Array<Record<string, unknown>> = [];
  const auditRows: Array<Record<string, unknown>> = [];
  const vendor = {
    id: VENDOR_ID,
    ownerId: 'owner-1',
    categoryId: 'cat-1',
    status: 'approved',
  };
  const cat = {
    id: 'cat-1',
    slug: 'restaurants',
    nameAr: 'المطاعم والكافيهات',
  };
  const product = {
    id: PRODUCT_ID,
    vendorId: VENDOR_ID,
    categoryId: 'cat-1',
    nameAr: 'كفتة مشوية',
    description: '',
    price: 320,
    oldPrice: null,
    imageUrl: 'https://example.com/k.jpg',
    stock: 10,
    quantityType: 'limited',
    kind: 'product',
    isAvailable: true,
    sizes: null,
  };
  type UserRow = {
    id: string;
    role: string;
    status: string;
    customRoleId: null;
    scopeVendorId: null;
  };
  const usersById: Record<string, UserRow> = {
    'emp-1': {
      id: 'emp-1',
      role: 'customer',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
    'cust-1': {
      id: 'cust-1',
      role: 'customer',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
    'owner-1': {
      id: 'owner-1',
      role: 'vendor',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
  };
  const ds = {
    getRepository: (entity: unknown) => {
      if (entity === VendorTeamMember)
        return {
          findOne: ({
            where,
          }: {
            where: { id?: string; userId?: string; vendorId?: string };
          }) =>
            Promise.resolve(
              opts.teamPerms &&
                where.userId === 'emp-1' &&
                where.vendorId === VENDOR_ID
                ? {
                    userId: 'emp-1',
                    vendorId: VENDOR_ID,
                    status: 'active',
                    permissions: opts.teamPerms,
                  }
                : null,
            ),
          find: () =>
            Promise.resolve(
              opts.teamPerms
                ? [
                    {
                      userId: 'emp-1',
                      vendorId: VENDOR_ID,
                      status: 'active',
                      permissions: opts.teamPerms,
                    },
                  ]
                : [],
            ),
          count: () => Promise.resolve(opts.teamPerms ? 1 : 0),
        };
      if (entity === User)
        return {
          findOne: ({
            where,
          }: {
            where: { id?: string; userId?: string; vendorId?: string };
          }) => Promise.resolve(usersById[where.id ?? ''] ?? null),
          find: () => Promise.resolve(Object.values(usersById)),
          count: () => Promise.resolve(Object.keys(usersById).length),
        };
      if (entity === Vendor)
        return {
          findOne: ({
            where,
          }: {
            where: { id?: string; userId?: string; vendorId?: string };
          }) => Promise.resolve(where.id === vendor.id ? vendor : null),
          find: () => Promise.resolve([vendor]),
          count: () => Promise.resolve(1),
        };
      return {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      };
    },
    transaction: (cb: (mgr: unknown) => Promise<unknown>) =>
      Promise.resolve(
        cb({
          getRepository: () => ({
            create: (x: Record<string, unknown>) => x,
            save: (rows: Array<Record<string, unknown>>) => {
              const withIds = rows.map((r, i) => ({
                ...r,
                id: `imp-${saved.length + i}`,
              }));
              saved.push(...withIds);
              return Promise.resolve(withIds);
            },
          }),
        }),
      ),
  };
  const svc = new CatalogService(
    {} as never,
    {
      findOne: () => Promise.resolve(cat),
      find: () => Promise.resolve([cat]),
    } as never,
    {
      findOne: ({
        where,
      }: {
        where: { id?: string; userId?: string; vendorId?: string };
      }) => Promise.resolve(where.id === VENDOR_ID ? vendor : null),
    } as never,
    {
      findOne: ({
        where,
      }: {
        where: { id?: string; userId?: string; vendorId?: string };
      }) => Promise.resolve(where.id === PRODUCT_ID ? product : null),
      find: () => Promise.resolve([product]),
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => {
        saved.push(x);
        return Promise.resolve({ id: 'new-1', ...x });
      },
    } as never,
    {
      findOne: (o: { where?: { id?: string } }) =>
        Promise.resolve(usersById[o?.where?.id ?? ''] ?? null),
    } as never,
    {} as never,
    // writeAudit (coverage-api audit) runs on every create/copy:
    // the bare {} harness made all 4 success paths throw TypeError.
    {
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => {
        auditRows.push(x);
        return Promise.resolve(x);
      },
    } as never,
    {} as never,
    {} as never,
    {} as never,
    ds as never,
    { assertFirstSubscriptionPaid: () => Promise.resolve(undefined) } as never,
    {} as never,
    {} as never,
    { noteStockChange: () => Promise.resolve(undefined) } as never,
  );
  return { svc, saved, auditRows };
}

describe('إضافة سريعة — اسم+سعر بس إجباريان', () => {
  it('العقد: بلا وصف/صورة سليم؛ بلا اسم أو سعر>0 مرفوض عربي', () => {
    expect(productContractError({ nameAr: 'شاي', price: 20 })).toBeNull();
    expect(productContractError({ nameAr: '', price: 20 })).toMatch(
      /اسم المنتج إجباري/,
    );
    expect(productContractError({ nameAr: 'شاي', price: 0 })).toMatch(
      /أكبر من صفر/,
    );
  });
  it('إنشاء بلا وصف ولا صورة ولا مقاسات ينجح ويأخذ صورة افتراضية', async () => {
    const { svc, auditRows } = makeService();
    const out = await svc.createProduct(VENDOR_ID, 'owner-1', {
      nameAr: 'شاي ساخن',
      price: 20,
      categoryId: 'cat-1',
    });
    expect(out.description).toBe('');
    expect(isDefaultProductImage(out.imageUrl)).toBe(true);
    expect(auditRows).toMatchObject([
      {
        actorId: 'owner-1',
        action: 'product.created',
        resourceType: 'product',
        resourceId: 'new-1',
        resourceName: 'شاي ساخن',
      },
    ]);
  });
  it('موظف products.create في نشاطه يضيف سريعًا؛ عميل عادي 403', async () => {
    const emp = makeService({ teamPerms: ['products.create'] });
    const out = await emp.svc.createProduct(VENDOR_ID, 'emp-1', {
      nameAr: 'عصير',
      price: 50,
      categoryId: 'cat-1',
    });
    expect(out.nameAr).toBe('عصير');
    expect(emp.auditRows).toMatchObject([
      { actorId: 'emp-1', action: 'product.created' },
    ]);
    const cust = makeService();
    await expect(
      cust.svc.createProduct(VENDOR_ID, 'cust-1', {
        nameAr: 'عصير',
        price: 50,
        categoryId: 'cat-1',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(cust.auditRows).toEqual([]);
  });
});

describe('نسخ منتج — نفس النشاط بس وبنفس بوابات الإنشاء', () => {
  it('صاحب النشاط ينسخ: اسم + (نسخة) ونفس السعر والصورة', async () => {
    const { svc, saved, auditRows } = makeService();
    const out = await svc.copyProduct(VENDOR_ID, PRODUCT_ID, 'owner-1');
    expect(out.nameAr).toBe('كفتة مشوية (نسخة)');
    expect(Number(out.price)).toBe(320);
    expect(out.imageUrl).toBe('https://example.com/k.jpg');
    expect(saved).toHaveLength(1);
    expect(auditRows).toMatchObject([
      {
        actorId: 'owner-1',
        action: 'product.created',
        resourceName: 'كفتة مشوية (نسخة)',
      },
    ]);
  });
  it('موظف products.create ينسخ في نشاطه؛ بلا الصلاحية 403', async () => {
    const yes = makeService({ teamPerms: ['products.create'] });
    await expect(
      yes.svc.copyProduct(VENDOR_ID, PRODUCT_ID, 'emp-1'),
    ).resolves.toMatchObject({ nameAr: 'كفتة مشوية (نسخة)' });
    expect(yes.auditRows).toMatchObject([
      { actorId: 'emp-1', action: 'product.created' },
    ]);
    const no = makeService({ teamPerms: ['orders.view'] });
    await expect(
      no.svc.copyProduct(VENDOR_ID, PRODUCT_ID, 'emp-1'),
    ).rejects.toMatchObject({ status: 403 });
    expect(no.auditRows).toEqual([]);
  });
  it('عميل عادي لا ينسخ (403) ونسخ منتج نشاط تاني 404 بلا تسريب', async () => {
    const { svc, saved } = makeService();
    await expect(
      svc.copyProduct(VENDOR_ID, PRODUCT_ID, 'cust-1'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      svc.copyProduct(OTHER_VENDOR_ID, PRODUCT_ID, 'owner-1'),
    ).rejects.toMatchObject({ status: 404 });
    expect(saved).toEqual([]);
  });
});

describe('Excel — قالب + تقرير لكل صف بلا إفشال الدفعة', () => {
  it('القالب xlsx حقيقي والوصف بلا نجمة (اختياري)', () => {
    const buf = buildProductTemplateXlsx();
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    expect(PRODUCT_IMPORT_HEADERS).toContain('الوصف');
    expect(PRODUCT_IMPORT_HEADERS).not.toContain('الوصف *');
    expect(PRODUCT_IMPORT_HEADERS[0]).toContain('*');
    expect(PRODUCT_IMPORT_HEADERS[1]).toContain('*');
  });
  it('صفوف سليمة (منها بلا وصف) تدخل وفاسدة ترجع بأخطاء عربية لكل صف', () => {
    const csv = [
      HEADER,
      'شاي,20,,,محدودة,5,,,,,',
      ',30,,بلا اسم,محدودة,5,,,,,',
      'قهوة,مش رقم,,وصف,محدودة,5,,,,,',
      'عصير,50,,وصف,محدودة,5,,,,,',
    ].join('\n');
    const o = validateProductImport(
      parseProductImportFile(Buffer.from(csv), 'p.csv'),
      { categoryName: 'المطاعم والكافيهات', categorySlug: 'restaurants' },
    );
    expect(o.valid.map((v) => v.data.nameAr)).toEqual(['شاي', 'عصير']);
    expect(o.errors.map((e) => e.row)).toEqual([3, 4]);
    for (const e of o.errors) expect(e.errors.join(' ')).toMatch(/[؀-ۿ]/);
  });
});

describe('واجهة — خطوات سريعة/مسودة/صورة/نسخ/توجيه (فحص ثابت)', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  it('3 خطوات ظاهرة والباقي في «تفاصيل أكتر» مخفي افتراضيًا', () => {
    expect(html).toContain('إضافة سريعة في 3 خطوات');
    expect(html).toContain('1) اسم المنتج / الخدمة *');
    expect(html).toContain('2) السعر (ج.م) *');
    expect(html).toContain('3) صورة المنتج / الخدمة (اختياري)');
    expect(html).toContain('id="pf-more"');
    expect(html).toContain('تفاصيل أكتر (اختياري — تقدر تكمّلها بعدين)');
    expect(html).not.toContain('<textarea id="pf-desc" required');
    expect(html).not.toContain('<input id="pf-stock" required');
  });
  it('مسودة بتتحفظ لوحدها localStorage لكل حساب+نشاط، تُستعاد وتُمسح عند الحفظ/تبديل الحساب', () => {
    expect(html).toContain("'diarb-pf-draft-' + cid + '-' + VENDOR_BIZ");
    expect(html).toContain('function pfDraftSave()');
    expect(html).toContain('function pfDraftLoad()');
    expect(html).toContain('رجعنا مسودتك المحفوظة');
    expect(html).toContain('اتحفظت مسودتك لوحدها');
    expect(html).toContain("k.indexOf('diarb-pf-draft-' + cid + '-') === 0");
    expect(html).toContain("window.addEventListener('beforeunload'");
  });
  it('صورة: معاينة + ضغط لوحده + شريط تقدّم رفع + أخطاء عربية', () => {
    expect(html).toContain('اتضغطت الصورة لوحدها');
    expect(html).toContain('id="imgprog-');
    expect(html).toContain('xhr.upload.onprogress');
    expect(html).toContain('بنرفع الصورة… ');
    expect(html).toContain('الصورة كبيرة أوي (أكتر من 15 ميجا)');
    expect(html).toContain('الصورة دي تالفة أو مش مدعومة');
  });
  it('زر نسخ المنتج بصلاحية الإضافة ويمر على الخادم', () => {
    expect(html).toContain('نسخ المنتج');
    expect(html).toContain("'/products/' + pid + '/copy'");
    expect(html).toContain(
      "if(!teamCan('createProducts')){ teamDeny('نسخ المنتجات'); return; }",
    );
  });
  it('توجيه البيع: عميل للمبوبة وتاجر/موظف لمنتجات نشاطه', () => {
    expect(html).toContain('function goSell()');
    expect(html).toContain("goCat('classified')");
    expect(html).toContain("vendorTab = 'products'");
    expect(html).toContain('انشر إعلان في الإعلانات المبوبة');
    expect(html).toContain('أضف منتج لنشاطي');
  });
  it('i18n: مفاتيح إنجليزية للسلاسل الجديدة (تبديل في نفس الشاشة)', () => {
    expect(html).toContain("'نسخ المنتج':'Copy product'");
    expect(html).toContain("'أضف منتج لنشاطي':'Add a product to my business'");
    expect(html).toContain(
      "'تفاصيل أكتر (اختياري — تقدر تكمّلها بعدين)':'More details (optional — finish later)'",
    );
  });
});
