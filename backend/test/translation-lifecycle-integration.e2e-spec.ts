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
// pg ships no types in this repo; this is the slice of its client API
// the spec actually uses.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
}) => PgClient;
const PgClient = Client as unknown as PgClientCtor;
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

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};

itDescribe('translation lifecycle — migration + subscriber on real PG', () => {
  jest.setTimeout(180000);
  let client: PgClient;
  let ds: DataSource;
  let productId: string;

  const ctRows = async (field = 'nameEn'): Promise<CtRow[]> => {
    const r = await client.query<CtRow>(
      `SELECT * FROM public.content_translations
        WHERE "entityTable"='products' AND "entityId"=$1 AND field=$2
        ORDER BY "targetLang"`,
      [productId, field],
    );
    return r.rows;
  };

  const rowsFor = async (id: string, field?: string): Promise<CtRow[]> => {
    const r = field
      ? await client.query<CtRow>(
          `SELECT * FROM public.content_translations
          WHERE "entityTable"='products' AND "entityId"=$1 AND field=$2
          ORDER BY "targetLang"`,
          [id, field],
        )
      : await client.query<CtRow>(
          `SELECT * FROM public.content_translations
          WHERE "entityTable"='products' AND "entityId"=$1
          ORDER BY field, "targetLang"`,
          [id],
        );
    return r.rows;
  };

  // Fresh product under the vendor/category the suite already made.
  const makeProduct = async (fields: Partial<Product>): Promise<Product> => {
    const anchor = await ds
      .getRepository(Product)
      .findOneByOrFail({ id: productId });
    return ds.getRepository(Product).save(
      ds.getRepository(Product).create({
        vendorId: anchor.vendorId,
        categoryId: anchor.categoryId,
        price: 50,
        ...fields,
      } as Partial<Product>),
    );
  };

  const norm = (rows: CtRow[]) => JSON.parse(JSON.stringify(rows)) as CtRow[];

  beforeAll(async () => {
    const url = new URL(DB_URL as string);
    if (
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      (url.port || '5432') === '5432'
    ) {
      throw new Error(
        'TRANSLATION_LIFECYCLE_TEST_DB_URL must be a throwaway local PG ' +
          'on its own port (never the shared :5432, never remote)',
      );
    }
    client = new PgClient({ connectionString: DB_URL });
    await client.connect();
    // uuid_generate_v4() shim the harness owns per database (AGENTS.md):
    // the migration's PK default and every TypeORM uuid PK need it.
    await client.query(
      `CREATE OR REPLACE FUNCTION public.uuid_generate_v4()
         RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$`,
    );
    // Prove the migration itself creates the table: start from absent.
    await client.query(
      'DROP TABLE IF EXISTS public.content_translations CASCADE',
    );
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

    const cons = await client.query<{ conname: string; contype: string }>(
      `SELECT conname, contype FROM pg_constraint
        WHERE conrelid = 'public.content_translations'::regclass`,
    );
    const byName = Object.fromEntries(
      cons.rows.map((r) => [r.conname, r.contype]),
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
    const insert = (status: string, src: string, tgt: string) =>
      client.query(
        `INSERT INTO public.content_translations
         ("entityTable","entityId",field,"sourceText","sourceLang",
          "targetLang","translatedText","sourceVersion",status)
       VALUES ('products',$1,'nameEn','كفتة',$2,$3,'Kofta',$4,$5)`,
        [probeId, src, tgt, sha('كفتة'), status],
      );
    await expect(insert('bogus', 'ar', 'en')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert('completed', 'ar', 'ar')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert('completed', 'fr', 'en')).rejects.toMatchObject({
      code: '23514',
    });
    await insert('completed', 'ar', 'en');
    await expect(insert('completed', 'ar', 'en')).rejects.toMatchObject({
      code: '23505',
    });
    await client.query(
      `DELETE FROM public.content_translations WHERE "entityId"=$1`,
      [probeId],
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
        nameAr: 'مطاعم',
        slug: `tl-it-${stamp}`,
      } as Partial<Category>),
    );
    const vendor = await ds.getRepository(Vendor).save(
      ds.getRepository(Vendor).create({
        ownerId: owner.id,
        nameAr: 'مطعم الاختبار',
        categoryId: category.id,
      } as Partial<Vendor>),
    );
    // Generated translation: owner enters Arabic only.
    const product = await ds.getRepository(Product).save(
      ds.getRepository(Product).create({
        vendorId: vendor.id,
        categoryId: category.id,
        nameAr: 'كفتة مشوية',
        price: 100,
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
    // Notify7 P1-2 + Notify8 P2-1: the public twin regenerates from
    // the new source (never shown stale-as-current); the manual text
    // is preserved recoverably in the lifecycle row below.
    expect(saved.nameEn).toBe('Grilled Kofta on charcoal');
    expect(saved.nameEn).not.toBe('My Special Kofta');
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

  // ---- R2 extra (2026-12-17): race / ordering / failure / restart /
  // ---- manual-price / fingerprint coverage, same real PG.

  it('(5) rapid double edit: no translation built on the intermediate version is completed for the current one', async () => {
    const repo = ds.getRepository(Product);
    const p = await makeProduct({ nameAr: 'كباب مشوي' });
    // Two edits back-to-back, no delay between them.
    let cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = 'كباب على الفحم';
    await repo.save(cur);
    cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = 'كباب مشوي على الفحم';
    const saved = await repo.save(cur);

    let rows = await rowsFor(p.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe('كباب مشوي على الفحم');
    expect(rows[0].sourceVersion).toBe(sha('كباب مشوي على الفحم'));
    expect(rows[0].sourceVersion).not.toBe(sha('كباب على الفحم'));
    expect(rows[0].translatedText).toBe(saved.nameEn);

    // Concurrent saves from two stale copies: whichever commits last,
    // the lifecycle row must describe the product as it now stands in
    // the DB — never the losing/intermediate version as completed.
    const a = await repo.findOneByOrFail({ id: p.id });
    const b = await repo.findOneByOrFail({ id: p.id });
    a.nameAr = 'شاورما فراخ';
    b.nameAr = 'شاورما لحم';
    await Promise.all([repo.save(a), repo.save(b)]);
    const final = await repo.findOneByOrFail({ id: p.id });
    rows = await rowsFor(p.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceText).toBe(final.nameAr);
    expect(rows[0].sourceVersion).toBe(sha(final.nameAr));
    expect(rows[0].translatedText).toBe(final.nameEn);
    expect(rows[0].status).toBe('completed');
  });

  it('(6) out-of-order events: the older event arriving after the newer must not overwrite it', async () => {
    const p = await makeProduct({ nameAr: 'برجر فراخ' });
    const sub = new ContentI18nSubscriber();
    const tOld = new Date(Date.now() + 60_000);
    const tNew = new Date(Date.now() + 120_000);
    const event = (nameAr: string, nameEn: string, updatedAt: Date) =>
      ({
        entity: { id: p.id, nameAr, nameEn, updatedAt },
        databaseEntity: { id: p.id, nameAr: 'برجر فراخ', nameEn: p.nameEn },
        metadata: { tableName: 'products' },
        manager: ds.manager,
      }) as never;
    // Newer save's event is delivered FIRST, older save's event after
    // it (retry/queue reorder). Only the newest may stand.
    await sub.afterUpdate(event('سلطة خضراء', 'Green Salad', tNew));
    await sub.afterUpdate(event('شوربة عدس', 'Lentil Soup', tOld));

    const rows = await rowsFor(p.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceText).toBe('سلطة خضراء');
    expect(rows[0].sourceVersion).toBe(sha('سلطة خضراء'));
    expect(rows[0].translatedText).toBe('Green Salad');
    expect(rows[0].status).toBe('completed');
  });

  it('(7) DB write failure for the lifecycle row: no false completed, failure is loud, then recovery', async () => {
    const repo = ds.getRepository(Product);
    const p = await makeProduct({ nameAr: 'عصير برتقال' });
    const before = (await rowsFor(p.id, 'nameEn'))[0];
    expect(before.status).toBe('completed');
    expect(before.sourceVersion).toBe(sha('عصير برتقال'));

    // Real DB failure: every lifecycle write raises inside Postgres.
    await client.query(`
      CREATE OR REPLACE FUNCTION public.tl_fail_write() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'tl simulated lifecycle write failure';
      END $$`);
    await client.query(`
      CREATE TRIGGER tl_fail_write_trg
      BEFORE INSERT OR UPDATE ON public.content_translations
      FOR EACH ROW EXECUTE FUNCTION public.tl_fail_write()`);
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const cur = await repo.findOneByOrFail({ id: p.id });
      cur.nameAr = 'عصير مانجو';
      await repo.save(cur); // content save itself must not break
      const inDb = await repo.findOneByOrFail({ id: p.id });
      expect(inDb.nameAr).toBe('عصير مانجو');

      const rows = await rowsFor(p.id, 'nameEn');
      expect(rows).toHaveLength(1);
      // Not completed for the current source: the row still describes
      // the OLD version, so nothing claims the new text is translated.
      expect(rows[0].sourceVersion).toBe(sha('عصير برتقال'));
      expect(rows[0].sourceVersion).not.toBe(sha(inDb.nameAr));
      expect(rows[0].translatedText).toBe(before.translatedText);
      // And the failure was not hidden.
      expect(errSpy.mock.calls.flat().join(' ')).toContain(
        '[translation-lifecycle] persist failed',
      );
    } finally {
      errSpy.mockRestore();
      await client.query(
        'DROP TRIGGER IF EXISTS tl_fail_write_trg ON public.content_translations',
      );
      await client.query('DROP FUNCTION IF EXISTS public.tl_fail_write()');
    }

    // Recovery: the next save re-persists the true state.
    const cur = await repo.findOneByOrFail({ id: p.id });
    cur.price = 55;
    const saved = await repo.save(cur);
    const rows = await rowsFor(p.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe('عصير مانجو');
    expect(rows[0].sourceVersion).toBe(sha('عصير مانجو'));
    expect(rows[0].translatedText).toBe(saved.nameEn);
  });

  it('(8) price save after a manual translation: status and content byte-identical', async () => {
    const repo = ds.getRepository(Product);
    const p = await makeProduct({ nameAr: 'كنافة نابلسية' });
    let cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameEn = 'My Own Kunafa Name';
    await repo.save(cur);
    const before = norm(await rowsFor(p.id));
    const nameRow = must(
      before.find((r) => r.field === 'nameEn'),
      'nameRow',
    );
    expect(nameRow.status).toBe('completed');
    expect(nameRow.manual).toBe(true);
    expect(nameRow.translatedText).toBe('My Own Kunafa Name');

    cur = await repo.findOneByOrFail({ id: p.id });
    cur.price = 999;
    const saved = await repo.save(cur);
    expect(saved.nameEn).toBe('My Own Kunafa Name');
    // Whole lifecycle state for the product unchanged — including
    // attempt/updated timestamps (a price save is not a translation
    // attempt and must not rewrite the row).
    expect(norm(await rowsFor(p.id))).toEqual(before);
  });

  it('(9) source fingerprint covers every translated field; non-translated fields do not break it', async () => {
    const repo = ds.getRepository(Product);
    const p = await makeProduct({
      nameAr: 'برجر لحم',
      description: 'برجر لحم طازج',
      descriptionAr: 'برجر لحم طازج',
    });
    const nameRow = async () => (await rowsFor(p.id, 'nameEn'))[0];
    const descRow = async () => (await rowsFor(p.id, 'descriptionEn'))[0];

    expect((await nameRow()).sourceVersion).toBe(sha('برجر لحم'));
    expect((await descRow()).sourceVersion).toBe(sha('برجر لحم طازج'));
    expect((await descRow()).status).toBe('completed');

    // Changing the name source moves ONLY the name fingerprint.
    let cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = 'برجر فراخ';
    await repo.save(cur);
    expect((await nameRow()).sourceVersion).toBe(sha('برجر فراخ'));
    expect((await descRow()).sourceVersion).toBe(sha('برجر لحم طازج'));

    // Changing the description source moves ONLY the description one.
    cur = await repo.findOneByOrFail({ id: p.id });
    cur.description = 'برجر فراخ طازج';
    cur.descriptionAr = 'برجر فراخ طازج';
    await repo.save(cur);
    expect((await descRow()).sourceVersion).toBe(sha('برجر فراخ طازج'));
    expect((await nameRow()).sourceVersion).toBe(sha('برجر فراخ'));

    // Even a punctuation-only source change is a new version.
    cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = 'برجر فراخ!';
    await repo.save(cur);
    expect((await nameRow()).sourceVersion).toBe(sha('برجر فراخ!'));
    expect((await nameRow()).status).toBe('completed');

    // Non-translated fields (price/stock/image/unit) break nothing:
    // both rows stay exactly as they were.
    const before = norm(await rowsFor(p.id));
    cur = await repo.findOneByOrFail({ id: p.id });
    cur.price = 123;
    cur.stock = 7;
    cur.imageUrl = 'https://example.invalid/x.png';
    cur.unit = 'box';
    await repo.save(cur);
    expect(norm(await rowsFor(p.id))).toEqual(before);

    // Manual translation + source change: fingerprint stays pinned to
    // the version the manual text was built on, status goes stale.
    cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameEn = 'Hand Written Burger';
    await repo.save(cur);
    expect((await nameRow()).sourceVersion).toBe(sha('برجر فراخ!'));
    cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = 'ساندويتش فراخ';
    await repo.save(cur);
    const stale = await nameRow();
    expect(stale.status).toBe('stale');
    expect(stale.manual).toBe(true);
    expect(stale.translatedText).toBe('Hand Written Burger');
    expect(stale.sourceVersion).toBe(sha('برجر فراخ!'));
    expect(stale.sourceVersion).not.toBe(sha('ساندويتش فراخ'));
  });

  it('(10) subscriber restart after disconnect: resumes with no duplicate rows or lost state', async () => {
    const before = norm(await rowsFor(productId));
    expect(before.length).toBeGreaterThan(0);
    const beforeIds = before.map((r: CtRow) => r.id).sort();

    // Full disconnect + fresh DataSource/subscriber instance, as after
    // a process restart. Migration re-run must also stay idempotent.
    await ds.destroy();
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'translation-lifecycle.sql'),
      'utf8',
    );
    await client.query(sql);
    ds = new DataSource({
      type: 'postgres',
      url: DB_URL,
      entities: ALL_ENTITIES,
      subscribers: [ContentI18nSubscriber],
      synchronize: true,
      logging: false,
    });
    await ds.initialize();

    // First save after restart (unrelated price change on the product
    // whose manual translation is stale): no new rows, same row ids,
    // stale manual state preserved exactly.
    const repo = ds.getRepository(Product);
    const cur = await repo.findOneByOrFail({ id: productId });
    cur.price = 140;
    await repo.save(cur);
    const after = norm(await rowsFor(productId));
    expect(after).toHaveLength(before.length);
    expect(after.map((r: CtRow) => r.id).sort()).toEqual(beforeIds);
    const nameRow = must(
      after.find((r) => r.field === 'nameEn'),
      'nameRow',
    );
    expect(nameRow.status).toBe('stale');
    expect(nameRow.manual).toBe(true);
    expect(nameRow.translatedText).toBe('My Special Kofta');
    expect(nameRow.sourceVersion).toBe(sha('كفتة على الفحم'));
  });
});
