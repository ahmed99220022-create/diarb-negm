#!/usr/bin/env node
/** Schema-drift gate (ultimate-db-hardening).
 *
 *  Prints every DDL statement TypeORM synchronize WOULD run against
 *  the target database, without running any of it. Exit 0 = schema
 *  already matches entity metadata (safe to boot with
 *  DB_SYNCHRONIZE=false); exit 1 = drift, each statement listed is a
 *  migration that must be written/applied first; exit 2 = could not
 *  check (connection/config).
 *
 *  Usage (after `npm run build`):
 *    DATABASE_URL=postgres://... node tools/schema-drift.js
 *    DB_HOST=127.0.0.1 DB_PORT=5499 DB_USER=diarbnegm DB_NAME=mydb \
 *      node tools/schema-drift.js
 *
 *  This is the pre-deploy gate for the synchronize-off workflow:
 *  run migrations, run this, deploy only on exit 0. It never writes.
 *  Statements that merely DROP hardening/SQL-only objects synchronize
 *  does not know about (FK_dbh_/CK_dbh_/CK_cov_ constraints, quantity-type
 *  checks, the platform-backup chunk FK from platform-backup.sql /
 *  BackupService.ensureSchema, named SQL-only indexes) are reported
 *  as EXPECTED, not drift — they are the proof hardening is present.
 *  The same applies to the 6 deprecated estate-listing-fee columns
 *  kept on ad_campaigns by archive-estate-listing-fee.sql: their
 *  physical drop is gated behind separate explicit approval
 *  (migrations/manual/run-gated-estate-drop.sh), so synchronize
 *  wanting to drop exactly those named columns is expected
 *  deprecation, not drift. Any other column drop still fails.
 *  Anything else
 *  (missing table/column/index, type change, unknown drop) fails. */
'use strict';
const path = require('path');

async function main() {
  let DataSource, ALL_ENTITIES;
  try {
    ({ DataSource } = require('typeorm'));
    ({ ALL_ENTITIES } = require(
      path.join(__dirname, '..', 'dist', 'entities.js'),
    ));
  } catch (e) {
    console.error(
      '[schema-drift] cannot load typeorm/dist — run `npm run build` first:',
      e.message,
    );
    process.exit(2);
  }
  const ds = new DataSource({
    type: 'postgres',
    ...(process.env.DATABASE_URL
      ? {
          url: process.env.DATABASE_URL,
          // TLS verification never disabled for a remote DB; set
          // DATABASE_SSL_CA (PEM) for a private-CA provider.
          ...(/@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(
            process.env.DATABASE_URL,
          )
            ? {}
            : {
                ssl: {
                  rejectUnauthorized: true,
                  ...(process.env.DATABASE_SSL_CA
                    ? { ca: process.env.DATABASE_SSL_CA.replace(/\\n/g, '\n') }
                    : {}),
                },
              }),
        }
      : {
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'diarbnegm',
          password: process.env.DB_PASSWORD ?? 'diarbnegm_dev',
          database: process.env.DB_NAME ?? 'diarbnegm',
        }),
    entities: ALL_ENTITIES,
    synchronize: false,
    logging: false,
  });
  try {
    await ds.initialize();
    const sql = await ds.driver.createSchemaBuilder().log();
    const queries = sql.upQueries.map((q) => q.query);
    // Narrow allowlist: only SQL-owned hardening objects synchronize
    // genuinely does not model. The fresh-table names that used to be
    // hidden here (IDX_vendor_team_invitations_*, idx_commission_*,
    // IDX_recurring_*, IDX_platform_backups_*) are declared in
    // entities.ts since blocker-drift, so dropping them IS drift.
    const EXPECTED_DROP =
      /DROP CONSTRAINT "(FK_dbh_|CK_dbh_|CK_cov_)|DROP CONSTRAINT "(products|order_items)_quantity_type_check"|DROP CONSTRAINT "FK_platform_backup_chunks_backup"|DROP INDEX "public"\."(UQ_settlements_vendor_period|UQ_couriers_user_id|UQ_users_email_lower|UQ_team_invitations_pending|UQ_platform_backups_)/;
    // Gated estate-fee deprecation: exactly these 6 kept columns on
    // ad_campaigns, one DROP COLUMN statement each, nothing else.
    const EXPECTED_ESTATE_DROP =
      /^ALTER TABLE "ad_campaigns" DROP COLUMN "(listingFee|receiptMethod|receiptAmount|receiptStatus|receiptSubmittedAt|receiptConfirmedAt)"$/;
    const expected = queries.filter(
      (q) => EXPECTED_DROP.test(q) || EXPECTED_ESTATE_DROP.test(q.trim()),
    );
    const drift = queries.filter(
      (q) => !EXPECTED_DROP.test(q) && !EXPECTED_ESTATE_DROP.test(q.trim()),
    );
    if (expected.length) {
      console.log(
        `[schema-drift] ${expected.length} expected hardening object(s) present (synchronize would drop them; migrations own them)`,
      );
    }
    if (drift.length === 0) {
      console.log(
        '[schema-drift] OK: database schema matches entity metadata (0 drift statements)',
      );
      process.exitCode = 0;
    } else {
      console.error(
        `[schema-drift] DRIFT: synchronize would run ${drift.length} statement(s):`,
      );
      for (const q of drift) console.error('  ' + q);
      console.error(
        '[schema-drift] Write/apply a migration for each, then re-run. Do not deploy synchronize-off over drift.',
      );
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('[schema-drift] check failed:', e.message);
    process.exitCode = 2;
  } finally {
    await ds.destroy().catch(() => undefined);
  }
}

main();
