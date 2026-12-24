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
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Sse,
  Res,
  UseGuards,
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  Inject,
  Optional,
  HttpException,
  Put,
  Logger,
  MessageEvent,
  Headers,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import { assessTranslationQuality, translateArToEn } from '../content-i18n';
import { Observable, Subject, interval, finalize, takeUntil } from 'rxjs';
import { TypeOrmModule } from '@nestjs/typeorm';
import { arabicDiagnosticError } from '../http-exception-filter';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsUrl,
  IsObject,
  ValidateNested,
  MinLength,
  MaxLength,
  IsBoolean,
} from 'class-validator';
import { Type } from 'class-transformer';
import * as webpush from 'web-push';
import { PushSubscription, User, AuthSession } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { createHash, createPublicKey, timingSafeEqual } from 'crypto';
import {
  eventBusFromEnv,
  INVALIDATE_KIND,
  type EventBus,
} from '../scale/pubsub';
import { sessionPolicyExpired } from '../auth/session-policy';
import { effectiveAccountStatus } from '../grant-duration';
import { isPlatformOwnerIdentity } from '../platform-owner';
import { sharedQueue, type JobQueue } from '../scale/queue';
import {
  RealtimeCapacityError,
  REALTIME_SSE_PER_USER_MAX,
  REALTIME_SSE_QUEUE_MAX_EVENTS,
  REALTIME_SSE_SLOW_CONSUMER_GRACE_MS,
  realtimeSseRetryAfterSeconds,
  resolveRealtimeSseMaxConnections,
  resolveRealtimeSseMaxBufferedBytes,
} from './realtime-capacity';
import { maskPrivateForPush } from './private-mask';
import { WhatsappModule, WhatsappService } from '../whatsapp/whatsapp.module';
import {
  recordOpsOutcome,
  resolveDrainTimeoutMs,
  sanitizeBoundedInt,
} from '../reliability';
export { maskPrivateForPush, maskPhonesForPush } from './private-mask';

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

/** Dynamic-mutations run5: a syntactically plausible but off-curve
 *  p256dh was stored happily and every later send failed in the
 *  background («Public key is not valid for specified curve») with
 *  the user believing push was on. Validate at subscribe time:
 *  p256dh must be a 65-byte uncompressed P-256 point ON the curve
 *  and auth a 16-byte secret (RFC 8291), both base64url.
 *
 *  Buffer.from(..., 'base64url') silently IGNORES characters outside
 *  the alphabet, so `<valid key>!!!` (or with embedded whitespace)
 *  decoded to the right bytes, was stored verbatim, and could fail
 *  again at send time — the same silent-failure class. Require a
 *  canonical spelling: optional trailing padding, and the unpadded
 *  text must round-trip exactly in base64url or standard base64
 *  (the +/ spelling pushKeysMatch already treats as the same key). */
function decodeCanonicalBase64(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const unpadded = value.replace(/=+$/, '');
  const buf = Buffer.from(unpadded, 'base64url');
  if (
    buf.toString('base64url') !== unpadded &&
    buf.toString('base64').replace(/=+$/, '') !== unpadded
  )
    return null;
  return buf;
}

// Stage8 union: single definition — the canonical-decode + EC
// point validation below is strictly stronger than the shape-only
// duplicate stage7 also carried (removed; duplicate export broke tsc).
export function isValidPushKeys(p256dh: string, auth: string): boolean {
  try {
    const pub = decodeCanonicalBase64(p256dh);
    const secret = decodeCanonicalBase64(auth);
    if (!pub || !secret) return false;
    if (pub.length !== 65 || pub[0] !== 0x04 || secret.length !== 16)
      return false;
    createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pub.subarray(1, 33).toString('base64url'),
        y: pub.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    return true;
  } catch {
    return false;
  }
}

export class SubscribeDto {
  @IsString()
  @MaxLength(2000)
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  endpoint!: string;
  @IsObject() @ValidateNested() @Type(() => PushKeysDto) keys!: PushKeysDto;
  @IsOptional() @IsString() @MaxLength(300) userAgent?: string;
}

export class UnsubscribeDto {
  @IsString()
  @MaxLength(2000)
  @IsUrl({ require_protocol: true, protocols: ['https'] })
  endpoint!: string;
}

export class PushPreferencesDto {
  @IsOptional() @IsBoolean() pushEnabled?: boolean;
  @IsOptional() @IsBoolean() whatsappEnabled?: boolean;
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
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  // IP literals (v4/v6) are never a browser push service.
  if (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.includes(':') ||
    host.startsWith('[')
  )
    return false;
  if (PUSH_ENDPOINT_HOSTS.includes(host)) return true;
  return PUSH_ENDPOINT_SUFFIXES.some(
    (s) => host.length > s.length && host.endsWith(s),
  );
}

/** Coverage-mail P2-13: subscription keys are shape-validated, not
 *  just length-checked — p256dh is a 65-byte uncompressed P-256
 *  point (0x04…), auth is 16 bytes, both base64url. Malformed keys
 *  are rejected at subscribe and pruned at send instead of failing
 *  every delivery forever. */
export interface PushPayload {
  title: string;
  body: string;
  /** P1-6: توأم إنجليزي اختياري؛ غيابه يُشتق ببوابة جودة. */
  titleEn?: string;
  bodyEn?: string;
  lang?: 'ar' | 'en';
  /** Path inside the app opened on tap (default '/'). */
  url?: string;
  /** Notification tag (see sendToUser): updates about the SAME order
   *  share one tag (`order-<id>`) so a newer one replaces the older;
   *  distinct orders/events use different tags so they stack. */
  tag?: string;
  /** false = a same-tag replacement must not vibrate/renotify again
   *  (order-chat bursts, notify-extra P2-6). Default true. */
  renotify?: boolean;
}

/** A fresh unique tag for a send that carries no explicit one (e.g. the
 *  test push): two such sends must never share a tag, or the second
 *  notification would replace the first on the device. */
