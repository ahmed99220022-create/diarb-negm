// Diarb Negm backend — AppModule.
// ORM choice: TypeORM (documented in README § "Tech decisions").
// synchronize is DEV ONLY — production schema is owned by
// backend/migrations/run-all.sh (see src/db-config.ts: production-like
// envs default synchronize OFF and need a double opt-in to re-enable).
import {
  Module,
  Controller,
  Get,
  Optional,
  Inject,
  ServiceUnavailableException,
  NotFoundException,
  Headers,
  Header,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ALL_ENTITIES } from './entities';
import { ContentI18nSubscriber } from './content-i18n.subscriber';
import { resolveSynchronize, resolveDbSsl } from './db-config';
import { isProductionLike } from './prod-env';
import { parseOpsBool } from './env-bool';
import { AuthModule } from './auth/auth.module';
import { CatalogModule } from './catalog/catalog.module';
import { CommerceModule } from './commerce/commerce.module';
import { PeopleModule } from './people/people.module';
import { AdminModule } from './admin/admin.module';
import { OpsModule } from './ops/ops.module';
import { ReportsModule } from './reports/reports.module';
import { JobsModule } from './jobs/jobs.module';
import { CouponsModule } from './coupons/coupons.module';
import { ServiceRequestsModule } from './service-requests/service-requests.module';
import { BannersModule } from './banners/banners.module';
import { SettlementsModule } from './settlements/settlements.module';
import { ReviewsModule } from './reviews/reviews.module';
import { TryAlsoModule } from './try-also';
import { PushModule } from './push/push.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { CardGatewayModule } from './card-gateway/card-gateway.module';
import { FavoritesModule } from './favorites/favorites.module';
import { StockWatchModule } from './stock-watch/stock-watch.module';
import { UploadsModule } from './uploads/uploads.module';
import { FinanceModule } from './finance/finance.module';
import { HostingModule } from './hosting/hosting.module';
import { ExpansionCenterModule } from './expansion-center/expansion-center.module';
import { RecurringModule } from './recurring/recurring.module';
import { BackupModule } from './backup/backup.module';
import { OwnerOptionsModule } from './owner-options.module';
import { ActionRegistryModule } from './action-registry/action-registry.module';
import { resolveDbPoolConfig } from './scale/scale-config';
import {
  getBootLeaderState,
  sanitizeBoundedInt,
  schedulerLivenessSnapshot,
} from './reliability';
import {
  collectGauges,
  metricsAccessAllowed,
  observabilitySnapshot,
  renderPrometheusMetrics,
  redactLogString,
} from './observability';

// Global-scale: PgBouncer-ready pool (defaults = e3d8303 values).
// (observabilitySnapshot import dropped by final-gate-observability:
// counters are exposed via HostingService, not public /health.)
const dbPool = resolveDbPoolConfig();
for (const w of dbPool.warnings)
  console.warn(`[db-pool] ${redactLogString(w)}`);
// D1: one visible budget line every boot — the check used to be
// silent unless DB_POOL_CEILING+DB_REPLICAS were both set by hand,
// so default max=10/replica vs the Supabase session-pooler ceiling
// of 15 only surfaced as refused connections at the 2nd replica.
// No URL/secret here, only counts (see scale/scale-config.ts).
{
  const b = dbPool.budget;
  console.log(
    `[db-pool] budget: replicas(${b.replicas}${b.replicasAssumed ? ' assumed — set DB_REPLICAS if >1' : ''}) ` +
      `x max(${dbPool.max}) + boot reserve(${b.bootReserve}) + raw-client reserve(${b.rawClientReserve}), scheduler-lock bound(${b.schedulerLockReserve}/replica inside pool unless dedicated lock URL) ` +
      `= ${b.total}` +
      (b.ceiling > 0
        ? ` / ceiling(${b.ceiling}, ${b.ceilingSource}), headroom ${b.headroom}`
        : ' / ceiling unknown (set DB_POOL_CEILING to enable the check)'),
  );
}
/** R56-F2b: identify the running build in /health. Railway injects
 *  RAILWAY_GIT_COMMIT_SHA on GitHub-triggered deploys and always
 *  RAILWAY_DEPLOYMENT_ID (docs.railway.com/variables/reference);
 *  without these, live /health answers a static "0.1.0" and no probe
 *  can tell which code — or which env-var generation — a deployment is
 *  actually running. That was the blind spot in the R56 Defect-2
 *  re-check: the key was corrected and redeployed, yet nothing in any
 *  response could confirm the new deployment was serving. The commit is
 *  truncated to 12 chars; no secret is ever exposed here. */
export function healthBuildInfo(): {
  commit: string;
  branch?: string;
  deployment?: string;
  environment?: string;
} {
  const sha =
    process.env.RAILWAY_GIT_COMMIT_SHA ??
    process.env.BUILD_COMMIT_SHA ??
    process.env.GIT_COMMIT_SHA ??
    '';
  const info: {
    commit: string;
    branch?: string;
    deployment?: string;
    environment?: string;
  } = { commit: sha ? sha.slice(0, 12) : 'unknown' };
  if (process.env.RAILWAY_GIT_BRANCH)
    info.branch = process.env.RAILWAY_GIT_BRANCH;
  if (process.env.RAILWAY_DEPLOYMENT_ID)
    info.deployment = process.env.RAILWAY_DEPLOYMENT_ID;
  if (process.env.RAILWAY_ENVIRONMENT_NAME)
    info.environment = process.env.RAILWAY_ENVIRONMENT_NAME;
  return info;
}

