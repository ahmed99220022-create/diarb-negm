// R2 task 3 (2026-12-17) — translatable entities WITHOUT updatedAt
// + translation worker failure/recovery, on a real throwaway PG.
//
// Translatable entities (an *En twin column) and their ordering
// timestamp, audited in src/entities.ts:
//   WITH @UpdateDateColumn updatedAt (13): categories, vendors,
//     products, bookable_resources, delivery_companies,
//     company_tasks, news_items, ad_campaigns, ad_payments, jobs,
//     coupons, seeker_profiles, banners.
//   WITHOUT updatedAt (createdAt only) (3): subscription_plans,
//     notifications, expense_categories.
// For those three, arrival time is NOT a reliable order: a queued
// old message redelivered after recovery arrives "newer" than the
// current one. The guard is therefore the current-row fingerprint:
// a translation is adopted (insert or update) only when its source
// text (sourceVersion = SHA-256 of it) and translated text match
// the entity row as it currently stands in the DB.
//
// There is no async translation queue/worker in the codebase —
// translation is synchronous in ContentI18nSubscriber. "Worker"
// failure/recovery is therefore simulated faithfully at that seam:
// process death mid-transaction, a pending row left behind, a
// lifecycle write that raises in Postgres, and at-least-once
// redelivery of subscriber events (duplicate + out-of-order).
//
// Runs ONLY against a throwaway local DB the caller provides:
//   TRANSLATION_R2_TEST_DB_URL=postgres://tlr2@127.0.0.1:5523/tlr2_test \
//     npx jest --config ./test/jest-e2e.json \
//       test/translation-r2-no-updatedat-worker.e2e-spec.ts --runInBand
// The guard refuses non-local hosts and the shared :5432 cluster.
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
import {
  ALL_ENTITIES,
  Category,
  ExpenseCategory,
  Notification,
  Product,
  SubscriptionPlan,
  User,
  Vendor,
} from '../src/entities';
import { ContentI18nSubscriber } from '../src/content-i18n.subscriber';

const DB_URL = process.env.TRANSLATION_R2_TEST_DB_URL;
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

