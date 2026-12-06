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

/** DI token for the HTTP client so unit tests can substitute a fake
 *  Supabase Storage server without touching the network. */
export const STORAGE_FETCH_TOKEN = 'R55_STORAGE_FETCH';
export type StorageFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const PHOTO_BUCKET = 'photos';
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const PHOTO_KINDS = ['product', 'vendor', 'ad', 'rx', 'avatar'] as const;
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

/** Multer's LIMIT_FILE_SIZE would otherwise surface as a 500 (the
 *  global filter maps non-HttpExceptions to 500) — an oversized file
 *  is a client error, so translate it to 400 here. */
@Catch()
export class MulterErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const code = (exception as { code?: string })?.code;
    if (code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({
        statusCode: 400, code: 'photo-too-large',
        message: 'Photo is too large — maximum 10 MB.',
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
    res.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}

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

  /** R56: log a failed Storage call server-side (Railway logs) so a
   *  future 400/500 is identifiable — Supabase's body names the real
   *  cause ("Invalid JWT", "Bucket not found", ...). The body is NEVER
   *  put in the API response and never contains the key (Supabase
   *  error bodies do not echo credentials); truncate defensively. */
  private async logStorageError(step: string, res: Response): Promise<void> {
    try {
      const raw = typeof (res as any).text === 'function'
        ? await (res as any).text()
        : JSON.stringify(await (res as any).json?.().catch(() => ({})));
      const body = String(raw ?? '').slice(0, 500);
      this.logger.error(`Photo storage ${step} failed: HTTP ${res.status} — ${body}`);
    } catch {
      this.logger.error(`Photo storage ${step} failed: HTTP ${res.status} (unreadable body)`);
    }
  }

  private requireConfigured() {
    const cfg = storageConfig();
    if (!cfg) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'photo-storage-not-configured',
        message: 'Photo storage is not configured yet — set SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (existing Supabase project, no new account).',
      });
    }
    return cfg;
  }

  private storageHeaders(cfg: { key: string }) {
    return { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` };
  }

  /** Create the public `photos` bucket if it does not exist yet. */
  async ensureBucket(): Promise<void> {
    const cfg = this.requireConfigured();
    const fetchFn = this.fetchImpl();
    const get = await fetchFn(`${cfg.url}/storage/v1/bucket/${PHOTO_BUCKET}`, {
      headers: this.storageHeaders(cfg),
    });
    if (get.ok) return;
    if (get.status !== 404) {
      await this.logStorageError('bucket check', get);
      throw new BadGatewayException({
        statusCode: 502, code: 'photo-storage-error',
        message: `Photo storage check failed (HTTP ${get.status}).`,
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
    if (!created.ok && created.status !== 409) {
      await this.logStorageError('bucket creation', created);
      throw new BadGatewayException({
        statusCode: 502, code: 'photo-storage-error',
        message: `Photo storage bucket creation failed (HTTP ${created.status}).`,
      });
    }
  }

  async uploadPhoto(userId: string, file: UploadedPhotoFile, kind: PhotoKind) {
    const cfg = this.requireConfigured();
    if (!PHOTO_KINDS.includes(kind)) {
      throw new BadRequestException({ statusCode: 400, code: 'photo-bad-kind', message: 'Unknown photo kind.' });
    }
    const ext = MIME_TO_EXT[file.mimetype];
    if (!ext) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-bad-type',
        message: 'Only JPEG, PNG and WebP photos are accepted.',
      });
    }
    if (!file.buffer || file.buffer.length === 0) {
      throw new BadRequestException({ statusCode: 400, code: 'photo-empty', message: 'Empty photo file.' });
    }
    if (file.size > MAX_PHOTO_BYTES || file.buffer.length > MAX_PHOTO_BYTES) {
      throw new BadRequestException({
        statusCode: 400, code: 'photo-too-large',
        message: 'Photo is too large — maximum 5 MB.',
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
        message: `Photo upload failed (HTTP ${res.status}).`,
      });
    }
    return {
      url: `${cfg.url}/storage/v1/object/public/${PHOTO_BUCKET}/${path}`,
      path, bucket: PHOTO_BUCKET,
    };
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
        message: 'Attach a photo file as multipart field "file".',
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