@Controller()
export class HealthController {
  constructor(@Optional() @Inject(DataSource) private ds?: DataSource) {}
  @Get('health')
  health() {
    // Team Q: minimal public disclosure — liveness + short commit
    // only (no version/db/branch/deployment/uptime/memory/counters).
    // Adv3 P1-1: scheduler state is included so an external uptime
    // monitor can keyword-alert when NO replica runs the scheduler
    // (nightly backup/sweeps dead behind a green health). A typo
    // value reports 'invalid' (prod boot gate refuses it anyway);
    // explicit false = API-only replica, status stays ok.
    const sched = parseOpsBool(process.env.SCHEDULER_ENABLED);
    const envScheduler =
      sched.state === 'invalid'
        ? 'invalid'
        : sched.state === 'value' && !sched.value
          ? 'disabled'
          : 'enabled';
    // Reliability8 P2-1: report scheduler LIVENESS, not env
    // intent — failed start and zombie timers (no successful
    // task within the stale bound) are degraded, and the age of
    // the last successful task is probe-visible. Explicit
    // disabled (API-only replica) stays ok; the uptime keyword
    // check is what alerts when NO replica reports enabled.
    const live = schedulerLivenessSnapshot();
    const staleAfterSec = sanitizeBoundedInt(
      process.env.SCHEDULER_STALE_SECONDS,
      7200,
      86_400,
    );
    let scheduler: string = envScheduler;
    if (envScheduler === 'enabled') {
      if (live.state === 'failed') scheduler = 'failed';
      else if (live.state === 'running') {
        const age = live.lastTaskSuccessAgeSeconds;
        const skipAge = live.lastTaskSkipAgeSeconds;
        // Stale = timers dead or every task failing: no success
        // AND no lock-held skip (a non-leader replica skips while
        // the leader runs — that is alive, not stale).
        scheduler =
          live.stateAgeSeconds > staleAfterSec &&
          (age === null || age > staleAfterSec) &&
          (skipAge === null || skipAge > staleAfterSec)
            ? 'stale'
            : 'enabled';
      } else scheduler = 'starting';
    }
    return {
      status:
        scheduler === 'invalid' ||
        scheduler === 'failed' ||
        scheduler === 'stale'
          ? 'degraded'
          : 'ok',
      commit: healthBuildInfo().commit,
      scheduler,
      schedulerLastSuccessAgeSeconds: live.lastTaskSuccessAgeSeconds,
      boot: getBootLeaderState(),
    };
  }
  /** Audit-arch: readiness probe. /health is liveness only — it
   *  answered ok even with the DB unreachable, so no probe could
   *  tell a serving instance from a zombie. /health/ready pings
   *  the DB (2s budget) and 503s when it cannot. Point platform
   *  readiness/health checks here only if a DB outage should
   *  restart the instance; liveness stays /health. */
  // Capacity P2-7: readiness polls share ONE in-flight ping and a
  // 5s verdict cache — a poll storm during a DB outage used to stack
  // a hung SELECT 1 per poll on the 10-connection pool (Promise.race
  // answered 503 but the query kept its connection).
  private readyInFlight: Promise<boolean> | null = null;
  private readyVerdict: { ok: boolean; at: number } | null = null;

