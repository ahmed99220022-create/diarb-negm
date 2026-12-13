// R55 — Web Push notifications via VAPID (RFC 8030 / RFC 8292).
//
// WHY VAPID, WHY NOT A VENDOR: the browser vendors run the push
// services themselves (Google FCM for Chrome, Mozilla for Firefox,
// Apple for Safari) and delivering to them is FREE with no account
// and no registration — the sender only proves its identity with a
// VAPID P-256 key pair it generates itself. So the app needs no
// OneSignal / Firebase project at all: the backend stores each
// browser's PushSubscription (endpoint + encryption keys) and POSTs
// an encrypted payload to the endpoint; the vendor's push service
// wakes the service worker, which shows the notification. The only
// setup is one local command — `npx web-push generate-vapid-keys` —
// and three Railway env vars (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY /
// VAPID_SUBJECT). No signup, no card, no new account in Ahmed's name.
//
// GITHUB PAGES SUBPATH: the frontend lives at /diarb-negm/, so the
// service worker is registered as ./sw.js with scope ./ — the
// default scope follows the script directory, which is exactly the
// app's subpath. (Registering /sw.js would 404 on the project site.)
//
// iOS CAVEAT: on iPhone/iPad web push works only in a Home Screen web
// app (iOS 16.4+, manifest display standalone) — a Safari tab cannot
// subscribe. The frontend shows an Add-to-Home-Screen hint on iOS.
//
// NOT CONFIGURED = 503, NEVER A CRASH: with no VAPID env vars the
// public-key endpoint reports {configured:false} and every mutating
// endpoint answers 503 push-not-configured; the app otherwise works.
import {
  Module, Injectable, Controller, Get, Post, Delete, Body, Sse,
  UseGuards, BadRequestException, ServiceUnavailableException,
  Inject, Optional, Logger, MessageEvent,
} from '@nestjs/common';
import { Observable, Subject, interval, merge, map, finalize, takeUntil } from 'rxjs';
import { TypeOrmModule } from '@nestjs/typeorm';
import { arabicDiagnosticError } from '../http-exception-filter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsUrl, IsObject, ValidateNested, MinLength, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';
import * as webpush from 'web-push';
import { PushSubscription } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { createHash } from 'crypto';
import { eventBusFromEnv, type EventBus } from '../scale/pubsub';
import { sharedQueue, type JobQueue } from '../scale/queue';

/** DI token for the push sender so unit tests can substitute a fake
 *  without touching the network. Production factory wraps the real
 *  web-push sender and applies the VAPID details on every send
 *  (setVapidDetails is idempotent — it only sets module globals). */
export const PUSH_SENDER_TOKEN = 'R55_PUSH_SENDER';
export type PushSenderFn = (
  subscription: webpush.PushSubscription,
  payload: string,
  options?: webpush.RequestOptions,
) => Promise<webpush.SendResult>;

export class PushKeysDto {
  @IsString() @MinLength(10) @MaxLength(1000) p256dh!: string;
  @IsString() @MinLength(10) @MaxLength(1000) auth!: string;
}

export class SubscribeDto {
  @IsString() @MaxLength(2000) @IsUrl({ require_protocol: true, protocols: ['https'] }) endpoint!: string;
  @IsObject() @ValidateNested() @Type(() => PushKeysDto) keys!: PushKeysDto;
  @IsOptional() @IsString() @MaxLength(300) userAgent?: string;
}

export class UnsubscribeDto {
  @IsString() @MaxLength(2000) @IsUrl({ require_protocol: true, protocols: ['https'] }) endpoint!: string;
}

/** تدقيق أمني 2026-12-12 — SSRF عبر نقطة نهاية الـpush: الاشتراك كان
 *  يقبل أي http(s) URL، والخادم بعدها يبعت POST بجسم مشفّر + ترويسات
 *  VAPID لأي عنوان يختاره المستخدم (169.254.169.254، localhost،
 *  شبكة Railway الداخلية…). نقاط نهاية Web Push الحقيقية لا تصدر إلا
 *  عن خدمات المتصفحات نفسها، فقائمة السماح هي الجذر: مضيفات خدمات
 *  الإشعارات المعروفة فقط، https فقط، بلا بيانات اعتماد في الرابط
 *  وبلا منفذ غير 443 وبلا عناوين IP. تُطبَّق عند الاشتراك وعند كل
 *  إرسال (صفوف قديمة مخزنة قبل الإصلاح لا تُستخدم أبدًا). */
