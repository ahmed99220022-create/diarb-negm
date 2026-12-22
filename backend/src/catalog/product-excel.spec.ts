// Phase A-1 (2026-12-10) — استيراد منتجات التاجر من Excel/CSV.
// وحدة نقية + خدمة بمستودعات وهمية: بلا قاعدة بيانات وبلا HTTP.
// التغطية: قالب .xlsx حقيقي (roundtrip)، ملف Excel بأسلوب Excel
// نفسه (sharedStrings + ضغط deflate)، CSV، صفوف سليمة/فاسدة،
// تكرار، حدود، وصلاحيات/بوابات الخدمة (موظف بلا صلاحية، قسم
// ممنوع، موقوف، بوابة التفعيل).
import * as fs from 'fs';
import * as path from 'path';
import { deflateRawSync } from 'zlib';
import {
  buildProductTemplateXlsx,
  parseProductImportFile,
  parseXlsx,
  validateProductImport,
  parseArNumber,
  PRODUCT_IMPORT_HEADERS,
  ProductImportFileError,
  normalizeAr,
} from './product-excel';
import { CatalogService, ProductImportMulterFilter } from './catalog.module';
import {
  PayloadTooLargeException,
  ValidationPipe,
  type ArgumentsHost,
} from '@nestjs/common';
import { ImportOptionsBodyDto } from '../body-dtos';
import {
  AppConfig,
  AuditLog,
  User,
  Vendor,
  VendorTeamMember,
} from '../entities';

const CTX = { categoryName: 'مطاعم', categorySlug: 'restaurants' };
const HEADER = PRODUCT_IMPORT_HEADERS.join(',');

/** ZIP مضغوط deflate زي ما Excel بيكتب فعلًا (CRC حقيقي — القارئ
 *  بيتحقق منه من 2026-12-17، فالفيكستشر لازم يكتب CRC صح زي Excel). */
