// Notify8 proof (2026-12-22): real-Postgres evidence for the
// notify8 fixes that were previously fake-only / NOT RUN:
//   - WhatsApp claim ownership + conditional delete (real SQL)
//   - ambiguous Meta failure keeps claim + counters; confirmed
//     4xx releases both
//   - OFF channel = zero durable DB writes
//   - concurrent same-idempotency sends: one claim wins on PG
//   - Excel undo skips edited/linked, audit inside the tx, and
//     an audit failure rolls the delete back
//   - AI published image revoked when attestation governance
//     is switched off (synthetic attestation only)
// Synthetic data only. The Meta sender is an injected stub — no
// network, no real send. Runs ONLY against a throwaway DB the
// caller provides:
//   NOTIFY8_PROOF_DB_URL=postgres://u:p@127.0.0.1:PORT/notify8proof \
//     npx jest --config ./test/jest-e2e.json \
//       test/notify8-proof.e2e-spec.ts --maxWorkers=1
// Without the env var the suite skips. The guard refuses
// non-local hosts and any DB whose name lacks "notify8proof" —
// this spec dropSchema-syncs, so it must never point at a real DB.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import {
  ALL_ENTITIES,
  AiProductImageVariant,
  AppConfig,
  AuditLog,
  Category,
  Favorite,
  Product,
  User,
  Vendor,
} from '../src/entities';
import { WhatsappService } from '../src/whatsapp/whatsapp.module';
import { CatalogService } from '../src/catalog/catalog.module';
import { PRODUCT_IMPORT_HEADERS } from '../src/catalog/product-excel';

const DB_URL = process.env.NOTIFY8_PROOF_DB_URL;
const itDescribe = DB_URL ? describe : describe.skip;

function assertThrowaway(url: string) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname))
    throw new Error(`notify8-proof refuses non-local host ${u.hostname}`);
  if (!u.pathname.includes('notify8proof'))
    throw new Error('notify8-proof DB name must contain notify8proof');
}

