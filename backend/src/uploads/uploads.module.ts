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
  UploadDeleteBodyDto,
} from '../body-dtos';
import {
  Module,
  Injectable,
  Controller,
  Post,
  Get,
  Delete,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  ServiceUnavailableException,
  BadGatewayException,
  Inject,
  Optional,
  Catch,
  ArgumentsHost,
  ExceptionFilter,
  HttpException,
  UseFilters,
  Logger,
  Param,
  Query,
  Res,
  Req,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  HttpException as NestHttpException,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  CanActivate,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import type { Response as ExpressResponse } from 'express';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Observable, map } from 'rxjs';
import { createHmac, timingSafeEqual } from 'crypto';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn } from 'class-validator';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { User, Vendor, VendorTeamMember } from '../entities';
import {
  effectivePermissions,
  platformOptionVeto,
  teamMembershipActive,
  teamRowGrantsWithToggles,
} from '../rbac';
import { effectiveAccountStatus } from '../grant-duration';
import { arabicDiagnosticError } from '../http-exception-filter';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';
import { readResponseBodyCapped } from '../ssrf-guard';
import { normalizePathForRateLimit } from '../rate-limit-window';
import {
  sniffImageType,
  imageDimensionsSafe,
  sanitizeImageBytes,
  isSafeImageDataUrl,
  MAX_PHOTO_DIMENSION,
  MAX_PHOTO_PIXELS,
  sniffImageDimensions,
} from '../image-sanitize';
export {
  sniffImageType,
  imageDimensionsSafe,
  sanitizeImageBytes,
  isSafeImageDataUrl,
  MAX_PHOTO_DIMENSION,
  MAX_PHOTO_PIXELS,
  sniffImageDimensions,
};

/** DI token for the HTTP client so unit tests can substitute a fake
 *  Supabase Storage server without touching the network. */
export const STORAGE_FETCH_TOKEN = 'R55_STORAGE_FETCH';
export type StorageFetchFn = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

/** Audit-resilience (Team O): every Storage call is time-bounded.
 *  Before this, a stalled Supabase Storage endpoint hung the request
 *  on undici's ~300s headers timeout (upload/remove/list/private
 *  download all awaited a bare fetch), and a network rejection
 *  (DNS/refused/reset) escaped as a generic 500 instead of the
 *  storage 502 every HTTP failure already produced. 20s covers a
 *  5 MB upload on a slow link while failing fast enough to retry. */
export const STORAGE_FETCH_TIMEOUT_MS = 20_000;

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
/** Scalar text: strings pass, numbers/booleans stringify, objects
 *  never become '[object Object]'. */
function scalarText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint' || typeof x === 'boolean'
      ? String(x)
      : '';
}
/** Unknown JSON value as a record, or null for non-objects. */
function asRecord(x: unknown): Record<string, unknown> | null {
  return x && typeof x === 'object' ? (x as Record<string, unknown>) : null;
}

export function isSensitivePhotoKind(kind: string): boolean {
  return (SENSITIVE_PHOTO_KINDS as readonly string[]).includes(kind);
}

// Adversarial audit2 (2026-12-21): a leaked signed link lived a
// full hour with no revocation. Now: 10-minute TTL, an operator
// revocation epoch in the HMAC (rotating PRIVATE_PHOTO_LINK_EPOCH
// kills every outstanding link at once), an uploader-active check
// at download (suspending/deleting the uploader revokes his
// links), and no-store on the response.
export const SIGNED_TTL_MS = 10 * 60 * 1000;
function privatePhotoLinkEpoch(): string {
  return (process.env.PRIVATE_PHOTO_LINK_EPOCH ?? '').trim() || '0';
}
function signingSecret(): string | null {
  return (
    process.env.JWT_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    null
  );
}
export function signPrivatePhoto(
  bucket: string,
  path: string,
  exp: number,
): string | null {
  const secret = signingSecret();
  if (!secret) return null;
  return createHmac('sha256', secret)
    .update(`${bucket}/${path}.${exp}.${privatePhotoLinkEpoch()}`)
    .digest('hex');
}
export function verifyPrivatePhoto(
  bucket: string,
  path: string,
  exp: number,
  sig: string,
): boolean {
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = signPrivatePhoto(bucket, path, exp);
  if (!expected || !sig || sig.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}
/** رابط حسّاس مخزّن (دلو خاص جديد، أو دلو عام قديم قبل الإصلاح)
 *  → رابط بروكسي موقّع قصير العمر. غير الحساس يفضل زي ما هو.
 *
 *  Audit-api-edge H1 (signer oracle): the rewriter used to sign
 *  EVERY sensitive storage URL found in ANY response string for
 *  anyone presenting any Authorization header — plant a victim's
 *  rx/receipt URL in your vendor imageUrl/description, read the
 *  public vendor list with a fake Bearer, get a fresh signed URL.
 *  Signing is now scoped two ways, and everything else is
 *  STRIPPED (never left as the raw stored URL):
 *   1. the requester must be guard-VERIFIED (req.user set by
 *      JwtAuthGuard/OptionalJwtGuard after signature + DB checks —
 *      header presence alone never counts), and
 *   2. the URL must sit in a field that legitimately carries a
 *      sensitive photo on an authorized record read
 *      (SENSITIVE_PHOTO_FIELDS — the receipt/rx DTO fields,
 *      including nested in notification `data` / audit `details`),
 *      OR belong to the verified requester himself
 *      (path `<kind>/<userId>/…` — his own upload echoed anywhere).
 *  A planted URL in imageUrl/description/name/body of someone
 *  else's photo therefore never signs, whoever asks. The owning
 *  services already authorize the record read itself (order /
 *  booking / dues / notification recipient), so a receipt field
 *  reaching this interceptor was authorized upstream. */
const SENSITIVE_URL_RE =
  /https?:\/\/[^\s"'<>]+\/storage\/v1\/object\/(?:public\/)?(photos-private|photos)\/((?:rx|receipt|document)\/[^\s"'<>?#]+)/g;
export const SENSITIVE_PHOTO_FIELDS = new Set([
  'receiptPhotoUrl',
  'purchaseReceiptPhotoUrl',
  'rxImageDataUrl',
  'receiptUrl',
  'proofImageUrl',
  'fileUrl',
]);
export interface SensitivePhotoScope {
  /** Guard-verified user id (req.user.id) — null/undefined = guest. */
  userId?: string | null;
  /** Field the string sits in (internal recursion). */
  fieldKey?: string;
}
export function rewriteSensitivePhotoUrls(
  value: unknown,
  baseUrl: string,
  seen: WeakSet<object> = new WeakSet(),
  authenticated = true,
  scope: SensitivePhotoScope = {},
): unknown {
  if (typeof value === 'string') {
    if (!value.includes('/storage/v1/object/')) return value;
    return value.replace(
      SENSITIVE_URL_RE,
      (_m, bucket: string, path: string) => {
        if (!authenticated) return '';
        // Phase3 Team B: only canonical app-issued paths are ever
        // signed (`<kind>/<uploaderId>/<uuid>.<ext>`). Encoded,
        // double-slash, dot-segment or nested forms a storage layer
        // might normalize onto another user's object are stripped,
        // never signed — even inside a sensitive field.
        if (
          !/^(?:rx|receipt|document)\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(
            path,
          ) ||
          path.split('/').some((seg) => seg === '.' || seg === '..')
        )
          return '';
        const ownerId = path.split('/')[1];
        const inSensitiveField =
          !!scope.fieldKey && SENSITIVE_PHOTO_FIELDS.has(scope.fieldKey);
        const ownPhoto = !!scope.userId && ownerId === scope.userId;
        if (!inSensitiveField && !ownPhoto) return '';
        const exp = Date.now() + SIGNED_TTL_MS;
        const sig = signPrivatePhoto(bucket, path, exp);
        if (!sig || !baseUrl) return '';
        return `${baseUrl}/uploads/private/${path}?b=${bucket}&exp=${exp}&sig=${sig}`;
      },
    );
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    // Array elements inherit the field they sit under.
    return value.map((v) =>
      rewriteSensitivePhotoUrls(v, baseUrl, seen, authenticated, scope),
    );
  }
  if (
    value &&
    typeof value === 'object' &&
    !(value instanceof Date) &&
    !Buffer.isBuffer(value)
  ) {
    if (seen.has(value)) return value;
    seen.add(value);
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      // Entity/class instances (e.g. Notification rows returned as-is):
      // rewrite own enumerable fields in place — skipping them leaked
      // the raw public receipt/rx URL inside notification data.
      const rec = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        rec[k] = rewriteSensitivePhotoUrls(v, baseUrl, seen, authenticated, {
          ...scope,
          fieldKey: k,
        });
      }
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteSensitivePhotoUrls(v, baseUrl, seen, authenticated, {
        ...scope,
        fieldKey: k,
      });
    }
    return out;
  }
  return value;
}

