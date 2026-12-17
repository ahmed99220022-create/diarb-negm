// P0-3 (2026-12-17) — integration coverage for the translation
// lifecycle write path, which until now was unit-only:
//   ContentI18nSubscriber.afterInsert/afterUpdate -> persistLifecycle
//     -> INSERT ... ON CONFLICT into content_translations
//   backend/migrations/translation-lifecycle.sql on a real Postgres.
//
// Runs ONLY against a throwaway local DB the caller provides:
//   TRANSLATION_LIFECYCLE_TEST_DB_URL=postgres://tlit@127.0.0.1:5517/tlit_test \
//     npx jest --config ./test/jest-e2e.json \
//       test/translation-lifecycle-integration.e2e-spec.ts --runInBand
// Without the env var the suite skips (same gating pattern as the
// FAIL_BASE describes in app.e2e-spec.ts), so the HTTP e2e suite is
// unaffected. The guard below refuses non-local hosts and the shared
// :5432 cluster outright — this spec DROPs content_translations to
// prove the migration creates it, so it must never point at a real DB.
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { ALL_ENTITIES, Category, Product, User, Vendor } from '../src/entities';
import { ContentI18nSubscriber } from '../src/content-i18n.subscriber';

const DB_URL = process.env.TRANSLATION_LIFECYCLE_TEST_DB_URL;
const itDescribe = DB_URL ? describe : describe.skip;

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

interface CtRow {
  id: string;
  entityTable: string;
  entityId: string;
  field: string;
  sourceText: string;
  sourceLang: string;
  targetLang: string;
  translatedText: string | null;
  sourceVersion: string;
  status: string;
  manual: boolean;
  attemptAt: Date;
  failureReason: string | null;
}