itDescribe('notify8 proof — real PG, synthetic only', () => {
  jest.setTimeout(300000);
  let ds: DataSource;
  let ownerId: string;
  let vendorId: string;
  let categoryId: string;
  const OLD_ENV = { ...process.env };

  const configRows = async (like: string) =>
    ds.query<Array<{ key: string; value: Record<string, unknown> }>>(
      'SELECT key, value FROM app_config WHERE key LIKE $1 ORDER BY key',
      [like],
    );
  const counterSum = async () => {
    const rows = await configRows('wa-rate:%');
    return rows.reduce((a, r) => a + Number(r.value?.n ?? 0), 0);
  };
  const waSvc = (sender: () => Promise<{ ok: boolean; status: number }>) =>
    new WhatsappService(
      ds.getRepository(AppConfig),
      ds.getRepository(AuditLog),
      ds.getRepository(User),
      ds,
      sender,
    );
  const catalogSvc = () =>
    new CatalogService(
      {} as never, // push — not on these paths
      ds.getRepository(Category),
      ds.getRepository(Vendor),
      ds.getRepository(Product),
      ds.getRepository(User),
      {} as never, // notifications
      ds.getRepository(AuditLog),
      {} as never, // subs
      {} as never, // plans
      {} as never, // resources
      ds,
      // Subscription-paid gate is not under test here; the undo
      // guards that ARE under test run against real rows.
      { assertFirstSubscriptionPaid: () => Promise.resolve() } as never,
      {
        isPhotoReferenced: () => Promise.resolve(false),
        removeObject: () => Promise.resolve(),
      } as never,
      {} as never, // favorites svc (undo counts Favorite rows)
      {} as never, // stockWatch svc (undo counts rows)
    );

  beforeAll(async () => {
    assertThrowaway(DB_URL as string);
    process.env.WHATSAPP_ACCESS_TOKEN = 'synthetic-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '000000000000000';
    process.env.WHATSAPP_APP_SECRET = 'synthetic-secret';
    ds = new DataSource({
      type: 'postgres',
      url: DB_URL,
      entities: ALL_ENTITIES,
      synchronize: true,
      dropSchema: true,
    });
    await ds.initialize();
    const owner = await ds.getRepository(User).save({
      fullName: 'Notify8 Proof Owner',
      passwordHash: 'synthetic-not-a-real-hash',
      phone: '01012345678',
      status: 'active',
      role: 'customer',
    } as never);
    ownerId = (owner as unknown as { id: string }).id;
    const cat = await ds.getRepository(Category).save({
      nameAr: 'قسم إثبات',
      slug: 'notify8-proof',
    } as never);
    categoryId = (cat as unknown as { id: string }).id;
    const vendor = await ds.getRepository(Vendor).save({
      ownerId,
      nameAr: 'نشاط إثبات',
      categoryId,
      status: 'approved',
    } as never);
    vendorId = (vendor as unknown as { id: string }).id;
    await ds.getRepository(AppConfig).save({
      key: 'whatsapp',
      value: { enabled: false, senderNumber: '01000000000', verifyToken: 'x' },
    } as never);
  });

  afterAll(async () => {
    process.env = { ...OLD_ENV };
    if (ds?.isInitialized) await ds.destroy();
  });

  it('OFF channel: 25 sends = zero durable DB writes', async () => {
    const svc = waSvc(() => Promise.resolve({ ok: true, status: 200 }));
    const before = await ds.query<Array<{ c: number }>>(
      'SELECT count(*)::int AS c FROM app_config',
    );
    for (let i = 0; i < 25; i++) {
      const r = await svc.sendNotification(ownerId, 'عنوان', 'نص', {
        idempotencyKey: `off-${i}`,
      });
      expect(r.skipped).toBe('disabled');
    }
    const m = await svc.durableMetricsToday();
    expect(m).toMatchObject({
      sent: 0,
      failed: 0,
      skipped: 0,
      available: true,
    });
    const after = await ds.query<Array<{ c: number }>>(
      'SELECT count(*)::int AS c FROM app_config',
    );
    expect(after[0].c).toBe(before[0].c);
    expect(await configRows('wa-metrics:%')).toEqual([]);
    expect(await configRows('wa-claim:%')).toEqual([]);
    expect(await configRows('wa-rate:%')).toEqual([]);
    // Turn the channel ON for the remaining WhatsApp proofs.
    await ds.query(
      `UPDATE app_config SET value = value || '{"enabled":true}'::jsonb WHERE key='whatsapp'`,
    );
  });

  it('ambiguous 500 keeps claim + counters; conditional delete needs the owner token', async () => {
    let calls = 0;
    const svc = waSvc(() => {
      calls++;
      return Promise.resolve({ ok: false, status: 500 });
    });
    const r1 = await svc.sendNotification(ownerId, 'عنوان', 'نص', {
      idempotencyKey: 'amb-1',
    });
    expect(r1).toMatchObject({ ok: false, ambiguous: true });
    const claims = await configRows('wa-claim:idem:%');
    expect(claims).toHaveLength(1);
    expect(typeof claims[0].value.owner).toBe('string');
    expect(await counterSum()).toBe(3); // user-hour + user-day + global-day
    const r2 = await svc.sendNotification(ownerId, 'عنوان', 'نص', {
      idempotencyKey: 'amb-1',
    });
    expect(r2.skipped).toBe('duplicate');
    expect(calls).toBe(1);
    // Ownership: a wrong token cannot delete the claim on real PG.
    const priv = svc as unknown as {
      releaseClaim: (k: string, o?: string) => Promise<void>;
    };
    await priv.releaseClaim(claims[0].key, 'wrong-owner-token');
    expect(await configRows('wa-claim:idem:%')).toHaveLength(1);
    await priv.releaseClaim(claims[0].key, claims[0].value.owner as string);
    expect(await configRows('wa-claim:idem:%')).toHaveLength(0);
  });

  it('confirmed 400 releases claim + day/global counters (hour kept, union/stage5); retry then succeeds', async () => {
    const before = await counterSum();
    let status = 400;
    const svc = waSvc(() => Promise.resolve({ ok: status === 200, status }));
    const r1 = await svc.sendNotification(ownerId, 'عنوان', 'نص', {
      idempotencyKey: 'conf-1',
    });
    expect(r1).toMatchObject({ ok: false, ambiguous: false });
    expect(await configRows('wa-claim:idem:%')).toHaveLength(0);
    // Union: stage5 partial release — claim + day/global return,
    // the per-user hour attempt counter stays (anti-amplification).
    expect(await counterSum()).toBe(before + 1);
    status = 200;
    const r2 = await svc.sendNotification(ownerId, 'عنوان', 'نص', {
      idempotencyKey: 'conf-1',
    });
    expect(r2.ok).toBe(true);
    expect(await counterSum()).toBe(before + 1 + 3);
    const m = await svc.durableMetricsToday();
    expect(m.available).toBe(true);
    expect(m.sent).toBeGreaterThanOrEqual(1);
    expect(m.failed).toBeGreaterThanOrEqual(1);
    // Aggregated flush: exactly one durable row per metric kind.
    const metricRows = await configRows('wa-metrics:%');
    expect(metricRows.length).toBeLessThanOrEqual(3);
  });

  it('concurrent same-idempotency sends: exactly one claim wins on PG', async () => {
    let calls = 0;
    const sender = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
      return { ok: true, status: 200 };
    };
    const a = waSvc(sender);
    const b = waSvc(sender);
    const [ra, rb] = await Promise.all([
      a.sendNotification(ownerId, 'عنوان', 'نص', { idempotencyKey: 'race-1' }),
      b.sendNotification(ownerId, 'عنوان', 'نص', { idempotencyKey: 'race-1' }),
    ]);
    const oks = [ra, rb].filter((r) => r.ok).length;
    const dups = [ra, rb].filter((r) => r.skipped === 'duplicate').length;
    expect(oks).toBe(1);
    expect(dups).toBe(1);
    expect(calls).toBe(1);
  });

  const mkProduct = async (
    nameAr: string,
    extra: Record<string, unknown> = {},
  ) => {
    const p = await ds.getRepository(Product).save({
      vendorId,
      categoryId,
      nameAr,
      price: 100,
      stock: 5,
      imageUrl: null,
      imageAiGenerated: false,
      ...extra,
    } as never);
    return (p as unknown as { id: string }).id;
  };
  const snap = (
    id: string,
    nameAr: string,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    nameAr,
    price: 100,
    stock: 5,
    imageUrl: null,
    imageAiGenerated: false,
    ...extra,
  });
  const storeBatch = async (
    batchId: string,
    productIds: string[],
    snapshots: unknown[],
  ) => {
    const rec = {
      kind: 'product-import-batch',
      fingerprint: 'proof-fp',
      vendorId,
      actorId: ownerId,
      idemKey: `product-import-idem:proof-${batchId}`,
      batchId,
      productIds,
      productSnapshots: snapshots,
      createdAt: new Date().toISOString(),
      result: { batchId, createdCount: productIds.length },
    };
    for (const key of [
      `product-import-batch:${batchId}`,
      rec.idemKey,
      `product-import-latest:${vendorId}`,
    ]) {
      const repo = ds.getRepository(AppConfig);
      const existing = await repo.findOne({ where: { key } });
      await repo.save(
        (existing ? { ...existing, value: rec } : { key, value: rec }) as never,
      );
    }
    return rec;
  };

  it('Excel undo: deletes clean, skips edited/favorite/AI-linked, audit + records in tx', async () => {
    const clean = await mkProduct('منتج نظيف');
    const edited = await mkProduct('منتج معدل');
    const fav = await mkProduct('منتج مفضلة');
    const ai = await mkProduct('منتج صورة ذكاء', { imageAiGenerated: true });
    await ds.getRepository(Favorite).save({
      userId: ownerId,
      targetType: 'product',
      targetId: fav,
    } as never);
    const batchId = randomUUID();
    await storeBatch(
      batchId,
      [clean, edited, fav, ai],
      [
        snap(clean, 'منتج نظيف'),
        // Snapshot price differs from the live row = edited since import.
        snap(edited, 'منتج معدل', { price: 90 }),
        snap(fav, 'منتج مفضلة'),
        snap(ai, 'منتج صورة ذكاء', { imageAiGenerated: true }),
      ],
    );
    const out = await catalogSvc().undoImportProducts(
      vendorId,
      ownerId,
      batchId,
    );
    expect(out.deleted).toEqual([clean]);
    expect(out.skipped.map((s) => s.id).sort()).toEqual(
      [edited, fav, ai].sort(),
    );
    const remaining = await ds.getRepository(Product).find({
      where: [{ id: clean }, { id: edited }, { id: fav }, { id: ai }],
    });
    expect(remaining.map((r) => r.id).sort()).toEqual([edited, fav, ai].sort());
    const audits = await ds.query<
      Array<{ action: string; details: Record<string, unknown> }>
    >(
      `SELECT action, details FROM ${ds.getMetadata(AuditLog).tableName}
        WHERE action='product.import_undone'`,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].details.batchId).toBe(batchId);
    expect(audits[0].details.deletedCount).toBe(1);
    const batchRow = await configRows(`product-import-batch:${batchId}`);
    expect(batchRow[0].value.undoneAt).toBeTruthy();
    expect(batchRow[0].value.undoneProductIds).toEqual([clean]);
    const latest = await configRows(`product-import-latest:${vendorId}`);
    expect(latest[0].value.undoneAt).toBeTruthy();
  });

  it('Excel undo: audit failure inside tx rolls back the delete', async () => {
    const clean2 = await mkProduct('منتج تراجع تدقيق');
    const batchId = randomUUID();
    await storeBatch(batchId, [clean2], [snap(clean2, 'منتج تراجع تدقيق')]);
    const auditTable = ds.getMetadata(AuditLog).tableName;
    await ds.query(`
      CREATE OR REPLACE FUNCTION notify8_proof_block_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'product.import_undone'
           AND NEW.details->>'batchId' = '${batchId}' THEN
          RAISE EXCEPTION 'notify8-proof audit block';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await ds.query(
      `CREATE TRIGGER notify8_proof_block_audit_trg BEFORE INSERT ON ${auditTable}
         FOR EACH ROW EXECUTE FUNCTION notify8_proof_block_audit()`,
    );
    try {
      await expect(
        catalogSvc().undoImportProducts(vendorId, ownerId, batchId),
      ).rejects.toThrow();
    } finally {
      await ds.query(
        `DROP TRIGGER IF EXISTS notify8_proof_block_audit_trg ON ${auditTable}`,
      );
      await ds.query('DROP FUNCTION IF EXISTS notify8_proof_block_audit()');
    }
    // Rolled back: product alive, batch record not marked undone.
    const still = await ds
      .getRepository(Product)
      .findOne({ where: { id: clean2 } });
    expect(still).toBeTruthy();
    const batchRow = await configRows(`product-import-batch:${batchId}`);
    expect(batchRow[0].value.undoneAt).toBeUndefined();
    // With the block removed the same undo succeeds.
    const out = await catalogSvc().undoImportProducts(
      vendorId,
      ownerId,
      batchId,
    );
    expect(out.deleted).toEqual([clean2]);
  });

  it('Excel import: audit failure inside tx rolls back the whole import (union)', async () => {
    const svc = catalogSvc();
    const csv = `${PRODUCT_IMPORT_HEADERS.join(',')}\nمنتج اتحاد تدقيق,150,,,,,,,,,,`;
    const file = {
      buffer: Buffer.from(csv),
      originalname: 'union.csv',
      size: Buffer.byteLength(csv),
    };
    const preview = await svc.previewImportProducts(vendorId, ownerId, file);
    const opts = {
      fingerprint: preview.fingerprint,
      idempotencyKey: 'union-import-audit-1',
    };
    const auditTable = ds.getMetadata(AuditLog).tableName;
    await ds.query(`
      CREATE OR REPLACE FUNCTION union_proof_block_import_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'product.imported' THEN
          RAISE EXCEPTION 'union-proof import audit block';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await ds.query(
      `CREATE TRIGGER union_proof_block_import_audit_trg BEFORE INSERT ON ${auditTable}
         FOR EACH ROW EXECUTE FUNCTION union_proof_block_import_audit()`,
    );
    try {
      await expect(
        svc.importProducts(vendorId, ownerId, file, false, false, opts),
      ).rejects.toThrow();
    } finally {
      await ds.query(
        `DROP TRIGGER IF EXISTS union_proof_block_import_audit_trg ON ${auditTable}`,
      );
      await ds.query(
        'DROP FUNCTION IF EXISTS union_proof_block_import_audit()',
      );
    }
    // No half state on real PG: no product, no batch/idem/latest
    // record, no audit row — and the preview was not consumed,
    // so the identical confirm succeeds once audit writes work.
    const products = await ds
      .getRepository(Product)
      .find({ where: { vendorId, nameAr: 'منتج اتحاد تدقيق' } });
    expect(products).toEqual([]);
    expect(
      await configRows('product-import-idem:%union-import-audit-1%'),
    ).toEqual([]);
    const audits = await ds.query<Array<{ c: number }>>(
      `SELECT count(*)::int AS c FROM ${auditTable} WHERE action='product.imported'`,
    );
    expect(audits[0].c).toBe(0);
    const out = (await svc.importProducts(
      vendorId,
      ownerId,
      file,
      false,
      false,
      opts,
    )) as { createdCount: number };
    expect(out.createdCount).toBe(1);
    const auditsAfter = await ds.query<Array<{ c: number }>>(
      `SELECT count(*)::int AS c FROM ${auditTable} WHERE action='product.imported'`,
    );
    expect(auditsAfter[0].c).toBe(1);
  });

  it('AI image: published stays under synthetic attestation, revoked when governance off', async () => {
    const url = 'https://example.invalid/notify8-proof-ai.png';
    const prodId = await mkProduct('منتج صورة منشورة', {
      imageUrl: url,
      imageAiGenerated: true,
    });
    const variant = await ds.getRepository(AiProductImageVariant).save({
      vendorId,
      productId: prodId,
      requestedBy: ownerId,
      state: 'approved',
      provider: 'synthetic',
      prompt: 'proof prompt',
      imageData: null,
      publishedUrl: url,
      dayKey: new Date().toISOString().slice(0, 10),
    } as never);
    const variantId = (variant as unknown as { id: string }).id;
    const svc = catalogSvc() as unknown as {
      aiImageRevokePublishedIfGovernanceOff: (v?: string) => Promise<number>;
    };
    // Synthetic attestation ON: nothing revoked.
    process.env.AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION = 'true';
    process.env.AI_IMAGE_ATTESTATION_APPROVED_BY = 'proof-owner';
    process.env.AI_IMAGE_ATTESTATION_APPROVED_AT = '2026-12-20T00:00:00Z';
    process.env.AI_IMAGE_ATTESTATION_SCOPE = 'all';
    expect(await svc.aiImageRevokePublishedIfGovernanceOff(vendorId)).toBe(0);
    let prod = (await ds
      .getRepository(Product)
      .findOne({ where: { id: prodId } })) as unknown as {
      imageUrl: string | null;
      imageAiGenerated: boolean;
    };
    expect(prod.imageUrl).toBe(url);
    // Governance OFF: published image withdrawn everywhere.
    delete process.env.AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION;
    delete process.env.AI_IMAGE_ATTESTATION_APPROVED_BY;
    delete process.env.AI_IMAGE_ATTESTATION_APPROVED_AT;
    delete process.env.AI_IMAGE_ATTESTATION_SCOPE;
    expect(await svc.aiImageRevokePublishedIfGovernanceOff(vendorId)).toBe(1);
    prod = (await ds
      .getRepository(Product)
      .findOne({ where: { id: prodId } })) as typeof prod;
    expect(prod.imageUrl).toBeNull();
    expect(prod.imageAiGenerated).toBe(false);
    const v = (await ds
      .getRepository(AiProductImageVariant)
      .findOne({ where: { id: variantId } })) as unknown as {
      state: string;
      publishedUrl: string | null;
    };
    expect(v.state).toBe('expired');
    expect(v.publishedUrl).toBeNull();
    const audits = await ds.query<
      Array<{ action: string; details: Record<string, unknown> }>
    >(
      `SELECT action, details FROM ${ds.getMetadata(AuditLog).tableName}
        WHERE action='ai_image.revoked_governance_off'`,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].details.vendorId).toBe(vendorId);
  });
});
