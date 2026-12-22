// صورة المنتج بالذكاء الاصطناعي — تركيب الواجهة والحفظ المعلّق
// (أحمد 2026-12-15): البوابة مقفولة افتراضيًا فلا شبكة ولا صفوف؛
// التوليد يحفظ preview ولا ينشر؛ الموافقة الصريحة وحدها تنشر على
// المنتج؛ الرفض لا ينشر أبدًا؛ الحصة اليومية دائمة من الصفوف؛
// نشاط تاني لا يقرأ ولا يقرر في صورة مش بتاعته.
import { readFileSync } from 'fs';
import { join } from 'path';
import { CatalogService } from './catalog/catalog.module';
import { AiProductImageVariant } from './entities';

const VENDOR = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const PRODUCT = '44444444-4444-4444-8444-444444444444';
// PNG 1x1 حقيقي حتى يمر فحص محتوى الرفع عند الموافقة.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAACwUlEQVR4nO3TMQ0AMAzAsPIHMCQDMViD0SOWDCBP5t0DWbNeAIsMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYA0A5BmANIMQJoBSDMAaQYgzQCkGYC0D0bkHw8PQOE1AAAAAElFTkSuQmCC';

type VariantRow = Record<string, unknown> & {
  id?: string;
  vendorId?: string;
  dayKey?: string;
  state?: string;
  publishedUrl?: string;
};
type ProductRow = { id: string; vendorId: string; imageUrl: string };
type AiResult = {
  state: string;
  enabled?: boolean;
  publishable: boolean;
  labelAr: string;
  variantId: string;
  imageUrl: string | null;
};
type AiStatus = {
  state: string;
  enabled: boolean;
  pending: unknown[];
  quotaRemaining: number;
};
type SvcApi = {
  vendors: unknown;
  cats: unknown;
  products: unknown;
  ds: unknown;
  uploads: { uploadPhoto: jest.Mock };
  aiImageStatus: (vendorId: string, ownerId: string) => Promise<AiStatus>;
  generateAiProductImage: (
    vendorId: string,
    ownerId: string,
    body: unknown,
  ) => Promise<AiResult>;
  approveAiProductImage: (
    vendorId: string,
    variantId: string,
    ownerId: string,
  ) => Promise<AiResult>;
  rejectAiProductImage: (
    vendorId: string,
    variantId: string,
    ownerId: string,
  ) => Promise<AiResult>;
};
type Where = {
  where: {
    id?: string;
    vendorId?: string;
    dayKey?: string;
    state?: string;
    publishedUrl?: string;
  };
};

