#!/usr/bin/env node
/* أدلة زر استعادة المالك (حسن 2026-12-19) — تكامل حقيقي معزول:
 * الخدمتان الحقيقيتان (BackupService.createManual +
 * OwnerRestoreService.preview/execute) من dist على Postgres مؤقت
 * خاص، مخطط مصغر بشكل التطبيق، بيانات صناعية فقط. لا إنتاج،
 * لا B2، لا أسرار (مفتاح تشفير صناعي عشوائي لكل تشغيل لا يُطبع).
 *
 * الاستخدام (بعد nest build):
 *   RESTORE_EVIDENCE_PG_URL=postgres://postgres@127.0.0.1:5497/postgres \
 *     node tools/owner-restore-evidence.js [scenario ...]
 * السيناريوهات: safety-failure | concurrency-local |
 *   concurrency-processes | kill-connection | kill-process | perf
 * بلا وسيط = الكل. كل سيناريو قاعدة مستقلة ore_<name> تُحذف قبلها.
 * الخروج 0 = كل الفحوص PASS، 1 = فشل واحد على الأقل.
 */
'use strict';
const { spawn } = require('child_process');
const nodeCrypto = require('crypto');
const path = require('path');

process.env.PLATFORM_BACKUP_ENABLED = 'true';
process.env.BACKUP_ENCRYPTION_REQUIRED = 'true';
process.env.BACKUP_ENCRYPTION_KEY =
  process.env.BACKUP_ENCRYPTION_KEY ||
  nodeCrypto.randomBytes(32).toString('base64');
process.env.BACKUP_APP_COMMIT = 'owner-restore-evidence-synthetic';
process.env.PLATFORM_OWNER_EMAIL = 'ahmed99220022@gmail.com';
delete process.env.BACKUP_DB_QUOTA_BYTES;

const ADMIN_URL =
  process.env.RESTORE_EVIDENCE_PG_URL ||
  'postgres://postgres@127.0.0.1:5497/postgres';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const LIVE_ONLY_ID = '33333333-3333-4333-8333-333333333333';
const VENDOR_ID = '44444444-4444-4444-8444-444444444444';

const { DataSource } = require('typeorm');
const { BackupService } = require('../dist/backup/backup.service');
const { OwnerRestoreService } = require('../dist/backup/backup-restore');
const { canonicalRow } = require('../dist/backup/backup-math');

