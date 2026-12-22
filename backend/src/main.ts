import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json } from 'express';
import type { IncomingMessage } from 'node:http';
import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { arabicValidationMessage } from './validation-ar';
import { AppModule } from './app.module';
import { DataSource } from 'typeorm';
import { Client } from 'pg';
import {
  seed,
  applyOwnerPassword,
  healMergedAdsActivity,
  seedDefaultDepartments,
  backfillRevenueModels,
  healVendorPaymentModes,
  backfillDeliveryFeeMatrix,
  healCategories,
} from './seed';
import { enforceRlsOnAllTables, assertRlsEnforcedForBoot } from './rls';
import {
  checkWalletReversalSchema,
  assertWalletReversalSchemaForBoot,
} from './wallet-reversal-schema-guard';
import { enforceAuditAppendOnly } from './audit-append-only';
import {
  enforceAuditHashChain,
  runAuditChainVerification,
} from './audit-hash-chain';
import { PeopleService } from './people/people.module';
import {
  SubscriptionSchedulerService,
  schedulerEnabledFromEnv,
} from './people/subscription-scheduler.service';
import { CommerceService } from './commerce/commerce.module';
import { RecurringService } from './recurring/recurring.service';
import { AdminService } from './admin/admin.module';
import { CatalogService } from './catalog/catalog.module';
import { JobsService } from './jobs/jobs.module';
import { CouponsService } from './coupons/coupons.module';
import { OpsService } from './ops/ops.module';
import { FinanceService } from './finance/finance.module';
import { LoggingExceptionFilter } from './http-exception-filter';
import {
  JSON_BODY_LIMIT,
  CV_JSON_BODY_LIMIT,
  isLargeJsonRoute,
  jsonBodyErrorHandler,
} from './json-body';
import { httpPerfMiddleware, PublicResponseCache } from './http-cache';
import { clientVersionMiddleware } from './client-version';
import {
  RECEIPT_ESCALATION_SWEEP_MINUTES,
  normalizeReceiptRef,
} from './receipt-antifraud';
import { BackupService } from './backup/backup.service';
import { restoreWriteGateMiddleware } from './backup/restore-write-gate';
import { corsOptions } from './cors';
import {
  pruneRateLimitMap,
  rateLimitMapAdmits,
  normalizePathForRateLimit,
  authLimiterUnavailable,
  globalRateLimitMiddleware,
  resolveGlobalRateLimits,
} from './rate-limit-window';
import { securityHeadersMiddleware } from './security-headers';
import {
  observabilityMiddleware,
  registerGaugeProvider,
  redactLogString,
} from './observability';
import { RealtimeService } from './push/push.module';
import { sharedQueue } from './scale/queue';
import { resolveTrustProxy } from './trust-proxy';
import { resolveScaleConfig } from './scale/scale-config';
import { resolveGlobalConfig } from './global/locale-config';
import {
  rateLimitStoreFromEnv,
  distributedGlobalRateLimitMiddleware,
} from './scale/rate-limit-store';
import { sharedLimiter } from './scale/shared-limiter';
import {
  sharedEventBus,
  publishInvalidation,
  INVALIDATE_KIND,
  INVALIDATE_PUBLIC_CACHE,
  INVALIDATE_TIERS,
} from './scale/pubsub';
import { AuthService } from './auth/auth.module';
import { assertProductionConfig, isProductionLike } from './prod-env';
import { opsBool } from './env-bool';
import {
  acquireBootLeaderLock,
  assertBootLeaderGateForBoot,
} from './boot-leader';
import { resolveDbSsl } from './db-config';
import { acquireSynchronizeLock } from './synchronize-guard';
import {
  dispatchExternalAlert,
  flushExternalAlerts,
  opsLabelMetricsSnapshot,
  opsMetricsSnapshot,
  recordOpsOutcome,
  resolveDrainTimeoutMs,
  sanitizeBoundedInt,
  setBootLeaderState,
  setSchedulerLivenessState,
} from './reliability';

// App timezone — Africa/Cairo (Ahmed's users are in Egypt; the channel
// schedule and every «today» in the app are Cairo dates). Must run
// before any Date is built: Node honours a runtime TZ change, and all
// local getters (dayStr, monthOf, dayStart/dayEnd) then read Cairo.
process.env.TZ = 'Africa/Cairo';

// pg ships no bundled types here, so Client is any at the import
// boundary; pin the exact constructor + method shapes we use, once
// (same pattern as boot-leader.ts / scale/leader-lock.ts).
interface BootClientConfig {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: { rejectUnauthorized: true; ca?: string };
  connectionTimeoutMillis: number;
  application_name: string;
}

interface BootQueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

interface BootClient {
  connect(): Promise<void>;
  query<Row>(sql: string, params?: unknown[]): Promise<BootQueryResult<Row>>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): void;
}

const PgClient = Client as unknown as new (
  config: BootClientConfig,
) => BootClient;

/** D1 pool budget: the three pre-boot passes below each open ONE
 *  raw pg client outside the TypeORM pool (sequentially, ended
 *  before NestFactory.create, so peak 1 per process — but it
 *  overlaps the other replicas' pools during a rolling deploy,
 *  hence the boot reserve in resolveDbPoolConfig's budget).
 *  application_name makes that connection identifiable pooler-side
 *  (pg_stat_activity) instead of an anonymous extra client.
 *  TLS verification is never disabled for a remote DB
 *  (resolveDbSsl, db-config.ts); localhost stays plain. */
function newBootClient(): BootClient {
  const ssl = resolveDbSsl();
  const config = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL, ...(ssl ? { ssl } : {}) }
    : {
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        user: process.env.DB_USER ?? 'diarbnegm',
        password: process.env.DB_PASSWORD ?? 'diarbnegm_dev',
        database: process.env.DB_NAME ?? 'diarbnegm',
        ...(ssl ? { ssl } : {}),
      };
  // Audit-resilience: pg has NO connect timeout by default — a hung
  // DB endpoint stalled boot before listen (no /health at all).
  const client = new PgClient({
    ...config,
    connectionTimeoutMillis: 5000,
    application_name: 'diarb-negm-boot',
  });
  // Chaos proof 2026-12-21: a terminated boot connection emits pg
  // 'error' with no query in flight; unhandled it crashes the
  // process instead of failing the pre-boot pass it belongs to.
  client.on?.('error', (err) => {
    console.error(
      '[boot] raw pg client error:',
      redactLogString(err instanceof Error ? err.message : String(err)),
    );
  });
  return client;
}

/** Fix round 10 (duplicate-email race) — MUST run BEFORE
 *  NestFactory.create: TypeORM synchronize creates the UNIQUE index
 *  on users.email at DataSource init, and that creation FAILS (and
 *  the boot with it) if a duplicate email from the pre-fix race is
 *  still in the table. This pass nulls the email on every duplicate
 *  row except one per address — the earliest created, preferring a
 *  verified account — using a raw pg client, so it runs before any
 *  ORM initialisation. Idempotent (a no-op when no duplicates
 *  exist); a failure here (e.g. fresh DB, users table not created
 *  yet) is logged and never fails the boot — the seed creates the
 *  table, and there are no duplicates to dedupe on a fresh DB. */
