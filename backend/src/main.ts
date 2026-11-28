import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { DataSource } from 'typeorm';
import { seed, applyOwnerPassword } from './seed';
import { PeopleService } from './people/people.module';
import { AdminService } from './admin/admin.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // CORS open for local development (frontend team runs on other ports).
  // In production, restrict `origin` to the app/admin domains.
  app.enableCors({ origin: true, credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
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

  await app.listen(port);
  console.log(`Diarb Negm API listening on http://localhost:${port}`);
}
bootstrap();
