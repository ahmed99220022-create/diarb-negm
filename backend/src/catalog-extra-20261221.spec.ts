// Catalog-extra adversarial fixes (2026-12-21): 6 P1 + 15 P2 from
// diarb-negm-adv-extra-catalog-2026-12-21.md. Pure/unit + source pins
// (no DB): behaviour that needs Postgres (advisory locks, CAS, SQL
// ordering) is pinned at the source contract level here and must be
// re-proven in the frozen gate's e2e run.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import {
  parseCsv,
  parseXlsx,
  validateProductImport,
  zipStore,
  ProductImportFileError,
} from './catalog/product-excel';
import {
  assertAiImageDataUrl,
  createCloudflareAiImageProvider,
  type AiFetch,
} from './ai-image-cloudflare';

const catalog = fs.readFileSync(
  path.join(__dirname, 'catalog', 'catalog.module.ts'),
  'utf-8',
);
const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const CTX = { categoryName: 'مطاعم', categorySlug: 'restaurants' };

function xlsxWithSheet(sheetXml: string, sharedXml?: string): Buffer {
  const entries = [
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        '<workbook><sheets><sheet name="المنتجات" r:id="rId1"/></sheets></workbook>',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
    },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml) },
  ];
  if (sharedXml)
    entries.push({
      name: 'xl/sharedStrings.xml',
      data: Buffer.from(sharedXml),
    });
  return zipStore(entries);
}

