// الاستضافة والرصيد — لوحة المالك (Ahmed 2026-12-08 18:21).
// قسم «الاستضافة والرصيد»: رصيد Railway (مستهلك/متبقي/نسبة/معدل
// حرق/متوقع يخلص إمتى) + صلاحيتا hosting.view (متابعة بس) و
// hosting.pay (متابعة + طلب ترقية/دفع + طلب تغيير مزود) + تسجيل طلب
// تغيير مزود معلّق بعد فحص /health للرابط الجديد.
//
// حدود صريحة (من المواصفة):
//  - مفيش شحن داخل التطبيق — Railway مبتتشحنش أصلًا؛ «الدفع» معناه
//    تسجيل طلب ترقية لخطة مدفوعة + رابط فوترة Railway الخارجي، والدفع
//    نفسه محتاج بطاقة، والبطاقات ممنوعة حاليًا بأمر أحمد — فالزر
//    موجود لكنه يسجّل الطلب فقط ولا يدفع أي مبلغ.
//  - مفيش نقل بضغطة واحدة — التفعيل الفعلي (تغيير API_BASE) بيتم
//    في جولة نشر جاية، واللوحة تسجّل الطلب المفحوص فقط.
//  - التوكن (RAILWAY_API_TOKEN) متغير بيئة على Railway نفسه، يدخله
//    المالك لاحقًا من تدفق آمن — ممنوع كتابته في أي ملف أو شات. لما
//    مفيش توكن، القسم يعرض تقديرًا من عدّادات الباكند ومكتوب عليه
//    بوضوح إنه تقدير مش رقم Railway.
//  - القراءة الحيّة من Railway best-effort: أي فشل (توكن غلط، مخطط
//    مختلف، rate limit) يرجع للتقدير — ولا يفشل الطلب أبدًا بسببها.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Body,
  UseGuards,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  ForbiddenException,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import {
  TypeOrmModule,
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { IsString, IsIn, MaxLength } from 'class-validator';
import { Observable } from 'rxjs';
import { AppConfig, AuditLog, User } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { assertStepUpFor } from '../auth/session-revoke';
import { PermissionsGuard } from '../rbac';
import { effectivePermissions, platformVetoBlocksAll } from '../rbac';
import {
  HOSTING_CREDIT_LIMIT_USD,
  HOSTING_PROVIDERS,
  RAILWAY_BILLING_URL,
  bumpHostingRequests,
  hostingMetricsSnapshot,
  estimateHostingUsage,
  railwayUsageToUsd,
  normalizeBackendBaseUrl,
  healthCheckUrl,
  isKnownHostingProvider,
} from './hosting-metrics';
import { fetchPinnedPublicUrl, loopbackEscapeAllowed } from '../ssrf-guard';
import { assertProbeRateLimit } from '../probe-rate-limit';
import { isLocalDevEnv } from '../prod-env';
import { observabilitySnapshot } from '../observability';

// مفاتيح AppConfig التي تحفظ طلبات الاستضافة (بلا جدول جديد).
export const HOSTING_SWITCH_REQUEST_KEY = 'hosting.switch_request';
export const HOSTING_PAYMENT_REQUESTS_KEY = 'hosting.payment_requests';
/** سقف طلبات الدفع المحفوظة (الأحدث أولًا). */
const PAYMENT_REQUESTS_CAP = 50;
/** مهلة قراءة Railway (مللي ثانية) — حد Free 100 طلب/ساعة. */
const RAILWAY_TIMEOUT_MS = 5000;
/** مهلة فحص /health للباكند الجديد (مللي ثانية). */
const HEALTH_CHECK_TIMEOUT_MS = 8000;
/** مدة صلاحية نتيجة Railway المحفوظة في الذاكرة (مللي ثانية). */
const RAILWAY_CACHE_MS = 5 * 60 * 1000;

const RAILWAY_GRAPHQL_URL = 'https://backboard.railway.com/graphql/v2';
/** استعلام الاستخدام — أفضل جهد حسب توثيق Railway العام (usage +
 *  measurements؛ بداية فترة الفوترة الحالية افتراضيًا). إن اختلف
 *  المخطط الفعلي يعيد المحلل null فيتحول المتصل للتقدير. */
const RAILWAY_USAGE_QUERY = `
  query HostingUsage($measurements: [MetricMeasurement!], $projectId: String) {
    usage(measurements: $measurements, projectId: $projectId) {
      measurements { measurement value }
    }
  }
`;

export class SwitchRequestDto {
  @IsString() @IsIn(['railway', 'render', 'zeabur']) provider!: string;
  @IsString() @MaxLength(2048) newBaseUrl!: string;
}

/** عدّاد طلبات عام: كل طلب HTTP يصل الباكند يرفع عدّاد التقدير. */
@Injectable()
export class HostingMetricsInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    bumpHostingRequests();
    return next.handle();
  }
}