let checks = 0;
let failures = 0;
function check(name, cond, detail) {
  checks++;
  if (cond) console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dbUrl(name) {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

async function freshDb(name) {
  const admin = new DataSource({ type: 'postgres', url: ADMIN_URL });
  await admin.initialize();
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = $1 AND pid <> pg_backend_pid()
          AND query NOT LIKE '%pg_stat_activity%'`,
    [name],
  );
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.destroy();
  const ds = new DataSource({
    type: 'postgres',
    url: dbUrl(name),
    extra: { max: 8, application_name: 'owner-restore-evidence' },
  });
  await ds.initialize();
  await ds.query(SCHEMA_SQL);
  return ds;
}

const SCHEMA_SQL = `
CREATE TABLE vendors (
  id uuid PRIMARY KEY, "ownerId" uuid, name varchar NOT NULL,
  "logoUrl" text);
CREATE TABLE users (
  id uuid PRIMARY KEY, email varchar, role varchar NOT NULL,
  "fullName" varchar, "vendorId" uuid REFERENCES vendors(id),
  "photoUrl" text, status varchar NOT NULL DEFAULT 'active',
  balance numeric(12,2) NOT NULL DEFAULT 0,
  "createdAt" timestamptz NOT NULL DEFAULT now());
ALTER TABLE vendors ADD CONSTRAINT vendors_owner_fk
  FOREIGN KEY ("ownerId") REFERENCES users(id);
CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "userId" uuid REFERENCES users(id),
  total numeric(12,2) NOT NULL, status varchar NOT NULL DEFAULT 'paid',
  meta jsonb, "receiptUrl" text,
  "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE order_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "orderId" bigint REFERENCES orders(id),
  qty int NOT NULL DEFAULT 1, price numeric(12,2) NOT NULL);
CREATE TABLE wallet_tx (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "userId" uuid, amount numeric(12,2) NOT NULL, note text);
CREATE TABLE app_config (key varchar PRIMARY KEY, value jsonb);
CREATE TABLE audit_log (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  "actorId" varchar, "actorName" varchar, "actorRole" varchar,
  action varchar NOT NULL, "resourceType" varchar NOT NULL,
  "resourceId" varchar, "resourceName" varchar,
  details jsonb NOT NULL DEFAULT '{}',
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id));
CREATE TABLE schema_migrations (id int PRIMARY KEY, name varchar);
CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid REFERENCES users(id), token varchar);
CREATE TABLE auth_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "userId" uuid);
CREATE TABLE otp_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), phone varchar);
CREATE TABLE logout_nonces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), nonce varchar);
CREATE TABLE auth_lockout_counters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), subject varchar);
CREATE TABLE platform_backups (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind varchar(10) NOT NULL, status varchar(10) NOT NULL DEFAULT 'running',
  "nightlyDateCairo" date, "createdAt" timestamptz NOT NULL DEFAULT now(),
  "finishedAt" timestamptz, "createdBy" uuid, "fileName" varchar NOT NULL,
  "sizeBytes" bigint NOT NULL DEFAULT 0, sha256 varchar(64),
  "formatVersion" int NOT NULL DEFAULT 1, "appCommit" varchar NOT NULL,
  "tablesCount" int NOT NULL DEFAULT 0, "rowsTotal" bigint NOT NULL DEFAULT 0,
  manifest jsonb, error varchar, "attemptNo" int NOT NULL DEFAULT 1,
  "heartbeatAt" timestamptz, "leaseToken" uuid, PRIMARY KEY (id));
CREATE TABLE platform_backup_chunks (
  "backupId" uuid NOT NULL, seq int NOT NULL, data bytea NOT NULL,
  PRIMARY KEY ("backupId", seq),
  CONSTRAINT "FK_platform_backup_chunks_backup" FOREIGN KEY ("backupId")
    REFERENCES platform_backups (id) ON DELETE CASCADE);