describe('P1-1 XLSX linear scanner (no quadratic regex)', () => {
  it('20k unclosed <row> rejects fast instead of freezing', () => {
    const buf = xlsxWithSheet(
      `<worksheet><sheetData>${'<row>'.repeat(20_000)}</sheetData></worksheet>`,
    );
    const t0 = Date.now();
    expect(() => parseXlsx(buf)).toThrow(ProductImportFileError);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it('unclosed <si> and <c> reject fast too', () => {
    const si = xlsxWithSheet(
      '<worksheet><sheetData><row r="1"/></sheetData></worksheet>',
      `<sst>${'<si>'.repeat(20_000)}</sst>`,
    );
    expect(() => parseXlsx(si)).toThrow(ProductImportFileError);
    const c = xlsxWithSheet(
      `<worksheet><sheetData><row r="1">${'<c>'.repeat(20_000)}</row></sheetData></worksheet>`,
    );
    const t0 = Date.now();
    expect(() => parseXlsx(c)).toThrow(ProductImportFileError);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it('a normal sheet still parses', () => {
    const buf = xlsxWithSheet(
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>اسم المنتج</t></is></c><c r="B1"><v>10</v></c></row></sheetData></worksheet>',
    );
    expect(parseXlsx(buf)).toEqual([['اسم المنتج', '10']]);
  });
});

describe('P2-7/8/9 Excel validation', () => {
  it('manual mapping onto an auto-detected column is refused', () => {
    const grid = [
      ['اسم المنتج', 'السعر', 'ملاحظات'],
      ['عسل', '100', 'x'],
    ];
    // description -> column 1 (the detected price column)
    expect(() =>
      validateProductImport(grid, { ...CTX, mapping: { description: 1 } }),
    ).toThrow(/نفس العمود مربوط بحقلين/);
    // remapping price itself to another column frees column 1
    const ok = validateProductImport(
      [
        ['اسم المنتج', 'السعر', 'سعر آخر', 'وصف'],
        ['عسل', '100', '120', 'طبيعي'],
      ],
      { ...CTX, mapping: { price: 2, description: 3 } },
    );
    expect(ok.valid[0].data.price).toBe(120);
  });
  it('oldPrice equal after rounding is refused (no fake discount)', () => {
    const out = validateProductImport(
      [
        ['اسم المنتج', 'السعر', 'السعر قبل الخصم'],
        ['عسل', '10.005', '10.006'],
      ],
      CTX,
    );
    expect(out.valid).toHaveLength(0);
    expect(out.errors[0].errors.join(' ')).toMatch(/أكبر من السعر الحالي/);
  });
  it('CSV million-comma row is capped during the scan', () => {
    const t0 = Date.now();
    expect(() => parseCsv('a' + ','.repeat(500_000))).toThrow(
      ProductImportFileError,
    );
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(() => parseCsv('x'.repeat(20_000))).toThrow(ProductImportFileError);
  });
  it('row errors never echo a giant cell whole', () => {
    const out = validateProductImport(
      [
        ['اسم المنتج', 'السعر'],
        ['عسل', 'ز'.repeat(5000)],
      ],
      CTX,
    );
    expect(out.errors[0].errors.join(' ').length).toBeLessThan(300);
  });
});

describe('P2-13 AI provider image gate', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  it('SVG / mismatched / giant data URLs are refused', () => {
    expect(() =>
      assertAiImageDataUrl(
        `data:image/svg+xml;base64,${Buffer.from('<svg onload=1>').toString('base64')}`,
      ),
    ).toThrow();
    expect(() =>
      assertAiImageDataUrl(`data:image/png;base64,${jpeg.toString('base64')}`),
    ).toThrow();
    const giant = Buffer.concat([jpeg, Buffer.alloc(6 * 1024 * 1024)]);
    expect(() =>
      assertAiImageDataUrl(
        `data:image/jpeg;base64,${giant.toString('base64')}`,
      ),
    ).toThrow();
    expect(
      assertAiImageDataUrl(`data:image/jpeg;base64,${jpeg.toString('base64')}`),
    ).toContain('data:image/jpeg;base64,');
  });
  it('model path segments are encoded, dot-segments refused', async () => {
    let seenUrl = '';
    const fetchFn: AiFetch = (url) => {
      seenUrl = url;
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: () =>
          Promise.resolve({
            result: {
              image:
                'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC',
            },
          }),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      });
    };
    const p = createCloudflareAiImageProvider(
      { accountId: 'a', apiToken: 't', model: '@cf/x y?z=1' },
      fetchFn,
    );
    await p.generate('p', new AbortController().signal);
    expect(seenUrl).toContain('/ai/run/@cf/x%20y%3Fz%3D1'); // @ is path-safe; space/?/= encoded
    const evil = createCloudflareAiImageProvider(
      { accountId: 'a', apiToken: 't', model: '../accounts/evil' },
      fetchFn,
    );
    await expect(
      evil.generate('p', new AbortController().signal),
    ).rejects.toThrow();
  });
});

describe('catalog service contracts (source pins)', () => {
  it('P1-2 listVendorProducts has the category gate', () => {
    const seg = catalog.slice(
      catalog.indexOf('async listVendorProducts('),
      catalog.indexOf('async listProducts('),
    );
    expect(seg).toContain('isCategoryActive(cat)');
    expect(seg).toContain('scopedStaffMayAccessVendor');
    // Residual fix 2026-12-22: the ordering itself was already correct
    // in listVendorProducts (menuSection/sortOrder ASC, createdAt/id
    // DESC) but written multi-line, so the old single-line pin could
    // never match. Normalise whitespace only — keys, directions and
    // their sequence stay pinned exactly.
    expect(seg.replace(/\s+/g, ' ')).toContain(
      "order: { menuSection: 'ASC', sortOrder: 'ASC', createdAt: 'DESC', id: 'DESC', }",
    );
  });
  it('P1-6 no JS full-catalog path remains in vendor/product lists', () => {
    expect(catalog).not.toContain('const dbPage');
    expect(catalog).not.toContain('paginateArray(');
    expect(catalog).toContain('f."targetType" = \'vendor\'');
    expect(catalog).toContain('f."targetType" = \'product\'');
    expect(catalog).toContain('qb.limit(pg.take).offset(pg.skip)');
    expect(catalog).toContain('pg_advisory_xact_lock');
  });
  it('P1-3/P2-10/P2-11 import: empty onlyRows, fingerprint, in-tx skip', () => {
    expect(catalog).toContain('options.onlyRows.length === 0');
    // Residual fix 2026-12-22: spec stale, not a product defect.
    // Notify7 (df3dd2a0) replaced the inline
    // `fingerprint: this.importFingerprint(` return with a
    // previewFingerprint variable so the same value is ALSO stored
    // server-side and required at confirm — strictly stronger than
    // the old literal. Pin the whole binding segment-scoped instead:
    // preview computes, stores and returns one fingerprint; confirm
    // requires it, recomputes/compares it, and demands the stored
    // record from the same actor. Removing any leg fails this pin.
    const preview = catalog.slice(
      catalog.indexOf('async previewImportProducts('),
      catalog.indexOf('async importProducts('),
    );
    expect(preview).toContain(
      'const previewFingerprint = this.importFingerprint(',
    );
    expect(preview.replace(/\s+/g, ' ')).toContain(
      'await this.storeImportPreviewRecord( vendorId, ownerId, previewFingerprint,',
    );
    expect(preview).toContain('fingerprint: previewFingerprint,');
    const confirm = catalog.slice(
      catalog.indexOf('async importProducts('),
      catalog.indexOf('private async storeImportPreviewRecord('),
    );
    expect(confirm).toContain(
      'options.fingerprint !== this.importFingerprint(file, effective)',
    );
    expect(confirm.replace(/\s+/g, ' ')).toContain(
      'const previewRecord = await this.importPreviewRecord( vendorId, options.fingerprint, );',
    );
    expect(confirm).toContain('previewRecord.actorId !== ownerId');
    expect(catalog).toContain('product-import:${vendorId}');
    expect(catalog).toContain('ai-image:${dayKey}'); // assistant global day lock (activity+owner+global caps)
  });
  it('P1-4/P1-5/P2-14 AI reservation, CAS claim, retention', () => {
    expect(catalog).toContain("state: 'generating'");
    expect(catalog).toContain("finish({ state: 'failed', imageData: null })");
    expect(catalog).toContain('claimAiImageDecision');
    expect(catalog).toContain("{ id: row.id, state: 'preview' }");
    expect(catalog).toContain('assertAiImageDataUrl(imageUrl)');
  });
  it('P2-1/2/6 orphan 404, owner-phone oracle removed (adv5), compare/drugs folded', () => {
    expect(catalog).toContain("if (!v && caller?.role !== 'admin')");
    // ADV5 catalog P2-2 supersedes the exact-phone confirmation:
    // no owner-phone match for strangers at all.
    expect(catalog).not.toContain('phoneExact');
    expect(catalog).not.toContain('u.phone LIKE :like)))`');
    expect(catalog).toContain('c."isActive" IS NOT FALSE');
    expect(catalog).not.toContain('c."isActive" = true');
  });
  it('P2-12 per-operation guard permissions', () => {
    expect(catalog).toContain("@RequireProductPerm('products.update')");
    expect(catalog).toContain("@RequireProductPerm('products.delete')");
    expect(catalog).toContain('platformOptionVeto(this.ds, user.id, [perm])');
  });
  it('migration carries generating/failed + RLS + indexes, chained', () => {
    const mig = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        'migrations',
        'catalog-extra-ai-image-states.sql',
      ),
      'utf-8',
    );
    expect(mig).toContain("'generating'");
    expect(mig).toContain("'failed'");
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    // Residual fix 2026-12-22: IDX_ai_image_variants_vendor_day is
    // owned by the earlier ai-product-image-variants.sql (which also
    // enables RLS on the table); catalog-extra deliberately does not
    // re-create it because verify-chain forbids duplicate index names
    // across chain files. The old pin read the wrong file. Pin the
    // real creation, the absence of a duplicate here, and chain order
    // (owner migration before catalog-extra) instead.
    const ownerMig = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'ai-product-image-variants.sql'),
      'utf-8',
    );
    expect(ownerMig).toContain(
      'CREATE INDEX IF NOT EXISTS "IDX_ai_image_variants_vendor_day"',
    );
    expect(ownerMig).toContain('ENABLE ROW LEVEL SECURITY');
    expect(mig).not.toContain('CREATE INDEX');
    const chain = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf-8',
    );
    expect(chain).toContain('catalog-extra-ai-image-states.sql');
    expect(chain.indexOf('ai-product-image-variants.sql')).toBeLessThan(
      chain.indexOf('catalog-extra-ai-image-states.sql'),
    );
    expect(chain.indexOf('catalog-extra-ai-image-states.sql')).toBeLessThan(
      chain.indexOf('rls-deny-all-tables.sql'),
    );
  });
});