function makeSvc() {
  const variants: VariantRow[] = [];
  const product: ProductRow = {
    id: PRODUCT,
    vendorId: VENDOR,
    imageUrl: 'https://old.example/x.jpg',
  };
  const repo = {
    count: ({ where }: Where) =>
      Promise.resolve(
        variants.filter(
          (r) =>
            (where.vendorId === undefined || r.vendorId === where.vendorId) &&
            (where.dayKey === undefined || r.dayKey === where.dayKey) &&
            (where.state === undefined || r.state === where.state),
        ).length,
      ),
    find: ({ where }: Where) =>
      Promise.resolve(
        variants.filter(
          (r) =>
            (where.vendorId === undefined || r.vendorId === where.vendorId) &&
            (where.state === undefined || r.state === where.state),
        ),
      ),
    findOne: ({ where }: Where) =>
      Promise.resolve(
        variants.find(
          (r) =>
            (where.id === undefined || r.id === where.id) &&
            (where.vendorId === undefined || r.vendorId === where.vendorId) &&
            (where.state === undefined || r.state === where.state) &&
            (where.publishedUrl === undefined ||
              r.publishedUrl === where.publishedUrl),
        ) ?? null,
      ),
    update: (
      criteria: { id: string; state?: string },
      patch: Record<string, unknown>,
    ) => {
      const r = variants.find(
        (x) =>
          x.id === criteria.id &&
          (criteria.state === undefined || x.state === criteria.state),
      );
      if (!r) return Promise.resolve({ affected: 0 });
      Object.assign(r, patch);
      return Promise.resolve({ affected: 1 });
    },
    create: (x: VariantRow): VariantRow => ({
      id: `55555555-5555-4555-8555-${String(variants.length + 1).padStart(12, '0')}`,
      createdAt: new Date(),
      ...x,
    }),
    save: (r: VariantRow) => {
      const i = variants.findIndex((x) => x.id === r.id);
      if (i >= 0) variants[i] = r;
      else variants.push(r);
      return Promise.resolve(r);
    },
    // Catalog-extra: conditional UPDATE (CAS) — matches every
    // criterion field, replaces the stored row (never mutates the
    // caller's object, like a real DB round-trip).
    update: (
      criteria: Record<string, unknown>,
      partial: Record<string, unknown>,
    ) => {
      const i = variants.findIndex((x) =>
        Object.entries(criteria).every(
          ([k, v]) => (x as Record<string, unknown>)[k] === v,
        ),
      );
      if (i < 0) return Promise.resolve({ affected: 0 });
      variants[i] = { ...variants[i], ...partial };
      return Promise.resolve({ affected: 1 });
    },
  };
  const svc = Object.create(CatalogService.prototype) as SvcApi;
  svc.vendors = {
    findOne: ({ where }: Where) =>
      Promise.resolve(
        where.id === VENDOR
          ? {
              id: VENDOR,
              ownerId: OWNER,
              status: 'approved',
              categoryId: 'cat-1',
            }
          : null,
      ),
  };
  svc.cats = {
    findOne: () =>
      Promise.resolve({ id: 'cat-1', nameAr: 'مطاعم', slug: 'food' }),
  };
  svc.products = {
    findOne: ({ where }: Where) =>
      Promise.resolve(where.id === PRODUCT ? product : null),
    save: (p: ProductRow) => Promise.resolve(p),
    // Notify7 P2-6: partial update of image fields only.
    update: (
      criteria: Record<string, unknown>,
      patch: Record<string, unknown>,
    ) => {
      if (criteria.id !== PRODUCT) return Promise.resolve({ affected: 0 });
      Object.assign(product, patch);
      return Promise.resolve({ affected: 1 });
    },
  };
  // Notify7 P1-1: attestation audit row is mandatory (not swallowed).
  (svc as unknown as { audit: unknown }).audit = {
    create: (x: Record<string, unknown>) => x,
    save: (x: Record<string, unknown>) => Promise.resolve(x),
  };
  svc.ds = {
    getRepository: (e: unknown) =>
      e === AiProductImageVariant
        ? repo
        : { findOne: () => Promise.resolve(null) },
    // Catalog-extra P1-4: quota reservation runs in a transaction
    // under an advisory lock; the fake runs it inline.
    transaction: (
      cb: (manager: {
        query: () => Promise<unknown[]>;
        getRepository: () => typeof repo;
      }) => Promise<unknown>,
    ) =>
      cb({
        query: () => Promise.resolve([]),
        getRepository: () => repo,
      }),
    query: () => Promise.resolve([]),
  };
  svc.uploads = {
    uploadPhoto: jest.fn(() =>
      Promise.resolve({
        url: 'https://cdn.example/product/ai.png',
      }),
    ),
  };
  return { svc, variants, product };
}

const ENV_KEYS = [
  'AI_PRODUCT_IMAGE_ENABLED',
  'AI_PRODUCT_IMAGE_PROVIDER',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_WORKERS_AI_TOKEN',
  'AI_PRODUCT_IMAGE_DAILY_LIMIT',
  'AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION',
  'AI_IMAGE_ATTESTATION_APPROVED_BY',
  'AI_IMAGE_ATTESTATION_APPROVED_AT',
  'AI_IMAGE_ATTESTATION_SCOPE',
  'AI_IMAGE_ATTESTATION_EXPIRES_AT',
];
let savedEnv: Record<string, string | undefined>;
let savedFetch: typeof fetch;
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  savedFetch = globalThis.fetch;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = savedFetch;
});
function enable(fetchImpl: unknown) {
  process.env.AI_PRODUCT_IMAGE_ENABLED = 'true';
  // Notify7/8 P1-1: recorded owner-approved self-attestation.
  process.env.AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION = 'true';
  process.env.AI_IMAGE_ATTESTATION_APPROVED_BY = 'platform-owner';
  process.env.AI_IMAGE_ATTESTATION_APPROVED_AT = '2026-12-20T00:00:00Z';
  process.env.AI_IMAGE_ATTESTATION_SCOPE = 'all';
  process.env.AI_PRODUCT_IMAGE_PROVIDER = 'cloudflare';
  process.env.CLOUDFLARE_ACCOUNT_ID = 'acct';
  process.env.CLOUDFLARE_WORKERS_AI_TOKEN = 'tok';
  globalThis.fetch = fetchImpl as typeof fetch;
}
const okFetch = () =>
  Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: () => Promise.resolve({ result: { image: PNG_B64 } }),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });

describe('ai image UI + pending persistence (OFF gate)', () => {
  it('disabled by default: status disabled, generate makes no row and no network', async () => {
    const { svc, variants } = makeSvc();
    const fetchMock = jest.fn(() => Promise.reject(new Error('network!')));
    globalThis.fetch = fetchMock;
    const st = await svc.aiImageStatus(VENDOR, OWNER);
    expect(st.state).toBe('disabled');
    expect(st.enabled).toBe(false);
    const r = await svc.generateAiProductImage(VENDOR, OWNER, {
      nameAr: 'كفتة',
    });
    expect(r.state).toBe('disabled');
    expect(r.publishable).toBe(false);
    expect(variants).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('enabled: generation persists preview only, product image untouched', async () => {
    const { svc, variants, product } = makeSvc();
    enable(okFetch);
    const r = await svc.generateAiProductImage(VENDOR, OWNER, {
      nameAr: 'كفتة مشوية',
      productId: PRODUCT,
    });
    expect(r.state).toBe('preview');
    expect(r.publishable).toBe(false);
    expect(r.labelAr).toContain('بانتظار موافقتك');
    expect(variants).toHaveLength(1);
    expect(variants[0].state).toBe('preview');
    expect(product.imageUrl).toBe('https://old.example/x.jpg');
    const st = await svc.aiImageStatus(VENDOR, OWNER);
    expect(st.pending).toHaveLength(1);
    expect(st.quotaRemaining).toBe(2);
  });

  it('approve publishes via storage onto the product; second decision refused', async () => {
    const { svc, product } = makeSvc();
    enable(okFetch);
    const r = await svc.generateAiProductImage(VENDOR, OWNER, {
      nameAr: 'كفتة',
      productId: PRODUCT,
    });
    const a = await svc.approveAiProductImage(
      VENDOR,
      r.variantId,
      OWNER,
      false,
      {
        confirmNoPeopleOrBrands: true,
        confirmMatchesProduct: true,
      },
    );
    expect(a.state).toBe('approved');
    expect(a.publishable).toBe(true);
    expect(a.imageUrl).toBe('https://cdn.example/product/ai.png');
    expect(product.imageUrl).toBe('https://cdn.example/product/ai.png');
    await expect(
      svc.rejectAiProductImage(VENDOR, r.variantId, OWNER),
    ).rejects.toThrow(/اتاخد قرار/);
  });

  it('reject never publishes', async () => {
    const { svc, product, variants } = makeSvc();
    enable(okFetch);
    const r = await svc.generateAiProductImage(VENDOR, OWNER, {
      nameAr: 'كفتة',
      productId: PRODUCT,
    });
    const j = await svc.rejectAiProductImage(VENDOR, r.variantId, OWNER);
    expect(j.state).toBe('rejected');
    expect(j.imageUrl).toBeNull();
    expect(variants[0].publishedUrl).toBeUndefined();
    expect(product.imageUrl).toBe('https://old.example/x.jpg');
    expect(svc.uploads.uploadPhoto).not.toHaveBeenCalled();
  });

  it('durable daily quota from rows; other vendor cannot decide', async () => {
    const { svc } = makeSvc();
    enable(okFetch);
    process.env.AI_PRODUCT_IMAGE_DAILY_LIMIT = '1';
    const r = await svc.generateAiProductImage(VENDOR, OWNER, {
      nameAr: 'كفتة',
    });
    const r2 = await svc.generateAiProductImage(VENDOR, OWNER, {
      nameAr: 'كفتة',
    });
    expect(r2.state).toBe('quota_exhausted');
    await expect(
      svc.approveAiProductImage(OTHER, r.variantId, OWNER, false, {
        confirmNoPeopleOrBrands: true,
        confirmMatchesProduct: true,
      }),
    ).rejects.toThrow(/غير موجود|مش بتاعك/);
    await expect(
      svc.generateAiProductImage(VENDOR, OTHER, { nameAr: 'كفتة' }),
    ).rejects.toThrow(/مش بتاعك/);
  });

  it('migration creates the table with RLS in the same file, chained before the sweep', () => {
    const mig = join(__dirname, '..', 'migrations');
    const sql = readFileSync(
      join(mig, 'ai-product-image-variants.sql'),
      'utf8',
    );
    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS public\.ai_product_image_variants/,
    );
    expect(sql).toMatch(
      /ALTER TABLE public\.ai_product_image_variants ENABLE ROW LEVEL SECURITY/,
    );
    for (const f of ['run-all.sh', 'verify-chain.sh']) {
      const chain = readFileSync(join(mig, f), 'utf8');
      expect(chain.indexOf('ai-product-image-variants.sql')).toBeLessThan(
        chain.indexOf('rls-deny-all-tables.sql'),
      );
    }
  });

  it('frontend panel is wired into add/edit with approve-only publish', () => {
    const html = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(html).toContain('aiImgPanelHTML()');
    expect(html).toContain('/products/ai-image/status');
    expect(html).toContain('/products/ai-image/generate');
    expect(html).toContain('/approve');
    expect(html).toContain('بانتظار موافقتك قبل النشر');
    expect(html).toContain('min-height:44px');
  });
});
