// بوابة دفع بالبطاقة — أساس مقفل ومخفي (أحمد 2026-12-16).
//
// القاعدة: طريقة الدفع دي ما تظهرش لحد وما تشتغلش أصلًا لحد ما
// أحمد نفسه يضغط «تفعيل» من لوحة المالك، وساعتها لازم تكون البوابة
// الحقيقية جاهزة وبياناتها في متغيرات البيئة. الافتراضي OFF،
// ومسارات الـ checkout والـ webhook ترجع 404 وهي مقفولة كأنها مش
// موجودة. الحالة والتفعيل وعدم التفعيل للمالك نفسه بس (دور admin
// في قاعدة البيانات) — صلاحية admin.config الممنوحة لموظف لا تكفي.
//
// الدفع hosted عند البوابة فقط: العميل يروح صفحة البوابة ويرجع،
// ولا رقم بطاقة ولا CVV يصل للمنصة أو يتخزن فيها أبدًا. الأسرار في
// البيئة بس ولا ترجع في أي رد. الـ webhook موقّع HMAC ويتكرر بأمان
// (dedupe دائم بالمزود+رقم الحدث)، وإنشاء الـ checkout له
// idempotency key لكل مستخدم.
import {
  Module, Injectable, Controller, Get, Post, Body, Param, Req,
  UseGuards, ForbiddenException, BadRequestException, NotFoundException,
  ConflictException, ServiceUnavailableException, Optional, Inject,
  HttpCode,
} from '@nestjs/common';
import { TypeOrmModule, InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import {
  IsString, IsInt, IsOptional, IsObject, MaxLength, Min, Max, IsIn,
} from 'class-validator';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import {
  AppConfig, AuditLog, User,
  CardGatewayCheckoutSession, CardGatewayWebhookEvent,
} from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { assertStepUpFor } from '../auth/session-revoke';

export const CARD_GATEWAY_SETTINGS_KEY = 'card_gateway';
export const CARD_GATEWAY_PROVIDER_GENERIC = 'generic_hosted';

export interface CardGatewaySettings {
  enabled: boolean;
  provider: string | null;
  mode: 'test' | 'live';
  activatedAt?: string | null;
  activatedBy?: string | null;
}

export const CARD_GATEWAY_DEFAULT_SETTINGS: CardGatewaySettings = {
  enabled: false,
  provider: null,
  mode: 'test',
  activatedAt: null,
  activatedBy: null,
};

/** Safety gate: owner activation must not expose card to vendors or
 *  customers until every transaction type is wired to hosted checkout
 *  + webhook-confirmed paid state and settlement/refund rules are
 *  agreed. Flip only in code with that integration + tests. */
export const CARD_GATEWAY_TRANSACTIONS_INTEGRATED = false;
export function cardGatewayEnvReady(env: NodeJS.ProcessEnv = process.env): boolean {
  const secretOk = (v?: string) => !!v && v.trim().length >= 16 && !/CHANGE_ME|example|placeholder/i.test(v);
  let baseOk = false;
  try {
    const u = new URL((env.CARD_GATEWAY_CHECKOUT_BASE_URL ?? '').trim());
    baseOk = u.protocol === 'https:' && !u.username && !u.password;
  } catch { baseOk = false; }
  return (env.CARD_GATEWAY_PROVIDER ?? '').trim().toLowerCase() === CARD_GATEWAY_PROVIDER_GENERIC
    && secretOk(env.CARD_GATEWAY_API_KEY)
    && secretOk(env.CARD_GATEWAY_WEBHOOK_SECRET)
    && baseOk;
}
export async function cardGatewayEffectivelyActive(
  config: Repository<AppConfig>, env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!CARD_GATEWAY_TRANSACTIONS_INTEGRATED || !cardGatewayEnvReady(env)) return false;
  try {
    const row = await config.findOne({ where: { key: CARD_GATEWAY_SETTINGS_KEY } });
    const v = row?.value as Record<string, unknown> | undefined;
    return v?.enabled === true;
  } catch { return false; }
}