itDescribe('R2 no-updatedAt entities + worker recovery — real PG', () => {
  jest.setTimeout(180000);
  let client: PgClient;
  let ds: DataSource;
  let userId: string;
  let vendorId: string;
  let categoryId: string;
  const stamp = Date.now();

  const ct = async (
    table: string,
    id: string,
    field?: string,
  ): Promise<CtRow[]> => {
    const r = field
      ? await client.query<CtRow>(
          `SELECT * FROM public.content_translations
          WHERE "entityTable"=$1 AND "entityId"=$2 AND field=$3
          ORDER BY "targetLang"`,
          [table, id, field],
        )
      : await client.query<CtRow>(
          `SELECT * FROM public.content_translations
          WHERE "entityTable"=$1 AND "entityId"=$2
          ORDER BY field, "targetLang"`,
          [table, id],
        );
    return r.rows;
  };

  // At-least-once redelivery of a subscriber event ("worker message")
  // with the real TypeORM metadata columns, as the live path sees.
  const redeliver = async (
    entityClass: new () => unknown,
    snapshot: Record<string, unknown>,
    oldSnapshot: Record<string, unknown> | null,
  ): Promise<void> => {
    const meta = ds.getMetadata(entityClass);
    const sub = new ContentI18nSubscriber();
    await sub.afterUpdate({
      entity: { ...snapshot },
      databaseEntity: oldSnapshot ? { ...oldSnapshot } : null,
      metadata: {
        tableName: meta.tableName,
        columns: meta.columns.map((c) => ({
          propertyName: c.propertyName,
          databaseName: c.databaseName,
        })),
      },
      manager: ds.manager,
    } as never);
  };

  const snap = (e: object): Record<string, unknown> => ({ ...e });

  beforeAll(async () => {
    const url = new URL(DB_URL as string);
    if (
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      (url.port || '5432') === '5432'
    ) {
      throw new Error(
        'TRANSLATION_R2_TEST_DB_URL must be a throwaway local PG ' +
          'on its own port (never the shared :5432, never remote)',
      );
    }
    client = new PgClient({ connectionString: DB_URL });
    await client.connect();
    await client.query(
      `CREATE OR REPLACE FUNCTION public.uuid_generate_v4()
         RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$`,
    );
    await client.query(
      'DROP TABLE IF EXISTS public.content_translations CASCADE',
    );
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
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        phone: `01${String(stamp).slice(-9)}`,
        passwordHash: 'x',
        fullName: 'R2 Worker Owner',
      } as Partial<User>),
    );
    userId = user.id;
    const category = await ds.getRepository(Category).save(
      ds.getRepository(Category).create({
        nameAr: 'مطاعم',
        slug: `tl-r2-${stamp}`,
      } as Partial<Category>),
    );
    categoryId = category.id;
    const vendor = await ds.getRepository(Vendor).save(
      ds.getRepository(Vendor).create({
        ownerId: userId,
        nameAr: 'مطعم الاختبار',
        categoryId,
      } as Partial<Vendor>),
    );
    vendorId = vendor.id;
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await client?.end();
  });

  it('(1) expense_categories (no updatedAt): create writes completed row with current fingerprint', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const e = await repo.save(
      repo.create({
        name: `مصروفات أكل ${stamp}`,
        nameAr: `مصروفات أكل ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    expect(e.nameEn).toBeTruthy();
    const rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe(`مصروفات أكل ${stamp}`);
    expect(rows[0].sourceVersion).toBe(sha(`مصروفات أكل ${stamp}`));
    expect(rows[0].translatedText).toBe(e.nameEn);
  });

  it('(2) rapid double edit + concurrent stale copies: final row describes the current source only', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const e = await repo.save(
      repo.create({
        name: `نقل ${stamp}`,
        nameAr: `نقل ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    let cur = await repo.findOneByOrFail({ id: e.id });
    cur.name = `نقل سريع ${stamp}`;
    cur.nameAr = `نقل سريع ${stamp}`;
    await repo.save(cur);
    cur = await repo.findOneByOrFail({ id: e.id });
    cur.name = `شحن سريع ${stamp}`;
    cur.nameAr = `شحن سريع ${stamp}`;
    const saved = await repo.save(cur);
    let rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha(`شحن سريع ${stamp}`));
    expect(rows[0].sourceVersion).not.toBe(sha(`نقل سريع ${stamp}`));
    expect(rows[0].translatedText).toBe(saved.nameEn);

    const a = await repo.findOneByOrFail({ id: e.id });
    const b = await repo.findOneByOrFail({ id: e.id });
    a.name = `توصيل طلبات ${stamp}`;
    a.nameAr = `توصيل طلبات ${stamp}`;
    b.name = `توصيل سريع ${stamp}`;
    b.nameAr = `توصيل سريع ${stamp}`;
    await Promise.all([repo.save(a), repo.save(b)]);
    const final = await repo.findOneByOrFail({ id: e.id });
    rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe(final.nameAr);
    expect(rows[0].sourceVersion).toBe(sha(final.nameAr as string));
    expect(rows[0].translatedText).toBe(final.nameEn);
  });

  it('(3) out-of-order + duplicate redelivery after recovery: old messages refused, duplicate idempotent', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const v1 = await repo.save(
      repo.create({
        name: `قهوة ${stamp}`,
        nameAr: `قهوة ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: v1.id }));
    let cur = await repo.findOneByOrFail({ id: v1.id });
    cur.name = `شاي ${stamp}`;
    cur.nameAr = `شاي ${stamp}`;
    await repo.save(cur);
    const s2 = snap(await repo.findOneByOrFail({ id: v1.id }));
    cur = await repo.findOneByOrFail({ id: v1.id });
    cur.name = `عصير ${stamp}`;
    cur.nameAr = `عصير ${stamp}`;
    await repo.save(cur);
    const s3 = snap(await repo.findOneByOrFail({ id: v1.id }));
    const before = await ct('expense_categories', v1.id, 'nameEn');
    expect(before[0].sourceVersion).toBe(sha(`عصير ${stamp}`));

    // Worker recovers and redelivers its backlog out of order:
    // v2 then v1, both arriving AFTER v3 is already current.
    await redeliver(ExpenseCategory, s2, s1);
    await redeliver(ExpenseCategory, s1, null);
    let rows = await ct('expense_categories', v1.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(before[0].id);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe(`عصير ${stamp}`);
    expect(rows[0].sourceVersion).toBe(sha(`عصير ${stamp}`));
    expect(rows[0].translatedText).toBe(s3.nameEn);

    // Same current message redelivered three times: no duplicate
    // row, no rewrite (attemptAt/id unchanged).
    await redeliver(ExpenseCategory, s3, s2);
    await redeliver(ExpenseCategory, s3, s2);
    await redeliver(ExpenseCategory, s3, s2);
    rows = await ct('expense_categories', v1.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(before[0].id);
    expect(new Date(rows[0].attemptAt).getTime()).toBe(
      new Date(before[0].attemptAt).getTime(),
    );
  });

  it('(4) old message arrives before ANY lifecycle row exists: no stale completed is planted', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const e = await repo.save(
      repo.create({
        name: `سكر ${stamp}`,
        nameAr: `سكر ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: e.id }));
    // Worker died before persisting any lifecycle row; meanwhile the
    // content edit committed (direct SQL = committed content whose
    // lifecycle message is still queued behind the old one).
    await client.query(
      `DELETE FROM public.content_translations
        WHERE "entityTable"='expense_categories' AND "entityId"=$1`,
      [e.id],
    );
    await client.query(
      `UPDATE public.expense_categories
          SET name=$2, "nameAr"=$2, "nameEn"=$3 WHERE id=$1`,
      [e.id, `عسل ${stamp}`, `Honey ${stamp}`],
    );
    const s2 = snap(await repo.findOneByOrFail({ id: e.id }));

    await redeliver(ExpenseCategory, s1, null); // stale message first
    expect(await ct('expense_categories', e.id, 'nameEn')).toHaveLength(0);

    await redeliver(ExpenseCategory, s2, s1); // current message
    const rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha(`عسل ${stamp}`));
    expect(rows[0].translatedText).toBe(`Honey ${stamp}`);
  });

  it('(5) notifications (no updatedAt): title/body completed, no spurious typeEn, old replay refused', async () => {
    const repo = ds.getRepository(Notification);
    const n = await repo.save(
      repo.create({
        userId,
        type: 'order_update',
        titleAr: `طلب جديد ${stamp}`,
        bodyAr: `تم استلام طلبك ${stamp}`,
      } as Partial<Notification>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: n.id }));
    let rows = await ct('notifications', n.id);
    expect(rows.some((r) => r.field === 'typeEn')).toBe(false);
    const title = rows.find((r) => r.field === 'titleEn');
    const body = rows.find((r) => r.field === 'bodyEn');
    expect(title?.status).toBe('completed');
    expect(title?.sourceVersion).toBe(sha(`طلب جديد ${stamp}`));
    expect(body?.status).toBe('completed');
    expect(body?.sourceVersion).toBe(sha(`تم استلام طلبك ${stamp}`));

    const cur = await repo.findOneByOrFail({ id: n.id });
    cur.titleAr = `طلب مؤكد ${stamp}`;
    await repo.save(cur);
    const s2 = snap(await repo.findOneByOrFail({ id: n.id }));
    await redeliver(Notification, s1, null); // old message, late
    await redeliver(Notification, s2, s1); // duplicate current
    rows = await ct('notifications', n.id, 'titleEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe(`طلب مؤكد ${stamp}`);
    expect(rows[0].sourceVersion).toBe(sha(`طلب مؤكد ${stamp}`));
    expect(rows[0].translatedText).toBe(s2.titleEn);
  });

  it('(6) subscription_plans (no updatedAt): nameEn completed, no spurious featuresEn, old replay refused', async () => {
    const repo = ds.getRepository(SubscriptionPlan);
    const p = await repo.save(
      repo.create({
        nameAr: `اشتراك شهري ${stamp}`,
        priceMonthly: 100,
        features: { ads: 5 },
      } as Partial<SubscriptionPlan>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: p.id }));
    let rows = await ct('subscription_plans', p.id);
    expect(rows.some((r) => r.field === 'featuresEn')).toBe(false);
    expect(rows.find((r) => r.field === 'nameEn')?.status).toBe('completed');

    const cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = `اشتراك سنوي ${stamp}`;
    await repo.save(cur);
    const s2 = snap(await repo.findOneByOrFail({ id: p.id }));
    await redeliver(SubscriptionPlan, s1, null);
    await redeliver(SubscriptionPlan, s2, s1);
    rows = await ct('subscription_plans', p.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha(`اشتراك سنوي ${stamp}`));
    expect(rows[0].translatedText).toBe(s2.nameEn);
  });

  it('(7) worker/process dies mid-transaction: nothing half-committed, retry completes', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    let deadId = '';
    await expect(
      ds.transaction(async (manager) => {
        const e = await manager.getRepository(ExpenseCategory).save(
          manager.getRepository(ExpenseCategory).create({
            name: `حليب ${stamp}`,
            nameAr: `حليب ${stamp}`,
          } as Partial<ExpenseCategory>),
        );
        deadId = e.id;
        throw new Error('simulated process death mid-transaction');
      }),
    ).rejects.toThrow('simulated process death');
    // No content row, no orphan lifecycle row: the task is not
    // silently half-done; the caller sees the failure and retries.
    expect(await repo.findOneBy({ id: deadId })).toBeNull();
    expect(await ct('expense_categories', deadId)).toHaveLength(0);

    const retry = await repo.save(
      repo.create({
        name: `حليب ${stamp}`,
        nameAr: `حليب ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    const rows = await ct('expense_categories', retry.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha(`حليب ${stamp}`));
  });

  it('(8) pending left behind by a dead worker: redelivery completes it; stale completion never adopted', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const e = await repo.save(
      repo.create({
        name: `جبنة ${stamp}`,
        nameAr: `جبنة ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: e.id }));
    const rowId = (await ct('expense_categories', e.id, 'nameEn'))[0].id;
    // beginTranslation persisted, worker died before completing.
    await client.query(
      `UPDATE public.content_translations
          SET status='pending', "translatedText"=NULL
        WHERE id=$1`,
      [rowId],
    );
    await redeliver(ExpenseCategory, s1, null);
    let rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(rowId); // same task, not a duplicate
    expect(rows[0].status).toBe('completed');
    expect(rows[0].translatedText).toBe(s1.nameEn);
    expect(rows[0].sourceVersion).toBe(sha(`جبنة ${stamp}`));

    // Pending again, and the source moves while the worker is down.
    await client.query(
      `UPDATE public.content_translations
          SET status='pending', "translatedText"=NULL
        WHERE id=$1`,
      [rowId],
    );
    await client.query(
      `UPDATE public.expense_categories
          SET name=$2, "nameAr"=$2, "nameEn"=$3 WHERE id=$1`,
      [e.id, `زبدة ${stamp}`, `Butter ${stamp}`],
    );
    const s2 = snap(await repo.findOneByOrFail({ id: e.id }));
    // The dead worker's old completion message finally arrives:
    // it must NOT complete the translation for the new source.
    await redeliver(ExpenseCategory, s1, null);
    rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('pending'); // explicit, not false completed
    expect(rows[0].sourceVersion).toBe(sha(`جبنة ${stamp}`));
    expect(rows[0].sourceVersion).not.toBe(sha(`زبدة ${stamp}`));
    // Recovery with the current message completes the same row.
    await redeliver(ExpenseCategory, s2, s1);
    rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(rowId);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha(`زبدة ${stamp}`));
    expect(rows[0].translatedText).toBe(`Butter ${stamp}`);
  });

  it('(9) lifecycle write failure: loud, content survives, no false completed, next save recovers', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const e = await repo.save(
      repo.create({
        name: `زيت ${stamp}`,
        nameAr: `زيت ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    await client.query(`
      CREATE OR REPLACE FUNCTION public.tl_r2_fail() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'tl r2 simulated lifecycle write failure';
      END $$`);
    await client.query(`
      CREATE TRIGGER tl_r2_fail_trg
      BEFORE INSERT OR UPDATE ON public.content_translations
      FOR EACH ROW EXECUTE FUNCTION public.tl_r2_fail()`);
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const cur = await repo.findOneByOrFail({ id: e.id });
      cur.name = `زيت زيتون ${stamp}`;
      cur.nameAr = `زيت زيتون ${stamp}`;
      await repo.save(cur); // content save itself must survive
      const inDb = await repo.findOneByOrFail({ id: e.id });
      expect(inDb.nameAr).toBe(`زيت زيتون ${stamp}`);
      const rows = await ct('expense_categories', e.id, 'nameEn');
      expect(rows).toHaveLength(1);
      expect(rows[0].sourceVersion).toBe(sha(`زيت ${stamp}`));
      expect(rows[0].sourceVersion).not.toBe(sha(inDb.nameAr as string));
      expect(errSpy.mock.calls.flat().join(' ')).toContain(
        '[translation-lifecycle] persist failed',
      );
    } finally {
      errSpy.mockRestore();
      await client.query(
        'DROP TRIGGER IF EXISTS tl_r2_fail_trg ON public.content_translations',
      );
      await client.query('DROP FUNCTION IF EXISTS public.tl_r2_fail()');
    }
    const cur = await repo.findOneByOrFail({ id: e.id });
    cur.isDefault = true;
    const saved = await repo.save(cur);
    const rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceVersion).toBe(sha(`زيت زيتون ${stamp}`));
    expect(rows[0].translatedText).toBe(saved.nameEn);
  });

  it('(10) untranslatable source ends failed with a reason — never pending forever or false completed', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    // A lone Arabic tanwin: non-empty source, empty generated result.
    const e = await repo.save(
      repo.create({
        name: 'ً',
        nameAr: 'ً',
      } as Partial<ExpenseCategory>),
    );
    const rows = await ct('expense_categories', e.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].failureReason).toBe('empty_translation_result');
    expect(rows[0].translatedText).toBeNull();
    expect(rows[0].sourceVersion).toBe(sha('ً'));
  });

  it('(11) products (with updatedAt): equal-timestamp old replay is refused by the current-row guard', async () => {
    const repo = ds.getRepository(Product);
    const p = await repo.save(
      repo.create({
        vendorId,
        categoryId,
        nameAr: `برجر لحم ${stamp}`,
        price: 80,
      } as Partial<Product>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: p.id }));
    const cur = await repo.findOneByOrFail({ id: p.id });
    cur.nameAr = `برجر فراخ ${stamp}`;
    await repo.save(cur);
    const s2 = snap(await repo.findOneByOrFail({ id: p.id }));
    const before = await ct('products', p.id, 'nameEn');
    expect(before[0].sourceVersion).toBe(sha(`برجر فراخ ${stamp}`));
    // Old message forged/replayed with the SAME attempt timestamp
    // as the current row (rapid edits in one millisecond): equal
    // time alone must not let it overwrite.
    const forgedOld = { ...s1, updatedAt: new Date(before[0].attemptAt) };
    await redeliver(Product, forgedOld, null);
    const rows = await ct('products', p.id, 'nameEn');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].sourceText).toBe(`برجر فراخ ${stamp}`);
    expect(rows[0].sourceVersion).toBe(sha(`برجر فراخ ${stamp}`));
    expect(rows[0].translatedText).toBe(s2.nameEn);
  });

  it('(12) restart: fresh DataSource/subscriber, duplicate + unrelated save keep ids and state', async () => {
    const repo = ds.getRepository(ExpenseCategory);
    const e = await repo.save(
      repo.create({
        name: `أرز ${stamp}`,
        nameAr: `أرز ${stamp}`,
      } as Partial<ExpenseCategory>),
    );
    const s1 = snap(await repo.findOneByOrFail({ id: e.id }));
    const before = await ct('expense_categories', e.id);
    expect(before.length).toBeGreaterThan(0);

    await ds.destroy();
    ds = new DataSource({
      type: 'postgres',
      url: DB_URL,
      entities: ALL_ENTITIES,
      subscribers: [ContentI18nSubscriber],
      synchronize: true,
      logging: false,
    });
    await ds.initialize();

    await redeliver(ExpenseCategory, s1, null); // duplicate after restart
    const repo2 = ds.getRepository(ExpenseCategory);
    const cur = await repo2.findOneByOrFail({ id: e.id });
    cur.isDefault = true;
    await repo2.save(cur);
    const after = await ct('expense_categories', e.id);
    expect(after).toHaveLength(before.length);
    expect(after.map((r) => r.id).sort()).toEqual(
      before.map((r) => r.id).sort(),
    );
    const nameRow = after.find((r) => r.field === 'nameEn');
    expect(nameRow?.status).toBe('completed');
    expect(nameRow?.sourceVersion).toBe(sha(`أرز ${stamp}`));
  });
});