function crc32Fixture(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
function zipDeflate(entries: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const raw = Buffer.from(e.data);
    const comp = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32Fixture(raw), 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32Fixture(raw), 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    centrals.reduce((a, b) => a + b.length, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** ملف .xlsx بأسلوب Excel: sharedStrings + أرقام خام + deflate. */
function excelStyleFile(): Buffer {
  const shared = [
    'اسم المنتج *',
    'السعر (ج.م) *',
    'الوصف *',
    'الكمية بالمخزون',
    'وحدة البيع',
    'كفتة مشوية',
    'كفتة على الفحم',
    'كيلو',
    'عصير قصب',
    'عصير قصب طازج',
  ];
  const sst = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="7" uniqueCount="7">${shared.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`;
  const sheet =
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2"><v>320.5</v></c><c r="C2" t="s"><v>6</v></c><c r="D2"><v>25</v></c><c r="E2" t="s"><v>7</v></c></row>` +
    `<row r="3"><c r="A3" t="s"><v>8</v></c><c r="B3"><f>10+5</f><v>15</v></c><c r="C3" t="s"><v>9</v></c><c r="D3"><v>0</v></c></row>` +
    `</sheetData></worksheet>`;
  return zipDeflate([
    { name: '[Content_Types].xml', data: '<Types/>' },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    },
    { name: 'xl/sharedStrings.xml', data: sst },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

describe('قالب Excel', () => {
  it('قالب .xlsx حقيقي: ورقة المنتجات بالعناوين العربية وتتقري تاني', () => {
    const buf = buildProductTemplateXlsx();
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    const grid = parseXlsx(buf);
    expect(grid[0]).toEqual([...PRODUCT_IMPORT_HEADERS]);
  });
  it('رفع القالب زي ما هو (عناوين بس) يترفض برسالة عربية — مفيش منتج وهمي', () => {
    const grid = parseXlsx(buildProductTemplateXlsx());
    expect(() => validateProductImport(grid, CTX)).toThrow(/مفيهوش منتجات/);
  });
});

describe('قراءة الملفات', () => {
  it('ملف Excel بأسلوب Excel (sharedStrings + deflate + معادلة مخزنة)', () => {
    const grid = parseProductImportFile(excelStyleFile(), 'products.xlsx');
    const out = validateProductImport(grid, CTX);
    expect(out.errors).toEqual([]);
    expect(
      out.valid.map((v) => [
        v.data.nameAr,
        v.data.price,
        v.data.stock,
        v.data.unit,
      ]),
    ).toEqual([
      ['كفتة مشوية', 320.5, 25, 'kilo'],
      ['عصير قصب', 15, 0, 'piece'],
    ]);
  });
  it('CSV بفاصلة منقوطة واقتباس وأرقام عربية', () => {
    const csv =
      'اسم المنتج;السعر;الوصف\n"شاورما; كبيرة";١٥٠٫٥;"وصف ""مقتبس"""\n';
    const out = validateProductImport(
      parseProductImportFile(Buffer.from(csv), 'p.csv'),
      CTX,
    );
    expect(out.errors).toEqual([]);
    expect(out.valid[0].data).toMatchObject({
      nameAr: 'شاورما; كبيرة',
      price: 150.5,
    });
  });
  it('ملف فاضي / نوع غلط / xls قديم / xlsx تالف — رسائل عربية', () => {
    expect(() => parseProductImportFile(Buffer.alloc(0), 'p.xlsx')).toThrow(
      ProductImportFileError,
    );
    expect(() => parseProductImportFile(Buffer.from('x'), 'p.pdf')).toThrow(
      /مش مدعوم/,
    );
    expect(() => parseProductImportFile(Buffer.from('x'), 'p.xls')).toThrow(
      /\.xls/,
    );
    expect(() =>
      parseProductImportFile(Buffer.from('not zip'), 'p.xlsx'),
    ).toThrow(/مش Excel سليم/);
  });
  it('عناوين غلط (بلا اسم/سعر) تترفض قبل أي صف', () => {
    expect(() =>
      validateProductImport(
        [
          ['أ', 'ب'],
          ['١', '٢'],
        ],
        CTX,
      ),
    ).toThrow(/اسم المنتج/);
  });
  it('أكتر من ٥٠٠ صف يترفض كله برسالة الحد', () => {
    const rows = [
      [...PRODUCT_IMPORT_HEADERS],
      ...Array.from({ length: 501 }, (_, i) => [`منتج ${i}`, '10']),
    ];
    expect(() => validateProductImport(rows, CTX)).toThrow(/500/);
  });
});

describe('تحقق الصفوف — جزئي وبأخطاء لكل صف', () => {
  const csv = [
    HEADER,
    'كفتة مشوية,320,380,على الفحم,محدودة,25,كيلو,,,منتج,نعم,',
    ',100,,,,,,,,,', // بلا اسم
    'عصير,مش رقم,,,,,,,,,', // سعر فاسد
    'سلطة,50,40,,,,,,,,', // قبل الخصم أصغر
    'رز,60,, ,محدودة,2.5,كيلو,,,,,', // كمية كسرية للكيلو
    'فراخ,200,,,محدودة,10,طن,,,,,', // وحدة غريبة
    'سمك,300,,,محدودة,5,كيلو,مش-رابط,,,,', // صورة فاسدة
    'كفته مشويه,330,,كفتة تانية,محدودة,5,كيلو,,,,,', // مكرر داخل الملف (تطبيع ة/ه)
    'خدمة توصيل خاص,50,,توصيل خاص سريع,,0,,,,خدمة,لا,',
    'منتج قسم غلط,10,,,محدودة,1,,,,,,حكومي',
  ].join('\n');
  const out = validateProductImport(
    parseProductImportFile(Buffer.from(csv), 'p.csv'),
    CTX,
  );

  it('السليم يدخل والفاشل يرجع برقم صفه وسببه بالعربي', () => {
    expect(out.totalRows).toBe(10);
    expect(out.valid.map((v) => v.data.nameAr)).toEqual([
      'كفتة مشوية',
      'رز', // كمية كسرية للكيلو مسموحة (food-extra F-14)
      'خدمة توصيل خاص',
    ]);
    expect(out.valid[2].data).toMatchObject({
      kind: 'service',
      isAvailable: false,
    });
    expect(out.errors.map((e) => e.row)).toEqual([3, 4, 5, 7, 8, 9, 11]);
    for (const e of out.errors) expect(e.errors.join(' ')).toMatch(/[؀-ۿ]/);
    expect(out.errors.find((e) => e.row === 9)?.errors.join(' ')).toMatch(
      /مكرر/,
    );
    expect(out.errors.find((e) => e.row === 11)?.errors.join(' ')).toMatch(
      /قسم نشاطك/,
    );
  });
  it('دفعة تانية بنفس الاسم مسموحة — الرفض داخل نفس الملف بس', () => {
    // نفس الملف يُرفع تاني كدفعة جديدة: الصفوف السليمة تدخل تاني،
    // والمكرر داخل الملف نفسه يفضل مرفوضًا في كل دفعة.
    const again = validateProductImport(
      parseProductImportFile(Buffer.from(csv), 'p.csv'),
      CTX,
    );
    expect(again.valid.map((v) => v.data.nameAr)).toEqual([
      'كفتة مشوية',
      'رز',
      'خدمة توصيل خاص',
    ]);
    expect(again.errors.find((e) => e.row === 9)?.errors.join(' ')).toMatch(
      /مكرر في الملف نفسه/,
    );
  });
  it('صف بلا وصف يدخل (الوصف اختياري) وسعر صفر/سالب يترفض بخطأ عربي للصف — الباقي لا يفشل', () => {
    const o = validateProductImport(
      parseProductImportFile(
        Buffer.from(
          `${HEADER}\nبلا وصف,50,,,محدودة,5,,,,,\nصفر,0,,وصف,محدودة,5,,,,,\nسالب,-5,,وصف,محدودة,5,,,,,`,
        ),
        'p.csv',
      ),
      CTX,
    );
    expect(o.valid.map((v) => v.data.nameAr)).toEqual(['بلا وصف']);
    expect(o.valid[0].data.description).toBe('');
    expect(o.errors.map((e) => e.row)).toEqual([3, 4]);
    expect(o.errors[0].errors.join(' ')).toMatch(/أكبر من صفر/);
    expect(o.errors[1].errors.join(' ')).toMatch(/أكبر من صفر/);
  });
  it('كمية فاضية = صفر مع تحذير، مش خطأ', () => {
    const o = validateProductImport(
      parseProductImportFile(
        Buffer.from(`${HEADER}\nشاي,20,,شاي ساخن,,,,,,,,`),
        'p.csv',
      ),
      CTX,
    );
    expect(o.valid[0].data.stock).toBe(0);
    expect(o.warnings[0].warnings.join(' ')).toMatch(/صفر/);
  });
  it('أرقام عربية وفواصل آلاف وعشرية بالفاصلة', () => {
    expect(parseArNumber('١٬٢٥٠٫٧٥')).toBe(1250.75);
    expect(parseArNumber('12,5')).toBe(12.5);
    expect(parseArNumber('1,250')).toBe(1250);
    expect(parseArNumber('150 ج.م')).toBe(150);
    expect(parseArNumber('abc')).toBeNull();
  });
});

/* -------- خدمة الاستيراد: صلاحيات وبوابات -------- */

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
type VendorRow = {
  id: string;
  ownerId: string;
  categoryId: string;
  status: string;
};
type CatRow = { id: string; slug: string; nameAr: string };
type ExistingRow = { id?: string; vendorId?: string; nameAr: string };
function makeService(
  opts: {
    vendor?: VendorRow;
    cat?: CatRow;
    teamPerms?: string[] | null;
    existing?: ExistingRow[];
    activationError?: Error;
    /** Union proof: AuditLog save inside the tx throws. */
    auditFail?: boolean;
  } = {},
) {
  const saved: Array<Record<string, unknown>> = [];
  const vendor = opts.vendor ?? {
    id: VENDOR_ID,
    ownerId: 'owner-1',
    categoryId: 'cat-1',
    status: 'approved',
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
    fullName: string;
    role: string;
    status: string;
    customRoleId: string | null;
    scopeVendorId: string | null;
  };
  const usersById: Record<string, UserRow> = {
    'emp-1': {
      id: 'emp-1',
      fullName: 'موظف الاختبار',
      role: 'customer',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
    'owner-1': {
      id: 'owner-1',
      fullName: 'صاحب النشاط',
      role: 'vendor',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
    'admin-1': {
      id: 'admin-1',
      fullName: 'مدير الاختبار',
      role: 'admin',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    },
  };
  const configRows = new Map<string, Record<string, unknown>>();
  const auditRows: Array<Record<string, unknown>> = [];
  let auditFail = !!opts.auditFail;
  const appConfigRepo = {
    findOne: ({ where }: { where: { key: string } }) =>
      Promise.resolve(configRows.get(where.key) ?? null),
    create: (x: Record<string, unknown>) => x,
    save: (x: Record<string, unknown>) => {
      configRows.set(String(x.key), x);
      return Promise.resolve(x);
    },
  };
  type FakeTxRepo = {
    create(x: Record<string, unknown>): Record<string, unknown>;
    save(x: never): Promise<unknown>;
    findOne?(arg: unknown): Promise<unknown>;
    find?(arg?: unknown): Promise<unknown>;
    remove?(row: unknown): Promise<unknown>;
  };
  type FakeTx = {
    query(sql: string, params?: unknown[]): Promise<unknown>;
    getRepository(entity?: unknown): FakeTxRepo;
  };
  const ds = {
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
    // Catalog-extra P2-10: existingProductNames matches only the
    // file's names in SQL; the fake answers from existing+saved rows.
    query: (sql: string, params?: unknown[]) => {
      // rbac capacity counts share ds.query when present.
      if (sql.includes('AS av'))
        return Promise.resolve([
          {
            av: params?.[0] === 'owner-1' ? 1 : 0,
            sv: 0,
            ac: 0,
            sc: 0,
          },
        ]);
      const wanted = new Set((params?.[1] as string[]) ?? []);
      const names = [
        ...(opts.existing ?? []).map((r) => r.nameAr),
        ...saved.map((r) => (typeof r.nameAr === 'string' ? r.nameAr : '')),
      ];
      return Promise.resolve(
        [...new Set(names.map((n) => normalizeAr(n)))]
          .filter((n) => wanted.has(n))
          .map((folded) => ({ folded })),
      );
    },
    // Union: the fake transaction must behave like one — a throw
    // inside (e.g. audit save) restores products/config/audit to
    // the pre-tx snapshot, so no half state can hide in the fake.
    transaction: async (cb: (tx: FakeTx) => Promise<unknown>) => {
      const snapSaved = structuredClone(saved);
      const snapExisting = structuredClone(opts.existing ?? []);
      const snapConfig = structuredClone([...configRows.entries()]);
      const snapAuditLen = auditRows.length;
      try {
        return await cb({
          query: (sql: string, params?: unknown[]) =>
            sql.includes('pg_advisory')
              ? Promise.resolve([])
              : ds.query(sql, params),
          getRepository: (entity?: unknown) =>
            entity === AppConfig
              ? appConfigRepo
              : entity === AuditLog
                ? {
                    // Notify8 P1-4 + union: import/undo audit lives
                    // in the tx; capture it (f7fc2831 assertions)
                    // instead of swallowing it.
                    create: (x: Record<string, unknown>) => x,
                    save: (x: Record<string, unknown>) => {
                      if (auditFail)
                        return Promise.reject(
                          new Error('audit write failed (synthetic)'),
                        );
                      auditRows.push(x);
                      return Promise.resolve(x);
                    },
                  }
                : {
                    create: (x: Record<string, unknown>) => x,
                    save: (rows: Array<Record<string, unknown>>) => {
                      const withIds = rows.map((r, i) => ({
                        ...r,
                        id: `11111111-1111-4111-8111-${String(saved.length + i).padStart(12, '0')}`,
                      }));
                      saved.push(...withIds);
                      return Promise.resolve(withIds);
                    },
                    find: (arg?: {
                      where?: Array<{ id?: string; vendorId?: string }>;
                    }) =>
                      Promise.resolve(
                        Array.isArray(arg?.where)
                          ? [...(opts.existing ?? []), ...saved].filter(
                              (r: ExistingRow) =>
                                arg.where?.some(
                                  (w) =>
                                    w.id === r.id && w.vendorId === r.vendorId,
                                ),
                            )
                          : (opts.existing ?? []),
                      ),
                    remove: (row: { id?: string }) => {
                      opts.existing?.splice(
                        opts.existing.findIndex((r) => r.id === row.id),
                        1,
                      );
                      saved.splice(
                        saved.findIndex((r) => r.id === row.id),
                        1,
                      );
                      return Promise.resolve();
                    },
                  },
        });
      } catch (e) {
        saved.length = 0;
        saved.push(...snapSaved);
        if (opts.existing) {
          opts.existing.length = 0;
          opts.existing.push(...snapExisting);
        }
        configRows.clear();
        for (const [k, v] of snapConfig) configRows.set(k, v);
        auditRows.length = snapAuditLen;
        throw e;
      }
    },
  };
  // Coverage-API P2-3 writeAudit (import) + undo audit read the actor
  // via this.users and save via this.audit; the bare {} doubles that
  // predated that audit broke every successful-import test with
  // "this.users.findOne is not a function" (notify8 cc15e615 fixed the
  // same double in its slice). Capture rows so tests assert the audit
  // meaning instead of swallowing it.
  const people = {
    assertFirstSubscriptionPaid: () => {
      if (opts.activationError) return Promise.reject(opts.activationError);
      return Promise.resolve();
    },
  };
  const svc = new CatalogService(
    {} as never,
    {
      findOne: () =>
        Promise.resolve(
          opts.cat ?? { id: 'cat-1', slug: 'restaurants', nameAr: 'مطاعم' },
        ),
    } as never,
    { findOne: () => Promise.resolve(vendor) } as never,
    {
      find: (arg?: { where?: Array<{ id?: string; vendorId?: string }> }) =>
        Promise.resolve(
          Array.isArray(arg?.where)
            ? (opts.existing ?? []).filter((r: ExistingRow) =>
                arg.where?.some(
                  (w) => w.id === r.id && w.vendorId === r.vendorId,
                ),
              )
            : (opts.existing ?? []),
        ),
      remove: (row: { id?: string }) => {
        opts.existing?.splice(
          opts.existing.findIndex((r) => r.id === row.id),
          1,
        );
        return Promise.resolve();
      },
    } as never,
    // users + notifications + audit (writeAudit on import/undo;
    // the bare {} fakes broke every successful-import test).
    // Union: real per-actor rows from usersById (f7fc2831), not a
    // fabricated 'Owner' name for every actor (notify8 double).
    {
      findOne: ({ where }: { where: { id: string } }) =>
        Promise.resolve(usersById[where.id] ?? null),
    } as never,
    {} as never,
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
    people as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return {
    svc,
    saved,
    auditRows,
    setAuditFail: (v: boolean) => {
      auditFail = v;
    },
  };
}
const FILE = (csv: string) => ({
  buffer: Buffer.from(csv),
  originalname: 'p.csv',
  size: Buffer.byteLength(csv),
});
const GOOD = `${HEADER}\nكفتة,320,,كفتة على الفحم,محدودة,25,كيلو,,,,\n,50,,,,,,,,,,`;
let idemSeq = 0;
/** Coverage EX-P1-1/P1-2: confirm goes through preview fingerprint
 *  + a fresh idempotency key, like the real UI. */
async function confirmOpts(
  svc: CatalogService,
  ownerId: string,
  file: { buffer: Buffer; originalname: string; size: number },
  extra: Record<string, unknown> = {},
) {
  const preview = await svc.previewImportProducts(
    VENDOR_ID,
    ownerId,
    file,
    extra.mapping as never,
  );
  return {
    ...extra,
    fingerprint: preview.fingerprint,
    idempotencyKey: `test-idem-${++idemSeq}`,
  };
}

type ImportOk = {
  batchId: string;
  totalRows: number;
  createdCount: number;
  failedCount: number;
  skippedCount: number;
  created: Array<{ row: number; id: string; name: string }>;
};
/** importProducts' inferred return is a union with the stored replay
 *  record (Record<string, unknown>), so createdCount/created/batchId
 *  were error-typed in this spec (tsc + unsafe eslint). Narrow at
 *  runtime with assertions instead of casting: a malformed success
 *  shape fails the test here, loudly. */
async function importOk(
  svc: CatalogService,
  ownerId: string,
  file: { buffer: Buffer; originalname: string; size: number },
  opts: Awaited<ReturnType<typeof confirmOpts>>,
): Promise<ImportOk> {
  const raw: unknown = await svc.importProducts(
    VENDOR_ID,
    ownerId,
    file,
    false,
    false,
    opts,
  );
  expect(typeof raw).toBe('object');
  const r = raw as Record<string, unknown>;
  for (const k of ['totalRows', 'createdCount', 'failedCount', 'skippedCount'])
    expect(typeof r[k]).toBe('number');
  expect(typeof r.batchId).toBe('string');
  expect(Array.isArray(r.created)).toBe(true);
  const created = (r.created as unknown[]).map((c) => {
    const row = c as Record<string, unknown>;
    expect(typeof row.id).toBe('string');
    return {
      row: row.row as number,
      id: row.id as string,
      name: row.name as string,
    };
  });
  expect(created).toHaveLength(r.createdCount as number);
  return {
    batchId: r.batchId as string,
    totalRows: r.totalRows as number,
    createdCount: r.createdCount as number,
    failedCount: r.failedCount as number,
    skippedCount: r.skippedCount as number,
    created,
  };
}
describe('ImportOptionsBodyDto whitelist (p2-excel 2026-12-22)', () => {
  it('confirm fields incl. idempotencyKey survive the pipe; undeclared stripped', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const out = (await pipe.transform(
      {
        mapping: '{"nameAr":0}',
        onlyRows: '[2]',
        duplicateStrategy: 'allow',
        fingerprint: 'a'.repeat(64),
        idempotencyKey: 'test-idem-1',
        allowDuplicates: 'true',
        injected: 'x',
      },
      { type: 'body', metatype: ImportOptionsBodyDto },
    )) as Record<string, unknown>;
    expect(out.idempotencyKey).toBe('test-idem-1');
    expect(out.fingerprint).toBe('a'.repeat(64));
    expect(out.mapping).toBe('{"nameAr":0}');
    expect(out.injected).toBeUndefined();
  });
});

describe('خدمة الاستيراد', () => {
  it('صاحب النشاط: السليم يدخل في قسم نشاطه والفاشل يرجع', async () => {
    const { svc, saved, auditRows } = makeService();
    const out = await importOk(
      svc,
      'owner-1',
      FILE(GOOD),
      await confirmOpts(svc, 'owner-1', FILE(GOOD)),
    );
    expect(out).toMatchObject({
      totalRows: 2,
      createdCount: 1,
      failedCount: 1,
    });
    expect(saved[0]).toMatchObject({
      nameAr: 'كفتة',
      vendorId: VENDOR_ID,
      categoryId: 'cat-1',
      unit: 'kilo',
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      actorId: 'owner-1',
      actorName: 'صاحب النشاط',
      action: 'product.imported',
      resourceType: 'vendor',
      resourceId: VENDOR_ID,
      details: { createdCount: 1, failedCount: 1, skippedCount: 0 },
    });
  });
  it('موظف فريق بلا products.create يترفض 403، وبها يدخل', async () => {
    const no = makeService({ teamPerms: ['orders.view'] });
    await expect(
      no.svc.importProducts(VENDOR_ID, 'emp-1', FILE(GOOD), false),
    ).rejects.toMatchObject({ status: 403 });
    expect(no.auditRows).toEqual([]);
    const yes = makeService({ teamPerms: ['products.create'] });
    const out = await importOk(
      yes.svc,
      'emp-1',
      FILE(GOOD),
      await confirmOpts(yes.svc, 'emp-1', FILE(GOOD)),
    );
    expect(out.createdCount).toBe(1);
    expect(yes.auditRows).toHaveLength(1);
    expect(yes.auditRows[0]).toMatchObject({
      actorId: 'emp-1',
      actorName: 'موظف الاختبار',
      action: 'product.imported',
    });
  });
  it('غريب عن النشاط يترفض', async () => {
    const { svc } = makeService();
    await expect(
      svc.importProducts(VENDOR_ID, 'stranger', FILE(GOOD), false),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('قسم ممنوع (حكومي) يترفض قبل قراءة الملف', async () => {
    const { svc } = makeService({
      cat: { id: 'cat-1', slug: 'government', nameAr: 'حكومي' },
    });
    await expect(
      svc.importProducts(VENDOR_ID, 'owner-1', FILE(GOOD), false),
    ).rejects.toThrow(/لا يمكن نشر منتجات/);
    await expect(
      svc.productImportTemplate(VENDOR_ID, 'owner-1'),
    ).rejects.toThrow(/لا يمكن نشر منتجات/);
  });
  it('موقوف وبوابة التفعيل تنطبق زي المنتج الواحد', async () => {
    const susp = makeService({
      vendor: {
        id: VENDOR_ID,
        ownerId: 'owner-1',
        categoryId: 'cat-1',
        status: 'suspended',
      },
    });
    await expect(
      susp.svc.importProducts(VENDOR_ID, 'owner-1', FILE(GOOD), false),
    ).rejects.toThrow(/النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي/);
    const gate = makeService({
      activationError: new Error('ادفع الاشتراك الأول'),
    });
    await expect(
      gate.svc.importProducts(VENDOR_ID, 'owner-1', FILE(GOOD), false),
    ).rejects.toThrow(/الاشتراك/);
  });
  it('بلا ملف أو ملف أكبر من ٢ ميجا — 400 عربي', async () => {
    const { svc } = makeService();
    await expect(
      svc.importProducts(VENDOR_ID, 'owner-1', undefined, false),
    ).rejects.toMatchObject({ status: 400 });
    const big = {
      buffer: Buffer.alloc(3),
      originalname: 'p.csv',
      size: 3 * 1024 * 1024,
    };
    await expect(
      svc.importProducts(VENDOR_ID, 'owner-1', big, false),
    ).rejects.toThrow(/2 ميجابايت \(2MB\) و500 منتج/);
  });
  it('القالب للمالك يرجع xlsx، وللغريب 403', async () => {
    const { svc } = makeService();
    const buf = await svc.productImportTemplate(VENDOR_ID, 'owner-1');
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    await expect(
      svc.productImportTemplate(VENDOR_ID, 'stranger'),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('واجهة الاستيراد في index.html', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  it('شرح الطريقتين + تنزيل قالب + رفع + نتيجة لكل صف', () => {
    expect(html).toContain('أو ضيف منتجاتك كلها مرة واحدة من ملف Excel');
    expect(html).toContain('منتج منتج');
    expect(html).toContain('downloadProductTemplate()');
    expect(html).toContain('importProductsExcel()');
    expect(html).toContain('/products/import-template');
    expect(html).toContain('/products/import');
    expect(html).toContain('prodImportResultHTML');
    expect(html).not.toContain('pf-import-dup'); // دفعات متكررة مسموحة — لا خانة تكرار
  });
});

describe('R3-D303/D304 — حجم الملف والعمود المكرر', () => {
  it('D304: «السعر» مرتين (10 ثم 999) يرفض الملف كله ويسمي العمود — لا صف يدخل', async () => {
    const grid = [
      ['اسم المنتج', 'السعر', 'السعر', 'الوصف'],
      ['كفتة', '10', '999', 'كفتة على الفحم'],
    ];
    expect(() => validateProductImport(grid, CTX)).toThrow(/عمود «السعر» مكرر/);
    expect(() => validateProductImport(grid, CTX)).toThrow(
      /مفيش أي منتج اتضاف/,
    );
    // مرادف لنفس الحقل تكرار أيضًا («السعر» + price).
    expect(() =>
      validateProductImport(
        [
          ['اسم المنتج', 'السعر', 'price', 'الوصف'],
          ['كفتة', '10', '999', 'وصف'],
        ],
        CTX,
      ),
    ).toThrow(/مكرر/);
    // عبر الخدمة: الرفض قبل الكتابة — صفر صف محفوظ.
    const { svc, saved } = makeService();
    const csv = 'اسم المنتج,السعر,السعر,الوصف\nكفتة,10,999,كفتة على الفحم';
    await expect(
      svc.importProducts(VENDOR_ID, 'owner-1', FILE(csv), false),
    ).rejects.toThrow(/عمود «السعر» مكرر/);
    expect(saved).toEqual([]);
    // أعمدة زائدة غير معروفة (حتى مكررة) لا ترفض الملف — تُتجاهل كما قبل.
    const ok = validateProductImport(
      [
        ['اسم المنتج', 'السعر', 'الوصف', 'ملاحظة', 'ملاحظة'],
        ['كفتة', '10', 'وصف', 'أ', 'ب'],
      ],
      CTX,
    );
    expect(ok.valid).toHaveLength(1);
    expect(ok.valid[0].data.price).toBe(10);
  });
  it('D303: فلتر multer يحوّل 413 الإنجليزي لرفض عربي يذكر 2MB و500', async () => {
    const run = (exception: unknown) => {
      let status = 0;
      type FilterBody = { code: string; message: string };
      let body: FilterBody = { code: '', message: '' };
      const res = {
        status: (s: number) => {
          status = s;
          return res;
        },
        json: (b: FilterBody) => {
          body = b;
          return res;
        },
      };
      const host = {
        switchToHttp: () => ({ getResponse: () => res }),
      } as unknown as ArgumentsHost;
      new ProductImportMulterFilter().catch(exception, host);
      return { status, body };
    };
    // الشكل الفعلي من Nest: PayloadTooLargeException بلا code.
    for (const ex of [
      new PayloadTooLargeException('File too large'),
      Object.assign(new Error('File too large'), { code: 'LIMIT_FILE_SIZE' }),
    ]) {
      const { status, body } = run(ex);
      expect(status).toBe(400);
      expect(body.code).toBe('import-file-too-large');
      expect(body.message).toMatch(/2 ميجابايت \(2MB\)/);
      expect(body.message).toMatch(/500 منتج/);
      expect(body.message).not.toMatch(/File too large/);
    }
    // فحص الخدمة نفسه (دفاع ثانٍ) بنفس الرسالة.
    const { svc, saved } = makeService();
    const big = {
      buffer: Buffer.alloc(3),
      originalname: 'p.csv',
      size: 3 * 1024 * 1024,
    };
    await expect(
      svc.importProducts(VENDOR_ID, 'owner-1', big, false),
    ).rejects.toThrow(/2 ميجابايت \(2MB\) و500 منتج/);
    expect(saved).toEqual([]);
  });
});

describe('دورة الاستيراد الكاملة — معاينة/مطابقة/تخطي/تراجع', () => {
  it('المعاينة تتحقق بلا كتابة وتنبه لتكرار موجود وأعمدة غير مربوطة', async () => {
    const { svc, saved } = makeService({ existing: [{ nameAr: 'كفتة' }] });
    const csv = 'اسم المنتج,السعر,باركود\nكفتة,320,123\n,50,456';
    const out = await svc.previewImportProducts(
      VENDOR_ID,
      'owner-1',
      FILE(csv),
    );
    expect(saved).toHaveLength(0);
    expect(out).toMatchObject({ totalRows: 2, validCount: 1, failedCount: 1 });
    expect(out.rows[0]).toMatchObject({
      row: 2,
      status: 'valid',
      existingDuplicate: true,
    });
    expect(out.unmappedHeaders).toEqual([{ column: 2, header: 'باركود' }]);
    expect(out.mapping.nameAr).toEqual({ column: 0, header: 'اسم المنتج' });
  });
  it('مطابقة يدوية تربط عناوين غريبة، ونفس العمود لحقلين يترفض', async () => {
    const { svc, saved } = makeService();
    const csv = 'item,cost\nكفتة,320';
    const out = await importOk(
      svc,
      'owner-1',
      FILE(csv),
      await confirmOpts(svc, 'owner-1', FILE(csv), {
        mapping: { nameAr: 0, price: 1 },
      }),
    );
    expect(out.createdCount).toBe(1);
    expect(saved[0]).toMatchObject({ nameAr: 'كفتة', price: 320 });
    await expect(
      svc.previewImportProducts(VENDOR_ID, 'owner-1', FILE(csv), {
        nameAr: 0,
        price: 0,
      }),
    ).rejects.toThrow(/نفس العمود/);
  });
  it('اختيار تخطي الموجود + اختيار صفوف بعينها', async () => {
    const { svc, saved } = makeService({ existing: [{ nameAr: 'كفتة' }] });
    const csv = `${HEADER}\nكفتة,320,,,,,,,,,,\nعصير,50,,,,,,,,,,\nشاي,30,,,,,,,,,,`;
    const out = await importOk(
      svc,
      'owner-1',
      FILE(csv),
      await confirmOpts(svc, 'owner-1', FILE(csv), {
        duplicateStrategy: 'skip_existing',
        onlyRows: [2, 3],
      }),
    );
    expect(out).toMatchObject({ createdCount: 1, skippedCount: 1 });
    expect(saved.map((r) => r.nameAr)).toEqual(['عصير']);
  });
  it('التراجع مربوط بدفعة مسجلة بس داخل النشاط', async () => {
    const csv = `${HEADER}\nكفتة,320,,,,,,,,,,\nعصير,50,,,,,,,,,,`;
    const existing: ExistingRow[] = [];
    const { svc, auditRows } = makeService({ existing });
    const out = await importOk(
      svc,
      'owner-1',
      FILE(csv),
      await confirmOpts(svc, 'owner-1', FILE(csv)),
    );
    expect(out.createdCount).toBe(2);
    expect(out.created).toHaveLength(2);
    // معرّفات حرة من العميل لا تُقبل (coverage EX-P1-3).
    // out.created is unknown-typed (replay branch is a stored
    // record); narrow at runtime instead of casting.
    const createdRaw: unknown = out.created;
    const createdIds: string[] = Array.isArray(createdRaw)
      ? createdRaw.flatMap((c: unknown): string[] =>
          typeof c === 'object' &&
          c !== null &&
          'id' in c &&
          typeof c.id === 'string'
            ? [c.id]
            : [],
        )
      : [];
    expect(createdIds).toHaveLength(2);
    await expect(
      svc.undoImportProducts(VENDOR_ID, 'owner-1', createdIds),
    ).rejects.toThrow(/دفعة استيراد مسجلة/);
    const undone = await svc.undoImportProducts(
      VENDOR_ID,
      'owner-1',
      out.batchId,
    );
    expect(undone.deleted).toHaveLength(2);
    expect(auditRows.map((r) => r.action)).toEqual([
      'product.imported',
      'product.import_undone',
    ]);
    expect(auditRows[1]).toMatchObject({
      actorId: 'owner-1',
      actorName: 'صاحب النشاط',
      resourceType: 'vendor',
      resourceId: VENDOR_ID,
      details: { batchId: out.batchId, deletedCount: 2 },
    });
    await expect(
      svc.undoImportProducts(VENDOR_ID, 'stranger', out.batchId),
    ).rejects.toMatchObject({ status: 403 });
    expect(auditRows).toHaveLength(2);
    // Notify8 P2-6: latest after undo is not a live batch.
    const latest = await svc.latestImportBatch(VENDOR_ID, 'owner-1');
    expect(latest.batch).toBeNull();
  });
  it('Notify8 P1-4: منتج اتعدل بعد الاستيراد ما يتحذفش في التراجع', async () => {
    const csv = `${HEADER}\nكفتة,320,,,,,,,,,,\nعصير,50,,,,,,,,,,`;
    const { svc, saved, auditRows } = makeService({ existing: [] });
    const out = await importOk(
      svc,
      'owner-1',
      FILE(csv),
      await confirmOpts(svc, 'owner-1', FILE(csv)),
    );
    expect(out.createdCount).toBe(2);
    saved[0].price = 999; // manual edit after import
    const undone = await svc.undoImportProducts(
      VENDOR_ID,
      'owner-1',
      out.batchId,
    );
    expect(undone.deleted).toHaveLength(1);
    expect(undone.skipped).toHaveLength(1);
    expect(undone.skipped[0].reason).toMatch(/اتعدل بعد الاستيراد/);
    expect(saved.map((r) => r.nameAr)).toEqual(['كفتة']);
    const latest = await svc.latestImportBatch(VENDOR_ID, 'owner-1');
    expect(latest.batch).toMatchObject({ createdCount: 1, undone: true });
    expect(auditRows.map((r) => r.action)).toEqual([
      'product.imported',
      'product.import_undone',
    ]);
  });
  it('Notify8 P2-5: تأكيد معاينة غيرك يترفض', async () => {
    const { svc, auditRows } = makeService({
      teamPerms: ['products.create'],
    });
    const opts = await confirmOpts(svc, 'owner-1', FILE(GOOD));
    await expect(
      svc.importProducts(VENDOR_ID, 'emp-1', FILE(GOOD), false, false, opts),
    ).rejects.toThrow(/اعمل معاينة/);
    expect(auditRows).toEqual([]);
  });
  it('Union: فشل audit داخل tx يلغي الاستيراد كاملًا بلا حالة نصفية', async () => {
    const csv = `${HEADER}\nكفتة,320,,,,,,,,,,\nعصير,50,,,,,,,,,,`;
    const { svc, saved, auditRows, setAuditFail } = makeService({
      existing: [],
    });
    const opts = await confirmOpts(svc, 'owner-1', FILE(csv));
    setAuditFail(true);
    await expect(
      svc.importProducts(VENDOR_ID, 'owner-1', FILE(csv), false, false, opts),
    ).rejects.toThrow(/audit write failed/);
    // No half state: no products, no audit row, no live batch,
    // and the preview was NOT consumed (tx rollback) — the same
    // confirm succeeds once audit writes work again.
    expect(saved).toEqual([]);
    expect(auditRows).toEqual([]);
    expect(
      (await svc.latestImportBatch(VENDOR_ID, 'owner-1')).batch,
    ).toBeNull();
    setAuditFail(false);
    const out = await importOk(svc, 'owner-1', FILE(csv), opts);
    expect(out.createdCount).toBe(2);
    expect(saved).toHaveLength(2);
    expect(auditRows.map((r) => r.action)).toEqual(['product.imported']);
  });
  it('Union: فشل audit داخل tx يلغي التراجع كاملًا بلا حذف نصفي', async () => {
    const csv = `${HEADER}\nكفتة,320,,,,,,,,,,\nعصير,50,,,,,,,,,,`;
    const { svc, saved, auditRows, setAuditFail } = makeService({
      existing: [],
    });
    const out = await importOk(
      svc,
      'owner-1',
      FILE(csv),
      await confirmOpts(svc, 'owner-1', FILE(csv)),
    );
    expect(saved).toHaveLength(2);
    setAuditFail(true);
    await expect(
      svc.undoImportProducts(VENDOR_ID, 'owner-1', out.batchId),
    ).rejects.toThrow(/audit write failed/);
    // Delete rolled back with the audit: products intact, batch
    // still live (not marked undone), no import_undone row.
    expect(saved.map((r) => r.nameAr)).toEqual(['كفتة', 'عصير']);
    expect(auditRows.map((r) => r.action)).toEqual(['product.imported']);
    const latest = await svc.latestImportBatch(VENDOR_ID, 'owner-1');
    expect(latest.batch).toMatchObject({ createdCount: 2 });
    setAuditFail(false);
    const undone = await svc.undoImportProducts(
      VENDOR_ID,
      'owner-1',
      out.batchId,
    );
    expect(undone.deleted).toHaveLength(2);
    expect(auditRows.map((r) => r.action)).toEqual([
      'product.imported',
      'product.import_undone',
    ]);
  });
  it('Union: 403 في الاستيراد والتراجع لا يكتب أي audit', async () => {
    const csv = `${HEADER}\nكفتة,320,,,,,,,,,,`;
    const no = makeService({ teamPerms: ['orders.view'] });
    await expect(
      no.svc.importProducts(VENDOR_ID, 'emp-1', FILE(csv), false),
    ).rejects.toMatchObject({ status: 403 });
    expect(no.auditRows).toEqual([]);
    const { svc, auditRows } = makeService({ existing: [] });
    const out = await importOk(
      svc,
      'owner-1',
      FILE(csv),
      await confirmOpts(svc, 'owner-1', FILE(csv)),
    );
    await expect(
      svc.undoImportProducts(VENDOR_ID, 'stranger', out.batchId),
    ).rejects.toMatchObject({ status: 403 });
    expect(auditRows.map((r) => r.action)).toEqual(['product.imported']);
  });
});