/** Base URL for signed private-photo links. Audit-api-edge H1:
 *  built from unvalidated Host + X-Forwarded-Proto, a spoofed
 *  Host poisoned signed URLs (and any cache storing them). Now:
 *  PUBLIC_API_URL env wins, then the platform-injected
 *  RAILWAY_PUBLIC_DOMAIN, then a strictly validated Host header
 *  (hostname[:port] only, proto http/https only) for local dev. */
export interface SignedPhotoRequest {
  headers?: Record<string, string | string[] | undefined>;
  protocol?: string;
}
export function signedPhotoBaseUrl(
  req: SignedPhotoRequest | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = (env.PUBLIC_API_URL ?? '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === 'https:' || u.protocol === 'http:')
        return `${u.protocol}//${u.host}`;
    } catch {
      /* fall through */
    }
  }
  const railwayDomain = (env.RAILWAY_PUBLIC_DOMAIN ?? '').trim();
  if (/^[a-z0-9.-]+$/i.test(railwayDomain)) return `https://${railwayDomain}`;
  const headerText = (v: string | string[] | undefined): string =>
    Array.isArray(v) ? v.join(',') : (v ?? '');
  const proto = headerText(
    req?.headers?.['x-forwarded-proto'] ?? req?.protocol ?? 'https',
  )
    .split(',')[0]
    .trim()
    .toLowerCase();
  const host = headerText(req?.headers?.host).trim().toLowerCase();
  if (
    (proto !== 'https' && proto !== 'http') ||
    !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(host)
  )
    return '';
  return `${proto}://${host}`;
}

/** يوقّع روابط الصور الحساسة في كل رد JSON لحظة القراءة — القيمة
 *  المخزنة في قاعدة البيانات بلا توقيع وبلا صلاحية عامة. رد الرفع
 *  نفسه مستثنى: العميل بيخزّن القيمة اللي رجعت له، فلازم ترجع
 *  بصورتها المخزنة لا برابط موقّع هيموت بعد ساعة. */
@Injectable()
export class PrivatePhotoInterceptor implements NestInterceptor {
  intercept(
    ctx: ExecutionContext,
    next: CallHandler<unknown>,
  ): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<{
      path?: string;
      url?: string;
      method?: string;
      headers?: Record<string, string | string[] | undefined>;
      protocol?: string;
      user?: { id?: unknown };
      __dnStrictAuth?: unknown;
    }>();
    // Case-insensitive, non-strict routing: /UPLOADS/PHOTO,
    // /uploads/photo/ (trailing slash), //uploads/photo, ;param
    // and encoded spellings are the same upload route and their
    // response must stay unrewritten too (audit3 P2-3: a slash
    // spelling got a 10-minute signed URL the client then stored
    // as if permanent). Same canonicaliser as the auth guard,
    // equality not endsWith.
    const path = normalizePathForRateLimit(req?.path ?? req?.url ?? '');
    if (
      (req?.method ?? '').toUpperCase() === 'POST' &&
      path === '/uploads/photo'
    ) {
      return next.handle();
    }
    const baseUrl = signedPhotoBaseUrl(req);
    // H1: verified user only — req.user is set by JwtAuthGuard /
    // OptionalJwtGuard AFTER signature + DB session checks. A
    // fake/expired Bearer on a public route leaves req.user unset
    // and signs nothing.
    const userId = typeof req?.user?.id === 'string' ? req.user.id : null;
    const strictAuthed = req?.__dnStrictAuth === true && !!userId;
    return next
      .handle()
      .pipe(
        map((data) =>
          rewriteSensitivePhotoUrls(
            data,
            baseUrl,
            new WeakSet(),
            strictAuthed,
            { userId },
          ),
        ),
      );
  }
}
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
/** P1-2 cumulative per-user storage quota (all kinds, orphans
 *  included): the hourly rate cap alone let one account add
 *  ~600 MB/hour to the free 1 GB bucket. 100 MB is hundreds of
 *  real downscaled photos; the object cap bounds listing cost. */
export const MAX_USER_PHOTO_BYTES = 100 * 1024 * 1024;
export const MAX_USER_PHOTO_OBJECTS = 2000;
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
export const PHOTO_KINDS = [
  'product',
  'vendor',
  'ad',
  'receipt',
  'document',
] as const;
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
const DOCUMENT_REF_TAIL_RE =
  /^([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp)$/i;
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
  const allowed = new Set(
    allowedUserIds.filter((x): x is string => Boolean(x)),
  );
  if (!allowed.has(m[1])) return null;
  return s;
}

/** P2-1 (uploads-extra 2026-12-21): a receipt/proof photo may only
 *  be a reference THIS app issued from POST /uploads/photo with
 *  kind 'receipt' for the submitter himself — exactly like
 *  verification documents. An arbitrary external http(s) URL was
 *  accepted before: the antifraud hash fetched whatever the
 *  attacker's server chose to serve the backend, the vendor's
 *  browser auto-loaded whatever it chose to serve the vendor
 *  (IP/UA tracking, content swap after approval, no stable
 *  evidence). Existing stored rows are never re-validated on read;
 *  only new submissions are gated. Fail closed when storage is
 *  unconfigured (no app-issued ref can exist then). */
export function parseOwnReceiptPhotoRef(
  value: unknown,
  userId: string | null | undefined,
): string | null {
  if (typeof value !== 'string' || !userId) return null;
  const s = value.trim();
  if (!s || s.length > 2048 || /\s/.test(s)) return null;
  const cfg = storageConfig();
  if (!cfg) return null;
  const prefix = `${cfg.url}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/receipt/`;
  if (!s.startsWith(prefix)) return null;
  const m = DOCUMENT_REF_TAIL_RE.exec(s.slice(prefix.length));
  if (!m || m[1] !== userId) return null;
  return s;
}
export const RECEIPT_PHOTO_NOT_APP_ISSUED_AR =
  'صورة الإيصال لازم تترفع من التطبيق نفسه — ارفع الصورة من حسابك وحاول تاني، روابط الصور الخارجية مش مقبولة.';

/** Fetch the bytes of an app-issued receipt ref with the service
 *  key (private bucket — an unauthenticated fetch of the stored
 *  URL cannot read it, which silently disabled the hash dedup for
 *  real uploads). Null on any failure; never fetches external
 *  URLs, so the hash always covers the exact stored evidence. */