const PUSH_ENDPOINT_HOSTS = [
  'fcm.googleapis.com', // Chrome / Chromium (FCM)
  'android.googleapis.com', // FCM legacy host still issued by some Chromium builds
  'updates.push.services.mozilla.com', // Firefox
];
const PUSH_ENDPOINT_SUFFIXES = [
  '.push.apple.com', // Safari (web.push.apple.com)
  '.push.services.mozilla.com', // Firefox regional endpoints
  '.notify.windows.com', // Edge (WNS)
];
export function isAllowedPushEndpoint(raw: string): boolean {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  // IP literals (v4/v6) are never a browser push service.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')) return false;
  if (PUSH_ENDPOINT_HOSTS.includes(host)) return true;
  return PUSH_ENDPOINT_SUFFIXES.some((s) => host.length > s.length && host.endsWith(s));
}

/** خصوصية هاتف العميل وبيانات الدفع في الـpush (قرار افتراضي فريق D،
 *  2026-12-11؛ تدقيق الإشعارات الأخير 2026-12-11): نص الـpush بيظهر
 *  على شاشة القفل لأي حد ماسك الموبايل، فالبيانات الحساسة بتتحجب
 *  منه هنا عند نقطة الإرسال الوحيدة:
 *  - أرقام الموبايل المصرية (01[0125] + 8 أرقام، ببادئة +20/0020،
 *    بفواصل مسافة/شرطة/نقطة، وبأرقام عربية مشرقية أو فارسية كمان —
 *    رقم الإيصال نص حر من العميل وقد يكتبه بأي صورة).
 *  - بيانات دفع المالك المضمّنة في نص إشعار الموافقة على الشروط
 *    (ownerPaymentDetailsAr في people): حساب بنكي/IBAN طويل
 *    (≥12 رقمًا متصلًا بفواصل اختيارية أو EG + أرقام) ومعرّف
 *    إنستاباي (name@instapay) — كانت تصل شاشة القفل مكشوفة لأن
 *    الحجب كان للموبايل بس، وأرقام المحافظ وحدها هي اللي اتحجبت
 *    صدفة لأنها موبايلات.
 *  - البريد الإلكتروني (إشعار تسجيل جديد للمالك).
 *  إشعار الجرس داخل التطبيق ما بيتلمسش — صاحب النشاط وموظف تأكيد
 *  الدفع الممنوح والتاجر الموافق على الشروط بيشوفوا البيانات جوه
 *  التطبيق زي ما هي (بالقدر اللازم لتنفيذ الطلب/الدفع). أرقام
 *  الطلب/الحجز القصيرة والمبالغ والأكواد القصيرة ما بتتمسش. */
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const EASTERN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
function normalizeDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (ch) => {
    const i = ARABIC_DIGITS.indexOf(ch);
    return String(i >= 0 ? i : EASTERN_DIGITS.indexOf(ch));
  });
}
export function maskPhonesForPush(text: string): string {
  const masked = String(text ?? '')
    // معرّف إنستاباي والبريد أولًا (قبل مسح الأرقام).
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'رقم مخفي')
    .replace(/@?[A-Za-z0-9._-]+@instapay\b/gi, 'رقم مخفي')
    // فريق 13 جولة 1 (2026-12-12): بيانات دفع المالك تُضمَّن كنص
    // «حساب بنكي {اسم البنك} {الحساب}، إنستاباي {المعرّف}» —
    // المعرّف العاري بلا @instapay والحساب القصير (≥8 أرقام،
    // بشرطات مائلة أو مسافات) كانا يصلان شاشة القفل مكشوفين.
    // الحجب سياقي: الكلمة المفتاحية نفسها تفضل، والقيمة تتحجب.
    .replace(/(إنستاباي|instapay)(\s*[:：]?\s+)([A-Za-z][A-Za-z0-9._-]{2,})/gi,
      '$1$2رقم مخفي')
    .replace(/(حساب بنكي(?:\s+[^\s\d٠-٩۰-۹،,]+){0,4}\s+)([0-9٠-٩۰-۹][0-9٠-٩۰-۹\s.\-/]{6,}[0-9٠-٩۰-۹])/g,
      (whole, prefix: string, token: string) =>
        normalizeDigits(token).replace(/[\s.\-/]/g, '').length >= 8
          ? `${prefix}رقم مخفي` : whole)
    // IBAN مصري: EG + رقما تحقق + حتى 27 حرفًا/رقمًا بفواصل اختيارية.
    .replace(/(?<![A-Za-z0-9])EG\d{2}(?:[\s-]?[A-Z0-9]){10,27}(?![A-Za-z0-9])/gi, 'رقم مخفي');
  // مسح رموز رقمية (أي نظام أرقام، فواصل مسافة/شرطة/نقطة/شرطة
  // مائلة، ومجموعة أولى بين قوسين «(0101) 234 5678»): يُحجب
  // الموبايل المصري والهاتف الأرضي (02+8) وأي سلسلة ≥11 رقمًا
  // (حساب بنكي/مرجع طويل — حسابات مصرية كتير 11 رقمًا)، ويبقى
  // غير الحساس حرفيًا كما هو (مبلغ/كود/تاريخ قصير). رقم الطلب/
  // الحجز المسبوق بكود حرفي (DN-…) مش بيانات دفع فيفضل زي ما هو.
  return masked
    // مجموعة أولى بين قوسين «(0101) 234 5678» تُفك قبل المسح،
    // وقوسا رقم كامل «(01012345678)» يفضلان حول «رقم مخفي».
    .replace(/\((0[0-9٠-٩۰-۹]{2,3})\)\s*(?=[0-9٠-٩۰-۹])/g, '$1 ')
    .replace(
    /(?<![0-9٠-٩۰-۹+])(?<![A-Za-z]{2}-)\+?[0-9٠-٩۰-۹](?:[\s.\-/]?[0-9٠-٩۰-۹]){7,}(?![0-9٠-٩۰-۹])/g,
    (token) => {
      const digits = normalizeDigits(token).replace(/[\s.\-/()]/g, '');
      const isMobile = /^(\+20|0020|0)?1[0125]\d{8}$/.test(digits)
        && (digits.startsWith('01') || digits.startsWith('+20') || digits.startsWith('0020'));
      const isLandline = /^02\d{8}$/.test(digits);
      const isLongAccount = /^\+?\d{11,}$/.test(digits);
      return isMobile || isLandline || isLongAccount ? 'رقم مخفي' : token;
    },
  );
}

