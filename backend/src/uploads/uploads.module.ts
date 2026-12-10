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
  Module, Injectable, Controller, Post, Body, UseGuards, UseInterceptors,
  UploadedFile, BadRequestException, ServiceUnavailableException,
  BadGatewayException, Inject, Optional, Catch, ArgumentsHost,
  ExceptionFilter, HttpException, UseFilters, Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn } from 'class-validator';
import { randomUUID } from 'crypto';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { arabicDiagnosticError } from '../http-exception-filter';

/** DI token for the HTTP client so unit tests can substitute a fake
 *  Supabase Storage server without touching the network. */
export const STORAGE_FETCH_TOKEN = 'R55_STORAGE_FETCH';
export type StorageFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const PHOTO_BUCKET = 'photos';
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const PHOTO_KINDS = ['product', 'vendor', 'ad', 'rx', 'avatar', 'receipt'] as const;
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
  const m = url.match(/\/storage\/v1\/object\/(?:public\/)?photos\/(.+)$/);
  if (!m) return null;
  const path = m[1].split('?')[0].split('#')[0].replace(/^\/+/, '');
  if (!path || path.includes('..')) return null;
  return path;
}

/** R64 Path A (D19) — بادئات الأنواع المسموح حذفها من الدلو. */
export const STORAGE_KIND_PREFIXES = ['receipt/', 'product/', 'rx/', 'vendor/', 'ad/', 'avatar/'] as const;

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
  async ensureBucket(): Promise<void> {
    const cfg = this.requireConfigured();
    const fetchFn = this.fetchImpl();
    const get = await fetchFn(`${cfg.url}/storage/v1/bucket/${PHOTO_BUCKET}`, {
      headers: this.storageHeaders(cfg),
    });
    if (get.ok) return;
    const bodyText = await this.readBodyText(get);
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
        id: PHOTO_BUCKET, name: PHOTO_BUCKET, public: true,
        file_size_limit: MAX_PHOTO_BYTES,
        allowed_mime_types: Object.keys(MIME_TO_EXT),
      }),
    });
    if (created.ok) return;
    const createBody = await this.readBodyText(created);
    // R56-F2b: a racing boot may have created the bucket first — that
    // arrives as HTTP 409, or as HTTP 400 + BucketAlreadyExists body.
    if (created.status === 409 || isBucketAlreadyExistsBody(createBody)) return;
    this.logStorageErrorText('bucket creation', created.status, createBody);
    throw new BadGatewayException({
      statusCode: 502, code: 'photo-storage-error',
      message: `إنشاء مخزن الصور فشل (HTTP ${created.status}) — حاول مرة أخرى`,
    });
  }

  async uploadPhoto(userId: string, file: UploadedPhotoFile, kind: PhotoKind) {
    const cfg = this.requireConfigured();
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
    if (file.size > MAX_PHOTO_BYTES || file.buffer.length > MAX_PHOTO_BYTES) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-too-large',
        message: 'الصورة كبيرة أوي — أقصاها 5 ميجا',
      });
    }
    const path = `${kind}/${userId}/${randomUUID()}.${ext}`;
    await this.ensureBucket();
    const res = await this.fetchImpl()(
      `${cfg.url}/storage/v1/object/${PHOTO_BUCKET}/${path}`,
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
      url: `${cfg.url}/storage/v1/object/public/${PHOTO_BUCKET}/${path}`,
      path, bucket: PHOTO_BUCKET,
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
    const res = await this.fetchImpl()(
      `${cfg.url}/storage/v1/object/${PHOTO_BUCKET}/${path}`,
      { method: 'DELETE', headers: this.storageHeaders(cfg) },
    );
    if (res.ok) return { deleted: true, path };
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
    const walk = async (p: string, depth: number): Promise<void> => {
      const res = await fetchFn(`${cfg.url}/storage/v1/object/list/${PHOTO_BUCKET}`, {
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
    return out;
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
}

@Module({
  controllers: [UploadsController],
  providers: [
    UploadsService,
    { provide: STORAGE_FETCH_TOKEN, useValue: fetch },
  ],
  exports: [UploadsService],
})
export class UploadsModule {}