export async function fetchAppReceiptPhotoBytes(
  value: unknown,
  userId: string | null | undefined,
  fetchFn?: StorageFetchFn,
): Promise<Buffer | null> {
  const ref = parseOwnReceiptPhotoRef(value, userId);
  if (!ref) return null;
  const cfg = storageConfig();
  if (!cfg) return null;
  const path = extractStoragePath(ref, [userId]);
  if (!path) return null;
  try {
    const res = await (fetchFn ?? fetch)(
      `${cfg.url}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/${path}`,
      {
        headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` },
        signal: AbortSignal.timeout(STORAGE_FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const buf = await readResponseBodyCapped(res, MAX_PHOTO_BYTES);
    return buf && buf.length ? buf : null;
  } catch {
    return null;
  }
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
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(bodyText) as unknown);
  } catch {
    return false;
  }
  if (!parsed) return false;
  // `code` is the stable identifier Supabase docs tell you to branch on.
  if (parsed.code === 'NoSuchBucket') return true;
  const text = `${scalarText(parsed.error)} ${scalarText(parsed.message)}`;
  return (
    scalarText(parsed.statusCode) === '404' && /bucket not found/i.test(text)
  );
}

/** Same 400-on-the-wire renderer: creating a bucket that already exists
 *  arrives as HTTP 400 + body {"statusCode":"409","code":
 *  "BucketAlreadyExists",...}, not HTTP 409 — a boot race that created
 *  the bucket a millisecond earlier must not 502. */
export function isBucketAlreadyExistsBody(bodyText: string): boolean {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(bodyText) as unknown);
  } catch {
    return false;
  }
  if (!parsed) return false;
  if (parsed.code === 'BucketAlreadyExists') return true;
  const text = `${scalarText(parsed.error)} ${scalarText(parsed.message)}`;
  return (
    scalarText(parsed.statusCode) === '409' && /already exists/i.test(text)
  );
}
/** Same 400-on-the-wire renderer for an object POST with
 *  x-upsert:false onto an existing path: HTTP 400 + body
 *  {"statusCode":"409","code":"Duplicate","message":"The resource
 *  already exists"}. */
export function isDuplicateObjectBody(bodyText: string): boolean {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(bodyText) as unknown);
  } catch {
    return false;
  }
  if (!parsed) return false;
  if (parsed.code === 'Duplicate') return true;
  if (parsed.code === 'BucketAlreadyExists') return false;
  const text = `${scalarText(parsed.error)} ${scalarText(parsed.message)}`;
  return (
    scalarText(parsed.statusCode) === '409' && /already exists/i.test(text)
  );
}

/** Idempotent upload name: a retry (network drop after the object
 *  landed, double tap, concurrent resubmit) must land on the SAME
 *  object, not mint a fresh randomUUID orphan every attempt. The
 *  name is a UUID-shaped HMAC of kind + owner + sanitized bytes,
 *  keyed with the storage service key — deterministic for the
 *  owner, unguessable for anyone else (a plain content hash would
 *  let whoever holds the exact bytes compute a private document's
 *  path), and distinct per owner/kind so identical bytes from
 *  another user never resolve to this user's file. UUID shape is
 *  load-bearing: parseVerificationDocumentRef/parseOwnReceiptPhotoRef
 *  only accept app-issued `<uuid>.<ext>` filenames. */
function deterministicPhotoName(
  key: string,
  kind: PhotoKind,
  userId: string,
  clean: Buffer,
): string {
  const digest = createHmac('sha256', key)
    .update(`${kind}/${userId}/`)
    .update(clean)
    .digest();
  const b = Buffer.from(digest.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50; // version 5 (name-based)
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

@Catch()
export class MulterErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<ExpressResponse>();
    const code = (exception as { code?: string })?.code;
    if (
      code === 'LIMIT_FILE_SIZE' ||
      code === 'LIMIT_FILE_COUNT' ||
      code === 'LIMIT_FIELD_COUNT' ||
      code === 'LIMIT_PART_COUNT' ||
      code === 'LIMIT_FIELD_VALUE'
    ) {
      res.status(400).json({
        statusCode: 400,
        code: 'photo-too-large',
        message: 'الصورة كبيرة أوي — أقصاها 5 ميجا',
      });
      return;
    }
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      res
        .status(exception.getStatus())
        .json(
          typeof body === 'object' && body !== null
            ? body
            : { statusCode: exception.getStatus(), message: body },
        );
      return;
    }
    res.status(500).json({
      statusCode: 500,
      message: 'حدث خطأ داخلي في الخادم — حاول مرة أخرى',
    });
  }
}

/** R64 Path A (D19) — استخرج مسار التخزين من رابط عام في دلو
 *  `photos` (الجزء بعد `/storage/v1/object/public/photos/` أو بعد
 *  `/storage/v1/object/photos/`). أي رابط آخر (Unsplash، data:،
 *  رابط خارجي) يعطي null — الصورة ليست في الدلو فلا تُحذف. */
export const CANONICAL_STORAGE_PATH_RE =
  /^(receipt|product|rx|vendor|ad|avatar|document)\/([0-9a-fA-F-]{36})\/([0-9a-fA-F-]{36})\.(jpg|jpeg|png|webp)$/;
export function extractStoragePath(
  url: string | null | undefined,
  expectedOwners?: readonly (string | null | undefined)[],
): string | null {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(
    /\/storage\/v1\/object\/(?:public\/)?(?:photos-private|photos)\/(.+)$/,
  );
  if (!m) return null;
  const path = m[1].split('?')[0].split('#')[0];
  const cm = CANONICAL_STORAGE_PATH_RE.exec(path);
  if (!cm) return null;
  if (
    expectedOwners &&
    expectedOwners.length &&
    !expectedOwners.includes(cm[2])
  )
    return null;
  return path;
}

/** R64 Path A (D19) — بادئات الأنواع المسموح حذفها من الدلو.
 *  Deliberately a SUPERSET of PHOTO_KINDS: 'rx/' and 'avatar/' are no
 *  longer uploadable (blocker-avatar-rx) but legacy objects under
 *  those prefixes must remain removable/listable so reset cleanup
 *  can still purge them. Do not trim this list to PHOTO_KINDS. */
export const STORAGE_KIND_PREFIXES = [
  'receipt/',
  'product/',
  'rx/',
  'vendor/',
  'ad/',
  'avatar/',
  'document/',
] as const;

export interface StorageObjectEntry {
  path: string;
  sizeBytes: number | null;
  etag?: string | null;
  mimetype?: string | null;
  lastModified?: string | null;
}

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(
    @Optional() @Inject(STORAGE_FETCH_TOKEN) private fetchFn?: StorageFetchFn,
    @Optional() @InjectDataSource() private ds?: DataSource,
  ) {}

  /** Security review 2026-12-21: photo kind is bound to the caller's
   *  role/purpose — any authenticated account could previously mint
   *  any kind (e.g. a plain customer uploading 'document'/'product'
   *  objects into the buckets). Rules (admin: all):
   *  - receipt: any authenticated account (payment proof is a
   *    customer/vendor/courier purpose alike).
   *  - ad: ads.create (customer classifieds + vendor campaigns).
   *  - vendor: vendors.create (onboarding uploads the activity
   *    image BEFORE the vendor row exists) or an activity owner /
   *    team member with vendors.update_own.
   *  - product: products.create/update, an activity owner, or a
   *    team member granted products.create/update.
   *  - document: vendors.update_own / badges.manage, an activity
   *    owner, or a team member granted vendors.update_own.
   *  No DataSource (unit fakes) or no actor (internal callers) keeps
   *  the legacy behaviour; the HTTP controller always passes both. */
  async assertKindAllowed(
    actor: { id: string; role?: string } | undefined,
    kind: PhotoKind,
  ): Promise<void> {
    if (!actor || !this.ds?.getRepository) return;
    const deny = () => {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'photo-kind-forbidden',
        message:
          'نوع الصورة ده مش متاح لحسابك — ارفعها من المكان المخصص لها في التطبيق',
      });
    };
    const eff = await effectivePermissions(this.ds, actor as AuthedUser);
    const perms = eff.permissions;
    // Adversarial audit2 (2026-12-21): upload ignored ban windows.
    // effectivePermissions already strips vetoed codes, but the
    // '*' shortcut (a non-owner admin), the activity-owner path
    // and the bare teamRowGrants check below each re-granted what
    // a global/user/vendor/employee toggle window had disabled.
    // Only the Platform Owner identity is veto-exempt.
    if (eff.authorityLevel === 'platform-owner') return;
    const kindCodes: Record<PhotoKind, string[]> = {
      // Audit3 P2-5: receipt was exempt from ban windows entirely,
      // so a user vetoed from ordering/booking still minted orphan
      // receipt objects (120/h). Its payment-proof purposes are
      // order + booking payment; the veto below denies only when
      // BOTH are vetoed, so pausing ordering alone never blocks a
      // booking (or dues/subscription) receipt.
      receipt: ['orders.create', 'bookings.create'],
      ad: ['ads.create', 'ads.manage'],
      vendor: ['vendors.create', 'vendors.update_own', 'vendors.manage'],
      product: ['products.create', 'products.update'],
      document: ['vendors.update_own', 'vendors.manage', 'badges.manage'],
    };
    // Audit3 P2-1: codes activity OWNERSHIP itself grants, per
    // kind. The owner path used to accept when ANY kindCode was
    // un-vetoed — including codes the owner never held
    // (badges.manage / vendors.manage), so vetoing
    // vendors.update_own on an ordinary owner still let him upload
    // 'document' via the un-vetoed badges.manage he does not hold.
    const ownerCodes: Record<PhotoKind, string[]> = {
      receipt: [],
      ad: ['ads.create'],
      vendor: ['vendors.update_own'],
      product: ['products.create', 'products.update'],
      document: ['vendors.update_own'],
    };
    const vetoedCodes = new Set<string>();
    try {
      for (const code of kindCodes[kind]) {
        if (await platformOptionVeto(this.ds, actor.id, [code]))
          vetoedCodes.add(code);
      }
    } catch {
      deny(); // toggle state unreadable = fail closed, never upload
    }
    if (kind === 'receipt') {
      // Any authenticated account may upload a receipt — unless
      // every payment-proof purpose is currently vetoed for him.
      if (kindCodes.receipt.every((c) => vetoedCodes.has(c))) deny();
      return;
    }
    if (perms.includes('*')) {
      // Admin level: the wildcard covers the kind unless every
      // code that could authorise it is currently vetoed.
      if (kindCodes[kind].some((c) => !vetoedCodes.has(c))) return;
      deny();
    }
    const has = (...codes: string[]) => codes.some((c) => perms.includes(c));
    if (kind === 'ad') {
      if (!has('ads.create', 'ads.manage')) deny();
      return;
    }
    if (
      kind === 'vendor' &&
      has('vendors.create', 'vendors.update_own', 'vendors.manage')
    )
      return;
    if (kind === 'product' && has('products.create', 'products.update')) return;
    if (
      kind === 'document' &&
      has('vendors.update_own', 'vendors.manage', 'badges.manage')
    )
      return;
    // Activity owner / team-member paths (role column is customer for
    // most merchants and all team members).
    const owned = await this.ds
      .getRepository(Vendor)
      .findOne({ where: { ownerId: actor.id } });
    // Owner path honours the same veto: owning an activity does
    // not resurrect a code a ban window disabled for this user.
    if (owned && ownerCodes[kind].some((c) => !vetoedCodes.has(c))) return;
    const teamRows = await this.ds
      .getRepository(VendorTeamMember)
      .find({ where: { userId: actor.id } });
    const teamCodes =
      kind === 'product'
        ? ['products.create', 'products.update']
        : ['vendors.update_own'];
    // teamRowGrantsWithToggles, not bare teamRowGrants: deny
    // windows AND global/vendor/employee/user toggle vetoes win.
    try {
      for (const r of teamRows) {
        if (!teamMembershipActive(r)) continue;
        for (const c of teamCodes) {
          if (await teamRowGrantsWithToggles(this.ds, r, c)) return;
        }
      }
    } catch {
      deny();
    }
    deny();
  }

  configured(): boolean {
    return storageConfig() !== null;
  }

  private fetchImpl(): StorageFetchFn {
    const raw = this.fetchFn ?? fetch;
    // Audit-api-edge M3: storage calls had NO timeout — a slow
    // Supabase hung the request (and its socket) indefinitely.
    // Every storage call now aborts at 15 s unless the caller
    // supplied its own signal.
    return (url, init) =>
      raw(url, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(15_000),
      });
  }

  /** One bounded Storage call: AbortSignal timeout + any network
   *  rejection mapped to the same 502 photo-storage-error contract
   *  as an HTTP failure (raw cause in the server log only). */
  private async storageFetch(
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), STORAGE_FETCH_TIMEOUT_MS);
    try {
      return await this.fetchImpl()(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      this.logger.error(
        `Photo storage request failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
      throw new BadGatewayException({
        statusCode: 502,
        code: 'photo-storage-error',
        message: 'تخزين الصور مش متاح دلوقتي — حاول مرة أخرى',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** R56-F2b: read a storage response body exactly once as text — a
   *  fetch Response body is single-use, so the branch decision
   *  (isBucketNotFoundBody) and the server-side log must share one read. */
  private async readBodyText(res: Response): Promise<string> {
    try {
      // Same object, narrower view: method calls keep `res` as this.
      const partial = res as {
        text?: () => Promise<string>;
        json?: () => Promise<unknown>;
      };
      if (typeof partial.text === 'function')
        return String(await partial.text());
      if (typeof partial.json !== 'function') return JSON.stringify(undefined);
      const parsedBody = await partial.json().catch((): unknown => ({}));
      return JSON.stringify(parsedBody);
    } catch {
      return '';
    }
  }

  private logStorageErrorText(
    step: string,
    status: number,
    body: string,
  ): void {
    this.logger.error(
      `Photo storage ${step} failed: HTTP ${status} — ${redactLogString(body.slice(0, 500)) || '(empty body)'}`,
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
  /** Audit-api-edge M3: a pre-existing bucket was trusted blindly —
   *  if `photos-private` was ever created public (or its limits
   *  loosened), sensitive uploads silently landed in a public
   *  bucket. Verify the live config on every ensure; repair via
   *  PUT and re-verify; fail CLOSED (502, no upload) when the
   *  config cannot be confirmed — above all a private bucket
   *  that reports public. */
  private bucketConfigOk(body: unknown, isPublic: boolean): boolean {
    const rec = asRecord(body);
    if (!rec) return false;
    if (typeof rec.public !== 'boolean' || rec.public !== isPublic)
      return false;
    const limit = rec.file_size_limit;
    if (limit != null && (typeof limit !== 'number' || limit > MAX_PHOTO_BYTES))
      return false;
    const mimes = rec.allowed_mime_types;
    if (mimes != null) {
      if (!Array.isArray(mimes)) return false;
      const allowed = new Set(Object.keys(MIME_TO_EXT));
      if (mimes.some((m: unknown) => typeof m !== 'string' || !allowed.has(m)))
        return false;
    }
    return true;
  }

  private async verifyOrRepairBucket(
    cfg: { url: string; key: string },
    bucket: string,
    isPublic: boolean,
    bodyText: string,
  ): Promise<void> {
    let body: unknown = null;
    try {
      body = JSON.parse(bodyText) as unknown;
    } catch {
      /* handled below */
    }
    if (this.bucketConfigOk(body, isPublic)) return;
    const put = await this.storageFetch(
      `${cfg.url}/storage/v1/bucket/${bucket}`,
      {
        method: 'PUT',
        headers: {
          ...this.storageHeaders(cfg),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          public: isPublic,
          file_size_limit: MAX_PHOTO_BYTES,
          allowed_mime_types: Object.keys(MIME_TO_EXT),
        }),
      },
    );
    if (put.ok) {
      const recheck = await this.storageFetch(
        `${cfg.url}/storage/v1/bucket/${bucket}`,
        {
          headers: this.storageHeaders(cfg),
        },
      );
      if (recheck.ok) {
        let reBody: unknown = null;
        try {
          reBody = JSON.parse(await this.readBodyText(recheck)) as unknown;
        } catch {
          /* below */
        }
        if (this.bucketConfigOk(reBody, isPublic)) return;
      }
    } else {
      await this.logStorageError('bucket config repair', put);
    }
    this.logger.error(
      `Photo bucket ${bucket} config is not ${isPublic ? 'public' : 'PRIVATE'} as required and repair failed — refusing upload`,
    );
    throw new BadGatewayException({
      statusCode: 502,
      code: 'photo-storage-error',
      message: 'إعدادات تخزين الصور مش سليمة — كلّم إدارة المنصة',
    });
  }

  async ensureBucket(
    bucket: string = PHOTO_BUCKET,
    isPublic: boolean = true,
  ): Promise<void> {
    const cfg = this.requireConfigured();
    const get = await this.storageFetch(
      `${cfg.url}/storage/v1/bucket/${bucket}`,
      {
        headers: this.storageHeaders(cfg),
      },
    );
    if (get.ok) {
      await this.verifyOrRepairBucket(
        cfg,
        bucket,
        isPublic,
        await this.readBodyText(get),
      );
      return;
    }
    const bodyText = await this.readBodyText(get);
    if (get.status !== 404 && !isBucketNotFoundBody(bodyText)) {
      this.logStorageErrorText('bucket check', get.status, bodyText);
      throw new BadGatewayException({
        statusCode: 502,
        code: 'photo-storage-error',
        message: `فحص تخزين الصور فشل (HTTP ${get.status}) — حاول مرة أخرى`,
      });
    }
    const created = await this.storageFetch(`${cfg.url}/storage/v1/bucket`, {
      method: 'POST',
      headers: {
        ...this.storageHeaders(cfg),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: bucket,
        name: bucket,
        public: isPublic,
        file_size_limit: MAX_PHOTO_BYTES,
        allowed_mime_types: Object.keys(MIME_TO_EXT),
      }),
    });
    if (created.ok) return;
    const createBody = await this.readBodyText(created);
    // R56-F2b: a racing boot may have created the bucket first — that
    // arrives as HTTP 409, or as HTTP 400 + BucketAlreadyExists body.
    if (created.status === 409 || isBucketAlreadyExistsBody(createBody)) {
      // M3: the racing creator's config is unverified — check it
      // like any pre-existing bucket before trusting it.
      const recheck = await this.storageFetch(
        `${cfg.url}/storage/v1/bucket/${bucket}`,
        {
          headers: this.storageHeaders(cfg),
        },
      );
      if (!recheck.ok) {
        throw new BadGatewayException({
          statusCode: 502,
          code: 'photo-storage-error',
          message: 'إعدادات تخزين الصور مش سليمة — كلّم إدارة المنصة',
        });
      }
      await this.verifyOrRepairBucket(
        cfg,
        bucket,
        isPublic,
        await this.readBodyText(recheck),
      );
      return;
    }
    this.logStorageErrorText('bucket creation', created.status, createBody);
    throw new BadGatewayException({
      statusCode: 502,
      code: 'photo-storage-error',
      message: `إنشاء مخزن الصور فشل (HTTP ${created.status}) — حاول مرة أخرى`,
    });
  }

  // Ultimate-security: authenticated uploads were unbounded — one
  // account could fill the free 1 GB storage bucket with 5 MB
  // photos. Generous cap (120/hour/user) far above real vendor
  // product-photo work; process-local like the other limiters.
  // Phase6 Team C: shared 120/hour budget across replicas (flag-gated).
  private limiter?: SharedLimiter;
  /** Public: UploadRateGuard counts BEFORE multipart parsing
   *  (M3 — the cap used to be checked only after multer had
   *  buffered the file). Direct service callers still count here
   *  via uploadPhoto's default. */
  async assertUploadRate(userId: string) {
    this.limiter ??= sharedLimiter();
    if (
      !(await this.limiter.reserve(`upload:${userId}`, 120, 60 * 60 * 1000))
    ) {
      throw new BadRequestException({
        statusCode: 429,
        code: 'photo-rate-limited',
        message: 'رفعت صور كتير في وقت قصير — استنى شوية وحاول تاني',
      });
    }
  }

  /** Adv5 P1-3: delete / sweep / private-download each get their
   *  own budget — previously only uploads were limited, so a signed
   *  private link could be hammered for egress and delete/sweep
   *  (each a storage listing + reference scan) spammed freely. */
  async assertPhotoActionRate(
    key: string,
    limit: number,
    message: string,
  ): Promise<void> {
    this.limiter ??= sharedLimiter();
    if (!(await this.limiter.reserve(key, limit, 60 * 60 * 1000))) {
      throw new NestHttpException(
        { statusCode: 429, code: 'photo-rate-limited', message },
        429,
      );
    }
  }

  async uploadPhoto(
    userId: string,
    file: UploadedPhotoFile,
    kind: PhotoKind,
    opts: {
      rateAlreadyCounted?: boolean;
      actor?: { id: string; role?: string };
    } = {},
  ) {
    // التحقق من النوع والمحتوى قبل فحص التهيئة: ملف متنكّر يُرفض
    // 400 دايمًا، حتى لو التخزين مش مهيأ.
    if (!PHOTO_KINDS.includes(kind)) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-kind',
        message: 'نوع الصورة غير معروف',
      });
    }
    const ext = MIME_TO_EXT[file.mimetype];
    if (!ext) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-type',
        message: 'الصور المقبولة JPEG أو PNG أو WebP بس',
      });
    }
    if (!file.buffer || file.buffer.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-empty',
        message: 'ملف الصورة فاضي',
      });
    }
    // المحتوى الفعلي لازم يكون صورة من الأنواع المقبولة ويطابق
    // النوع المعلن — ملف متنكّر (HTML/SVG/غيره) يُرفض قبل التخزين.
    if (sniffImageType(file.buffer) !== file.mimetype) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-content',
        message: 'محتوى الملف مش صورة JPEG أو PNG أو WebP صحيحة',
      });
    }
    if (file.size > MAX_PHOTO_BYTES || file.buffer.length > MAX_PHOTO_BYTES) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-too-large',
        message: 'الصورة كبيرة أوي — أقصاها 5 ميجا',
      });
    }
    // M3 + U-1: declared dimensions over the caps = decompression
    // bomb; unreadable dimensions = corrupt/crafted — both refused.
    if (!imageDimensionsSafe(file.buffer)) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-dimensions-too-large',
        message: 'الصورة مش مقروءة أو أبعادها كبيرة أوي — جرّب صورة تانية',
      });
    }
    // P2-3: never store raw bytes — EXIF (GPS) / XMP / text chunks
    // and any polyglot tail after the image end are stripped
    // server-side (the frontend canvas usually did this, a direct
    // API upload bypassed it). Malformed containers fail closed.
    const clean = sanitizeImageBytes(file.buffer);
    if (!clean) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-content',
        message: 'محتوى الملف مش صورة JPEG أو PNG أو WebP صحيحة',
      });
    }
    await this.assertKindAllowed(opts.actor, kind);
    if (!opts.rateAlreadyCounted) await this.assertUploadRate(userId);
    const cfg = this.requireConfigured();
    const path = `${kind}/${userId}/${deterministicPhotoName(cfg.key, kind, userId, clean)}.${ext}`;
    const sensitive = isSensitivePhotoKind(kind);
    const bucket = sensitive ? PRIVATE_PHOTO_BUCKET : PHOTO_BUCKET;
    const result = {
      url: sensitive
        ? `${cfg.url}/storage/v1/object/${bucket}/${path}`
        : `${cfg.url}/storage/v1/object/public/${bucket}/${path}`,
      path,
      bucket,
      private: sensitive,
    };
    // P1-2: cumulative per-user quota, checked and consumed under
    // a per-user lock so parallel uploads cannot all pass the same
    // pre-upload total (single-replica lock; the listing itself is
    // the durable truth across restarts/replicas).
    return this.withUserUploadLock(userId, async () => {
      await this.assertStorageQuota(userId, clean.length, path);
      await this.ensureBucket(bucket, !sensitive);
      const res = await this.storageFetch(
        `${cfg.url}/storage/v1/object/${bucket}/${path}`,
        {
          method: 'POST',
          headers: {
            ...this.storageHeaders(cfg),
            'Content-Type': file.mimetype,
            'x-upsert': 'false',
          },
          body: new Uint8Array(clean),
        },
      );
      if (!res.ok) {
        const body = await this.readBodyText(res);
        // Retry of an upload that already landed (same owner, kind
        // and sanitized bytes ⇒ same deterministic path): the
        // object is already stored, so this is success with the
        // same URL — never a duplicate orphan, never a 502 the
        // client would retry into yet another copy.
        if (isDuplicateObjectBody(body)) return result;
        this.logStorageErrorText('object upload', res.status, body);
        throw new BadGatewayException({
          statusCode: 502,
          code: 'photo-storage-error',
          message: `رفع الصورة فشل (HTTP ${res.status}) — حاول مرة أخرى`,
        });
      }
      return result;
    });
  }

  private uploadLocks = new Map<string, Promise<void>>();
  private async withUserUploadLock<T>(
    userId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.uploadLocks ??= new Map();
    const prev = this.uploadLocks.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => mine);
    this.uploadLocks.set(userId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      // Adv5 P2-1: entries delete themselves (map leaked per user).
      if (this.uploadLocks.get(userId) === chained)
        this.uploadLocks.delete(userId);
    }
  }

  /** P1-2: every object this user owns across kinds, from the
   *  storage listing itself (orphans included — that is the point:
   *  an abandoned upload still occupies the free 1 GB). */
  async listOwnObjects(
    userId: string,
  ): Promise<Array<StorageObjectEntry & { bucket: string }>> {
    this.requireConfigured();
    const out: Array<StorageObjectEntry & { bucket: string }> = [];
    const seen = new Set<string>();
    const add = (bucket: string, entries: StorageObjectEntry[]) => {
      for (const e of entries) {
        const path = e.path.slice(bucket.length + 1);
        const k = `${bucket}:${path}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ ...e, bucket, path });
      }
    };
    for (const kind of PHOTO_KINDS) {
      const bucket = isSensitivePhotoKind(kind)
        ? PRIVATE_PHOTO_BUCKET
        : PHOTO_BUCKET;
      const entries: StorageObjectEntry[] = [];
      await this.walkBucketObjects(bucket, `${kind}/${userId}`, entries);
      add(bucket, entries);
    }
    // Adv5 P2-7: legacy rx/ (sensitive — may sit in either bucket)
    // and avatar/ orphans count toward quota and are sweepable;
    // new uploads of those kinds stay refused (PHOTO_KINDS).
    for (const bucket of [PRIVATE_PHOTO_BUCKET, PHOTO_BUCKET]) {
      const entries: StorageObjectEntry[] = [];
      await this.walkBucketObjects(bucket, `rx/${userId}`, entries);
      add(bucket, entries);
    }
    {
      const entries: StorageObjectEntry[] = [];
      await this.walkBucketObjects(PHOTO_BUCKET, `avatar/${userId}`, entries);
      add(PHOTO_BUCKET, entries);
    }
    return out;
  }

  async assertStorageQuota(
    userId: string,
    incomingBytes: number,
    existingPath?: string,
  ) {
    // No DataSource = unit fakes with a scripted storage server;
    // the real app always injects it. Listing failure fails
    // closed (502 from walkBucketObjects) rather than waving the
    // upload through uncounted.
    if (!this.ds?.getRepository) return;
    // A retry of an already-stored object (deterministic path)
    // adds nothing: exclude that object so a user at quota can
    // still complete the retry instead of being 429'd for bytes
    // he already owns.
    const own = (await this.listOwnObjects(userId)).filter(
      (e) => e.path !== existingPath,
    );
    const used = own.reduce((a, e) => a + (e.sizeBytes ?? MAX_PHOTO_BYTES), 0);
    if (
      own.length >= MAX_USER_PHOTO_OBJECTS ||
      used + incomingBytes > MAX_USER_PHOTO_BYTES
    ) {
      throw new NestHttpException(
        {
          statusCode: 429,
          code: 'photo-quota-exceeded',
          message:
            'مساحة صورك المرفوعة وصلت للحد الأقصى — احذف صورًا قديمة مش محتاجها من حسابك وحاول تاني',
        },
        429,
      );
    }
  }

  /** Authoritative columns that can reference a stored photo.
   *  Notification/audit copies are deliberately excluded: they are
   *  echoes, and counting them would make every once-referenced
   *  orphan undeletable forever. */
  private static readonly PHOTO_REFERENCE_COLUMNS: ReadonlyArray<
    readonly [string, string]
  > = [
    ['products', 'imageUrl'],
    ['vendors', 'imageUrl'],
    ['ad_campaigns', 'imageUrl'],
    ['orders', 'receiptPhotoUrl'],
    ['orders', 'purchaseReceiptPhotoUrl'],
    ['bookings', 'receiptPhotoUrl'],
    ['deliveries', 'proofImageUrl'],
    ['payment_receipts', 'receiptPhotoUrl'],
    ['subscription_payment_receipts', 'receiptPhotoUrl'],
    ['verification_documents', 'fileUrl'],
    ['refund_requests', 'proofImageUrl'],
    ['platform_costs', 'receiptUrl'],
    ['ai_product_image_variants', 'publishedUrl'],
  ];

  /** True when any authoritative record still references `path`.
   *  Throws (fail closed) when the check cannot run — a photo
   *  backing a financial/legal record must never be deleted on a
   *  guess. */
  async isPhotoReferenced(path: string): Promise<boolean> {
    const query = (
      this.ds as {
        query?: (sql: string, params: unknown[]) => Promise<unknown>;
      }
    )?.query;
    if (!query) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'photo-reference-check-unavailable',
        message: 'مش قادرين نتحقق من ارتباط الصورة دلوقتي — حاول مرة أخرى',
      });
    }
    const like = `%${path.replace(/[%_\\]/g, '\\$&')}%`;
    const exists = UploadsService.PHOTO_REFERENCE_COLUMNS.map(
      ([t, c]) =>
        `EXISTS (SELECT 1 FROM "${t}" WHERE "${c}" LIKE $1 ESCAPE '\\')`,
    ).join(' OR ');
    const rows = (await query.call(
      this.ds,
      `SELECT (${exists}) AS referenced`,
      [like],
    )) as Array<{ referenced?: unknown }>;
    return rows?.[0]?.referenced === true;
  }

  /** P1-2: self-delete of one's OWN upload (e.g. an ID photo sent
   *  by mistake) — only while no authoritative record references
   *  it. A referenced receipt/document is evidence and stays. */
  async deleteOwnPhoto(userId: string, urlOrPath: unknown) {
    await this.assertPhotoActionRate(
      `photo-delete:${userId}`,
      30,
      'حذفت صور كتير في وقت قصير — استنى شوية وحاول تاني',
    );
    const raw = typeof urlOrPath === 'string' ? urlOrPath.trim() : '';
    const path =
      extractStoragePath(raw, [userId]) ??
      (CANONICAL_STORAGE_PATH_RE.test(raw) && raw.split('/')[1] === userId
        ? raw
        : null);
    if (!path) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-path',
        message: 'الصورة دي مش من رفعك أو رابطها غير صحيح',
      });
    }
    if (await this.isPhotoReferenced(path)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'photo-referenced',
        message:
          'الصورة دي مرتبطة بسجل في التطبيق (إيصال/مستند/منتج) ومينفعش تتحذف من هنا',
      });
    }
    return this.removeObject(path);
  }

  /** P1-2 orphan sweep for one user: objects older than the grace
   *  window (default 24 h — a just-uploaded photo whose form is
   *  still open is never touched) that no record references are
   *  deleted, bounded per run. Unknown age = kept. */
  async sweepOwnOrphans(
    userId: string,
    minAgeMs: number = 24 * 60 * 60 * 1000,
  ): Promise<{ scanned: number; deleted: number; kept: number }> {
    await this.assertPhotoActionRate(
      `photo-sweep:${userId}`,
      1,
      'تنظيف الصور غير المستخدمة مرة واحدة في الساعة — حاول بعد شوية',
    );
    const own = await this.listOwnObjects(userId);
    const cutoff = Date.now() - minAgeMs;
    let deleted = 0;
    let kept = 0;
    let checked = 0;
    for (const e of own) {
      const t = e.lastModified ? Date.parse(e.lastModified) : NaN;
      if (!Number.isFinite(t) || t > cutoff || checked >= 100) {
        kept++;
        continue;
      }
      checked++;
      if (await this.isPhotoReferenced(e.path)) {
        kept++;
        continue;
      }
      await this.removeObject(e.path);
      deleted++;
    }
    return { scanned: own.length, deleted, kept };
  }

  /** R64 Path A (D19) — حذف كائن واحد من الدلو. مسار غير صالح
   *  (خارج البادئات المعروفة أو فيه `..`) يُرفض 400 قبل أي طلب
   *  شبكة. كائن غير موجود أصلًا (404) يُعامل كمحذوف (idempotent).
   *  التخزين غير مهيأ (لا مفاتيح) يعطي 503 مثل الرفع — المتصل
   *  يقرر: إعادة التعيين تكتفي بتسجيل الفشل، وحذف الإيصال/المنتج
   *  يتجاهله بصمت. */
  async removeObject(
    path: string,
  ): Promise<{ deleted: boolean; path: string }> {
    if (
      !path ||
      typeof path !== 'string' ||
      path.includes('..') ||
      path.startsWith('/')
    ) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-path',
        message: 'مسار التخزين غير صحيح',
      });
    }
    if (!STORAGE_KIND_PREFIXES.some((p) => path.startsWith(p))) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-bad-path',
        message: 'مسار التخزين لازم يبدأ بنوع صورة معروف',
      });
    }
    const cfg = this.requireConfigured();
    const kind = path.split('/')[0];
    const buckets = isSensitivePhotoKind(kind)
      ? [PRIVATE_PHOTO_BUCKET, PHOTO_BUCKET]
      : [PHOTO_BUCKET];
    // Adversarial audit2 P1 (2026-12-21): a sensitive object can
    // exist in BOTH buckets (legacy public copy + migrated
    // private copy) and the old loop returned on the first
    // bucket's success, leaving the other copy alive — for the
    // public bucket, world-readable. Delete from EVERY bucket;
    // success requires each bucket deleted-or-already-missing,
    // and every bucket is attempted even if another fails.
    let failure: { status: number; bodyText: string } | null = null;
    for (const bucket of buckets) {
      const res = await this.storageFetch(
        `${cfg.url}/storage/v1/object/${bucket}/${path}`,
        { method: 'DELETE', headers: this.storageHeaders(cfg) },
      );
      if (res.ok || res.status === 404) continue;
      const bodyText = await this.readBodyText(res);
      // R56-F2b: «غير موجود» قد يصل 400 + NoSuchObject في الجسم.
      let missing = false;
      try {
        const j = asRecord(JSON.parse(bodyText) as unknown);
        missing =
          j?.code === 'NoSuchObject' ||
          j?.code === 'NotFound' ||
          scalarText(j?.statusCode) === '404';
      } catch {
        /* ليس JSON — فشل حقيقي */
      }
      if (!missing && !failure) failure = { status: res.status, bodyText };
    }
    if (failure) {
      this.logStorageErrorText(
        'object delete',
        failure.status,
        failure.bodyText,
      );
      throw new BadGatewayException({
        statusCode: 502,
        code: 'photo-storage-error',
        message: `مسح الصورة فشل (HTTP ${failure.status}) — حاول مرة أخرى`,
      });
    }
    return { deleted: true, path };
  }

  /** R64 Path A (D19) — حذف جماعي لإعادة التعيين: كل فشل يُسجَّل
   *  ويُعاد في `failed` ولا يُلغي بقية الحذف داخل هذه الدفعة.
   *  (D28: إعادة التعيين نفسها تُلغى عند أي فشل هنا — القرار
   *  في خدمة إعادة التعيين قبل أي تغيير في قاعدة البيانات؛ هذه
   *  الدالة تجمع الفشل فقط، لا تقرر.) التخزين غير المهيأ يعطي
   *  كل المسارات فاشلة بالسبب نفسه. */
  async removeObjects(
    paths: string[],
  ): Promise<{ deleted: number; failed: { path: string; reason: string }[] }> {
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
          `Storage object delete failed for ${p}: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
        );
        failed.push({
          path: p,
          reason: arabicDiagnosticError('حذف ملف من التخزين'),
        });
      }
    }
    return { deleted, failed };
  }

  /** R64 Path A (D19) — سرد كائنات الدلو تحت بادئة (recursive حتى
   *  عمق مجلدين: `<kind>/<userId>/<file>`) — لإعادة التعيين: حذف
   *  كائنات المستخدمين المحذوفين حتى لو لم يعد صفها في قاعدة
   *  البيانات يحمل الرابط. يعيد المسارات الكاملة داخل الدلو. */
  async listObjects(prefix: string): Promise<string[]> {
    this.requireConfigured();
    const out: string[] = [];
    const kind = prefix.split('/')[0];
    const buckets = isSensitivePhotoKind(kind)
      ? [PHOTO_BUCKET, PRIVATE_PHOTO_BUCKET]
      : [PHOTO_BUCKET];
    for (const bucket of buckets) {
      try {
        await this.listBucketObjects(bucket, prefix, out);
      } catch (e) {
        if (bucket === buckets[buckets.length - 1] && out.length === 0) throw e;
      }
    }
    return [...new Set(out)];
  }

  /** Detailed listing (size/etag/mimetype/lastModified where the
   *  storage API provides them) for the bound storage-delete
   *  preview: existence alone cannot distinguish "same object" from
   *  "replaced object at the same path". Paths are bucket-relative
   *  with the bucket named separately; sensitive kinds check both
   *  buckets, mirroring removeObject. Listing failure throws —
   *  callers fail closed, never a silent "unknown". */
  async listObjectsDetailed(
    prefix: string,
  ): Promise<Array<StorageObjectEntry & { bucket: string }>> {
    this.requireConfigured();
    const kind = prefix.split('/')[0];
    const buckets = isSensitivePhotoKind(kind)
      ? [PHOTO_BUCKET, PRIVATE_PHOTO_BUCKET]
      : [PHOTO_BUCKET];
    const out: Array<StorageObjectEntry & { bucket: string }> = [];
    for (const bucket of buckets) {
      const entries: StorageObjectEntry[] = [];
      // Fail closed (adversarial audit 2026-12-21): this listing
      // backs the bound storage-delete preview, so a failed bucket
      // must never read as "object absent" while the other bucket
      // answered — any listing failure throws, no partial exists.
      await this.walkBucketObjects(bucket, prefix, entries);
      for (const e of entries)
        out.push({
          ...e,
          bucket,
          path: e.path.slice(bucket.length + 1),
        });
    }
    const byKey = new Map(out.map((e) => [`${e.bucket}/${e.path}`, e]));
    return [...byKey.values()].sort((a, b) =>
      `${a.bucket}/${a.path}`.localeCompare(`${b.bucket}/${b.path}`),
    );
  }

  /** Read-only bucket listing with size metadata for restore
   *  reconcile: names every object under `prefix` (paginated,
   *  recursive to kind/user/file depth) and mutates nothing.
   *  Bucket is a closed list; paths come back "bucket/path". */
  async listBucketObjectsReadOnly(
    bucket: string,
    prefix = '',
  ): Promise<StorageObjectEntry[]> {
    if (bucket !== PHOTO_BUCKET && bucket !== PRIVATE_PHOTO_BUCKET)
      throw new NotFoundException('الصورة غير موجودة');
    const entries: StorageObjectEntry[] = [];
    await this.walkBucketObjects(bucket, prefix, entries);
    const byPath = new Map(entries.map((e) => [e.path, e]));
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  private async listBucketObjects(
    bucket: string,
    prefix: string,
    out: string[],
  ): Promise<void> {
    const entries: StorageObjectEntry[] = [];
    await this.walkBucketObjects(bucket, prefix, entries);
    for (const e of entries) out.push(e.path.slice(bucket.length + 1));
  }

  private async walkBucketObjects(
    bucket: string,
    prefix: string,
    out: StorageObjectEntry[],
  ): Promise<void> {
    const cfg = this.requireConfigured();
    const walk = async (p: string, depth: number): Promise<void> => {
      // Paginate: a folder with >1000 objects must not silently
      // truncate the listing (reconcile would call real files
      // missing, reset would leave objects behind).
      for (let offset = 0; ; offset += 1000) {
        const res = await this.storageFetch(
          `${cfg.url}/storage/v1/object/list/${bucket}`,
          {
            method: 'POST',
            headers: {
              ...this.storageHeaders(cfg),
              'Content-Type': 'application/json',
            },
            // Adversarial audit2 (2026-12-21): offset pagination
            // without an explicit sort is unstable — rows can repeat
            // or vanish between pages, so the bound storage preview
            // could miss a real object. Pin name-ascending order.
            body: JSON.stringify({
              prefix: p,
              limit: 1000,
              offset,
              sortBy: { column: 'name', order: 'asc' },
            }),
          },
        );
        if (!res.ok) {
          this.logStorageErrorText(
            'object list',
            res.status,
            await this.readBodyText(res),
          );
          throw new BadGatewayException({
            statusCode: 502,
            code: 'photo-storage-error',
            message: `عرض الصور فشل (HTTP ${res.status}) — حاول مرة أخرى`,
          });
        }
        // Adversarial audit2 (2026-12-21): a corrupt/non-JSON list
        // body used to catch to [] — the preview then lied
        // exists:false for a real object and the bound delete
        // proceeded on a false state. Unreadable listing = 502,
        // fail closed like every other listing failure.
        let rows: {
          name?: string;
          id?: string | null;
          metadata?: {
            size?: number | null;
            eTag?: string | null;
            mimetype?: string | null;
            lastModified?: string | null;
          } | null;
          updated_at?: string | null;
        }[];
        try {
          const parsed: unknown = await res.json();
          if (!Array.isArray(parsed)) throw new Error('list-not-array');
          rows = parsed as typeof rows;
        } catch {
          throw new BadGatewayException({
            statusCode: 502,
            code: 'photo-storage-error',
            message: 'عرض الصور فشل — حاول مرة أخرى',
          });
        }
        for (const row of rows) {
          if (!row?.name) continue;
          const full = `${p}${row.name}`;
          // مجلد (id null) = انزل درجة أعمق؛ ملف (id موجود) = كائن.
          if (row.id == null && depth < 2) await walk(`${full}/`, depth + 1);
          else if (row.id != null)
            out.push({
              path: `${bucket}/${full}`,
              sizeBytes:
                typeof row.metadata?.size === 'number'
                  ? row.metadata.size
                  : null,
              etag: row.metadata?.eTag ?? null,
              mimetype: row.metadata?.mimetype ?? null,
              lastModified:
                row.metadata?.lastModified ?? row.updated_at ?? null,
            });
        }
        if (rows.length < 1000) break;
      }
    };
    // The walk concatenates prefix+row.name, so a non-empty folder
    // prefix must end in '/' — normalize here (defence in depth:
    // a slash-less caller prefix used to produce mangled paths
    // that matched nothing, i.e. a false exists:false preview).
    await walk(prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix, 0);
  }

  /** Revocation check for signed private-photo links: the
   *  uploader named in the path must still exist and be active —
   *  suspending or deleting his account revokes every link to his
   *  sensitive objects immediately, not at TTL expiry. No
   *  DataSource (unit fakes) keeps the signature-only behaviour;
   *  a DB failure fails closed. */
  async assertPrivatePhotoLinkLive(path: string): Promise<void> {
    if (!this.ds?.getRepository) return;
    const ownerId = path.split('/')[1];
    if (!ownerId) throw new ForbiddenException('رابط الصورة غير صالح');
    let owner: User | null;
    try {
      owner = await this.ds
        .getRepository(User)
        .findOne({ where: { id: ownerId } });
    } catch {
      throw new ForbiddenException(
        'رابط الصورة غير صالح أو منتهي — أعد فتح السجل من التطبيق',
      );
    }
    if (
      !owner ||
      effectiveAccountStatus(owner.status, owner.statusExpiresAt) !== 'active'
    ) {
      throw new ForbiddenException(
        'رابط الصورة غير صالح أو منتهي — أعد فتح السجل من التطبيق',
      );
    }
  }

  /** جلب كائن حساس من التخزين بمفتاح الخادم — للبروكسي الموقّع بس.
   *  الدلو من قائمة مغلقة والمسار بأنواع حساسة فقط. */
  async downloadPrivate(
    bucket: string,
    path: string,
  ): Promise<{ body: Buffer; contentType: string }> {
    if (bucket !== PHOTO_BUCKET && bucket !== PRIVATE_PHOTO_BUCKET) {
      throw new NotFoundException('الصورة غير موجودة');
    }
    const kind = path.split('/')[0];
    // Phase3 Team B: canonical segments only — no encoded, empty,
    // dot or backslash segments the storage layer could normalize.
    if (
      !isSensitivePhotoKind(kind) ||
      !/^(?:rx|receipt|document)\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(
        path,
      )
    ) {
      throw new NotFoundException('الصورة غير موجودة');
    }
    const cfg = this.requireConfigured();
    let res = await this.storageFetch(
      `${cfg.url}/storage/v1/object/${bucket}/${path}`,
      { headers: this.storageHeaders(cfg) },
    );
    // كائن قديم اتنقل من العام للخاص (سكريبت الترحيل) والرابط
    // المخزّن لسه بيقول photos: جرّب الخاص قبل ما تقول مش موجودة.
    if (!res.ok && bucket === PHOTO_BUCKET) {
      res = await this.storageFetch(
        `${cfg.url}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/${path}`,
        { headers: this.storageHeaders(cfg) },
      );
    }
    if (!res.ok && res.status >= 500) {
      throw new BadGatewayException({
        statusCode: 502,
        code: 'photo-storage-error',
        message: 'تخزين الصور مش متاح دلوقتي — حاول مرة أخرى',
      });
    }
    if (!res.ok) throw new NotFoundException('الصورة غير موجودة');
    // M3 + resilience: stream with a hard cap — a rogue/oversized
    // object must not buffer unbounded; a body-read failure is a
    // storage 502, not a bare 500.
    let buf: Buffer | null;
    try {
      buf = await readResponseBodyCapped(res, MAX_PHOTO_BYTES);
    } catch (e) {
      this.logger.error(
        `Photo storage download body failed: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
      );
      throw new BadGatewayException({
        statusCode: 502,
        code: 'photo-storage-error',
        message: 'تخزين الصور مش متاح دلوقتي — حاول مرة أخرى',
      });
    }
    if (!buf) throw new NotFoundException('الصورة غير موجودة');
    const ext = path.split('.').pop()?.toLowerCase();
    const contentType =
      ext === 'png'
        ? 'image/png'
        : ext === 'webp'
          ? 'image/webp'
          : 'image/jpeg';
    return { body: buf, contentType };
  }
}

/** M3: count the upload against the per-user cap BEFORE multer
 *  parses/buffers the multipart body (guards run before
 *  interceptors). Runs after JwtAuthGuard, so req.user is the
 *  verified user. */
@Injectable()
export class UploadRateGuard implements CanActivate {
  constructor(private uploads: UploadsService) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ user?: { id?: string } }>();
    if (req?.user?.id) await this.uploads.assertUploadRate(req.user.id);
    return true;
  }
}

@Controller('uploads')
@UseFilters(MulterErrorFilter)
export class UploadsController {
  constructor(private uploads: UploadsService) {}

  @UseGuards(JwtAuthGuard, UploadRateGuard)
  // M3: multer cap now matches the 5 MB service cap (was 10 MB of
  // memory buffering per request) and parts/fields/files are
  // bounded like the import endpoint.
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: MAX_PHOTO_BYTES,
        files: 1,
        fields: 5,
        parts: 6,
        fieldSize: 1024,
      },
    }),
  )
  @Post('photo')
  uploadPhoto(
    @CurrentUser() user: AuthedUser,
    @UploadedFile() file: UploadedPhotoFile | undefined,
    @Body() dto: UploadPhotoDto,
  ) {
    if (!file) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'photo-missing',
        message: 'ارفق ملف صورة في حقل «file»',
      });
    }
    return this.uploads.uploadPhoto(user.id, file, dto.kind, {
      rateAlreadyCounted: true,
      actor: user,
    });
  }

  /** حذف صورة من رفع المستخدم نفسه غير مرتبطة بسجل (P1-2). */
  @UseGuards(JwtAuthGuard)
  @Delete('photo')
  deleteOwnPhoto(
    @CurrentUser() user: AuthedUser,
    @Body() body: UploadDeleteBodyDto,
  ) {
    return this.uploads.deleteOwnPhoto(user.id, body?.url ?? body?.path);
  }

  /** كنس يتامى المستخدم نفسه الأقدم من ٢٤ ساعة (P1-2). */
  @UseGuards(JwtAuthGuard)
  @Post('photo/sweep-orphans')
  sweepOwnOrphans(@CurrentUser() user: AuthedUser) {
    return this.uploads.sweepOwnOrphans(user.id);
  }

  /** بروكسي الصور الحساسة: رابط موقّع قصير العمر (HMAC + انتهاء)
   *  يولّده الخادم عند قراءة أي سجل فيه روشتة/إيصال لمن له حق
   *  قراءة السجل أصلًا. بلا توقيع صحيح أو بعد الانتهاء: 403. */
  @Get('private/:kind/:userId/:file')
  async privatePhoto(
    @Param('kind') kind: string,
    @Param('userId') userId: string,
    @Param('file') file: string,
    @Query('b') bucket: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Req() req: { ip?: string },
    @Res() res: ExpressResponse,
  ) {
    const path = `${kind}/${userId}/${file}`;
    if (!verifyPrivatePhoto(bucket ?? '', path, Number(exp), sig ?? '')) {
      throw new ForbiddenException(
        'رابط الصورة غير صالح أو منتهي — أعد فتح السجل من التطبيق',
      );
    }
    // Adv5 P1-3: rate-limit AFTER signature verification (an
    // unsigned attacker cannot burn the budget): per-path global
    // cap protects egress even across IPs; per-IP cap bounds one
    // client across all private photos.
    await this.uploads.assertPhotoActionRate(
      `photo-private:${path}`,
      60,
      'الصورة دي اتفتحت كتير في وقت قصير — حاول بعد شوية',
    );
    await this.uploads.assertPhotoActionRate(
      `photo-private-ip:${req?.ip ?? 'unknown'}`,
      300,
      'طلبات صور خاصة كتير في وقت قصير — حاول بعد شوية',
    );
    await this.uploads.assertPrivatePhotoLinkLive(path);
    const { body, contentType } = await this.uploads.downloadPrivate(
      bucket,
      path,
    );
    res.set({
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, no-store',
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