export interface PushPayload {
  title: string;
  body: string;
  /** Path inside the app opened on tap (default '/'). */
  url?: string;
  /** Notification tag (see sendToUser): updates about the SAME order
   *  share one tag (`order-<id>`) so a newer one replaces the older;
   *  distinct orders/events use different tags so they stack. */
  tag?: string;
}

/** A fresh unique tag for a send that carries no explicit one (e.g. the
 *  test push): two such sends must never share a tag, or the second
 *  notification would replace the first on the device. */
// وسم فريد لكل إشعار حتى لا يدمج المتصفح إشعارين في واحد.
function uniqueTag(): string {
  return 'dn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

/** FCM collapse key for the send: mirrors the notification tag when it
 *  is safe for FCM, so same-order messages also collapse in transit
 *  while different orders do not. web-push validates options.topic:
 *  URL/filename-safe Base64 ([A-Za-z0-9-_]) AND at most 32 chars —
 *  anything longer/invalid throws inside sendNotification and the
 *  send is silently lost (the bell row is already saved, so nothing
 *  visibly fails). `order-<uuid>` tags are 42 chars, so they are
 *  shortened to the `order-` prefix + the first 26 UUID chars — still
 *  unique per order, so same-order collapsing is preserved. Tags whose
 *  first 32 chars contain other characters fall back to no topic. */
// موضوع FCM المقابل لوسم الإشعار (إن وُجد)؛ undefined بلا موضوع.
function fcmTopic(tag: string): string | undefined {
  const t = tag.length > 32 ? tag.slice(0, 32) : tag;
  return /^[A-Za-z0-9\-_]{1,32}$/.test(t) ? t : undefined;
}

export interface PushSendResult {
  endpoint: string;
  ok: boolean;
  statusCode?: number;
  pruned?: boolean;
  error?: string;
}

// اقرأ مفاتيح VAPID من متغيرات البيئة (بلا مفاتيح لا إشعارات ويب إطلاقًا) — القيم نفسها لا تُسجَّل أبدًا.
function vapidConfig(): { publicKey: string; privateKey: string; subject: string } | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}


