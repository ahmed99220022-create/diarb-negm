// R55 — photo upload to Supabase Storage (the app's EXISTING free
// Supabase project — no new account, no card).
//
// WHY SUPABASE STORAGE: the free project already includes 1 GB of
// file storage (50 MB per object, 5 GB egress) on top of the 500 MB
// Postgres the app already uses — verified on the Supabase pricing
// page and in the Storage docs. The only credential it needs is the
// project's EXISTING service_role key (Project Settings → API), read
// from env vars SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY — the key
// already exists in Ahmed's Supabase dashboard; nobody has to sign
// up for anything new. Until those two env vars are set the endpoint
// answers 503 photo-storage-not-configured and the app keeps its
// current behaviour (photos as downscaled base64 data URLs in the
// imageUrl columns — works, but eats the 500 MB database quota).
//
// WHY NOT THE ALTERNATIVES: Cloudinary Free is also genuinely free
// ($0, no card, 25 credits/mo = 25 GB storage OR 25 GB bandwidth OR
// 25k transformations) but needs a NEW account + API keys in Ahmed's
// name; Railway volumes are persistent but metered ($0.15/GB/mo) and
// capped at 0.5 GB on Free, and files on a volume are not served to
// browsers without extra code; GitHub repo storage would abuse the
// repo and needs a write token; Imgur anonymous upload forbids use
// as a CDN in its ToS and needs a client id. Supabase Storage is the
// only route that is free, no-card, AND needs no new account.
//
// FLOW: POST /uploads/photo (auth, multipart file + kind) → validate
// (image/jpeg|png|webp, ≤ 5 MB — the frontend already downscales to
// 880 px JPEG, so real uploads are ~100–300 KB) → ensure the public
// `photos` bucket exists (auto-created with the service key) → PUT
// the bytes to Supabase Storage REST → return the public URL, which
// the caller stores in the entity's imageUrl column exactly like the
// base64 data URL it replaces.
import {
  Module, Injectable, Controller, Post, Get, Body, UseGuards, UseInterceptors,
  UploadedFile, BadRequestException, ServiceUnavailableException,
  BadGatewayException, Inject, Optional, Catch, ArgumentsHost,
  ExceptionFilter, HttpException, UseFilters, Logger, Param, Query, Res,
  ForbiddenException, NotFoundException, NestInterceptor, ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Observable, map } from 'rxjs';
import { createHmac, timingSafeEqual } from 'crypto';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn } from 'class-validator';
import { randomUUID } from 'crypto';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { arabicDiagnosticError } from '../http-exception-filter';
import { pruneRateLimitMap } from '../rate-limit-window';

/** DI token for the HTTP client so unit tests can substitute a fake
 *  Supabase Storage server without touching the network. */
export const STORAGE_FETCH_TOKEN = 'R55_STORAGE_FETCH';
export type StorageFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const PHOTO_BUCKET = 'photos';
/** تدقيق أمني 2026-12-12 — الروشتات وصور الإيصالات بيانات حساسة
 *  (صحية/مالية) وكانت تُرفع لنفس الدلو العام: أي حد معاه الرابط
 *  يفتحها للأبد بلا تسجيل دخول. دلوقتي ليها دلو خاص (public:false)
 *  والقيمة المخزنة رابط كائن غير عام؛ العرض بيتم برابط موقّع قصير
 *  العمر (ساعة) بيولّده الخادم لحظة القراءة (PrivatePhotoInterceptor)
 *  وبيقدّمه بروكسي الخادم نفسه — الرابط المسرب يموت بعد ساعة. */
export const PRIVATE_PHOTO_BUCKET = 'photos-private';
// Blocker-documents: 'document' = verification documents (ID / trade
// licence / tax card / shop photo) — same private treatment as rx/receipt.
// Blocker-avatar-rx: 'rx' stays in the SENSITIVE set for LEGACY objects
// only (see PHOTO_KINDS below): any rx/ URL already stored anywhere
// must keep being signed for authenticated reads / stripped for guests
// and served only via the signed proxy — never raw. Removing rx here
// would re-publicise legacy prescription objects.
export const SENSITIVE_PHOTO_KINDS = ['rx', 'receipt', 'document'] as const;
export function isSensitivePhotoKind(kind: string): boolean {
  return (SENSITIVE_PHOTO_KINDS as readonly string[]).includes(kind);
}

/** فحص محتوى فعلي (magic bytes) — نوع الملف المعلن من العميل كان
 *  هو الفحص الوحيد، فأي ملف (HTML/SVG/سكربت) بيتلبس image/jpeg
 *  ويتخزن ويتقدم من الدلو العام. النوع الحقيقي من البايتات الأولى
 *  بس، ولازم يطابق المعلن. */