@Injectable()
export class HostingService {
  // آخر قراءة ناجحة من Railway (ذاكرة العملية فقط).
  private railwayCache: { at: number; usedUsd: number } | null = null;

  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  private async hasPerm(user: AuthedUser, perm: string): Promise<boolean> {
    const eff = await effectivePermissions(this.ds, user);
    // adv-extra-admin P2-2 (2026-12-21): hosting.view/pay أكواد
    // منصة فقط (PLATFORM_ONLY_PERMISSIONS) ومسارات الاستضافة بلا
    // @RequirePermissions فالحارس لا يفحص النطاق — موظف مقيّد
    // بنطاق نشاط يحمل الكود كان يقرأ حالة الاستضافة والمراقبة.
    // المقيّد مرفوض هنا (نفس قاعدة assertExplicitPrepare)، و'*'
    // لا تُحترم إلا لمستوى أدمن/مالك المنصة.
    if (eff.scopeVendorId) return false;
    if (
      eff.permissions.includes('*') &&
      (eff.authorityLevel === 'admin' ||
        eff.authorityLevel === 'platform-owner')
    ) {
      // Coverage-API P1-1: hosting routes carry no
      // RequirePermissions metadata, so the guard's kill-switch
      // never runs here — a second admin must still be vetoed when
      // the owner disabled this hosting code. Owner identity only
      // is exempt. (canView ORs view/pay, so disabling one code
      // leaves the other open, matching delegated holders.)
      if (eff.authorityLevel === 'platform-owner') return true;
      return !(await platformVetoBlocksAll(this.ds, user.id, [perm]));
    }
    return eff.permissions.includes(perm);
  }
  /** المتابعة: hosting.view أو hosting.pay (الثانية تضم الأولى). */
  private async canView(user: AuthedUser): Promise<boolean> {
    return (
      (await this.hasPerm(user, 'hosting.view')) ||
      (await this.hasPerm(user, 'hosting.pay'))
    );
  }
  /** التنفيذ: hosting.pay فقط (المالك يمر عبر '*'). */
  private async canPay(user: AuthedUser): Promise<boolean> {
    return this.hasPerm(user, 'hosting.pay');
  }
  private async assertCanView(user: AuthedUser): Promise<void> {
    // P2-11: hosting reads need a fresh password proof too —
    // a stolen session must not read hosting/observability.
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    if (!(await this.canView(user))) {
      throw new ForbiddenException(
        'ماعندكش صلاحية عرض الاستضافة (الصلاحية المطلوبة: hosting.view) — دورك: ' +
          user.role +
          ')',
      );
    }
  }
  private async assertCanPay(user: AuthedUser): Promise<void> {
    if (!(await this.canPay(user))) {
      throw new ForbiddenException(
        'ماعندكش صلاحية دفع الاستضافة (الصلاحية المطلوبة: hosting.pay) — دورك: ' +
          user.role +
          ')',
      );
    }
  }
  private async log(
    actorId: string,
    action: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = actorId
      ? await this.users.findOne({ where: { id: actorId } })
      : null;
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType: 'hosting',
        resourceId,
        details,
      }),
    );
  }
  private async readConfig<T>(key: string): Promise<T | null> {
    const row = await this.config.findOne({ where: { key } });
    if (!row || typeof row.value !== 'object' || row.value === null)
      return null;
    return row.value as T;
  }
  private async writeConfig(key: string, value: unknown): Promise<void> {
    const existing = await this.config.findOne({ where: { key } });
    if (existing) await this.config.save(Object.assign(existing, { value }));
    else await this.config.save(this.config.create({ key, value }));
  }

  /** قراءة حيّة من Railway — تعيد الدولار المستهلك أو null عند أي
   *  فشل (بلا توكن، توكن غلط، مخطط مختلف، rate limit، شبكة). */
  private async fetchRailwayUsedUsd(): Promise<number | null> {
    const token = process.env.RAILWAY_API_TOKEN;
    if (!token) return null;
    const now = Date.now();
    if (this.railwayCache && now - this.railwayCache.at < RAILWAY_CACHE_MS) {
      return this.railwayCache.usedUsd;
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), RAILWAY_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(RAILWAY_GRAPHQL_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            query: RAILWAY_USAGE_QUERY,
            variables: {
              measurements: [
                'CPU_USAGE',
                'MEMORY_USAGE_GB',
                'NETWORK_TX_GB',
                'DISK_USAGE_GB',
              ],
              ...(process.env.RAILWAY_PROJECT_ID
                ? { projectId: process.env.RAILWAY_PROJECT_ID }
                : {}),
            },
          }),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as {
        data?: { usage?: unknown };
        errors?: unknown;
      } | null;
      if (!body || (Array.isArray(body.errors) && body.errors.length > 0))
        return null;
      const parsed = railwayUsageToUsd(body.data?.usage);
      if (!parsed) return null;
      this.railwayCache = { at: now, usedUsd: parsed.usedUsd };
      return parsed.usedUsd;
    } catch {
      return null;
    }
  }

  /** GET /admin/hosting/status — المزود الحالي والاستخدام والصحة. */
  async getStatus(user: AuthedUser) {
    await this.assertCanView(user);
    const now = new Date();
    const { requestCount, bootAt } = hostingMetricsSnapshot();
    const tokenConnected = !!process.env.RAILWAY_API_TOKEN;
    const liveUsed = tokenConnected ? await this.fetchRailwayUsedUsd() : null;
    const estimate = estimateHostingUsage(now, requestCount);
    const usedUsd = liveUsed ?? estimate.usedUsd;
    const remainingUsd = Math.max(
      0,
      Math.round((HOSTING_CREDIT_LIMIT_USD - usedUsd) * 100) / 100,
    );
    const percentUsed = Math.min(
      100,
      Math.round((usedUsd / HOSTING_CREDIT_LIMIT_USD) * 1000) / 10,
    );
    const dailyBurnUsd =
      liveUsed === null
        ? estimate.dailyBurnUsd
        : Math.round(
            (usedUsd /
              Math.max(
                (now.getTime() -
                  new Date(
                    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
                  ).getTime()) /
                  86400000,
                1,
              )) *
              100,
          ) / 100;
    const projectedExhaustionDate =
      liveUsed === null
        ? estimate.projectedExhaustionDate
        : dailyBurnUsd > 0 && remainingUsd > 0
          ? new Date(now.getTime() + (remainingUsd / dailyBurnUsd) * 86400000)
              .toISOString()
              .slice(0, 10)
          : null;
    return {
      provider: 'railway',
      providerName: 'Railway',
      creditLimitUsd: HOSTING_CREDIT_LIMIT_USD,
      usedUsd,
      remainingUsd,
      percentUsed,
      dailyBurnUsd,
      projectedExhaustionDate,
      // المصدر صريح في الواجهة: 'railway' قراءة حيّة، و'estimate'
      // تقدير من عدّادات الباكند — مش رقم Railway الرسمي.
      source: liveUsed === null ? 'estimate' : 'railway',
      sourceNoteAr:
        liveUsed === null
          ? 'تقدير من عدّادات الباكند نفسه (طلبات + وقت تشغيل) — مش رقم Railway الرسمي. وصّل توكن Railway لعرض الرقم الحيّ.'
          : 'رقم حيّ من Railway API.',
      tokenConnected,
      backendHealth: {
        status: 'ok',
        uptimeMinutes: Math.round((now.getTime() - bootAt.getTime()) / 60000),
        requestCount,
        // Final gate: 5xx/slow/memory counters live HERE (hosting.view
        // gated) — public /health stays minimal (status+commit only),
        // so the counters observability.ts collects are actually
        // readable by the owner instead of dead state.
        observability: observabilitySnapshot(),
      },
      periodStart: new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
      )
        .toISOString()
        .slice(0, 10),
      checkedAt: now.toISOString(),
    };
  }

  /** GET /admin/hosting/providers — المزودون المدعومون وملاحظات باقتهم المجانية. */
  async listProviders(user: AuthedUser) {
    await this.assertCanView(user);
    return {
      currentProvider: 'railway',
      providers: HOSTING_PROVIDERS.map((p) => ({
        ...p,
        current: p.id === 'railway',
      })),
    };
  }

  /** POST /admin/hosting/payment/initiate — يسجّل طلب ترقية/دفع فقط.
   *  لا يدفع أي مبلغ ولا يتصل بأي بوابة دفع: الدفع نفسه يتم على
   *  صفحة فوترة Railway ويحتاج بطاقة، والبطاقات ممنوعة حاليًا. */
  async initiatePayment(user: AuthedUser) {
    await this.assertCanPay(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    const requestedAt = new Date().toISOString();
    const entry = {
      id: `HPAY-${Date.now().toString(36).toUpperCase()}`,
      plan: 'hobby',
      planPriceUsd: 5,
      requestedBy: user.id,
      requestedAt,
      status: 'recorded',
    };
    const prev = await this.readConfig<unknown[]>(HOSTING_PAYMENT_REQUESTS_KEY);
    const list = (Array.isArray(prev) ? prev : []).slice(
      0,
      PAYMENT_REQUESTS_CAP - 1,
    );
    await this.writeConfig(HOSTING_PAYMENT_REQUESTS_KEY, [entry, ...list]);
    await this.log(user.id, 'hosting.payment_requested', entry.id, {
      plan: 'hobby',
      planPriceUsd: 5,
    });
    return {
      ...entry,
      billingUrl: RAILWAY_BILLING_URL,
      // صريح في الرد والواجهة: الطلب مسجَّل فقط، والدفع محتاج بطاقة
      // وغير مسموح حاليًا — لا يُدفع أي مبلغ من هنا.
      cardRequired: true,
      allowedNow: false,
      messageAr:
        'سُجّل طلب الترقية إلى خطة Hobby (5 دولار/شهر) — ولم يُدفع أي مبلغ. الدفع نفسه يتم على صفحة فوترة Railway ويحتاج بطاقة، والبطاقات غير مسموحة حاليًا بقرار المالك.',
    };
  }

  /** POST /admin/hosting/switch/request — يسجّل طلب تغيير مزود معلّق
   *  بعد فحص /health للرابط الجديد. الرابط الغلط أو غير الشغال 400
   *  ولا يُسجَّل شيء. التفعيل الفعلي (تغيير API_BASE) في جولة نشر جاية. */
  async requestSwitch(user: AuthedUser, dto: SwitchRequestDto) {
    await this.assertCanPay(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    assertProbeRateLimit('hosting-switch-health', user.id);
    if (!isKnownHostingProvider(dto.provider)) {
      throw new BadRequestException(
        'مزوّد الاستضافة لازم يكون واحدًا من المزوّدين المعروفين',
      );
    }
    const baseUrl = normalizeBackendBaseUrl(dto.newBaseUrl);
    if (!baseUrl) {
      throw new BadRequestException(
        'رابط الخادم الجديد لازم يكون رابطًا عامًا من غير مسار أو بيانات دخول',
      );
    }
    // فحص الصحة قبل أي تسجيل: الرابط الجديد لازم يرد /health سليمًا.
    const health = await this.checkHealth(baseUrl);
    if (!health.ok) {
      throw new BadRequestException({
        error: 'NEW_BACKEND_HEALTH_CHECK_FAILED',
        message: `الخادم الجديد ما ردّش على فحص الصحة: ${health.reason}`,
      });
    }
    const requestedAt = new Date().toISOString();
    const request = {
      id: `HSW-${Date.now().toString(36).toUpperCase()}`,
      provider: dto.provider,
      newBaseUrl: baseUrl,
      healthOk: true,
      healthCheckedAt: requestedAt,
      // P2-8: never store/return the probed host's health body
      // (up to 64KB of caller-chosen content in AppConfig).
      healthStatus: 'ok',
      requestedBy: user.id,
      requestedAt,
      status: 'pending',
      noteAr:
        'طلب معلّق — التفعيل الفعلي (تغيير API_BASE وإعادة نشر الفرونت) يتم في جولة النشر الجاية، مش من اللوحة نفسها.',
    };
    await this.writeConfig(HOSTING_SWITCH_REQUEST_KEY, request);
    await this.log(user.id, 'hosting.switch_requested', request.id, {
      provider: dto.provider,
      newBaseUrl: baseUrl,
    });
    return request;
  }

  /** GET /admin/hosting/switch/status — حالة الطلب المعلّق (أو لا شيء). */
  async getSwitchStatus(user: AuthedUser) {
    await this.assertCanView(user);
    const pending = await this.readConfig<Record<string, unknown>>(
      HOSTING_SWITCH_REQUEST_KEY,
    );
    if (!pending || typeof pending !== 'object') return { pending: null };
    const { healthBody: _legacyHealthBody, ...safe } = pending;
    void _legacyHealthBody;
    return { pending: safe };
  }

  /** فحص GET /health على رابط باكند — مهلة قصيرة، ولا يرمي أبدًا.
   *  Audit-api-edge M2: the probe used plain fetch, so a public
   *  hostname resolving to a private address (DNS rebinding) was
   *  probed and its JSON body stored/returned — a delegated
   *  hosting.pay employee could read internal /health-shaped
   *  endpoints. Now pinned: resolve once, every answer must be
   *  public, connect to that exact IP, no redirects, 64 KB cap. */
  private async checkHealth(
    baseUrl: string,
  ): Promise<{ ok: boolean; reason: string; body?: unknown }> {
    try {
      const healthUrl = healthCheckUrl(baseUrl);
      const res = await fetchPinnedPublicUrl(healthUrl, {
        timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
        maxBytes: 64 * 1024,
        // Adv5-sec P2-3: loopback-literal target required too.
        allowLoopback: loopbackEscapeAllowed(
          healthUrl,
          isLocalDevEnv() && process.env.LOCAL_DEV === 'true',
        ),
      });
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      let body: { status?: unknown } | null = null;
      try {
        body = JSON.parse(res.body.toString('utf8')) as {
          status?: unknown;
        } | null;
      } catch {
        body = null;
      }
      if (!body || body.status !== 'ok') {
        return { ok: false, reason: 'health body has no status ok' };
      }
      return { ok: true, reason: 'ok', body };
    } catch (e) {
      const msg = (e as Error)?.message ?? '';
      return {
        ok: false,
        reason: msg.includes('timeout') ? 'timeout' : 'unreachable',
      };
    }
  }
}

@Controller('admin/hosting')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class HostingController {
  constructor(private svc: HostingService) {}

  // القراءة: hosting.view أو hosting.pay (الفحص OR داخل الخدمة، لأن
  // حارس @RequirePermissions يطابق AND فقط).
  @Get('status') status(@CurrentUser() u: AuthedUser) {
    return this.svc.getStatus(u);
  }
  @Get('providers') providers(@CurrentUser() u: AuthedUser) {
    return this.svc.listProviders(u);
  }
  @Get('switch/status') switchStatus(@CurrentUser() u: AuthedUser) {
    return this.svc.getSwitchStatus(u);
  }

  // التنفيذ: hosting.pay فقط (يفحصه الخدمة؛ المالك يمر عبر '*').
  @Post('payment/initiate')
  initiatePayment(@CurrentUser() u: AuthedUser) {
    return this.svc.initiatePayment(u);
  }
  @Post('switch/request')
  requestSwitch(
    @Body(new ValidationPipe({ whitelist: true })) dto: SwitchRequestDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.requestSwitch(u, dto);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([AppConfig, AuditLog, User])],
  controllers: [HostingController],
  providers: [
    HostingService,
    { provide: APP_INTERCEPTOR, useClass: HostingMetricsInterceptor },
  ],
  exports: [HostingService],
})
export class HostingModule {}