export interface HostedCheckoutInput {
  sessionId: string;
  userId: string;
  purpose: string;
  referenceId: string;
  amountMinor: number;
  currency: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
  metadata: Record<string, string | number | boolean>;
}

export interface HostedCheckoutResult {
  providerSessionId: string;
  hostedCheckoutUrl: string;
  expiresAt?: string | null;
}

/** واجهة أي بوابة مستقبلية — التنفيذ الحقيقي يتبدل من غير لمس باقي النظام. */
export interface CardGatewayAdapter {
  provider: string;
  createHostedCheckout(input: HostedCheckoutInput): Promise<HostedCheckoutResult>;
}

export const CARD_GATEWAY_ADAPTER_TOKEN = 'CARD_GATEWAY_ADAPTER';

type FetchFn = typeof fetch;

/** Adapter عام لصفحة دفع مستضافة: POST {base}/checkout/sessions.
 *  لا يُستخدم إلا بعد تفعيل المالك ووجود كل متغيرات البيئة. */
export class GenericHostedCheckoutAdapter implements CardGatewayAdapter {
  provider = CARD_GATEWAY_PROVIDER_GENERIC;
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private fetchFn: FetchFn = fetch,
  ) {}

  async createHostedCheckout(input: HostedCheckoutInput): Promise<HostedCheckoutResult> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await this.fetchFn(
        this.baseUrl.replace(/\/+$/, '') + '/checkout/sessions',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'Idempotency-Key': input.idempotencyKey,
          },
          body: JSON.stringify({
            client_reference_id: input.sessionId,
            purpose: input.purpose,
            reference_id: input.referenceId,
            amount_minor: input.amountMinor,
            currency: input.currency,
            success_url: input.successUrl,
            cancel_url: input.cancelUrl,
            metadata: input.metadata,
          }),
          signal: ctrl.signal,
        },
      );
      if (!res.ok) throw new Error('provider-http-' + res.status);
      const data: any = await res.json().catch(() => null);
      const providerSessionId = String(data?.id ?? data?.sessionId ?? '').trim();
      const hostedCheckoutUrl = String(
        data?.url ?? data?.checkoutUrl ?? data?.hostedCheckoutUrl ?? '',
      ).trim();
      if (!providerSessionId || !/^https:\/\//i.test(hostedCheckoutUrl)) {
        throw new Error('provider-invalid-response');
      }
      return {
        providerSessionId,
        hostedCheckoutUrl,
        expiresAt: typeof data?.expiresAt === 'string' ? data.expiresAt : null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export class CreateCardCheckoutDto {
  @IsIn(['order', 'booking', 'subscription', 'other']) purpose!: string;
  @IsString() @MaxLength(128) referenceId!: string;
  @IsInt() @Min(1) @Max(100000000) amountMinor!: number;
  @IsOptional() @IsString() @MaxLength(3) currency?: string;
  @IsString() @MaxLength(2048) successUrl!: string;
  @IsString() @MaxLength(2048) cancelUrl!: string;
  @IsString() @MaxLength(191) idempotencyKey!: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

function envValue(name: string): string {
  return (process.env[name] ?? '').trim();
}

function secretReady(name: string): boolean {
  const v = envValue(name);
  return v.length >= 16 && !/CHANGE_ME|placeholder/i.test(v);
}

function httpsUrlReady(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class CardGatewayService {
  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(CardGatewayCheckoutSession)
    private sessions: Repository<CardGatewayCheckoutSession>,
    @InjectRepository(CardGatewayWebhookEvent)
    private events: Repository<CardGatewayWebhookEvent>,
    @InjectDataSource() private ds: DataSource,
    @Optional() @Inject(CARD_GATEWAY_ADAPTER_TOKEN)
    private injectedAdapter?: CardGatewayAdapter,
  ) {}

  private async readSettings(): Promise<CardGatewaySettings> {
    const row = await this.config.findOne({
      where: { key: CARD_GATEWAY_SETTINGS_KEY },
    });
    const v = (row?.value ?? {}) as Partial<CardGatewaySettings>;
    return {
      ...CARD_GATEWAY_DEFAULT_SETTINGS,
      ...v,
      enabled: v.enabled === true,
      provider: typeof v.provider === 'string' && v.provider ? v.provider : null,
      mode: v.mode === 'live' ? 'live' : 'test',
    };
  }

  private async writeSettings(s: CardGatewaySettings): Promise<void> {
    const existing = await this.config.findOne({
      where: { key: CARD_GATEWAY_SETTINGS_KEY },
    });
    if (existing) await this.config.save(Object.assign(existing, { value: s }));
    else {
      await this.config.save(
        this.config.create({ key: CARD_GATEWAY_SETTINGS_KEY, value: s }),
      );
    }
  }

  /** المالك نفسه بس — لا موظف ممنوح admin.config ولا أي دور تاني. */
  private async assertOwner(user: AuthedUser): Promise<void> {
    const db = user?.id
      ? await this.users.findOne({ where: { id: user.id } })
      : null;
    if (!db || db.role !== 'admin') {
      throw new ForbiddenException('الإجراء ده لمالك المنصة بس');
    }
  }

  private providerFromEnv(): string | null {
    const p = envValue('CARD_GATEWAY_PROVIDER').toLowerCase();
    return p || null;
  }

  private modeFromEnv(): 'test' | 'live' {
    return (process.env.CARD_GATEWAY_MODE ?? '').trim().toLowerCase() === 'live'
      ? 'live'
      : 'test';
  }

  /** جاهزية البيئة بأسماء المتغيرات وحالتها بس — بلا أي قيمة سرية. */
  readiness() {
    const provider = this.providerFromEnv();
    const adapterKnown =
      provider === CARD_GATEWAY_PROVIDER_GENERIC || !!this.injectedAdapter;
    const checklist = [
      {
        key: 'provider',
        labelAr: 'اختيار البوابة CARD_GATEWAY_PROVIDER',
        ready: !!provider && adapterKnown,
      },
      {
        key: 'apiKey',
        labelAr: 'مفتاح البوابة CARD_GATEWAY_API_KEY في البيئة',
        ready: secretReady('CARD_GATEWAY_API_KEY'),
      },
      {
        key: 'webhookSecret',
        labelAr: 'سر توقيع الـ webhook CARD_GATEWAY_WEBHOOK_SECRET في البيئة',
        ready: secretReady('CARD_GATEWAY_WEBHOOK_SECRET'),
      },
      {
        key: 'transactionsIntegrated',
        labelAr: 'ربط البطاقة بكل المعاملات وتأكيد الدفع من الـ webhook',
        ready: CARD_GATEWAY_TRANSACTIONS_INTEGRATED || !!this.injectedAdapter,
      },
      {
        key: 'checkoutBaseUrl',
        labelAr: 'رابط صفحة الدفع المستضافة CARD_GATEWAY_CHECKOUT_BASE_URL',
        ready: httpsUrlReady(envValue('CARD_GATEWAY_CHECKOUT_BASE_URL')),
      },
    ];
    return {
      provider,
      mode: this.modeFromEnv(),
      ready: checklist.every((c) => c.ready),
      checklist,
    };
  }

  private adapter(): CardGatewayAdapter | null {
    if (this.injectedAdapter) return this.injectedAdapter;
    const r = this.readiness();
    if (!r.ready || r.provider !== CARD_GATEWAY_PROVIDER_GENERIC) return null;
    return new GenericHostedCheckoutAdapter(
      envValue('CARD_GATEWAY_CHECKOUT_BASE_URL'),
      envValue('CARD_GATEWAY_API_KEY'),
    );
  }

  private async log(
    actorId: string,
    action: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = actorId
      ? await this.users.findOne({ where: { id: actorId } })
      : null;
    await this.audit.save(this.audit.create({
      actorId,
      actorName: actor?.fullName ?? null,
      action,
      resourceType: 'card_gateway',
      resourceId: 'card_gateway',
      details,
    }));
  }

  private effectivelyEnabled(s: CardGatewaySettings): boolean {
    return s.enabled && this.readiness().ready && !!this.adapter();
  }

  private statusView(s: CardGatewaySettings) {
    const r = this.readiness();
    return {
      enabled: this.effectivelyEnabled(s),
      configuredEnabled: s.enabled,
      visibleToCustomers: this.effectivelyEnabled(s),
      ready: r.ready,
      provider: s.provider ?? r.provider,
      mode: s.enabled ? s.mode : r.mode,
      checklist: r.checklist,
      webhookPath: '/card-gateway/webhook',
      hostedCheckoutOnly: true,
      cardDataStored: false,
      activatedAt: s.activatedAt ?? null,
      messageAr: this.effectivelyEnabled(s)
        ? 'الدفع بالبطاقة مفعّل من المالك.'
        : 'الدفع بالبطاقة مقفل ومخفي عن كل المستخدمين لحد ما تفعّله بنفسك بعد تجهيز البوابة.',
    };
  }

  async getStatus(user: AuthedUser) {
    await this.assertOwner(user);
    return this.statusView(await this.readSettings());
  }

  async enable(user: AuthedUser) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const s = await this.readSettings();
    const r = this.readiness();
    if (!r.ready || !this.adapter()) {
      return {
        ...this.statusView({ ...s, enabled: false }),
        needsConnection: true,
        messageAr:
          'لسه البوابة مش جاهزة — كمّل بياناتها في متغيرات البيئة الأول، وبعدها اضغط تفعيل. الطريقة فضلت مقفولة ومخفية.',
      };
    }
    if (!s.enabled) {
      const next: CardGatewaySettings = {
        enabled: true,
        provider: r.provider,
        mode: r.mode,
        activatedAt: new Date().toISOString(),
        activatedBy: user.id,
      };
      await this.writeSettings(next);
      await this.log(user.id, 'card_gateway.enabled', {
        provider: next.provider,
        mode: next.mode,
      });
      return { ...this.statusView(next), needsConnection: false };
    }
    return { ...this.statusView(s), needsConnection: false };
  }

  async disable(user: AuthedUser) {
    await this.assertOwner(user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const s = await this.readSettings();
    if (s.enabled) {
      const next = { ...s, enabled: false };
      await this.writeSettings(next);
      await this.log(user.id, 'card_gateway.disabled', {
        provider: s.provider,
        mode: s.mode,
      });
      return { ...this.statusView(next), needsConnection: false };
    }
    return { ...this.statusView(s), needsConnection: !this.readiness().ready };
  }

  private sanitizeMetadata(
    input?: Record<string, unknown>,
  ): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(input ?? {}).slice(0, 20)) {
      if (/card|pan|cvv|cvc|expiry|password|secret|token/i.test(k)) {
        throw new BadRequestException('ممنوع إرسال بيانات بطاقة أو أسرار للمنصة');
      }
      if (typeof v === 'string') out[k.slice(0, 64)] = v.slice(0, 255);
      else if (typeof v === 'number' && Number.isFinite(v)) out[k.slice(0, 64)] = v;
      else if (typeof v === 'boolean') out[k.slice(0, 64)] = v;
    }
    return out;
  }

  private sessionView(s: CardGatewayCheckoutSession) {
    return {
      id: s.id,
      purpose: s.purpose,
      referenceId: s.referenceId,
      amountMinor: s.amountMinor,
      currency: s.currency,
      status: s.status,
      provider: s.provider,
      hostedCheckoutUrl: s.hostedCheckoutUrl ?? null,
      expiresAt: s.expiresAt ?? null,
      paidAt: s.paidAt ?? null,
      createdAt: s.createdAt,
    };
  }

  /** إنشاء جلسة دفع مستضافة — 404 وهي مقفولة، فلا تظهر أصلًا. */
  async createCheckout(user: AuthedUser, dto: CreateCardCheckoutDto) {
    const settings = await this.readSettings();
    if (!this.effectivelyEnabled(settings)) throw new NotFoundException();
    const adapter = this.adapter();
    if (!adapter) {
      throw new ServiceUnavailableException('بوابة الدفع مش جاهزة دلوقتي');
    }
    const currency = (dto.currency ?? 'EGP').toUpperCase();
    if (currency !== 'EGP') {
      throw new BadRequestException('عملة الدفع بالبطاقة لازم تكون EGP');
    }
    if (!httpsUrlReady(dto.successUrl) || !httpsUrlReady(dto.cancelUrl)) {
      throw new BadRequestException('روابط الرجوع بعد الدفع لازم تكون https');
    }
    const idempotencyKey = dto.idempotencyKey.trim();
    if (idempotencyKey.length < 8) {
      throw new BadRequestException('مفتاح منع التكرار قصير زيادة');
    }
    const metadata = this.sanitizeMetadata(dto.metadata);
    const requestHash = sha256(JSON.stringify({
      purpose: dto.purpose,
      referenceId: dto.referenceId,
      amountMinor: dto.amountMinor,
      currency,
      successUrl: dto.successUrl,
      cancelUrl: dto.cancelUrl,
      metadata,
    }));

    const existing = await this.sessions.findOne({
      where: { userId: user.id, idempotencyKey },
    });
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ConflictException('مفتاح منع التكرار مستخدم لطلب دفع مختلف');
      }
      return this.sessionView(existing);
    }

    let session = await this.sessions.save(this.sessions.create({
      userId: user.id,
      purpose: dto.purpose,
      referenceId: dto.referenceId,
      amountMinor: dto.amountMinor,
      currency,
      status: 'created',
      provider: adapter.provider,
      providerSessionId: null,
      hostedCheckoutUrl: null,
      idempotencyKey,
      requestHash,
      metadata,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      paidAt: null,
    }));

    try {
      const result = await adapter.createHostedCheckout({
        sessionId: session.id,
        userId: user.id,
        purpose: dto.purpose,
        referenceId: dto.referenceId,
        amountMinor: dto.amountMinor,
        currency,
        successUrl: dto.successUrl,
        cancelUrl: dto.cancelUrl,
        idempotencyKey,
        metadata,
      });
      session.providerSessionId = result.providerSessionId;
      session.hostedCheckoutUrl = result.hostedCheckoutUrl;
      session.status = 'pending';
      if (result.expiresAt) {
        const exp = new Date(result.expiresAt);
        if (!Number.isNaN(exp.getTime())) session.expiresAt = exp;
      }
      session = await this.sessions.save(session);
      return this.sessionView(session);
    } catch {
      session.status = 'failed';
      await this.sessions.save(session).catch(() => undefined);
      throw new ServiceUnavailableException('ماقدرناش نفتح صفحة الدفع دلوقتي — حاول تاني');
    }
  }

  async getCheckout(user: AuthedUser, id: string) {
    const settings = await this.readSettings();
    if (!this.effectivelyEnabled(settings)) throw new NotFoundException();
    const session = await this.sessions.findOne({ where: { id } });
    if (!session || session.userId !== user.id) throw new NotFoundException();
    return this.sessionView(session);
  }

  private verifySignature(rawBody: Buffer | undefined, header: string | undefined): boolean {
    const secret = envValue('CARD_GATEWAY_WEBHOOK_SECRET');
    if (!secretReady('CARD_GATEWAY_WEBHOOK_SECRET') || !rawBody || !header) {
      return false;
    }
    const given = header.replace(/^sha256=/i, '').trim().toLowerCase();
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Webhook البوابة — مقفل = 404، توقيع غلط = 403، تكرار = بلا أثر. */
  async receiveWebhook(
    body: any,
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ) {
    const settings = await this.readSettings();
    if (!this.effectivelyEnabled(settings)) throw new NotFoundException();
    if (!this.verifySignature(rawBody, signature)) {
      throw new ForbiddenException('توقيع webhook غير صالح');
    }
    const provider = settings.provider ?? this.providerFromEnv() ?? '';
    const providerEventId = String(body?.id ?? body?.eventId ?? '').trim();
    const eventType = String(body?.type ?? body?.eventType ?? '').trim();
    const data = body?.data ?? body ?? {};
    const providerSessionId = String(
      data?.sessionId ?? data?.providerSessionId ?? data?.id ?? '',
    ).trim();
    if (!provider || !providerEventId || !eventType || !providerSessionId) {
      throw new BadRequestException('حدث webhook ناقص');
    }

    const duplicate = await this.events.findOne({
      where: { provider, providerEventId },
    });
    if (duplicate) return { received: true, duplicate: true };

    const session = await this.sessions.findOne({
      where: { providerSessionId },
    });
    const payloadHash = sha256(rawBody ?? Buffer.from(JSON.stringify(body ?? {})));
    const record = async (
      status: 'processed' | 'ignored',
      reason: string | null,
    ) => this.events.save(this.events.create({
      provider,
      providerEventId,
      eventType,
      checkoutSessionId: session?.id ?? null,
      payloadHash,
      status,
      reason,
    }));

    if (!session || session.provider !== provider) {
      await record('ignored', 'unknown-session');
      return { received: true, ignored: true };
    }
    const amountMinor = Number(data?.amountMinor ?? data?.amount_minor);
    const currency = String(data?.currency ?? '').toUpperCase();
    if (
      (Number.isFinite(amountMinor) && amountMinor !== session.amountMinor) ||
      (currency && currency !== session.currency)
    ) {
      await record('ignored', 'amount-or-currency-mismatch');
      return { received: true, ignored: true };
    }

    const normalized = eventType.toLowerCase();
    let next: CardGatewayCheckoutSession['status'] | null = null;
    if (/paid|succeeded|success|completed/.test(normalized)) next = 'paid';
    else if (/failed|declined/.test(normalized)) next = 'failed';
    else if (/expired/.test(normalized)) next = 'expired';
    else if (/cancel/.test(normalized)) next = 'cancelled';

    if (!next) {
      await record('ignored', 'unsupported-event');
      return { received: true, ignored: true };
    }
    // المدفوع نهائي: حدث متأخر أو مكرر لا ينزّل الحالة أبدًا.
    if (session.status !== 'paid' && session.status !== next) {
      session.status = next;
      if (next === 'paid') session.paidAt = new Date();
      await this.sessions.save(session);
      await this.log(session.userId, next === 'paid'
        ? 'card_gateway.checkout_paid'
        : next === 'failed'
          ? 'card_gateway.checkout_failed'
          : next === 'expired'
            ? 'card_gateway.checkout_expired'
            : 'card_gateway.checkout_cancelled', {
        sessionId: session.id,
        purpose: session.purpose,
        referenceId: session.referenceId,
        amountMinor: session.amountMinor,
        currency: session.currency,
        provider,
      });
    }
    await record('processed', null);
    return { received: true, duplicate: false, status: session.status };
  }
}