export function sniffImageType(buf: Buffer): string | null {
  if (!buf || buf.length < 3) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const SIGNED_TTL_MS = 60 * 60 * 1000;
function signingSecret(): string | null {
  return process.env.JWT_SECRET?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null;
}
export function signPrivatePhoto(bucket: string, path: string, exp: number): string | null {
  const secret = signingSecret();
  if (!secret) return null;
  return createHmac('sha256', secret).update(`${bucket}/${path}.${exp}`).digest('hex');
}
export function verifyPrivatePhoto(bucket: string, path: string, exp: number, sig: string): boolean {
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = signPrivatePhoto(bucket, path, exp);
  if (!expected || !sig || sig.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}
/** رابط حسّاس مخزّن (دلو خاص جديد، أو دلو عام قديم قبل الإصلاح)
 *  → رابط بروكسي موقّع قصير العمر. غير الحساس يفضل زي ما هو. */
const SENSITIVE_URL_RE = /https?:\/\/[^\s"'<>]+\/storage\/v1\/object\/(?:public\/)?(photos-private|photos)\/((?:rx|receipt|document)\/[^\s"'<>?#]+)/g;
export function rewriteSensitivePhotoUrls(
  value: unknown,
  baseUrl: string,
  seen: WeakSet<object> = new WeakSet(),
  authenticated = true,
): unknown {
  if (typeof value === 'string') {
    if (!value.includes('/storage/v1/object/')) return value;
    return value.replace(SENSITIVE_URL_RE, (_m, bucket: string, path: string) => {
      // Ultimate-security: never SIGN a sensitive photo into an
      // unauthenticated/public response (e.g. a product/vendor image
      // field pointing at someone's rx/receipt object would otherwise
      // be re-publicised, signed, to every guest and shared cache).
      // Guests get the URL stripped; scoped authenticated reads sign.
      if (!authenticated) return '';
      const exp = Date.now() + SIGNED_TTL_MS;
      const sig = signPrivatePhoto(bucket, path, exp);
      if (!sig || !baseUrl) return '';
      return `${baseUrl}/uploads/private/${path}?b=${bucket}&exp=${exp}&sig=${sig}`;
    });
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((v) => rewriteSensitivePhotoUrls(v, baseUrl, seen, authenticated));
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      // Entity/class instances (e.g. Notification rows returned as-is):
      // rewrite own enumerable fields in place — skipping them leaked
      // the raw public receipt/rx URL inside notification data.
      const rec = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        rec[k] = rewriteSensitivePhotoUrls(v, baseUrl, seen, authenticated);
      }
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteSensitivePhotoUrls(v, baseUrl, seen, authenticated);
    }
    return out;
  }
  return value;
}

/** يوقّع روابط الصور الحساسة في كل رد JSON لحظة القراءة — القيمة
 *  المخزنة في قاعدة البيانات بلا توقيع وبلا صلاحية عامة. رد الرفع
 *  نفسه مستثنى: العميل بيخزّن القيمة اللي رجعت له، فلازم ترجع
 *  بصورتها المخزنة لا برابط موقّع هيموت بعد ساعة. */
@Injectable()
export class PrivatePhotoInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest();
    const path = String(req?.path ?? req?.url ?? '').split('?')[0];
    if (String(req?.method ?? '').toUpperCase() === 'POST' && path.endsWith('/uploads/photo')) {
      return next.handle();
    }
    // Audit-frontend-deep: the signed URL's base comes from request
    // headers — validate both halves, or a spoofed Host /
    // X-Forwarded-Proto mints signed private-photo URLs on an
    // attacker host (cacheable/shareable for the TTL). An invalid
    // host yields no base URL, and rewriteSensitivePhotoUrls then
    // strips instead of signing (fail closed).
    const protoRaw = String(req?.headers?.['x-forwarded-proto'] ?? req?.protocol ?? 'https').split(',')[0].trim().toLowerCase();
    const proto = protoRaw === 'http' || protoRaw === 'https' ? protoRaw : '';
    const host = String(req?.headers?.host ?? '').trim().toLowerCase();
    const hostOk = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(host) && !host.includes('..');
    const baseUrl = proto && hostOk ? `${proto}://${host}` : '';
    // Audit-frontend-deep (HIGH): signing used to key off the mere
    // PRESENCE of an Authorization header — any bogus header on a
    // public read (or any logged-in user reading a public field
    // where a sensitive storage URL was planted as text) received a
    // signed rx/receipt URL. Sign only on STRICT-guarded reads
    // (JwtAuthGuard sets __dnStrictAuth + req.user after DB checks);
    // public/optional reads strip, exactly like guests.
    const strictAuthed = req?.__dnStrictAuth === true && Boolean(req?.user);
    return next.handle().pipe(map((data) => rewriteSensitivePhotoUrls(data, baseUrl, new WeakSet(), strictAuthed)));
  }
}
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
/** Kinds accepted for NEW uploads — each has a real DB column and a
 *  real caller that stores the returned URL:
 *  product → products.imageUrl, vendor → vendors.imageUrl,
 *  ad → listings/ads imageUrl, receipt → receiptPhotoUrl columns,
 *  document → verification_documents.fileUrl.
 *  Blocker-avatar-rx: 'avatar' and 'rx' were accepted here but have
 *  NO column and NO caller (the frontend never sends them; there is
 *  no user/vendor avatar column), so every such upload was an orphan
 *  object nobody could reference or clean up by row. Prescriptions
 *  do not use this endpoint at all: the rx order flow carries the
 *  photo inline as orders.rxImageDataUrl (data:image/…, commerce
 *  module), which is unchanged. Both kinds are therefore rejected
 *  for new uploads (DTO @IsIn + service check, 400 photo-bad-kind,
 *  before any storage call). Legacy rx/ objects stay sensitive
 *  (SENSITIVE_PHOTO_KINDS / SENSITIVE_URL_RE / downloadPrivate) and
 *  legacy rx/ + avatar/ objects stay deletable/listable for reset
 *  cleanup (STORAGE_KIND_PREFIXES) — only new uploads stop. */