  /** DB ping with a DB-side statement timeout (P2-1): the old
   *  Promise.race answered 503 at 2s but the query kept its pool
   *  connection until the 30s statement_timeout, and a fresh ping
   *  stacked every 5s verdict expiry (~6 of 10 connections held by
   *  health checks during a DB outage). SET LOCAL inside a
   *  transaction bounds the ping itself at 2s server-side. */
  private async pingDb(): Promise<boolean> {
    const ds = this.ds as DataSource & {
      createQueryRunner?: DataSource['createQueryRunner'];
    };
    // P2-9: the ping itself is time-bounded, connect included.
    // The old shape bounded only the statement (after connect/
    // BEGIN), so a connect() hanging on an exhausted pool left
    // readyInFlight pending forever: callers got 503 by race but
    // the verdict never refreshed, even after recovery. Now the
    // ping resolves false at the bound, readyInFlight clears, and
    // the next probe after the negative-verdict TTL re-pings. The
    // abandoned work still releases its runner when it settles.
    const bounded = (work: Promise<boolean>): Promise<boolean> =>
      Promise.race([
        work,
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 4000);
          timer.unref?.();
        }),
      ]);
    if (typeof ds.createQueryRunner !== 'function') {
      return bounded(
        (async () => {
          try {
            await ds.query('SELECT 1');
            return true;
          } catch {
            return false;
          }
        })(),
      );
    }
    const runner = ds.createQueryRunner();
    return bounded(
      (async () => {
        try {
          await runner.connect();
          await runner.query('BEGIN');
          await runner.query("SET LOCAL statement_timeout = '2000ms'");
          await runner.query('SELECT 1');
          await runner.query('COMMIT');
          return true;
        } catch {
          await runner.query('ROLLBACK').catch(() => undefined);
          return false;
        } finally {
          await runner.release().catch(() => undefined);
        }
      })(),
    );
  }

  @Get('health/ready')
  async ready() {
    if (!this.ds)
      throw new ServiceUnavailableException('قاعدة البيانات غير متاحة');
    const now = Date.now();
    // Negative verdicts cache longer (15s) so an outage does not
    // re-ping at full cadence; positive stays 5s.
    const ttl = this.readyVerdict?.ok ? 5000 : 15_000;
    if (this.readyVerdict && now - this.readyVerdict.at < ttl) {
      if (!this.readyVerdict.ok)
        throw new ServiceUnavailableException('قاعدة البيانات غير متاحة');
    } else {
      if (!this.readyInFlight) {
        const ping: Promise<boolean> = this.pingDb().then((ok) => {
          this.readyVerdict = { ok, at: Date.now() };
          if (this.readyInFlight === ping) this.readyInFlight = null;
          return ok;
        });
        this.readyInFlight = ping;
      }
      // Backstop race for the CALLER only: readyInFlight is NOT
      // cleared on race timeout, so later probes share the same
      // ping instead of stacking new ones on the pool. P2-9: the
      // ping itself is bounded (pingDb), so this sharing cannot
      // wedge forever on a hanging connect.
      const ok = await Promise.race([
        this.readyInFlight,
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 2500);
          timer.unref?.();
        }),
      ]);
      if (!ok)
        throw new ServiceUnavailableException('قاعدة البيانات غير متاحة');
    }
    return {
      status: 'ready',
      db: 'ok',
      commit: healthBuildInfo().commit,
      scheduler: this.health().scheduler,
      boot: getBootLeaderState(),
    };
  }
  /** Phase6 Team D: Prometheus exposition, OFF by default.
   *  OBSERVABILITY_METRICS_ENABLED must be on AND the scraper must
   *  present OBSERVABILITY_METRICS_TOKEN (>=32 chars) in the
   *  x-metrics-token header; every other case is a plain 404 so the
   *  endpoint is indistinguishable from absent. Public /health
   *  stays minimal; owner counters stay in the hosting panel. */
  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async metrics(@Headers('x-metrics-token') token: string | undefined) {
    if (!metricsAccessAllowed(process.env, token)) {
      throw new NotFoundException();
    }
    return renderPrometheusMetrics(
      observabilitySnapshot(),
      await collectGauges(),
    );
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
        ? { url: process.env.DATABASE_URL }
        : {
            host: process.env.DB_HOST ?? 'localhost',
            port: Number(process.env.DB_PORT ?? 5432),
            username: process.env.DB_USER ?? 'diarbnegm',
            password: process.env.DB_PASSWORD ?? 'diarbnegm_dev',
            database: process.env.DB_NAME ?? 'diarbnegm',
          }),
      // TLS verification is never disabled for a remote DB
      // (resolveDbSsl, db-config.ts); localhost stays plain.
      ...(resolveDbSsl() ? { ssl: resolveDbSsl() } : {}),
      entities: ALL_ENTITIES,
      // ترجمة المحتوى عربي/إنجليزي على كل حفظ (أحمد 2026-12-15).
      subscribers: [ContentI18nSubscriber],
      synchronize: resolveSynchronize(), // db-config.ts — prod defaults OFF, migrations own schema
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
      // Env-tunable via resolveDbPoolConfig (scale/scale-config.ts):
      // DB_POOL_MAX splits the pooler ceiling across replicas,
      // DB_POOL_MODE=transaction is the PgBouncer activation switch.
      // D1: budget = replicas x max + boot reserve(1) + dedicated
      // scheduler-lock reserve(0|1); ceiling inferred as 15 for the
      // Supabase session pooler, default max auto-sized to fit when
      // DB_REPLICAS pushes it over (boot log line above).
      extra: dbPool.extra,
      // Fix round 6 — DB_LOGGING=true logs every SQL statement (query
      // counting / slow-endpoint diagnosis). Off by default; never on live.
      // SQL logging never in production-like envs (assertProductionConfig
      // also refuses DB_LOGGING=true there) — queries can carry PII.
      logging:
        process.env.DB_LOGGING === 'true' && !isProductionLike()
          ? ['query', 'error']
          : false,
    }),
    AuthModule,
    CatalogModule,
    CommerceModule,
    PeopleModule,
    AdminModule,
    OpsModule,
    ReportsModule,
    JobsModule,
    CouponsModule,
    ServiceRequestsModule,
    BannersModule,
    SettlementsModule,
    ReviewsModule,
    TryAlsoModule,
    PushModule,
    WhatsappModule,
    CardGatewayModule,
    FavoritesModule,
    StockWatchModule,
    UploadsModule,
    FinanceModule,
    HostingModule,
    ExpansionCenterModule,
    RecurringModule,
    BackupModule,
    OwnerOptionsModule,
    ActionRegistryModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