// وسم فريد لكل إشعار حتى لا يدمج المتصفح إشعارين في واحد.
function uniqueTag(): string {
  return (
    'dn-' +
    Date.now().toString(36) +
    '-' +
    Math.random().toString(36).slice(2, 8)
  );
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

/** Gap 2026-12-17: only an in-app path may ride a push payload.
 *  The service worker already refuses cross-origin targets, but
 *  the server must not emit a phishing URL in the first place
 *  (defence in depth; a future SW change must not reopen it). */
export function safePushUrl(raw: string | undefined): string {
  const u = String(raw ?? '').trim();
  // PWA P1-5: the app home is './' (relative to the SW scope),
  // never '/' — on GitHub Pages '/' is the origin root, outside
  // the /diarb-negm/ scope.
  if (!u || u.length > 500 || u === '/') return './';
  // Notify-extra P2-4: accept exactly the constrained deep-link
  // shape notificationDestinationUrl emits («./#notif/<kind>/<id>»,
  // and its root-relative spelling normalised back to relative).
  const deep = u.match(/^\.?\/#notif\/([a-z_]+)\/([A-Za-z0-9._~-]+)$/);
  if (deep) return `./#notif/${deep[1]}/${deep[2]}`;
  if (
    u.includes('\\') ||
    [...u].some((c) => {
      const n = c.charCodeAt(0);
      return n <= 0x1f || n === 0x7f;
    })
  )
    return './';
  // In-app hash destinations built by notification-copy.ts
  // ('./#notif/<kind>/<id>') and the bare-hash spelling.
  const hash = u.startsWith('./#') ? u.slice(2) : u.startsWith('#') ? u : null;
  if (hash !== null) {
    return /^#[A-Za-z0-9][A-Za-z0-9/_-]{0,200}$/.test(hash)
      ? `./${hash}`
      : './';
  }
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  return './';
}

/** Slice without splitting a surrogate pair (emoji) at the cut. */
export function slicePushText(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export interface PushSendResult {
  endpoint: string;
  ok: boolean;
  statusCode?: number;
  pruned?: boolean;
  error?: string;
}

// اقرأ مفاتيح VAPID من متغيرات البيئة (بلا مفاتيح لا إشعارات ويب إطلاقًا) — القيم نفسها لا تُسجَّل أبدًا.
function vapidConfig(): {
  publicKey: string;
  privateKey: string;
  subject: string;
} | null {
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
 *  احتياطيًا لو الاتصال وقع. حد 5 اتصالات للمستخدم (تبويبات/أجهزة).
 *  D-2: plus a global per-process ceiling
 *  (REALTIME_SSE_MAX_CONNECTIONS, safe default — see
 *  realtime-capacity.ts); over it, new connects shed with
 *  503 + Retry-After instead of growing sockets/timers unboundedly. */
export interface RealtimeEvent {
  kind: string;
  tag?: string | null;
  at: number;
}

/** Revoke-closes-open-stream (2026-12-14): auth used to be checked
 *  only at SSE connect, so logout / password change / suspend
 *  (tokenVersion bump or status flip in the DB) left an already
 *  open stream receiving signals until the socket dropped. Two
 *  layers now close it:
 *  1. Immediate trigger — closeUser() called by the invalidation
 *     paths (auth logout/change-password, admin suspend/reset,
 *     ops employee reset); also published on the bus as kind
 *     '__revoke' so other replicas close their local streams.
 *  2. Periodic revalidation — every REALTIME_REVALIDATE_MS the
 *     bound streams are rechecked against live DB state in ONE
 *     batched query (user exists, status active, tokenVersion
 *     still equals the version bound at connect, no forced
 *     password change). This covers invalidation writers with no
 *     trigger wiring (seed, direct DB, future auth tracks).
 *  A stream is bound to the tokenVersion the guard verified at
 *  connect; reconnecting always re-runs JwtAuthGuard, so a
 *  revoked token can never resubscribe. Payload stays signal-only
 *  and the terminal 'revoked' event carries only {at, reason}. */
export const REALTIME_REVALIDATE_MS = 15_000;
/** Consecutive failed revalidation sweeps before failing closed.
 *  One pooler blip must not mass-disconnect every tab into a
 *  reconnect storm; a sustained DB outage (~45s) closes streams
 *  rather than serving a possibly-revoked session indefinitely. */
export const REALTIME_REVALIDATE_MAX_FAILURES = 3;
export const REALTIME_REVOKE_KIND = '__revoke';
/** Per-device revoke on the bus: tag carries the revoked sid. */
export const REALTIME_REVOKE_SESSION_KIND = '__revoke-session';

export interface RealtimeBinding {
  userId: string;
  tokenVersions: ReadonlyArray<number | null>;
  /** Auth session ids bound at connect (continuous sessions);
   *  null = unbound (impersonation / internal test stream). */
  sids: ReadonlyArray<string | null>;
  /** Impersonating owner ids for sid=null impersonation streams;
   *  null = not an impersonation stream. */
  impBys?: ReadonlyArray<string | null>;
  /** Fix D: per-stream impersonation binding (parallel to impBys):
   *  owner session id + owner tokenVersion at mint. An imp stream
   *  without a complete binding is dead at the next sweep. */
  impBindings?: ReadonlyArray<{
    impBy: string;
    impSid: string | null;
    impTv: number | null;
  } | null>;
}
/** Map of userId -> which of its streams are no longer authorised:
 *  'all' (gone / suspended / forced password change), or the set
 *  of stale tokenVersions only — a fresh stream bound to the
 *  current version must survive a sweep that kills an old one.
 *  Injectable for tests. Auth integration (2026-12-14): per-device
 *  session revoke does not bump tokenVersion, so the checker also
 *  returns invalid sids — only streams bound to a revoked/expired
 *  auth_sessions row close; the user's other devices survive. */
export type RealtimeInvalidStreams = ReadonlyMap<
  string,
  | 'all'
  | ReadonlySet<number | null>
  | {
      tokenVersions?: ReadonlySet<number | null>;
      sids?: ReadonlySet<string>;
      impersonators?: ReadonlySet<string>;
    }
>;
export type RealtimeValidityChecker = (
  bindings: ReadonlyArray<RealtimeBinding>,
) => Promise<RealtimeInvalidStreams>;

export type RealtimeAdmissionClass =
  'customer' | 'vendor' | 'courier' | 'owner' | 'other';
/** Per-class bulkheads (fractions of the global ceiling): a
 *  customer reconnect storm sheds customers, never the vendor /
 *  courier / owner streams operations depend on. */
export const REALTIME_CLASS_QUOTA_FRACTIONS: Record<
  RealtimeAdmissionClass,
  number
> = {
  customer: 0.6,
  vendor: 0.25,
  courier: 0.1,
  owner: 0.05,
  // Depths realtime P2-3: 'other' gets a real bulkhead too —
  // at 1.0 it could fill the whole ceiling and defeat the rest.
  other: 0.05,
};

interface StreamEntry {
  subj: Subject<MessageEvent>;
  userId: string;
  admissionClass: RealtimeAdmissionClass;
  /** Fix E backpressure: bounded coalescing queue in front of the
   *  socket (key = kind|tag, 'ping' for heartbeat). Signals are
   *  invalidation hints, so coalescing/dropping overflow is safe. */
  queue: Map<string, MessageEvent>;
  /** HTTP response sink (controller passes res); writableLength is
   *  the real per-connection buffered-byte count. Null for
   *  internal/test streams, where the queue bound alone applies. */
  sink: { writableLength?: number } | null;
  queuedSinceMs: number | null;
  /** Depths P2-1: hold flushing until the subscriber attaches, so
   *  replayed signals queued first cannot be overtaken/lost. */
  holdFlush: boolean;
  slowClosed: boolean;
  flushTimer: ReturnType<typeof setTimeout> | null;
  closedFlag: boolean;
  /** tokenVersion verified by JwtAuthGuard at connect; null for
   *  unbound internal/test streams (status still rechecked). */
  tokenVersion: number | null;
  /** auth_sessions id verified by JwtAuthGuard at connect. */
  sid: string | null;
  /** Impersonation streams only: owner id from the imp claim and
   *  the JWT expiry — no registry session exists to revalidate,
   *  so the sweep bounds the stream by both. */
  impBy: string | null;
  impSid: string | null;
  impTv: number | null;
  expiresAtMs: number | null;
  /** Completes the merged observable (signal + heartbeat), so a
   *  closed stream actually closes its socket. Completing subj
   *  alone left the heartbeat interval running forever: the cap
   *  dropped the count but never the connection (found by
   *  realtime-gateway-isolation.spec.ts, 2026-12-13). Terminal
   *  event tells the tab why: 'evicted' parks 5 min, 'revoked'
   *  stops reconnecting until the token changes. */
  close: (terminal: 'evicted' | 'revoked', reason?: string) => void;
}

@Injectable()
export class RealtimeService {
  private readonly logger = new Logger(RealtimeService.name);
  private streams = new Map<string, Set<StreamEntry>>();
  // Global-scale: Redis fan-out bus when SCALE_SSE_REDIS=true,
  // else null and delivery is local-only exactly as before.
  private bus: EventBus | null = eventBusFromEnv();
  private checker: RealtimeValidityChecker | null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweepFailures = 0;
  private sweeping = false;
  // D-2 global ceiling state. activeConnections is maintained
  // incrementally and decremented ONLY via removeEntry(), which
  // no-ops when the entry was already removed — eviction/revoke/
  // expiry all remove first and close second, and the resulting
  // finalize() removal then finds nothing to double-count.
  private readonly maxConnections = resolveRealtimeSseMaxConnections();
  private activeConnections = 0;
  private classConnections = new Map<RealtimeAdmissionClass, number>();
  private draining = false;
  private admittedTotal = 0;
  private shedTotal = 0;
  private evictedTotal = 0;
  private peakConnections = 0;
  private lastShedLogAt = 0;
  private shedSinceLog = 0;
  // Fix E slow-consumer state (counts only, no user ids).
  private readonly maxBufferedBytes = resolveRealtimeSseMaxBufferedBytes();
  private slowConsumerClosedTotal = 0;
  private droppedTotal = 0;
  private lastSlowLogAt = 0;
  private slowSinceLog = 0;
  // Coverage-seed E3: per-user replay ring (last 128 signals) so a
  // reconnect with Last-Event-ID recovers missed signals on this
  // replica; cross-replica still needs Redis bus (documented).
  private replaySeq = new Map<string, number>();
  private replayRing = new Map<
    string,
    { seq: number; event: RealtimeEvent }[]
  >();
  // Depths realtime P2-6: bus publish failures are counted/logged
  // (throttled), never silently swallowed.
  private busPublishFailures = 0;
  private lastBusFailLogAt = 0;

  constructor(@Optional() @Inject(DataSource) private ds?: DataSource) {
    this.checker = ds ? (bindings) => this.checkAgainstDb(bindings) : null;
    if (this.bus) this.attachBus(this.bus);
  }

  /** D-2 metrics seam: counts only, no user ids / PII. Counters
   *  are per-process since boot (reset on restart), like the
   *  observability counters. */
  capacitySnapshot(): {
    activeConnections: number;
    maxConnections: number;
    connectedUsers: number;
    admittedTotal: number;
    shedTotal: number;
    evictedTotal: number;
    peakConnections: number;
    slowConsumerClosedTotal: number;
    droppedTotal: number;
    busPublishFailures: number;
    queuedEvents: number;
    maxBufferedBytes: number;
  } {
    let queuedEvents = 0;
    for (const set of this.streams.values()) {
      for (const e of set) queuedEvents += e.queue.size;
    }
    return {
      activeConnections: this.activeConnections,
      maxConnections: this.maxConnections,
      connectedUsers: this.streams.size,
      admittedTotal: this.admittedTotal,
      shedTotal: this.shedTotal,
      evictedTotal: this.evictedTotal,
      peakConnections: this.peakConnections,
      slowConsumerClosedTotal: this.slowConsumerClosedTotal,
      droppedTotal: this.droppedTotal,
      busPublishFailures: this.busPublishFailures,
      queuedEvents,
      maxBufferedBytes: this.maxBufferedBytes,
    };
  }

  /** Remove one entry from the registry exactly once. Returns
   *  false when it was already gone (finalize after an explicit
   *  evict/revoke/expiry removal). The map key is dropped only
   *  when it still points at this set, so a reentrant reconnect
   *  during a close can never lose its fresh registration. */
  private removeEntry(userId: string, entry: StreamEntry): boolean {
    const set = this.streams.get(userId);
    if (!set || !set.delete(entry)) return false;
    this.activeConnections -= 1;
    this.classConnections.set(
      entry.admissionClass,
      Math.max(0, (this.classConnections.get(entry.admissionClass) ?? 1) - 1),
    );
    if (set.size === 0 && this.streams.get(userId) === set) {
      this.streams.delete(userId);
    }
    return true;
  }

  /** Shed bookkeeping: count every shed, log at most one
   *  aggregate line per minute (a storm must not become a log
   *  flood). Counts only — never the shed user's id. */
  private noteShed(): void {
    this.shedTotal += 1;
    this.shedSinceLog += 1;
    const now = Date.now();
    if (now - this.lastShedLogAt < 60_000) return;
    this.lastShedLogAt = now;
    const shed = this.shedSinceLog;
    this.shedSinceLog = 0;
    this.logger.warn(
      `[sse-capacity] shedding connects: shed=${shed} ` +
        `active=${this.activeConnections} cap=${this.maxConnections} ` +
        `users=${this.streams.size} shedTotal=${this.shedTotal}`,
    );
  }

  /** Wire a bus (env factory above; tests inject a fake). Events
   *  from other instances deliver to local streams only; a remote
   *  '__revoke' closes this replica's streams for that user and
   *  is never delivered as a signal. */
  attachBus(bus: EventBus): void {
    this.bus = bus;
    void bus
      .subscribe((e) => {
        if (e.kind === REALTIME_REVOKE_KIND) {
          const reason = typeof e.tag === 'string' && e.tag ? e.tag : 'revoked';
          // Depths P1-2: revocation clears the replay ring here too.
          this.replayRing.delete(e.userId);
          this.closeLocal(e.userId, reason);
          this.closeImpersonationBy(e.userId, reason);
          return;
        }
        if (e.kind === INVALIDATE_KIND) return; // cache coherence, not a user signal
        if (e.kind === REALTIME_REVOKE_SESSION_KIND) {
          if (typeof e.tag === 'string' && e.tag) {
            this.replayRing.delete(e.userId);
            this.closeLocal(e.userId, 'revoked', { sids: new Set([e.tag]) });
            this.closeImpersonationBy(e.userId, 'revoked', e.tag);
          }
          return;
        }
        // Depths P1-1(b): a bus signal enters THIS replica's replay
        // ring with a local seq, so a reconnect landing here can
        // replay it. Seq spaces are per-replica (documented limit);
        // stream() detects a foreign/stale Last-Event-ID and sends
        // a resync signal instead of silently replaying nothing.
        const event = {
          kind: e.kind,
          tag: e.tag ?? null,
          at: e.at,
        } as RealtimeEvent;
        const seq = this.recordReplay(e.userId, event);
        this.deliverLocal(e.userId, event, seq);
      })
      .catch(() => this.noteBusPublishFailure());
  }

  /** Test / future-auth seam: replace the DB validity checker. */
  setValidityChecker(checker: RealtimeValidityChecker | null): void {
    this.checker = checker;
    this.syncSweepTimer();
  }

  private async checkAgainstDb(
    bindings: ReadonlyArray<RealtimeBinding>,
  ): Promise<RealtimeInvalidStreams> {
    const ids = [
      ...new Set([
        ...bindings.map((b) => b.userId),
        ...bindings.flatMap((b) =>
          (b.impBys ?? []).filter((x): x is string => !!x),
        ),
      ]),
    ];
    const byId = new Map<string, User>();
    // Chunked: one query per 500 connected users per sweep, never
    // one query per stream and never an unbounded IN list.
    for (let i = 0; i < ids.length; i += 500) {
      const rows = await this.ds!.getRepository(User).find({
        where: { id: In(ids.slice(i, i + 500)) },
        select: {
          id: true,
          status: true,
          statusExpiresAt: true,
          tokenVersion: true,
          mustChangePassword: true,
          role: true,
        },
      });
      for (const r of rows) byId.set(r.id, r);
    }
    // Per-device sessions: one batched query for every bound sid.
    // A sid whose row is gone / another user's / revoked / expired
    // is invalid even though tokenVersion never moved (device
    // logout, user/admin per-device revoke). Pre-migration DB
    // (no auth_sessions table): skip sid checks — status +
    // tokenVersion above still apply, and the guard cannot mint
    // sid tokens there anyway.
    const boundSids = [
      ...new Set([
        ...bindings.flatMap((b) => b.sids.filter((s): s is string => !!s)),
        ...bindings.flatMap((b) =>
          (b.impBindings ?? [])
            .map((x) => x?.impSid)
            .filter((s): s is string => !!s),
        ),
      ]),
    ];
    const sessById = new Map<string, AuthSession>();
    let sessionsTableMissing = false;
    for (let i = 0; i < boundSids.length; i += 500) {
      try {
        const rows = await this.ds!.getRepository(AuthSession).find({
          where: { id: In(boundSids.slice(i, i + 500)) },
          select: {
            id: true,
            userId: true,
            revokedAt: true,
            expiresAt: true,
            createdAt: true,
            lastUsedAt: true,
          },
        });
        for (const r of rows) sessById.set(r.id, r);
      } catch (e) {
        if (
          (e as { code?: string })?.code === '42P01' ||
          /auth_sessions/.test((e as Error)?.message ?? '')
        ) {
          sessionsTableMissing = true;
          break;
        }
        throw e;
      }
    }
    const now = Date.now();
    const invalid = new Map<
      string,
      | 'all'
      | {
          tokenVersions?: Set<number | null>;
          sids?: Set<string>;
          impersonators?: Set<string>;
        }
    >();
    for (const b of bindings) {
      const u = byId.get(b.userId);
      // Same gates JwtAuthGuard applies at connect (minus the
      // activation vouch, which cannot be lost while connected):
      // gone / non-active / forced password change => all streams;
      // tokenVersion moved => only streams bound to a stale one;
      // session revoked/expired => only streams bound to that sid.
      if (
        !u ||
        effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active' ||
        u.mustChangePassword
      ) {
        invalid.set(b.userId, 'all');
        continue;
      }
      const stale = new Set(
        b.tokenVersions.filter(
          (tv) => tv !== null && tv !== (u.tokenVersion ?? 0),
        ),
      );
      const deadSids = new Set<string>();
      if (!sessionsTableMissing) {
        for (const sid of b.sids) {
          if (!sid) continue;
          const s = sessById.get(sid);
          // Same expiry rule as JwtAuthGuard: policy, not the raw
          // stored column — legacy rows past expiresAt stay live
          // while idle+cap are unset (c2dd802); an opt-in idle/cap
          // closes the stream even on the sentinel column.
          if (
            !s ||
            s.userId !== b.userId ||
            s.revokedAt ||
            sessionPolicyExpired(u.role, s, now)
          )
            deadSids.add(sid);
        }
      }
      // Impersonation streams (Fix D): bound to the owner's exact
      // session + tokenVersion, same rule as JwtAuthGuard — owner
      // logout-all/password-change (tv), per-device revoke of
      // impSid, owner disable/demotion, or a missing binding all
      // close only those imp streams (employee's own sid streams
      // untouched). Dead keys are the composite binding so one
      // dead imp stream never kills a live one from another
      // owner session; bare impBy keys from custom checkers still
      // match in closeLocal.
      const deadImps = new Set<string>();
      const impRows =
        b.impBindings ??
        (b.impBys ?? []).map((impBy) =>
          impBy ? { impBy, impSid: null, impTv: null } : null,
        );
      for (const ib of impRows) {
        if (!ib) continue;
        const owner = byId.get(ib.impBy);
        const osess = ib.impSid ? sessById.get(ib.impSid) : undefined;
        const live =
          !!owner &&
          effectiveAccountStatus(owner.status, owner.statusExpiresAt) ===
            'active' &&
          owner.role === 'admin' &&
          ib.impTv !== null &&
          (owner.tokenVersion ?? 0) === ib.impTv &&
          (sessionsTableMissing ||
            (!!osess &&
              osess.userId === ib.impBy &&
              !osess.revokedAt &&
              !sessionPolicyExpired(owner.role, osess, now)));
        if (!live)
          deadImps.add(`${ib.impBy}|${ib.impSid ?? ''}|${ib.impTv ?? ''}`);
      }
      if (stale.size || deadSids.size || deadImps.size) {
        invalid.set(b.userId, {
          ...(stale.size ? { tokenVersions: stale } : {}),
          ...(deadSids.size ? { sids: deadSids } : {}),
          ...(deadImps.size ? { impersonators: deadImps } : {}),
        });
      }
    }
    return invalid;
  }

  private bindings(): RealtimeBinding[] {
    return [...this.streams.entries()].map(([userId, set]) => ({
      userId,
      tokenVersions: [...set].map((e) => e.tokenVersion),
      sids: [...set].map((e) => e.sid),
      impBys: [...set].map((e) => e.impBy),
      impBindings: [...set].map((e) =>
        e.impBy ? { impBy: e.impBy, impSid: e.impSid, impTv: e.impTv } : null,
      ),
    }));
  }

  /** One revalidation sweep; returns how many streams closed.
   *  Safe to call directly (tests, future triggered recheck). */
  async revalidateNow(): Promise<number> {
    if (this.sweeping || this.streams.size === 0) return 0;
    // Token-expiry bound (impersonation streams): no DB needed,
    // applies even if the checker is unavailable.
    let expiredClosed = 0;
    const nowMs = Date.now();
    for (const [userId, set] of [...this.streams.entries()]) {
      const dead = [...set].filter(
        (e) => e.expiresAtMs !== null && e.expiresAtMs <= nowMs,
      );
      for (const entry of dead) this.removeEntry(userId, entry);
      for (const entry of dead) {
        try {
          entry.close('revoked', 'token-expired');
        } catch {
          /* */
        }
        expiredClosed++;
      }
    }
    if (expiredClosed) this.syncSweepTimer();
    if (!this.checker || this.streams.size === 0) return expiredClosed;
    this.sweeping = true;
    try {
      const invalid = await this.checker(this.bindings());
      this.sweepFailures = 0;
      let closed = expiredClosed;
      for (const [userId, which] of invalid) {
        closed += this.closeLocal(userId, 'revoked', which);
      }
      return closed;
    } catch {
      this.sweepFailures += 1;
      if (this.sweepFailures < REALTIME_REVALIDATE_MAX_FAILURES) return 0;
      // Fail closed after sustained checker failure (see const).
      // Reason 'revalidate-failed' is retryable client-side: the
      // token may still be valid, so the tab reconnects with
      // backoff and the guard decides (401 => dead token).
      this.sweepFailures = 0;
      let closed = expiredClosed;
      for (const userId of [...this.streams.keys()]) {
        closed += this.closeLocal(userId, 'revalidate-failed');
      }
      return closed;
    } finally {
      this.sweeping = false;
      this.syncSweepTimer();
    }
  }

  private syncSweepTimer(): void {
    const want = !!this.checker && this.streams.size > 0;
    if (want && !this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.revalidateNow();
      }, REALTIME_REVALIDATE_MS);
      // Never keep the process alive just to revalidate streams.
      (this.sweepTimer as { unref?: () => void }).unref?.();
    } else if (!want && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Fix E: close one slow consumer. Remove first (racing emits
   *  find no stream), count it, throttled aggregate log with counts
   *  only. 'evicted' terminal parks the tab 5 min; polling covers
   *  the gap, so shedding a stalled tab loses no data. */
  private closeSlowConsumer(entry: StreamEntry): void {
    if (entry.closedFlag) return;
    entry.slowClosed = true;
    this.removeEntry(entry.userId, entry);
    this.slowConsumerClosedTotal += 1;
    this.slowSinceLog += 1;
    const now = Date.now();
    if (now - this.lastSlowLogAt >= 60_000) {
      this.lastSlowLogAt = now;
      const closed = this.slowSinceLog;
      this.slowSinceLog = 0;
      this.logger.warn(
        `[sse-backpressure] closed slow consumers: closed=${closed} ` +
          `active=${this.activeConnections} droppedTotal=${this.droppedTotal} ` +
          `slowClosedTotal=${this.slowConsumerClosedTotal}`,
      );
    }
    try {
      entry.close('evicted', 'slow-consumer');
    } catch {
      /* */
    }
    this.syncSweepTimer();
  }

  /** Fix E: enqueue one signal on a connection's bounded coalescing
   *  queue, then flush synchronously while the socket is draining.
   *  Healthy consumer: queue empties in this call (delivery stays
   *  synchronous, as before). Stalled consumer: writing pauses
   *  above the high-water mark, duplicates coalesce, overflow drops
   *  (counted), and past the hard buffered cap — or queued past
   *  the grace window — the connection is closed, so per-connection
   *  memory is bounded by queue cap + buffered cap. */
  private enqueue(entry: StreamEntry, key: string, msg: MessageEvent): boolean {
    if (entry.closedFlag) return false;
    if (
      !entry.queue.has(key) &&
      entry.queue.size >= REALTIME_SSE_QUEUE_MAX_EVENTS
    ) {
      this.droppedTotal += 1; // overflow drop: signal is a hint, polling covers it
      // Depths P2-2: a dropped signal is NOT delivered — delivery
      // counts must not claim it.
      return false;
    }
    entry.queue.set(key, msg); // coalesce duplicates by kind|tag
    this.flushEntry(entry);
    // Accepted unless shed as a slow consumer; a subscriber that
    // unsubscribes inside its own delivery callback still counts.
    return !entry.slowClosed;
  }

  private flushEntry(entry: StreamEntry): void {
    if (entry.closedFlag || entry.holdFlush) return;
    const buffered = entry.sink?.writableLength ?? 0;
    if (buffered > this.maxBufferedBytes) {
      this.closeSlowConsumer(entry);
      return;
    }
    const highWater = Math.floor(this.maxBufferedBytes / 2);
    while (entry.queue.size > 0) {
      if ((entry.sink?.writableLength ?? 0) > highWater) break;
      const [key, msg] = entry.queue.entries().next().value as [
        string,
        MessageEvent,
      ];
      entry.queue.delete(key);
      try {
        entry.subj.next(msg);
      } catch {
        /* ميت */
      }
      if (entry.closedFlag) return;
    }
    if (entry.queue.size === 0) {
      entry.queuedSinceMs = null;
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = null;
      }
      return;
    }
    // Still queued = socket not draining. Retry on a timer; if it
    // stays queued past the grace window it is a slow consumer.
    const now = Date.now();
    if (entry.queuedSinceMs === null) entry.queuedSinceMs = now;
    if (now - entry.queuedSinceMs >= REALTIME_SSE_SLOW_CONSUMER_GRACE_MS) {
      this.closeSlowConsumer(entry);
      return;
    }
    if (!entry.flushTimer) {
      entry.flushTimer = setTimeout(() => {
        entry.flushTimer = null;
        this.flushEntry(entry);
      }, 250);
      (entry.flushTimer as { unref?: () => void }).unref?.();
    }
  }

  private deliverLocal(
    userId: string,
    event: RealtimeEvent,
    seq?: number,
  ): number {
    if (
      event.kind === REALTIME_REVOKE_KIND ||
      event.kind === REALTIME_REVOKE_SESSION_KIND
    )
      return 0;
    const set = this.streams.get(userId);
    if (!set || set.size === 0) return 0;
    const msg: MessageEvent = {
      type: 'dn',
      data: event,
      ...(seq ? { id: String(seq) } : {}),
    };
    const key = `${event.kind}|${event.tag ?? ''}`;
    let n = 0;
    for (const entry of [...set]) {
      try {
        if (this.enqueue(entry, key, msg)) n++;
      } catch {
        /* ميت */
      }
    }
    return n;
  }

  /** Depths realtime P1-1: record one signal in the user's replay
   *  ring and return its seq. True LRU: writing moves the user to
   *  the newest end, eviction drops the least-recently-active ring
   *  — and NEVER resets that user's seq counter (a reset made new
   *  seqs smaller than the client's Last-Event-ID, silently
   *  blocking replay forever). Seq counters are bounded separately
   *  at a far higher cap; a counter evicted there re-seeds from
   *  epoch seconds, still ahead of any pre-eviction Last-Event-ID. */
  private recordReplay(userId: string, event: RealtimeEvent): number {
    const prev = this.replaySeq.get(userId);
    const seq =
      prev === undefined
        ? Math.max(1, Math.floor(Date.now() / 1000))
        : prev + 1;
    this.replaySeq.delete(userId);
    this.replaySeq.set(userId, seq);
    if (this.replaySeq.size > 50000) {
      const first = this.replaySeq.keys().next().value as string;
      if (first !== userId) this.replaySeq.delete(first);
    }
    const ring = this.replayRing.get(userId) ?? [];
    ring.push({ seq, event });
    while (ring.length > 128) ring.shift();
    this.replayRing.delete(userId); // LRU touch
    this.replayRing.set(userId, ring);
    if (this.replayRing.size > 5000) {
      const first = this.replayRing.keys().next().value as string;
      if (first !== userId) this.replayRing.delete(first);
      // replaySeq for `first` deliberately retained (see above).
    }
    return seq;
  }

  emit(userId: string, event: RealtimeEvent): number {
    // Coverage-seed E2: signal-only channel carries no record ids —
    // strip id suffixes from tags (order-<uuid> -> order).
    // Depths P2-6: kind/tag are sanitised to a safe alphabet — a
    // future free-text tag (name/phone) cannot ride the signal.
    const cleanKind = /^[a-z0-9_.-]{1,64}$/.test(String(event.kind ?? ''))
      ? String(event.kind)
      : 'signal';
    const cleanTag = event.tag
      ? String(event.tag)
          .replace(/[-:][0-9a-f]{8}-[0-9a-f-]{27,}.*$/i, '')
          .replace(/[-:]\d{4,}.*$/, '')
          .replace(/\d{7,}/g, '')
          .replace(/[^A-Za-z0-9_.-]/g, '')
          .slice(0, 64) || null
      : null;
    event = { ...event, kind: cleanKind, tag: cleanTag };
    if (
      event.kind === REALTIME_REVOKE_KIND ||
      event.kind === REALTIME_REVOKE_SESSION_KIND
    )
      return this.deliverLocal(userId, event);
    const seq = this.recordReplay(userId, event);
    const n = this.deliverLocal(userId, event, seq);
    // Publish even with zero local streams: the user's tab may be
    // connected to another replica. Origin echo is dropped in the
    // bus, so local delivery above is never duplicated.
    if (this.bus) {
      void this.bus
        .publish({
          userId,
          kind: event.kind,
          tag: event.tag ?? null,
          at: event.at,
        })
        .catch(() => this.noteBusPublishFailure());
    }
    return n;
  }

  private noteBusPublishFailure(): void {
    this.busPublishFailures += 1;
    const now = Date.now();
    if (now - this.lastBusFailLogAt < 60_000) return;
    this.lastBusFailLogAt = now;
    this.logger.warn(
      `[sse-bus] publish failures=${this.busPublishFailures} — ` +
        'this replica may not be reaching other replicas',
    );
  }

  private closeLocal(
    userId: string,
    reason: string,
    which:
      | 'all'
      | ReadonlySet<number | null>
      | {
          tokenVersions?: ReadonlySet<number | null>;
          sids?: ReadonlySet<string>;
          impersonators?: ReadonlySet<string>;
        } = 'all',
  ): number {
    const set = this.streams.get(userId);
    if (!set || set.size === 0) return 0;
    const entries = [...set].filter((e) => {
      if (which === 'all') return true;
      if (which instanceof Set) return which.has(e.tokenVersion);
      const w = which as {
        tokenVersions?: ReadonlySet<number | null>;
        sids?: ReadonlySet<string>;
        impersonators?: ReadonlySet<string>;
      };
      return (
        !!w.tokenVersions?.has(e.tokenVersion) ||
        (!!e.sid && !!w.sids?.has(e.sid)) ||
        (!!e.impBy &&
          (!!w.impersonators?.has(e.impBy) ||
            !!w.impersonators?.has(
              `${e.impBy}|${e.impSid ?? ''}|${e.impTv ?? ''}`,
            )))
      );
    });
    // Remove first: an emit racing the close finds no stream.
    for (const entry of entries) this.removeEntry(userId, entry);
    for (const entry of entries) {
      try {
        entry.close('revoked', reason);
      } catch {
        /* */
      }
    }
    this.syncSweepTimer();
    return entries.length;
  }

  /** Immediately close every open stream of a user (logout,
   *  password change/reset, suspend/ban, global revoke) and tell
   *  other replicas to do the same. Idempotent; returns how many
   *  local streams closed. Call AFTER the DB invalidation lands,
   *  BEFORE any notification emit to that user. */
  /** Fix D: impersonation streams live under the EMPLOYEE's id,
   *  so closing the owner must also close every stream he is
   *  impersonating through (optionally only those bound to one
   *  owner session). Local scan; other replicas get the same via
   *  the __revoke / __revoke-session bus kinds, sweep backstop. */
  private closeImpersonationBy(
    ownerId: string,
    reason: string,
    impSid?: string,
  ): number {
    let closed = 0;
    for (const [userId, set] of [...this.streams.entries()]) {
      const dead = [...set].filter(
        (e) =>
          e.impBy === ownerId && (impSid === undefined || e.impSid === impSid),
      );
      for (const entry of dead) this.removeEntry(userId, entry);
      for (const entry of dead) {
        try {
          entry.close('revoked', reason);
        } catch {
          /* */
        }
        closed++;
      }
    }
    if (closed) this.syncSweepTimer();
    return closed;
  }

  closeUser(userId: string, reason = 'revoked'): number {
    // Depths P1-2: revocation clears replay — pre-revocation
    // signals must not replay to a later session. Seq counter is
    // retained so new signals stay ahead of old Last-Event-IDs.
    this.replayRing.delete(userId);
    const closed =
      this.closeLocal(userId, reason) +
      this.closeImpersonationBy(userId, reason);
    if (this.bus) {
      void this.bus
        .publish({
          userId,
          kind: REALTIME_REVOKE_KIND,
          tag: reason,
          at: Date.now(),
        })
        .catch(() => this.noteBusPublishFailure());
    }
    return closed;
  }

  /** Immediately close only the streams bound to ONE auth session
   *  (per-device logout / user or admin device revoke). The user's
   *  other devices and every other user are untouched. Also told
   *  to other replicas over the bus (tag = sid). Idempotent. */
  closeSession(userId: string, sid: string, reason = 'revoked'): number {
    if (!sid) return 0;
    this.replayRing.delete(userId); // depths P1-2, see closeUser
    const closed =
      this.closeLocal(userId, reason, { sids: new Set([sid]) }) +
      this.closeImpersonationBy(userId, reason, sid);
    if (this.bus) {
      void this.bus
        .publish({
          userId,
          kind: REALTIME_REVOKE_SESSION_KIND,
          tag: sid,
          at: Date.now(),
        })
        .catch(() => this.noteBusPublishFailure());
    }
    return closed;
  }

  /** Admit one stream or shed it (D-2). Admission + registration
   *  are synchronous, so concurrent connects cannot race past the
   *  ceiling in this process. Throws RealtimeCapacityError when
   *  the global ceiling is full AND admitting would grow the
   *  total; a user already at the per-user cap replacing their
   *  own oldest tab is net-zero and is always admitted. A shed
   *  connect registers nothing (no map entry, no timer). */
  stream(
    userId: string,
    opts: {
      tokenVersion?: number | null;
      sid?: string | null;
      impBy?: string | null;
      impSid?: string | null;
      impTv?: number | null;
      expiresAtMs?: number | null;
      sink?: { writableLength?: number } | null;
      admissionClass?: RealtimeAdmissionClass;
      lastEventId?: number | null;
    } = {},
  ): Observable<MessageEvent> {
    let set = this.streams.get(userId);
    const replacingOwn = !!set && set.size >= REALTIME_SSE_PER_USER_MAX;
    const admissionClass = opts.admissionClass ?? 'other';
    const classQuota = Math.max(
      1,
      Math.floor(
        this.maxConnections * REALTIME_CLASS_QUOTA_FRACTIONS[admissionClass],
      ),
    );
    // Depths P2-3: replacing own oldest tab is net-zero globally,
    // but if the new stream's class differs from the evicted one,
    // the new class quota still applies.
    let oldestClass: RealtimeAdmissionClass | undefined;
    if (replacingOwn) {
      for (const e of set!) {
        oldestClass = e.admissionClass;
        break;
      }
    }
    if (
      this.draining ||
      (!replacingOwn &&
        (this.activeConnections >= this.maxConnections ||
          (this.classConnections.get(admissionClass) ?? 0) >= classQuota)) ||
      (replacingOwn &&
        oldestClass !== admissionClass &&
        (this.classConnections.get(admissionClass) ?? 0) >= classQuota)
    ) {
      this.noteShed();
      throw new RealtimeCapacityError(realtimeSseRetryAfterSeconds());
    }
    if (!set) {
      set = new Set();
      this.streams.set(userId, set);
    }
    if (replacingOwn) {
      // أقدم اتصال يُقفل لصالح الجديد (تبويب قديم منسي) — قفل
      // فعلي للسوكت، مش بس حذف من العداد.
      const oldest = set.values().next().value as StreamEntry;
      this.removeEntry(userId, oldest);
      this.evictedTotal += 1;
      try {
        oldest.close('evicted');
      } catch {
        /* */
      }
      // The evicted tab's finalize may have dropped the (now
      // empty) map entry only if this was its last stream — it
      // was not (cap >= 1 other streams remain) — but re-fetch
      // defensively so the new entry lands in the live set.
      set = this.streams.get(userId) ?? set;
      if (!this.streams.has(userId)) this.streams.set(userId, set);
    }
    const subj = new Subject<MessageEvent>();
    const done = new Subject<void>();
    let closed = false;
    const entry: StreamEntry = {
      subj,
      userId,
      admissionClass,
      queue: new Map(),
      sink: opts.sink ?? null,
      queuedSinceMs: null,
      holdFlush: true,
      slowClosed: false,
      flushTimer: null,
      closedFlag: false,
      tokenVersion: opts.tokenVersion ?? null,
      sid: opts.sid ?? null,
      impBy: opts.impBy ?? null,
      impSid: opts.impSid ?? null,
      impTv: opts.impTv ?? null,
      expiresAtMs: opts.expiresAtMs ?? null,
      close: (terminal, reason) => {
        if (closed) return;
        closed = true;
        entry.closedFlag = true;
        entry.queue.clear();
        if (entry.flushTimer) {
          clearTimeout(entry.flushTimer);
          entry.flushTimer = null;
        }
        // Tell the tab why, so it does not immediately reconnect:
        // an evicted tab parks for 5 minutes, a revoked tab stops
        // until its token changes (dnRtConnect).
        try {
          subj.next(
            terminal === 'revoked'
              ? {
                  type: 'revoked',
                  data: { at: Date.now(), reason: reason ?? 'revoked' },
                }
              : {
                  type: 'evicted',
                  data: { at: Date.now(), ...(reason ? { reason } : {}) },
                },
          );
        } catch {
          /* */
        }
        done.next();
        done.complete();
        subj.complete();
      },
    };
    set.add(entry);
    this.activeConnections += 1;
    this.classConnections.set(
      admissionClass,
      (this.classConnections.get(admissionClass) ?? 0) + 1,
    );
    this.admittedTotal += 1;
    if (this.activeConnections > this.peakConnections) {
      this.peakConnections = this.activeConnections;
    }
    this.syncSweepTimer();
    // Heartbeat goes through the same bounded queue (coalesced as
    // 'ping') so a stalled socket cannot accumulate pings either;
    // the flush timer/grace close bounds it like any signal.
    // Depths P2-5: initial ping immediately (queued first), so a
    // proxy with a short idle timeout sees bytes before 25s.
    this.enqueue(entry, 'ping', { type: 'ping', data: { at: Date.now() } });
    // Replay missed signals (E3). Depths P1-1/P1-2/P2-1:
    // - impersonation streams never replay pre-impersonation signals;
    // - a Last-Event-ID ahead of this replica's seq (foreign
    //   replica / previous account) or a gap in the ring sends an
    //   explicit resync signal instead of silently replaying
    //   nothing — the client refetches, «لحظي» never dies quietly;
    // - replay is queued synchronously behind holdFlush, so live
    //   signals arriving before subscribe queue AFTER it (order
    //   preserved), and the timeout flush delivers in order.
    if (opts.lastEventId && !opts.impBy) {
      const ring = this.replayRing.get(userId) ?? [];
      const curSeq = this.replaySeq.get(userId) ?? 0;
      const missed = ring.filter((i) => i.seq > (opts.lastEventId ?? 0));
      const gap =
        opts.lastEventId > curSeq ||
        (missed.length > 0 && missed[0].seq > opts.lastEventId + 1) ||
        (missed.length === 0 && curSeq > opts.lastEventId);
      if (gap) {
        this.enqueue(entry, 'resync', {
          type: 'dn',
          data: { kind: 'resync', tag: null, at: Date.now() },
          id: String(curSeq),
        });
      }
      for (const item of missed)
        this.enqueue(entry, `replay|${item.seq}`, {
          type: 'dn',
          data: item.event,
          id: String(item.seq),
        });
    }
    const flushT = setTimeout(() => {
      entry.holdFlush = false;
      this.flushEntry(entry);
    }, 0);
    (flushT as { unref?: () => void }).unref?.();
    const heartbeatSub = interval(25000).subscribe(() => {
      this.enqueue(entry, 'ping', { type: 'ping', data: { at: Date.now() } });
    });
    const inner = subj.asObservable().pipe(
      takeUntil(done),
      finalize(() => {
        heartbeatSub.unsubscribe();
        entry.closedFlag = true;
        entry.queue.clear();
        if (entry.flushTimer) {
          clearTimeout(entry.flushTimer);
          entry.flushTimer = null;
        }
        // No-op if evict/revoke/expiry already removed it.
        this.removeEntry(userId, entry);
        this.syncSweepTimer();
      }),
    );
    // Depths P2-1: flush held replay/ping the moment a subscriber
    // attaches (synchronous delivery preserved for live signals).
    return new Observable<MessageEvent>((subscriber) => {
      const sub = inner.subscribe(subscriber);
      entry.holdFlush = false;
      this.flushEntry(entry);
      return () => sub.unsubscribe();
    });
  }

  /** Graceful drain (deploy): stop admitting, close every socket
   *  with a 'draining' terminal so tabs reconnect jittered to the
   *  new instance instead of parking 5 min like an eviction.
   *  Idempotent; returns how many streams were closed. */
  beginDrain(): number {
    if (this.draining) return 0;
    this.draining = true;
    let closed = 0;
    for (const [userId, set] of [...this.streams.entries()]) {
      for (const entry of [...set]) {
        this.removeEntry(userId, entry);
        try {
          entry.close('evicted', 'draining');
        } catch {
          /* */
        }
        closed++;
      }
    }
    this.syncSweepTimer();
    return closed;
  }

  /** Shutdown hook (enableShutdownHooks in main): drain sockets,
   *  stop the sweep and close the bus so the process exits clean. */
  onModuleDestroy(): void {
    this.beginDrain();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    try {
      this.bus?.close();
    } catch {
      /* */
    }
  }

  connectionCount(userId: string): number {
    return this.streams.get(userId)?.size ?? 0;
  }
}

/** D-5: do the supplied subscription keys prove possession of the
 *  stored subscription? Both keys must match (p256dh AND auth —
 *  either alone is not the browser subscription). Digests keep the
 *  compare constant-time regardless of key length. */
function pushKeysMatch(
  stored: { p256dh: string; auth: string },
  p256dh: string,
  auth: string,
): boolean {
  const norm = (v: string) =>
    String(v ?? '')
      .trim()
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  const digest = (v: string) => createHash('sha256').update(norm(v)).digest();
  return (
    timingSafeEqual(digest(stored.p256dh), digest(p256dh)) &&
    timingSafeEqual(digest(stored.auth), digest(auth))
  );
}

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  // Global-scale: bounded/shared job queue when
  // SCALE_QUEUE_ENABLED=true, else null = direct awaited sends.
  private queue: JobQueue | null = sharedQueue();
  /** Reliability7 P2-8/P1-6: direct (queue-OFF) sends are bounded
   *  by a semaphore instead of unbounded awaited fan-out in the
   *  request path, tracked for shutdown drain. */
  private directInFlight = new Set<Promise<unknown>>();
  private directRunning = 0;
  // Reliability8 P2-10: waiters are BOUNDED with a wait deadline
  // and shed (reject) past the cap instead of stacking unbounded
  // pending promises in memory. FIFO: slots hand off in order.
  private directWaiters: Array<{
    resolve: (granted: boolean) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private directClosed = false;
  directWaiterCount(): number {
    return this.directWaiters.length;
  }

  // Notify-extra P2-6: per-user test-push cooldown (self-flood of
  // up to 10 devices was bounded only by the global rate limit).
  private testCooldown = new Map<string, number>();
  // Notify8 P2-9: in-flight coalescing ONLY (no TTL cache): a
  // burst of concurrent notifications for one user shares one
  // fresh preference/account/lang read; the entry is deleted
  // when the read settles, so the next notification re-reads —
  // mute/OFF immediacy is unchanged, DB trips per burst drop.
  private prefInflight = new Map<
    string,
    Promise<{ pushEnabled: boolean; whatsappEnabled: boolean }>
  >();
  private accountInflight = new Map<string, Promise<boolean>>();
  private langInflight = new Map<string, Promise<'ar' | 'en'>>();
  // Notify7 P2-9: NO preference cache. The old 60s per-process
  // cache meant a mute on one instance kept sending from another
  // for up to a minute (OFF was not immediate across instances)
  // and a cached "enabled" crossed a partial DB outage. One
  // indexed app_config read per notification is the price of an
  // honest OFF; WhatsApp already read fresh.

  constructor(
    @InjectRepository(PushSubscription)
    private subs: Repository<PushSubscription>,
    @Optional() @Inject(PUSH_SENDER_TOKEN) private sender?: PushSenderFn,
    @Optional() private realtime?: RealtimeService,
    // Notify-extra P1-3/P2-8: account-status + preference checks at
    // send time. Optional last so positional unit construction and
    // fake-repo specs keep working (absent = pre-fix behaviour).
    @Optional() @InjectDataSource() private ds?: DataSource,
    // Coverage-mail P1-1: WhatsApp fan-out lives at this single
    // notification choke point, so EVERY module that notifies via
    // push (catalog/jobs/ops/finance/broadcast/…) also reaches
    // WhatsApp when the owner enabled it — not commerce only.
    @Optional() private whatsapp?: WhatsappService,
  ) {
    this.queue?.register<{
      userId: string;
      payload: PushPayload;
      allowInactive?: boolean;
    }>('push.send', async (job) => {
      await this.runPushJob(
        job.payload.userId,
        job.payload.payload,
        job.payload.allowInactive,
      );
    });
  }

  /** Per-user notification channel preferences (P2-8), stored in
   *  app_config under `notif-pref:<userId>` — no schema change.
   *  Defaults: both channels on (existing behaviour). */
  getPreferences(userId: string): Promise<{
    pushEnabled: boolean;
    whatsappEnabled: boolean;
  }> {
    const inflight = this.prefInflight.get(userId);
    if (inflight) return inflight;
    const run = this.readPreferencesFresh(userId).finally(() => {
      if (this.prefInflight.get(userId) === run)
        this.prefInflight.delete(userId);
    });
    this.prefInflight.set(userId, run);
    return run;
  }
  private async readPreferencesFresh(userId: string): Promise<{
    pushEnabled: boolean;
    whatsappEnabled: boolean;
  }> {
    let prefs = { pushEnabled: true, whatsappEnabled: true };
    if (this.ds && typeof this.ds.query === 'function') {
      try {
        const rows = await this.ds.query<Array<{ value?: unknown }>>(
          `SELECT value FROM app_config WHERE key = $1 LIMIT 1`,
          [`notif-pref:${userId}`],
        );
        const v = (rows[0]?.value ?? {}) as Record<string, unknown>;
        prefs = {
          pushEnabled: v.pushEnabled !== false,
          whatsappEnabled: v.whatsappEnabled !== false,
        };
      } catch {
        // Coverage-mail P1-6: OFF must fail CLOSED. A muted user
        // must not get lock-screen/WhatsApp during a partial DB
        // outage; the bell row is durable. Not cached, so recovery
        // is immediate on the next read.
        return { pushEnabled: false, whatsappEnabled: false };
      }
    }
    return prefs;
  }

  async setPreferences(
    userId: string,
    dto: PushPreferencesDto,
  ): Promise<{ pushEnabled: boolean; whatsappEnabled: boolean }> {
    const current = await this.getPreferences(userId);
    const next = {
      pushEnabled: dto.pushEnabled ?? current.pushEnabled,
      whatsappEnabled: dto.whatsappEnabled ?? current.whatsappEnabled,
    };
    if (this.ds && typeof this.ds.query === 'function') {
      await this.ds.query(
        `INSERT INTO app_config (key, value, description)
         VALUES ($1, $2::jsonb, 'notification channel preferences')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value,
           "updatedAt" = now()`,
        [`notif-pref:${userId}`, JSON.stringify(next)],
      );
    }
    return next;
  }

  /** P1-3: a suspended/banned/deleted account must stop receiving
   *  lock-screen push (SSE was already cut on suspend; push was
   *  not). Fail-open only when no DataSource is wired (unit fakes);
   *  a DB error fails closed for push — the bell row is durable. */
  private accountPushAllowed(
    userId: string,
    allowInactive?: boolean,
  ): Promise<boolean> {
    if (allowInactive) return Promise.resolve(true);
    const inflight = this.accountInflight.get(userId);
    if (inflight) return inflight;
    const run = this.readAccountPushAllowed(userId).finally(() => {
      if (this.accountInflight.get(userId) === run)
        this.accountInflight.delete(userId);
    });
    this.accountInflight.set(userId, run);
    return run;
  }
  private async readAccountPushAllowed(userId: string): Promise<boolean> {
    if (!this.ds || typeof this.ds.query !== 'function') return true;
    try {
      const rows = await this.ds.query<
        Array<{ status?: string; statusExpiresAt?: Date | string | null }>
      >(`SELECT status, "statusExpiresAt" FROM users WHERE id = $1 LIMIT 1`, [
        userId,
      ]);
      if (!rows.length) return false;
      return (
        effectiveAccountStatus(
          rows[0].status ?? '',
          rows[0].statusExpiresAt,
        ) === 'active'
      );
    } catch {
      return false;
    }
  }

  /** Queue worker body (P4 ops/integration, 2026-12-17).
   *  sendToUserDirect never throws for per-endpoint failures — it
   *  reports them in {sent, failed, results} for direct callers.
   *  The queue handler used to discard that report, so a job whose
   *  every endpoint failed (push service 5xx / network) was ACKed
   *  as delivered: no retry, no dead-letter, failure recorded as
   *  success. Now: zero delivered + at least one retryable failure
   *  throws, so the queue retries with backoff and finally
   *  dead-letters — a failed notification is never recorded as
   *  delivered. Pruned endpoints (404/410/invalid, already deleted)
   *  are permanent and do not retry; a partial success completes
   *  (retrying would re-notify devices that already received it;
   *  the failures are logged per endpoint in sendToUserDirect);
   *  no subscriptions is a successful no-op (bell row is durable). */
  async runPushJob(
    userId: string,
    payload: PushPayload,
    allowInactive?: boolean,
  ): Promise<void> {
    const res = await this.sendToUserDirect(userId, payload, {
      skipRealtime: true,
      allowInactive,
    });
    const retryable = res.results.filter((r) => !r.ok && !r.pruned);
    if (res.sent === 0 && retryable.length > 0) {
      throw new Error(
        `push delivery failed for all ${res.subscriptions} subscription(s) ` +
          `(${retryable.length} retryable) — queue will retry/dead-letter, not delivered`,
      );
    }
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
    const raw =
      this.sender ??
      ((sub, payload, options) =>
        webpush.sendNotification(sub, payload, options));
    return (sub, payload, options) => {
      webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
      return raw(sub, payload, options);
    };
  }

  /** Store (or refresh) one browser subscription for the user.
   *
   *  D-5 proof-of-possession: an endpoint already registered to a
   *  DIFFERENT user is only reassigned when BOTH supplied keys match
   *  the stored keys — that is exactly what the same browser presents
   *  after a legitimate same-device account switch (same subscription,
   *  same endpoint + keys), while merely knowing/guessing a victim's
   *  endpoint URL proves nothing and must not steal the row (victim
   *  silenced, attacker notifications landing on the victim device).
   *  Same-user re-subscribe may rotate keys freely. Comparison is
   *  constant-time over digests of the base64url-normalised keys
   *  (padding / +/ vs -_ spelling differences are the same key). */
  // سجّل اشتراك إشعارات جديدًا لهذا المستخدم (نقطة نهاية المتصفح + مفاتيحه).
  async subscribe(userId: string, dto: SubscribeDto) {
    this.requireConfigured();
    const endpoint = dto.endpoint.trim();
    const p256dh = dto.keys.p256dh.trim();
    const auth = dto.keys.auth.trim();
    if (endpoint.length > 2000 || !isAllowedPushEndpoint(endpoint)) {
      throw new BadRequestException('نقطة نهاية الإشعارات غير صحيحة');
    }
    if (!isValidPushKeys(p256dh, auth)) {
      throw new BadRequestException(
        'مفاتيح الإشعارات غير صحيحة — فعّل الإشعارات من المتصفح نفسه وحاول تاني',
      );
    }
    // Phase4 security audit: the proof-of-possession + 10-device cap
    // checks were check-then-act with no serialisation — 20 concurrent
    // subscribes for one account landed 11 rows (cap bypass, proven
    // live on 872c6a3), and concurrent same-endpoint subscribes raced
    // the unique index. Run the whole check+write in one transaction
    // under advisory xact locks keyed by account AND endpoint (fixed
    // order: account first, then endpoint — no lock-order inversion),
    // re-reading inside the lock. Fake-repo unit specs without a
    // manager keep the direct path.
    const run = async (repo: Repository<PushSubscription>) => {
      const existing = await repo.findOne({ where: { endpoint } });
      if (
        existing &&
        existing.userId !== userId &&
        !pushKeysMatch(existing, p256dh, auth)
      ) {
        throw new ForbiddenException(
          'مش قادرين نتحقق إن الجهاز ده بتاعك — فعّل الإشعارات من الجهاز نفسه',
        );
      }
      // سقف اشتراكات للمستخدم: أجهزة حقيقية قليلة؛ بلا سقف يقدر حساب
      // واحد يزرع آلاف النقاط ويحوّل كل إشعار لسيل طلبات صادرة.
      const mine = await repo.find({ where: { userId } });
      if (mine.length >= 10 && !mine.some((r) => r.endpoint === endpoint)) {
        throw new BadRequestException(
          'وصلت لأقصى عدد أجهزة للإشعارات — أوقف الإشعارات من جهاز قديم الأول',
        );
      }
      if (existing) {
        existing.userId = userId;
        existing.p256dh = p256dh;
        existing.auth = auth;
        existing.userAgent = dto.userAgent ?? existing.userAgent;
        await repo.save(existing);
        return { subscribed: true, updated: true };
      }
      const row = repo.create({
        userId,
        endpoint,
        p256dh,
        auth,
        userAgent: dto.userAgent ?? undefined,
      });
      await repo.save(row);
      return { subscribed: true, updated: false };
    };
    const manager = this.subs.manager;
    if (
      manager &&
      typeof manager.transaction === 'function' &&
      typeof manager.query === 'function'
    ) {
      return manager.transaction(async (tx) => {
        await tx.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`push-subscribe:user:${userId}`],
        );
        await tx.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`push-subscribe:endpoint:${endpoint}`],
        );
        return run(tx.getRepository(PushSubscription));
      });
    }
    return run(this.subs);
  }

  // احذف اشتراك إشعارات (أوقف الإشعارات لهذا الجهاز).
  async unsubscribe(userId: string, endpoint: string) {
    const res = await this.subs.delete({ userId, endpoint: endpoint.trim() });
    return { removed: (res.affected ?? 0) > 0 };
  }

  // اشتراكات الإشعارات الخاصة بالمستخدم الحالي.
  listMine(userId: string) {
    return this.subs
      .find({ where: { userId }, order: { createdAt: 'ASC' } })
      .then((rows) =>
        rows.map((r) => ({
          // P2-13: endpoint is a delivery capability — return only
          // its hash (ownership comparison), never the URL itself.
          endpointHash: createHash('sha256').update(r.endpoint).digest('hex'),
          userAgent: r.userAgent ?? null,
          createdAt: r.createdAt,
        })),
      );
  }

  /** Send one payload to every subscription of a user. Endpoints the
   *  push service reports as gone (404/410) are pruned. */
  // أرسل إشعارًا لمستخدم: لكل اشتراكاته، واحذف الاشتراكات الميتة (410/404) تلقائيًا.
  async sendToUser(
    userId: string,
    payload: PushPayload,
    opts: {
      allowInactive?: boolean;
      /** Test push / internal probes must not spend WhatsApp. */
      skipWhatsapp?: boolean;
      whatsappIdempotencyKey?: string;
    } = {},
  ): Promise<{
    subscriptions: number;
    sent: number;
    failed: number;
    results: PushSendResult[];
    queued?: boolean;
  }> {
    // P-1: mask BEFORE queueing too, so the raw private text is
    // never stored in the queue either. Idempotent — the direct
    // send masks again at the wire. Bell row already saved raw.
    payload = {
      ...payload,
      title: maskPrivateForPush(payload.title),
      body: maskPrivateForPush(payload.body),
      // P2-8: EN twins are masked BEFORE queue storage too.
      ...(payload.titleEn
        ? { titleEn: maskPrivateForPush(payload.titleEn) }
        : {}),
      ...(payload.bodyEn ? { bodyEn: maskPrivateForPush(payload.bodyEn) } : {}),
    };
    // Coverage-mail P1-1: WhatsApp fan-out for every notification
    // that reaches this choke point (all modules + broadcast),
    // independent of VAPID/push-mute (WhatsApp has its own gates:
    // owner-enabled, secret, per-user mute fail-closed, caps,
    // dedupe/coalesce). Chat bursts coalesce by tag; renotify=false
    // marks burst traffic. Never throws into the caller.
    // Notify7 P1-3: WhatsApp is dispatched in the BACKGROUND
    // after push/SSE below — never awaited on this choke point.
    // It used to sit before localize/queue/SSE, so a hanging Meta
    // (5s timeout x sequential recipients) stalled the original
    // HTTP transition and delayed the instant push channel.
    const whatsappJob =
      this.whatsapp && !opts.skipWhatsapp
        ? {
            title: payload.title,
            body: payload.body,
            titleEn: payload.titleEn,
            bodyEn: payload.bodyEn,
          }
        : null;
    let whatsappDispatched = false;
    const dispatchWhatsapp = () => {
      if (!whatsappJob || !this.whatsapp || whatsappDispatched) return;
      whatsappDispatched = true;
      const waOpts = {
        allowInactive: opts.allowInactive,
        titleEn: whatsappJob.titleEn,
        bodyEn: whatsappJob.bodyEn,
        idempotencyKey: opts.whatsappIdempotencyKey,
        coalesceKey:
          payload.renotify === false && payload.tag ? payload.tag : undefined,
      };
      // Notify8 P1-2: bounded queue inside WhatsappService —
      // a broadcast no longer launches every send at once.
      const wa = this.whatsapp as WhatsappService & {
        enqueueNotification?: (
          u: string,
          t: string,
          b: string,
          o: typeof waOpts,
        ) => unknown;
      };
      try {
        if (typeof wa.enqueueNotification === 'function') {
          wa.enqueueNotification(
            userId,
            whatsappJob.title,
            whatsappJob.body,
            waOpts,
          );
          return;
        }
      } catch (e) {
        this.logger.warn(
          `WhatsApp enqueue failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
        );
        return;
      }
      void this.whatsapp
        .sendNotification(userId, whatsappJob.title, whatsappJob.body, waOpts)
        .then((res) => {
          // Stage5 reliability audit: sendNotification RESOLVES
          // {ok:false, skipped|error} for disabled/muted/failed —
          // recording success on any resolve made a disabled/
          // failed WhatsApp channel look healthy. Skipped is
          // neither success nor failure; a send error is failure.
          if (res?.ok) recordOpsOutcome('whatsapp', true);
          else if (res?.error) recordOpsOutcome('whatsapp', false);
        })
        .catch((e: unknown) => {
          recordOpsOutcome('whatsapp', false);
          this.logger.warn(
            `WhatsApp background dispatch failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
          );
        });
    };
    // P1-6: لغة المستلم على الخادم تحسم نص push؛ إنجليزي
    // بترجمة مكتملة الجودة فقط، وإلا الأصل العربي كما هو.
    try {
      payload = await this.localizePayload(userId, payload);
      if (this.queue) {
        // Instant SSE signal now; the web-push fan-out rides the
        // queue (retry + concurrency cap). Callers get a queued ack
        // instead of per-endpoint results — only in queue mode.
        if (await this.accountPushAllowed(userId, opts.allowInactive)) {
          try {
            this.realtime?.emit(userId, {
              kind: 'notification',
              tag: payload.tag ?? null,
              at: Date.now(),
            });
          } catch {
            /* */
          }
        }
        // P2-8: idempotency key ALWAYS (content hash), not only with
        // a tag — an ambiguous retry must not stack duplicates.
        const idempotencyKey = `push:${userId}:${payload.tag ?? 'notag'}:${createHash('sha256').update(`${payload.title}\n${payload.body}`).digest('hex').slice(0, 16)}`;
        try {
          await this.queue.enqueue(
            'push.send',
            { userId, payload, allowInactive: opts.allowInactive },
            { idempotencyKey },
          );
        } catch (e) {
          // Queue/Redis down or queue full must degrade to the direct
          // send, never fail the order/booking transition that awaited
          // this (the bell row is already the durable record).
          this.logger.error(
            `Push queue enqueue failed, falling back to direct send: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
          );
          const direct = await this.sendToUserDirect(userId, payload, {
            skipRealtime: true,
            allowInactive: opts.allowInactive,
          });
          dispatchWhatsapp();
          return direct;
        }
        dispatchWhatsapp();
        return {
          subscriptions: 0,
          sent: 0,
          failed: 0,
          results: [],
          queued: true,
        };
      }
      const direct = await this.sendToUserDirect(userId, payload, opts);
      dispatchWhatsapp();
      return direct;
    } catch (e) {
      // Notify8 P2-7: a localize/queue/direct-push failure must
      // not silently swallow the WhatsApp copy (it used to run
      // first; backgrounding it made it depend on push success).
      dispatchWhatsapp();
      throw e;
    }
  }

  private async localizePayload(
    userId: string,
    payload: PushPayload,
  ): Promise<PushPayload> {
    let lang: 'ar' | 'en' = payload.lang === 'en' ? 'en' : 'ar';
    if (!payload.lang) {
      // Notify8 P2-9: concurrent notifications for one user
      // share one in-flight language read (no TTL cache).
      let inflight = this.langInflight.get(userId);
      if (!inflight) {
        inflight = (async (): Promise<'ar' | 'en'> => {
          try {
            const mgr = (
              this.subs as unknown as {
                manager?: {
                  query?: (sql: string, p: unknown[]) => Promise<unknown>;
                };
              }
            ).manager;
            if (mgr?.query) {
              const rows = (await mgr.query(
                'SELECT "preferredLang" FROM public.users WHERE id = $1',
                [userId],
              )) as Array<{ preferredLang?: string }>;
              if (rows?.[0]?.preferredLang === 'en') return 'en';
            }
          } catch {
            /* لغة غير معروفة = عربي افتراضي، لا كسر للإشعار */
          }
          return 'ar';
        })().finally(() => {
          if (this.langInflight.get(userId) === inflight)
            this.langInflight.delete(userId);
        });
        this.langInflight.set(userId, inflight);
      }
      lang = await inflight;
    }
    if (lang !== 'en') return { ...payload, lang: 'ar' };
    const titleEn =
      payload.titleEn ||
      (assessTranslationQuality(payload.title, 'en').complete
        ? translateArToEn(payload.title)
        : '');
    const bodyEn =
      payload.bodyEn ||
      (assessTranslationQuality(payload.body, 'en').complete
        ? translateArToEn(payload.body)
        : '');
    if (!titleEn && !bodyEn) return { ...payload, lang: 'ar' };
    return {
      ...payload,
      title: titleEn || payload.title,
      body: bodyEn || payload.body,
      lang: 'en',
    };
  }

  private async sendToUserDirect(
    userId: string,
    payload: PushPayload,
    opts: { skipRealtime?: boolean; allowInactive?: boolean } = {},
  ): Promise<{
    subscriptions: number;
    sent: number;
    failed: number;
    results: PushSendResult[];
  }> {
    const cap = sanitizeBoundedInt(process.env.PUSH_DIRECT_CONCURRENCY, 16, 64);
    if (this.directClosed) throw new Error('push service shutting down');
    // Union: reliability8 bounded waiters (cap + wait deadline,
    // shed past either) with stage5-reliability slot TRANSFER —
    // a granted waiter inherits the slot (directRunning
    // unchanged), so a fresh caller can never steal the freed
    // slot and push running past the cap; fresh callers queue
    // behind existing waiters.
    if (this.directWaiters.length > 0 || this.directRunning >= cap) {
      const waiterCap = sanitizeBoundedInt(
        process.env.PUSH_DIRECT_WAITER_CAP,
        256,
        4096,
      );
      if (this.directWaiters.length >= waiterCap) {
        recordOpsOutcome('push', false, Date.now(), 'direct-shed');
        throw new Error('push direct queue full — shed');
      }
      const waitMs = sanitizeBoundedInt(
        process.env.PUSH_DIRECT_WAIT_MS,
        10_000,
        60_000,
      );
      const granted = await new Promise<boolean>((resolve, reject) => {
        const entry = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const i = this.directWaiters.indexOf(entry);
            if (i >= 0) this.directWaiters.splice(i, 1);
            reject(new Error('push direct queue wait timed out — shed'));
          }, waitMs),
        };
        entry.timer.unref?.();
        this.directWaiters.push(entry);
      });
      if (!granted || this.directClosed) {
        if (granted) this.releaseDirectSlot();
        throw new Error('push service shutting down');
      }
    } else {
      this.directRunning += 1;
    }
    const work = this.sendToUserDirectInner(userId, payload, opts);
    this.directInFlight.add(work);
    try {
      const res = await work;
      // P2-11: partial delivery is not a clean success.
      if (res.sent > 0 && res.failed === 0) recordOpsOutcome('push', true);
      else if (res.failed > 0)
        recordOpsOutcome(
          'push',
          false,
          Date.now(),
          res.sent > 0 ? 'partial' : 'failed',
        );
      return res;
    } catch (e) {
      recordOpsOutcome('push', false);
      throw e;
    } finally {
      this.directInFlight.delete(work);
      this.releaseDirectSlot();
    }
  }

  private releaseDirectSlot(): void {
    const next = this.directWaiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(true); // slot transfers; count unchanged
    } else this.directRunning -= 1;
  }

  /** Reliability7 P1-6: queue.close() finally has a caller, and
   *  direct sends drain bounded by the shutdown budget. */
  async onModuleDestroy(): Promise<void> {
    this.directClosed = true;
    for (const w of this.directWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('push service shutting down'));
    }
    // P2-3: queue.close gets at most half the budget; direct
    // sends drain with the rest — components share, not stack.
    const budget = resolveDrainTimeoutMs();
    const drain = (async () => {
      if (this.queue)
        await Promise.race([
          this.queue.close(),
          new Promise((r) => setTimeout(r, Math.floor(budget / 2))),
        ]);
      await Promise.allSettled([...this.directInFlight]);
    })();
    let settled = false;
    await Promise.race([
      drain.then(() => {
        settled = true;
      }),
      new Promise((r) => setTimeout(r, budget)),
    ]);
    if (!settled)
      this.logger.error(
        `push shutdown drain deadline ${budget}ms reached — queue/direct sends may be cut`,
      );
  }

  private async sendToUserDirectInner(
    userId: string,
    payload: PushPayload,
    opts: { skipRealtime?: boolean; allowInactive?: boolean } = {},
  ): Promise<{
    subscriptions: number;
    sent: number;
    failed: number;
    results: PushSendResult[];
  }> {
    // Coverage-seed E2: account gate FIRST — a suspended/deleted
    // account gets no SSE signal either (allowInactive security
    // alerts still pass). Muted push still gets the in-app signal.
    if (!(await this.accountPushAllowed(userId, opts.allowInactive))) {
      return { subscriptions: 0, sent: 0, failed: 0, results: [] };
    }
    if (!opts.skipRealtime) {
      try {
        this.realtime?.emit(userId, {
          kind: 'notification',
          tag: payload.tag ?? null,
          at: Date.now(),
        });
      } catch {
        /* */
      }
    }
    if (!opts.allowInactive) {
      const prefs = await this.getPreferences(userId);
      if (!prefs.pushEnabled) {
        return { subscriptions: 0, sent: 0, failed: 0, results: [] };
      }
    }
    const cfg = this.requireConfigured();
    void cfg;
    const rows = await this.subs.find({ where: { userId } });
    if (rows.length === 0)
      return { subscriptions: 0, sent: 0, failed: 0, results: [] };
    const sender = this.getSender();
    // R62 — per-event tag: every notification used to share the single
    // tag 'diarb-negm' (and the single FCM topic), so distinct pushes
    // replaced each other on the device — Ahmed received 1 of 3 test
    // pushes. An explicit tag (order-<id>) lets updates to the SAME
    // order replace each other while different orders stack; with no
    // explicit tag each send gets a fresh unique one.
    const tag = payload.tag?.trim()
      ? payload.tag.trim().slice(0, 100)
      : uniqueTag();
    const body = JSON.stringify({
      title: slicePushText(maskPrivateForPush(payload.title), 100),
      body: slicePushText(maskPrivateForPush(payload.body), 200),
      url: safePushUrl(payload.url),
      tag,
      renotify: payload.renotify !== false,
      lang: payload.lang === 'en' ? 'en' : 'ar',
      ...(payload.lang === 'en' || payload.lang === 'ar'
        ? { lang: payload.lang }
        : {}),
      ...(payload.titleEn
        ? {
            titleEn: slicePushText(maskPrivateForPush(payload.titleEn), 100),
          }
        : {}),
      ...(payload.bodyEn
        ? { bodyEn: slicePushText(maskPrivateForPush(payload.bodyEn), 200) }
        : {}),
    });
    // Audit-resilience (Team O): sends were sequential with NO
    // timeout — one stalled push endpoint (web-push defaults to no
    // socket timeout) hung every notify() caller (order/booking
    // transitions await push) and each extra device stacked another
    // unbounded wait (up to 10 subscriptions). Bound each send at
    // 10s and fan out in parallel; result order still follows rows.
    const results: PushSendResult[] = await Promise.all(
      rows.map(async (row): Promise<PushSendResult> => {
        if (
          !isAllowedPushEndpoint(row.endpoint) ||
          !isValidPushKeys(row.p256dh, row.auth)
        ) {
          await this.subs.delete({ id: row.id });
          return {
            endpoint: row.endpoint,
            ok: false,
            pruned: true,
            error: arabicDiagnosticError('إرسال الإشعار'),
          };
        }
        try {
          // Audit-api-edge (LOW): socket timeout so a hung push service
          // cannot stall notify paths that await the send.
          const options: webpush.RequestOptions = {
            TTL: 4 * 3600,
            urgency: 'normal',
            timeout: 10_000,
          };
          const topic = fcmTopic(tag);
          if (topic) options.topic = topic;
          // web-push `timeout` does not bound a hanging CONNECT
          // (proxy/DNS stall held a register request 300s), so race
          // the sender against the same 10s budget.
          const res = await Promise.race([
            sender(
              {
                endpoint: row.endpoint,
                keys: { p256dh: row.p256dh, auth: row.auth },
              },
              body,
              options,
            ),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error('push send timeout')),
                10_000,
              ),
            ),
          ]);
          return {
            endpoint: row.endpoint,
            ok: true,
            statusCode: res.statusCode,
          };
        } catch (e) {
          const status = (e as { statusCode?: number })?.statusCode;
          if (status === 404 || status === 410) {
            await this.subs.delete({ id: row.id });
            return {
              endpoint: row.endpoint,
              ok: false,
              statusCode: status,
              pruned: true,
            };
          }
          this.logger.error(
            `Push send failed (status ${status ?? 'n/a'}): ${redactLogString(e instanceof Error ? e.message : String(e))}`,
          );
          return {
            endpoint: row.endpoint,
            ok: false,
            statusCode: status,
            error: arabicDiagnosticError('إرسال الإشعار'),
          };
        }
      }),
    );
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
    // P2-6 cooldown: one test push per user per minute.
    const now = Date.now();
    const last = this.testCooldown.get(userId) ?? 0;
    if (now - last < 60_000) {
      throw new HttpException('استنى دقيقة قبل ما تبعت إشعار تجريبي تاني', 429);
    }
    this.testCooldown.set(userId, now);
    if (this.testCooldown.size > 5000) {
      let i = 0;
      for (const k of this.testCooldown.keys()) {
        if (++i > 2500) break;
        this.testCooldown.delete(k);
      }
    }
    return this.sendToUser(
      userId,
      {
        title: 'ديرب نجم — إشعار تجريبي',
        body: 'وصل الإشعار! ستظهر هنا تحديثات طلباتك وحجوزاتك.',
        titleEn: 'Diarb Negm — test notification',
        bodyEn: 'It works! Your order and booking updates will appear here.',
        url: './',
      },
      { skipWhatsapp: true },
    );
  }
}

@Controller('push')
export class PushController {
  constructor(
    private push: PushService,
    private realtime: RealtimeService,
    @Optional() @InjectDataSource() private ds?: DataSource,
  ) {}

  /** قناة التحديث اللحظي (SSE) للمستخدم الحالي — إشارات صغيرة بس. */
  @UseGuards(JwtAuthGuard)
  @Sse('events')
  async events(
    @CurrentUser() user: AuthedUser,
    @Res({ passthrough: true })
    res: {
      setHeader?: (k: string, v: string) => void;
      writableLength?: number;
    },
    @Headers('last-event-id') lastEventId?: string,
  ): Promise<Observable<MessageEvent>> {
    // Bind the stream to the tokenVersion AND auth session (sid)
    // the guard just verified: global revoke moves the version,
    // per-device revoke kills the sid row, suspend flips status —
    // immediate close triggers plus the periodic revalidation
    // then close this open stream. Reconnect re-runs the guard,
    // so a revoked token/session can never resubscribe.
    try {
      return this.realtime.stream(user.id, {
        // Coverage-seed E2: admission class from DB row, not JWT
        // claim — owner quota only for the Platform Owner; a
        // vendor-scoped employee counts as vendor, other admins
        // as customer-class (no owner bulkhead ride-along).
        admissionClass: await this.admissionClassFor(user),
        lastEventId: Number(lastEventId) || null,
        // Fix E: res is the backpressure sink — its writableLength
        // bounds bytes buffered for a client that stops reading.
        sink: res ?? null,
        tokenVersion: user.tv ?? 0,
        sid: user.sid ?? null,
        // Impersonation tokens have no registry session and cannot
        // refresh: bound the stream by the JWT expiry and by the
        // impersonating owner staying active (sweep-enforced).
        impBy: user.imp ? (user.impBy ?? null) : null,
        impSid: user.imp ? (user.impSid ?? null) : null,
        impTv: user.imp ? (user.impTv ?? null) : null,
        expiresAtMs: user.imp && user.exp ? user.exp * 1000 : null,
      });
    } catch (e) {
      // D-2 shed: global per-process ceiling full. Answer before
      // any SSE headers — 503 + jittered Retry-After; the client
      // parks for it and slow polling covers the gap. Auth already
      // passed (guard ran first), so this never masks a 401.
      if (e instanceof RealtimeCapacityError) {
        res?.setHeader?.('Retry-After', String(e.retryAfterSeconds));
        throw new ServiceUnavailableException({
          statusCode: 503,
          code: 'sse-capacity',
          message: 'التحديث اللحظي مشغول دلوقتي — هيشتغل لوحده بعد لحظات',
          retryAfterSeconds: e.retryAfterSeconds,
        });
      }
      throw e;
    }
  }

  private async admissionClassFor(
    user: AuthedUser,
  ): Promise<RealtimeAdmissionClass> {
    try {
      const db = this.ds
        ? await this.ds.getRepository(User).findOne({
            where: { id: user.id },
            select: {
              id: true,
              role: true,
              email: true,
              scopeVendorId: true,
            },
          })
        : null;
      if (db) {
        if (isPlatformOwnerIdentity(db)) return 'owner';
        if (db.role === 'vendor' || db.scopeVendorId) return 'vendor';
        if (db.role === 'courier') return 'courier';
        return 'customer';
      }
    } catch {
      /* fall through to claim-based */
    }
    return user.role === 'vendor'
      ? 'vendor'
      : user.role === 'courier'
        ? 'courier'
        : 'customer';
  }

  /** Public: the frontend needs the public key to subscribe, and the
   *  configured flag to hide the toggle when push is not set up. */
  @Get('vapid-public-key')
  vapidPublicKey() {
    return {
      configured: this.push.configured(),
      publicKey: this.push.vapidPublicKey(),
    };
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
  @Get('preferences')
  getPreferences(@CurrentUser() user: AuthedUser) {
    return this.push.getPreferences(user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Put('preferences')
  setPreferences(
    @CurrentUser() user: AuthedUser,
    @Body() dto: PushPreferencesDto,
  ) {
    return this.push.setPreferences(user.id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('test')
  sendTest(@CurrentUser() user: AuthedUser) {
    return this.push.sendTest(user.id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([PushSubscription]), WhatsappModule],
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