export const PHOTO_KINDS = ['product', 'vendor', 'ad', 'receipt', 'document'] as const;
export type PhotoKind = (typeof PHOTO_KINDS)[number];

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export class UploadPhotoDto {
  @IsIn([...PHOTO_KINDS]) kind!: PhotoKind;
}

export interface UploadedPhotoFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

function stripQuotes(v: string): string {
  // R56: a key/URL pasted into Railway with surrounding quotes ("eyJ...")
  // is not a valid JWT and Supabase answers 400 — trim() alone would
  // not save it. A JWT/URL never legitimately starts or ends with a
  // quote, so stripping one surrounding pair is safe.
  return v.replace(/^["']/, '').replace(/["']$/, '');
}

/** R56: warn once per process when the configured key is not a legacy
 *  JWT (three dot-separated segments). The new Supabase publishable /
 *  secret keys (sb_publishable_… / sb_secret_…) are NOT JWTs and the
 *  Storage REST API rejects them with HTTP 400 "Invalid JWT" — the
 *  exact symptom of the live R55 502. The request is still attempted
 *  (behaviour unchanged); this is a server-side hint only, never
 *  returned to the client. */
let warnedNonJwtKey = false;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const keyLogger = new Logger('UploadsService');

function storageConfig(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return null;
  const cfg = { url: stripQuotes(url), key: stripQuotes(key) };
  if (!warnedNonJwtKey && !JWT_SHAPE.test(cfg.key)) {
    warnedNonJwtKey = true;
    keyLogger.warn(
      'SUPABASE_SERVICE_ROLE_KEY does not look like a legacy JWT service_role key — ' +
      'paste the LEGACY service_role key from Supabase dashboard → Project Settings → API ' +
      '(not a publishable/secret key, not the anon key). Storage calls will fail with HTTP 400.',
    );
  }
  return cfg;
}

/** Blocker-documents — the ONLY fileUrl a verification document may
 *  carry: a reference this app itself issued from POST /uploads/photo
 *  with kind 'document', i.e. exactly
 *  `<SUPABASE_URL>/storage/v1/object/photos-private/document/<userId>/<uuid>.<jpg|png|webp>`
 *  where <userId> is one of the allowed uploaders (the submitter or
 *  the vendor owner — an admin/team member may submit the owner's
 *  upload, nobody may attach another person's document). Arbitrary
 *  external URLs, the public bucket, other kinds, query/fragment
 *  suffixes and non-uuid filenames are all rejected: before this,
 *  fileUrl was unvalidated free text returned to reviewers. When
 *  storage is not configured no app-issued ref can exist, so every
 *  non-empty value is rejected (fail closed). Returns the canonical
 *  (trimmed) ref, or null when invalid. Existing stored rows are
 *  never re-validated on read — only new submissions are gated. */
const DOCUMENT_REF_TAIL_RE = /^([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp)$/i;
export function parseVerificationDocumentRef(
  fileUrl: unknown,
  allowedUserIds: readonly (string | null | undefined)[],
): string | null {
  if (typeof fileUrl !== 'string') return null;
  const s = fileUrl.trim();
  if (!s || s.length > 2048 || /\s/.test(s)) return null;
  const cfg = storageConfig();
  if (!cfg) return null;
  const prefix = `${cfg.url}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/document/`;
  if (!s.startsWith(prefix)) return null;
  const m = DOCUMENT_REF_TAIL_RE.exec(s.slice(prefix.length));
  if (!m) return null;
  const allowed = new Set(allowedUserIds.filter((x): x is string => Boolean(x)));
  if (!allowed.has(m[1])) return null;
  return s;
}

/** R56-F2b: Supabase Storage sends most client errors with HTTP 400 on
 *  the wire and keeps the real status in the body's `statusCode` string
 *  (storage server `src/internal/errors/renderable.ts`: the
 *  `userStatusCode` field that would put the real status on the wire is
 *  optional and is never populated in `codes.ts`, so nothing overrides
 *  the 400 default). A missing bucket therefore arrives as HTTP 400 +
 *  body {"statusCode":"404","code":"NoSuchBucket","error":"Bucket not
 *  found","message":"Bucket not found"} — NOT as HTTP 404. The R55 code
 *  branched on the wire status alone, so "the bucket does not exist
 *  yet" was treated as a hard upstream failure and the first upload of
 *  a fresh project 502'd forever, with a perfectly valid key. (The live
 *  project proves the renderer on its own host: GET
 *  /object/public/photos/... for the not-yet-created bucket answers
 *  outer HTTP 400 + inner "404"/NoSuchBucket, re-verified 2026-12-06.)
 *  Classify on the BODY: NoSuchBucket / "Bucket not found" means the
 *  bucket is missing and must be created; anything else (e.g. "Invalid
 *  JWT") is a real failure. */
export function isBucketNotFoundBody(bodyText: string): boolean {
  let parsed: any = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  // `code` is the stable identifier Supabase docs tell you to branch on.
  if (parsed.code === 'NoSuchBucket') return true;
  const text = `${parsed.error ?? ''} ${parsed.message ?? ''}`;
  return String(parsed.statusCode) === '404' && /bucket not found/i.test(text);
}

/** Same 400-on-the-wire renderer: creating a bucket that already exists
 *  arrives as HTTP 400 + body {"statusCode":"409","code":
 *  "BucketAlreadyExists",...}, not HTTP 409 — a boot race that created
 *  the bucket a millisecond earlier must not 502. */
export function isBucketAlreadyExistsBody(bodyText: string): boolean {
  let parsed: any = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.code === 'BucketAlreadyExists') return true;
  const text = `${parsed.error ?? ''} ${parsed.message ?? ''}`;
  return String(parsed.statusCode) === '409' && /already exists/i.test(text);
}
@Catch()
export class MulterErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const code = (exception as { code?: string })?.code;
    if (code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({
        statusCode: 400, code: 'photo-too-large',
        message: 'الصورة كبيرة أوي — أقصاها 10 ميجا',
      });
      return;
    }
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      res.status(exception.getStatus()).json(
        typeof body === 'object' && body !== null ? body : { statusCode: exception.getStatus(), message: body },
      );
      return;
    }
    res.status(500).json({ statusCode: 500, message: 'حدث خطأ داخلي في الخادم — حاول مرة أخرى' });
  }
}

