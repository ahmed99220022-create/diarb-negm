// Diarb Negm backend — AppModule.
// ORM choice: TypeORM (documented in README § "Tech decisions").
// synchronize: true is DEV ONLY — in production use migrations.
import { Module, Controller, Get } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ALL_ENTITIES } from './entities';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { CommerceModule } from './commerce/commerce.module';
import { PeopleModule } from './people/people.module';
import { AdminModule } from './admin/admin.module';
import { OpsModule } from './ops/ops.module';
import { ReportsModule } from './reports/reports.module';
import { JobsModule } from './jobs/jobs.module';
import { ServiceRequestsModule } from './service-requests/service-requests.module';
import { BannersModule } from './banners/banners.module';
import { SettlementsModule } from './settlements/settlements.module';
import { ReviewsModule } from './reviews/reviews.module';
import { PushModule } from './push/push.module';
import { UploadsModule } from './uploads/uploads.module';
@Controller()
export class HealthController {
  @Get('health')
  health() {
    return { status: 'ok', app: 'diarb-negm-backend', version: '0.1.0', db: 'postgresql' };
  }
  @Get()
  root() {
    return {
      app: 'Diarb Negm API | ديرب نجم',
      docs: 'See API.md in the backend folder',
      health: '/health',
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      // Hosted Postgres (e.g. Supabase): set DATABASE_URL (full URI, SSL on).
      // Local dev: DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME as before.
      ...(process.env.DATABASE_URL
        ? {
            url: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false },
          }
        : {
            host: process.env.DB_HOST ?? 'localhost',
            port: Number(process.env.DB_PORT ?? 5432),
            username: process.env.DB_USER ?? 'diarbnegm',
            password: process.env.DB_PASSWORD ?? 'diarbnegm_dev',
            database: process.env.DB_NAME ?? 'diarbnegm',
          }),
      entities: ALL_ENTITIES,
      synchronize: process.env.DB_SYNCHRONIZE !== 'false', // dev only; production: migrations
      // Fix round 6, I8 — the Supabase pooler round-trip dominates every
      // heavy read, so the API keeps a larger pool (default pg max is 10:
      // parallel boot fetches queued behind one 25 s subscribers call).
      // Session pooler, one Railway instance — 20 is well within limits.
      // Fix round 8, D5 — the pool had NO timeouts at all: a stalled
      // pooler connection could hold a request (and a pool slot) FOREVER
      // — Nest has no default request timeout, so a slow/hung query
      // surfaced as an intermittent «تعذّر الاتصال بالخادم» once enough
      // slots were stuck. connectionTimeoutMillis fails a checkout after
      // 5 s instead of queueing forever; statement_timeout kills any
      // single query past 30 s (no legitimate query here runs that long
      // after the round-6 batching); idleTimeoutMillis recycles idle
      // connections so a dead pooler socket cannot linger.
      // Fix round 10 (board D-01) — the round-6 comment above was
      // WRONG: 20 is NOT within limits. The Supabase shared pooler in
      // SESSION mode (port 5432, the URL this app uses) caps clients
      // at pool_size = 15 on the free tier — the 16th client connection
      // is refused outright (FATAL EMAXCONNSESSION). Measured live
      // 2026-11-29: 20 parallel GET /subscriptions/vendor/:id ->
      // exactly 15x200 + 5x500. max is now 10 — safely under the 15
      // ceiling with headroom for the pooler's own use — and the
      // per-vendor stampede itself is fixed at the source by the new
      // batched GET /subscriptions/batch (one call, one connection).
      // Do NOT raise this number without raising the pooler's
      // pool_size first (Supabase dashboard -> Database -> Pooler).
      extra: {
        max: 10,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 30000,
        statement_timeout: 30000,
      },
      // Fix round 6 — DB_LOGGING=true logs every SQL statement (query
      // counting / slow-endpoint diagnosis). Off by default; never on live.
      logging: process.env.DB_LOGGING === 'true' ? ['query', 'error'] : false,
    }),
    AuthModule,
    CatalogModule,
    CommerceModule,
    PeopleModule,
    AdminModule,
    OpsModule,
    ReportsModule,
    JobsModule,
    ServiceRequestsModule,
    BannersModule,
    SettlementsModule,
    ReviewsModule,
    PushModule,
    UploadsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