@Controller('admin/card-gateway')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class CardGatewayAdminController {
  constructor(private svc: CardGatewayService) {}

  @RequirePermissions('admin.config')
  @Get('status')
  status(@CurrentUser() u: AuthedUser) { return this.svc.getStatus(u); }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('enable')
  enable(@CurrentUser() u: AuthedUser) { return this.svc.enable(u); }

  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('disable')
  disable(@CurrentUser() u: AuthedUser) { return this.svc.disable(u); }
}

@Controller('card-gateway')
export class CardGatewayController {
  constructor(private svc: CardGatewayService) {}

  @UseGuards(JwtAuthGuard)
  @Post('checkout')
  create(@CurrentUser() u: AuthedUser, @Body() dto: CreateCardCheckoutDto) {
    return this.svc.createCheckout(u, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('checkout/:id')
  get(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.getCheckout(u, id);
  }

  @HttpCode(200)
  @Post('webhook')
  webhook(@Body() body: unknown, @Req() req: Request & { rawBody?: Buffer }) {
    const header = req?.headers?.['x-card-gateway-signature'];
    return this.svc.receiveWebhook(
      body,
      req?.rawBody,
      Array.isArray(header) ? header[0] : header,
    );
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([
    AppConfig, AuditLog, User,
    CardGatewayCheckoutSession, CardGatewayWebhookEvent,
  ])],
  controllers: [CardGatewayAdminController, CardGatewayController],
  providers: [CardGatewayService],
  exports: [CardGatewayService],
})
export class CardGatewayModule {}