`;

async function seedSmall(ds, extraOrders) {
  await ds.query(
    `INSERT INTO vendors (id, "ownerId", name, "logoUrl") VALUES
     ($1, NULL, 'متجر صناعي',
      'https://example.supabase.co/storage/v1/object/public/photos/vendors/logo.png')`,
    [VENDOR_ID],
  );
  await ds.query(
    `INSERT INTO users (id, email, role, "fullName", "vendorId", "photoUrl", balance)
     VALUES
     ($1, 'ahmed99220022@gmail.com', 'admin', 'Ahmed', NULL, NULL, 0),
     ($2, 'customer@example.com', 'customer', 'Customer', $3,
      'https://example.supabase.co/storage/v1/object/public/photos/users/c.png',
      150.50)`,
    [OWNER_ID, CUSTOMER_ID, VENDOR_ID],
  );
  await ds.query(`UPDATE vendors SET "ownerId" = $1 WHERE id = $2`, [
    CUSTOMER_ID,
    VENDOR_ID,
  ]);
  await ds.query(
    `INSERT INTO orders ("userId", total, meta, "receiptUrl") VALUES
     ($1, 100.00, '{"synthetic":true}',
      'https://example.supabase.co/storage/v1/object/sign/photos-private/receipts/r1.png'),
     ($1, 50.50, '{"synthetic":true}', NULL)`,
    [CUSTOMER_ID],
  );
  await ds.query(
    `INSERT INTO order_items ("orderId", qty, price)
     SELECT id, 1, total FROM orders`,
  );
  await ds.query(
    `INSERT INTO wallet_tx ("userId", amount, note) VALUES
     ($1, 100.00, 'synthetic'), ($1, 50.50, 'synthetic')`,
    [CUSTOMER_ID],
  );
  if (extraOrders > 0) {
    await ds.query(
      `INSERT INTO orders ("userId", total, meta, "receiptUrl")
       SELECT $1, (10 + (g % 90))::numeric(12,2),
              jsonb_build_object('synthetic', true, 'n', g),
              CASE WHEN g % 10 = 0 THEN
                'https://example.supabase.co/storage/v1/object/sign/photos-private/receipts/r'
                || g || '.png' END
         FROM generate_series(1, $2) g`,
      [CUSTOMER_ID, extraOrders],
    );
    await ds.query(
      `INSERT INTO wallet_tx ("userId", amount, note)
       SELECT $1, (10 + (g % 90))::numeric(12,2), 'synthetic bulk'
         FROM generate_series(1, $2) g`,
      [CUSTOMER_ID, extraOrders],
    );
  }
  await ds.query(
    `INSERT INTO app_config (key, value) VALUES ('synthetic', '{"on":true}')`,
  );
  await ds.query(
    `INSERT INTO schema_migrations (id, name) VALUES (74, 'synthetic-74')`,
  );
  await ds.query(
    `INSERT INTO auth_sessions ("userId", token) VALUES ($1, 'synthetic-session')`,
    [CUSTOMER_ID],
  );
  await ds.query(
    `INSERT INTO audit_log ("actorId", action, "resourceType")
     VALUES ($1, 'synthetic.seed', 'test')`,
    [OWNER_ID],
  );
}

/** تغييرات حية بعد النسخة: مستخدم وطلب وجلسة جداد + رصيد مختلف. */
async function mutateLive(ds) {
  await ds.query(
    `INSERT INTO users (id, email, role, "fullName", balance)
     VALUES ($1, 'live-only@example.com', 'customer', 'Live Only', 999.99)`,
    [LIVE_ONLY_ID],
  );
  await ds.query(`INSERT INTO orders ("userId", total) VALUES ($1, 777.77)`, [
    LIVE_ONLY_ID,
  ]);
  await ds.query(`UPDATE users SET balance = 1.01 WHERE id = $1`, [
    CUSTOMER_ID,
  ]);
  await ds.query(
    `INSERT INTO auth_sessions ("userId", token) VALUES ($1, 'live-session')`,
    [LIVE_ONLY_ID],
  );
}

async function snapshot(ds) {
  const rows = await ds.query(`
    SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM orders) AS orders,
      (SELECT count(*)::int FROM wallet_tx) AS wallet_tx,
      (SELECT count(*)::int FROM auth_sessions) AS sessions,
      (SELECT count(*)::int FROM users WHERE id = '${LIVE_ONLY_ID}') AS live_only,
      (SELECT COALESCE(sum(total),0)::text FROM orders) AS orders_sum,
      (SELECT COALESCE(sum(amount),0)::text FROM wallet_tx) AS wallet_sum,
      (SELECT balance::text FROM users WHERE id = '${CUSTOMER_ID}') AS balance,
      (SELECT count(*)::int FROM schema_migrations) AS migrations`);
  return rows[0];
}

async function auditActions(ds) {
  const rows = await ds.query(
    `SELECT action, count(*)::int AS n FROM audit_log
      WHERE action LIKE 'backup.restore_%' GROUP BY action ORDER BY action`,
  );
  return Object.fromEntries(rows.map((r) => [r.action, r.n]));
}

async function readyBackups(ds) {
  const rows = await ds.query(
    `SELECT count(*)::int AS n FROM platform_backups WHERE status = 'ready'`,
  );
  return rows[0].n;
}

function services(ds) {
  const backups = new BackupService(ds);
  return { backups, restore: new OwnerRestoreService(ds, backups) };
}
const owner = { id: OWNER_ID };

async function makeBackupAndMutate(ds, extraOrders) {
  await seedSmall(ds, extraOrders);
  const { backups, restore } = services(ds);
  const t0 = Date.now();
  const backup = await backups.createManual(
    { id: OWNER_ID, label: 'Ahmed', role: 'owner' },
    '127.0.0.1',
    'evidence',
  );
  const backupMs = Date.now() - t0;
  const before = await snapshot(ds);
  await mutateLive(ds);
  const live = await snapshot(ds);
  return { backups, restore, backup, backupMs, before, live };
}

function checkRestored(label, snap, before) {
  check(
    `${label}: state equals backup state`,
    snap.users === before.users &&
      snap.orders === before.orders &&
      snap.wallet_tx === before.wallet_tx &&
      snap.orders_sum === before.orders_sum &&
      snap.wallet_sum === before.wallet_sum &&
      snap.balance === before.balance &&
      snap.live_only === 0,
    JSON.stringify(snap),
  );
  check(`${label}: sessions cleared`, snap.sessions === 0);
  check(`${label}: schema_migrations preserved`, snap.migrations === 1);
}
function checkLiveIntact(label, snap, live) {
  check(
    `${label}: live state byte-for-byte counts/sums intact`,
    JSON.stringify(snap) === JSON.stringify(live),
    JSON.stringify(snap),
  );
}

/* ---------- (2) فشل نسخة الحماية ---------- */
async function safetyFailure() {
  console.log('[safety-failure]');
  const ds = await freshDb('ore_safety');
  try {
    const { restore, backup, before, live } = await makeBackupAndMutate(ds, 0);
    const pv = await restore.preview(owner, backup.id);
    check('preview compatible', pv.compatible === true);
    check(
      'preview external media structured',
      pv.externalMedia &&
        pv.externalMedia.includedInBackup === false &&
        pv.externalMedia.refsDistinct === 3,
      JSON.stringify(pv.externalMedia),
    );
    check(
      'preview warnings ar+en mention external files',
      pv.warningsAr.join(' ').includes('التخزين الخارجي') &&
        pv.warningsEn.join(' ').includes('External storage'),
    );

    // أ) نسخة احتياطية أخرى شغالة فعلًا = رفض قبل أي شيء.
    await ds.query(
      `INSERT INTO platform_backups (kind, status, "fileName", "appCommit")
       VALUES ('manual', 'running', 'synthetic-running', 'synthetic')`,
    );
    let err = null;
    try {
      await restore.execute(owner, backup.id, { confirmText: 'استعادة' });
    } catch (e) {
      err = e;
    }
    check(
      'running backup blocks restore (409)',
      err && err.getStatus && err.getStatus() === 409,
      err && err.message,
    );
    checkLiveIntact('running-backup refusal', await snapshot(ds), live);
    await ds.query(
      `DELETE FROM platform_backups WHERE "fileName" = 'synthetic-running'`,
    );

    // ب) فشل نسخة الحماية نفسها (حصة ممتلئة) = لا استعادة.
    process.env.BACKUP_DB_QUOTA_BYTES = '1';
    err = null;
    try {
      await restore.execute(owner, backup.id, { confirmText: 'استعادة' });
    } catch (e) {
      err = e;
    } finally {
      delete process.env.BACKUP_DB_QUOTA_BYTES;
    }
    check(
      'safety backup failure aborts restore (500, explicit)',
      err &&
        err.getStatus &&
        err.getStatus() === 500 &&
        String(err.message).includes('نسخة الأمان'),
      err && err.message,
    );
    checkLiveIntact('safety-failure', await snapshot(ds), live);
    const acts = await auditActions(ds);
    check(
      'no restore_started/committed after safety failure',
      !acts['backup.restore_started'] && !acts['backup.restore_committed'],
      JSON.stringify(acts),
    );
    check(
      'restore_failed audited',
      acts['backup.restore_failed'] === 1,
      JSON.stringify(acts),
    );
    check('only original backup ready', (await readyBackups(ds)) === 1);

    // ج) بعد إصلاح السبب الاستعادة نفسها تنجح (لا حالة عالقة).
    const res = await restore.execute(owner, backup.id, {
      confirmText: 'استعادة',
      expectedSha256: backup.sha256,
    });
    check('retry after safety failure succeeds', res.restored === true);
    checkRestored('retry', await snapshot(ds), before);
  } finally {
    await ds.destroy();
  }
}

/* ---------- (3أ) تزامن نفس العملية ---------- */
async function concurrencyLocal() {
  console.log('[concurrency-local]');
  const ds = await freshDb('ore_conc_local');
  try {
    const { restore, backup, before } = await makeBackupAndMutate(ds, 60000);
    const readyBefore = await readyBackups(ds);
    const settled = Promise.allSettled([
      restore.execute(owner, backup.id, { confirmText: 'استعادة' }),
      restore.execute(owner, backup.id, { confirmText: 'RESTORE' }),
    ]);
    await sleep(150);
    let pvErr = null;
    try {
      await restore.preview(owner, backup.id);
    } catch (e) {
      pvErr = e;
    }
    const [r1, r2] = await settled;
    const ok = [r1, r2].filter((r) => r.status === 'fulfilled');
    const bad = [r1, r2].filter((r) => r.status === 'rejected');
    check('exactly one restore completes', ok.length === 1);
    check(
      'second refused 409 immediately',
      bad.length === 1 &&
        bad[0].reason.getStatus &&
        bad[0].reason.getStatus() === 409,
      bad[0] && bad[0].reason.message,
    );
    check(
      'preview during restore refused 409',
      pvErr && pvErr.getStatus && pvErr.getStatus() === 409,
      pvErr && pvErr.message,
    );
    check(
      'exactly one safety backup created',
      (await readyBackups(ds)) === readyBefore + 1,
    );
    const acts = await auditActions(ds);
    check(
      'exactly one committed audit',
      acts['backup.restore_committed'] === 1 &&
        acts['backup.restore_completed'] === 1,
      JSON.stringify(acts),
    );
    checkRestored('concurrency-local', await snapshot(ds), before);
  } finally {
    await ds.destroy();
  }
}

/* طفل تنفيذ لسيناريوهات العمليات/القتل: يطبع JSON عند الانتهاء. */
function spawnExecute(dbName, backupId) {
  const child = spawn(
    process.execPath,
    [path.join(__dirname, 'owner-restore-evidence.js'), 'child-execute'],
    {
      env: {
        ...process.env,
        RESTORE_EVIDENCE_DB: dbName,
        RESTORE_EVIDENCE_BACKUP: backupId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  let errOut = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (errOut += d));
  const done = new Promise((resolve) =>
    child.on('close', (code, signal) => resolve({ code, signal, out, errOut })),
  );
  return { child, done };
}

async function childExecute() {
  const ds = new DataSource({
    type: 'postgres',
    url: dbUrl(process.env.RESTORE_EVIDENCE_DB),
    extra: { max: 8, application_name: 'owner-restore-evidence-child' },
  });
  await ds.initialize();
  const { restore } = services(ds);
  try {
    const res = await restore.execute(
      owner,
      process.env.RESTORE_EVIDENCE_BACKUP,
      { confirmText: 'استعادة' },
    );
    console.log(JSON.stringify({ ok: true, ...res }));
  } catch (e) {
    console.log(
      JSON.stringify({
        ok: false,
        status: e.getStatus ? e.getStatus() : null,
        message: e.message,
      }),
    );
  } finally {
    await ds.destroy();
  }
}

/** انتظر حتى تظهر معاملة الاستعادة فعليًا في pg_stat_activity. */
async function waitRestoreTxn(ds, dbName, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const rows = await ds.query(
      `SELECT pid, query FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()
          AND query NOT LIKE '%pg_stat_activity%'
          AND state = 'active'
          AND (query LIKE 'TRUNCATE TABLE%' OR query LIKE 'INSERT INTO public.%'
               OR query LIKE 'LOCK TABLE%' OR query LIKE 'ALTER TABLE public.%DISABLE TRIGGER%')
        LIMIT 1`,
      [dbName],
    );
    if (rows.length) return rows[0];
    await sleep(15);
  }
  return null;
}

/* ---------- (3ب) تزامن عمليتين (نسختا خادم) ---------- */
async function concurrencyProcesses() {
  console.log('[concurrency-processes]');
  const ds = await freshDb('ore_conc_proc');
  try {
    const { backup, before } = await makeBackupAndMutate(ds, 120000);
    const readyBefore = await readyBackups(ds);
    const a = spawnExecute('ore_conc_proc', backup.id);
    const txn = await waitRestoreTxn(ds, 'ore_conc_proc', 60000);
    check('first restore transaction observed running', !!txn);
    const b = spawnExecute('ore_conc_proc', backup.id);
    const [ra, rb] = await Promise.all([a.done, b.done]);
    const ja = JSON.parse(ra.out.trim().split('\n').pop());
    const jb = JSON.parse(rb.out.trim().split('\n').pop());
    console.log(`  info A=${JSON.stringify(ja)} B=${JSON.stringify(jb)}`);
    check('first process restore succeeds', ja.ok === true);
    check(
      'second process refused 409 before safety backup',
      jb.ok === false && jb.status === 409,
      jb.message,
    );
    check(
      'exactly one safety backup across processes',
      (await readyBackups(ds)) === readyBefore + 1,
    );
    const acts = await auditActions(ds);
    check(
      'exactly one committed audit across processes',
      acts['backup.restore_committed'] === 1,
      JSON.stringify(acts),
    );
    checkRestored('concurrency-processes', await snapshot(ds), before);
  } finally {
    await ds.destroy();
  }
}

/* ---------- (1أ) قتل اتصال المعاملة منتصف الاستعادة ---------- */
async function killConnection() {
  console.log('[kill-connection]');
  const ds = await freshDb('ore_kill_conn');
  try {
    const { restore, backup, before, live } = await makeBackupAndMutate(
      ds,
      120000,
    );
    const p = restore.execute(owner, backup.id, { confirmText: 'استعادة' });
    p.catch(() => undefined);
    const txn = await waitRestoreTxn(ds, 'ore_kill_conn', 60000);
    check(
      'restore transaction observed before kill',
      !!txn,
      txn && txn.query.slice(0, 80),
    );
    if (txn) {
      await ds.query('SELECT pg_terminate_backend($1)', [txn.pid]);
    }
    let err = null;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    check('execute rejects after connection kill', !!err, err && err.message);
    await sleep(300);
    checkLiveIntact('kill-connection', await snapshot(ds), live);
    const acts = await auditActions(ds);
    check(
      'started+failed audited, never committed',
      acts['backup.restore_started'] === 1 &&
        acts['backup.restore_failed'] === 1 &&
        !acts['backup.restore_committed'],
      JSON.stringify(acts),
    );
    check(
      'safety backup survived for return path',
      (await readyBackups(ds)) === 2,
    );
    const res = await restore.execute(owner, backup.id, {
      confirmText: 'استعادة',
    });
    check('retry after kill succeeds (lock released)', res.restored === true);
    checkRestored('kill-connection retry', await snapshot(ds), before);
  } finally {
    await ds.destroy();
  }
}

/* ---------- (1ب) SIGKILL لعملية الخادم منتصف الاستعادة ---------- */
async function killProcess() {
  console.log('[kill-process]');
  const ds = await freshDb('ore_kill_proc');
  try {
    const { restore, backup, before, live } = await makeBackupAndMutate(
      ds,
      150000,
    );
    const a = spawnExecute('ore_kill_proc', backup.id);
    const txn = await waitRestoreTxn(ds, 'ore_kill_proc', 60000);
    check('restore transaction observed before SIGKILL', !!txn);
    a.child.kill('SIGKILL');
    const ra = await a.done;
    check('child died by SIGKILL', ra.signal === 'SIGKILL');
    await sleep(500);
    checkLiveIntact('kill-process', await snapshot(ds), live);
    const acts = await auditActions(ds);
    check(
      'started audited, no committed/completed (process dead)',
      acts['backup.restore_started'] === 1 &&
        !acts['backup.restore_committed'] &&
        !acts['backup.restore_completed'],
      JSON.stringify(acts),
    );
    const locks = await ds.query(
      `SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND granted`,
    );
    check('no advisory lock left behind', locks[0].n === 0);
    check(
      'safety backup survived for return path',
      (await readyBackups(ds)) === 2,
    );
    const res = await restore.execute(owner, backup.id, {
      confirmText: 'استعادة',
    });
    check('retry after SIGKILL succeeds', res.restored === true);
    checkRestored('kill-process retry', await snapshot(ds), before);
  } finally {
    await ds.destroy();
  }
}

/* ---------- (4) أداء بيانات أكبر بكثير ---------- */
async function perf() {
  console.log('[perf]');
  const ds = await freshDb('ore_perf');
  try {
    const USERS = 20000;
    const VENDORS = 2000;
    const ORDERS = 250000;
    const ITEMS = 250000;
    const WALLET = 150000;
    const tSeed = Date.now();
    await ds.query(
      `INSERT INTO vendors (id, name, "logoUrl")
       SELECT md5('vendor-' || g)::uuid, 'vendor ' || g,
              'https://example.supabase.co/storage/v1/object/public/photos/vendors/'
              || g || '.png'
         FROM generate_series(1, $1) g`,
      [VENDORS],
    );
    await ds.query(
      `INSERT INTO users (id, email, role, "fullName", "photoUrl", balance)
       SELECT md5('user-' || g)::uuid, 'user' || g || '@example.com',
              'customer', 'Synthetic User ' || g,
              CASE WHEN g % 4 = 0 THEN
                'https://example.supabase.co/storage/v1/object/public/photos/users/'
                || g || '.png' END,
              (g % 500)::numeric(12,2)
         FROM generate_series(1, $1) g`,
      [USERS],
    );
    await seedSmall(ds, 0);
    await ds.query(
      `INSERT INTO orders ("userId", total, meta, "receiptUrl", "createdAt")
       SELECT md5('user-' || (1 + (g % $2)))::uuid,
              (10 + (g % 900) / 10.0)::numeric(12,2),
              jsonb_build_object('synthetic', true, 'n', g,
                                 'channel', 'evidence'),
              CASE WHEN g % 8 = 0 THEN
                'https://example.supabase.co/storage/v1/object/sign/photos-private/receipts/'
                || g || '.png' END,
              now() - (g % 365) * interval '1 day'
         FROM generate_series(1, $1) g`,
      [ORDERS, USERS],
    );
    await ds.query(
      `INSERT INTO order_items ("orderId", qty, price)
       SELECT 3 + (g % $1), 1 + (g % 5), (5 + (g % 200) / 10.0)::numeric(12,2)
         FROM generate_series(1, $2) g`,
      [ORDERS, ITEMS],
    );
    await ds.query(
      `INSERT INTO wallet_tx ("userId", amount, note)
       SELECT md5('user-' || (1 + (g % $2)))::uuid,
              (10 + (g % 900) / 10.0)::numeric(12,2), 'synthetic perf'
         FROM generate_series(1, $1) g`,
      [WALLET, USERS],
    );
    console.log(`  info seedMs=${Date.now() - tSeed}`);
    const { backups, restore } = services(ds);
    const counts = await ds.query(`
      SELECT (SELECT count(*)::int FROM users) AS users,
             (SELECT count(*)::int FROM vendors) AS vendors,
             (SELECT count(*)::int FROM orders) AS orders,
             (SELECT count(*)::int FROM order_items) AS items,
             (SELECT count(*)::int FROM wallet_tx) AS wallet`);
    console.log(`  info rows=${JSON.stringify(counts[0])}`);
    const totalRows = Object.values(counts[0]).reduce((a, b) => a + b, 0);

    const tBackup = Date.now();
    const backup = await backups.createManual(
      { id: OWNER_ID, label: 'Ahmed', role: 'owner' },
      '127.0.0.1',
      'evidence',
    );
    const backupMs = Date.now() - tBackup;
    const before = await snapshot(ds);
    await mutateLive(ds);

    const rss0 = Math.round(process.memoryUsage().rss / 1048576);
    const tPv1 = Date.now();
    const pv = await restore.preview(owner, backup.id);
    const previewMs1 = Date.now() - tPv1;
    const tPv2 = Date.now();
    await restore.preview(owner, backup.id);
    const previewMs2 = Date.now() - tPv2;
    const rssPv = Math.round(process.memoryUsage().rss / 1048576);

    const tExec = Date.now();
    const res = await restore.execute(owner, backup.id, {
      confirmText: 'استعادة',
      expectedSha256: backup.sha256,
    });
    const executeMs = Date.now() - tExec;
    const rssExec = Math.round(process.memoryUsage().rss / 1048576);

    console.log(
      `  info totalRows=${totalRows} backupBytes=${backup.sizeBytes} ` +
        `backupMs=${backupMs} previewMs=${previewMs1}/${previewMs2} ` +
        `executeMs=${executeMs} serviceDurationMs=${res.durationMs} ` +
        `restoreOnlyApproxMs=${executeMs - backupMs} ` +
        `rssMB=${rss0}->${rssPv}->${rssExec} ` +
        `externalRefs=${pv.externalMedia.refsDistinct} ` +
        `byBucket=${JSON.stringify(pv.externalMedia.byBucket)}`,
    );
    check('perf preview compatible', pv.compatible === true);
    check(
      'perf backup materially larger than ~295KB',
      Number(backup.sizeBytes) > 3 * 1024 * 1024,
      `${backup.sizeBytes} bytes`,
    );
    checkRestored('perf', await snapshot(ds), before);

    // مطابقة مالية وبصمة جدول كاملة مقابل البيان.
    const fin = await ds.query(`
      SELECT (SELECT COALESCE(sum(total),0)::text FROM orders) AS orders_sum,
             (SELECT COALESCE(sum(amount),0)::text FROM wallet_tx) AS wallet_sum`);
    check(
      'perf financial sums match pre-backup',
      fin[0].orders_sum === before.orders_sum &&
        fin[0].wallet_sum === before.wallet_sum,
      JSON.stringify(fin[0]),
    );
    const manifest = (
      await ds.query('SELECT manifest FROM platform_backups WHERE id = $1', [
        backup.id,
      ])
    )[0].manifest;
    const ordersTable = manifest.tables.find((t) => t.name === 'orders');
    const tHash = Date.now();
    const hash = nodeCrypto.createHash('sha256');
    let n = 0;
    for (let offset = 0; ; offset += 5000) {
      const part = await ds.query(
        `SELECT * FROM orders ORDER BY id LIMIT 5000 OFFSET $1`,
        [offset],
      );
      if (!part.length) break;
      for (const r of part) {
        hash.update(`${canonicalRow(r)}\n`);
        n++;
      }
      if (part.length < 5000) break;
    }
    check(
      'perf orders content sha matches manifest',
      hash.digest('hex') === ordersTable.content_sha256 &&
        n === ordersTable.row_count,
      `rows=${n} hashMs=${Date.now() - tHash}`,
    );
  } finally {
    await ds.destroy();
  }
}

const SCENARIOS = {
  'safety-failure': safetyFailure,
  'concurrency-local': concurrencyLocal,
  'concurrency-processes': concurrencyProcesses,
  'kill-connection': killConnection,
  'kill-process': killProcess,
  perf,
};

(async () => {
  const args = process.argv.slice(2);
  if (args[0] === 'child-execute') {
    await childExecute();
    return;
  }
  const names = args.length ? args : Object.keys(SCENARIOS);
  for (const name of names) {
    if (!SCENARIOS[name]) {
      console.error(`unknown scenario ${name}`);
      process.exit(2);
    }
    await SCENARIOS[name]();
  }
  console.log(
    `EVIDENCE ${failures === 0 ? 'ALL PASS' : 'FAILURES'} ` +
      `${checks - failures}/${checks} checks`,
  );
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('EVIDENCE ERROR', e);
  process.exit(1);
});
