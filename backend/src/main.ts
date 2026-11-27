import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { DataSource } from 'typeorm';
import { seed, applyOwnerPassword } from './seed';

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

  await app.listen(port);
  console.log(`Diarb Negm API listening on http://localhost:${port}`);
}
bootstrap();