async function dedupeDuplicateEmails() {
  const client = newBootClient();
  try {
    await client.connect();
    const r = await client.query(
      `UPDATE users SET email = NULL WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY email
             ORDER BY "emailVerified" DESC, "createdAt" ASC, id ASC
           ) AS rn FROM users WHERE email IS NOT NULL
         ) ranked WHERE rn > 1
       )`,
    );
    console.log(
      '[dedupe-emails]',
      redactLogString(JSON.stringify({ nulled: r.rowCount ?? 0 }), 2000),
    );
  } catch (e) {
    console.error(
      '[dedupe-emails] skipped:',
      redactLogString((e as Error).message),
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Adv5-backup P2-5: team-extra creates UQ_users_email_lower
 *  only when no lower(btrim(email)) duplicates exist; otherwise
 *  it NOTICE-skips and the file is recorded applied, so nothing
 *  ever retries — the index silently stays absent. This boot
 *  pass is the follow-up: while duplicates remain it logs the
 *  count loudly every boot (owner must resolve them; accounts
 *  are never merged/nulled here — case-variant duplicates may
 *  be distinct people), and once they are gone the next boot
 *  creates the index. Never fails the boot. */
async function ensureUsersEmailLowerUniqueIndex() {
  const client = newBootClient();
  try {
    await client.connect();
    const exists = await client.query<{
      users: string | null;
      idx: string | null;
    }>(
      `SELECT to_regclass('public.users') AS users,
              to_regclass('public."UQ_users_email_lower"') AS idx`,
    );
    if (!exists.rows[0]?.users || exists.rows[0]?.idx) return;
    const dup = await client.query<{ groups: number }>(
      `SELECT count(*)::int AS groups FROM (
         SELECT 1 FROM users
          WHERE email IS NOT NULL AND btrim(email) <> ''
          GROUP BY lower(btrim(email)) HAVING count(*) > 1
       ) d`,
    );
    const groups = Number(dup.rows[0]?.groups ?? 0);
    if (groups > 0) {
      console.error(
        '[email-lower-unique] NOT created:',
        redactLogString(
          JSON.stringify({
            duplicateEmailGroups: groups,
            action:
              'owner must resolve duplicate emails; index retries every boot',
          }),
          500,
        ),
      );
      return;
    }
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_users_email_lower"
         ON public.users (lower(btrim(email)))
         WHERE email IS NOT NULL AND btrim(email) <> ''`,
    );
    console.log('[email-lower-unique] index created');
  } catch (e) {
    console.error(
      '[email-lower-unique] skipped:',
      redactLogString((e as Error).message),
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Fix round 15, R-17 — one-time conversion of pre-existing naive
 *  `timestamp` columns to `timestamptz`, with the CORRECT instant per
 *  write path (see entities.ts TIMESTAMP RULE). A plain
 *  `ALTER COLUMN TYPE timestamptz` interprets the stored wall in the
 *  session timezone (UTC here) — right for `created_at`/`updated_at`
 *  (written by Postgres `now()`, UTC walls) but WRONG for every other
 *  instant column (written from a JS `new Date()` through node-postgres,
 *  which serialises the Cairo wall and Postgres stores verbatim,
 *  ignoring the offset — so those walls are Cairo time, and a UTC
 *  reading would shift them +2h). Hence:
 *  `created_at`/`updated_at` → `AT TIME ZONE 'UTC'`;
 *  every other naive timestamp → `AT TIME ZONE 'Africa/Cairo'`.
 *  Runs BEFORE TypeORM initialises (same pre-ORM raw-pg pattern as
 *  dedupeDuplicateEmails), so `synchronize` then sees matching types
 *  and alters nothing. Idempotent (a `timestamptz` column no longer
 *  appears in the information_schema query); a failure on any single
 *  column is logged and never fails the boot — the column stays naive
 *  and is converted by `synchronize` on the next boot instead (with
 *  the UTC-reading caveat for JS-written columns, see API.md). On a
 *  fresh DB there are no tables yet and this is a silent no-op. */
async function convertLegacyTimestamps() {
  const client = newBootClient();
  try {
    await client.connect();
    const { rows } = await client.query<{
      table_name: string;
      column_name: string;
    }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`,
    );
    let converted = 0;
    const failed: string[] = [];
    for (const r of rows) {
      // Audit-arch: actual column names are camelCase ("createdAt");
      // the snake_case comparison never matched, so created/updated
      // walls would have been read as Cairo instead of UTC.
      const zone =
        r.column_name === 'createdAt' || r.column_name === 'updatedAt'
          ? 'UTC'
          : 'Africa/Cairo';
      try {
        // Gap-security 2026-12-17: identifiers from information_schema
        // are quote-escaped before interpolation (rls.ts pattern).
        const qIdent = (n: string) => `"${String(n).replace(/"/g, '""')}"`;
        await client.query(
          `ALTER TABLE ${qIdent(r.table_name)} ALTER COLUMN ${qIdent(r.column_name)}
            TYPE timestamptz USING ${qIdent(r.column_name)} AT TIME ZONE '${zone}'`,
        );
        converted += 1;
      } catch (e) {
        failed.push(
          `${r.table_name}.${r.column_name}: ${(e as Error).message}`,
        );
      }
    }
    console.log(
      '[timestamps-to-timestamptz]',
      redactLogString(
        JSON.stringify({ found: rows.length, converted, failed }),
        2000,
      ),
    );
  } catch (e) {
    console.error(
      '[timestamps-to-timestamptz] skipped:',
      redactLogString((e as Error).message),
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** S4 — replaces the R35 detector (same discipline, new key): the
 *  live indexes are now (method, receiptNumberNorm) and
 *  receiptPhotoHash, so the pre-boot detector groups by those keys
 *  instead of the raw receiptNumber. A live pair sharing ONE number
 *  under the SAME method, or one photo hash, still fails the boot
 *  fast (cleanup: backend/migrations/s4-receipt-antifraud.sql);
 *  the same digits under DIFFERENT methods are legal now and no
 *  longer false-positive. NULL norms/hashes are excluded (photo-only
 *  receipts carry NULL numbers — the R60 lesson). It NEVER mutates
 *  anything: receipts are financial evidence, so a duplicate is a
 *  human decision, never an automatic fix. A failure here (e.g. fresh
 *  DB, payment_receipts table not created yet) is logged and never
 *  fails the boot.
 *  R60 — photo-only receipts carry receiptNumber NULL (number OR photo),
 *  so the query MUST exclude NULLs: GROUP BY lumps every NULL into one
 *  group, and N photo-only receipts would false-positive as "N live rows
 *  sharing receipt number null" and kill every boot after the first
 *  photo-only receipt (local R60 runs hit exactly this: 9 NULL rows).
 *  The partial unique index itself is unaffected — Postgres treats NULLs
 *  as distinct in unique indexes. */
async function assertNoDuplicateLiveReceipts(healNorms = true) {
  // D1+D2 merge: D2 leader-gated healNorms flag with D1's shared
  // newBootClient (same config + 5s connect timeout + boot app name
  // + resolveDbSsl TLS verification).
  const client = newBootClient();
  try {
    await client.connect();
    // Audit finance-deep (H2) — legacy norm heal: rows stored before
    // Unicode-digit folding carry a norm in another digit script
    // (۰-۹ / ０-９ / zero-width-split), so a re-typed ASCII copy of
    // the same reference would not collide with them. Recompute those
    // norms (only rows whose norm is not plain [A-Za-z0-9]) before the
    // detector runs. A row whose healed norm would collide with an
    // existing live row is left untouched and logged — that duplicate
    // is a human decision, never a boot failure or silent rewrite.
    // D2 boot leader gate: the norm heal below MUTATES, so only the
    // boot leader runs it; the read-only duplicate detector after it
    // runs on every replica (fail-fast alarm). A non-leader may miss
    // a duplicate hidden by an unhealed legacy norm — the leader's
    // heal+detect catches it; it can never false-positive.
    for (const table of healNorms
      ? [
          'payment_receipts',
          'subscription_payment_receipts',
          'payment_reference_claims',
        ]
      : []) {
      const legacy = await client
        .query<{
          id: string;
          receiptNumber: string | null;
          receiptNumberNorm: string;
        }>(
          table === 'payment_reference_claims'
            ? `SELECT id, NULL AS "receiptNumber", "receiptNumberNorm" FROM ${table}
              WHERE "receiptNumberNorm" ~ '[^A-Za-z0-9]'`
            : `SELECT id, "receiptNumber", "receiptNumberNorm" FROM ${table}
              WHERE "receiptNumberNorm" ~ '[^A-Za-z0-9]'`,
        )
        .catch(() => ({ rows: [] as never[] }));
      let healed = 0;
      for (const r of legacy.rows) {
        const norm = normalizeReceiptRef(
          r.receiptNumber ?? r.receiptNumberNorm,
        );
        if (!norm || norm === r.receiptNumberNorm) continue;
        try {
          await client.query(
            `UPDATE ${table} SET "receiptNumberNorm" = $1 WHERE id = $2`,
            [norm, r.id],
          );
          healed++;
        } catch (e) {
          console.error(
            '[receipt-norm-heal] collision left for human review:',
            redactLogString(
              JSON.stringify({
                table,
                id: r.id,
                norm,
                error: redactLogString((e as Error).message),
              }),
              2000,
            ),
          );
        }
      }
      if (healed)
        console.log(
          '[receipt-norm-heal]',
          redactLogString(JSON.stringify({ table, healed }), 2000),
        );
    }
    const { rows } = await client.query<{
      method?: string;
      receipt_number_norm?: string;
      receipt_photo_hash?: string;
      live_rows: string;
      ids: string[];
    }>(
      `SELECT method, "receiptNumberNorm" AS receipt_number_norm, count(*) AS live_rows,
              array_agg(id ORDER BY "createdAt", id) AS ids
         FROM payment_receipts WHERE status IN ('pending','confirmed')
           AND "receiptNumberNorm" IS NOT NULL
        GROUP BY method, "receiptNumberNorm" HAVING count(*) > 1 ORDER BY method, "receiptNumberNorm"`,
    );
    const hashRows = await client.query<{
      method?: string;
      receipt_number_norm?: string;
      receipt_photo_hash?: string;
      live_rows: string;
      ids: string[];
    }>(
      `SELECT "receiptPhotoHash" AS receipt_photo_hash, count(*) AS live_rows,
              array_agg(id ORDER BY "createdAt", id) AS ids
         FROM payment_receipts WHERE status IN ('pending','confirmed')
           AND "receiptPhotoHash" IS NOT NULL
        GROUP BY "receiptPhotoHash" HAVING count(*) > 1 ORDER BY "receiptPhotoHash"`,
    );
    const subRows = await client
      .query<{
        method?: string;
        receipt_number_norm?: string;
        receipt_photo_hash?: string;
        live_rows: string;
        ids: string[];
      }>(
        `SELECT method, "receiptNumberNorm" AS receipt_number_norm, count(*) AS live_rows,
              array_agg(id ORDER BY "createdAt", id) AS ids
         FROM subscription_payment_receipts WHERE status IN ('pending','confirmed')
           AND "receiptNumberNorm" IS NOT NULL
        GROUP BY method, "receiptNumberNorm" HAVING count(*) > 1 ORDER BY method, "receiptNumberNorm"`,
      )
      .catch(() => ({ rows: [] as never[] }));
    // Phase2 track C: dues receipts now carry the same live
    // photo-hash partial unique index as payment_receipts
    // (IDX_sub_receipts_live_photo_hash) — group that key here too
    // so a pre-existing live duplicate fails fast with this clear
    // message instead of a synchronize index-build error.
    const subHashRows = await client
      .query<{
        method?: string;
        receipt_number_norm?: string;
        receipt_photo_hash?: string;
        live_rows: string;
        ids: string[];
      }>(
        `SELECT "receiptPhotoHash" AS receipt_photo_hash, count(*) AS live_rows,
              array_agg(id ORDER BY "createdAt", id) AS ids
         FROM subscription_payment_receipts WHERE status IN ('pending','confirmed')
           AND "receiptPhotoHash" IS NOT NULL
        GROUP BY "receiptPhotoHash" HAVING count(*) > 1 ORDER BY "receiptPhotoHash"`,
      )
      .catch(() => ({ rows: [] as never[] }));
    const all = [
      ...rows,
      ...hashRows.rows,
      ...subRows.rows,
      ...subHashRows.rows,
    ];
    if (all.length) {
      console.error(
        '[duplicate-receipts] FATAL: live duplicate receipt numbers/photo hashes still present — run backend/migrations/s4-receipt-antifraud.sql first:',
        redactLogString(JSON.stringify(all), 2000),
      );
      await client.end().catch(() => undefined);
      process.exit(1);
    }
    console.log(
      '[duplicate-receipts]',
      redactLogString(JSON.stringify({ duplicates: 0 }), 2000),
    );
  } catch (e) {
    console.error(
      '[duplicate-receipts] skipped:',
      redactLogString((e as Error).message),
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function bootstrap() {
  // Final prod gate FIRST, before any DB touch: production-like
  // envs (NODE_ENV=production or Railway markers) refuse to boot
  // with missing/unsafe required config or test-only switches
  // (prod-env.ts). Local dev/test is unaffected.
  assertProductionConfig();
  // Synchronize guard + lock (src/synchronize-guard.ts) BEFORE the
  // boot-leader gate and every pre-boot mutation below: synchronize
  // ON against a migrated DB is refused here, before dedupe/
  // timestamp-conversion/TypeORM can alter or drop any migration
  // FK/CHECK/index hardening (measured FK 46->5, CHECK 223->17,
  // indexes 435->396 in one silent boot). When ON, the returned
  // session advisory lock (same key as run-all.sh) is HELD across
  // the pre-ORM steps and NestFactory.create — whose TypeORM
  // factory runs the synchronize DDL under this same hold — so
  // concurrent replicas (and a concurrent migration run) serialize
  // instead of racing catalog DDL. Released with the boot-leader
  // lock before listen (held across the heals so a queued
  // replica's synchronize cannot drop heal DDL); a fatal throw
  // before that exits the
  // process, which frees the session lock with it. Synchronize
  // OFF: null, no probe, no lock (production unchanged).
  const syncLock = await acquireSynchronizeLock();
  // D2 — boot leader gate (src/boot-leader.ts): seed, RLS and every
  // heal/backfill below run on ONE replica per boot wave instead of
  // every replica — now including synchronize-on boots, whose old
  // bypass left the post-ORM heals racing on every replica (the
  // pre-ORM steps that protect synchronize DDL still run on every
  // synchronize-on replica, serialized by the lock above; see
  // runPreOrmWork). Lock order is always synchronize -> boot
  // leader, released in reverse, so the two cannot deadlock. Lock-infra failure fails CLOSED in
  // production-like envs, open only locally (boot-leader.ts);
  // BOOT_LEADER_GATE=off remains the operator's explicit choice.
  const bootGate = await acquireBootLeaderLock();
  // Hassan batch-2 P1 (ported 2026-12-21): defence in depth —
  // acquireBootLeaderLock already throws on lock-infra failure in
  // production-like envs; this gate re-asserts it on the returned
  // reason so no future fail-open path can run boot mutations
  // ungated on every replica. gate-off stays operator choice.
  assertBootLeaderGateForBoot(bootGate, isProductionLike());
  const runBootWork = bootGate.runBootWork;
  // Reliability8 P2-8: re-check boot leadership BETWEEN heal
  // steps, not only at the end — a leader that lost its lock
  // mid-boot stops before the next mutation instead of racing
  // the second leader through every remaining heal.
  const assertBootCurrent = () => {
    if (runBootWork && !bootGate.isCurrent() && isProductionLike())
      throw new Error(
        '[boot-leader] lock lost during boot work — refusing further boot mutations; restart retries as leader',
      );
  };
  setBootLeaderState(
    bootGate.reason === 'gate-off'
      ? 'gate-off'
      : runBootWork
        ? 'leader'
        : 'non-leader',
  );
  console.log(
    '[boot-leader]',
    redactLogString(
      JSON.stringify({ runBootWork, reason: bootGate.reason }),
      2000,
    ),
  );
  if (!runBootWork) {
    console.log(
      '[boot-leader] another replica holds the boot lock — skipping seed/RLS/heals/backfills on this replica',
    );
  }
  // Pre-ORM steps protect the synchronize DDL, so a synchronize-on
  // replica runs them even as boot non-leader — serialized across
  // replicas by the synchronize lock held above, idempotent as
  // before. Synchronize-off keeps leader-only.
  const runPreOrmWork = runBootWork || syncLock !== null;
  if (runPreOrmWork) {
    // Duplicate-email dedupe BEFORE the ORM boots (see above).
    await dedupeDuplicateEmails();
    // Adv5-backup P2-5 follow-up: retry the lower(email) unique
    // index team-extra could not create over duplicates.
    await ensureUsersEmailLowerUniqueIndex();
    // Fix round 15, R-17 — convert pre-existing naive timestamps with the
    // correct USING clause BEFORE synchronize sees the new timestamptz
    // metadata (see convertLegacyTimestamps above).
    await convertLegacyTimestamps();
  }
  // Fix round 35 (R15 duplicate pair) — fail fast if a duplicate live
  // receipt number is still in the table, BEFORE synchronize tries to
  // build the partial unique index over it (see above). Detector on
  // every replica; its norm-heal mutation is leader-only.
  await assertNoDuplicateLiveReceipts(runPreOrmWork);
  if (syncLock && !syncLock.isCurrent()) {
    await syncLock.release();
    throw new Error(
      '[synchronize-guard] lock lost before NestFactory.create — refusing synchronize DDL that could race another instance; restart retries',
    );
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Synchronize DDL is done (app.module ran it under this hold),
  // but the lock is HELD across the leader heals below and only
  // released with the boot-leader lock before listen: heal DDL
  // that entity metadata does not declare (audit hash-chain
  // CK_dbh_audit_log_seq / uq_audit_log_*) would otherwise be
  // DROPPED by the next queued replica's synchronize — measured
  // live 2026-12-22 (wave CHECK 14/indexes 365 vs single-boot
  // 15/366). Holding it makes each synchronize-on replica boot
  // fully sequentially (sync -> heal -> release), so the last
  // replica's heals stand. Synchronize-on is dev/CI/emergency
  // scope; correctness over boot-wave parallelism there.
  if (syncLock && !syncLock.isCurrent()) {
    await syncLock.release();
    throw new Error(
      '[synchronize-guard] lock lost during synchronize DDL — refusing to serve from a possibly concurrently-synchronized schema; restart retries',
    );
  }
  // Money-adv8 P1-3: migration-order guard — wallet reversals write
  // wallet_ledger."reversesEntryId"; with DB_SYNCHRONIZE=false that
  // column/index exist only after the migration chain. Publishing
  // this backend first broke every reversal silently. Fail the
  // boot in production-like envs (every replica — a non-leader
  // serving reversals is just as broken); local synchronize boots
  // have already created both by now. Launch order is binding in
  // backend/migrations/README.md.
  {
    const ds = app.get(DataSource);
    const reversalSchema = await checkWalletReversalSchema((sql, params) =>
      ds.query(sql, params),
    );
    console.log(
      '[wallet-reversal-schema]',
      redactLogString(JSON.stringify(reversalSchema), 500),
    );
    assertWalletReversalSchemaForBoot(reversalSchema);
  }
  // Audit-arch: SIGTERM (every deploy) drains HTTP + runs module
  // destroy hooks (scheduler timers, TypeORM pool) instead of
  // killing in-flight transactions mid-write.
  app.enableShutdownHooks();
  // Reliability8 P2-3: ONE global shutdown deadline above the
  // per-component drain budgets (scheduler/push/mail each get a
  // share of resolveDrainTimeoutMs). If hooks hang past it, exit
  // anyway — the platform SIGKILL would do it less cleanly.
  // External alerts get a final wake+flush inside the budget.
  {
    let shuttingDown = false;
    const onSignal = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      const globalMs = sanitizeBoundedInt(
        process.env.SHUTDOWN_GLOBAL_DEADLINE_MS,
        resolveDrainTimeoutMs() + 15_000,
        115_000,
      );
      console.log(`[shutdown] ${signal} — global drain deadline ${globalMs}ms`);
      void flushExternalAlerts(Math.min(5_000, globalMs));
      const force = setTimeout(() => {
        console.error(
          `[shutdown] global deadline ${globalMs}ms reached — exiting`,
        );
        process.exit(0);
      }, globalMs);
      force.unref?.();
    };
    process.once('SIGTERM', () => onSignal('SIGTERM'));
    process.once('SIGINT', () => onSignal('SIGINT'));
  }
  // Audit-arch2: behind Railway's proxy req.ip was the proxy for
  // everyone, collapsing the per-IP auth flood guard below into
  // one global bucket. Trust exactly the platform hop (env-gated,
  // see trust-proxy.ts — never trust-all).
  const trustProxy = resolveTrustProxy();
  if (trustProxy !== false) {
    app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  }
  // CORS: قائمة سماح صريحة (src/cors.ts) — لا انعكاس لأي origin
  // ولا credentials (المصادقة Bearer). نطاق جديد = CORS_ORIGINS.
  app.enableCors(corsOptions());
  // NOTE: trust proxy is set ONCE above from resolveTrustProxy()
  // (Railway markers => 1 hop, TRUST_PROXY overrides, off locally).
  // A second unconditional `set('trust proxy', 1)` here used to
  // override that resolution — TRUST_PROXY=0 was silently ignored
  // and a directly-exposed instance trusted spoofed
  // X-Forwarded-For, evading the per-IP auth flood guards.
  // Audit-api-edge M5: don't advertise the framework.
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.use(securityHeadersMiddleware());
  // Audit-api-edge M4: coarse per-IP / per-IP+user flood cap over
  // the whole API surface (public lists, compare, reports,
  // import, SSE reconnects had none). Generous limits; the
  // precise per-surface limiters below/inside services remain.
  // Global-scale: with SCALE_RATE_LIMIT_REDIS the flood cap is
  // counted once in Redis for all replicas; otherwise the exact
  // in-process middleware as before. Limits identical either way.
  // Launch-gate ceilings apply to BOTH limiters: resolveGlobal-
  // RateLimits clamps env values (Infinity included) to hard maxima
  // and assertProductionConfig refuses above-ceiling values in
  // production-like envs, so the distributed limiter can never be
  // handed an effectively-unlimited cap either.
  const rateOpts = resolveGlobalRateLimits();
  const rateStore = rateLimitStoreFromEnv();
  app.use(
    rateStore
      ? distributedGlobalRateLimitMiddleware(rateStore, rateOpts)
      : globalRateLimitMiddleware(rateOpts),
  );
  // Ultimate-infra: X-Request-Id + slow-request JSON log + counters
  // for /health (src/observability.ts). Before body parsing/routes so
  // even a 413/500 carries an id the user can quote to support.
  app.use(observabilityMiddleware());
  // Restore write gate: during an owner restore, HTTP writes get
  // an explicit retryable 503 (reads continue) instead of being
  // wiped or hanging behind ACCESS EXCLUSIVE locks.
  app.use(restoreWriteGateMiddleware());
  // PWA P1-4: opt-in minimum client build for mutations
  // (DN_MIN_CLIENT_BUILD / DN_ALLOWED_CLIENT_BUILDS; off by default).
  app.use(clientVersionMiddleware());
  // Perf (perf-gzip-etag): gzip + ETag/304 + كاش القوائم العامة
  // (src/http-cache.ts). ETag بتاع Express مقفول عشان الـmiddleware
  // هو صاحب الـETag الوحيد (نسخة gzip ليها ETag مختلف، والكاش
  // بيرد بنفس الـETag من غير ما يبني الرد من القاعدة).
  app.getHttpAdapter().getInstance().set('etag', false);
  const scaleCfg = resolveScaleConfig();
  for (const w of scaleCfg.warnings)
    console.warn(`[scale] ${redactLogString(w)}`);
  // Coverage P2-9: global config seam is validated at boot and
  // its warnings surface here — flags OFF keeps Egypt/EGP/ar-EG/
  // Africa-Cairo exactly; nothing silently half-activates.
  const globalCfg = resolveGlobalConfig();
  for (const w of globalCfg.warnings)
    console.warn(`[global] ${redactLogString(w)}`);
  // Phase6 Team C: cross-instance cache coherence. With
  // SCALE_SSE_REDIS on, a mutation here broadcasts '__invalidate'
  // and every other replica clears its public cache / tiers cache
  // immediately instead of serving bounded-stale copies. Flag off:
  // sharedEventBus() is null and behaviour is exactly as before.
  const publicCache = new PublicResponseCache();
  const invalidateBus = sharedEventBus();
  if (invalidateBus) {
    void invalidateBus
      .subscribe((e) => {
        if (e.kind !== INVALIDATE_KIND) return;
        if (e.tag === INVALIDATE_PUBLIC_CACHE) publicCache.clear();
        else if (e.tag === INVALIDATE_TIERS) {
          try {
            app.get(PeopleService).clearTiersCache();
          } catch {
            /* not ready */
          }
        }
      })
      .catch(() => undefined);
  }
  app.use(
    httpPerfMiddleware({
      cache: publicCache,
      onInvalidate: invalidateBus
        ? () => publishInvalidation(INVALIDATE_PUBLIC_CACHE)
        : undefined,
      ...(scaleCfg.cdnEnabled
        ? {
            cdn: {
              sMaxAgeSec: scaleCfg.cdnSMaxAgeSec,
              staleWhileRevalidateSec: scaleCfg.cdnStaleWhileRevalidateSec,
            },
          }
        : {}),
    }),
  );
  // D-13: vendor-uploaded product photos persist as resized data URLs
  // (max 880px JPEG 0.82, typically 60-150KB) — the 100kb default would
  // reject them with 413. 2mb covers a photo with ample headroom.
  const jsonVerify = (
    req: IncomingMessage & { rawBody?: Buffer },
    _res: unknown,
    buf: Buffer,
  ) => {
    req.rawBody = buf;
  };
  // P2-6: the CV-apply route legitimately carries a 2 MB file as
  // ~2.8 MB of base64 — route-scoped larger parser first (the
  // global one then skips the already-parsed body).
  const largeJson = json({ limit: CV_JSON_BODY_LIMIT, verify: jsonVerify });
  app.use(
    (
      req: IncomingMessage & { method?: string; url?: string },
      res: unknown,
      next: (err?: unknown) => void,
    ) => {
      if (isLargeJsonRoute(req.method, req.url))
        return largeJson(req, res as never, next);
      return next();
    },
  );
  app.use(json({ limit: JSON_BODY_LIMIT, verify: jsonVerify }));
  // Body-parser 413/400 as Arabic JSON, never framework HTML.
  app.use(jsonBodyErrorHandler);
  // AUDIT-PERF: لا تركّب middleware ضغط تاني هنا. كان فيه httpCompression
  // (Team16) بعد httpPerf: بيضغط gzipSync وبيحط private,no-cache +
  // Content-Encoding قبل ما httpPerf يشوف الرد، فـhttpPerf يعمل bypass
  // وكاش القوائم العامة عمره ما يتعبّى لعملاء gzip (كل المتصفحات) —
  // كل قائمة ضيف كانت بتتبني من القاعدة كاملة (~1.5ث على /vendors لايف).
  // httpPerf وحده بيعمل gzip غير متزامن + ETag/304 + كاش عام/خاص.
  // F32 api-contract (F1): the global pipe translates class-validator
  // failures to Arabic — the API's users read Arabic, never the raw
  // English constraint text. The global pipe runs BEFORE any
  // per-route `new ValidationPipe(...)`, so one factory covers every
  // DTO in the app; routes without a DTO still throw Arabic
  // BadRequests from their services (see auth/commerce/ops).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      exceptionFactory: (errors) =>
        new BadRequestException(arabicValidationMessage(errors)),
    }),
  );
  // R35 (D-67): brute-force flood guard on the auth surface — 300
  // requests/min per IP on the UNAUTHENTICATED brute-forceable paths
  // only (register/login/verify/resend/otp). The per-identifier caps
  // inside AuthService (5 login failures / 15 min, 5 OTP guesses per
  // code) are the precise gates; this is the coarse flood guard.
  // Process-local by default; shared via Redis when
  // SCALE_RATE_LIMIT_REDIS is on (Phase6, see authLimiter below).
  // History: first cut was 120/min across ALL of /auth/* — the local
  // E2E suite tripped it (run 4: register-email 429 mid-suite), and a
  // blanket 120/min would false-positive any NAT/CGNAT crowd live.
  // Scoped + raised 2026-12-02; /auth/me, /auth/permissions,
  // change-password and impersonate (all token-gated) are not counted.
  const AUTH_SENSITIVE = new Set([
    '/register',
    '/register-email',
    '/login',
    '/login-email',
    '/verify-phone',
    '/verify-email',
    '/resend-phone-code',
    '/resend-code',
    '/logout-pending',
    '/forgot-password',
    '/reset-password',
    // Auth-extra P2-4: refresh/logout-device were only under the
    // global cap; forged-token floods now share the auth flood cap.
    '/refresh',
    '/logout-device',
  ]);
  // تدقيق أمني 2026-12-12 — نهايات إرسال الأكواد (تسجيل/إعادة إرسال)
  // ليها سقف أضيق لكل IP: هي اللي بتولّع بريد وصفوف حسابات، فإغراقها
  // أخطر من محاولات الدخول اللي ليها قفل لكل معرّف أصلًا.
  const CODE_SENDING = new Set([
    '/register',
    '/register-email',
    '/resend-phone-code',
    '/resend-code',
    '/forgot-password',
  ]);
  const authHits = new Map<string, number[]>();
  const codeHits = new Map<string, number[]>();
  // Phase6 Team C: with SCALE_RATE_LIMIT_REDIS the auth flood caps
  // are counted once in Redis for all replicas (before, only the
  // global cap was shared and these multiplied by replica count).
  // Same limits/windows; fixed window anchored at first hit instead
  // of sliding. Flag off = the exact in-process guard below.
  const authLimiter = rateStore ? sharedLimiter() : null;
  app.use(
    '/auth',
    (
      req: { path?: string; ip?: string; socket?: { remoteAddress?: string } },
      res: {
        set(name: string, value: string): unknown;
        status(code: number): { json(body: unknown): unknown };
      },
      next: () => void,
    ) => {
      // Audit-api-edge M4: Express routes trailing-slash / case /
      // encoded variants to the same handler — match them too.
      const authPath = normalizePathForRateLimit(req.path ?? '');
      if (!AUTH_SENSITIVE.has(authPath)) return next();
      const ip = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
      if (authLimiter) {
        void (async () => {
          if (
            CODE_SENDING.has(authPath) &&
            !(await authLimiter.reserve(`auth-code-ip:${ip}`, 60, 60 * 1000))
          ) {
            res.set('Retry-After', '60');
            res.status(429).json({
              statusCode: 429,
              message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
            });
            return;
          }
          if (!(await authLimiter.reserve(`auth-ip:${ip}`, 300, 60 * 1000))) {
            res.set('Retry-After', '60');
            res.status(429).json({
              statusCode: 429,
              message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
            });
            return;
          }
          next();
        })().catch((e: unknown) => {
          // Hassan batch 2: fail CLOSED. A limiter outage must not
          // wave auth brute-force traffic through uncounted.
          console.error(
            '[auth-rate-limit] limiter failed — refusing request:',
            redactLogString(e instanceof Error ? e.message : e),
          );
          authLimiterUnavailable(res);
        });
        return;
      }
      const now = Date.now();
      // Audit-arch: bound the per-IP map (rotating IPs leaked memory —
      // entries were only filtered when the same IP returned).
      // M4: expired-only throttled sweeps; a NEW ip at cap fails
      // closed instead of evicting an active bucket.
      const expired = (hits: number[]) =>
        hits.every((t) => now - t >= 60 * 1000);
      pruneRateLimitMap(authHits, expired);
      pruneRateLimitMap(codeHits, expired);
      if (
        !rateLimitMapAdmits(authHits, ip, expired) ||
        (CODE_SENDING.has(authPath) &&
          !rateLimitMapAdmits(codeHits, ip, expired))
      ) {
        res.set('Retry-After', '60');
        res.status(429).json({
          statusCode: 429,
          message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
        });
        return;
      }
      if (CODE_SENDING.has(authPath)) {
        const ch = (codeHits.get(ip) ?? []).filter((t) => now - t < 60 * 1000);
        // M4: 120 code-sending requests/min/IP was 120 registrations
        // or emails a minute from one source; 60 is still far above
        // any legitimate NAT crowd for a town-sized app.
        if (ch.length >= 60) {
          res.set('Retry-After', '60');
          res.status(429).json({
            statusCode: 429,
            message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
          });
          return;
        }
        ch.push(now);
        codeHits.set(ip, ch);
      }
      const hits = (authHits.get(ip) ?? []).filter((t) => now - t < 60 * 1000);
      if (hits.length >= 300) {
        // Finish-32 edge-cases: tell the client how long to wait — the
        // frontend maps a 429 to an Arabic "try again in a minute" message
        // and honours Retry-After instead of showing a blank screen.
        res.set('Retry-After', '60');
        res.status(429).json({
          statusCode: 429,
          message: 'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
        });
        return;
      }
      hits.push(now);
      authHits.set(ip, hits);
      next();
    },
  );
  // Fix round 8, D5 — log every 5xx with method + URL + stack (the
  // intermittent «تعذّر الاتصال بالخادم» left no trace before this).
  app.useGlobalFilters(new LoggingExceptionFilter());
  // Fix round 8, D5 — an unhandled rejection used to kill the process
  // silently (or leave a half-dead event loop); log it with its stack so
  // Railway logs show the cause instead of a bare restart.
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[unhandledRejection]',
      redactLogString(
        reason instanceof Error
          ? (reason.stack ?? reason.message)
          : String(reason),
        4000,
      ),
    );
    // Reliability7 P2-9: counted + externally alerted (OFF by
    // default, deduped hourly), not log-only behind green health.
    recordOpsOutcome('unhandled_rejection', false);
    void dispatchExternalAlert({
      type: 'unhandled_rejection',
      dedupeKey: `unhandled-${new Date().toISOString().slice(0, 13)}`,
      reasonCode: 'unhandled-rejection',
    });
  });
  process.on('uncaughtException', (err) => {
    // Audit-arch: after an uncaught exception the process state is
    // undefined (Node docs) — log and exit so the platform restarts
    // a clean instance instead of serving from a half-dead one.
    console.error(
      '[uncaughtException]',
      redactLogString(err?.stack ?? String(err), 4000),
    );
    process.exit(1);
  });
  const port = Number(process.env.PORT ?? 3000);

  // Demo seed on first boot (empty users table only). Disable with
  // SEED=false. D2: boot leader only — a non-leader replica serves
  // while the leader seeds; a leader seed failure is still fatal to
  // the leader and its restart retries.
  // SEED=FALSE (any case/spelling) disables seeding (adv3 P2-1:
  // literal !== 'false' seeded anyway); typo throws / prod gate refuses.
  if (runBootWork && opsBool(process.env, 'SEED', false)) {
    try {
      const ds = app.get(DataSource);
      const result = await seed(ds);
      console.log('[seed]', redactLogString(JSON.stringify(result), 2000));
    } catch (e) {
      // R35 (D-40): a seed failure is FATAL — booting without the seed
      // (e.g. passwords unconfigured outside local dev) would leave an
      // empty or half-seeded database behind a live API.
      console.error('[seed] failed:', redactLogString((e as Error).message));
      throw e;
    }
  }

  // RLS at boot (Round 4, 2026-12-09 — root-cause fix for round 3):
  // backend/migrations/r3-new-tables-rls.sql never ran because NOTHING
  // runs the migration chain in the deploy path (no runner, Railway CMD
  // is plain `node dist/main.js`, the image has no migrations/ or psql).
  // The backend now enforces RLS itself on every boot, for every entity
  // table (see src/rls.ts — idempotent, per-table failures collected).
  // D2: on the boot leader (one replica per boot wave — see
  // boot-leader.ts for why a non-leader serving meanwhile does not
  // worsen the exposure). Runs even when SEED=false, and after
  // synchronize has created the tables. Launch-gate audit: a failure here is FATAL in
  // production-like envs (fail closed, before listen — never serve
  // with a table missing RLS); local dev logs and continues.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const rls = await enforceRlsOnAllTables(ds);
      console.log('[rls]', redactLogString(JSON.stringify(rls), 2000));
      assertRlsEnforcedForBoot(rls);
      // Audit append-only (batch gaps): DB trigger forbids UPDATE/
      // DELETE/TRUNCATE on audit_log — same fail-closed gate as RLS
      // (the catch below rethrows in production-like envs).
      const auditGuard = await enforceAuditAppendOnly(ds);
      console.log(
        '[audit-append-only]',
        redactLogString(JSON.stringify(auditGuard), 500),
      );
      // Audit hash chain (Hassan P1): tamper-evident seq/prevHash/
      // entryHash on every INSERT + forced server timestamp — same
      // fail-closed gate as append-only above.
      const chainGuard = await enforceAuditHashChain(ds);
      console.log(
        '[audit-hash-chain]',
        redactLogString(JSON.stringify(chainGuard), 500),
      );
      // Runtime chain verification runs AFTER listen (below):
      // a full recompute over a large log before listen could
      // exceed the platform healthcheck and crash-loop the deploy
      // (adversarial audit 2). Enforcing the triggers above stays
      // fail-closed before listen; the verdict itself is explicit
      // state (verify_* + stale flag) until the async run lands.
    } catch (e) {
      console.error('[rls] failed:', redactLogString((e as Error).message));
      if (isProductionLike()) throw e;
    }

  // Owner password upsert (Ahmed 2026-11-27): applies OWNER_PASSWORD to the
  // existing owner account on every boot when the env var is set — no DB
  // reset needed. Runs even when SEED=false (boot leader only, D2 —
  // a lone restart is always the leader, so rotation still applies
  // on the next boot). No-op when unset.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const r = await applyOwnerPassword(ds);
      if (r.applied) console.log('[owner-password] applied to owner account');
      // Hassan batch 2: OWNER_PASSWORD set in production but not
      // applied (owner row missing / too short) is a boot failure,
      // not a log line — serving with a stale owner password while
      // the operator believes it rotated is the dangerous state.
      // 'unchanged' is the one benign non-apply.
      if (
        isProductionLike() &&
        process.env.OWNER_PASSWORD &&
        !r.applied &&
        !('reason' in r && r.reason === 'OWNER_PASSWORD unchanged')
      ) {
        throw new Error(
          `[owner-password] not applied in production: ${'reason' in r ? r.reason : 'unknown'}`,
        );
      }
    } catch (e) {
      console.error(
        '[owner-password] failed:',
        redactLogString((e as Error).message),
      );
      if (isProductionLike()) throw e;
    }

  // Round-16 departments heal (fix round 16, D-ROL-6): seed the three
  // starter departments (المحتوى، المحاسبة، الدعم) when the departments
  // table is completely empty, so employee creation works out of the
  // box. Runs right after the seed (which also calls it) so a DB seeded
  // before this round gets them on its next boot. Idempotent — a
  // non-empty table is never touched. A failure here must never fail
  // the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const r16deps = await seedDefaultDepartments(ds);
      console.log(
        '[departments]',
        redactLogString(JSON.stringify(r16deps), 2000),
      );
    } catch (e) {
      console.error(
        '[departments] failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-15 ads heal (fix round 15, R-18 — «قسم واحد بس»): merge any
  // legacy two-activity classifieds rows («سوق ديرب المستعمل» +
  // «إعلانات أهالي ديرب») into the single «الإعلانات المبوبة» activity.
  // Runs right after the seed and BEFORE the subscription-terms heal,
  // so no terms are ever created for a row about to be merged away.
  // Idempotent; also runs lazily at the top of GET /vendors. A failure
  // here must never fail the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const r15ads = await healMergedAdsActivity(ds, { force: true }); // ULTIMATE-PERF: boot always converges, never TTL-cached
      console.log(
        '[ads-merge-heal]',
        redactLogString(JSON.stringify(r15ads), 2000),
      );
    } catch (e) {
      console.error(
        '[ads-merge-heal] failed:',
        redactLogString((e as Error).message),
      );
    }

  // قسم الخروجات والألعاب (2026-12-09) — categories heal: قاعدة اتبذرت
  // قبل القسم الجديد تاخد فئة 'outings' + باقتها + شريحتها عند أول
  // بوت بعد التحديث (idempotent؛ الفئات الموجودة مبتتلمسش). لازم ييجي
  // قبل subscription-terms heal عشان باقة الخروجات تكون موجودة لما
  // الـ terms تتبنى لتجار القسم. الفشل هنا مبيفشلش البوت أبدًا.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const rCats = await healCategories(ds);
      console.log(
        '[categories-heal]',
        redactLogString(JSON.stringify(rCats), 2000),
      );
    } catch (e) {
      console.error(
        '[categories-heal] failed:',
        redactLogString((e as Error).message),
      );
    }

  // R65 — one-time revenue-model backfill: vendors that were de facto
  // accruing commission (stored % > 0 on a buy-online section) keep
  // 'both'; everything else stays 'subscription'. Guarded to run once
  // ever (see backfillRevenueModels). A failure here must never fail
  // the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const r65 = await backfillRevenueModels(ds);
      console.log(
        '[revenue-model-backfill]',
        redactLogString(JSON.stringify(r65), 2000),
      );
    } catch (e) {
      console.error(
        '[revenue-model-backfill] failed:',
        redactLogString((e as Error).message),
      );
    }
  // سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29) — heal: تجار
  // قاعات بعربون ولسه مظبطوش سياستهم بيبقوا 'split_online' عشان
  // العربون ميتتجاوزش بالافتراضي. Idempotent؛ الأوضاع الصريحة
  // مبتتلمسش. الفشل هنا مبيفشلش البوت أبدًا.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const vpm = await healVendorPaymentModes(ds);
      console.log(
        '[vendor-payment-modes-heal]',
        redactLogString(JSON.stringify(vpm), 2000),
      );
    } catch (e) {
      console.error(
        '[vendor-payment-modes-heal] failed:',
        redactLogString((e as Error).message),
      );
    }
  // Zone-to-zone (2026-12-08) — one-time matrix backfill: the live
  // city → zone fees become the city row of the fee matrix, so the
  // owner keeps every price he already set. Guarded to run once ever
  // (see backfillDeliveryFeeMatrix); a failure here must never fail
  // the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ds = app.get(DataSource);
      const z2z = await backfillDeliveryFeeMatrix(ds);
      console.log(
        '[delivery-fee-matrix-backfill]',
        redactLogString(JSON.stringify(z2z), 2000),
      );
    } catch (e) {
      console.error(
        '[delivery-fee-matrix-backfill] failed:',
        redactLogString((e as Error).message),
      );
    }
  // Subscription truth heal (fix round 4, G1): materialise missing
  // category-tier terms for approved vendors that have none (the seed
  // never created subscription rows, so the live subscribers tab had
  // nothing to derive from), then rebuild any pre-ledger payment
  // history. Both are idempotent and also run lazily on every
  // subscribers/dues read — boot is the first line, not the only one.
  // A failure here must never fail the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const people = app.get(PeopleService);
      const terms = await people.ensureSubscriptionTerms();
      const backfill = await people.backfillSubscriptionPayments();
      console.log(
        '[subscriptions]',
        redactLogString(JSON.stringify({ ...terms, ...backfill }), 2000),
      );
    } catch (e) {
      console.error(
        '[subscriptions] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // R44 — phantom seed-arrears reset (binding parent decision):
  // seed vendors' subscription terms start December 2026, not their
  // creation date (~27 Nov). Rewrites startsAt to 2026-12-01 ONLY for
  // rows matching all four seed conjuncts (fixture-owner phone,
  // vendor created before 2026-12-01, startsAt before 2026-12-01, no
  // subscription payment ever) — self-registered vendors are never
  // touched. Idempotent (second run resets 0); also runs lazily on
  // dues/subscribers reads. Only startsAt moves: statuses, grace,
  // endsAt, plans and the ledger are untouched. A failure here must
  // never fail the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const people = app.get(PeopleService);
      const r44 = await people.resetSeedVendorArrears();
      console.log(
        '[seed-arrears-reset]',
        redactLogString(JSON.stringify(r44), 2000),
      );
    } catch (e) {
      console.error(
        '[seed-arrears-reset] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // R46 — grace-date heal (2026-12-04 00:41–00:53 +03 mass
  // reactivation): the 37 grants stored graceUntil 2026-12-10 because
  // the server counted «today» in Cairo (Dec 3 23:41) while the owner
  // granted on Dec 4 in Kuwait — his week ends 2026-12-11. Rewrites
  // graceUntil 2026-12-10 -> 2026-12-11 ONLY for rows whose
  // vendor.reactivated audit row falls in the 00:00–01:00 +03 hour
  // (2026-12-03 21:00–22:00 UTC) and whose subscription is still in
  // grace with graceUntil 2026-12-10; each correction is audit-logged.
  // Idempotent (second run heals 0); also runs lazily on
  // dues/subscribers reads. Only graceUntil moves — the R43
  // grace-holds-across-restarts semantics are preserved. A failure
  // here must never fail the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const people = app.get(PeopleService);
      const r46 = await people.healGraceUntilKuwaitMidnight();
      console.log(
        '[grace-until-heal]',
        redactLogString(JSON.stringify(r46), 2000),
      );
    } catch (e) {
      console.error(
        '[grace-until-heal] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Roles heal (fix round 5): the `vendor_receptionist` role was added
  // to the seed after the live DB was first seeded, and the seed never
  // re-runs on a non-empty DB — so the live roles table has no such
  // row. The heal creates it (only when missing); it also runs lazily
  // on every GET /admin/roles. A failure here must never fail the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const admin = app.get(AdminService);
      const r = await admin.ensureVendorReceptionistRole();
      console.log('[roles]', redactLogString(JSON.stringify(r), 2000));
    } catch (e) {
      console.error(
        '[roles] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Orphan subscription heal (fix round 6, I1(c)): subscription rows and
  // ledger payment rows whose vendor is gone — the round-5 test business
  // («مطعم اختبار ر5») left an orphan subscription behind, and vendor
  // deletes before this round never cascaded ledger payments at all.
  // Idempotent; also runs lazily on every subscribers/dues read.
  // A failure here must never fail the boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const people = app.get(PeopleService);
      const cleaned = await people.cleanupOrphanSubscriptions();
      console.log(
        '[orphan-subscriptions]',
        redactLogString(JSON.stringify(cleaned), 2000),
      );
    } catch (e) {
      console.error(
        '[orphan-subscriptions] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  const demoHealEnabled = opsBool(process.env, 'SEED', false);
  // Round-8c user-names heal (2026-11-28): strip «تجريبي» from seed
  // user display names («مستخدم تجريبي», «مسؤول توصيل تجريبي»,
  // «صاحب نشاط تجريبي 2/3/4») — they render in the owner panel
  // (directory, delete dialogs). Idempotent (second run changes 0);
  // also runs lazily on every subscribers/dues read. A failure here
  // must never fail the boot.
  if (runBootWork && demoHealEnabled)
    try {
      const people = app.get(PeopleService);
      const r8c = await people.cleanTrialUserNames();
      console.log(
        '[round8c-user-names]',
        redactLogString(JSON.stringify(r8c), 2000),
      );
    } catch (e) {
      console.error(
        '[round8c-user-names] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-8 catalog heal (fix round 8, 2026-11-28): hall total 3000 ->
  // 10000 (deposit stays 3000), doctor fees/hours, doctor-vendor
  // description/hours fill, and the 54 ported products (drugs, shop,
  // vehicles, maintenance, courses, home services). Idempotent and
  // guarded (only applies when the old value is still present); also
  // runs lazily via GET /jobs (jobs) — the product insert has no lazy
  // path, boot is its line. A failure here must never fail the boot.
  if (runBootWork && demoHealEnabled)
    try {
      const catalog = app.get(CatalogService);
      const r8 = await catalog.healRound8Catalog();
      console.log(
        '[round8-catalog]',
        redactLogString(JSON.stringify(r8), 2000),
      );
    } catch (e) {
      console.error(
        '[round8-catalog] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-8b trial-wording heal (2026-11-28): strip user-visible
  // «تجريبي» wording + invented «التقييم: X/5» ratings from live
  // product/vendor nameAr/description. Idempotent (second run changes
  // 0); also runs first inside healRound8Catalog so the product-insert
  // loop never duplicates a renamed row. A failure here must never
  // fail the boot.
  if (runBootWork && demoHealEnabled)
    try {
      const catalog = app.get(CatalogService);
      const r8b = await catalog.cleanTrialWording();
      console.log(
        '[round8b-trial-wording]',
        redactLogString(JSON.stringify(r8b), 2000),
      );
    } catch (e) {
      console.error(
        '[round8b-trial-wording] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-8 jobs heal: seed the 4 frontend JOBS_SEED jobs when the jobs
  // table is empty. Idempotent; also runs lazily on every GET /jobs.
  if (runBootWork && demoHealEnabled)
    try {
      const jobs = app.get(JobsService);
      const r8j = await jobs.healJobsSeed();
      console.log('[round8-jobs]', redactLogString(JSON.stringify(r8j), 2000));
    } catch (e) {
      console.error(
        '[round8-jobs] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Fix round 2 (D7) — coupon seed heal: DIARB10 (10% off) must keep
  // working — it was the local demo coupon customers already know.
  // Idempotent; also runs lazily on every GET /coupons.
  if (runBootWork && demoHealEnabled)
    try {
      const coupons = app.get(CouponsService);
      const r2c = await coupons.healCouponsSeed();
      console.log('[r2-coupons]', redactLogString(JSON.stringify(r2c), 2000));
    } catch (e) {
      console.error(
        '[r2-coupons] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-9 ad-ledger heal (fix round 9, N7): orphan ad_payments rows
  // (campaign deleted under round 7's "survives deletion" policy) are
  // swept, keeping only the earliest one — the genuine round-6 H6-chain
  // receipt (150 EGP). Live ledger goes from 300 / 2 to the correct
  // 150 / 1. Idempotent (later runs delete nothing); also runs lazily
  // at the top of GET /ads/report. A failure here must never fail the
  // boot.
  assertBootCurrent();
  if (runBootWork)
    try {
      const ops = app.get(OpsService);
      const r9 = await ops.healAdLedger();
      console.log(
        '[ad-ledger-heal]',
        redactLogString(JSON.stringify(r9), 2000),
      );
    } catch (e) {
      console.error(
        '[ad-ledger-heal] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-10 heal (fix round 10, 2026-11-29): doctor slots 30 -> 60
  // min (D-DOC-1: the UI books doctor hours, the seed wrote 30-min
  // slots). Idempotent (later runs change 0). A failure here must
  // never fail the boot. (The phone-derived Vodafone Cash default
  // that used to run beside it was REMOVED in R35, D-48 — see
  // catalog.module.ts — a phone number is not proof of a wallet.)
  assertBootCurrent();
  if (runBootWork)
    try {
      const catalog = app.get(CatalogService);
      const doc = await catalog.healDoctorSlotMinutes();
      console.log(
        '[round10-heals]',
        redactLogString(JSON.stringify({ ...doc }), 2000),
      );
    } catch (e) {
      console.error(
        '[round10-heals] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // Round-14 heal (fix round 14, 2026-11-29): doctor follow-up
  // defaults (Ahmed notes 19/37) — pre-round-14 doctor resources
  // carry followUpCount/followUpPrices NULL; the heal fills 2 / [0, 50]
  // and never touches a doctor-set value. Idempotent; a failure here
  // must never fail the boot (the read/pricing paths default in memory).
  assertBootCurrent();
  if (runBootWork)
    try {
      const catalog = app.get(CatalogService);
      const r14 = await catalog.healDoctorFollowUpDefaults();
      console.log(
        '[round14-heals]',
        redactLogString(JSON.stringify(r14), 2000),
      );
    } catch (e) {
      console.error(
        '[round14-heals] heal failed:',
        redactLogString((e as Error).message),
      );
    }

  // D2 — boot work done (or skipped as non-leader): free the leader
  // lock before serving so the next boot wave can elect immediately.
  // A fatal seed/RLS throw above exits the process, which frees the
  // session lock with it; the platform restart retries as leader.
  // Reliability7 P2-6: if the boot lock was lost mid-heals, a
  // second leader may have run concurrently — refuse to serve
  // from a possibly half-healed boot in production; the platform
  // restart retries and heals are idempotent.
  if (!bootGate.isCurrent() && isProductionLike()) {
    await bootGate.release();
    throw new Error(
      '[boot-leader] lock lost during boot work — refusing to serve; restart retries as leader',
    );
  }
  await bootGate.release();
  // Release the synchronize lock last (held across pre-ORM +
  // synchronize DDL + heals; see NestFactory.create above). Lock
  // death during the window refuses to serve in every env: a
  // queued replica may have synchronized over this boot's heals.
  if (syncLock) {
    const syncLockCurrent = syncLock.isCurrent();
    await syncLock.release();
    if (!syncLockCurrent)
      throw new Error(
        '[synchronize-guard] lock lost during boot — refusing to serve from a possibly concurrently-synchronized schema; restart retries',
      );
  }
  // Phase6 Team D gauge providers for the gated /metrics endpoint
  // (OFF by default — registration alone exposes nothing). Counts
  // only, no ids/PII; each provider is defensive and collectGauges
  // time-boxes them, so a scrape can never break serving.
  try {
    const ds = app.get(DataSource);
    registerGaugeProvider('db_pool', () => {
      const pool = (
        ds.driver as unknown as {
          master?: {
            totalCount?: unknown;
            idleCount?: unknown;
            waitingCount?: unknown;
            options?: { max?: unknown };
          };
        }
      )?.master;
      if (!pool) return { total: null, idle: null, waiting: null, max: null };
      const num = (v: unknown) =>
        typeof v === 'number' && Number.isFinite(v) ? v : null;
      return {
        total: num(pool.totalCount),
        idle: num(pool.idleCount),
        waiting: num(pool.waitingCount),
        max: num(pool.options?.max),
      };
    });
    const realtime = app.get(RealtimeService);
    registerGaugeProvider('sse', () => {
      const c = realtime.capacitySnapshot();
      return {
        active_connections: c.activeConnections,
        max_connections: c.maxConnections,
        connected_users: c.connectedUsers,
        shed_total: c.shedTotal,
        evicted_total: c.evictedTotal,
        peak_connections: c.peakConnections,
        slow_consumer_closed_total: c.slowConsumerClosedTotal,
        dropped_total: c.droppedTotal,
        queued_events: c.queuedEvents,
      };
    });
    registerGaugeProvider('queue', async () => {
      const q = sharedQueue();
      if (!q?.metricsSnapshot) {
        return { enabled: 0, pending: null, running: null, dead_letters: null };
      }
      return { enabled: 1, ...(await q.metricsSnapshot()) };
    });
    const backupGauges = app.get(BackupService);
    registerGaugeProvider('backup', () => backupGauges.metricsSnapshot());
    // Reliability7 P2-2: scheduler/mail/push/whatsapp/watchdog/
    // unhandled-rejection last-success/failure ages + counters.
    for (const surface of [
      'scheduler',
      'mail',
      'push',
      'whatsapp',
      'watchdog',
      'unhandled_rejection',
    ] as const) {
      registerGaugeProvider(surface, () => ({
        ...opsMetricsSnapshot(surface),
        ...Object.fromEntries(
          Object.entries(opsLabelMetricsSnapshot(surface)).flatMap(
            ([label, snap]) =>
              Object.entries(snap).map(([k, v]) => [`${label}.${k}`, v]),
          ),
        ),
      }));
    }
  } catch (e) {
    console.error(
      '[observability] gauge registration failed:',
      redactLogString((e as Error).message),
    );
  }
  const server = await app.listen(port);
  // Audit-api-edge (LOW): explicit server timeouts instead of
  // Node defaults (slow-loris header trickle). requestTimeout
  // stays generous for slow mobile uploads on Egyptian networks.
  if (server) {
    server.headersTimeout = 30_000;
    server.requestTimeout = 120_000;
    server.keepAliveTimeout = 30_000;
  }
  console.log(`Diarb Negm API listening on http://localhost:${port}`);

  // Audit chain verification, async after listen (boot leader
  // only): /health answers immediately; until this completes the
  // recorded verdict is whatever the last run left, surfaced with
  // its age/stale flag in the admin backup list — degraded and
  // explicit, never a healthcheck crash-loop. Failure logs loudly
  // and the 6-hourly scheduler task retries.
  if (runBootWork) {
    console.log(
      '[audit-chain-verify] scheduled after listen (degraded until complete)',
    );
    void runAuditChainVerification(app.get(DataSource), new Date(), {
      forceFull: true,
    })
      .then((chainVerify) =>
        console.log(
          '[audit-chain-verify]',
          redactLogString(
            JSON.stringify({
              status: chainVerify.status,
              mode: chainVerify.mode,
              legacyRows: chainVerify.legacyRows,
              brokenAtSeq: chainVerify.brokenAtSeq,
            }),
            500,
          ),
        ),
      )
      .catch((e) =>
        console.error(
          '[audit-chain-verify] failed (verdict stale until next run):',
          redactLogString((e as Error).message),
        ),
      );
  }

  // R35 (P1-4/P1-5/S-D7/D-19) — the daily subscription job: grace
  // expiry, past-due suspension, due reminders, and any registered
  // daily tasks (e.g. the 24h unpaid-booking expiry). One boot run +
  // every 24h; a failure here must never fail the boot (the service
  // logs and the owner can trigger it from the panel instead).
  // R43 — the boot run never suspends (start() passes suspend:
  // false): a deploy/restart must not mass-suspend the storefront;
  // suspension happens only on a scheduled run (Cairo midnight, or
  // the bounded 1h post-boot catch-up — R4-D422) or the manual
  // owner trigger, after the reminder week the spec requires.
  // Scale-storage + final-security: SCHEDULER_ENABLED=false (also
  // 0/no/off, any case) makes this process an API-only replica (no
  // daily job / interval sweeps / nightly backup tick — no timers
  // are created at all; the API itself is unaffected). An
  // unrecognised value also fails closed (no scheduler) instead of
  // silently starting timers on a meant-to-be-API-only replica.
  // Exactly one instance should run the scheduler; the pg advisory
  // lock is the safety net when more than one does, and exclusive
  // tasks fail closed if that lock cannot be acquired. Default
  // (unset) on — single-instance unchanged. Manual owner triggers
  // remain callable on an API-only replica but go through the same
  // lock/atomic claims (see docs/scheduler-backup-recovery-checklist.md).
  // Adv3 P1-1/P2-4 independent backup watchdog: runs even on an
  // API-only replica (SCHEDULER_ENABLED=false) so a dead/absent
  // scheduler cannot silence the nightly-missing / chain-stale
  // alarm. Advisory-locked + deduped inside watchdogTick.
  {
    const watchdogSvc = app.get(BackupService);
    // Reliability7 P2-5/P1-6: no overlapping ticks, and timers are
    // cleared on shutdown signals instead of firing into closing
    // modules (Nest shutdown hooks own the rest of the drain).
    let watchdogRunning: Promise<unknown> | null = null;
    const runWatchdog = () => {
      if (watchdogRunning) return;
      watchdogRunning = watchdogSvc
        .watchdogTick()
        .catch(() => undefined)
        .finally(() => {
          watchdogRunning = null;
        });
    };
    const watchdogTimer = setInterval(runWatchdog, 15 * 60 * 1000);
    watchdogTimer.unref?.();
    const firstWatchdog = setTimeout(runWatchdog, 5 * 60 * 1000);
    firstWatchdog.unref?.();
    const stopWatchdog = () => {
      clearInterval(watchdogTimer);
      clearTimeout(firstWatchdog);
      // P2-3: an in-flight watchdog tick is awaited (bounded)
      // instead of being cut mid-alert on shutdown.
      if (watchdogRunning)
        void Promise.race([
          watchdogRunning,
          new Promise((r) => setTimeout(r, 5_000)),
        ]);
    };
    process.once('SIGTERM', stopWatchdog);
    process.once('SIGINT', stopWatchdog);
  }
  if (!schedulerEnabledFromEnv(process.env.SCHEDULER_ENABLED)) {
    setSchedulerLivenessState('disabled');
    console.log(
      `[daily-job] SCHEDULER_ENABLED=${process.env.SCHEDULER_ENABLED} — API-only replica, scheduler not started`,
    );
  } else
    try {
      const sched = app.get(SubscriptionSchedulerService);
      // MERGE (D-S8): the 24h unpaid-booking expiry rides the ONE daily
      // job — no second scheduler. Registered BEFORE start() so the boot
      // run already includes it. Idempotent; safe to run daily.
      const commerce = app.get(CommerceService);
      sched.registerDailyTask('expire-stale-bookings', (ctx) =>
        commerce.expireStaleAwaitingBookings(ctx),
      );
      // Coverage1 P2-11: recurring-expense reminders were manual-only;
      // the daily check rides the same timer (alert key dedupes).
      const financeSvc = app.get(FinanceService);
      sched.registerDailyTask('check-recurring-expense-reminders', (ctx) =>
        financeSvc.checkRecurringRemindersScheduled(ctx),
      );
      // R4-D422: نفس الإلغاء كمهمة فاصلة كل 15 دقيقة — مهلة الحجز
      // 24 ساعة مدة حقيقية لا يوم تقويمي، فالقلب الدائم والإشعار
      // يقعان خلال 15 دقيقة من انتهائها، لا 24-48 ساعة مع التيك
      // اليومي. المطالبة UPDATE واحدة فالتكرار آمن (لا إشعار ثانٍ)،
      // والتسجيل اليومي يفضل عشان تقرير المهمة اليومية كما كان.
      // Concurrent-safe: one atomic UPDATE claims each stale booking
      // (status flip + RETURNING); a concurrent runner claims nothing.
      sched.registerIntervalTask(
        'expire-stale-bookings-interval',
        (ctx) => commerce.expireStaleAwaitingBookings(ctx),
        15 * 60 * 1000,
        { exclusive: false },
      );
      // S4b — the 1-hour vendor reply deadline: the sweep escalates
      // every still-pending receipt older than an hour (owner
      // notification once per receipt + audit row). G2 (fix-s4-n1): it
      // used to ride the DAILY task, so the notification could land
      // ~24h late — it now runs as an INTERVAL task every
      // RECEIPT_ESCALATION_SWEEP_MINUTES (15 min default), i.e. well
      // inside the hour. The owner can also force it from POST
      // /payments/admin/escalate-stale-receipts.
      // Concurrent-safe: conditional UPDATE claims each receipt
      // (pending + escalationNotifiedAt IS NULL) before any notify.
      sched.registerIntervalTask(
        'escalate-stale-receipts',
        () => commerce.escalateStaleReceipts(),
        RECEIPT_ESCALATION_SWEEP_MINUTES * 60 * 1000,
        { exclusive: false },
      );
      // الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09): تذكير كل 6
      // ساعات للعميل والتاجر والمالك والموظفين الحاملين صلاحية إلغاء
      // الطلبات المتأخرة — يركب على المؤقّت نفسه كمهمة فاصلة؛ بلا
      // نظام جدولة جديد، والفحص نفسه idempotent (آخر تذكير لكل طلب).
      // EXCLUSIVE (default): sweepStaleOrders notifies before stamping
      // staleRemindedAt, so concurrent runs would duplicate reminders.
      sched.registerIntervalTask(
        'remind-stale-orders',
        (ctx) => commerce.sweepStaleOrders(new Date(), ctx),
        6 * 60 * 60 * 1000,
        { timeoutMs: 60 * 60 * 1000 },
      );
      // Gap-ops E: past-confirmed bookings — remind vendor 2h after
      // the appointment, escalate to owner at 72h, auto-complete at
      // 7d (CAS from 'confirmed' only; no-show is vendor-marked,
      // never auto). Concurrent-safe: stamp/status CAS claims.
      sched.registerIntervalTask(
        'sweep-past-confirmed-bookings',
        () => commerce.sweepPastConfirmedBookings(),
        60 * 60 * 1000,
        { exclusive: false },
      );
      // Gap-ops E: expired waitlist priority offers escalate to the
      // next waitlisted patient (2h offer window, 15-min sweep).
      // Concurrent-safe: per-booking locked claim.
      // تذكير قبل الموعد 24 ساعة (P2-1) + إنهاء انتظار فائت:
      // ختم CAS مرة واحدة، كل 15 دقيقة على نفس المجدول.
      sched.registerIntervalTask(
        'remind-upcoming-bookings',
        () => commerce.remindUpcomingBookings(),
        15 * 60 * 1000,
        { exclusive: false },
      );
      sched.registerIntervalTask(
        'escalate-waitlist-offers',
        () => commerce.escalateExpiredWaitlistOffers(),
        15 * 60 * 1000,
        { exclusive: false },
      );
      // Gap ops G (2026-12-17): pending items with no escalation —
      // vendor join / free ad / ticket / team invitation / overdue
      // task — remind the actor who can move them, exactly once per
      // pending episode. Every 6h on the same timer; thresholds are
      // 24-72h so 6h cadence lands well inside them.
      // Concurrent-safe: CAS claim (still-pending +
      // pendingEscalatedAt IS NULL) before any notify, per row.
      const opsSvc = app.get(OpsService);
      sched.registerIntervalTask(
        'escalate-pending-ops',
        () => opsSvc.escalatePendingOps(),
        6 * 60 * 60 * 1000,
        { exclusive: false },
      );
      // الطلب الدوري المتكرر (شريحة 6 — feat-bf-recurring-order): توليد
      // مسودات «بانتظار التأكيد» + إنهاء المنتهية (12 ساعة) يركب على
      // المؤقّت نفسه كمهمة فاصلة كل 15 دقيقة — لا نظام جدولة جديد، ولا
      // طلب ولا خصم هنا أبدًا (المسودة + إشعار فقط؛ التنفيذ بتأكيد
      // العميل الصريح في كل مرة).
      const recurring = app.get(RecurringService);
      // EXCLUSIVE (default): check-then-create draft + advance nextRunAt
      // is not atomic; concurrent runs could duplicate drafts/notices.
      sched.registerIntervalTask(
        'generate-recurring-drafts',
        (ctx) => recurring.sweep(new Date(), ctx),
        15 * 60 * 1000,
      );
      // النسخة الاحتياطية الليلية (أحمد 2026-12-11): فحص كل دقيقة
      // بتوقيت القاهرة على المؤقّت نفسه — ذاتي التعويض، ومغلق تمامًا
      // حتى PLATFORM_BACKUP_ENABLED=true بعد بوابات RLS. أول تشغيل
      // عند الإقلاع يحصد أي صف running عالق من انهيار سابق.
      const backupSvc = app.get(BackupService);
      // EXCLUSIVE (default): although create() itself is fenced by the
      // one-running/nightly-date unique indexes + lease, the tick also
      // reaps, alerts and applies retention — one runner only, and a
      // lock outage (i.e. DB trouble) must not start a backup unlocked.
      // Gap-ops H: a real backup is legitimately long — 2h per-task
      // timeout instead of the 30m global default.
      sched.registerIntervalTask(
        'platform-backup-nightly',
        (ctx) => backupSvc.nightlyTick(new Date(), ctx),
        60 * 1000,
        { timeoutMs: 2 * 60 * 60 * 1000 },
      );
      // Audit chain verification every 6h (incremental; full
      // weekly inside runAuditChainVerification). EXCLUSIVE: one
      // verifier writes the verdict/anchor.
      sched.registerIntervalTask(
        'audit-chain-verify',
        (ctx) =>
          runAuditChainVerification(app.get(DataSource), new Date(), { ctx }),
        6 * 60 * 60 * 1000,
        { timeoutMs: 60 * 60 * 1000 },
      );
      // Audit-arch2: otp_codes retention — expired codes (>7d) are
      // deleted every 6h on the same timer; no new scheduler.
      const authSvc = app.get(AuthService);
      // Concurrent-safe: a single DELETE of rows expired >7d; concurrent
      // runs delete disjoint/already-gone rows, no notifications.
      sched.registerIntervalTask(
        'prune-expired-otps',
        () => authSvc.pruneExpiredOtps(),
        6 * 60 * 60 * 1000,
        { exclusive: false },
      );
      sched.registerIntervalTask(
        'prune-expired-sessions',
        () => authSvc.pruneExpiredSessions(),
        6 * 60 * 60 * 1000,
        { exclusive: false },
      );
      // Auth-extra P1-1: phone claims past their objection period
      // finalise on the same 6h timer (conditional updates make
      // concurrent runs safe).
      sched.registerIntervalTask(
        'finalize-phone-claims',
        () => authSvc.finalizeExpiredPhoneClaims(),
        6 * 60 * 60 * 1000,
        { exclusive: false },
      );
      // Coverage-mail P2-14: finance reminders (receivables /
      // recurring / budget) were manual-button only — run them on
      // the same timer every 6h. EXCLUSIVE (default): checks are
      // idempotent by unique alert rows, one runner is enough.
      const financeSvc2 = app.get(FinanceService);
      sched.registerIntervalTask(
        'finance-reminder-checks',
        (ctx) => financeSvc2.runScheduledFinanceChecks(ctx),
        6 * 60 * 60 * 1000,
      );
      sched.start();
      setSchedulerLivenessState('running');
      console.log(
        '[daily-job] subscription scheduler started (boot run + Cairo-midnight ticks)',
      );
    } catch (e) {
      setSchedulerLivenessState('failed');
      console.error(
        '[daily-job] scheduler failed to start:',
        redactLogString((e as Error).message),
      );
      // Hassan batch 2: an enabled scheduler that failed to start
      // is fatal in production (no nightly backup / expiry sweeps
      // behind a healthy-looking API); the platform restart
      // retries. Explicit SCHEDULER_ENABLED=false (API-only
      // replica) never reaches this catch. Local dev logs on.
      if (isProductionLike()) throw e;
    }
}
bootstrap().catch((e) => {
  // Audit-arch: a boot failure (seed/config/DB) must exit non-zero
  // so the platform restarts/alerts — an unhandled rejection left a
  // zombie process that never listened and never died.
  console.error(
    '[bootstrap] fatal:',
    redactLogString(
      e instanceof Error ? (e.stack ?? e.message) : String(e),
      4000,
    ),
  );
  process.exit(1);
});
