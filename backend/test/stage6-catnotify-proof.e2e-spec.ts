// Stage6 catalog/notify audit proof (2026-12-22): real-Postgres
// evidence for the 44ad5a95 fixes that were fake/pin-only:
//   - legacy receiptNumberNorm NULL rows dedupe in ALL FIVE paths
//     (commerce order, ops ad, people subscription, commerce
//     payout-proof cross-table, payment-reference cross-table)
//   - supplementary-plane Nd digits in a legacy row collide with
//     the ASCII re-typing of the same reference
//   - boot norm-heal (healReceiptNumberNorms, the exact code
//     main.ts runs) fills NULL norms incl. ad_campaigns, and a
//     colliding heal is left for a human, not rewritten
//   - preserved stale MANUAL translation is persisted by the real
//     subscriber, survives a later price-only save, and a new
//     manual edit still replaces it
//   - Excel undo does not delete products whose description or
//     sizes were edited after import
// Synthetic data only, no network. Runs ONLY against a throwaway
// DB the caller provides:
//   STAGE6_CATNOTIFY_PROOF_DB_URL=postgres://postgres@127.0.0.1:PORT/catnotify_proof \
//     npx jest --config ./test/jest-e2e.json \
//       test/stage6-catnotify-proof.e2e-spec.ts --maxWorkers=1
// Without the env var the suite skips. The guard refuses non-local
// hosts, the shared :5432 cluster, and DB names without
// "catnotify" — this spec dropSchema-syncs.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import {
  ALL_ENTITIES,
  AdCampaign,
  AppConfig,
  AuditLog,
  Category,
  PaymentReceipt,
  PaymentReferenceClaim,
  Product,
  SubscriptionPaymentReceipt,
  User,
  Vendor,
} from '../src/entities';
import { ContentI18nSubscriber } from '../src/content-i18n.subscriber';
import {
  assertPaymentReferenceFree,
  healReceiptNumberNorms,
} from '../src/payment-reference';
import { CommerceService } from '../src/commerce/commerce.module';
import { OpsService } from '../src/ops/ops.module';
import { PeopleService } from '../src/people/people.module';
import { CatalogService } from '../src/catalog/catalog.module';

// CI partial gate: run-e2e.sh derives TRANSLATION_LIFECYCLE_TEST_DB_URL
// against its sidecar throwaway Postgres (port 55432, DB
// diarbnegm_ci_translation_lifecycle, fresh per suite) — accept it as
// the fallback so the proof actually runs there instead of skipping.
const DB_URL =
  process.env.STAGE6_CATNOTIFY_PROOF_DB_URL ??
  process.env.TRANSLATION_LIFECYCLE_TEST_DB_URL;
const itDescribe = DB_URL ? describe : describe.skip;

function assertThrowaway(url: string) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname))
    throw new Error(
      `stage6-catnotify-proof refuses non-local host ${u.hostname}`,
    );
  if ((u.port || '5432') === '5432')
    throw new Error('stage6-catnotify-proof refuses the shared :5432 cluster');
  if (
    !u.pathname.includes('catnotify') &&
    !/^\/diarbnegm_ci(_[a-z0-9_]+)?$/.test(u.pathname)
  )
    throw new Error(
      'stage6-catnotify-proof DB name must contain catnotify or be a diarbnegm_ci_* throwaway',
    );
}

/** Digits of `ascii` written in the Nd block starting at `zero`. */
const inBlock = (zero: number, ascii: string) =>
  [...ascii].map((d) => String.fromCodePoint(zero + Number(d))).join('');

