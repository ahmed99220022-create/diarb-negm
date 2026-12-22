// لافتة صورة AI عند خطأ DB — fail-closed (2026-12-22).
// aiImageUrlIsGenerated كان يعيد false عند خطأ قاعدة البيانات
// (fail-open): إنشاء/استيراد/تعديل صورة مولّدة معتمدة أثناء عطل
// كان ينشرها بلا لافتة «صورة مولّدة بالذكاء الاصطناعي» صامتًا.
// السلوك الصحيح: رفض العملية قبل أي حفظ (503 + إعادة محاولة) —
// لا نشر بلا لافتة، ولا لافتة مزوّرة لصورة عادية، والمسار السليم
// كما هو. Synthetic فقط: مستودعات وهمية، بلا DB/HTTP.
import { readFileSync } from 'fs';
import { join } from 'path';
import { ServiceUnavailableException } from '@nestjs/common';
import { CatalogService } from './catalog/catalog.module';
import { AiProductImageVariant } from './entities';

const VENDOR = '11111111-1111-4111-8111-111111111111';
const OWNER = '33333333-3333-4333-8333-333333333333';
const PRODUCT = '44444444-4444-4444-8444-444444444444';
const AI_URL = 'https://cdn.example/product/ai.png';
const PLAIN_URL = 'https://example.com/plain.jpg';

type Row = Record<string, unknown>;
type Svc = Row & {
  aiImageUrlIsGenerated: (v: string, u: unknown) => Promise<boolean>;
  createProduct: (
    v: string,
    o: string,
    dto: Row,
  ) => Promise<Row & { imageAiGenerated?: boolean }>;
  updateProduct: (id: string, o: string, dto: Row) => Promise<Row>;
};