/** تحديث لحظي خفيف (SSE) — قلق أحمد 2026-12-12 من تأخر الاستجابة
 *  بعد كبح polling: الخادم يبعت إشارة صغيرة (~80 بايت، بلا عنوان
 *  ولا نص ولا بيانات حساسة) لحظة إنشاء أي إشعار للمستخدم، والواجهة
 *  تحدّث الإشعارات/الطلبات فورًا. نبضة قلب كل 25 ثانية (~30 بايت)
 *  تُبقي الاتصال حيًا عبر Railway. polling البطيء (2-4 دقائق) يفضل
 *  احتياطيًا لو الاتصال وقع. حد 5 اتصالات للمستخدم (تبويبات/أجهزة). */
export interface RealtimeEvent { kind: string; tag?: string | null; at: number }

interface StreamEntry {
  subj: Subject<MessageEvent>;
  /** Completes the merged observable (signal + heartbeat), so an
   *  evicted stream actually closes its socket. Completing subj
   *  alone left the heartbeat interval running forever: the cap
   *  dropped the count but never the connection (found by
   *  realtime-gateway-isolation.spec.ts, 2026-12-13). */
  close: () => void;
}

@Injectable()
export class RealtimeService {
  private streams = new Map<string, Set<StreamEntry>>();
  // Global-scale: Redis fan-out bus when SCALE_SSE_REDIS=true,
  // else null and delivery is local-only exactly as before.
  private bus: EventBus | null = eventBusFromEnv();

  constructor() {
    if (this.bus) this.attachBus(this.bus);
  }

  /** Wire a bus (env factory above; tests inject a fake). Events
   *  from other instances deliver to local streams only. */
  attachBus(bus: EventBus): void {
    this.bus = bus;
    void bus.subscribe((e) => {
      this.deliverLocal(e.userId, { kind: e.kind, tag: e.tag ?? null, at: e.at });
    }).catch(() => undefined);
  }

  private deliverLocal(userId: string, event: RealtimeEvent): number {
    const set = this.streams.get(userId);
    if (!set || set.size === 0) return 0;
    const msg: MessageEvent = { type: 'dn', data: event };
    let n = 0;
    for (const entry of set) { try { entry.subj.next(msg); n++; } catch { /* ميت */ } }
    return n;
  }

  emit(userId: string, event: RealtimeEvent): number {
    const n = this.deliverLocal(userId, event);
    // Publish even with zero local streams: the user's tab may be
    // connected to another replica. Origin echo is dropped in the
    // bus, so local delivery above is never duplicated.
    if (this.bus) {
      void this.bus.publish({ userId, kind: event.kind, tag: event.tag ?? null, at: event.at })
        .catch(() => undefined);
    }
    return n;
  }

