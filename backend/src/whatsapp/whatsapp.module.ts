// تنبيهات واتساب — زرّا «تفعيل» و«عدم تفعيل» في لوحة المالك
// (Ahmed 2026-12-08 22:33 + توضيح 22:34).
//
// الفكرة: واتساب يفضل موجودًا مع المالك بس في الغالب مش هيستخدمه —
// فالخيار موجود بزرّين والافتراضي غير مفعّل. الضغطة تفعّل مباشرة،
// ولو الربط مع Meta لسه متعملش، أول ضغطة تفتح صفحة التفعيل جاهزة
// على التأكيد بس: الرقم من إعدادات المالك، القوالب معرّفة في الكود،
// الـ webhook منفَّذ هنا — فيبقى على المالك التأكيد مرة واحدة في Meta
// وربط التوكن في تدفق آمن (متغير بيئة على Railway، لا يُكتب أبدًا
// في ملف أو شات).
//
// حدود صريحة:
//  - التوكن (WHATSAPP_ACCESS_TOKEN) ورقم الهاتف في Meta
//    (WHATSAPP_PHONE_NUMBER_ID) متغيرا بيئة على Railway — بلا توكن
//    القناة «مش متربطة» والتفعيل يفتح صفحة التفعيل بدل ما يفعّل.
//  - الإرسال قوالب معاملات (Utility) فقط — بلا أي رسالة تسويقية.
//  - لما يكون غير مفعّل: صفر رسالة واتساب؛ إشعارات التطبيق (push)
//    والجرس يكملان عادي.
//  - الإرسال best-effort مثل الـ push تمامًا: أي فشل (بلا توكن، رقم
//    غلط، Meta رفض) لا يفشل أبدًا الانتقال الذي استدعى الإشعار.
//  - التكلفة على المالك: سعر Meta لمصر ~0.0036 دولار للرسالة
//    (~0.19 ج)؛ أول 1,000 رسالة خدمة شهريًا مجانًا. فوق الحد Meta
//    يطلب وسيلة دفع في حسابه — قرار المالك وقتها، مش قرارنا.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Body,
  Query,
  Res,
  Req,
  UseGuards,
  BadRequestException,
  Optional,
  Inject,
  HttpCode,
  Logger,
} from '@nestjs/common';
import {
  TypeOrmModule,
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { returningRows } from '../returning-rows';
import { IsString, MaxLength } from 'class-validator';
import { randomBytes, createHmac, createHash, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import { AppConfig, AuditLog, User } from '../entities';
import { maskPrivateForPush } from '../push/private-mask';
import { redactLogString } from '../observability';
import { withEnsureAdvisoryLock } from '../ensure-lock';
import { assessTranslationQuality, translateArToEn } from '../content-i18n';
import { effectiveAccountStatus } from '../grant-duration';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  assertOwnerOrGranted,
  isPlatformOwnerRow,
} from '../rbac';
import {
  WHATSAPP_SETTINGS_KEY,
  WHATSAPP_DEFAULT_SENDER,
  WHATSAPP_GRAPH_BASE,
  WHATSAPP_GRAPH_VERSION,
  WHATSAPP_SEND_TIMEOUT_MS,
  WHATSAPP_TEMPLATES,
  toE164Egyptian,
  buildActivationPackage,
  embeddedSignupState,
} from './whatsapp-metrics';

/** حقن مرسل واتساب (للاختبار): افتراضيًا fetch الحقيقي. */
export const WHATSAPP_SENDER_TOKEN = 'WHATSAPP_SENDER';
export type WhatsappSenderFn = (args: {
  url: string;
  token: string;
  body: unknown;
}) => Promise<{ ok: boolean; status: number }>;

/** إعدادات واتساب كما تُحفظ في AppConfig (بلا أسرار — التوكن في البيئة). */
export interface WhatsappSettings {
  /** هل القناة مفعّلة (زر «تفعيل»)؟ الافتراضي false. */
  enabled: boolean;
  /** رقم الإرسال كما يراه المالك (11 رقمًا). */
  senderNumber: string;
  /** توكن تحقق الـ webhook — مولّد من الخادم ويُلصق في Meta مرة واحدة. */
  verifyToken: string;
  /** آخر مرة طُلب فيها التفعيل بلا ربط (تدقيق خفيف). */
  activationRequestedAt?: string | null;
}

export const WHATSAPP_DEFAULT_SETTINGS: WhatsappSettings = {
  enabled: false,
  senderNumber: WHATSAPP_DEFAULT_SENDER,
  verifyToken: '',
  activationRequestedAt: null,
};

export class SenderNumberDto {
  @IsString() @MaxLength(32) number!: string;
}

export interface WhatsappSendOpts {
  /** Explicit idempotency key (same event retried = one message). */
  idempotencyKey?: string;
  /** Coalesce key (e.g. order-chat tag): bursts under one key send
   *  at most once per coalesce window. */
  coalesceKey?: string;
  /** Account-security alerts mirror push allowInactive: they pass
   *  the mute/inactive gates (documented exception, P1-6). */
  allowInactive?: boolean;
  titleEn?: string;
  bodyEn?: string;
}

/** Coverage-mail P1-2 caps (env-tunable, sane defaults): a paid
 *  channel must never mirror every chat line / retry / broadcast
 *  recipient without a ceiling. */
function waCap(name: string, dflt: number, max: number, min = 1): number {
  // Notify7: env caps are clamped — a typo'd 10^9 must not delete
  // the paid-channel ceiling, a negative must not lock everyone.
  // Notify8 P1-3: dedupe/coalesce windows also have a floor — a
  // near-zero window let a second send re-claim while the first
  // was still in flight.
  const v = Number(process.env[name]);
  if (!Number.isFinite(v) || v <= 0) return dflt;
  return Math.min(max, Math.max(min, Math.floor(v)));
}
export function whatsappCaps() {
  return {
    perUserHour: waCap('WHATSAPP_PER_USER_HOUR_CAP', 20, 200),
    perUserDay: waCap('WHATSAPP_PER_USER_DAY_CAP', 50, 500),
    globalDay: waCap('WHATSAPP_GLOBAL_DAY_CAP', 1000, 10000),
    dedupeWindowMs: waCap(
      'WHATSAPP_DEDUPE_WINDOW_MS',
      10 * 60_000,
      86_400_000,
      60_000,
    ),
    coalesceWindowMs: waCap(
      'WHATSAPP_COALESCE_WINDOW_MS',
      5 * 60_000,
      3_600_000,
      60_000,
    ),
    // Notify8 P1-2: bounded background concurrency + queue. A
    // broadcast must not launch hundreds of simultaneous Meta
    // calls / DB claim+counter writes, and a hanging Meta must
    // not accumulate unbounded pending promises in memory.
    maxConcurrent: waCap('WHATSAPP_MAX_CONCURRENT', 5, 20),
    maxQueue: waCap('WHATSAPP_MAX_QUEUE', 200, 2000),
  };
}
/** Meta template params reject newlines/tabs/5+ spaces; strip links
 *  already masked upstream, flatten whitespace here (P2-2). */
export function sanitizeWhatsappParam(t: string): string {
  return String(t ?? '')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
}

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);
  // In-memory fallback counters/dedupe (unit fakes / DB counter
  // unavailable). Production path uses atomic app_config counters
  // so caps hold across instances (P2-9).
  private memCounters = new Map<string, number>();
  private memSeen = new Map<string, { at: number; owner: string }>();
  private metrics = { sent: 0, failed: 0, skipped: 0 };
  // Notify8 P1-2: durable metrics are BUFFERED and flushed in
  // aggregate (every 20 events / 60s / status read) — never one
  // app_config write per notification on the same day row.
  private metricBuffer = { sent: 0, failed: 0, skipped: 0 };
  private lastWaCleanupAt = 0;
  private metricTimer: ReturnType<typeof setTimeout> | null = null;
  // Notify8 P1-2: bounded dispatch queue (see enqueueNotification).
  private waQueue: Array<() => Promise<void>> = [];
  private waRunning = 0;
  private waDropped = 0;
  private settingsCache: { at: number; s: WhatsappSettings } | null = null;

  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectDataSource() private ds: DataSource,
    @Optional()
    @Inject(WHATSAPP_SENDER_TOKEN)
    private sender?: WhatsappSenderFn,
  ) {}

  /** الربط مع Meta تم؟ التوكن + رقم الهاتف معرّفان في البيئة. */
  connected(): boolean {
    // Phase8-C: whitespace-only values (a dashboard paste artifact)
    // are not a connection — they used to read as connected, enable
    // succeeded, and every send then failed at Meta.
    return (
      !!(process.env.WHATSAPP_ACCESS_TOKEN ?? '').trim() &&
      !!(process.env.WHATSAPP_PHONE_NUMBER_ID ?? '').trim()
    );
  }

  /** Webhook signature secret present? Required to ENABLE (Phase8-C):
   *  enabled-without-secret fails closed at the webhook (403 to Meta),
   *  so enabling in that state only looks done while Meta receipts
   *  bounce and the webhook risks being disabled by Meta. Sending
   *  capability (connected) stays token+phone only. */
  appSecretConfigured(): boolean {
    return !!(process.env.WHATSAPP_APP_SECRET ?? '').trim();
  }

  /** Coverage-mail P1-3: activation surface is PLATFORM-OWNER ONLY
   *  (admin + owner email, re-read from DB). A delegated
   *  admin.config holder can no longer enable/disable, change the
   *  sender number, or read the verify token. */
  private async assertOwner(user: AuthedUser) {
    // Empty granted list = platform-owner ONLY in rbac semantics.
    await assertOwnerOrGranted(this.ds, user, []);
  }

  private async readSettings(): Promise<WhatsappSettings> {
    const row = await this.config.findOne({
      where: { key: WHATSAPP_SETTINGS_KEY },
    });
    const v = (row?.value ?? {}) as Partial<WhatsappSettings>;
    return {
      ...WHATSAPP_DEFAULT_SETTINGS,
      ...v,
      enabled: v.enabled === true,
      senderNumber:
        typeof v.senderNumber === 'string' && v.senderNumber.trim()
          ? v.senderNumber.trim()
          : WHATSAPP_DEFAULT_SENDER,
      verifyToken: typeof v.verifyToken === 'string' ? v.verifyToken : '',
    };
  }

  private async writeSettings(s: WhatsappSettings): Promise<void> {
    this.settingsCache = null;
    const existing = await this.config.findOne({
      where: { key: WHATSAPP_SETTINGS_KEY },
    });
    if (existing) await this.config.save(Object.assign(existing, { value: s }));
    else
      await this.config.save(
        this.config.create({ key: WHATSAPP_SETTINGS_KEY, value: s }),
      );
  }

  /** توكن تحقق الـ webhook: مولّد مرة واحدة ويُحفظ (بلا إعادة توليد). */
  private async ensureVerifyToken(
    s: WhatsappSettings,
  ): Promise<WhatsappSettings> {
    if (s.verifyToken && s.verifyToken.trim()) return s;
    // Sweep 2026-12-22: two first-uses each generated a token; the
    // loser's returned token was already overwritten in settings.
    return withEnsureAdvisoryLock(
      this.ds,
      'whatsapp-verify-token.ensure',
      async () => {
        const fresh = await this.readSettings();
        if (fresh.verifyToken && fresh.verifyToken.trim()) return fresh;
        const next = {
          ...fresh,
          verifyToken: 'wa-verify-' + randomBytes(16).toString('hex'),
        };
        await this.writeSettings(next);
        return next;
      },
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
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType: 'whatsapp',
        resourceId: 'whatsapp',
        details,
      }),
    );
  }

  private async activationPackageFor(user: AuthedUser, s: WhatsappSettings) {
    const pkg = this.activationPackage(s);
    const db = user?.id
      ? await this.users.findOne({ where: { id: user.id } }).catch(() => null)
      : null;
    if (isPlatformOwnerRow(db)) return pkg;
    // Dynamic-API audit P1-3 (2026-12-21): a delegate holding
    // admin.config could read the webhook verifyToken (and the
    // sender number) from status/check/disable responses. The
    // activation package is the owner's Meta setup material —
    // non-owners see connection state only, never the token.
    return {
      ...pkg,
      verifyToken: '',
      senderNumber: '',
      checklist: pkg.checklist.map((c) =>
        c.key === 'number' ? { ...c, noteAr: undefined } : c,
      ),
    };
  }

  private activationPackage(s: WhatsappSettings) {
    return buildActivationPackage({
      senderNumber: s.senderNumber,
      verifyToken: s.verifyToken,
      connected: this.connected(),
      appSecretConfigured: this.appSecretConfigured(),
      envSenderNumber:
        (process.env.WHATSAPP_SENDER_NUMBER ?? '').trim() || null,
      appId: (process.env.WHATSAPP_APP_ID ?? '').trim() || null,
      publicBackendUrl: process.env.PUBLIC_BACKEND_URL ?? null,
    });
  }

  /** GET /admin/whatsapp/status — الحالة + حزمة التفعيل الجاهزة. */
  async getStatus(user: AuthedUser) {
    await this.assertOwner(user);
    const s = await this.ensureVerifyToken(await this.readSettings());
    return {
      enabled: s.enabled,
      ...(await this.activationPackageFor(user, s)),
      caps: whatsappCaps(),
      metricsSinceBoot: { ...this.metrics },
      queue: {
        running: this.waRunning,
        queued: this.waQueue.length,
        dropped: this.waDropped,
      },
      metricsToday: await this.durableMetricsToday(),
    };
  }

  /** POST /admin/whatsapp/enable — تفعيل بضغطة واحدة.
   *  لو الربط مع Meta لسه متعملش: لا يتغير أي شيء، والرد يحمل حزمة
   *  التفعيل فيفتحها الفرونت في تبويب جديد — الضغطة نفسها هي التي
   *  تفتح صفحة التفعيل. لو متربط: يفعّل فورًا ويُسجَّل في التدقيق. */
  async enable(user: AuthedUser) {
    await this.assertOwner(user);
    const s = await this.ensureVerifyToken(await this.readSettings());
    const pkg = this.activationPackage(s);
    if (!pkg.connected || !pkg.appSecretConfigured) {
      await this.writeSettings({
        ...s,
        activationRequestedAt: new Date().toISOString(),
      });
      return {
        enabled: false,
        ...(await this.activationPackageFor(user, s)),
        needsConnection: true,
        messageAr: !pkg.connected
          ? 'الربط مع Meta لسه متعملش — افتح صفحة التفعيل وأكّد الربط مرة واحدة، وبعدها زر «تفعيل» يفعّل على طول.'
          : 'ناقص سر التطبيق WHATSAPP_APP_SECRET في متغيرات البيئة — من غيره الـ webhook يرفض إشعارات Meta. ضيفه وبعدها زر «تفعيل» يفعّل على طول.',
      };
    }
    if (!s.enabled) {
      await this.writeSettings({ ...s, enabled: true });
      await this.log(user.id, 'whatsapp.enabled', {
        senderNumber: s.senderNumber,
      });
    }
    return {
      enabled: true,
      ...(await this.activationPackageFor(user, s)),
      needsConnection: false,
    };
  }

  /** POST /admin/whatsapp/disable — عدم تفعيل فورًا. */
  async disable(user: AuthedUser) {
    await this.assertOwner(user);
    const s = await this.ensureVerifyToken(await this.readSettings());
    if (s.enabled) {
      await this.writeSettings({ ...s, enabled: false });
      await this.log(user.id, 'whatsapp.disabled', {
        senderNumber: s.senderNumber,
      });
    }
    const pkg = await this.activationPackageFor(user, {
      ...s,
      enabled: false,
    });
    return { enabled: false, ...pkg, needsConnection: !pkg.connected };
  }

  /** POST /admin/whatsapp/sender-number — تغيير رقم الإرسال (المالك بس). */
  async setSenderNumber(user: AuthedUser, number: string) {
    await this.assertOwner(user);
    const clean = String(number || '').replace(/[^0-9+]/g, '');
    if (!/^01[0-9]{9}$/.test(clean)) {
      throw new BadRequestException(
        'رقم المُرسل لازم يكون موبايل مصري 11 رقم يبدأ بـ01',
      );
    }
    const s = await this.ensureVerifyToken(await this.readSettings());
    const prev = s.senderNumber;
    await this.writeSettings({ ...s, senderNumber: clean });
    await this.log(user.id, 'whatsapp.sender_changed', {
      from: prev,
      to: clean,
    });
    return {
      enabled: s.enabled,
      ...(await this.activationPackageFor(user, {
        ...s,
        senderNumber: clean,
      })),
    };
  }

  /** POST /admin/whatsapp/check-connection — أعد قراءة البيئة (زر «تحقق من الربط»). */
  async checkConnection(user: AuthedUser) {
    await this.assertOwner(user);
    const s = await this.ensureVerifyToken(await this.readSettings());
    return {
      enabled: s.enabled,
      ...(await this.activationPackageFor(user, s)),
    };
  }

  /** تحقق الـ webhook: يرد التحدي فقط لو الوضع والتوكن صحيحان. */
  async verifyWebhook(
    mode: string | undefined,
    token: string | undefined,
    challenge: string | undefined,
  ): Promise<string | null> {
    if (mode !== 'subscribe' || !challenge) return null;
    const s = await this.readSettings();
    if (!s.verifyToken || !token) return null;
    // Audit-api-edge (LOW): timing-safe compare.
    const a = Buffer.from(token);
    const b = Buffer.from(s.verifyToken);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return challenge;
  }

  /** Audit-api-edge (LOW): Meta signs webhook POSTs with
   *  X-Hub-Signature-256 (HMAC-SHA256 of the raw body, app
   *  secret). The signature MUST verify; without the secret the
   *  webhook fails closed always (coverage-mail P2-12). */
  verifyWebhookSignature(
    rawBody: Buffer | undefined,
    header: string | undefined,
  ): Promise<boolean> {
    const secret = (process.env.WHATSAPP_APP_SECRET ?? '').trim();
    // Coverage-mail P2-12: no secret = fail closed ALWAYS (the old
    // disabled+unconfigured 200 hid misconfiguration). Meta setup
    // uses the GET challenge, not unsigned POSTs.
    if (!secret) return Promise.resolve(false);
    if (!rawBody || !header?.startsWith('sha256='))
      return Promise.resolve(false);
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const given = header.slice('sha256='.length).trim().toLowerCase();
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return Promise.resolve(a.length === b.length && timingSafeEqual(a, b));
  }

  /** صفحة عودة الـ Embedded Signup — عامة بلا حراس (Meta يعيد توجيه
   *  المتصفح إليها بعد الموافقة). الكود لا يُسجَّل أبدًا ولا يُعاد
   *  عرضه: رمز لمرة واحدة قصير العمر، وتبادله يحتاج سر التطبيق
   *  (متغير بيئة) فلا يتم هنا — الصفحة توجه المالك للخطوات المتبقية
   *  فقط (توكن + رقم هاتف في بيئة Railway، ثم «تحقق من الربط»). */
  async embeddedSignupReturnPage(q: {
    code?: string;
    state?: string;
    error?: string;
  }): Promise<{ status: number; html: string }> {
    const wrap = (title: string, body: string) =>
      '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>' +
      title +
      '</title></head>' +
      '<body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.8"><h1>' +
      title +
      '</h1><p>' +
      body +
      '</p></body></html>';
    if (q.error) {
      return {
        status: 200,
        html: wrap(
          'عملية الربط اتلغت في Meta',
          'لم يكتمل الربط عشان العملية اتلغت في Meta. ارجع إلى لوحة المالك في المنصة واضغط «تفعيل» من جديد لإعادة المحاولة.',
        ),
      };
    }
    const s = await this.readSettings().catch(() => null);
    if (
      !s?.verifyToken ||
      q.state !== embeddedSignupState(s.verifyToken) ||
      !q.code
    ) {
      return {
        status: 403,
        html: wrap(
          'رابط غير صالح',
          'رابط العودة غير صحيح. ارجع إلى لوحة المالك في المنصة واضغط «تفعيل» من جديد.',
        ),
      };
    }
    return {
      status: 200,
      html: wrap(
        'تم استلام رمز التفعيل من Meta',
        'وصلنا رد Meta بنجاح. لإكمال الربط: (1) من WhatsApp Manager انسخ رقم الهاتف (phone_number_id) وتوكن الوصول (access token)، (2) ضعهما في متغيرات بيئة Railway (WHATSAPP_ACCESS_TOKEN وWHATSAPP_PHONE_NUMBER_ID)، (3) ارجع إلى لوحة المالك واضغط «تحقق من الربط» وبعدها «تفعيل». وأخيرًا وافق على قالب «diarbnegm_update» في WhatsApp Manager حتى تصل رسايل المعاملات.',
      ),
    };
  }

  private async defaultSender(args: {
    url: string;
    token: string;
    body: unknown;
  }): Promise<{ ok: boolean; status: number }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), WHATSAPP_SEND_TIMEOUT_MS);
    try {
      const res = await fetch(args.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + args.token,
        },
        body: JSON.stringify(args.body),
        signal: ctrl.signal,
        // Adv5-sec P2-4: fixed-host fetch must never follow a
        // redirect with the bearer token/body (pinned fetch
        // refuses redirects; be consistent).
        redirect: 'error',
      });
      return { ok: res.ok, status: res.status };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Atomic cross-instance counter in app_config (no schema
   *  change): INSERT .. ON CONFLICT increment RETURNING. Falls back
   *  to a bounded in-memory counter when no queryable DS (unit
   *  fakes) — production always has the DS. Returns new count. */
  private async bumpCounter(key: string): Promise<number> {
    const ds = this.ds as unknown as {
      query?: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    if (ds && typeof ds.query === 'function') {
      const rows = (await ds.query(
        `INSERT INTO app_config (key, value, description)
         VALUES ($1, '{"n":1}'::jsonb, 'whatsapp rate counter')
         ON CONFLICT (key) DO UPDATE
           SET value = jsonb_build_object('n', COALESCE((app_config.value->>'n')::int,0)+1),
               "updatedAt" = now()
         RETURNING (value->>'n')::int AS n`,
        [key],
      )) as Array<{ n?: number }>;
      return Number(returningRows<{ n?: number }>(rows)[0]?.n ?? 1);
    }
    const n = (this.memCounters.get(key) ?? 0) + 1;
    this.memCounters.set(key, n);
    if (this.memCounters.size > 5000) {
      // Evict oldest half, never clear-all (P2-9).
      let i = 0;
      for (const k of this.memCounters.keys()) {
        if (++i > 2500) break;
        this.memCounters.delete(k);
      }
    }
    return n;
  }

  /** Notify8 P1-2: aggregate metric flush — one atomic increment
   *  by delta instead of one write per event. */
  private async bumpCounterBy(key: string, delta: number): Promise<void> {
    if (delta <= 0) return;
    const ds = this.ds as unknown as {
      query?: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    if (ds && typeof ds.query === 'function') {
      await ds.query(
        `INSERT INTO app_config (key, value, description)
         VALUES ($1, jsonb_build_object('n', $2::int), 'whatsapp rate counter')
         ON CONFLICT (key) DO UPDATE
           SET value = jsonb_build_object('n', COALESCE((app_config.value->>'n')::int,0)+$2::int),
               "updatedAt" = now()`,
        [key, delta],
      );
      return;
    }
    this.memCounters.set(key, (this.memCounters.get(key) ?? 0) + delta);
  }

  /** Dedupe/idempotency claim with an ownership token (Notify8
   *  P1-3): returns the token when this caller owns the claim,
   *  null when a live claim blocks. Release is conditional on
   *  the token, so a slow first send can never delete a second
   *  send's re-claim. */
  private async claimOnce(
    key: string,
    windowMs: number,
  ): Promise<string | null> {
    const owner = randomBytes(12).toString('hex');
    const ds = this.ds as unknown as {
      query?: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    if (ds && typeof ds.query === 'function') {
      const rows = (await ds.query(
        `INSERT INTO app_config (key, value, description)
         VALUES ($1, jsonb_build_object('at', $2::bigint, 'owner', $4::text), 'whatsapp dedupe claim')
         ON CONFLICT (key) DO UPDATE
           SET value = jsonb_build_object('at', $2::bigint, 'owner', $4::text), "updatedAt" = now()
           WHERE COALESCE((app_config.value->>'at')::bigint,0) < $2::bigint - $3::bigint
         RETURNING key`,
        [key, Date.now(), windowMs, owner],
      )) as unknown[];
      // Retention proof 2026-12-22: DETERMINISTIC cleanup (was
      // 1%-probabilistic — at low WhatsApp volume old wa-claim/
      // wa-rate/wa-metrics rows could sit for weeks). First claim
      // per process per 6h runs it; failure re-arms. claimOnce is
      // only reached on the enabled+connected path, so WhatsApp
      // OFF still means ZERO durable writes (no cleanup delete
      // either; stale rows are swept on the next enabled claim).
      // Retention window (35 days) is a TEMPORARY decision pending
      // Hassan/Ahmed retention-policy sign-off.
      if (Date.now() - this.lastWaCleanupAt > 6 * 3600_000) {
        this.lastWaCleanupAt = Date.now();
        void ds
          .query(
            `DELETE FROM app_config
              WHERE (key LIKE 'wa-claim:%' OR key LIKE 'wa-rate:%' OR key LIKE 'wa-metrics:%')
                AND "updatedAt" < now() - interval '35 days'`,
            [],
          )
          .catch(() => {
            this.lastWaCleanupAt = 0;
          });
      }
      return returningRows(rows).length > 0 ? owner : null;
    }
    const now = Date.now();
    const prev = this.memSeen.get(key);
    if (prev && now - prev.at < windowMs) return null;
    this.memSeen.set(key, { at: now, owner });
    if (this.memSeen.size > 5000) {
      let i = 0;
      for (const k of this.memSeen.keys()) {
        if (++i > 2500) break;
        this.memSeen.delete(k);
      }
    }
    return owner;
  }

  /** Notify7 P2-1: release a claim/counter taken for a send that
   *  was refused by a later cap or failed at Meta, so a legitimate
   *  retry is not rejected as duplicate and quota is not burned
   *  by a message that never went out. */
  private async releaseClaim(key: string, owner?: string): Promise<void> {
    const ds = this.ds as unknown as {
      query?: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    try {
      if (ds && typeof ds.query === 'function') {
        // Notify8 P1-3: delete ONLY our own claim.
        if (owner)
          await ds.query(
            "DELETE FROM app_config WHERE key = $1 AND value->>'owner' = $2",
            [key, owner],
          );
      } else if (!owner || this.memSeen.get(key)?.owner === owner) {
        this.memSeen.delete(key);
      }
    } catch (e) {
      this.logger.warn(
        `WhatsApp claim release failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
    }
  }
  private async decrementCounter(key: string): Promise<void> {
    const ds = this.ds as unknown as {
      query?: (sql: string, params: unknown[]) => Promise<unknown>;
    };
    try {
      if (ds && typeof ds.query === 'function') {
        await ds.query(
          `UPDATE app_config
              SET value = jsonb_build_object('n', GREATEST(COALESCE((value->>'n')::int,0)-1,0)),
                  "updatedAt" = now()
            WHERE key = $1`,
          [key],
        );
      } else {
        this.memCounters.set(
          key,
          Math.max(0, (this.memCounters.get(key) ?? 0) - 1),
        );
      }
    } catch (e) {
      this.logger.warn(
        `WhatsApp counter release failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
    }
  }
  /** Notify7 P2-10 + Notify8 P1-2: durable daily metrics, but
   *  buffered/aggregated — the old per-event write put a
   *  serialised app_config update on EVERY notification (even
   *  skipped ones while the channel was OFF). Flush at 20
   *  buffered events, after 60s, or before a status read.
   *  A failed flush re-buffers instead of losing the count. */
  private recordMetric(kind: 'sent' | 'failed' | 'skipped'): void {
    this.metricBuffer[kind]++;
    const total =
      this.metricBuffer.sent +
      this.metricBuffer.failed +
      this.metricBuffer.skipped;
    if (total >= 20) {
      void this.flushMetrics();
      return;
    }
    if (!this.metricTimer) {
      this.metricTimer = setTimeout(() => {
        this.metricTimer = null;
        void this.flushMetrics();
      }, 60_000);
      this.metricTimer.unref?.();
    }
  }
  async flushMetrics(): Promise<void> {
    const buf = { ...this.metricBuffer };
    if (!buf.sent && !buf.failed && !buf.skipped) return;
    this.metricBuffer = { sent: 0, failed: 0, skipped: 0 };
    const day = new Date().toISOString().slice(0, 10);
    try {
      for (const kind of ['sent', 'failed', 'skipped'] as const) {
        if (buf[kind])
          await this.bumpCounterBy(`wa-metrics:${day}:${kind}`, buf[kind]);
      }
    } catch (e) {
      this.metricBuffer.sent += buf.sent;
      this.metricBuffer.failed += buf.failed;
      this.metricBuffer.skipped += buf.skipped;
      this.logger.warn(
        `WhatsApp metric flush failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
    }
  }
  async durableMetricsToday(): Promise<{
    day: string;
    sent: number;
    failed: number;
    skipped: number;
    /** Notify8 P2-7: false = DB read failed; zeros are NOT
     *  "no cost today", they are unknown. */
    available: boolean;
  }> {
    await this.flushMetrics();
    const day = new Date().toISOString().slice(0, 10);
    let available = true;
    const read = async (kind: string): Promise<number> => {
      const ds = this.ds as unknown as {
        query?: (sql: string, params: unknown[]) => Promise<unknown>;
      };
      const key = `wa-metrics:${day}:${kind}`;
      if (ds && typeof ds.query === 'function') {
        try {
          const rows = (await ds.query(
            `SELECT (value->>'n')::int AS n FROM app_config WHERE key = $1`,
            [key],
          )) as Array<{ n?: number }>;
          return Number(rows?.[0]?.n ?? 0);
        } catch {
          available = false;
          return 0;
        }
      }
      return this.memCounters.get(key) ?? 0;
    };
    const sent = await read('sent');
    const failed = await read('failed');
    const skipped = await read('skipped');
    return { day, sent, failed, skipped, available };
  }

  private skip(reason: string) {
    this.metrics.skipped++;
    // Notify8 P1-2: OFF / not-connected / no-secret = ZERO durable
    // cost. Only skips on an enabled, connected channel (muted,
    // duplicate, caps…) enter the buffered durable metrics.
    if (
      reason !== 'disabled' &&
      reason !== 'not-connected' &&
      reason !== 'app-secret-missing'
    )
      this.recordMetric('skipped');
    return { ok: false, skipped: reason };
  }

  /** Notify8 P1-2: bounded background dispatch. Push fan-out
   *  enqueues here instead of launching every send at once;
   *  at most maxConcurrent run, at most maxQueue wait, excess
   *  is dropped loudly (in-memory count + log, no DB write) —
   *  the bell row is already durable, WhatsApp is best-effort. */
  enqueueNotification(
    userId: string,
    titleAr: string,
    bodyAr: string,
    opts: WhatsappSendOpts = {},
  ): { queued: boolean; dropped?: boolean } {
    const caps = whatsappCaps();
    if (this.waQueue.length >= caps.maxQueue) {
      this.waDropped++;
      this.metrics.skipped++;
      this.logger.warn(
        `WhatsApp dispatch queue full (${caps.maxQueue}) — notification dropped (bell row durable)`,
      );
      return { queued: false, dropped: true };
    }
    this.waQueue.push(async () => {
      await this.sendNotification(userId, titleAr, bodyAr, opts).catch(
        (e: unknown) => {
          this.logger.warn(
            `WhatsApp queued dispatch failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
          );
        },
      );
    });
    this.pumpQueue();
    return { queued: true };
  }
  private pumpQueue(): void {
    const caps = whatsappCaps();
    while (this.waRunning < caps.maxConcurrent && this.waQueue.length) {
      const job = this.waQueue.shift()!;
      this.waRunning++;
      void job().finally(() => {
        this.waRunning--;
        this.pumpQueue();
      });
    }
  }
  /** Test/ops visibility into the bounded queue. */
  queueState(): { running: number; queued: number; dropped: number } {
    return {
      running: this.waRunning,
      queued: this.waQueue.length,
      dropped: this.waDropped,
    };
  }

  /** أرسل قالبًا لمستلم E.164 — لا يرمي أبدًا (يرجع النتيجة).
   *  Coverage-mail P2-5/P1-3: the gate lives HERE too — enabled +
   *  connected + app secret are all mandatory at send time, so no
   *  future caller can bypass activation by calling sendTemplate. */
  async sendTemplate(
    toE164: string,
    templateName: string,
    params: string[],
    language: 'ar' | 'en' = 'ar',
  ): Promise<{
    ok: boolean;
    skipped?: string;
    error?: string;
    /** Notify8 P1-3: true when Meta may have accepted the
     *  message (timeout / 5xx / network) — the caller must KEEP
     *  the dedupe claim and counters, never release for retry. */
    ambiguous?: boolean;
  }> {
    const s = await this.readSettings().catch(() => null);
    if (!s?.enabled) return this.skip('disabled');
    if (!this.connected()) return this.skip('not-connected');
    if (!this.appSecretConfigured()) return this.skip('app-secret-missing');
    const phoneNumberId = (
      process.env.WHATSAPP_PHONE_NUMBER_ID as string
    ).trim();
    const token = (process.env.WHATSAPP_ACCESS_TOKEN as string).trim();
    const url =
      WHATSAPP_GRAPH_BASE +
      '/' +
      WHATSAPP_GRAPH_VERSION +
      '/' +
      phoneNumberId +
      '/messages';
    const body = {
      messaging_product: 'whatsapp',
      to: toE164,
      type: 'template',
      template: {
        name: templateName,
        language: { code: language },
        components: [
          {
            type: 'body',
            parameters: params.map((t) => ({
              type: 'text',
              text: sanitizeWhatsappParam(t) || '—',
            })),
          },
        ],
      },
    };
    try {
      const send =
        this.sender ??
        ((a: { url: string; token: string; body: unknown }) =>
          this.defaultSender(a));
      const res = await send({ url, token, body });
      if (!res.ok) {
        this.metrics.failed++;
        this.recordMetric('failed');
        // P2-4: failure is visible (status only — never phone/text).
        this.logger.warn(
          `WhatsApp send failed: meta-http-${res.status} template=${templateName} lang=${language}`,
        );
        // Notify8 P1-3: 4xx (except 408) is a confirmed refusal —
        // Meta did not accept it, releasing the claim is safe.
        // 408/5xx may mean accepted-then-failed: ambiguous.
        const ambiguous = res.status === 408 || res.status >= 500;
        return { ok: false, error: 'meta-http-' + res.status, ambiguous };
      }
      this.metrics.sent++;
      this.recordMetric('sent');
      return { ok: true };
    } catch (e) {
      this.metrics.failed++;
      this.recordMetric('failed');
      this.logger.warn(
        `WhatsApp send failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
      // Timeout/network: the request may have reached Meta.
      return { ok: false, error: 'send-failed', ambiguous: true };
    }
  }

  /** أرسل إشعارًا لمستخدم عبر واتساب — بوابة كل إشعارات المنصة
   *  (تُستدعى من PushService.sendToUser فتغطي كل الوحدات + البث).
   *  best-effort: مغلق/غير متربط/بلا رقم = تخطٍّ، وأي فشل لا يرمي.
   *  Coverage-mail: كتم OFF يفشل مغلقًا عند خطأ قراءة التفضيل
   *  (P1-6)، وحدود معدل/تجميع/dedupe/idempotency قبل أي إرسال
   *  مدفوع (P1-2)، ولغة المستلم تحسم نسخة القالب (P2-1). */
  async sendNotification(
    userId: string,
    titleAr: string,
    bodyAr: string,
    opts: WhatsappSendOpts = {},
  ): Promise<{
    ok: boolean;
    skipped?: string;
    error?: string;
    ambiguous?: boolean;
  }> {
    let undoClaim: (() => Promise<void>) | null = null;
    try {
      const s = await this.readSettings();
      if (!s.enabled) return this.skip('disabled');
      if (!this.connected()) return this.skip('not-connected');
      if (!this.appSecretConfigured()) return this.skip('app-secret-missing');
      const u = await this.users.findOne({ where: { id: userId } });
      if (!u) return this.skip('no-user');
      if (
        !opts.allowInactive &&
        effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active'
      ) {
        return this.skip('inactive');
      }
      if (!opts.allowInactive) {
        // Fail CLOSED on preference read error: a user who muted
        // WhatsApp must not receive it during a partial DB outage.
        let pref: { value?: unknown } | null;
        try {
          pref = await this.config.findOne({
            where: { key: `notif-pref:${userId}` },
          });
        } catch {
          return this.skip('pref-read-failed');
        }
        const v = (pref?.value ?? {}) as Record<string, unknown>;
        if (v.whatsappEnabled === false) return this.skip('muted');
      }
      const to = u.phone ? toE164Egyptian(u.phone) : null;
      if (!to) return this.skip('no-phone');
      const caps = whatsappCaps();
      // Dedupe/idempotency/coalesce claims BEFORE counters so a
      // duplicate never burns quota. Notify7 P2-1: the claim and
      // every counter taken are RELEASED if a later cap refuses
      // or Meta fails — a legitimate retry must not be rejected
      // as duplicate for 10min/24h, and sequential counters must
      // not burn hour/day quota on a global-day refusal.
      const hash = (x: string) =>
        createHash('sha256').update(x).digest('hex').slice(0, 32);
      const claimKey = opts.idempotencyKey
        ? `wa-claim:idem:${hash(userId + ':' + opts.idempotencyKey)}`
        : opts.coalesceKey
          ? `wa-claim:coal:${hash(userId + ':' + opts.coalesceKey)}`
          : `wa-claim:content:${hash(userId + '\n' + titleAr + '\n' + bodyAr)}`;
      const claimWindow = opts.idempotencyKey
        ? 24 * 3600_000
        : opts.coalesceKey
          ? caps.coalesceWindowMs
          : caps.dedupeWindowMs;
      const claimOwner = await this.claimOnce(claimKey, claimWindow);
      if (!claimOwner)
        return this.skip(opts.coalesceKey ? 'coalesced' : 'duplicate');
      const now = new Date();
      const day = now.toISOString().slice(0, 10);
      const hour = now.toISOString().slice(0, 13);
      const counterKeys = [
        `wa-rate:u:${userId}:h:${hour}`,
        `wa-rate:u:${userId}:d:${day}`,
        `wa-rate:g:d:${day}`,
      ];
      const counterCaps = [caps.perUserHour, caps.perUserDay, caps.globalDay];
      const counterReasons = [
        'rate-limited-user-hour',
        'rate-limited-user-day',
        'rate-limited-global-day',
      ];
      const taken: string[] = [];
      const releaseAll = async () => {
        await this.releaseClaim(claimKey, claimOwner);
        for (const k of taken) await this.decrementCounter(k);
      };
      undoClaim = releaseAll;
      for (let i = 0; i < counterKeys.length; i++) {
        // Notify8 P1-3: a counter counts as taken ONLY after its
        // bump succeeded — decrementing a bump that threw stole
        // quota from other sends.
        const n = await this.bumpCounter(counterKeys[i]);
        taken.push(counterKeys[i]);
        if (n > counterCaps[i]) {
          await releaseAll();
          return this.skip(counterReasons[i]);
        }
      }
      // Language: English-preference user gets English params +
      // en template version when a quality translation exists;
      // otherwise Arabic (original, never hidden).
      let lang: 'ar' | 'en' = 'ar';
      let title = titleAr;
      let body = bodyAr;
      if ((u as { preferredLang?: string }).preferredLang === 'en') {
        const tEn =
          opts.titleEn ||
          (assessTranslationQuality(titleAr, 'en').complete
            ? translateArToEn(titleAr)
            : '');
        const bEn =
          opts.bodyEn ||
          (assessTranslationQuality(bodyAr, 'en').complete
            ? translateArToEn(bodyAr)
            : '');
        if (tEn && bEn) {
          lang = 'en';
          title = tEn;
          body = bEn;
        }
      }
      const sent = await this.sendTemplate(
        to,
        WHATSAPP_TEMPLATES[0].name,
        [maskPrivateForPush(title), maskPrivateForPush(body)],
        lang,
      );
      // Notify8 P1-3: release ONLY on a confirmed non-send
      // (pre-send skip or Meta 4xx refusal). An ambiguous
      // failure keeps claim + counters: the message may already
      // be delivered, and a retry must not send a second paid
      // copy or re-consume the cap.
      if (!sent.ok && !sent.ambiguous) await releaseAll();
      return sent;
    } catch (e) {
      // Exceptions before the Meta call (settings/user/counter
      // reads) are confirmed non-sends — release. sendTemplate
      // itself never throws (it classifies ambiguity above).
      if (undoClaim) await undoClaim();
      this.metrics.failed++;
      this.recordMetric('failed');
      this.logger.warn(
        `WhatsApp notification failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
      return { ok: false, error: 'send-failed' };
    }
  }
}

@Controller('admin/whatsapp')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class WhatsappController {
  constructor(private svc: WhatsappService) {}

  @Get('status') status(@CurrentUser() u: AuthedUser) {
    return this.svc.getStatus(u);
  }

  @Post('enable')
  @HttpCode(200)
  enable(@CurrentUser() u: AuthedUser) {
    return this.svc.enable(u);
  }

  @Post('disable')
  @HttpCode(200)
  disable(@CurrentUser() u: AuthedUser) {
    return this.svc.disable(u);
  }

  @Post('sender-number')
  @HttpCode(200)
  setSenderNumber(@CurrentUser() u: AuthedUser, @Body() dto: SenderNumberDto) {
    return this.svc.setSenderNumber(u, dto.number);
  }

  @Post('check-connection')
  @HttpCode(200)
  checkConnection(@CurrentUser() u: AuthedUser) {
    return this.svc.checkConnection(u);
  }
}

/** Webhook واتساب — عام بلا حراس (Meta يستدعيه من الخارج).
 *  GET للتحقق (hub.challenge)، وPOST يستقبل إيصالات التسليم/القراءة
 *  والرسائل الواردة ويرد 200 — بلا رد تلقائي وبلا تخزين. */
@Controller('whatsapp/webhook')
export class WhatsappWebhookController {
  constructor(private svc: WhatsappService) {}

  @Get()
  async verify(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    const ok = await this.svc.verifyWebhook(mode, token, challenge);
    if (ok === null) return res.status(403).send('Forbidden');
    return res.status(200).send(ok);
  }

  @Post()
  async receive(
    @Body() _body: unknown,
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ) {
    const ok = await this.svc.verifyWebhookSignature(
      req?.rawBody,
      Array.isArray(req?.headers?.['x-hub-signature-256'])
        ? req.headers['x-hub-signature-256'][0]
        : req?.headers?.['x-hub-signature-256'],
    );
    if (!ok) return res.status(403).json({ received: false });
    return res.status(200).json({ received: true });
  }
}

/** عودة الـ Embedded Signup — عامة بلا حراس (Meta يعيد توجيه
 *  المتصفح إليها بعد الموافقة). الكود لا يُسجَّل ولا يُعرض. */
@Controller('whatsapp')
export class WhatsappEmbeddedSignupController {
  constructor(private svc: WhatsappService) {}

  @Get('embedded-signup-return')
  async embeddedSignupReturn(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ) {
    const page = await this.svc.embeddedSignupReturnPage({
      code,
      state,
      error,
    });
    return res
      .status(page.status)
      .type('text/html; charset=utf-8')
      .send(page.html);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([AppConfig, AuditLog, User])],
  controllers: [
    WhatsappController,
    WhatsappWebhookController,
    WhatsappEmbeddedSignupController,
  ],
  providers: [WhatsappService],
  exports: [WhatsappService],
})
export class WhatsappModule {}
