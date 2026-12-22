// Product Excel import — LIVE API adversarial proof (2026-12-22).
// Real HTTP against a locally booted seeded backend ($API_BASE) on an
// isolated synthetic Postgres; $DATABASE_URL is used ONLY to count
// audit/product rows and to install/remove a synthetic audit-blocking
// trigger (fail-inside-tx proof). No real sends, no production.
// Covers the union (deb78c3f) surface end to end: actor-bound
// preview, confirm inside tx, actor-bound replay, undo, audit
// failure rolling back import AND undo with no half state, 403 with
// zero audit, employee with/without permission, another vendor
// cannot consume someone else's preview, corrupt/oversize files,
// duplicate rows, validRows subset, and selectionFingerprint
// changing between preview and confirm failing closed.
// Rate budget note: preview+confirm share a 20/hour per-actor cap
// (guard + service), so cases are spread across actors on purpose.
import { lettersOnlyName } from './letters-name';

const BASE = process.env.API_BASE || 'http://127.0.0.1:3000';
jest.setTimeout(300000);

// pg ships no types in this repo; this is the slice used below.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as {
  Client: new (cfg: { connectionString: string }) => {
    connect: () => Promise<void>;
    query: (
      sql: string,
      params?: unknown[],
    ) => Promise<{ rows: Array<Record<string, unknown>> }>;
    end: () => Promise<void>;
  };
};

// Typed view of the JSON this spec reads back (no blind any).
type Row = {
  [key: string]: unknown;
  batch: Row | null;
  batchId: string;
  code: string;
  createdCount: number;
  deletedCount: number;
  existingDuplicate: boolean;
  failedCount: number;
  fingerprint: string;
  id: string;
  idempotentReplay: boolean;
  name: string;
  phone: string;
  row: number;
  rows: Row[];
  skippedCount: number;
  slug: string;
  status: string;
  token: string;
  totalRows: number;
  undone: boolean;
  undoneBatchId: string;
  validCount: number;
  vendorId: string;
};
type Actor = { id: string; phone: string; token: string; name: string };
type VendorRef = { id: string };

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<{ status: number; body: Row }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const txt = await res.text();
  let body: Row;
  try {
    body = JSON.parse(txt) as Row;
  } catch {
    body = { raw: txt };
  }
  return { status: res.status, body };
}

async function upload(
  path: string,
  token: string,
  filename: string,
  content: string | Buffer,
  fields: Record<string, string> = {},
): Promise<{ status: number; body: Row }> {
  const fd = new FormData();
  fd.append('file', new Blob([content], { type: 'text/csv' }), filename);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
  const txt = await res.text();
  let body: Row;
  try {
    body = JSON.parse(txt) as Row;
  } catch {
    body = { raw: txt };
  }
  return { status: res.status, body };
}

async function db(
  sql: string,
  params: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL required for live-api proof');
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname))
    throw new Error(`refusing non-local DB host ${u.hostname}`);
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const r = await c.query(sql, params);
    return r.rows;
  } finally {
    await c.end();
  }
}

const HEADERS =
  'اسم المنتج *,السعر (ج.م) *,السعر قبل الخصم (ج.م),الوصف,نوع الكمية,الكمية بالمخزون,وحدة البيع,رابط الصورة,المقاسات,النوع,متاح للبيع؟,القسم,اسم المنتج بالإنجليزية (اختياري — يتولد تلقائيًا),الوصف بالإنجليزية (اختياري — يتولد تلقائيًا)';
const csvOf = (...rows: string[]) => [HEADERS, ...rows].join('\n');
const row = (name: string, price: number) =>
  `${name},${price},,وصف ${name},محدودة,5,قطعة,,,,نعم,,,`;

let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const idem = (tag: string) => `live-${tag}-${Date.now()}-${seq++}`;

