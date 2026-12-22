// لافتة صورة AI عند خطأ DB — إثبات من الطرف للطرف على Postgres
// حقيقي synthetic (2026-12-22). يكمل spec الوحدة
// ai-image-flag-failopen-20261222 (مستودعات وهمية) بتشغيل فعلي:
// previewImportProducts ثم importProducts (confirm) بملف CSV حقيقي
// فيه صف صورة AI معتمدة وصف صورة عادية، مع حقن عطل مضبوط في
// اشتقاق اللافتة وحده (إعادة تسمية جدول ai_product_image_variants
// مؤقتًا داخل قاعدة synthetic مخصصة تُحذف بعد الاختبار) قبل
// معاملة الاستيراد وقبل تسجيل idempotency.
//
// المثبت هنا:
// 1) confirm أثناء العطل يرفض 503 برسالة عربية، وصفر منتجات /
//    صفر صفوف تدقيق / صفر سجلات idempotency-batch-latest تُحفظ،
//    وسجل المعاينة يبقى صالحًا.
// 2) بعد زوال العطل نفس المعاينة (نفس fingerprint) ونفس مفتاح
//    idempotency ينجحان: صف AI بلافتة true وصف عادي بلافتة
//    false في القاعدة، وتدقيق واحد، وإعادة التشغيل بنفس المفتاح
//    replay بلا منتجات جديدة.
// 3) createProduct: صورة AI معتمدة true، عادية false، وأثناء
//    العطل إنشاء بصورة يرفض 503 بلا حفظ، وإنشاء بلا صورة ينجح
//    (لا استعلام مصدرية أصلًا) بلافتة false.
// 4) updateProduct: تبديل عادية→AI يضع اللافتة، AI→عادية يمسحها،
//    وأثناء العطل تبديل الصورة يرفض 503 والصف المخزن لا يتغير،
//    وتعديل سعر بلا تغيير صورة ينجح أثناء العطل ويحتفظ باللافتة.
//
// حدود صريحة: بوابة الاشتراك الأول (people) وpush/uploads/
// favorites/stockWatch بدائل صامتة — ليست موضوع الإثبات؛ كل
// المستودعات والمعاملات وadvisory lock وسجلات app_config حقيقية
// على Postgres. لا HTTP، لا مزود AI، لا بيانات حقيقية. قاعدة
// البيانات مخصصة لهذا الـspec (تُنشأ وتُحذف هنا) فلا تلمس قاعدة
// البذرة في harness الـe2e ولا أي قاعدة أخرى.
import { ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CatalogService } from '../src/catalog/catalog.module';
import { PRODUCT_IMPORT_HEADERS } from '../src/catalog/product-excel';
import {
  AiProductImageVariant,
  ALL_ENTITIES,
  AppConfig,
  AuditLog,
  BookableResource,
  Category,
  Notification,
  Product,
  Subscription,
  SubscriptionPlan,
  User,
  Vendor,
} from '../src/entities';

const AI_URL = 'https://cdn.example/product/ai-approved.png';
const PLAIN_URL = 'https://example.com/plain-photo.jpg';
const HEADER = PRODUCT_IMPORT_HEADERS.join(',');
const IDEM_KEY = 'ai-flag-import-e2e-20261222';

function dbConfig(database: string) {
  return {
    type: 'postgres' as const,
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USER ?? 'diarbnegm',
    password: process.env.DB_PASSWORD ?? 'diarbnegm_dev',
    database,
  };
}