  stream(userId: string): Observable<MessageEvent> {
    let set = this.streams.get(userId);
    if (!set) { set = new Set(); this.streams.set(userId, set); }
    if (set.size >= 5) {
      // أقدم اتصال يُقفل لصالح الجديد (تبويب قديم منسي) — قفل
      // فعلي للسوكت، مش بس حذف من العداد.
      const oldest = set.values().next().value as StreamEntry;
      set.delete(oldest); try { oldest.close(); } catch { /* */ }
    }
    const subj = new Subject<MessageEvent>();
    const done = new Subject<void>();
    const entry: StreamEntry = {
      subj,
      close: () => {
        // Tell the tab why, so it does not immediately reconnect
        // and evict another tab in a rotation loop; the client
        // parks an evicted tab for 5 minutes (dnRtConnect).
        try { subj.next({ type: 'evicted', data: { at: Date.now() } }); } catch { /* */ }
        done.next(); done.complete(); subj.complete();
      },
    };
    set.add(entry);
    const heartbeat = interval(25000).pipe(
      map((): MessageEvent => ({ type: 'ping', data: { at: Date.now() } })),
    );
    return merge(subj.asObservable(), heartbeat).pipe(
      takeUntil(done),
      finalize(() => {
        set.delete(entry);
        if (set.size === 0) this.streams.delete(userId);
      }),
    );
  }

