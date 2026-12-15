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
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';

function makeSvc() {
  const variants: any[] = [];
  const product: any = { id: PRODUCT, vendorId: VENDOR, imageUrl: 'https://old.example/x.jpg' };
  const repo = {
    count: async ({ where }: any) => variants.filter(
      (r) => r.vendorId === where.vendorId && r.dayKey === where.dayKey).length,
    find: async ({ where }: any) => variants.filter(
      (r) => r.vendorId === where.vendorId && r.state === where.state),
    findOne: async ({ where }: any) => variants.find((r) => r.id === where.id) ?? null,
    create: (x: any) => ({
      id: `55555555-5555-4555-8555-${String(variants.length + 1).padStart(12, '0')}`, ...x,
    }),
    save: async (r: any) => {
      const i = variants.findIndex((x) => x.id === r.id);
      if (i >= 0) variants[i] = r; else variants.push(r);
      return r;
    },
  };
  const svc: any = Object.create(CatalogService.prototype);
  svc.vendors = {
    findOne: async ({ where }: any) => (where.id === VENDOR
      ? { id: VENDOR, ownerId: OWNER, status: 'approved', categoryId: 'cat-1' } : null),
  };
  svc.cats = { findOne: async () => ({ id: 'cat-1', nameAr: 'مطاعم', slug: 'food' }) };
  svc.products = {
    findOne: async ({ where }: any) => (where.id === PRODUCT ? product : null),
    save: async (p: any) => p,
  };
  svc.ds = { getRepository: (e: any) => (e === AiProductImageVariant ? repo : { findOne: async () => null }) };
  svc.uploads = {
    uploadPhoto: jest.fn(async () => ({ url: 'https://cdn.example/product/ai.png' })),
  };
  return { svc, variants, product };
}

const ENV_KEYS = [
  'AI_PRODUCT_IMAGE_ENABLED', 'AI_PRODUCT_IMAGE_PROVIDER',
  'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_WORKERS_AI_TOKEN',
  'AI_PRODUCT_IMAGE_DAILY_LIMIT',
];
let savedEnv: Record<string, string | undefined>;
let savedFetch: any;
beforeEach(() => {
  savedEnv = {}; for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  savedFetch = (globalThis as any).fetch;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  (globalThis as any).fetch = savedFetch;
});
function enable(fetchImpl: any) {
  process.env.AI_PRODUCT_IMAGE_ENABLED = 'true';
  process.env.AI_PRODUCT_IMAGE_PROVIDER = 'cloudflare';
  process.env.CLOUDFLARE_ACCOUNT_ID = 'acct';
  process.env.CLOUDFLARE_WORKERS_AI_TOKEN = 'tok';
  (globalThis as any).fetch = fetchImpl;
}
const okFetch = async () => ({
  ok: true, status: 200,
  headers: { get: () => 'application/json' },
  json: async () => ({ result: { image: PNG_B64 } }),
  arrayBuffer: async () => new ArrayBuffer(0),
});

describe('ai image UI + pending persistence (OFF gate)', () => {
  it('disabled by default: status disabled, generate makes no row and no network', async () => {
    const { svc, variants } = makeSvc();
    (globalThis as any).fetch = jest.fn(async () => { throw new Error('network!'); });
    const st = await svc.aiImageStatus(VENDOR, OWNER);
    expect(st.state).toBe('disabled'); expect(st.enabled).toBe(false);
    const r = await svc.generateAiProductImage(VENDOR, OWNER, { nameAr: 'كفتة' });
    expect(r.state).toBe('disabled'); expect(r.publishable).toBe(false);
    expect(variants).toHaveLength(0);
    expect((globalThis as any).fetch).not.toHaveBeenCalled();
  });

  it('enabled: generation persists preview only, product image untouched', async () => {
    const { svc, variants, product } = makeSvc();
    enable(okFetch);
    const r = await svc.generateAiProductImage(
      VENDOR, OWNER, { nameAr: 'كفتة مشوية', productId: PRODUCT });
    expect(r.state).toBe('preview'); expect(r.publishable).toBe(false);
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
    const r = await svc.generateAiProductImage(
      VENDOR, OWNER, { nameAr: 'كفتة', productId: PRODUCT });
    const a = await svc.approveAiProductImage(VENDOR, r.variantId, OWNER);
    expect(a.state).toBe('approved'); expect(a.publishable).toBe(true);
    expect(a.imageUrl).toBe('https://cdn.example/product/ai.png');
    expect(product.imageUrl).toBe('https://cdn.example/product/ai.png');
    await expect(svc.rejectAiProductImage(VENDOR, r.variantId, OWNER))
      .rejects.toThrow(/اتاخد قرار/);
  });

  it('reject never publishes', async () => {
    const { svc, product, variants } = makeSvc();
    enable(okFetch);
    const r = await svc.generateAiProductImage(
      VENDOR, OWNER, { nameAr: 'كفتة', productId: PRODUCT });
    const j = await svc.rejectAiProductImage(VENDOR, r.variantId, OWNER);
    expect(j.state).toBe('rejected'); expect(j.imageUrl).toBeNull();
    expect(variants[0].publishedUrl).toBeUndefined();
    expect(product.imageUrl).toBe('https://old.example/x.jpg');
    expect(svc.uploads.uploadPhoto).not.toHaveBeenCalled();
  });

  it('durable daily quota from rows; other vendor cannot decide', async () => {
    const { svc } = makeSvc();
    enable(okFetch);
    process.env.AI_PRODUCT_IMAGE_DAILY_LIMIT = '1';
    const r = await svc.generateAiProductImage(VENDOR, OWNER, { nameAr: 'كفتة' });
    const r2 = await svc.generateAiProductImage(VENDOR, OWNER, { nameAr: 'كفتة' });
    expect(r2.state).toBe('quota_exhausted');
    await expect(svc.approveAiProductImage(OTHER, r.variantId, OWNER))
      .rejects.toThrow(/غير موجود|مش بتاعك/);
    await expect(svc.generateAiProductImage(VENDOR, OTHER, { nameAr: 'كفتة' }))
      .rejects.toThrow(/مش بتاعك/);
  });

  it('migration creates the table with RLS in the same file, chained before the sweep', () => {
    const mig = join(__dirname, '..', 'migrations');
    const sql = readFileSync(join(mig, 'ai-product-image-variants.sql'), 'utf8');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.ai_product_image_variants/);
    expect(sql).toMatch(/ALTER TABLE public\.ai_product_image_variants ENABLE ROW LEVEL SECURITY/);
    for (const f of ['run-all.sh', 'verify-chain.sh']) {
      const chain = readFileSync(join(mig, f), 'utf8');
      expect(chain.indexOf('ai-product-image-variants.sql'))
        .toBeLessThan(chain.indexOf('rls-deny-all-tables.sql'));
    }
  });

  it('frontend panel is wired into add/edit with approve-only publish', () => {
    const html = readFileSync(join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
    expect(html).toContain('aiImgPanelHTML()');
    expect(html).toContain('/products/ai-image/status');
    expect(html).toContain('/products/ai-image/generate');
    expect(html).toContain('/approve');
    expect(html).toContain('بانتظار موافقتك قبل النشر');
    expect(html).toContain('min-height:44px');
  });
});