describe('frontend contracts', () => {
  it('P2-4 matchAr: «1» and «ال» match nothing, real terms still work', () => {
    const start = html.indexOf('function normAr(');
    const end = html.indexOf('function dnSearchGoBiz(');
    const sandbox: Record<string, unknown> = { console };
    vm.createContext(sandbox);
    vm.runInContext(html.slice(start, end), sandbox);
    const matchAr = sandbox.matchAr as (h: string, q: string) => boolean;
    expect(matchAr('سوبر ماركت النور', '1')).toBe(false);
    expect(matchAr('الإعلانات المبوبة', 'ال')).toBe(false);
    expect(matchAr('سوبر ماركت النور', 'ماركت')).toBe(true);
    expect(matchAr('الإعلانات المبوبة', 'اعلانات')).toBe(true);
  });
  it('P1-3/P2-11 import confirm guards + fingerprint echo', () => {
    expect(html).toContain('__prodImportMappingDirty');
    expect(html).toContain('مفيش صفوف مختارة للاستيراد');
    expect(html).toContain('fingerprint: (pv.data && pv.data.fingerprint)');
  });
  it('P2-3 incomplete catalog is declared in search', () => {
    expect(html).toContain('__dnCatalogTruncated');
    expect(html).toContain('__dnProductsFailed');
    expect(html).toContain('dnCatalogIncomplete()');
    expect(html).toContain('النتائج دي ممكن تكون ناقصة');
  });
  it('P2-15 AI pending exact-product + stale-context guards', () => {
    // Assistant matched-pending + context guard supersede the
    // exact-product/bizAtStart spelling with the same semantics.
    expect(html).toContain('x.productId === prod : !x.productId');
    expect(html).toContain('aiImgCtxOk');
  });
});
