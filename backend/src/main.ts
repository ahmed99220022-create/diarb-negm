import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { DataSource } from 'typeorm';
import { seed, applyOwnerPassword } from './seed';
import { PeopleService } from './people/people.module';
import { AdminService } from './admin/admin.module';
import { CatalogService } from './catalog/catalog.module';
import { JobsService } from './jobs/jobs.module';
import { OpsService } from './ops/ops.module';
import { LoggingExceptionFilter } from './http-exception-filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // CORS open for local development (frontend team runs on other ports).
  // In production, restrict `origin` to the app/admin domains.
  app.enableCors({ origin: true, credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  // Fix round 8, D5 — log every 5xx with method + URL + stack (the
  // intermittent «تعذّر الاتصال بالخادم» left no trace before this).
  app.useGlobalFilters(new LoggingExceptionFilter());
  // Fix round 8, D5 — an unhandled rejection used to kill the process
  // silently (or leave a half-dead event loop); log it with its stack so
  // Railway logs show the cause instead of a bare restart.
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err?.stack ?? err);
  });
  const port = Number(process.env.PORT ?? 3000);

  // Demo seed on first boot (empty users table only). Disable with SEED=false.
  if (process.env.SEED !== 'false') {
    try {
      const ds = app.get(DataSource);
      const result = await seed(ds);
      console.log('[seed]', JSON.stringify(result));
    } catch (e) {
      console.error('[seed] failed:', (e as Error).message);
    }
  }

  // Owner password upsert (Ahmed 2026-11-27): applies OWNER_PASSWORD to the
  // existing owner account on every boot when the env var is set — no DB
  // reset needed. Runs even when SEED=false. No-op when unset.
  try {
    const ds = app.get(DataSource);
    const r = await applyOwnerPassword(ds);
    if (r.applied) console.log('[owner-password] applied to owner account');
  } catch (e) {
    console.error('[owner-password] failed:', (e as Error).message);
  }

  // Subscription truth heal (fix round 4, G1): materialise missing
  // category-tier terms for approved vendors that have none (the seed
  // never created subscription rows, so the live subscribers tab had
  // nothing to derive from), then rebuild any pre-ledger payment
  // history. Both are idempotent and also run lazily on every
  // subscribers/dues read — boot is the first line, not the only one.
  // A failure here must never fail the boot.
  try {
    const people = app.get(PeopleService);
    const terms = await people.ensureSubscriptionTerms();
    const backfill = await people.backfillSubscriptionPayments();
    console.log('[subscriptions]', JSON.stringify({ ...terms, ...backfill }));
  } catch (e) {
    console.error('[subscriptions] heal failed:', (e as Error).message);
  }

  // Roles heal (fix round 5): the `vendor_receptionist` role was added
  // to the seed after the live DB was first seeded, and the seed never
  // re-runs on a non-empty DB — so the live roles table has no such
  // row. The heal creates it (only when missing); it also runs lazily
  // on every GET /admin/roles. A failure here must never fail the boot.
  try {
    const admin = app.get(AdminService);
    const r = await admin.ensureVendorReceptionistRole();
    console.log('[roles]', JSON.stringify(r));
  } catch (e) {
    console.error('[roles] heal failed:', (e as Error).message);
  }

  // Orphan subscription heal (fix round 6, I1(c)): subscription rows and
  // ledger payment rows whose vendor is gone — the round-5 test business
  // («مطعم اختبار ر5») left an orphan subscription behind, and vendor
  // deletes before this round never cascaded ledger payments at all.
  // Idempotent; also runs lazily on every subscribers/dues read.
  // A failure here must never fail the boot.
  try {
    const people = app.get(PeopleService);
    const cleaned = await people.cleanupOrphanSubscriptions();
    console.log('[orphan-subscriptions]', JSON.stringify(cleaned));
  } catch (e) {
    console.error('[orphan-subscriptions] heal failed:', (e as Error).message);
  }

  // Round-8c user-names heal (2026-11-28): strip «تجريبي» from seed
  // user display names («مستخدم تجريبي», «مسؤول توصيل تجريبي»,
  // «صاحب نشاط تجريبي 2/3/4») — they render in the owner panel
  // (directory, delete dialogs). Idempotent (second run changes 0);
  // also runs lazily on every subscribers/dues read. A failure here
  // must never fail the boot.
  try {
    const people = app.get(PeopleService);
    const r8c = await people.cleanTrialUserNames();
    console.log('[round8c-user-names]', JSON.stringify(r8c));
  } catch (e) {
    console.error('[round8c-user-names] heal failed:', (e as Error).message);
  }

  // Round-8 catalog heal (fix round 8, 2026-11-28): hall total 3000 ->
  // 10000 (deposit stays 3000), doctor fees/hours, doctor-vendor
  // description/hours fill, and the 54 ported products (drugs, shop,
  // vehicles, maintenance, courses, home services). Idempotent and
  // guarded (only applies when the old value is still present); also
  // runs lazily via GET /jobs (jobs) — the product insert has no lazy
  // path, boot is its line. A failure here must never fail the boot.
  try {
    const catalog = app.get(CatalogService);
    const r8 = await catalog.healRound8Catalog();
    console.log('[round8-catalog]', JSON.stringify(r8));
  } catch (e) {
    console.error('[round8-catalog] heal failed:', (e as Error).message);
  }

  // Round-8b trial-wording heal (2026-11-28): strip user-visible
  // «تجريبي» wording + invented «التقييم: X/5» ratings from live
  // product/vendor nameAr/description. Idempotent (second run changes
  // 0); also runs first inside healRound8Catalog so the product-insert
  // loop never duplicates a renamed row. A failure here must never
  // fail the boot.
  try {
    const catalog = app.get(CatalogService);
    const r8b = await catalog.cleanTrialWording();
    console.log('[round8b-trial-wording]', JSON.stringify(r8b));
  } catch (e) {
    console.error('[round8b-trial-wording] heal failed:', (e as Error).message);
  }

  // Round-8 jobs heal: seed the 4 frontend JOBS_SEED jobs when the jobs
  // table is empty. Idempotent; also runs lazily on every GET /jobs.
  try {
    const jobs = app.get(JobsService);
    const r8j = await jobs.healJobsSeed();
    console.log('[round8-jobs]', JSON.stringify(r8j));
  } catch (e) {
    console.error('[round8-jobs] heal failed:', (e as Error).message);
  }

  // Round-9 ad-ledger heal (fix round 9, N7): orphan ad_payments rows
  // (campaign deleted under round 7's "survives deletion" policy) are
  // swept, keeping only the earliest one — the genuine round-6 H6-chain
  // receipt (150 EGP). Live ledger goes from 300 / 2 to the correct
  // 150 / 1. Idempotent (later runs delete nothing); also runs lazily
  // at the top of GET /ads/report. A failure here must never fail the
  // boot.
  try {
    const ops = app.get(OpsService);
    const r9 = await ops.healAdLedger();
    console.log('[ad-ledger-heal]', JSON.stringify(r9));
  } catch (e) {
    console.error('[ad-ledger-heal] heal failed:', (e as Error).message);
  }

  await app.listen(port);
  console.log(`Diarb Negm API listening on http://localhost:${port}`);
}
bootstrap();