itDescribe(
  'stage6 catalog/notify audit proof — real PG, synthetic only',
  () => {
    jest.setTimeout(300000);
    let ds: DataSource;
    let ownerId: string;
    let vendorId: string;
    let categoryId: string;
    const otherUser = randomUUID();
    const otherVendor = randomUUID();

    // Real service methods on real repositories; only the fields the
    // receipt paths touch are wired (constructors would need the
    // whole Nest graph and are not what is under proof).
    const commerce = () =>
      Object.assign(Object.create(CommerceService.prototype), {
        receipts: ds.getRepository(PaymentReceipt),
        ds,
      }) as unknown as {
        assertReceiptNumberFree: (
          kind: string,
          recordId: string,
          receiptNumber: string,
          method: string,
          customerId: string,
        ) => Promise<{ crossMethod: boolean }>;
        assertPayoutProofFreeCrossTable: (
          method: string,
          receiptNumber: string | null,
          photoSha: string | null,
          actorId: string,
        ) => Promise<void>;
      };
    const ops = () =>
      Object.assign(Object.create(OpsService.prototype), {
        adReceipts: ds.getRepository(PaymentReceipt),
        ds,
      }) as unknown as {
        assertAdReceiptNumberFree: (
          adId: string,
          receiptNumber: string,
          method: string,
          customerId: string,
        ) => Promise<{ crossMethod: boolean }>;
      };
    const people = () =>
      Object.assign(Object.create(PeopleService.prototype), {
        subReceipts: ds.getRepository(SubscriptionPaymentReceipt),
        ds,
      }) as unknown as {
        assertSubReceiptNumberFree: (
          kind: string,
          vendorId: string,
          receiptNumber: string,
          method: string,
          submittedBy: string,
        ) => Promise<void>;
      };
    const catalogSvc = () =>
      new CatalogService(
        {} as never,
        ds.getRepository(Category),
        ds.getRepository(Vendor),
        ds.getRepository(Product),
        ds.getRepository(User),
        {} as never,
        ds.getRepository(AuditLog),
        {} as never,
        {} as never,
        {} as never,
        ds,
        { assertFirstSubscriptionPaid: () => Promise.resolve() } as never,
        {
          isPhotoReferenced: () => Promise.resolve(false),
          removeObject: () => Promise.resolve(),
        } as never,
        {} as never,
        {} as never,
      );

    const legacyPayment = (receiptNumber: string, kind = 'order') =>
      ds.getRepository(PaymentReceipt).save({
        kind,
        orderId: kind === 'order' ? randomUUID() : null,
        adId: kind === 'ad' ? randomUUID() : null,
        userId: otherUser,
        vendorId: otherVendor,
        method: 'instapay',
        receiptNumber,
        receiptNumberNorm: null, // legacy pre-column row
        amount: 100,
        status: 'confirmed',
      } as never);
    const legacySub = (receiptNumber: string) =>
      ds.getRepository(SubscriptionPaymentReceipt).save({
        vendorId: otherVendor,
        kind: 'subscription',
        amount: 100,
        method: 'instapay',
        receiptNumber,
        receiptNumberNorm: null,
        status: 'confirmed',
        submittedBy: otherUser,
      } as never);

    beforeAll(async () => {
      assertThrowaway(DB_URL as string);
      ds = new DataSource({
        type: 'postgres',
        url: DB_URL,
        entities: ALL_ENTITIES,
        subscribers: [ContentI18nSubscriber],
        synchronize: true,
        dropSchema: true,
      });
      await ds.initialize();
      const owner = await ds.getRepository(User).save({
        fullName: 'Stage6 Catnotify Proof Owner',
        passwordHash: 'synthetic-not-a-real-hash',
        phone: '01012345679',
        status: 'active',
        role: 'customer',
      } as never);
      ownerId = (owner as unknown as { id: string }).id;
      const cat = await ds.getRepository(Category).save({
        nameAr: 'قسم إثبات',
        slug: 'stage6-catnotify-proof',
      } as never);
      categoryId = (cat as unknown as { id: string }).id;
      const vendor = await ds.getRepository(Vendor).save({
        ownerId,
        nameAr: 'نشاط إثبات',
        categoryId,
        status: 'approved',
      } as never);
      vendorId = (vendor as unknown as { id: string }).id;
    });

    afterAll(async () => {
      if (ds?.isInitialized) await ds.destroy();
    });

    it('legacy NULL-norm rows dedupe in all five paths (exotic Nd vs ASCII)', async () => {
      // 1) commerce order path — Arabic-Indic legacy row.
      await legacyPayment('١١١١١١');
      await expect(
        commerce().assertReceiptNumberFree(
          'order',
          randomUUID(),
          '111111',
          'instapay',
          ownerId,
        ),
      ).rejects.toMatchObject({ status: 409 });

      // 2) ops ad path — Osmanya (supplementary plane) legacy row.
      await legacyPayment(inBlock(0x104a0, '222222'), 'ad');
      await expect(
        ops().assertAdReceiptNumberFree(
          randomUUID(),
          '222222',
          'instapay',
          ownerId,
        ),
      ).rejects.toMatchObject({ status: 409 });

      // 3) people subscription path — Adlam legacy row.
      await legacySub(inBlock(0x1e950, '333333'));
      await expect(
        people().assertSubReceiptNumberFree(
          'subscription',
          vendorId,
          '333333',
          'instapay',
          ownerId,
        ),
      ).rejects.toMatchObject({ status: 409 });

      // 4) commerce payout-proof cross-table — Brahmi payment row,
      //    then segmented-digit subscription row.
      await legacyPayment(inBlock(0x11066, '444444'));
      await expect(
        commerce().assertPayoutProofFreeCrossTable(
          'instapay',
          '444444',
          null,
          ownerId,
        ),
      ).rejects.toMatchObject({ status: 409 });
      await legacySub(inBlock(0x1fbf0, '555555'));
      await expect(
        commerce().assertPayoutProofFreeCrossTable(
          'instapay',
          '555555',
          null,
          ownerId,
        ),
      ).rejects.toMatchObject({ status: 409 });

      // 5) payment-reference cross-table — payment (Hanifi),
      //    subscription (Kawi), ad campaign (Nag Mundari) legacy rows.
      await legacyPayment(inBlock(0x10d30, '666666'));
      await expect(
        assertPaymentReferenceFree(ds.manager, {
          method: 'instapay',
          receiptNumber: '666666',
          submitterId: ownerId,
          tables: ['payment'],
        }),
      ).rejects.toMatchObject({ status: 409 });
      await legacySub(inBlock(0x11f50, '777777'));
      await expect(
        assertPaymentReferenceFree(ds.manager, {
          method: 'instapay',
          receiptNumber: '777777',
          submitterId: ownerId,
          tables: ['subscription'],
        }),
      ).rejects.toMatchObject({ status: 409 });
      await ds.getRepository(AdCampaign).save({
        vendorId: otherVendor,
        package: 'weekly',
        titleAr: 'إعلان إثبات',
        price: 100,
        receiptNumber: inBlock(0x1e4f0, '121212'),
        receiptNumberNorm: null,
        paymentMethod: 'instapay',
        paymentStatus: 'verified',
        status: 'approved',
        createdById: otherUser,
      } as never);
      await expect(
        assertPaymentReferenceFree(ds.manager, {
          method: 'instapay',
          receiptNumber: '121212',
          submitterId: ownerId,
          tables: ['ad'],
        }),
      ).rejects.toMatchObject({ status: 409 });

      // Negative control: a genuinely free reference passes.
      await expect(
        assertPaymentReferenceFree(ds.manager, {
          method: 'instapay',
          receiptNumber: '987654',
          submitterId: ownerId,
          tables: ['payment', 'subscription', 'ad'],
        }),
      ).resolves.toEqual({ crossMethod: false });
    });

    it('boot heal fills NULL norms incl. ad_campaigns; collision left for human', async () => {
      const pay = (await legacyPayment('١٣١٣١٣')) as unknown as { id: string };
      const sub = (await legacySub('١٤١٤١٤')) as unknown as { id: string };
      const ad = (await ds.getRepository(AdCampaign).save({
        vendorId: otherVendor,
        package: 'weekly',
        titleAr: 'إعلان شفاء',
        price: 100,
        receiptNumber: inBlock(0x104a0, '151515'),
        receiptNumberNorm: null,
        paymentMethod: 'instapay',
        paymentStatus: 'verified',
        status: 'approved',
        createdById: otherUser,
      } as never)) as unknown as { id: string };
      const claim = (await ds.getRepository(PaymentReferenceClaim).save({
        method: 'instapay',
        receiptNumberNorm: '١٦١٦١٦',
        ownerId: otherUser,
        kind: 'order',
      } as never)) as unknown as { id: string };
      // Collision pair: live row already holds norm 181818; the
      // legacy NULL-norm twin must NOT be rewritten over it.
      await ds.getRepository(PaymentReceipt).save({
        kind: 'order',
        orderId: randomUUID(),
        userId: otherUser,
        vendorId: otherVendor,
        method: 'instapay',
        receiptNumber: '181818',
        receiptNumberNorm: '181818',
        amount: 100,
        status: 'confirmed',
      } as never);
      const colliding = (await legacyPayment('١٨١٨١٨')) as unknown as {
        id: string;
      };

      const collisions: string[] = [];
      const healed = await healReceiptNumberNorms(
        {
          query: async (text: string, params?: unknown[]) => ({
            rows: await ds.query(text, params),
          }),
        },
        {
          onCollision: (table, id) => collisions.push(`${table}:${id}`),
        },
      );
      // Every legacy row seeded above (dedupe test + this test)
      // heals except the colliding one.
      expect(healed.payment_receipts).toBeGreaterThanOrEqual(5);
      expect(healed.subscription_payment_receipts).toBeGreaterThanOrEqual(4);
      expect(healed.ad_campaigns).toBe(2);
      expect(healed.payment_reference_claims).toBe(1);
      expect(collisions).toEqual([`payment_receipts:${colliding.id}`]);

      const normOf = async (table: string, id: string) => {
        const rows = await ds.query<Array<{ n: string | null }>>(
          `SELECT "receiptNumberNorm" AS n FROM ${table} WHERE id = $1`,
          [id],
        );
        return rows[0].n;
      };
      expect(await normOf('payment_receipts', pay.id)).toBe('131313');
      expect(await normOf('subscription_payment_receipts', sub.id)).toBe(
        '141414',
      );
      expect(await normOf('ad_campaigns', ad.id)).toBe('151515');
      expect(await normOf('payment_reference_claims', claim.id)).toBe('161616');
      // Left untouched for a human decision.
      expect(await normOf('payment_receipts', colliding.id)).toBeNull();
    });

    it('preserved stale manual translation persists, survives price save, yields to new manual', async () => {
      const repo = ds.getRepository(Product);
      const prod = await repo.save(
        repo.create({
          vendorId,
          categoryId,
          nameAr: 'فراخ مشوية',
          nameEn: 'My Special Chicken', // owner manual twin
          price: 100,
          stock: 5,
        } as never),
      );
      const ct = async () => {
        const rows = await ds.query<
          Array<{
            status: string;
            manual: boolean;
            translatedText: string | null;
            failureReason: string | null;
          }>
        >(
          `SELECT status, manual, "translatedText", "failureReason"
           FROM content_translations
          WHERE "entityTable"='products' AND "entityId"=$1
            AND field='nameEn' AND "targetLang"='en'`,
          [prod.id],
        );
        return rows[0];
      };
      expect(await ct()).toMatchObject({
        status: 'completed',
        manual: true,
        translatedText: 'My Special Chicken',
      });

      // Source edit regenerates the twin; the manual text must be
      // preserved as a stale record (this insert was silently
      // rejected before the stage6 fix).
      const p2 = await repo.findOneByOrFail({ id: prod.id });
      p2.nameAr = 'كفتة';
      await repo.save(p2);
      const afterEdit = await repo.findOneByOrFail({ id: prod.id });
      expect(afterEdit.nameEn).not.toBe('My Special Chicken');
      expect(await ct()).toMatchObject({
        status: 'stale',
        manual: true,
        translatedText: 'My Special Chicken',
        failureReason: 'manual_translation_preserved_stale',
      });

      // Price-only save must not overwrite the preserved manual twin
      // with the fresh generation.
      const p3 = await repo.findOneByOrFail({ id: prod.id });
      p3.price = 120;
      await repo.save(p3);
      expect(await ct()).toMatchObject({
        status: 'stale',
        manual: true,
        translatedText: 'My Special Chicken',
        failureReason: 'manual_translation_preserved_stale',
      });

      // A new MANUAL edit still replaces it.
      const p4 = await repo.findOneByOrFail({ id: prod.id });
      // Non-round-trip manual text: a round-trip-stable manual
      // edit is indistinguishable from generation (declared
      // provenance tradeoff in resolveBilingualUpdate, decision
      // stays with Ahmed/Hassan) and the preserved row then
      // fail-safely remains instead of being overwritten.
      p4.nameEn = 'Kofta Zorbax Style';
      await repo.save(p4);
      const dbg = await repo.findOneByOrFail({ id: prod.id });
      // eslint-disable-next-line no-console
      console.log(
        'CATNOTIFY_DEBUG product',
        JSON.stringify({ nameAr: dbg.nameAr, nameEn: dbg.nameEn }),
        'ct',
        JSON.stringify(await ct()),
      );
      expect(await ct()).toMatchObject({
        status: 'completed',
        manual: true,
        translatedText: 'Kofta Zorbax Style',
      });
    });

    it('Excel undo keeps description/sizes edits, deletes clean', async () => {
      const repo = ds.getRepository(Product);
      const mk = async (
        nameAr: string,
        extra: Record<string, unknown> = {},
      ) => {
        const p = await repo.save(
          repo.create({
            vendorId,
            categoryId,
            nameAr,
            price: 100,
            stock: 5,
            description: 'وصف أصلي',
            sizes: ['S', 'M'],
            ...extra,
          } as never),
        );
        return p.id;
      };
      const clean = await mk('منتج نظيف للتراجع');
      const descEdited = await mk('منتج وصف معدل');
      const sizesEdited = await mk('منتج مقاسات معدلة');
      const snap = (id: string, nameAr: string) => ({
        id,
        nameAr,
        price: 100,
        stock: 5,
        imageUrl: null,
        imageAiGenerated: false,
        description: 'وصف أصلي',
        nameEn: null,
        descriptionEn: null,
        menuSection: null,
        menuSectionEn: null,
        sizes: ['S', 'M'],
        sizePrices: null,
        extras: null,
        isAvailable: true,
        unit: 'piece',
        kind: 'product',
        quantityType: 'limited',
        oldPrice: null,
        batchCode: null,
      });
      const batchId = randomUUID();
      const rec = {
        kind: 'product-import-batch',
        fingerprint: 'proof-fp',
        vendorId,
        actorId: ownerId,
        idemKey: `product-import-idem:proof-${batchId}`,
        batchId,
        productIds: [clean, descEdited, sizesEdited],
        productSnapshots: [
          snap(clean, 'منتج نظيف للتراجع'),
          snap(descEdited, 'منتج وصف معدل'),
          snap(sizesEdited, 'منتج مقاسات معدلة'),
        ],
        createdAt: new Date().toISOString(),
        result: { batchId, createdCount: 3 },
      };
      for (const key of [
        `product-import-batch:${batchId}`,
        rec.idemKey,
        `product-import-latest:${vendorId}`,
      ]) {
        const cfg = ds.getRepository(AppConfig);
        const existing = await cfg.findOne({ where: { key } });
        await cfg.save(
          (existing
            ? { ...existing, value: rec }
            : { key, value: rec }) as never,
        );
      }
      // Post-import edits: description only / sizes only.
      await repo.update(
        { id: descEdited },
        { description: 'وصف جديد بعد الاستيراد' },
      );
      await repo.update({ id: sizesEdited }, { sizes: ['L', 'XL'] });

      const out = await catalogSvc().undoImportProducts(
        vendorId,
        ownerId,
        batchId,
      );
      expect(out.deleted).toEqual([clean]);
      expect(out.skipped.map((s) => s.id).sort()).toEqual(
        [descEdited, sizesEdited].sort(),
      );
      const remaining = await repo.find({
        where: [{ id: clean }, { id: descEdited }, { id: sizesEdited }],
      });
      expect(remaining.map((r) => r.id).sort()).toEqual(
        [descEdited, sizesEdited].sort(),
      );
      const descRow = remaining.find((r) => r.id === descEdited);
      expect(descRow?.description).toBe('وصف جديد بعد الاستيراد');
    });
  },
);
