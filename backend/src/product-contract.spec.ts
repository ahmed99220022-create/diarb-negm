// عقد المنتج والصورة (جولة ١ F1 — R1-D001 + R1-D402 + GAP-UI):
// سعر>0 ووصف إجباري في يدوي/تعديل/Excel وللتاجر والموظف المخول
// والمالك؛ oldPrice>السعر؛ صورة اختيارية مع افتراضي داخلي مناسب؛
// javascript:/data: مرفوضة؛ دفعات متكررة مسموحة والتكرار داخل
// الملف بس؛ قديم ناقص يبقى ظاهرًا وتعديله يلزم الإكمال.
// خدمة بمستودعات وهمية + وحدة نقية + فحص واجهة ثابت — بلا DB/HTTP.
import * as fs from 'fs';
import * as path from 'path';
import { CatalogService, type ProductDto } from './catalog/catalog.module';
import {
  productContractError,
  defaultProductImage,
  presentProductImage,
  isDefaultProductImage,
  isSafeProductImageUrl,
} from './product-contract';
import { PRODUCT_IMPORT_HEADERS } from './catalog/product-excel';
import {
  AppConfig,
  AuditLog,
  User,
  Vendor,
  VendorTeamMember,
} from './entities';

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const HEADER = PRODUCT_IMPORT_HEADERS.join(',');