/** R64 Path A (D19) — استخرج مسار التخزين من رابط عام في دلو
 *  `photos` (الجزء بعد `/storage/v1/object/public/photos/` أو بعد
 *  `/storage/v1/object/photos/`). أي رابط آخر (Unsplash، data:،
 *  رابط خارجي) يعطي null — الصورة ليست في الدلو فلا تُحذف. */
export function extractStoragePath(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/\/storage\/v1\/object\/(?:public\/)?(?:photos-private|photos)\/(.+)$/);
  if (!m) return null;
  const path = m[1].split('?')[0].split('#')[0].replace(/^\/+/, '');
  if (!path || path.includes('..')) return null;
  return path;
}

/** R64 Path A (D19) — بادئات الأنواع المسموح حذفها من الدلو.
 *  Deliberately a SUPERSET of PHOTO_KINDS: 'rx/' and 'avatar/' are no
 *  longer uploadable (blocker-avatar-rx) but legacy objects under
 *  those prefixes must remain removable/listable so reset cleanup
 *  can still purge them. Do not trim this list to PHOTO_KINDS. */
export const STORAGE_KIND_PREFIXES = ['receipt/', 'product/', 'rx/', 'vendor/', 'ad/', 'avatar/', 'document/'] as const;

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(
    @Optional() @Inject(STORAGE_FETCH_TOKEN) private fetchFn?: StorageFetchFn,
  ) {}

  configured(): boolean {
    return storageConfig() !== null;
  }

  private fetchImpl(): StorageFetchFn {
    return this.fetchFn ?? fetch;
  }

  /** R56-F2b: read a storage response body exactly once as text — a
   *  fetch Response body is single-use, so the branch decision
   *  (isBucketNotFoundBody) and the server-side log must share one read. */
  private async readBodyText(res: Response): Promise<string> {
    try {
      if (typeof (res as any).text === 'function') return String(await (res as any).text());
      return JSON.stringify(await (res as any).json?.().catch(() => ({})));
    } catch {
      return '';
    }
  }

  private logStorageErrorText(step: string, status: number, body: string): void {
    this.logger.error(
      `Photo storage ${step} failed: HTTP ${status} — ${body.slice(0, 500) || '(empty body)'}`,
    );
  }

  /** R56: log a failed Storage call server-side (Railway logs) so a
   *  future 400/500 is identifiable — Supabase's body names the real
   *  cause ("Invalid JWT", "Bucket not found", ...). The body is NEVER
   *  put in the API response and never contains the key (Supabase
   *  error bodies do not echo credentials); truncate defensively. */
  private async logStorageError(step: string, res: Response): Promise<void> {
    this.logStorageErrorText(step, res.status, await this.readBodyText(res));
  }

  private requireConfigured() {
    const cfg = storageConfig();
    if (!cfg) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'photo-storage-not-configured',
        message: 'تخزين الصور مش مهيأ على الخادم لسه — كلّم إدارة المنصة',
      });
    }
    return cfg;
  }

  private storageHeaders(cfg: { key: string }) {
    return { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` };
  }

  /** Create the public `photos` bucket if it does not exist yet.
   *  R56-F2b: a missing bucket arrives from real Supabase as HTTP 400 +
   *  a NoSuchBucket body, NOT as HTTP 404 (see isBucketNotFoundBody) —
   *  the branch MUST be decided on the body, or the first upload of a
   *  fresh project 502s with a valid key. A literal HTTP 404 is still
   *  accepted as "missing" (defence for any future renderer change). */
  /** Blocker-documents: an existing bucket's public flag is VERIFIED,
   *  not assumed — a pre-existing wrongly-public `photos-private`
   *  (created by hand, or by a racing boot with the wrong flag) used
   *  to pass ensureBucket untouched and every rx/receipt/document
   *  object in it stayed world-readable by direct URL. A mismatched
   *  flag is repaired via the Storage bucket-update API; if the
   *  repair fails the upload fails closed (502) rather than storing
   *  a sensitive object in a public bucket. For a private bucket an
   *  absent/non-boolean `public` in the GET body is also treated as
   *  unverified and repaired (real Supabase always returns it). */
  private async verifyBucketFlag(
    cfg: { url: string; key: string }, bucket: string, isPublic: boolean, getBodyText: string,
  ): Promise<void> {
    let actual: unknown;
    try { actual = JSON.parse(getBodyText)?.public; } catch { actual = undefined; }
    if (actual === isPublic) return;
    if (isPublic && typeof actual !== 'boolean') return; // public bucket: nothing confidential at stake
    this.logger.warn(
      `Storage bucket ${bucket} public flag is ${JSON.stringify(actual ?? null)}, expected ${isPublic} — repairing`,
    );
    const updated = await this.fetchImpl()(`${cfg.url}/storage/v1/bucket/${bucket}`, {
      method: 'PUT',
      headers: { ...this.storageHeaders(cfg), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        public: isPublic,
        file_size_limit: MAX_PHOTO_BYTES,
        allowed_mime_types: Object.keys(MIME_TO_EXT),
      }),
    });
    if (updated.ok) return;
    this.logStorageErrorText('bucket flag repair', updated.status, await this.readBodyText(updated));
    throw new BadGatewayException({
      statusCode: 502, code: 'photo-storage-error',
      message: `إصلاح إعدادات مخزن الصور فشل (HTTP ${updated.status}) — حاول مرة أخرى`,
    });
  }

  async ensureBucket(bucket: string = PHOTO_BUCKET, isPublic: boolean = true): Promise<void> {
    const cfg = this.requireConfigured();
    const fetchFn = this.fetchImpl();
    const get = await fetchFn(`${cfg.url}/storage/v1/bucket/${bucket}`, {
      headers: this.storageHeaders(cfg),
    });
    const bodyText = await this.readBodyText(get);
    if (get.ok) {
      await this.verifyBucketFlag(cfg, bucket, isPublic, bodyText);
      return;
    }
    if (get.status !== 404 && !isBucketNotFoundBody(bodyText)) {
      this.logStorageErrorText('bucket check', get.status, bodyText);
      throw new BadGatewayException({
        statusCode: 502, code: 'photo-storage-error',
        message: `فحص تخزين الصور فشل (HTTP ${get.status}) — حاول مرة أخرى`,
      });
    }
    const created = await fetchFn(`${cfg.url}/storage/v1/bucket`, {
      method: 'POST',
      headers: { ...this.storageHeaders(cfg), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: bucket, name: bucket, public: isPublic,
        file_size_limit: MAX_PHOTO_BYTES,
        allowed_mime_types: Object.keys(MIME_TO_EXT),
      }),
    });
    if (created.ok) return;
    const createBody = await this.readBodyText(created);
    // R56-F2b: a racing boot may have created the bucket first — that
    // arrives as HTTP 409, or as HTTP 400 + BucketAlreadyExists body.
    // The racer may have created it with the WRONG flag, so verify
    // (and repair) instead of returning blind.
    if (created.status === 409 || isBucketAlreadyExistsBody(createBody)) {
      const recheck = await fetchFn(`${cfg.url}/storage/v1/bucket/${bucket}`, {
        headers: this.storageHeaders(cfg),
      });
      const recheckBody = await this.readBodyText(recheck);
      if (!recheck.ok) {
        this.logStorageErrorText('bucket recheck', recheck.status, recheckBody);
        throw new BadGatewayException({
          statusCode: 502, code: 'photo-storage-error',
          message: `فحص تخزين الصور فشل (HTTP ${recheck.status}) — حاول مرة أخرى`,
        });
      }
      await this.verifyBucketFlag(cfg, bucket, isPublic, recheckBody);
      return;
    }
    this.logStorageErrorText('bucket creation', created.status, createBody);
    throw new BadGatewayException({
      statusCode: 502, code: 'photo-storage-error',
      message: `إنشاء مخزن الصور فشل (HTTP ${created.status}) — حاول مرة أخرى`,
    });
  }

  // Ultimate-security: authenticated uploads were unbounded — one
  // account could fill the free 1 GB storage bucket with 5 MB
  // photos. Generous cap (120/hour/user) far above real vendor
  // product-photo work; process-local like the other limiters.
  private uploadHits = new Map<string, number[]>();
  private assertUploadRate(userId: string) {
    const now = Date.now();
    this.uploadHits ??= new Map();
    pruneRateLimitMap(this.uploadHits, (hits) => hits.every((t) => now - t >= 60 * 60 * 1000));
    const hits = (this.uploadHits.get(userId) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    if (hits.length >= 120) {
      throw new BadRequestException({
        statusCode: 429, code: 'photo-rate-limited',
        message: 'رفعت صور كتير في وقت قصير — استنى شوية وحاول تاني',
      });
    }
    hits.push(now);
    this.uploadHits.set(userId, hits);
  }

  async uploadPhoto(userId: string, file: UploadedPhotoFile, kind: PhotoKind) {
    // التحقق من النوع والمحتوى قبل فحص التهيئة: ملف متنكّر يُرفض
    // 400 دايمًا، حتى لو التخزين مش مهيأ.
    if (!PHOTO_KINDS.includes(kind)) {
      throw new BadRequestException({ statusCode: 400, code: 'photo-bad-kind', message: 'نوع الصورة غير معروف' });
    }
    const ext = MIME_TO_EXT[file.mimetype];
    if (!ext) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-bad-type',
        message: 'الصور المقبولة JPEG أو PNG أو WebP بس',
      });
    }
    if (!file.buffer || file.buffer.length === 0) {
      throw new BadRequestException({ statusCode: 400, code: 'photo-empty', message: 'ملف الصورة فاضي' });
    }
    // المحتوى الفعلي لازم يكون صورة من الأنواع المقبولة ويطابق
    // النوع المعلن — ملف متنكّر (HTML/SVG/غيره) يُرفض قبل التخزين.
    if (sniffImageType(file.buffer) !== file.mimetype) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-bad-content',
        message: 'محتوى الملف مش صورة JPEG أو PNG أو WebP صحيحة',
      });
    }
    if (file.size > MAX_PHOTO_BYTES || file.buffer.length > MAX_PHOTO_BYTES) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-too-large',
        message: 'الصورة كبيرة أوي — أقصاها 5 ميجا',
      });
    }
    this.assertUploadRate(userId);
    const cfg = this.requireConfigured();
    const path = `${kind}/${userId}/${randomUUID()}.${ext}`;
    const sensitive = isSensitivePhotoKind(kind);
    const bucket = sensitive ? PRIVATE_PHOTO_BUCKET : PHOTO_BUCKET;
    await this.ensureBucket(bucket, !sensitive);
    const res = await this.fetchImpl()(
      `${cfg.url}/storage/v1/object/${bucket}/${path}`,
      {
        method: 'POST',
        headers: {
          ...this.storageHeaders(cfg),
          'Content-Type': file.mimetype,
          'x-upsert': 'false',
        },
        body: new Uint8Array(file.buffer),
      },
    );
    if (!res.ok) {
      await this.logStorageError('object upload', res);
      throw new BadGatewayException({
        statusCode: 502, code: 'photo-storage-error',
        message: `رفع الصورة فشل (HTTP ${res.status}) — حاول مرة أخرى`,
      });
    }
    return {
      // الحساس: رابط كائن في دلو خاص (لا يفتح بلا مفتاح الخادم) —
      // العرض برابط موقّع قصير العمر عند القراءة. العام زي ما هو.
      url: sensitive
        ? `${cfg.url}/storage/v1/object/${bucket}/${path}`
        : `${cfg.url}/storage/v1/object/public/${bucket}/${path}`,
      path, bucket, private: sensitive,
    };
  }

  /** R64 Path A (D19) — حذف كائن واحد من الدلو. مسار غير صالح
   *  (خارج البادئات المعروفة أو فيه `..`) يُرفض 400 قبل أي طلب
   *  شبكة. كائن غير موجود أصلًا (404) يُعامل كمحذوف (idempotent).
   *  التخزين غير مهيأ (لا مفاتيح) يعطي 503 مثل الرفع — المتصل
   *  يقرر: إعادة التعيين تكتفي بتسجيل الفشل، وحذف الإيصال/المنتج
   *  يتجاهله بصمت. */
  async removeObject(path: string): Promise<{ deleted: boolean; path: string }> {
    if (!path || typeof path !== 'string' || path.includes('..') || path.startsWith('/')) {
      throw new BadRequestException({ statusCode: 400, code: 'photo-bad-path', message: 'مسار التخزين غير صحيح' });
    }
    if (!STORAGE_KIND_PREFIXES.some((p) => path.startsWith(p))) {
      throw new BadRequestException({ statusCode: 400, code: 'photo-bad-path', message: 'مسار التخزين لازم يبدأ بنوع صورة معروف' });
    }
    const cfg = this.requireConfigured();
    const kind = path.split('/')[0];
    const buckets = isSensitivePhotoKind(kind)
      ? [PRIVATE_PHOTO_BUCKET, PHOTO_BUCKET] : [PHOTO_BUCKET];
    let res: Response | null = null;
    for (const bucket of buckets) {
      res = await this.fetchImpl()(
        `${cfg.url}/storage/v1/object/${bucket}/${path}`,
        { method: 'DELETE', headers: this.storageHeaders(cfg) },
      );
      if (res.ok) return { deleted: true, path };
      // 404 في دلو = جرّب اللي بعده (كائن قديم في العام / جديد في الخاص).
      if (res.status !== 404 && buckets.indexOf(bucket) === buckets.length - 1) break;
      if (res.status !== 404) {
        const t = await this.readBodyText(res);
        let missing = false;
        try { const j = JSON.parse(t); missing = j?.code === 'NoSuchObject' || j?.code === 'NotFound' || String(j?.statusCode) === '404'; } catch { /* */ }
        if (!missing) break;
      }
    }
    if (!res) throw new BadGatewayException({ statusCode: 502, code: 'photo-storage-error', message: 'مسح الصورة فشل — حاول مرة أخرى' });
    if (res.status === 404) return { deleted: true, path };
    const bodyText = await this.readBodyText(res);
    // R56-F2b: نفس العارض (400 على السلك + الحالة الحقيقية في
    // الجسم) — «غير موجود» قد يصل 400 + NoSuchObject.
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed?.code === 'NoSuchObject' || parsed?.code === 'NotFound' || String(parsed?.statusCode) === '404') {
        return { deleted: true, path };
      }
    } catch { /* ليس JSON — يسقط على خطأ التخزين أدناه */ }
    this.logStorageErrorText('object delete', res.status, bodyText);
    throw new BadGatewayException({
      statusCode: 502, code: 'photo-storage-error',
      message: `مسح الصورة فشل (HTTP ${res.status}) — حاول مرة أخرى`,
    });
  }

  /** R64 Path A (D19) — حذف جماعي لإعادة التعيين: كل فشل يُسجَّل
   *  ويُعاد في `failed` ولا يُلغي بقية الحذف داخل هذه الدفعة.
   *  (D28: إعادة التعيين نفسها تُلغى عند أي فشل هنا — القرار
   *  في خدمة إعادة التعيين قبل أي تغيير في قاعدة البيانات؛ هذه
   *  الدالة تجمع الفشل فقط، لا تقرر.) التخزين غير المهيأ يعطي
   *  كل المسارات فاشلة بالسبب نفسه. */
  async removeObjects(paths: string[]): Promise<{ deleted: number; failed: { path: string; reason: string }[] }> {
    const failed: { path: string; reason: string }[] = [];
    let deleted = 0;
    for (const p of [...new Set(paths)]) {
      try {
        await this.removeObject(p);
        deleted++;
      } catch (e) {
        // R4-D502 (delta blocker): `failed[].reason` reaches the
        // owner in the reset 200 body — a network failure's raw
        // English («fetch failed») must never ride along. Arabic
        // diagnostic at the source; raw detail in the server log
        // only. Shape ({path, reason}) unchanged.
        this.logger.error(
          `Storage object delete failed for ${p}: ${e instanceof Error ? e.message : String(e)}`,
        );
        failed.push({ path: p, reason: arabicDiagnosticError('حذف ملف من التخزين') });
      }
    }
    return { deleted, failed };
  }

  /** R64 Path A (D19) — سرد كائنات الدلو تحت بادئة (recursive حتى
   *  عمق مجلدين: `<kind>/<userId>/<file>`) — لإعادة التعيين: حذف
   *  كائنات المستخدمين المحذوفين حتى لو لم يعد صفها في قاعدة
   *  البيانات يحمل الرابط. يعيد المسارات الكاملة داخل الدلو. */
  async listObjects(prefix: string): Promise<string[]> {
    const cfg = this.requireConfigured();
    const fetchFn = this.fetchImpl();
    const out: string[] = [];
    const kind = prefix.split('/')[0];
    const buckets = isSensitivePhotoKind(kind)
      ? [PHOTO_BUCKET, PRIVATE_PHOTO_BUCKET] : [PHOTO_BUCKET];
    for (const bucket of buckets) {
      try { await this.listBucketObjects(bucket, prefix, out); }
      catch (e) { if (bucket === buckets[buckets.length - 1] && out.length === 0) throw e; }
    }
    return [...new Set(out)];
  }

  private async listBucketObjects(bucket: string, prefix: string, out: string[]): Promise<void> {
    const cfg = this.requireConfigured();
    const fetchFn = this.fetchImpl();
    const walk = async (p: string, depth: number): Promise<void> => {
      const res = await fetchFn(`${cfg.url}/storage/v1/object/list/${bucket}`, {
        method: 'POST',
        headers: { ...this.storageHeaders(cfg), 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: p, limit: 1000 }),
      });
      if (!res.ok) {
        this.logStorageErrorText('object list', res.status, await this.readBodyText(res));
        throw new BadGatewayException({
          statusCode: 502, code: 'photo-storage-error',
          message: `عرض الصور فشل (HTTP ${res.status}) — حاول مرة أخرى`,
        });
      }
      const rows = (await res.json().catch(() => [])) as { name?: string; id?: string | null }[];
      for (const row of rows) {
        if (!row?.name) continue;
        const full = `${p}${row.name}`;
        // مجلد (id null) = انزل درجة أعمق؛ ملف (id موجود) = كائن.
        if (row.id == null && depth < 2) await walk(`${full}/`, depth + 1);
        else if (row.id != null) out.push(full);
      }
    };
    await walk(prefix, 0);
  }

  /** جلب كائن حساس من التخزين بمفتاح الخادم — للبروكسي الموقّع بس.
   *  الدلو من قائمة مغلقة والمسار بأنواع حساسة فقط. */
  async downloadPrivate(bucket: string, path: string): Promise<{ body: Buffer; contentType: string }> {
    if (bucket !== PHOTO_BUCKET && bucket !== PRIVATE_PHOTO_BUCKET) {
      throw new NotFoundException('الصورة غير موجودة');
    }
    const kind = path.split('/')[0];
    if (!isSensitivePhotoKind(kind) || path.includes('..')) {
      throw new NotFoundException('الصورة غير موجودة');
    }
    const cfg = this.requireConfigured();
    let res = await this.fetchImpl()(
      `${cfg.url}/storage/v1/object/${bucket}/${path}`,
      { headers: this.storageHeaders(cfg) },
    );
    // كائن قديم اتنقل من العام للخاص (سكريبت الترحيل) والرابط
    // المخزّن لسه بيقول photos: جرّب الخاص قبل ما تقول مش موجودة.
    if (!res.ok && bucket === PHOTO_BUCKET) {
      res = await this.fetchImpl()(
        `${cfg.url}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/${path}`,
        { headers: this.storageHeaders(cfg) },
      );
    }
    if (!res.ok) throw new NotFoundException('الصورة غير موجودة');
    const buf = Buffer.from(await res.arrayBuffer());
    const ext = path.split('.').pop()?.toLowerCase();
    const contentType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return { body: buf, contentType };
  }
}

@Controller('uploads')
@UseFilters(MulterErrorFilter)
export class UploadsController {
  constructor(private uploads: UploadsService) {}

  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  @Post('photo')
  uploadPhoto(
    @CurrentUser() user: AuthedUser,
    @UploadedFile() file: UploadedPhotoFile | undefined,
    @Body() dto: UploadPhotoDto,
  ) {
    if (!file) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-missing',
        message: 'ارفق ملف صورة في حقل «file»',
      });
    }
    return this.uploads.uploadPhoto(user.id, file, dto.kind);
  }

  /** بروكسي الصور الحساسة: رابط موقّع قصير العمر (HMAC + انتهاء)
   *  يولّده الخادم عند قراءة أي سجل فيه روشتة/إيصال لمن له حق
   *  قراءة السجل أصلًا. بلا توقيع صحيح أو بعد الانتهاء: 403. */
  @Get('private/:kind/:userId/:file')
  async privatePhoto(
    @Param('kind') kind: string, @Param('userId') userId: string,
    @Param('file') file: string,
    @Query('b') bucket: string, @Query('exp') exp: string, @Query('sig') sig: string,
    @Res() res: any,
  ) {
    const path = `${kind}/${userId}/${file}`;
    if (!verifyPrivatePhoto(bucket ?? '', path, Number(exp), sig ?? '')) {
      throw new ForbiddenException('رابط الصورة غير صالح أو منتهي — أعد فتح السجل من التطبيق');
    }
    const { body, contentType } = await this.uploads.downloadPrivate(bucket, path);
    res.set({
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, max-age=300',
    });
    res.send(body);
  }
}

@Module({
  controllers: [UploadsController],
  providers: [
    UploadsService,
    { provide: STORAGE_FETCH_TOKEN, useValue: fetch },
    { provide: APP_INTERCEPTOR, useClass: PrivatePhotoInterceptor },
  ],
  exports: [UploadsService],
})
export class UploadsModule {}