function makeService(findOne: jest.Mock, productOver: Row = {}) {
  const svc = Object.create(CatalogService.prototype) as Svc;
  const saved: Row[] = [];
  const product: Row = {
    id: PRODUCT,
    vendorId: VENDOR,
    categoryId: 'cat-1',
    nameAr: 'كفتة مشوية',
    description: 'كفتة على الفحم',
    price: 320,
    oldPrice: null,
    imageUrl: AI_URL,
    imageAiGenerated: true,
    stock: 10,
    quantityType: 'limited',
    kind: 'product',
    isAvailable: true,
    sizes: null,
    sizePrices: null,
    extras: null,
    menuSection: null,
    menuSectionEn: null,
    batchCode: null,
    ...productOver,
  };
  const variantRepo = {
    findOne,
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  svc.vendors = {
    findOne: () =>
      Promise.resolve({
        id: VENDOR,
        ownerId: OWNER,
        status: 'approved',
        categoryId: 'cat-1',
      }),
  };
  svc.cats = {
    findOne: () =>
      Promise.resolve({ id: 'cat-1', slug: 'restaurants', nameAr: 'مطاعم' }),
  };
  svc.users = {
    findOne: () => Promise.resolve({ id: OWNER, role: 'vendor' }),
  };
  svc.people = { assertFirstSubscriptionPaid: () => Promise.resolve() };
  svc.products = {
    findOne: () => Promise.resolve(product),
    create: (x: Row) => ({ id: PRODUCT, ...x }),
    save: jest.fn((x: Row) => {
      saved.push(x);
      return Promise.resolve(x);
    }),
  };
  svc.ds = {
    isInitialized: false,
    getRepository: (e: unknown) =>
      e === AiProductImageVariant
        ? variantRepo
        : { findOne: () => Promise.resolve(null) },
    transaction: jest.fn(
      async (
        cb: (tx: {
          findOne: () => Promise<Row>;
          save: (x: Row) => Promise<Row>;
        }) => Promise<Row>,
      ) =>
        cb({
          findOne: () => Promise.resolve({ ...product }),
          save: (x: Row) => {
            saved.push(x);
            return Promise.resolve(x);
          },
        }),
    ),
  };
  svc.writeAudit = jest.fn(() => Promise.resolve());
  svc.cleanupProductPhoto = jest.fn(() => Promise.resolve());
  svc.stockWatch = { noteStockChange: () => Promise.resolve() };
  return { svc, saved, product, variantRepo };
}

const dbDown = () =>
  jest.fn(() => Promise.reject(new Error('synthetic db outage')));
const approvedOnly = () =>
  jest.fn(({ where }: { where: Row }) =>
    Promise.resolve(
      where.state === 'approved' && where.publishedUrl === AI_URL
        ? { id: 'variant-1' }
        : null,
    ),
  );

const createDto = (imageUrl: string, extra: Row = {}): Row => ({
  nameAr: 'كفتة مشوية',
  description: 'كفتة على الفحم',
  price: 320,
  categoryId: 'cat-1',
  imageUrl,
  stock: 5,
  ...extra,
});

describe('AI image flag fail-closed on DB error (2026-12-22)', () => {
  it('DB error rejects 503 instead of returning false (no silent label loss)', async () => {
    const { svc } = makeService(dbDown());
    const err = await svc
      .aiImageUrlIsGenerated(VENDOR, AI_URL)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    expect(String((err as Error).message)).toContain('حاول مرة أخرى');
  });

  it('healthy path unchanged: approved=true, ordinary=false, empty=false without DB', async () => {
    const findOne = approvedOnly();
    const { svc } = makeService(findOne);
    await expect(svc.aiImageUrlIsGenerated(VENDOR, AI_URL)).resolves.toBe(true);
    await expect(svc.aiImageUrlIsGenerated(VENDOR, PLAIN_URL)).resolves.toBe(
      false,
    );
    const calls = findOne.mock.calls.length;
    await expect(svc.aiImageUrlIsGenerated(VENDOR, '')).resolves.toBe(false);
    await expect(svc.aiImageUrlIsGenerated(VENDOR, null)).resolves.toBe(false);
    await expect(svc.aiImageUrlIsGenerated(VENDOR, 42)).resolves.toBe(false);
    expect(findOne.mock.calls.length).toBe(calls);
  });

  it('createProduct: DB error refuses before save — nothing published unlabeled', async () => {
    const { svc, saved } = makeService(dbDown());
    await expect(
      svc.createProduct(VENDOR, OWNER, createDto(AI_URL)),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(saved).toHaveLength(0);
    expect((svc.products as { save: jest.Mock }).save).not.toHaveBeenCalled();
  });

  it('createProduct healthy: label derived from provenance, never mass-assigned', async () => {
    // Approved AI image + vendor tries to strip the label -> stays true.
    const a = makeService(approvedOnly());
    const ai = await a.svc.createProduct(
      VENDOR,
      OWNER,
      createDto(AI_URL, { imageAiGenerated: false }),
    );
    expect(ai.imageAiGenerated).toBe(true);
    // Ordinary photo + vendor tries to forge the label -> stays false.
    const b = makeService(approvedOnly());
    const plain = await b.svc.createProduct(
      VENDOR,
      OWNER,
      createDto(PLAIN_URL, { imageAiGenerated: true }),
    );
    expect(plain.imageAiGenerated).toBe(false);
  });

  it('updateProduct: DB error refuses before transaction, stored label untouched', async () => {
    const { svc, saved, product } = makeService(dbDown());
    await expect(
      svc.updateProduct(PRODUCT, OWNER, { imageUrl: PLAIN_URL }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(
      (svc.ds as { transaction: jest.Mock }).transaction,
    ).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
    // The in-memory row never had its label stripped either.
    expect(product.imageAiGenerated).toBe(true);
  });

  it('updateProduct healthy: switching to ordinary photo clears label via save', async () => {
    const { svc, saved } = makeService(approvedOnly());
    const out = await svc.updateProduct(PRODUCT, OWNER, {
      imageUrl: PLAIN_URL,
      imageAiGenerated: true,
    });
    expect(out.imageAiGenerated).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0].imageAiGenerated).toBe(false);
  });

  it('updateProduct healthy: switching to approved AI image sets label', async () => {
    const { svc, saved } = makeService(approvedOnly(), {
      imageUrl: PLAIN_URL,
      imageAiGenerated: false,
    });
    const out = await svc.updateProduct(PRODUCT, OWNER, {
      imageUrl: AI_URL,
    });
    expect(out.imageAiGenerated).toBe(true);
    expect(saved[0].imageAiGenerated).toBe(true);
  });

  it('updateProduct: unchanged image keeps label without provenance query', async () => {
    const findOne = dbDown();
    const { svc } = makeService(findOne);
    const out = await svc.updateProduct(PRODUCT, OWNER, {
      imageUrl: AI_URL,
      price: 330,
    });
    expect(out.imageAiGenerated).toBe(true);
    expect(findOne).not.toHaveBeenCalled();
  });

  it('createProduct healthy: spaced approved AI url still labelled', async () => {
    const { svc } = makeService(approvedOnly());
    const out = await svc.createProduct(
      VENDOR,
      OWNER,
      createDto(`  ${AI_URL}  `),
    );
    expect(out.imageAiGenerated).toBe(true);
    expect(out.imageUrl).toBe(AI_URL);
  });

  it('import caller: provenance check runs before the import transaction, unswallowed', () => {
    const catalog = readFileSync(
      join(__dirname, 'catalog', 'catalog.module.ts'),
      'utf8',
    );
    const importStart = catalog.indexOf('async importProducts(');
    expect(importStart).toBeGreaterThan(-1);
    const checkAt = catalog.indexOf(
      'await this.aiImageUrlIsGenerated(vendorId, data.imageUrl)',
      importStart,
    );
    const txAt = catalog.indexOf(
      'const outcome = await this.ds.transaction(',
      importStart,
    );
    expect(checkAt).toBeGreaterThan(importStart);
    expect(txAt).toBeGreaterThan(checkAt);
    // No caller may swallow the refusal back into a false label.
    expect(catalog).not.toContain(
      'aiImageUrlIsGenerated(vendorId, data.imageUrl).catch',
    );
    expect(catalog).not.toMatch(/aiImageUrlIsGenerated\([^)]*\)\.catch/);
  });
});