  connectionCount(userId: string): number {
    return this.streams.get(userId)?.size ?? 0;
  }
}

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  // Global-scale: bounded/shared job queue when
  // SCALE_QUEUE_ENABLED=true, else null = direct awaited sends.
  private queue: JobQueue | null = sharedQueue();

  constructor(
    @InjectRepository(PushSubscription) private subs: Repository<PushSubscription>,
    @Optional() @Inject(PUSH_SENDER_TOKEN) private sender?: PushSenderFn,
    @Optional() private realtime?: RealtimeService,
  ) {
    this.queue?.register<{ userId: string; payload: PushPayload }>('push.send', async (job) => {
      await this.sendToUserDirect(job.payload.userId, job.payload.payload, { skipRealtime: true });
    });
  }

  // هل إشعارات الويب مهيأة (مفاتيح VAPID موجودة)؟
  configured(): boolean {
    return vapidConfig() !== null;
  }

  // المفتاح العام فقط — هو ما يحتاجه المتصفح للاشتراك؛ الخاص لا يغادر الخادم.
  vapidPublicKey(): string | null {
    return vapidConfig()?.publicKey ?? null;
  }

  private requireConfigured() {
    const cfg = vapidConfig();
    if (!cfg) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'push-not-configured',
        message: 'الإشعارات الفورية مش مهيأة على الخادم لسه — كلّم إدارة المنصة',
      });
    }
    return cfg;
  }

  private getSender(): PushSenderFn {
    // VAPID details must be applied before ANY send (web-push throws
    // otherwise) — wrap the injected sender (or the real one) so the
    // unit-test fake gets the same call shape as production.
    const cfg = this.requireConfigured();
    const raw = this.sender ?? ((sub, payload, options) =>
      webpush.sendNotification(sub, payload, options));
    return (sub, payload, options) => {
      webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
      return raw(sub, payload, options);
    };
  }

  /** Store (or refresh) one browser subscription for the user. */
  // سجّل اشتراك إشعارات جديدًا لهذا المستخدم (نقطة نهاية المتصفح + مفاتيحه).
  async subscribe(userId: string, dto: SubscribeDto) {
    this.requireConfigured();
    const endpoint = dto.endpoint.trim();
    const p256dh = dto.keys.p256dh.trim();
    const auth = dto.keys.auth.trim();
    if (endpoint.length > 2000 || !isAllowedPushEndpoint(endpoint)) {
      throw new BadRequestException('نقطة نهاية الإشعارات غير صحيحة');
    }
    // سقف اشتراكات للمستخدم: أجهزة حقيقية قليلة؛ بلا سقف يقدر حساب
    // واحد يزرع آلاف النقاط ويحوّل كل إشعار لسيل طلبات صادرة.
    const mine = await this.subs.find({ where: { userId } });
    if (mine.length >= 10 && !mine.some((r) => r.endpoint === endpoint)) {
      throw new BadRequestException('وصلت لأقصى عدد أجهزة للإشعارات — أوقف الإشعارات من جهاز قديم الأول');
    }
    const existing = await this.subs.findOne({ where: { endpoint } });
    if (existing) {
      existing.userId = userId;
      existing.p256dh = p256dh;
      existing.auth = auth;
      existing.userAgent = dto.userAgent ?? existing.userAgent;
      await this.subs.save(existing);
      return { subscribed: true, endpoint, updated: true };
    }
    const row = this.subs.create({
      userId, endpoint, p256dh, auth, userAgent: dto.userAgent ?? undefined,
    });
    await this.subs.save(row);
    return { subscribed: true, endpoint, updated: false };
  }

  // احذف اشتراك إشعارات (أوقف الإشعارات لهذا الجهاز).
  async unsubscribe(userId: string, endpoint: string) {
    const res = await this.subs.delete({ userId, endpoint: endpoint.trim() });
    return { removed: (res.affected ?? 0) > 0, endpoint };
  }

  // اشتراكات الإشعارات الخاصة بالمستخدم الحالي.
  listMine(userId: string) {
    return this.subs.find({ where: { userId }, order: { createdAt: 'ASC' } })
      .then((rows) => rows.map((r) => ({
        endpoint: r.endpoint, userAgent: r.userAgent ?? null, createdAt: r.createdAt,
      })));
  }

  /** Send one payload to every subscription of a user. Endpoints the
   *  push service reports as gone (404/410) are pruned. */
  // أرسل إشعارًا لمستخدم: لكل اشتراكاته، واحذف الاشتراكات الميتة (410/404) تلقائيًا.
  async sendToUser(userId: string, payload: PushPayload): Promise<{
    subscriptions: number; sent: number; failed: number; results: PushSendResult[]; queued?: boolean;
  }> {
    if (this.queue) {
      // Instant SSE signal now; the web-push fan-out rides the
      // queue (retry + concurrency cap). Callers get a queued ack
      // instead of per-endpoint results — only in queue mode.
      try { this.realtime?.emit(userId, { kind: 'notification', tag: payload.tag ?? null, at: Date.now() }); } catch { /* */ }
      const idempotencyKey = payload.tag
        ? `push:${userId}:${payload.tag}:${createHash('sha256').update(`${payload.title}\n${payload.body}`).digest('hex').slice(0, 16)}`
        : undefined;
      try {
        await this.queue.enqueue('push.send', { userId, payload }, { idempotencyKey });
      } catch (e) {
        // Queue/Redis down or queue full must degrade to the direct
        // send, never fail the order/booking transition that awaited
        // this (the bell row is already the durable record).
        this.logger.error(
          `Push queue enqueue failed, falling back to direct send: ${e instanceof Error ? e.message : String(e)}`);
        return this.sendToUserDirect(userId, payload, { skipRealtime: true });
      }
      return { subscriptions: 0, sent: 0, failed: 0, results: [], queued: true };
    }
    return this.sendToUserDirect(userId, payload);
  }

  private async sendToUserDirect(
    userId: string, payload: PushPayload, opts: { skipRealtime?: boolean } = {},
  ): Promise<{
    subscriptions: number; sent: number; failed: number; results: PushSendResult[];
  }> {
    // إشارة لحظية للتبويب المفتوح قبل أي فحص VAPID — تشتغل حتى لو
    // إشعارات الويب مش مهيأة، وبلا أي نص/بيانات حساسة.
    if (!opts.skipRealtime) {
      try { this.realtime?.emit(userId, { kind: 'notification', tag: payload.tag ?? null, at: Date.now() }); } catch { /* */ }
    }
    const cfg = this.requireConfigured();
    void cfg;
    const rows = await this.subs.find({ where: { userId } });
    if (rows.length === 0) return { subscriptions: 0, sent: 0, failed: 0, results: [] };
    const sender = this.getSender();
    // R62 — per-event tag: every notification used to share the single
    // tag 'diarb-negm' (and the single FCM topic), so distinct pushes
    // replaced each other on the device — Ahmed received 1 of 3 test
    // pushes. An explicit tag (order-<id>) lets updates to the SAME
    // order replace each other while different orders stack; with no
    // explicit tag each send gets a fresh unique one.
    const tag = payload.tag?.trim() ? payload.tag.trim().slice(0, 100) : uniqueTag();
    const body = JSON.stringify({
      title: maskPhonesForPush(payload.title).slice(0, 100),
      body: maskPhonesForPush(payload.body).slice(0, 200),
      url: payload.url ?? '/',
      tag,
    });
    // Audit-resilience (Team O): sends were sequential with NO
    // timeout — one stalled push endpoint (web-push defaults to no
    // socket timeout) hung every notify() caller (order/booking
    // transitions await push) and each extra device stacked another
    // unbounded wait (up to 10 subscriptions). Bound each send at
    // 10s and fan out in parallel; result order still follows rows.
    const results: PushSendResult[] = await Promise.all(rows.map(async (row): Promise<PushSendResult> => {
      if (!isAllowedPushEndpoint(row.endpoint)) {
        await this.subs.delete({ id: row.id });
        return { endpoint: row.endpoint, ok: false, pruned: true, error: arabicDiagnosticError('إرسال الإشعار') };
      }
      try {
        // Audit-api-edge (LOW): socket timeout so a hung push service
        // cannot stall notify paths that await the send.
        const options: webpush.RequestOptions = { TTL: 24 * 3600, urgency: 'normal', timeout: 10_000 };
        const topic = fcmTopic(tag);
        if (topic) options.topic = topic;
        const res = await sender(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
          body,
          options,
        );
        return { endpoint: row.endpoint, ok: true, statusCode: res.statusCode };
      } catch (e) {
        const status = (e as { statusCode?: number })?.statusCode;
        if (status === 404 || status === 410) {
          await this.subs.delete({ id: row.id });
          return { endpoint: row.endpoint, ok: false, statusCode: status, pruned: true };
        }
        this.logger.error(
          `Push send failed (status ${status ?? 'n/a'}): ${e instanceof Error ? e.message : String(e)}`,
        );
        return {
          endpoint: row.endpoint, ok: false, statusCode: status,
          error: arabicDiagnosticError('إرسال الإشعار'),
        };
      }
    }));
    return {
      subscriptions: rows.length,
      sent: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  /** Test push to the caller's own subscriptions. */
  // إشعار تجريبي للمستخدم الحالي للتأكد أن الإشعارات تصله فعلًا.
  sendTest(userId: string) {
    return this.sendToUser(userId, {
      title: 'ديرب نجم — إشعار تجريبي',
      body: 'وصل الإشعار! ستظهر هنا تحديثات طلباتك وحجوزاتك.',
      url: '/',
    });
  }
}

@Controller('push')
export class PushController {
  constructor(private push: PushService, private realtime: RealtimeService) {}

  /** قناة التحديث اللحظي (SSE) للمستخدم الحالي — إشارات صغيرة بس. */
  @UseGuards(JwtAuthGuard)
  @Sse('events')
  events(@CurrentUser() user: AuthedUser): Observable<MessageEvent> {
    return this.realtime.stream(user.id);
  }

  /** Public: the frontend needs the public key to subscribe, and the
   *  configured flag to hide the toggle when push is not set up. */
  @Get('vapid-public-key')
  vapidPublicKey() {
    return { configured: this.push.configured(), publicKey: this.push.vapidPublicKey() };
  }

  @UseGuards(JwtAuthGuard)
  @Post('subscriptions')
  subscribe(@CurrentUser() user: AuthedUser, @Body() dto: SubscribeDto) {
    return this.push.subscribe(user.id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('subscriptions')
  unsubscribe(@CurrentUser() user: AuthedUser, @Body() dto: UnsubscribeDto) {
    return this.push.unsubscribe(user.id, dto.endpoint);
  }

  @UseGuards(JwtAuthGuard)
  @Get('subscriptions')
  listMine(@CurrentUser() user: AuthedUser) {
    return this.push.listMine(user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('test')
  sendTest(@CurrentUser() user: AuthedUser) {
    return this.push.sendTest(user.id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([PushSubscription])],
  controllers: [PushController],
  providers: [
    RealtimeService,
    PushService,
    {
      provide: PUSH_SENDER_TOKEN,
      useFactory: (): PushSenderFn => (sub, payload, options) =>
        webpush.sendNotification(sub, payload, options),
    },
  ],
  exports: [PushService, RealtimeService],
})
export class PushModule {}