describe('AI image flag import/create/update on real PG (2026-12-22)', () => {
  const dbName = `ai_flag_import_e2e_${process.pid}`;
  let ds: DataSource;
  let svc: CatalogService;
  let ownerId: string;
  let vendorId: string;
  let categoryId: string;

  const productsOf = () =>
    ds.getRepository(Product).find({ where: { vendorId } });
  const auditCount = () => ds.getRepository(AuditLog).count();
  const configKeys = async () =>
    (await ds.getRepository(AppConfig).find()).map((r) => r.key).sort();

  /** حقن العطل: جدول المتغيرات وحده يختفي، فاستعلام المصدرية
   *  يفشل بخطأ DB حقيقي (relation does not exist) بينما بقية
   *  القاعدة (vendor/products/app_config/audit) سليمة. */
  async function breakVariantTable() {
    await ds.query(
      'ALTER TABLE ai_product_image_variants RENAME TO ai_product_image_variants_hidden',
    );
  }
  async function restoreVariantTable() {
    await ds.query(
      'ALTER TABLE ai_product_image_variants_hidden RENAME TO ai_product_image_variants',
    );
  }
  async function expect503(p: Promise<unknown>) {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    expect(String((err as Error).message)).toContain('ما اتحفظش حاجة');
    expect(String((err as Error).message)).toContain('حاول مرة أخرى');
  }

  beforeAll(async () => {
    const admin = new DataSource(dbConfig('postgres'));
    await admin.initialize();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
    await admin.destroy();

    ds = new DataSource({
      ...dbConfig(dbName),
      entities: ALL_ENTITIES,
      synchronize: true,
      logging: false,
    });
    await ds.initialize();

    const owner = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        fullName: 'تاجر اختبار synthetic',
        passwordHash: 'synthetic-not-a-real-hash',
        role: 'vendor',
        status: 'active',
      }),
    );
    ownerId = owner.id;
    const cat = await ds.getRepository(Category).save(
      ds.getRepository(Category).create({
        nameAr: 'مطاعم',
        slug: 'restaurants',
        isActive: true,
      }),
    );
    categoryId = cat.id;
    const vendor = await ds.getRepository(Vendor).save(
      ds.getRepository(Vendor).create({
        ownerId,
        nameAr: 'مطعم اختبار synthetic',
        categoryId,
        status: 'approved',
      }),
    );
    vendorId = vendor.id;
    await ds.getRepository(AiProductImageVariant).save(
      ds.getRepository(AiProductImageVariant).create({
        vendorId,
        requestedBy: ownerId,
        state: 'approved',
        provider: 'synthetic-test',
        prompt: 'synthetic approved image',
        publishedUrl: AI_URL,
        dayKey: '2026-12-22',
      }),
    );

    svc = new CatalogService(
      {} as never, // push — خارج الإثبات
      ds.getRepository(Category),
      ds.getRepository(Vendor),
      ds.getRepository(Product),
      ds.getRepository(User),
      ds.getRepository(Notification),
      ds.getRepository(AuditLog),
      ds.getRepository(Subscription),
      ds.getRepository(SubscriptionPlan),
      ds.getRepository(BookableResource),
      ds,
      { assertFirstSubscriptionPaid: () => Promise.resolve() } as never,
      {
        isPhotoReferenced: () => Promise.resolve(true),
        removeObject: () => Promise.resolve(),
      } as never, // uploads — لا حذف صور في هذا الإثبات
      {} as never, // favorites — خارج الإثبات
      { noteStockChange: () => Promise.resolve() } as never,
    );
  }, 120_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    const admin = new DataSource(dbConfig('postgres'));
    await admin.initialize();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.destroy();
  }, 60_000);

  it('import confirm: DB error in flag derivation -> 503 Arabic, zero writes, preview reusable, healthy retry labels correctly', async () => {
    const csv = [
      HEADER,
      `كفتة بصورة مولدة,320,,كفتة على الفحم,محدودة,25,كيلو,${AI_URL},,,نعم,,,`,
      `سلطة بصورة عادية,50,,سلطة خضراء,محدودة,10,قطعة,${PLAIN_URL},,,نعم,,,`,
    ].join('\n');
    const file = {
      buffer: Buffer.from(csv),
      originalname: 'p.csv',
      size: Buffer.byteLength(csv),
    };
    const preview = await svc.previewImportProducts(vendorId, ownerId, file);
    expect(preview.validCount).toBe(2);
    expect(preview.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const keysBefore = await configKeys();
    expect(keysBefore).toEqual([
      `product-import-preview:${vendorId}:${preview.fingerprint}`,
    ]);
    expect(await productsOf()).toHaveLength(0);
    expect(await auditCount()).toBe(0);

    await breakVariantTable();
    try {
      await expect503(
        svc.importProducts(vendorId, ownerId, file, false, false, {
          fingerprint: preview.fingerprint,
          idempotencyKey: IDEM_KEY,
        }),
      );
    } finally {
      await restoreVariantTable();
    }
    // صفر كتابة: لا منتجات، لا تدقيق، لا idempotency/batch/latest،
    // والمعاينة نفسها لم تُستهلك ولم تُمسح.
    expect(await productsOf()).toHaveLength(0);
    expect(await auditCount()).toBe(0);
    expect(await configKeys()).toEqual(keysBefore);

    // نفس المعاينة + نفس مفتاح idempotency بعد زوال العطل.
    const out = await svc.importProducts(
      vendorId,
      ownerId,
      file,
      false,
      false,
      { fingerprint: preview.fingerprint, idempotencyKey: IDEM_KEY },
    );
    expect(out).toMatchObject({ createdCount: 2, failedCount: 0 });
    const rows = await productsOf();
    expect(rows).toHaveLength(2);
    const ai = rows.find((r) => r.imageUrl === AI_URL);
    const plain = rows.find((r) => r.imageUrl === PLAIN_URL);
    expect(ai?.imageAiGenerated).toBe(true);
    expect(plain?.imageAiGenerated).toBe(false);
    const audits = await ds.getRepository(AuditLog).find();
    expect(audits.map((a) => a.action)).toEqual(['product.imported']);
    const keysAfter = await configKeys();
    expect(keysAfter).toContain(
      `product-import-idem:${vendorId}:${IDEM_KEY}`,
    );
    expect(keysAfter).toContain(`product-import-latest:${vendorId}`);

    // إعادة نفس التأكيد بنفس المفتاح: replay بلا منتجات جديدة.
    const replay = await svc.importProducts(
      vendorId,
      ownerId,
      file,
      false,
      false,
      { fingerprint: preview.fingerprint, idempotencyKey: IDEM_KEY },
    );
    expect(replay).toMatchObject({
      createdCount: 2,
      idempotentReplay: true,
    });
    expect(await productsOf()).toHaveLength(2);
    expect(await auditCount()).toBe(1);
  }, 60_000);

  it('createProduct: AI=true, plain=false; outage refuses image create 503 with zero writes, no-image create still works', async () => {
    const dto = (nameAr: string, imageUrl?: string) =>
      ({
        nameAr,
        description: 'وصف synthetic',
        price: 100,
        categoryId,
        stock: 5,
        ...(imageUrl ? { imageUrl } : {}),
      }) as never;
    const before = (await productsOf()).length;

    const ai = await svc.createProduct(
      vendorId,
      ownerId,
      dto('منتج إنشاء بصورة مولدة', AI_URL),
    );
    expect(ai.imageAiGenerated).toBe(true);
    const plain = await svc.createProduct(
      vendorId,
      ownerId,
      dto('منتج إنشاء بصورة عادية', PLAIN_URL),
    );
    expect(plain.imageAiGenerated).toBe(false);
    expect((await productsOf()).length).toBe(before + 2);
    const auditsBefore = await auditCount();

    await breakVariantTable();
    try {
      await expect503(
        svc.createProduct(
          vendorId,
          ownerId,
          dto('منتج أثناء العطل', AI_URL),
        ),
      );
      expect((await productsOf()).length).toBe(before + 2);
      expect(await auditCount()).toBe(auditsBefore);
      // بلا صورة: لا استعلام مصدرية، فالعطل لا يحبس الحفظ.
      const noImage = await svc.createProduct(
        vendorId,
        ownerId,
        dto('منتج بلا صورة أثناء العطل'),
      );
      expect(noImage.imageAiGenerated).toBe(false);
    } finally {
      await restoreVariantTable();
    }
    expect((await productsOf()).length).toBe(before + 3);
  }, 60_000);

  it('updateProduct: plain->AI sets flag, AI->plain clears it; outage switch refuses 503 leaving stored row untouched, price-only edit keeps flag', async () => {
    const created = await svc.createProduct(vendorId, ownerId, {
      nameAr: 'منتج تبديل صورة',
      description: 'وصف synthetic',
      price: 80,
      categoryId,
      stock: 3,
      imageUrl: PLAIN_URL,
    } as never);
    expect(created.imageAiGenerated).toBe(false);
    const stored = () =>
      ds.getRepository(Product).findOne({ where: { id: created.id } });

    const toAi = await svc.updateProduct(created.id, ownerId, {
      imageUrl: AI_URL,
    } as never);
    expect(toAi.imageAiGenerated).toBe(true);
    expect((await stored())?.imageAiGenerated).toBe(true);

    const auditsBefore = await auditCount();
    await breakVariantTable();
    try {
      // تعديل سعر بلا تغيير صورة: لا استعلام مصدرية، ينجح أثناء
      // العطل ولافتة AI المخزنة تبقى true كما هي.
      const priceOnly = await svc.updateProduct(created.id, ownerId, {
        price: 90,
      } as never);
      expect(Number(priceOnly.price)).toBe(90);
      expect(priceOnly.imageAiGenerated).toBe(true);
      // تبديل الصورة أثناء العطل يرفض قبل المعاملة: الصف المخزن
      // (رابط + لافتة) لا يتغير، ولا صف تدقيق للرفض.
      await expect503(
        svc.updateProduct(created.id, ownerId, {
          imageUrl: PLAIN_URL,
        } as never),
      );
      const row = await stored();
      expect(row?.imageUrl).toBe(AI_URL);
      expect(row?.imageAiGenerated).toBe(true);
      expect(Number(row?.price)).toBe(90);
      expect(await auditCount()).toBe(auditsBefore + 1); // سعر فقط
    } finally {
      await restoreVariantTable();
    }

    const toPlain = await svc.updateProduct(created.id, ownerId, {
      imageUrl: PLAIN_URL,
    } as never);
    expect(toPlain.imageAiGenerated).toBe(false);
    expect((await stored())?.imageAiGenerated).toBe(false);

    const recovered = await svc.updateProduct(created.id, ownerId, {
      imageUrl: AI_URL,
    } as never);
    expect(recovered.imageAiGenerated).toBe(true);
    expect((await stored())?.imageAiGenerated).toBe(true);
  }, 60_000);
});