type VendorRow = {
  id: string;
  ownerId: string;
  categoryId: string;
  status: string;
};
type ProductRow = {
  id: string;
  vendorId: string;
  categoryId: string;
  nameAr: string;
  description: string | null;
  price: number;
  oldPrice: number | null;
  imageUrl: string | null;
  stock: number;
  quantityType: string;
  kind: string;
  isAvailable: boolean;
  sizes: string[] | null;
};
function makeService(
  opts: {
    teamPerms?: string[] | null;
    product?: ProductRow;
    vendor?: VendorRow;
  } = {},
) {
  const saved: Array<Record<string, unknown> & { imageUrl?: string }> = [];
  const vendor = opts.vendor ?? {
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
  const product = opts.product ?? {
    id: PRODUCT_ID,
    vendorId: VENDOR_ID,
    categoryId: 'cat-1',
    nameAr: 'كفتة مشوية',
    description: 'كفتة على الفحم',
    price: 320,
    oldPrice: null,
    imageUrl: 'https://example.com/k.jpg',
    stock: 10,
    quantityType: 'limited',
    kind: 'product',
    isAvailable: true,
    sizes: null,
  };
  // Phase1A.2: teamHasProductPerm falls through to
  // scopedStaffMayAccessVendor -> effectivePermissions(ds, emp) when the
  // team row lacks the perm, so the fake ds answers per entity like the
  // real DataSource. emp-1 is an active plain customer: no custom role,
  // no scopeVendorId, no Employee row, owns no vendor, not a courier —
  // so no scoped grant exists and the 403 stands. owner-1 owns the
  // fixture vendor (count below is computed from that row, not fixed).
  type UserRow = {
    id: string;
    role: string;
    status: string;
    customRoleId: string | null;
    scopeVendorId: string | null;
  };
  const usersById: Record<string, UserRow> = {
    'emp-1': {
      id: 'emp-1',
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
    'admin-1': {
      id: 'admin-1',
      role: 'admin',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
  };
  const configRows = new Map<string, Record<string, unknown>>();
  const appConfigRepo = {
    findOne: ({ where }: { where: { key: string } }) =>
      Promise.resolve(configRows.get(where.key) ?? null),
    create: (x: Record<string, unknown>) => x,
    save: (x: Record<string, unknown>) => {
      configRows.set(String(x.key), x);
      return Promise.resolve(x);
    },
  };
  const ds = {
    query: (sql: string) =>
      Promise.resolve(
        sql.includes('AS av') ? [{ av: 1, sv: 0, ac: 0, sc: 0 }] : [],
      ),
    getRepository: (entity: unknown) => {
      if (entity === AppConfig) return appConfigRepo;
      if (entity === VendorTeamMember)
        return {
          findOne: ({
            where,
          }: {
            where: { userId?: string; vendorId?: string };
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
                    permissionWindows: [],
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
                      permissionWindows: [],
                    },
                  ]
                : [],
            ),
          count: () => Promise.resolve(opts.teamPerms ? 1 : 0),
        };
      if (entity === User)
        return {
          findOne: ({ where }: { where: { id: string } }) =>
            Promise.resolve(usersById[where.id] ?? null),
          find: () => Promise.resolve(Object.values(usersById)),
          count: () => Promise.resolve(Object.keys(usersById).length),
        };
      if (entity === Vendor)
        return {
          findOne: ({ where }: { where: { id: string } }) =>
            Promise.resolve(where.id === vendor.id ? vendor : null),
          find: () => Promise.resolve([vendor]),
          count: ({
            where,
          }: { where?: { ownerId?: string; status?: string } } = {}) =>
            Promise.resolve(
              (!where?.ownerId || where.ownerId === vendor.ownerId) &&
                (!where?.status || where.status === vendor.status)
                ? 1
                : 0,
            ),
        };
      // Employee / Courier / RoleEntity / anything else: no rows here.
      return {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      };
    },
    transaction: (
      cb: (tx: {
        getRepository: () => {
          create: (x: Record<string, unknown>) => Record<string, unknown>;
          save: (
            rows: Array<Record<string, unknown>>,
          ) => Promise<Array<Record<string, unknown>>>;
        };
      }) => Promise<unknown>,
    ) =>
      Promise.resolve(
        cb({
          query: () => Promise.resolve([]),
          // updateProduct locks via tx.findOne/tx.save (fake gap
          // that failed 3 tests on the snapshot)
          findOne: (_e: unknown, o: { where?: { id?: string } }) =>
            Promise.resolve(o?.where?.id === product.id ? product : null),
          save: (x: Record<string, unknown>) => {
            Object.assign(product, x);
            return Promise.resolve(product);
          },
          getRepository: (entity?: unknown) =>
            entity === AppConfig
              ? appConfigRepo
              : entity === AuditLog
                ? {
                    // Union: product.imported audit inside the tx.
                    create: (x: Record<string, unknown>) => x,
                    save: (x: Record<string, unknown>) => Promise.resolve(x),
                  }
                : {
                    create: (x: Record<string, unknown>) => x,
                    save: (rows: Array<Record<string, unknown>>) => {
                      const withIds = rows.map((r, i) => ({
                        ...r,
                        id: `33333333-3333-4333-8333-${String(saved.length + i).padStart(12, '0')}`,
                      }));
                      saved.push(...withIds);
                      return Promise.resolve(withIds);
                    },
                  },
        } as never),
      ),
  };
  const svc = new CatalogService(
    {} as never,
    {
      findOne: () => Promise.resolve(cat),
      find: () => Promise.resolve([cat]),
    } as never,
    { findOne: () => Promise.resolve(vendor) } as never,
    {
      findOne: () => Promise.resolve(product),
      find: () => Promise.resolve([product]),
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown> & { imageUrl?: string }) => {
        saved.push(x);
        return Promise.resolve({ id: PRODUCT_ID, ...x });
      },
    } as never,
    {
      findOne: (o: { where?: { id?: string } }) =>
        Promise.resolve(
          o?.where?.id === 'admin-1' ? { id: 'admin-1', role: 'admin' } : null,
        ),
    } as never,
    {} as never,
    // audit repo (writeAudit on create/import — fake was {} and
    // 10 tests failed on the snapshot before notify7)
    {
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => Promise.resolve(x),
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
  return { svc, saved, product };
}

const GOOD: ProductDto = {
  nameAr: 'كفتة مشوية',
  description: 'كفتة بلدي على الفحم',
  categoryId: 'cat-1',
  price: 320,
  stock: 10,
};
const FILE = (csv: string) => ({
  buffer: Buffer.from(csv),
  originalname: 'p.csv',
  size: Buffer.byteLength(csv),
});

describe('وحدة العقد النقية', () => {
  it('سعر صفر/سالب/غير رقم ووصف فارغ وoldPrice وهمي — رسائل عربية', () => {
    for (const price of [0, -5, NaN, undefined, 'abc']) {
      expect(productContractError({ ...GOOD, price })).toMatch(/أكبر من صفر/);
    }
    expect(productContractError({ ...GOOD, price: 0.001 })).toMatch(
      /أكبر من صفر/,
    );
    // Ahmed 2026-12-15 إضافة سريعة: الوصف اختياري (اسم+سعر بس إجباريان)
    expect(productContractError({ ...GOOD, description: '  ' })).toBeNull();
    expect(
      productContractError({ ...GOOD, description: undefined }),
    ).toBeNull();
    expect(productContractError({ ...GOOD, description: 5 })).toMatch(
      /لازم يكون نصًا/,
    );
    expect(productContractError({ ...GOOD, oldPrice: 320 })).toMatch(
      /قبل الخصم/,
    );
    expect(productContractError({ ...GOOD, oldPrice: 100 })).toMatch(
      /قبل الخصم/,
    );
    expect(productContractError({ ...GOOD, oldPrice: 380 })).toBeNull();
    expect(productContractError({ ...GOOD, oldPrice: null })).toBeNull();
    expect(productContractError(GOOD)).toBeNull();
  });
  it('imageUrl غير http(s) مرفوضة؛ الفارغة والافتراضية سليمة', () => {
    for (const imageUrl of [
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      '//evil.example/x.jpg',
      '/relative.jpg',
      'ftp://x/y.jpg',
      'https://',
    ]) {
      expect(productContractError({ ...GOOD, imageUrl })).toMatch(
        /رابط الصورة/,
      );
      expect(isSafeProductImageUrl(imageUrl)).toBe(false);
    }
    expect(productContractError({ ...GOOD, imageUrl: '' })).toBeNull();
    expect(
      productContractError({ ...GOOD, imageUrl: 'https://example.com/a.jpg' }),
    ).toBeNull();
    expect(
      productContractError({
        ...GOOD,
        imageUrl: defaultProductImage({ nameAr: 'كفتة' }),
      }),
    ).toBeNull();
  });
  it('الافتراضي مناسب للوصف/القسم/النوع وبلا رابط خارجي', () => {
    const food = defaultProductImage({
      nameAr: 'كفتة',
      description: 'على الفحم',
      categorySlug: 'restaurants',
    });
    expect(isDefaultProductImage(food)).toBe(true);
    expect(food).not.toMatch(/https?:\/\//);
    expect(decodeURIComponent(food)).toContain('كفتة');
    const svc = defaultProductImage({ nameAr: 'تنظيف', kind: 'service' });
    expect(decodeURIComponent(svc)).toContain('خدمات منزلية');
    const pharm = defaultProductImage({
      nameAr: 'فيتامين',
      description: 'دواء',
      categorySlug: 'pharmacies',
      categoryName: 'الصيدليات',
    });
    expect(decodeURIComponent(pharm)).toContain('الصيدليات');
  });
  it('عرض القديم: بلا صورة أو javascript: مخزنة → افتراضي؛ صاحب الصورة يحتفظ بها', () => {
    expect(
      isDefaultProductImage(
        presentProductImage({
          nameAr: 'قديم',
          description: null,
          imageUrl: null,
        }),
      ),
    ).toBe(true);
    expect(
      isDefaultProductImage(
        presentProductImage({
          nameAr: 'قديم',
          imageUrl: 'javascript:alert(1)',
        }),
      ),
    ).toBe(true);
    expect(
      presentProductImage({
        nameAr: 'جديد',
        imageUrl: 'https://example.com/a.jpg',
      }),
    ).toBe('https://example.com/a.jpg');
  });
});

describe('إنشاء يدوي — تاجر/موظف/مالك/خدمة', () => {
  it('بلا صورة يُقبل ويأخذ افتراضيًا؛ بصورة يحتفظ بها', async () => {
    const a = makeService();
    const noImg = await a.svc.createProduct(VENDOR_ID, 'owner-1', { ...GOOD });
    expect(isDefaultProductImage(noImg.imageUrl)).toBe(true);
    const b = makeService();
    const withImg = await b.svc.createProduct(VENDOR_ID, 'owner-1', {
      ...GOOD,
      imageUrl: 'https://example.com/k.jpg',
    });
    expect(withImg.imageUrl).toBe('https://example.com/k.jpg');
  });
  it('سعر صفر/سالب وoldPrice أصغر وjavascript: — 400 عربي ولا حفظ (الوصف الفارغ سليم)', async () => {
    for (const dto of [
      { ...GOOD, price: 0 },
      { ...GOOD, price: -5 },
      { ...GOOD, oldPrice: 50 },
      { ...GOOD, imageUrl: 'javascript:alert(1)' },
      { ...GOOD, imageUrl: 'data:image/png;base64,AAAA' },
      { ...GOOD, kind: 'service', price: 0 },
    ] as ProductDto[]) {
      const { svc, saved } = makeService();
      await expect(
        svc.createProduct(VENDOR_ID, 'owner-1', dto),
      ).rejects.toMatchObject({ status: 400 });
      expect(saved).toEqual([]);
    }
  });
  it('موظف products.create وحدها ينشئ (وبلا صورة)؛ بلا صلاحية 403', async () => {
    const yes = makeService({ teamPerms: ['products.create'] });
    const out = await yes.svc.createProduct(VENDOR_ID, 'emp-1', {
      ...GOOD,
    });
    expect(isDefaultProductImage(out.imageUrl)).toBe(true);
    const no = makeService({ teamPerms: ['orders.view'] });
    await expect(
      no.svc.createProduct(VENDOR_ID, 'emp-1', { ...GOOD }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('المالك ينشئ لصالح التاجر بنفس العقد', async () => {
    const { svc } = makeService();
    await expect(
      svc.createProduct(VENDOR_ID, 'admin-1', { ...GOOD, price: 0 }, true),
    ).rejects.toMatchObject({ status: 400 });
    const out = await svc.createProduct(
      VENDOR_ID,
      'admin-1',
      { ...GOOD },
      true,
    );
    expect(isDefaultProductImage(out.imageUrl)).toBe(true);
  });
});

describe('تعديل — لا تفريغ، وقديم ناقص يلزم إكماله', () => {
  it('سعر صفر/سالب أو oldPrice وهمي أو صورة خطرة — 400 (تفريغ الوصف مسموح)', async () => {
    for (const dto of [
      { price: 0 },
      { price: -1 },
      { oldPrice: 100 },
      { imageUrl: 'javascript:alert(1)' },
    ]) {
      const { svc } = makeService();
      await expect(
        svc.updateProduct(PRODUCT_ID, 'owner-1', dto),
      ).rejects.toMatchObject({ status: 400 });
    }
  });
  it('قديم بلا وصف وبسعر صفر: يبقى ظاهرًا بالقراءة، وتعديله الناقص مرفوض والمكمّل ينجح', async () => {
    const legacy = {
      id: PRODUCT_ID,
      vendorId: VENDOR_ID,
      categoryId: 'cat-1',
      nameAr: 'منتج قديم',
      description: null,
      price: 0,
      oldPrice: null,
      imageUrl: null,
      stock: 5,
      quantityType: 'limited',
      kind: 'product',
      isAvailable: true,
      sizes: null,
    };
    const { svc, product } = makeService({ product: { ...legacy } });
    const listed = await svc.listVendorProducts(VENDOR_ID);
    expect(listed).toHaveLength(1);
    // perf-pagination-dto: الافتراضي لا يسافر في القائمة —
    // imageUrl=null + imageIsDefault والواجهة تبني افتراضيها المحلي.
    expect(listed[0].imageUrl).toBeNull();
    expect(listed[0].imageIsDefault).toBe(true);
    // تعديل جزئي لا يكمل الناقص (إيقاف فقط) مرفوض عربيًا
    await expect(
      svc.updateProduct(PRODUCT_ID, 'owner-1', { isAvailable: false }),
    ).rejects.toThrow(/أكبر من صفر/);
    await expect(
      svc.updateProduct(PRODUCT_ID, 'owner-1', {
        description: 'وصف مكمّل',
      }),
    ).rejects.toThrow(/أكبر من صفر/);
    const done = await svc.updateProduct(PRODUCT_ID, 'owner-1', {
      description: 'وصف مكمّل',
      price: 90,
    });
    expect(done.description).toBe('وصف مكمّل');
    expect(Number(done.price)).toBe(90);
    expect(isDefaultProductImage(done.imageUrl)).toBe(true);
    expect(product.nameAr).toBe('منتج قديم');
  });
  it('حذف الصورة في التعديل = افتراضي؛ عدم مسّها يحتفظ بها؛ موظف update وحدها يعدّل', async () => {
    const a = makeService();
    const cleared = await a.svc.updateProduct(PRODUCT_ID, 'owner-1', {
      imageUrl: '',
    });
    expect(isDefaultProductImage(cleared.imageUrl)).toBe(true);
    const b = makeService({ teamPerms: ['products.update'] });
    const kept = await b.svc.updateProduct(PRODUCT_ID, 'emp-1', {
      price: 300,
    });
    expect(kept.imageUrl).toBe('https://example.com/k.jpg');
    const c = makeService({ teamPerms: ['products.create'] });
    await expect(
      c.svc.updateProduct(PRODUCT_ID, 'emp-1', { price: 300 }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

let pcIdemSeq = 0;
async function pcConfirm(
  svc: CatalogService,
  ownerId: string,
  file: { buffer: Buffer; originalname: string; size: number },
) {
  const preview = await svc.previewImportProducts(VENDOR_ID, ownerId, file);
  return {
    fingerprint: preview.fingerprint,
    idempotencyKey: `pc-idem-${++pcIdemSeq}`,
  };
}
/** importProducts return is a union with the stored replay record,
 *  so errors is error-typed here; narrow at runtime, no blind cast. */
function importErrorText(out: unknown): string {
  const errors =
    out && typeof out === 'object' && 'errors' in out ? out.errors : null;
  if (!Array.isArray(errors)) return '';
  return errors
    .flatMap((e: unknown): string[] =>
      e && typeof e === 'object' && 'errors' in e && Array.isArray(e.errors)
        ? e.errors.filter((x: unknown): x is string => typeof x === 'string')
        : [],
    )
    .join(' ');
}
describe('Excel — دفعات وصورة ووصف', () => {
  const csv = `${HEADER}\nكفتة,320,,كفتة على الفحم,محدودة,25,كيلو,,,منتج,نعم,\nعصير,30,,عصير قصب طازج,مفتوحة,,لتر,https://example.com/j.jpg,,منتج,نعم,`;
  it('دفعتا Excel بالاسم نفسه تدخلان؛ بلا صورة افتراضي وبصورة يحتفظ', async () => {
    const { svc, saved } = makeService();
    const first = await svc.importProducts(
      VENDOR_ID,
      'owner-1',
      FILE(csv),
      false,
      false,
      await pcConfirm(svc, 'owner-1', FILE(csv)),
    );
    const second = await svc.importProducts(
      VENDOR_ID,
      'owner-1',
      FILE(csv),
      false,
      false,
      await pcConfirm(svc, 'owner-1', FILE(csv)),
    );
    expect(first.createdCount).toBe(2);
    expect(second.createdCount).toBe(2);
    expect(saved).toHaveLength(4);
    expect(isDefaultProductImage(saved[0].imageUrl)).toBe(true);
    expect(saved[1].imageUrl).toBe('https://example.com/j.jpg');
  });
  it('مكرر داخل نفس الملف يُرفض وحده؛ موظف create يستورد وبلا صلاحية 403', async () => {
    const dup = `${HEADER}\nكفتة,320,,وصف أول,محدودة,5,,,,منتج,نعم,\nكفته,330,,وصف تاني,محدودة,5,,,,منتج,نعم,`;
    const emp = makeService({ teamPerms: ['products.create'] });
    const out = await emp.svc.importProducts(
      VENDOR_ID,
      'emp-1',
      FILE(dup),
      false,
      false,
      await pcConfirm(emp.svc, 'emp-1', FILE(dup)),
    );
    expect(out.createdCount).toBe(1);
    expect(out.failedCount).toBe(1);
    expect(importErrorText(out)).toMatch(/مكرر في الملف نفسه/);
    const no = makeService({ teamPerms: [] });
    await expect(
      no.svc.importProducts(VENDOR_ID, 'emp-1', FILE(csv), false),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('واجهة GAP-UI والعقد (فحص ثابت)', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  it('صلاحيات منتج منفصلة: create وحدها تفتح النموذج وExcel', () => {
    expect(html).toContain("createProducts: ['products.create']");
    expect(html).toContain("updateProducts: ['products.update']");
    expect(html).toContain("deleteProducts: ['products.delete']");
    expect(html).toContain('teamCanAnyProduct()');
    expect(html).toContain(
      "editingProd ? !teamCan('updateProducts') : !teamCan('createProducts')",
    );
    expect(html).toContain(
      "if(!teamCan('deleteProducts')){ teamDeny('مسح المنتجات'); return; }",
    );
    expect(html).toContain(
      "if(!teamCan('createProducts')){ teamDeny('استيراد المنتجات من Excel'); return null; }",
    );
    expect(html).not.toContain("teamCan('manageProducts')");
  });
  it('وصف اختياري (إضافة سريعة) وصورة افتراضية في النماذج والعرض', () => {
    expect(html).toContain(
      'وصف المنتج (اختياري — يظهر للعميل وتقدر تكمّله بعدين)',
    );
    expect(html).not.toContain('وصف المنتج إجباري — اكتب وصفًا يظهر للعميل.');
    expect(html).toContain('function defaultProductImg(p)');
    expect(html).toContain('هنحط افتراضية مناسبة');
    expect(html).not.toContain('pf-import-dup');
  });
});

describe('R3-D302 — http مرفوض في كل مسارات الصورة، والقديم لا ينكسر', () => {
  it('العقد النقي: http/HTTP مرفوضان، https وHTTPS مقبولان', () => {
    for (const imageUrl of [
      'http://example.com/x.jpg',
      'HTTP://example.com/x.jpg',
    ]) {
      expect(productContractError({ ...GOOD, imageUrl })).toMatch(
        /يبدأ بـ https:\/\//,
      );
      expect(isSafeProductImageUrl(imageUrl)).toBe(false);
    }
    expect(
      productContractError({ ...GOOD, imageUrl: 'HTTPS://example.com/x.jpg' }),
    ).toBeNull();
    expect(isSafeProductImageUrl('https://example.com/x.jpg')).toBe(true);
  });
  it('إنشاء يدوي (تاجر وموظف) وتعديل بـ http — 400 عربي ولا حفظ', async () => {
    const owner = makeService();
    await expect(
      owner.svc.createProduct(VENDOR_ID, 'owner-1', {
        ...GOOD,
        imageUrl: 'http://example.com/x.jpg',
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(owner.saved).toEqual([]);
    const emp = makeService({ teamPerms: ['products.create'] });
    await expect(
      emp.svc.createProduct(VENDOR_ID, 'emp-1', {
        ...GOOD,
        imageUrl: 'http://example.com/x.jpg',
      }),
    ).rejects.toThrow(/يبدأ بـ https:\/\//);
    expect(emp.saved).toEqual([]);
    const upd = makeService();
    await expect(
      upd.svc.updateProduct(PRODUCT_ID, 'owner-1', {
        imageUrl: 'http://example.com/edit.jpg',
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(upd.product.imageUrl).toBe('https://example.com/k.jpg');
  });
  it('Excel: صف http يفشل وحده بسبب https والصف https يدخل بصورته', async () => {
    const csv = `${HEADER}\nكفتة,320,,كفتة على الفحم,محدودة,25,كيلو,http://example.com/x.jpg,,منتج,نعم,\nعصير,30,,عصير قصب,مفتوحة,,لتر,https://example.com/j.jpg,,منتج,نعم,`;
    const { svc, saved } = makeService();
    const out = await svc.importProducts(
      VENDOR_ID,
      'owner-1',
      FILE(csv),
      false,
      false,
      await pcConfirm(svc, 'owner-1', FILE(csv)),
    );
    expect(out.createdCount).toBe(1);
    expect(out.failedCount).toBe(1);
    expect(importErrorText(out)).toMatch(/يبدأ بـ https:\/\//);
    expect(saved).toHaveLength(1);
    expect(saved[0].imageUrl).toBe('https://example.com/j.jpg');
  });
  it('قديم بصورة http مخزنة: العرض افتراضي، والتعديل بلا مسّ الصورة ينجح ويستبدلها', async () => {
    expect(
      isDefaultProductImage(
        presentProductImage({
          nameAr: 'قديم',
          imageUrl: 'http://example.com/old.jpg',
        }),
      ),
    ).toBe(true);
    const legacy = {
      id: PRODUCT_ID,
      vendorId: VENDOR_ID,
      categoryId: 'cat-1',
      nameAr: 'منتج قديم',
      description: 'وصف قديم',
      price: 100,
      oldPrice: null,
      imageUrl: 'http://example.com/old.jpg',
      stock: 5,
      quantityType: 'limited',
      kind: 'product',
      isAvailable: true,
      sizes: null,
    };
    const { svc } = makeService({ product: { ...legacy } });
    const listed = await svc.listVendorProducts(VENDOR_ID);
    // perf-pagination-dto: الافتراضي لا يسافر في القائمة —
    // imageUrl=null + imageIsDefault والواجهة تبني افتراضيها المحلي.
    expect(listed[0].imageUrl).toBeNull();
    expect(listed[0].imageIsDefault).toBe(true);
    const done = await svc.updateProduct(PRODUCT_ID, 'owner-1', {
      price: 110,
    });
    expect(Number(done.price)).toBe(110);
    expect(isDefaultProductImage(done.imageUrl)).toBe(true);
  });
});

describe('R1 team7 — حدود المقاسات/الوحدة يدويًا زي Excel', () => {
  it('مقاسات أطول من 255 أو وحدة مجهولة — رفض عربي في الإنشاء والتعديل ولا حفظ', async () => {
    const hugeSizes = Array.from({ length: 200 }, (_, i) => `S${i}`);
    const a = makeService();
    await expect(
      a.svc.createProduct(VENDOR_ID, 'owner-1', {
        ...GOOD,
        sizes: hugeSizes,
      }),
    ).rejects.toThrow(/المقاسات (طويلة|كتيرة) أوي/);
    await expect(
      a.svc.createProduct(VENDOR_ID, 'owner-1', {
        ...GOOD,
        unit: 'parsec',
      }),
    ).rejects.toThrow(/وحدة البيع مش معروفة/);
    expect(a.saved).toHaveLength(0);
    const b = makeService();
    await expect(
      b.svc.updateProduct(PRODUCT_ID, 'owner-1', { sizes: hugeSizes }),
    ).rejects.toThrow(/المقاسات (طويلة|كتيرة) أوي/);
    await expect(
      b.svc.updateProduct(PRODUCT_ID, 'owner-1', { unit: 'parsec' }),
    ).rejects.toThrow(/وحدة البيع مش معروفة/);
    const ok = await b.svc.createProduct(VENDOR_ID, 'owner-1', {
      ...GOOD,
      unit: 'kilo',
      sizes: ['52', '54'],
    });
    expect(ok.unit).toBe('kilo');
    expect(ok.sizes).toEqual(['52', '54']);
  });
});