itDescribe('translation lifecycle — migration + subscriber on real PG', () => {
  jest.setTimeout(180000);
  let client: Client;
  let ds: DataSource;
  let productId: string;

  const ctRows = async (field = 'nameEn'): Promise<CtRow[]> => {
    const r = await client.query(
      `SELECT * FROM public.content_translations
        WHERE "entityTable"='products' AND "entityId"=$1 AND field=$2
        ORDER BY "targetLang"`,
      [productId, field],
    );
    return r.rows as CtRow[];
  };

  beforeAll(async () => {
    const url = new URL(DB_URL as string);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)
      || (url.port || '5432') === '5432') {
      throw new Error(
        'TRANSLATION_LIFECYCLE_TEST_DB_URL must be a throwaway local PG '
        + 'on its own port (never the shared :5432, never remote)',
      );
    }
    client = new Client({ connectionString: DB_URL });
    await client.connect();
    // uuid_generate_v4() shim the harness owns per database (AGENTS.md):
    // the migration's PK default and every TypeORM uuid PK need it.
    await client.query(
      `CREATE OR REPLACE FUNCTION public.uuid_generate_v4()
         RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$`,
    );
    // Prove the migration itself creates the table: start from absent.
    await client.query('DROP TABLE IF EXISTS public.content_translations CASCADE');
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await client?.end();
  });

  it('(1) migration runs twice (idempotent): table + RLS + constraints', async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'translation-lifecycle.sql'),
      'utf8',
    );
    await client.query(sql);
    await client.query(sql); // second run must not error or duplicate

    const reg = await client.query(
      `SELECT to_regclass('public.content_translations') AS reg`,
    );
    expect(reg.rows[0].reg).toBeTruthy();

    const rls = await client.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid = 'public.content_translations'::regclass`,
    );
    // RLS enabled in the migration's own file (AGENTS.md rule),
    // no FORCE (deny-all sweep follows separately).
    expect(rls.rows[0].relrowsecurity).toBe(true);
    expect(rls.rows[0].relforcerowsecurity).toBe(false);

    const cons = await client.query(
      `SELECT conname, contype FROM pg_constraint
        WHERE conrelid = 'public.content_translations'::regclass`,
    );
    const byName = Object.fromEntries(
      cons.rows.map((r: { conname: string; contype: string }) => [r.conname, r.contype]),
    );
    expect(byName.CHK_content_translation_status).toBe('c');
    expect(byName.CHK_content_translation_langs).toBe('c');
    expect(byName.UQ_content_translation_field).toBe('u');

    const idx = await client.query(
      `SELECT indexname FROM pg_indexes
        WHERE tablename='content_translations'
          AND indexname='IDX_content_translation_status'`,
    );
    expect(idx.rows).toHaveLength(1);

    // Constraints actually bite, not just exist.
    const probeId = '11111111-1111-4111-8111-111111111111';
    const insert = (status: string, src: string, tgt: string) => client.query(
      `INSERT INTO public.content_translations
         ("entityTable","entityId",field,"sourceText","sourceLang",
          "targetLang","translatedText","sourceVersion",status)
       VALUES ('products',$1,'nameEn','كفتة',$2,$3,'Kofta',$4,$5)`,
      [probeId, src, tgt, sha('كفتة'), status],
    );
    await expect(insert('bogus', 'ar', 'en')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('completed', 'ar', 'ar')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('completed', 'fr', 'en')).rejects.toMatchObject({ code: '23514' });
    await insert('completed', 'ar', 'en');
    await expect(insert('completed', 'ar', 'en')).rejects.toMatchObject({ code: '23505' });
    await client.query(
      `DELETE FROM public.content_translations WHERE "entityId"=$1`, [probeId],
    );
  });

  it('(2) saving a real Product writes its lifecycle row via the subscriber', async () => {
    ds = new DataSource({
      type: 'postgres',
      url: DB_URL,
      entities: ALL_ENTITIES,
      subscribers: [ContentI18nSubscriber],
      synchronize: true, // throwaway DB only; migration already proven above
      logging: false,
    });
    await ds.initialize();

    // synchronize must not have stripped the migration's RLS.
    const rls = await client.query(
      `SELECT relrowsecurity FROM pg_class
        WHERE oid = 'public.content_translations'::regclass`,
    );
    expect(rls.rows[0].relrowsecurity).toBe(true);

    const stamp = Date.now();
    const owner = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        phone: `01${String(stamp).slice(-9)}`,
        passwordHash: 'x',
        fullName: 'TL Integration Owner',
      } as Partial<User>),
    );
    const category = await ds.getRepository(Category).save(
      ds.getRepository(Category).create({
        nameAr: 'مطاعم', slug: `tl-it-${stamp}`,
      } as Partial<Category>),
    );
    const vendor = await ds.getRepository(Vendor).save(
      ds.getRepository(Vendor).create({
        ownerId: owner.id, nameAr: 'مطعم الاختبار', categoryId: category.id,
      } as Partial<Vendor>),
    );
    // Generated translation: owner enters Arabic only.
    const product = await ds.getRepository(Product).save(
      ds.getRepository(Product).create({
        vendorId: vendor.id, categoryId: category.id,
        nameAr: 'كفتة مشوية', price: 100,
      } as Partial<Product>),
    );
    productId = product.id;
    expect(product.nameEn).toBe('Grilled Kofta');

    const rows = await ctRows();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.sourceText).toBe('كفتة مشوية'); // original, verbatim
    expect(row.sourceLang).toBe('ar');
    expect(row.targetLang).toBe('en');
    expect(row.translatedText).toBe('Grilled Kofta');
    expect(row.status).toBe('completed');
    expect(row.manual).toBe(false);
    expect(row.sourceVersion).toBe(sha('كفتة مشوية'));
    expect(row.failureReason).toBeNull();
    expect(new Date(row.attemptAt).getTime()).toBeGreaterThan(0);
  });

  it('(3a) editing the source regenerates a generated translation (completed, new version)', async () => {
    const repo = ds.getRepository(Product);
    const product = await repo.findOneByOrFail({ id: productId });
    product.nameAr = 'كفتة على الفحم';
    const saved = await repo.save(product);
    expect(saved.nameEn).not.toBe('Grilled Kofta'); // regenerated, not stale-kept

    const rows = await ctRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceText).toBe('كفتة على الفحم');
    expect(rows[0].sourceVersion).toBe(sha('كفتة على الفحم'));
    expect(rows[0].translatedText).toBe(saved.nameEn);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].manual).toBe(false);
  });

  it('(4) re-saving upserts the same key — never a duplicate row', async () => {
    const repo = ds.getRepository(Product);
    for (const price of [110, 120]) {
      const product = await repo.findOneByOrFail({ id: productId });
      product.price = price;
      await repo.save(product);
    }
    const rows = await ctRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha('كفتة على الفحم'));
  });

  it('(3b) manual translation: owner edit is manual; later source edit => stale, text kept', async () => {
    const repo = ds.getRepository(Product);
    // Owner writes his own English (differs from the generated one).
    let product = await repo.findOneByOrFail({ id: productId });
    product.nameEn = 'My Special Kofta';
    await repo.save(product);
    let rows = await ctRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].translatedText).toBe('My Special Kofta');
    expect(rows[0].status).toBe('completed');
    expect(rows[0].manual).toBe(true);
    expect(rows[0].sourceVersion).toBe(sha('كفتة على الفحم'));

    // Source changes under the manual translation: it must go stale
    // (built on the old source version), never be erased or passed
    // off as completed for the new source.
    product = await repo.findOneByOrFail({ id: productId });
    product.nameAr = 'كفتة مشوية على الفحم';
    const saved = await repo.save(product);
    expect(saved.nameEn).toBe('My Special Kofta'); // manual text untouched
    rows = await ctRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('stale');
    expect(rows[0].manual).toBe(true);
    expect(rows[0].translatedText).toBe('My Special Kofta');
    expect(rows[0].sourceText).toBe('كفتة مشوية على الفحم');
    expect(rows[0].sourceVersion).toBe(sha('كفتة على الفحم')); // old version

    // An unrelated later save must not silently re-complete the
    // stale manual translation for the new source.
    product = await repo.findOneByOrFail({ id: productId });
    product.price = 130;
    await repo.save(product);
    rows = await ctRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('stale');
    expect(rows[0].sourceVersion).toBe(sha('كفتة على الفحم'));
  });
});