describe('product excel import — live API (union deb78c3f)', () => {
  let admin = '';
  let catId = '';
  let ownerA: Actor;
  let vendorA: VendorRef;
  let ownerB: Actor;
  let vendorB: VendorRef;
  let empFull: Actor; // products.create + products.delete on vendorA
  let empCreate: Actor; // products.create only on vendorA
  let empNone: Actor; // team member, no product permission
  let stranger: Actor;
  // Shared state across the ordered cases below.
  let batch1 = '';
  let csv1 = '';
  let fp1 = '';
  let key1 = '';
  let batchUndo = '';
  let csvUndo = '';
  let fpUndo = '';
  let keyUndo = '';

  async function freshUser(name: string): Promise<Actor> {
    const phone = freshPhone();
    const r = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: lettersOnlyName(name),
    });
    expect(r.status).toBe(201);
    const v = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: r.body.code,
    });
    expect([200, 201]).toContain(v.status);
    return {
      id: r.body.id,
      phone,
      token: v.body.token,
      name: lettersOnlyName(name),
    };
  }

  async function makeVendor(owner: Actor, nameAr: string): Promise<VendorRef> {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr,
      categoryId: catId,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const vendor: VendorRef = join.body;
    const ap = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
      ownerId: owner.id,
      categoryId: catId,
      revenueModel: 'both',
      amountMonthly: 0,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    await req('POST', `/subscriptions/vendor/${vendor.id}/grant-trial`, admin, {
      days: 365,
    });
    await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    return vendor;
  }

  async function inviteAccept(
    vendor: VendorRef,
    owner: Actor,
    emp: Actor,
    permissions: string[],
  ) {
    const invite = await req(
      'POST',
      `/vendors/${vendor.id}/team`,
      owner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'staff',
        permissions,
      },
    );
    expect([200, 201]).toContain(invite.status);
    const mine = await req('GET', '/team-invitations/mine', emp.token);
    const inv = (mine.body as unknown as Row[]).find(
      (x) => x.vendorId === vendor.id && x.status === 'pending',
    );
    expect(inv).toBeTruthy();
    const accept = await req(
      'POST',
      `/team-invitations/${inv!.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(accept.status);
  }

  const auditCount = async (action: string, vendorId: string) =>
    Number(
      (
        await db(
          `SELECT count(*)::int AS c FROM audit_log
            WHERE action = $1 AND "resourceId" = $2`,
          [action, vendorId],
        )
      )[0].c,
    );
  const productCount = async (vendorId: string, name?: string) =>
    Number(
      (
        await db(
          name
            ? `SELECT count(*)::int AS c FROM products
                WHERE "vendorId" = $1 AND "nameAr" = $2`
            : `SELECT count(*)::int AS c FROM products WHERE "vendorId" = $1`,
          name ? [vendorId, name] : [vendorId],
        )
      )[0].c,
    );

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const cats = (await req('GET', '/categories', admin))
      .body as unknown as Row[];
    catId = cats.find((c) => c.slug === 'supermarkets')!.id;

    ownerA = await freshUser('صاحب نشاط الاستيراد الأول');
    vendorA = await makeVendor(ownerA, 'سوبر ماركت الاستيراد الأول');
    ownerB = await freshUser('صاحب نشاط الاستيراد الثاني');
    vendorB = await makeVendor(ownerB, 'سوبر ماركت الاستيراد الثاني');
    empFull = await freshUser('موظف صلاحيات كاملة للمنتجات');
    empCreate = await freshUser('موظف إنشاء منتجات فقط');
    empNone = await freshUser('موظف بلا صلاحية منتجات');
    stranger = await freshUser('عميل غريب عن النشاطين');
    await inviteAccept(vendorA, ownerA, empFull, [
      'products.create',
      'products.delete',
    ]);
    await inviteAccept(vendorA, ownerA, empCreate, ['products.create']);
    await inviteAccept(vendorA, ownerA, empNone, []);
  });

  it('1) full cycle: preview -> confirm in tx -> latest -> replay same actor', async () => {
    csv1 = csvOf(
      row('منتج حي أول', 10),
      row('منتج حي ثان', 20),
      row('منتج حي غلط', -5),
    );
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      ownerA.token,
      'live1.csv',
      csv1,
    );
    expect([200, 201]).toContain(prev.status);
    expect(prev.body.totalRows).toBe(3);
    expect(prev.body.validCount).toBe(2);
    expect(prev.body.failedCount).toBe(1);
    fp1 = prev.body.fingerprint;
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    // Preview alone writes no products and no audit.
    expect(await productCount(vendorA.id)).toBe(0);
    expect(await auditCount('product.imported', vendorA.id)).toBe(0);

    key1 = idem('cycle');
    const imp = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live1.csv',
      csv1,
      { fingerprint: fp1, idempotencyKey: key1 },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(2);
    expect(imp.body.failedCount).toBe(1);
    batch1 = imp.body.batchId;
    expect(await productCount(vendorA.id)).toBe(2);
    expect(await auditCount('product.imported', vendorA.id)).toBe(1);
    const auditActor = await db(
      `SELECT "actorId" FROM audit_log
        WHERE action = 'product.imported' AND "resourceId" = $1`,
      [vendorA.id],
    );
    expect(auditActor[0].actorId).toBe(ownerA.id);

    const latest = await req(
      'GET',
      `/vendors/${vendorA.id}/products/import/latest`,
      ownerA.token,
    );
    expect(latest.status).toBe(200);
    expect(latest.body.batch.batchId).toBe(batch1);

    // Replay: same actor/key/file/selection, preview already consumed.
    const replay = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live1.csv',
      csv1,
      { fingerprint: fp1, idempotencyKey: key1 },
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.batchId).toBe(batch1);
    expect(replay.body.createdCount).toBe(2);
    expect(await productCount(vendorA.id)).toBe(2);
    expect(await auditCount('product.imported', vendorA.id)).toBe(1);
  });

  it('2) selectionFingerprint changed on same key fails closed (rows + strategy)', async () => {
    const diffRows = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live1.csv',
      csv1,
      {
        fingerprint: fp1,
        idempotencyKey: key1,
        onlyRows: JSON.stringify([2]),
      },
    );
    expect(diffRows.status).toBe(400);
    const diffStrategy = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live1.csv',
      csv1,
      {
        fingerprint: fp1,
        idempotencyKey: key1,
        duplicateStrategy: 'skip_existing',
      },
    );
    expect(diffStrategy.status).toBe(400);
    expect(await productCount(vendorA.id)).toBe(2);
    expect(await auditCount('product.imported', vendorA.id)).toBe(1);
  });

  it('3) replay is actor-bound: employee with perm cannot replay owner key', async () => {
    const r = await upload(
      `/vendors/${vendorA.id}/products/import`,
      empFull.token,
      'live1.csv',
      csv1,
      { fingerprint: fp1, idempotencyKey: key1 },
    );
    expect(r.status).toBe(400);
    expect(await productCount(vendorA.id)).toBe(2);
    expect(await auditCount('product.imported', vendorA.id)).toBe(1);
  });

  it('4) preview is actor-bound: teammate/other vendor/admin cannot consume it', async () => {
    csvUndo = csvOf(row('منتج تراجع حي', 30));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      ownerA.token,
      'live-undo.csv',
      csvUndo,
    );
    expect([200, 201]).toContain(prev.status);
    fpUndo = prev.body.fingerprint;
    keyUndo = idem('undo');

    // Teammate WITH products.create: no preview record of his own.
    const mate = await upload(
      `/vendors/${vendorA.id}/products/import`,
      empFull.token,
      'live-undo.csv',
      csvUndo,
      { fingerprint: fpUndo, idempotencyKey: idem('mate') },
    );
    expect(mate.status).toBe(400);
    // Admin: union has NO admin exception to actor-bound preview.
    const adm = await upload(
      `/vendors/${vendorA.id}/products/import`,
      admin,
      'live-undo.csv',
      csvUndo,
      { fingerprint: fpUndo, idempotencyKey: idem('admin') },
    );
    expect(adm.status).toBe(400);
    // Another vendor's owner on vendorA: guard 403, preview + confirm.
    const otherPrev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      ownerB.token,
      'live-undo.csv',
      csvUndo,
    );
    expect(otherPrev.status).toBe(403);
    const otherConf = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerB.token,
      'live-undo.csv',
      csvUndo,
      { fingerprint: fpUndo, idempotencyKey: idem('other') },
    );
    expect(otherConf.status).toBe(403);
    expect(await productCount(vendorA.id, 'منتج تراجع حي')).toBe(0);

    // The preview survived all of that: its owner confirms it.
    const imp = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live-undo.csv',
      csvUndo,
      { fingerprint: fpUndo, idempotencyKey: keyUndo },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(1);
    batchUndo = imp.body.batchId;
    expect(await auditCount('product.imported', vendorA.id)).toBe(2);
  });

  it('5) undo deletes the batch, audits, latest/replay report undone honestly', async () => {
    const undo = await req(
      'POST',
      `/vendors/${vendorA.id}/products/import/undo`,
      ownerA.token,
      { batchId: batchUndo },
    );
    expect([200, 201]).toContain(undo.status);
    expect(undo.body.deletedCount).toBe(1);
    expect(await productCount(vendorA.id, 'منتج تراجع حي')).toBe(0);
    expect(await auditCount('product.import_undone', vendorA.id)).toBe(1);

    const latest = await req(
      'GET',
      `/vendors/${vendorA.id}/products/import/latest`,
      ownerA.token,
    );
    expect(latest.body.batch).toBeNull();
    expect(latest.body.undoneBatchId).toBe(batchUndo);

    const replay = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live-undo.csv',
      csvUndo,
      { fingerprint: fpUndo, idempotencyKey: keyUndo },
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.undone).toBe(true);
    expect(replay.body.createdCount).toBe(0);
    expect(await productCount(vendorA.id, 'منتج تراجع حي')).toBe(0);
  });

  it('6) audit failure inside tx rolls back the whole import, preview reusable', async () => {
    const csv = csvOf(row('منتج فشل تدقيق الاستيراد', 40));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      ownerA.token,
      'live-audit.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const key = idem('auditfail');
    const fields = { fingerprint: prev.body.fingerprint, idempotencyKey: key };
    await db(`
      CREATE OR REPLACE FUNCTION live_api_block_import_audit()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'product.imported' THEN
          RAISE EXCEPTION 'live-api synthetic audit block';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db(
      `CREATE TRIGGER live_api_block_import_audit_trg
         BEFORE INSERT ON audit_log
         FOR EACH ROW EXECUTE FUNCTION live_api_block_import_audit()`,
    );
    try {
      const bad = await upload(
        `/vendors/${vendorA.id}/products/import`,
        ownerA.token,
        'live-audit.csv',
        csv,
        fields,
      );
      expect(bad.status).toBeGreaterThanOrEqual(400);
    } finally {
      await db(
        'DROP TRIGGER IF EXISTS live_api_block_import_audit_trg ON audit_log',
      );
      await db('DROP FUNCTION IF EXISTS live_api_block_import_audit()');
    }
    // No half state: no product, no idem/batch record, no audit row,
    // preview not consumed.
    expect(await productCount(vendorA.id, 'منتج فشل تدقيق الاستيراد')).toBe(0);
    expect(await auditCount('product.imported', vendorA.id)).toBe(2);
    const idemRows = await db(`SELECT key FROM app_config WHERE key LIKE $1`, [
      `%${key}%`,
    ]);
    expect(idemRows).toEqual([]);
    const previewRows = await db(
      `SELECT value FROM app_config
        WHERE key = $1`,
      [
        `product-import-preview:${vendorA.id}:${ownerA.id}:${prev.body.fingerprint}`,
      ],
    );
    expect(previewRows).toHaveLength(1);
    expect(
      (previewRows[0].value as Record<string, unknown>).consumedAt,
    ).toBeUndefined();

    // Identical confirm now succeeds exactly once.
    const good = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'live-audit.csv',
      csv,
      fields,
    );
    expect([200, 201]).toContain(good.status);
    expect(good.body.createdCount).toBe(1);
    expect(await productCount(vendorA.id, 'منتج فشل تدقيق الاستيراد')).toBe(1);
    expect(await auditCount('product.imported', vendorA.id)).toBe(3);
    // Keep for the undo-audit-failure case.
    batchUndo = good.body.batchId;
  });

  it('7) audit failure inside tx rolls back undo; retry succeeds', async () => {
    await db(`
      CREATE OR REPLACE FUNCTION live_api_block_undo_audit()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'product.import_undone' THEN
          RAISE EXCEPTION 'live-api synthetic undo audit block';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db(
      `CREATE TRIGGER live_api_block_undo_audit_trg
         BEFORE INSERT ON audit_log
         FOR EACH ROW EXECUTE FUNCTION live_api_block_undo_audit()`,
    );
    try {
      const bad = await req(
        'POST',
        `/vendors/${vendorA.id}/products/import/undo`,
        ownerA.token,
        { batchId: batchUndo },
      );
      expect(bad.status).toBeGreaterThanOrEqual(400);
    } finally {
      await db(
        'DROP TRIGGER IF EXISTS live_api_block_undo_audit_trg ON audit_log',
      );
      await db('DROP FUNCTION IF EXISTS live_api_block_undo_audit()');
    }
    expect(await productCount(vendorA.id, 'منتج فشل تدقيق الاستيراد')).toBe(1);
    expect(await auditCount('product.import_undone', vendorA.id)).toBe(1);
    const latest = await req(
      'GET',
      `/vendors/${vendorA.id}/products/import/latest`,
      ownerA.token,
    );
    expect(latest.body.batch.batchId).toBe(batchUndo);

    const good = await req(
      'POST',
      `/vendors/${vendorA.id}/products/import/undo`,
      ownerA.token,
      { batchId: batchUndo },
    );
    expect([200, 201]).toContain(good.status);
    expect(good.body.deletedCount).toBe(1);
    expect(await productCount(vendorA.id, 'منتج فشل تدقيق الاستيراد')).toBe(0);
    expect(await auditCount('product.import_undone', vendorA.id)).toBe(2);
  });

  it('8) 403 paths write zero audit (stranger, no-perm employee, unauthenticated)', async () => {
    const beforeImported = await auditCount('product.imported', vendorA.id);
    const beforeUndone = await auditCount('product.import_undone', vendorA.id);
    const beforeProducts = await productCount(vendorA.id);
    const csv = csvOf(row('منتج ممنوع حي', 50));
    for (const actor of [stranger, empNone]) {
      const p = await upload(
        `/vendors/${vendorA.id}/products/import/preview`,
        actor.token,
        'live403.csv',
        csv,
      );
      expect(p.status).toBe(403);
      const c = await upload(
        `/vendors/${vendorA.id}/products/import`,
        actor.token,
        'live403.csv',
        csv,
        { fingerprint: 'a'.repeat(64), idempotencyKey: idem('forbidden') },
      );
      expect(c.status).toBe(403);
      const u = await req(
        'POST',
        `/vendors/${vendorA.id}/products/import/undo`,
        actor.token,
        { batchId: batch1 },
      );
      expect(u.status).toBe(403);
      const l = await req(
        'GET',
        `/vendors/${vendorA.id}/products/import/latest`,
        actor.token,
      );
      expect(l.status).toBe(403);
    }
    const anon = await req(
      'GET',
      `/vendors/${vendorA.id}/products/import/latest`,
    );
    expect(anon.status).toBe(401);
    expect(await auditCount('product.imported', vendorA.id)).toBe(
      beforeImported,
    );
    expect(await auditCount('product.import_undone', vendorA.id)).toBe(
      beforeUndone,
    );
    expect(await productCount(vendorA.id)).toBe(beforeProducts);
    expect(await productCount(vendorA.id, 'منتج ممنوع حي')).toBe(0);
  });

  it('9) employee with permission: own preview/confirm/undo, audit actor = employee', async () => {
    const csv = csvOf(row('منتج موظف كامل', 60));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      empFull.token,
      'live-emp.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const imp = await upload(
      `/vendors/${vendorA.id}/products/import`,
      empFull.token,
      'live-emp.csv',
      csv,
      { fingerprint: prev.body.fingerprint, idempotencyKey: idem('empfull') },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(1);
    const rows = await db(
      `SELECT "actorId" FROM audit_log
        WHERE action = 'product.imported' AND "resourceId" = $1
        ORDER BY "createdAt" DESC LIMIT 1`,
      [vendorA.id],
    );
    expect(rows[0].actorId).toBe(empFull.id);
    const undo = await req(
      'POST',
      `/vendors/${vendorA.id}/products/import/undo`,
      empFull.token,
      { batchId: imp.body.batchId },
    );
    expect([200, 201]).toContain(undo.status);
    expect(undo.body.deletedCount).toBe(1);
  });

  it('10) employee create-only: import ok, undo 403 with no audit', async () => {
    const csv = csvOf(row('منتج موظف إنشاء فقط', 70));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      empCreate.token,
      'live-emp-create.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const imp = await upload(
      `/vendors/${vendorA.id}/products/import`,
      empCreate.token,
      'live-emp-create.csv',
      csv,
      { fingerprint: prev.body.fingerprint, idempotencyKey: idem('empcreate') },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(1);
    const beforeUndone = await auditCount('product.import_undone', vendorA.id);
    const undo = await req(
      'POST',
      `/vendors/${vendorA.id}/products/import/undo`,
      empCreate.token,
      { batchId: imp.body.batchId },
    );
    expect(undo.status).toBe(403);
    expect(await auditCount('product.import_undone', vendorA.id)).toBe(
      beforeUndone,
    );
    expect(await productCount(vendorA.id, 'منتج موظف إنشاء فقط')).toBe(1);
    // Owner cleans it up so later counts stay simple.
    const ownerUndo = await req(
      'POST',
      `/vendors/${vendorA.id}/products/import/undo`,
      ownerA.token,
      { batchId: imp.body.batchId },
    );
    expect([200, 201]).toContain(ownerUndo.status);
    expect(ownerUndo.body.deletedCount).toBe(1);
  });

  it('11) corrupt / empty file rejected at preview and confirm, nothing written', async () => {
    const garbage = Buffer.from(
      'this is not a spreadsheet at all \x00\x01\x02',
    );
    const p = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'broken.xlsx',
      garbage,
    );
    expect(p.status).toBe(400);
    const c = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'broken.xlsx',
      garbage,
      { fingerprint: 'b'.repeat(64), idempotencyKey: idem('corrupt') },
    );
    expect(c.status).toBe(400);
    const empty = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'empty.csv',
      '',
    );
    expect(empty.status).toBe(400);
    expect(await productCount(vendorB.id)).toBe(0);
    expect(await auditCount('product.imported', vendorB.id)).toBe(0);
  });

  it('12) oversize file (>2MB) and >500 rows rejected fail-closed', async () => {
    const big =
      csvOf(row('منتج كبير حي', 10)) + '\n' + 'x'.repeat(2 * 1024 * 1024);
    const p = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'big.csv',
      big,
    );
    expect(p.status).toBe(400);
    expect(p.body.code).toBe('import-file-too-large');
    const c = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'big.csv',
      big,
      { fingerprint: 'c'.repeat(64), idempotencyKey: idem('big') },
    );
    expect(c.status).toBe(400);
    const many = csvOf(
      ...Array.from({ length: 501 }, (_, i) => row(`منتج عدد حي ${i}`, 10)),
    );
    const m = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'many.csv',
      many,
    );
    expect(m.status).toBe(400);
    expect(await productCount(vendorB.id)).toBe(0);
    expect(await auditCount('product.imported', vendorB.id)).toBe(0);
  });

  it('13) duplicate rows inside file + skip_existing against existing name', async () => {
    const csv = csvOf(
      row('منتج مكرر حي', 10),
      row('منتج مكرر حي', 12),
      row('منتج فريد حي', 15),
    );
    const prev = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'dup.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    expect(prev.body.validCount).toBe(2);
    expect(prev.body.failedCount).toBe(1);
    const imp = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'dup.csv',
      csv,
      { fingerprint: prev.body.fingerprint, idempotencyKey: idem('dup') },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(2);
    expect(await productCount(vendorB.id, 'منتج مكرر حي')).toBe(1);

    // Same name again in a new batch with skip_existing: skipped, not duplicated.
    const csv2 = csvOf(row('منتج مكرر حي', 99));
    const prev2 = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'dup2.csv',
      csv2,
    );
    expect([200, 201]).toContain(prev2.status);
    expect(prev2.body.rows[0].existingDuplicate).toBe(true);
    const imp2 = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'dup2.csv',
      csv2,
      {
        fingerprint: prev2.body.fingerprint,
        idempotencyKey: idem('skip'),
        duplicateStrategy: 'skip_existing',
      },
    );
    expect([200, 201]).toContain(imp2.status);
    expect(imp2.body.createdCount).toBe(0);
    expect(imp2.body.skippedCount).toBe(1);
    expect(await productCount(vendorB.id, 'منتج مكرر حي')).toBe(1);
  });

  it('14) validRows subset: widening beyond preview rejected, subset imports only chosen', async () => {
    const csv = csvOf(
      row('منتج اختيار أول', 10),
      row('منتج اختيار ثان', 20),
      row('منتج اختيار غلط', -1),
    );
    const prev = await upload(
      `/vendors/${vendorB.id}/products/import/preview`,
      ownerB.token,
      'subset.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    expect(prev.body.validCount).toBe(2);
    const validRowNumbers = (prev.body.rows as Row[])
      .filter((r) => r.status === 'valid')
      .map((r) => r.row as number);
    expect(validRowNumbers).toHaveLength(2);
    const invalidRow = (prev.body.rows as Row[]).find(
      (r) => r.status === 'error',
    )!.row as number;

    // onlyRows naming the invalid row (not in preview validRows): 400.
    const widen = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'subset.csv',
      csv,
      {
        fingerprint: prev.body.fingerprint,
        idempotencyKey: idem('widen'),
        onlyRows: JSON.stringify([...validRowNumbers, invalidRow]),
      },
    );
    expect(widen.status).toBe(400);
    // Empty selection means import nothing: explicit 400, never all rows.
    const emptySel = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'subset.csv',
      csv,
      {
        fingerprint: prev.body.fingerprint,
        idempotencyKey: idem('emptysel'),
        onlyRows: JSON.stringify([]),
      },
    );
    expect(emptySel.status).toBe(400);
    expect(await productCount(vendorB.id, 'منتج اختيار أول')).toBe(0);

    // True subset: only the first valid row lands.
    const imp = await upload(
      `/vendors/${vendorB.id}/products/import`,
      ownerB.token,
      'subset.csv',
      csv,
      {
        fingerprint: prev.body.fingerprint,
        idempotencyKey: idem('subset'),
        onlyRows: JSON.stringify([validRowNumbers[0]]),
      },
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.createdCount).toBe(1);
    expect(await productCount(vendorB.id, 'منتج اختيار أول')).toBe(1);
    expect(await productCount(vendorB.id, 'منتج اختيار ثان')).toBe(0);
  });

  it('15) file/mapping changed after preview, missing fingerprint/key: fail closed', async () => {
    const csv = csvOf(row('منتج بصمة حي', 10));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      ownerA.token,
      'fp.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const changed = csvOf(row('منتج بصمة حي', 999));
    const c1 = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'fp.csv',
      changed,
      { fingerprint: prev.body.fingerprint, idempotencyKey: idem('changed') },
    );
    expect(c1.status).toBe(400);
    const c2 = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'fp.csv',
      csv,
      { idempotencyKey: idem('nofp') },
    );
    expect(c2.status).toBe(400);
    const c3 = await upload(
      `/vendors/${vendorA.id}/products/import`,
      ownerA.token,
      'fp.csv',
      csv,
      { fingerprint: prev.body.fingerprint },
    );
    expect(c3.status).toBe(400);
    expect(await productCount(vendorA.id, 'منتج بصمة حي')).toBe(0);
    // Preview was not consumed by the rejected confirms.
    const previewRows = await db(
      `SELECT value FROM app_config WHERE key = $1`,
      [
        `product-import-preview:${vendorA.id}:${ownerA.id}:${prev.body.fingerprint}`,
      ],
    );
    expect(previewRows).toHaveLength(1);
    expect(
      (previewRows[0].value as Record<string, unknown>).consumedAt,
    ).toBeUndefined();
  });

  it('16) mapping changed between preview and confirm rejected; correct mapping works', async () => {
    const csv = csvOf(row('منتج مطابقة حي', 10));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      empFull.token,
      'mapping.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const bad = await upload(
      `/vendors/${vendorA.id}/products/import`,
      empFull.token,
      'mapping.csv',
      csv,
      {
        fingerprint: prev.body.fingerprint,
        idempotencyKey: idem('badmap'),
        mapping: JSON.stringify({ nameAr: 0, price: 2 }),
      },
    );
    expect(bad.status).toBe(400);
    expect(await productCount(vendorA.id, 'منتج مطابقة حي')).toBe(0);
    const good = await upload(
      `/vendors/${vendorA.id}/products/import`,
      empFull.token,
      'mapping.csv',
      csv,
      { fingerprint: prev.body.fingerprint, idempotencyKey: idem('goodmap') },
    );
    expect([200, 201]).toContain(good.status);
    expect(good.body.createdCount).toBe(1);
  });

  it('17) concurrent confirms of one preview (different keys): exactly one wins', async () => {
    const csv = csvOf(row('منتج سباق حي', 10));
    const prev = await upload(
      `/vendors/${vendorA.id}/products/import/preview`,
      ownerA.token,
      'race.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    const beforeAudit = await auditCount('product.imported', vendorA.id);
    const [a, b] = await Promise.all([
      upload(
        `/vendors/${vendorA.id}/products/import`,
        ownerA.token,
        'race.csv',
        csv,
        {
          fingerprint: prev.body.fingerprint,
          idempotencyKey: idem('race-a'),
        },
      ),
      upload(
        `/vendors/${vendorA.id}/products/import`,
        ownerA.token,
        'race.csv',
        csv,
        {
          fingerprint: prev.body.fingerprint,
          idempotencyKey: idem('race-b'),
        },
      ),
    ]);
    const statuses = [a.status, b.status].sort();
    expect([200, 201]).toContain(statuses[0]);
    expect(statuses[1]).toBe(400);
    expect(await productCount(vendorA.id, 'منتج سباق حي')).toBe(1);
    expect(await auditCount('product.imported', vendorA.id)).toBe(
      beforeAudit + 1,
    );
  });

  it('18) undo of another vendor batch / unknown batch rejected, no audit', async () => {
    const beforeUndone = await auditCount('product.import_undone', vendorB.id);
    // batch1 belongs to vendorA; ownerB undoing it under vendorB: 400.
    const cross = await req(
      'POST',
      `/vendors/${vendorB.id}/products/import/undo`,
      ownerB.token,
      { batchId: batch1 },
    );
    expect(cross.status).toBe(400);
    const unknown = await req(
      'POST',
      `/vendors/${vendorB.id}/products/import/undo`,
      ownerB.token,
      { batchId: '00000000-0000-4000-8000-000000000000' },
    );
    expect(unknown.status).toBe(400);
    expect(await auditCount('product.import_undone', vendorB.id)).toBe(
      beforeUndone,
    );
    expect(await productCount(vendorA.id, 'منتج حي أول')).toBe(1);
  });
});
