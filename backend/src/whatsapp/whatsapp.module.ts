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
} from '@nestjs/common';
import {
  TypeOrmModule,
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { IsString, MaxLength } from 'class-validator';
import { randomBytes, createHmac, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import { AppConfig, AuditLog, User } from '../entities';
import { maskPrivateForPush } from '../push/push.module';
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

@Injectable()
export class WhatsappService {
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

  /** المالك وحده (الدور admin في قاعدة البيانات) — نفس قاعدة setConfig. */
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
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
    const next = {
      ...s,
      verifyToken: 'wa-verify-' + randomBytes(16).toString('hex'),
    };
    await this.writeSettings(next);
    return next;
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
      appId: (process.env.WHATSAPP_APP_ID ?? '').trim() || null,
      publicBackendUrl: process.env.PUBLIC_BACKEND_URL ?? null,
    });
  }

  /** GET /admin/whatsapp/status — الحالة + حزمة التفعيل الجاهزة. */
  async getStatus(user: AuthedUser) {
    await this.assertOwner(user, 'admin.config');
    const s = await this.ensureVerifyToken(await this.readSettings());
    return {
      enabled: s.enabled,
      ...(await this.activationPackageFor(user, s)),
    };
  }

  /** POST /admin/whatsapp/enable — تفعيل بضغطة واحدة.
   *  لو الربط مع Meta لسه متعملش: لا يتغير أي شيء، والرد يحمل حزمة
   *  التفعيل فيفتحها الفرونت في تبويب جديد — الضغطة نفسها هي التي
   *  تفتح صفحة التفعيل. لو متربط: يفعّل فورًا ويُسجَّل في التدقيق. */
  async enable(user: AuthedUser) {
    await this.assertOwner(user, 'admin.config');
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
    await this.assertOwner(user, 'admin.config');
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
    await this.assertOwner(user, 'admin.config');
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
    await this.assertOwner(user, 'admin.config');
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
   *  secret). When WHATSAPP_APP_SECRET is configured the
   *  signature MUST verify. When WhatsApp is enabled without
   *  the secret, fail closed — an enabled webhook must never
   *  accept unsigned posts. Disabled + unconfigured keeps the
   *  current no-op 200 so Meta's setup probes still pass. */
  async verifyWebhookSignature(
    rawBody: Buffer | undefined,
    header: string | undefined,
  ): Promise<boolean> {
    const secret = (process.env.WHATSAPP_APP_SECRET ?? '').trim();
    if (!secret) {
      const s = await this.readSettings();
      return !s.enabled;
    }
    if (!rawBody || !header?.startsWith('sha256=')) return false;
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const given = header.slice('sha256='.length).trim().toLowerCase();
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** صفحة عودة الـ Embedded Signup — عامة بلا حراس (Meta يعيد توجيه
   *  المتصفح إليها بعد الموافقة). الكود لا يُسجَّل أبدًا ولا يُعاد
   *  عرضه: رمز لمرة واحدة قصير العمر، وتبادله يحتاج سر التطبيق
   *  (متغير بيئة) فلا يتم هنا — الصفحة توجه المالك للخطوات المتبقية
   *  فقط (توكن + رقم هاتف في بيئة Railway، ثم «تحقق من الربط»). */
  embeddedSignupReturnPage(q: {
    code?: string;
    state?: string;
    error?: string;
  }): { status: number; html: string } {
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
    if (q.state !== 'whatsapp-activation' || !q.code) {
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
      });
      return { ok: res.ok, status: res.status };
    } finally {
      clearTimeout(timer);
    }
  }

  /** أرسل قالبًا لمستلم E.164 — لا يرمي أبدًا (يرجع النتيجة). */
  async sendTemplate(
    toE164: string,
    templateName: string,
    params: string[],
  ): Promise<{ ok: boolean; skipped?: string; error?: string }> {
    if (!this.connected()) return { ok: false, skipped: 'not-connected' };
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
        language: { code: 'ar' },
        components: [
          {
            type: 'body',
            parameters: params.map((t) => ({
              type: 'text',
              text: String(t).slice(0, 1000),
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
      if (!res.ok) return { ok: false, error: 'meta-http-' + res.status };
      return { ok: true };
    } catch {
      return { ok: false, error: 'send-failed' };
    }
  }

  /** أرسل إشعارًا لمستخدم عبر واتساب — البوابة التي يستدعيها notify().
   *  best-effort تمامًا: مغلق/غير متربط/بلا رقم = تخطٍّ صامت، وأي فشل
   *  لا يرمي — الانتقال الذي استدعى الإشعار لا يتأثر أبدًا. */
  async sendNotification(
    userId: string,
    titleAr: string,
    bodyAr: string,
  ): Promise<{ ok: boolean; skipped?: string; error?: string }> {
    try {
      const s = await this.readSettings();
      if (!s.enabled) return { ok: false, skipped: 'disabled' };
      if (!this.connected()) return { ok: false, skipped: 'not-connected' };
      const u = await this.users.findOne({ where: { id: userId } });
      // Notify-extra P1-3: suspended/banned accounts stop receiving
      // WhatsApp too (same gate as push).
      if (
        u &&
        effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active'
      ) {
        return { ok: false, skipped: 'inactive' };
      }
      // Notify-extra P2-8: per-user WhatsApp mute preference.
      try {
        const pref = await this.config.findOne({
          where: { key: `notif-pref:${userId}` },
        });
        const v = (pref?.value ?? {}) as Record<string, unknown>;
        if (v.whatsappEnabled === false) {
          return { ok: false, skipped: 'muted' };
        }
      } catch {
        /* preference read failure never blocks */
      }
      const to = u?.phone ? toE164Egyptian(u.phone) : null;
      if (!to) return { ok: false, skipped: 'no-phone' };
      // Notify-extra P1-2: WhatsApp preview is a lock screen AND
      // Meta processes the text — it must get the FULL private
      // masking (quoted names/addresses/codes/medicines), not the
      // phone/payment-only mask it used before. Bell stays full.
      return await this.sendTemplate(to, WHATSAPP_TEMPLATES[0].name, [
        maskPrivateForPush(titleAr),
        maskPrivateForPush(bodyAr),
      ]);
    } catch {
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
  embeddedSignupReturn(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ) {
    const page = this.svc.embeddedSignupReturnPage({ code, state, error });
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
