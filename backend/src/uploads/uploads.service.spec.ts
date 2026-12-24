// R55 — UploadsService unit tests (no network, no DB).
//
// The "Supabase Storage server" is a fake fetch function: it records
// every call and answers like the Storage REST API. R56-F2b: the fake
// MUST mimic the REAL Supabase wire behaviour — a missing bucket
// answers HTTP 400 + a NoSuchBucket body (statusCode "404" in the
// body), NOT HTTP 404. The R55 fake (and the R55 code) assumed a
// literal 404; that assumption is the Defect-2 root cause, so the
// 400-body cases below are the load-bearing tests of this file.
// No real credentials, no real project — the point is the request
// shape, not the host.
import * as http from 'http';
import { Logger } from '@nestjs/common';
import type { AddressInfo } from 'net';
import { validate } from 'class-validator';
import {
  UploadsService,
  UploadPhotoDto,
  PHOTO_KINDS,
  STORAGE_KIND_PREFIXES,
  PHOTO_BUCKET,
  PRIVATE_PHOTO_BUCKET,
  isBucketNotFoundBody,
  isBucketAlreadyExistsBody,
  extractStoragePath,
  parseVerificationDocumentRef,
  rewriteSensitivePhotoUrls,
  isSensitivePhotoKind,
  type PhotoKind,
} from './uploads.module';

const SUPABASE_URL = 'https://example-ref.supabase.co';
// Real 100x100 JPEG (sanitizeImageBytes fails closed on truncated
// containers — the old header-only fixture is now rejected, P2-3).
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCABkAGQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDkKKKK8U/TAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//Z',
  'base64',
);
const PNG_100 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAIAAAD/gAIDAAAA60lEQVR4nO3QQQ3AIADAQEAI/qUgCwvriyy5U9B0nr0H36zXAX9iVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWcAHWAQHMW16jagAAAABJRU5ErkJggg==',
  'base64',
);
const WEBP_100 = Buffer.from(
  'UklGRmIAAABXRUJQVlA4IFYAAADQBQCdASpkAGQAPm02mUmkIyKhIKgAgA2JaW7hc+lwAAE97iLywDXU3uIvLANdTe4i8sA11N6IAP7+Rqv//FrW4Wlh//9pZ/9Sz/6ln+MVyjumOAAAAA==',
  'base64',
);

function okResponse(status = 200, body: unknown = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

describe('UploadsService (R55 Supabase Storage photo upload)', () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    process.env.SUPABASE_URL = SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  function serviceWithFakeStorage(bucketExists: boolean, uploadStatus = 200) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (
        (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`) ||
          url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) &&
        !init?.method
      ) {
        // M3: real Supabase returns the bucket config; ensureBucket
        // verifies public/limits/mimes against it.
        const isPrivate = url.endsWith(PRIVATE_PHOTO_BUCKET);
        return Promise.resolve(
          bucketExists
            ? okResponse(200, {
                id: isPrivate ? PRIVATE_PHOTO_BUCKET : PHOTO_BUCKET,
                public: !isPrivate,
                file_size_limit: 5 * 1024 * 1024,
                allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
              })
            : okResponse(404, { message: 'Bucket not found' }),
        );
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        return Promise.resolve(okResponse(200, { name: PHOTO_BUCKET }));
      }
      if (
        url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`) ||
        url.includes(`/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/`)
      ) {
        return Promise.resolve(
          okResponse(
            uploadStatus,
            uploadStatus === 200 ? { Key: 'x' } : { message: 'boom' },
          ),
        );
      }
      return Promise.resolve(okResponse(404, {}));
    });
    return {
      svc: new UploadsService(fetchFn),
      calls,
      fetchFn,
    };
  }

  const file = {
    buffer: JPEG,
    mimetype: 'image/jpeg',
    size: JPEG.length,
    originalname: 'dish.jpg',
  };

  it('reports not-configured when the Supabase env vars are missing', () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const { svc } = serviceWithFakeStorage(true);
    expect(svc.configured()).toBe(false);
  });

  it('uploadPhoto() throws 503 photo-storage-not-configured when unset', async () => {
    delete process.env.SUPABASE_URL;
    const { svc } = serviceWithFakeStorage(true);
    await expect(svc.uploadPhoto('u1', file, 'product')).rejects.toMatchObject({
      status: 503,
    });
  });

  it('uploadPhoto() rejects a non-image mime type with 400', async () => {
    const { svc } = serviceWithFakeStorage(true);
    await expect(
      svc.uploadPhoto(
        'u1',
        { ...file, mimetype: 'application/pdf' },
        'product',
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('uploadPhoto() rejects an unknown kind with 400', async () => {
    const { svc } = serviceWithFakeStorage(true);
    await expect(
      svc.uploadPhoto('u1', file, 'nope' as PhotoKind),
    ).rejects.toMatchObject({ status: 400 });
  });

  // R60 — 'receipt' is a real kind under receipt/<userId>/.
  // تدقيق أمني 2026-12-12: الإيصال حساس — دلو خاص ورابط غير عام.
  it("uploadPhoto() accepts kind 'receipt' and stores it in the private bucket", async () => {
    const { svc, calls } = serviceWithFakeStorage(true);
    const res = await svc.uploadPhoto('user-42', file, 'receipt');
    expect(res.bucket).toBe(PRIVATE_PHOTO_BUCKET);
    expect(res.url).toContain(
      `/object/${PRIVATE_PHOTO_BUCKET}/receipt/user-42/`,
    );
    expect(res.url).not.toContain('/object/public/');
    expect(res.path.startsWith('receipt/user-42/')).toBe(true);
    expect(
      calls.some((c) =>
        c.url.includes(`/object/${PRIVATE_PHOTO_BUCKET}/receipt/user-42/`),
      ),
    ).toBe(true);
  });

  it('uploadPhoto() rejects a file over 5 MB with 400', async () => {
    const { svc } = serviceWithFakeStorage(true);
    const big = {
      buffer: Buffer.alloc(6 * 1024 * 1024),
      mimetype: 'image/jpeg',
      size: 6 * 1024 * 1024,
      originalname: 'big.jpg',
    };
    await expect(svc.uploadPhoto('u1', big, 'product')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('uploadPhoto() retry is idempotent: same owner+kind+bytes ⇒ same path, one object, no 502', async () => {
    // Stateful fake: x-upsert:false onto an existing path answers
    // the real Supabase wire shape (HTTP 400 + Duplicate body).
    const objects = new Set<string>();
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      if (url.includes('/storage/v1/bucket/') && !init?.method) {
        const isPrivate = url.endsWith(PRIVATE_PHOTO_BUCKET);
        return Promise.resolve(
          okResponse(200, {
            id: isPrivate ? PRIVATE_PHOTO_BUCKET : PHOTO_BUCKET,
            public: !isPrivate,
            file_size_limit: 5 * 1024 * 1024,
            allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
          }),
        );
      }
      if (init?.method === 'POST' && url.includes('/storage/v1/object/')) {
        if (objects.has(url))
          return Promise.resolve(
            okResponse(400, {
              statusCode: '409',
              code: 'Duplicate',
              message: 'The resource already exists',
            }),
          );
        objects.add(url);
        return Promise.resolve(okResponse(200, { Key: 'x' }));
      }
      return Promise.resolve(okResponse(404, {}));
    });
    const svc = new UploadsService(fetchFn);
    const first = await svc.uploadPhoto('user-42', file, 'document');
    const retry = await svc.uploadPhoto('user-42', file, 'document');
    const [c1, c2] = await Promise.all([
      svc.uploadPhoto('user-42', file, 'document'),
      svc.uploadPhoto('user-42', file, 'document'),
    ]);
    expect(first.path).toMatch(
      /^document\/user-42\/[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jpg$/,
    );
    expect(retry).toEqual(first);
    expect(c1).toEqual(first);
    expect(c2).toEqual(first);
    expect(objects.size).toBe(1);
    // Identical bytes from another user: his own object, never user-42's.
    const other = await svc.uploadPhoto('user-99', file, 'document');
    expect(other.path.startsWith('document/user-99/')).toBe(true);
    expect(other.path).not.toBe(first.path);
    expect(objects.size).toBe(2);
  });

  it('uploadPhoto() creates the bucket when missing, then uploads and returns a public URL', async () => {
    const { svc, calls } = serviceWithFakeStorage(false);
    const res = await svc.uploadPhoto('user-42', file, 'product');
    expect(res.bucket).toBe(PHOTO_BUCKET);
    expect(res.path).toMatch(/^product\/user-42\/[0-9a-f-]+\.jpg$/);
    expect(res.url).toBe(
      `${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/${res.path}`,
    );
    // 1: GET bucket → 404; 2: POST create bucket; 3: POST object upload.
    expect(calls).toHaveLength(3);
    expect(calls[1].init?.method).toBe('POST');
    expect(JSON.parse(calls[1].init?.body as string)).toMatchObject({
      id: PHOTO_BUCKET,
      public: true,
    });
    expect(calls[2].url).toBe(
      `${SUPABASE_URL}/storage/v1/object/${PHOTO_BUCKET}/${res.path}`,
    );
    expect(
      (calls[2].init?.headers as Record<string, string>)['Content-Type'],
    ).toBe('image/jpeg');
    expect(
      (calls[2].init?.headers as Record<string, string>).Authorization,
    ).toBe('Bearer test-service-role-key');
  });

  it('uploadPhoto() skips bucket creation when the bucket already exists', async () => {
    const { svc, calls } = serviceWithFakeStorage(true);
    await svc.uploadPhoto('user-42', file, 'vendor');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain(`/storage/v1/bucket/${PHOTO_BUCKET}`);
    expect(calls[1].url).toContain(
      `/storage/v1/object/${PHOTO_BUCKET}/vendor/user-42/`,
    );
  });

  it('uploadPhoto() maps a storage failure to 502, not a 500', async () => {
    const { svc } = serviceWithFakeStorage(true, 500);
    await expect(svc.uploadPhoto('u1', file, 'ad')).rejects.toMatchObject({
      status: 502,
    });
  });

  it('uploadPhoto() maps png/webp to the right extension', async () => {
    const { svc } = serviceWithFakeStorage(true);
    const pngBuf = PNG_100; // real 100x100 PNG
    // Blocker-avatar-rx: png/webp extension mapping is exercised on
    // ACCEPTED kinds — 'avatar'/'rx' uploads are now rejected (matrix
    // in the blocker-avatar-rx describe below).
    const png = await svc.uploadPhoto(
      'u1',
      { ...file, buffer: pngBuf, size: pngBuf.length, mimetype: 'image/png' },
      'product',
    );
    expect(png.path).toMatch(/^product\/u1\//);
    expect(png.path).toMatch(/\.png$/);
    const webpBuf = WEBP_100; // real 100x100 WebP
    const webp = await svc.uploadPhoto(
      'u1',
      {
        ...file,
        buffer: webpBuf,
        size: webpBuf.length,
        mimetype: 'image/webp',
      },
      'receipt',
    );
    expect(webp.path).toMatch(/^receipt\/u1\//);
    expect(webp.path).toMatch(/\.webp$/);
  });

  // ---- R56 (Defect 2: live POST /uploads/photo → 502 "check failed (HTTP 400)") ----
  // ensureBucket() against a fake Storage server, one case per branch.

  function serviceWithBucketStatus(
    bucketStatus: number,
    createStatus = 200,
    bucketBody: Record<string, unknown> = {},
  ) {
    const calls: { url: string; init?: RequestInit }[] = [];
    let created = false;
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (
        (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`) ||
          url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) &&
        !init?.method
      ) {
        // After a create (or a 409 race) the bucket exists with the
        // config we asked for — M3 re-verifies it.
        if (created) {
          return Promise.resolve(
            okResponse(200, {
              id: PHOTO_BUCKET,
              public: true,
              file_size_limit: 5 * 1024 * 1024,
              allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
            }),
          );
        }
        return Promise.resolve(okResponse(bucketStatus, bucketBody));
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        created = true;
        return Promise.resolve(
          okResponse(createStatus, { name: PHOTO_BUCKET }),
        );
      }
      return Promise.resolve(okResponse(404, {}));
    });
    return {
      svc: new UploadsService(fetchFn),
      calls,
    };
  }

  it('ensureBucket() resolves with no create call when the bucket exists (200)', async () => {
    const { svc, calls } = serviceWithBucketStatus(200, 200, {
      id: PHOTO_BUCKET,
      public: true,
      file_size_limit: 5 * 1024 * 1024,
      allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
    });
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      `${SUPABASE_URL}/storage/v1/bucket/${PHOTO_BUCKET}`,
    );
  });

  it('ensureBucket() creates the bucket on 404 and resolves', async () => {
    const { svc, calls } = serviceWithBucketStatus(404, 200);
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.method).toBe('POST');
  });

  it('ensureBucket() tolerates a 409 from bucket creation (race with another boot)', async () => {
    const { svc, calls } = serviceWithBucketStatus(404, 409);
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    // GET (404) + POST create (409) + GET re-verify config (M3).
    expect(calls).toHaveLength(3);
  });

  it('ensureBucket() maps a 400 to 502, logs the Supabase body server-side, and never leaks it to the client', async () => {
    const errSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      const { svc } = serviceWithBucketStatus(400, 200, {
        message: 'Invalid JWT',
      });
      let thrown: { getResponse: () => unknown } | undefined;
      try {
        await svc.ensureBucket();
      } catch (e) {
        thrown = e as { getResponse: () => unknown };
      }
      expect(thrown).toMatchObject({ status: 502 });
      const apiBody = JSON.stringify(thrown?.getResponse());
      expect(apiBody).toContain('فحص تخزين الصور فشل (HTTP 400)');
      // The Supabase diagnostic ("Invalid JWT") must NOT reach the client…
      expect(apiBody).not.toContain('Invalid JWT');
      // …but MUST be in the server-side log so Railway logs identify it.
      expect(
        errSpy.mock.calls
          .flat()
          .map((x) => (typeof x === 'string' ? x : ''))
          .join(' '),
      ).toContain('Invalid JWT');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('ensureBucket() maps a bucket-creation failure to 502', async () => {
    const { svc } = serviceWithBucketStatus(404, 500);
    await expect(svc.ensureBucket()).rejects.toMatchObject({ status: 502 });
  });

  it('storageConfig() strips surrounding quotes from a pasted key (Railway paste defence)', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = '"test-service-role-key"';
    const { svc, calls } = serviceWithFakeStorage(true);
    await svc.uploadPhoto('u1', file, 'product');
    expect(
      (calls[0].init?.headers as Record<string, string>).Authorization,
    ).toBe('Bearer test-service-role-key');
    expect((calls[0].init?.headers as Record<string, string>).apikey).toBe(
      'test-service-role-key',
    );
  });

  // ---- R56-F2b (Defect 2 root cause: real Supabase answers a missing
  // bucket with HTTP 400 + NoSuchBucket body, not HTTP 404) ----
  // The exact body real Supabase Storage sends for a missing bucket
  // (outer HTTP 400, inner statusCode "404") — re-verified live on the
  // project 2026-12-06 via the public-object route.
  const NO_SUCH_BUCKET_BODY = {
    statusCode: '404',
    error: 'Bucket not found',
    message: 'Bucket not found',
    code: 'NoSuchBucket',
  };

  it('classifiers: NoSuchBucket / BucketAlreadyExists bodies, and the negatives', () => {
    expect(isBucketNotFoundBody(JSON.stringify(NO_SUCH_BUCKET_BODY))).toBe(
      true,
    );
    expect(
      isBucketNotFoundBody(JSON.stringify({ message: 'Invalid JWT' })),
    ).toBe(false);
    expect(isBucketNotFoundBody('not json at all')).toBe(false);
    expect(
      isBucketNotFoundBody(
        JSON.stringify({
          statusCode: '404',
          error: 'Object not found',
          message: 'Object not found',
        }),
      ),
    ).toBe(false);
    expect(
      isBucketAlreadyExistsBody(
        JSON.stringify({
          statusCode: '409',
          error: 'Bucket already exists',
          message: 'Bucket already exists',
          code: 'BucketAlreadyExists',
        }),
      ),
    ).toBe(true);
    expect(isBucketAlreadyExistsBody(JSON.stringify(NO_SUCH_BUCKET_BODY))).toBe(
      false,
    );
  });

  it('ensureBucket() treats HTTP 400 + NoSuchBucket body as "bucket missing" and creates it', async () => {
    const { svc, calls } = serviceWithBucketStatus(
      400,
      200,
      NO_SUCH_BUCKET_BODY,
    );
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(
      `${SUPABASE_URL}/storage/v1/bucket/${PHOTO_BUCKET}`,
    );
    expect(calls[1].init?.method).toBe('POST');
    expect(JSON.parse(calls[1].init?.body as string)).toMatchObject({
      id: PHOTO_BUCKET,
      public: true,
    });
  });

  it('uploadPhoto() succeeds end-to-end when the bucket check answers 400 + NoSuchBucket', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (
        (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`) ||
          url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) &&
        !init?.method
      ) {
        return Promise.resolve(okResponse(400, NO_SUCH_BUCKET_BODY));
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        return Promise.resolve(okResponse(200, { name: PHOTO_BUCKET }));
      }
      if (
        url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`) ||
        url.includes(`/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/`)
      ) {
        return Promise.resolve(okResponse(200, { Key: 'x' }));
      }
      return Promise.resolve(okResponse(404, {}));
    });
    const svc = new UploadsService(fetchFn);
    const res = await svc.uploadPhoto('user-42', file, 'product');
    expect(res.bucket).toBe(PHOTO_BUCKET);
    expect(res.url).toBe(
      `${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/${res.path}`,
    );
    expect(calls).toHaveLength(3);
  });

  it('ensureBucket() still 502s on HTTP 400 with a non-JSON body (classifier never crashes)', async () => {
    const badFetch = jest.fn((url: string) => {
      if (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`)) {
        return Promise.resolve({
          ok: false,
          status: 400,
          text: () => Promise.resolve('<html>not json</html>'),
        } as Response);
      }
      return Promise.resolve(okResponse(200, {}));
    });
    const svc = new UploadsService(badFetch);
    await expect(svc.ensureBucket()).rejects.toMatchObject({ status: 502 });
    // And an empty-JSON body is equally not "bucket missing":
    const { svc: svcEmpty } = serviceWithBucketStatus(400, 200, {});
    await expect(svcEmpty.ensureBucket()).rejects.toMatchObject({
      status: 502,
    });
  });

  it('ensureBucket() still 502s on HTTP 400 + a 404 body for something else (Object not found)', async () => {
    const { svc } = serviceWithBucketStatus(400, 200, {
      statusCode: '404',
      error: 'Object not found',
      message: 'Object not found',
      code: 'NoSuchKey',
    });
    await expect(svc.ensureBucket()).rejects.toMatchObject({ status: 502 });
  });

  it('ensureBucket() tolerates HTTP 400 + BucketAlreadyExists body from bucket creation (boot race)', async () => {
    let raceCreated = false;
    const raceFetch = jest.fn((url: string, init?: RequestInit) => {
      if (
        (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`) ||
          url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) &&
        !init?.method
      ) {
        if (raceCreated) {
          return Promise.resolve(
            okResponse(200, {
              id: PHOTO_BUCKET,
              public: true,
              file_size_limit: 5 * 1024 * 1024,
              allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
            }),
          );
        }
        return Promise.resolve(okResponse(400, NO_SUCH_BUCKET_BODY));
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        raceCreated = true;
        return Promise.resolve(
          okResponse(400, {
            statusCode: '409',
            error: 'Bucket already exists',
            message: 'Bucket already exists',
            code: 'BucketAlreadyExists',
          }),
        );
      }
      return Promise.resolve(okResponse(404, {}));
    });
    const svc = new UploadsService(raceFetch);
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    // GET + POST (already-exists) + GET re-verify config (M3).
    expect(raceFetch).toHaveBeenCalledTimes(3);
  });

  it('sends the exact Storage REST request shape over REAL fetch, and a 400/NoSuchBucket bucket check still uploads', async () => {
    // A real node:http server that behaves like REAL Supabase Storage
    // (missing bucket -> HTTP 400 + NoSuchBucket body) and records the
    // raw method, path and headers of every request. No fake fetch is
    // injected: the service uses the global fetch, exactly like prod.
    const seen: {
      method?: string;
      url?: string;
      headers: Record<string, string | string[] | undefined>;
    }[] = [];
    let bucketExists = false;
    const stored = new Map<string, Buffer>();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const u = new URL(req.url ?? '', 'http://127.0.0.1');
        seen.push({
          method: req.method,
          url: u.pathname,
          headers: { ...req.headers },
        });
        const json = (code: number, obj: unknown) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (
          req.method === 'GET' &&
          u.pathname === `/storage/v1/bucket/${PHOTO_BUCKET}`
        ) {
          if (bucketExists) return json(200, { id: PHOTO_BUCKET });
          return json(400, NO_SUCH_BUCKET_BODY);
        }
        if (req.method === 'POST' && u.pathname === '/storage/v1/bucket') {
          bucketExists = true;
          return json(200, { id: PHOTO_BUCKET });
        }
        if (
          req.method === 'POST' &&
          u.pathname.startsWith(`/storage/v1/object/${PHOTO_BUCKET}/`)
        ) {
          stored.set(u.pathname, body);
          return json(200, { Key: 'x' });
        }
        if (
          req.method === 'GET' &&
          u.pathname.startsWith(`/storage/v1/object/public/${PHOTO_BUCKET}/`)
        ) {
          const hit = stored.get(
            u.pathname.replace('/object/public/', '/object/'),
          );
          if (!hit)
            return json(400, {
              statusCode: '404',
              error: 'Object not found',
              message: 'Object not found',
              code: 'NoSuchKey',
            });
          res.writeHead(200, { 'Content-Type': 'image/jpeg' });
          return res.end(hit);
        }
        return json(404, {});
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const port = (server.address() as AddressInfo).port;
      process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'wire-test-service-role-key';
      const svc = new UploadsService(); // real global fetch — no fake injected
      const res = await svc.uploadPhoto('u1', file, 'product');
      // Exact request shape on the wire (headers are lower-cased by Node):
      expect(seen).toHaveLength(3);
      expect(seen[0].method).toBe('GET');
      expect(seen[0].url).toBe(`/storage/v1/bucket/${PHOTO_BUCKET}`);
      expect(seen[0].headers['apikey']).toBe('wire-test-service-role-key');
      expect(seen[0].headers['authorization']).toBe(
        'Bearer wire-test-service-role-key',
      );
      expect(seen[1].method).toBe('POST');
      expect(seen[1].url).toBe('/storage/v1/bucket');
      expect(seen[2].method).toBe('POST');
      expect(seen[2].url).toBe(
        `/storage/v1/object/${PHOTO_BUCKET}/${res.path}`,
      );
      expect(seen[2].headers['content-type']).toBe('image/jpeg');
      // The returned public URL actually serves the uploaded bytes:
      const got = await fetch(res.url);
      expect(got.status).toBe(200);
      expect(Buffer.from(await got.arrayBuffer()).equals(JPEG)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ---- R64 Path A (D19) — extractStoragePath / removeObject / removeObjects / listObjects ----

describe('UploadsService — R64 Path A storage delete', () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    process.env.SUPABASE_URL = SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it('extractStoragePath(): bucket URL ⇒ path; external/data URL ⇒ null', () => {
    expect(
      extractStoragePath(
        `${SUPABASE_URL}/storage/v1/object/public/photos/receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg`,
      ),
    ).toBe(
      'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    );
    expect(
      extractStoragePath(
        `${SUPABASE_URL}/storage/v1/object/photos/product/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.png?token=1`,
      ),
    ).toBe(
      'product/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.png',
    );
    expect(
      extractStoragePath('https://images.unsplash.com/photo-123?w=640'),
    ).toBeNull();
    expect(extractStoragePath('data:image/jpeg;base64,/9j/')).toBeNull();
    expect(extractStoragePath(null)).toBeNull();
    expect(extractStoragePath('')).toBeNull();
    expect(
      extractStoragePath(
        `${SUPABASE_URL}/storage/v1/object/public/photos/../etc/passwd`,
      ),
    ).toBeNull();
  });

  function serviceWithFakeDelete(
    deleteStatus: number,
    listRows: Record<string, { name: string; id: string | null }[]> = {},
  ) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/storage/v1/object/list/') && init?.method === 'POST') {
        const prefix = (
          JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
            prefix: string;
          }
        ).prefix;
        return Promise.resolve(okResponse(200, listRows[prefix] ?? []));
      }
      if (
        init?.method === 'DELETE' &&
        url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`)
      ) {
        return Promise.resolve(
          okResponse(
            deleteStatus,
            deleteStatus === 200 ? {} : { message: 'boom' },
          ),
        );
      }
      return Promise.resolve(okResponse(404, {}));
    });
    return {
      svc: new UploadsService(fetchFn),
      calls,
    };
  }

  it('removeObject() DELETEs the object path and returns deleted:true', async () => {
    const { svc, calls } = serviceWithFakeDelete(200);
    await expect(
      svc.removeObject(
        'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      ),
    ).resolves.toEqual({
      deleted: true,
      path: 'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    });
    // الحساس: الخاص أولًا (404 من الـfake) ثم العام القديم.
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(
      `${SUPABASE_URL}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg`,
    );
    expect(calls[1].init?.method).toBe('DELETE');
    expect(calls[1].url).toBe(
      `${SUPABASE_URL}/storage/v1/object/${PHOTO_BUCKET}/receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg`,
    );
  });

  it('removeObject() treats a 404 as already-deleted (idempotent)', async () => {
    const { svc } = serviceWithFakeDelete(404);
    await expect(
      svc.removeObject(
        'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      ),
    ).resolves.toEqual({
      deleted: true,
      path: 'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    });
  });

  it('removeObject() rejects unknown prefixes and ".." with 400 before any network call', async () => {
    const { svc, calls } = serviceWithFakeDelete(200);
    await expect(svc.removeObject('other/u1/x.jpg')).rejects.toMatchObject({
      status: 400,
    });
    await expect(svc.removeObject('receipt/../u1/x.jpg')).rejects.toMatchObject(
      { status: 400 },
    );
    expect(calls).toHaveLength(0);
  });

  it('removeObject() maps a storage failure to 502', async () => {
    const { svc } = serviceWithFakeDelete(500);
    await expect(
      svc.removeObject(
        'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      ),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('removeObjects() is best-effort: one failure is reported, the rest still delete', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('22222222')) return Promise.resolve(okResponse(200, {}));
      return Promise.resolve(okResponse(500, { message: 'boom' }));
    });
    const svc = new UploadsService(fetchFn);
    const res = await svc.removeObjects([
      'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      'receipt/11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333.jpg',
      'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    ]);
    expect(res.deleted).toBe(1);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].path).toBe(
      'receipt/11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333.jpg',
    );
    // R4-D502: reason is the Arabic diagnostic, never raw text.
    expect(res.failed[0].reason).toBe(
      'حذف ملف من التخزين — حصل خطأ داخلي أثناء التنفيذ، والتفاصيل مسجلة في سجل الخادم',
    );
    // De-duplicated paths, each deleted from BOTH buckets
    // (adversarial audit2: sensitive copies live in either).
    expect(calls).toHaveLength(4);
  });

  it('removeObjects() network failure: failed[].reason is Arabic, raw «fetch failed» only in the server log (R4-D502 delta blocker)', async () => {
    // The reset 200 body carries storage.failed[].reason to the
    // owner; a thrown network error's English message must not.
    const fetchFn = jest.fn(() => {
      return Promise.reject(new TypeError('fetch failed'));
    });
    const svc = new UploadsService(fetchFn);
    const logSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    let res: Awaited<ReturnType<UploadsService['removeObjects']>>;
    try {
      res = await svc.removeObjects([
        'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
      ]);
    } finally {
      expect(
        logSpy.mock.calls
          .flat()
          .map((x) => (typeof x === 'string' ? x : ''))
          .join(' '),
      ).toContain('fetch failed');
      logSpy.mockRestore();
    }
    expect(res.deleted).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].path).toBe(
      'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    );
    expect(res.failed[0].reason).toBe(
      'حذف ملف من التخزين — حصل خطأ داخلي أثناء التنفيذ، والتفاصيل مسجلة في سجل الخادم',
    );
    expect(res.failed[0].reason).not.toContain('fetch failed');
    expect(res.failed[0].reason).toMatch(/[؀-ۿ]/);
  });

  it('listObjects() walks kind/ and kind/userId/ folders and returns full paths', async () => {
    const { svc } = serviceWithFakeDelete(200, {
      'receipt/': [
        { name: 'user-1', id: null },
        { name: 'user-2', id: null },
      ],
      'receipt/user-1/': [
        { name: 'a.jpg', id: 'x1' },
        { name: 'b.jpg', id: 'x2' },
      ],
      'receipt/user-2/': [{ name: 'c.jpg', id: 'x3' }],
    });
    const out = await svc.listObjects('receipt/');
    expect(out.sort()).toEqual([
      'receipt/user-1/a.jpg',
      'receipt/user-1/b.jpg',
      'receipt/user-2/c.jpg',
    ]);
  });
});

// ---- Blocker-documents: private 'document' kind + fileUrl validation
// + ensureBucket public-flag verification/repair ----

describe('Blocker-documents — verification document refs', () => {
  const OLD_ENV = { ...process.env };
  const OWNER = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const FILE = '33333333-3333-4333-8333-333333333333';
  const good = `${SUPABASE_URL}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/document/${OWNER}/${FILE}.jpg`;

  beforeEach(() => {
    process.env.SUPABASE_URL = SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    process.env.JWT_SECRET = 'test-jwt-secret';
  });
  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("'document' is a sensitive kind (private bucket + signed proxy set)", () => {
    expect(isSensitivePhotoKind('document')).toBe(true);
  });

  it('uploadPhoto(document) stores in photos-private with a non-public URL the validator accepts', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/storage/v1/bucket/') && !init?.method) {
        return Promise.resolve(
          okResponse(200, { id: PRIVATE_PHOTO_BUCKET, public: false }),
        );
      }
      return Promise.resolve(okResponse(200, { Key: 'x' }));
    });
    const svc = new UploadsService(fetchFn);
    const res = await svc.uploadPhoto(
      OWNER,
      {
        buffer: JPEG,
        mimetype: 'image/jpeg',
        size: JPEG.length,
        originalname: 'id.jpg',
      },
      'document',
    );
    expect(res.bucket).toBe(PRIVATE_PHOTO_BUCKET);
    expect(res.private).toBe(true);
    expect(res.path).toMatch(
      new RegExp(`^document/${OWNER}/[0-9a-f-]+\\.jpg$`),
    );
    expect(res.url).not.toContain('/object/public/');
    // The exact value the upload returns is the exact value
    // submitDocument accepts for that uploader.
    expect(parseVerificationDocumentRef(res.url, [OWNER])).toBe(res.url);
  });

  it('parseVerificationDocumentRef accepts only app-issued private document refs of an allowed uploader', () => {
    expect(parseVerificationDocumentRef(good, [OWNER])).toBe(good);
    expect(parseVerificationDocumentRef(`  ${good}  `, [OTHER, OWNER])).toBe(
      good,
    );
    expect(
      parseVerificationDocumentRef(good.replace('.jpg', '.webp'), [OWNER]),
    ).toContain('.webp');
    // Another person's document, even a well-formed private ref.
    expect(parseVerificationDocumentRef(good, [OTHER])).toBeNull();
    expect(
      parseVerificationDocumentRef(good.replace(OWNER, OTHER), [OWNER]),
    ).toBeNull();
    // Arbitrary external URLs / free text (the original hole).
    expect(
      parseVerificationDocumentRef('https://example.com/doc.pdf', [OWNER]),
    ).toBeNull();
    expect(
      parseVerificationDocumentRef('javascript:alert(1)', [OWNER]),
    ).toBeNull();
    expect(
      parseVerificationDocumentRef('data:image/jpeg;base64,/9j/', [OWNER]),
    ).toBeNull();
    // Right shape, wrong host (not this app's storage).
    expect(
      parseVerificationDocumentRef(
        good.replace(SUPABASE_URL, 'https://evil.example.com'),
        [OWNER],
      ),
    ).toBeNull();
    // Public bucket / public route / other kinds.
    expect(
      parseVerificationDocumentRef(
        good.replace(PRIVATE_PHOTO_BUCKET, PHOTO_BUCKET),
        [OWNER],
      ),
    ).toBeNull();
    expect(
      parseVerificationDocumentRef(
        good.replace('/object/', '/object/public/'),
        [OWNER],
      ),
    ).toBeNull();
    expect(
      parseVerificationDocumentRef(good.replace('/document/', '/receipt/'), [
        OWNER,
      ]),
    ).toBeNull();
    expect(
      parseVerificationDocumentRef(good.replace('/document/', '/product/'), [
        OWNER,
      ]),
    ).toBeNull();
    // Non-uuid filename, wrong extension, query/fragment suffixes, traversal.
    expect(
      parseVerificationDocumentRef(good.replace(FILE, 'my-id'), [OWNER]),
    ).toBeNull();
    expect(
      parseVerificationDocumentRef(good.replace('.jpg', '.pdf'), [OWNER]),
    ).toBeNull();
    expect(parseVerificationDocumentRef(`${good}?token=x`, [OWNER])).toBeNull();
    expect(parseVerificationDocumentRef(`${good}#frag`, [OWNER])).toBeNull();
    expect(
      parseVerificationDocumentRef(`${good}/../${FILE}.jpg`, [OWNER]),
    ).toBeNull();
    expect(parseVerificationDocumentRef('', [OWNER])).toBeNull();
    expect(parseVerificationDocumentRef(null, [OWNER])).toBeNull();
    expect(parseVerificationDocumentRef(123, [OWNER])).toBeNull();
  });

  it('parseVerificationDocumentRef fails closed when storage is not configured', () => {
    delete process.env.SUPABASE_URL;
    expect(parseVerificationDocumentRef(good, [OWNER])).toBeNull();
  });

  it('read-time rewrite signs document URLs for authenticated reads and strips them for guests', () => {
    const authed = rewriteSensitivePhotoUrls(
      { fileUrl: good },
      'https://api.example.com',
      new WeakSet(),
      true,
    ) as { fileUrl: string };
    expect(authed.fileUrl).toMatch(
      new RegExp(
        `^https://api\\.example\\.com/uploads/private/document/${OWNER}/${FILE}\\.jpg\\?b=${PRIVATE_PHOTO_BUCKET}&exp=\\d+&sig=[0-9a-f]{64}$`,
      ),
    );
    const guest = rewriteSensitivePhotoUrls(
      { fileUrl: good },
      'https://api.example.com',
      new WeakSet(),
      false,
    ) as { fileUrl: string };
    expect(guest.fileUrl).toBe('');
    // Legacy public-bucket document object: also signed/stripped, never raw.
    const legacy = good.replace(
      `/object/${PRIVATE_PHOTO_BUCKET}/`,
      `/object/public/${PHOTO_BUCKET}/`,
    );
    const legacyOut = rewriteSensitivePhotoUrls(
      { fileUrl: legacy },
      'https://api.example.com',
      new WeakSet(),
      true,
    ) as { fileUrl: string };
    expect(legacyOut.fileUrl).toContain('/uploads/private/document/');
    expect(legacyOut.fileUrl).not.toContain('/object/public/');
  });

  function bucketFlagService(
    getBody: Record<string, unknown>,
    putStatus = 200,
  ) {
    const calls: { url: string; init?: RequestInit }[] = [];
    let current = getBody;
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/storage/v1/bucket/') && !init?.method)
        return Promise.resolve(okResponse(200, current));
      if (url.includes('/storage/v1/bucket/') && init?.method === 'PUT') {
        if (putStatus === 200)
          current = {
            ...current,
            ...(JSON.parse(
              typeof init.body === 'string' ? init.body : '{}',
            ) as Record<string, unknown>),
          };
        return Promise.resolve(
          okResponse(putStatus, putStatus === 200 ? {} : { message: 'boom' }),
        );
      }
      return Promise.resolve(okResponse(404, {}));
    });
    return {
      svc: new UploadsService(fetchFn),
      calls,
    };
  }

  it('ensureBucket repairs a wrongly-public private bucket (PUT public:false)', async () => {
    const { svc, calls } = bucketFlagService({
      id: PRIVATE_PHOTO_BUCKET,
      public: true,
    });
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(3); // GET + PUT repair + GET re-verify (M3)
    expect(calls[1].init?.method).toBe('PUT');
    expect(calls[1].url).toBe(
      `${SUPABASE_URL}/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`,
    );
    expect(JSON.parse(calls[1].init?.body as string)).toMatchObject({
      public: false,
    });
  });

  it('ensureBucket leaves a correctly-private bucket alone (no PUT)', async () => {
    const { svc, calls } = bucketFlagService({
      id: PRIVATE_PHOTO_BUCKET,
      public: false,
    });
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('ensureBucket fails closed (502) when the private-flag repair fails', async () => {
    const { svc } = bucketFlagService(
      { id: PRIVATE_PHOTO_BUCKET, public: true },
      500,
    );
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('ensureBucket repairs an unverifiable private flag (absent public field)', async () => {
    const { svc, calls } = bucketFlagService({ id: PRIVATE_PHOTO_BUCKET });
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(3); // GET + PUT repair + GET re-verify (M3)
    expect(calls[1].init?.method).toBe('PUT');
  });

  it('ensureBucket repairs a wrongly-private public bucket too', async () => {
    const { svc, calls } = bucketFlagService({
      id: PHOTO_BUCKET,
      public: false,
    });
    await expect(svc.ensureBucket(PHOTO_BUCKET, true)).resolves.toBeUndefined();
    expect(JSON.parse(calls[1].init?.body as string)).toMatchObject({
      public: true,
    });
  });
});

// ---- Blocker-avatar-rx: 'avatar'/'rx' are orphan upload kinds ----
// Neither has a DB column or a caller (no user/vendor avatar column;
// prescriptions ride inline as orders.rxImageDataUrl), so new uploads
// of those kinds are rejected, while legacy rx/ objects stay
// sensitive (signed/stripped/proxied) and legacy rx/ + avatar/
// objects stay deletable for reset cleanup.

describe('Blocker-avatar-rx — orphan kinds rejected, legacy rx stays sensitive', () => {
  const OLD_ENV = { ...process.env };
  const OWNER = '11111111-1111-4111-8111-111111111111';
  const FILE = '33333333-3333-4333-8333-333333333333';
  const file = {
    buffer: JPEG,
    mimetype: 'image/jpeg',
    size: JPEG.length,
    originalname: 'x.jpg',
  };

  beforeEach(() => {
    process.env.SUPABASE_URL = SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    process.env.JWT_SECRET = 'test-signing-secret';
  });
  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  function recordingService() {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/storage/v1/bucket/') && !init?.method) {
        return Promise.resolve(
          okResponse(200, {
            id: 'b',
            public: !url.endsWith(`/${PRIVATE_PHOTO_BUCKET}`),
          }),
        );
      }
      if (url.includes('/storage/v1/object/list/')) {
        const prefix = (
          JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
            prefix: string;
          }
        ).prefix;
        const rows: Record<string, { name: string; id: string | null }[]> = {
          'rx/': [{ name: OWNER, id: null }],
          [`rx/${OWNER}/`]: [{ name: `${FILE}.jpg`, id: 'o1' }],
        };
        return Promise.resolve(okResponse(200, rows[prefix] ?? []));
      }
      if (init?.method === 'DELETE')
        return Promise.resolve(okResponse(200, {}));
      if (url.includes('/storage/v1/object/')) {
        return Promise.resolve({
          ...okResponse(200, { Key: 'x' }),
          arrayBuffer: () =>
            Promise.resolve(
              JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.length),
            ),
        });
      }
      return Promise.resolve(okResponse(404, {}));
    });
    return {
      svc: new UploadsService(fetchFn),
      calls,
    };
  }

  it('PHOTO_KINDS is exactly the kinds with a column + caller (no avatar, no rx)', () => {
    expect([...PHOTO_KINDS]).toEqual([
      'product',
      'vendor',
      'ad',
      'receipt',
      'document',
    ]);
    // Legacy cleanup prefixes remain a superset.
    expect(STORAGE_KIND_PREFIXES).toContain('rx/');
    expect(STORAGE_KIND_PREFIXES).toContain('avatar/');
    // rx remains sensitive for legacy reads; avatar never was.
    expect(isSensitivePhotoKind('rx')).toBe(true);
    expect(isSensitivePhotoKind('avatar')).toBe(false);
  });

  it('accept matrix: every PHOTO_KINDS kind uploads to its bucket/prefix', async () => {
    for (const kind of PHOTO_KINDS) {
      const { svc } = recordingService();
      const res = await svc.uploadPhoto(OWNER, file, kind);
      const sensitive = isSensitivePhotoKind(kind);
      expect(res.bucket).toBe(sensitive ? PRIVATE_PHOTO_BUCKET : PHOTO_BUCKET);
      expect(res.private).toBe(sensitive);
      expect(res.path).toMatch(
        new RegExp(`^${kind}/${OWNER}/[0-9a-f-]+\\.jpg$`),
      );
      if (sensitive) expect(res.url).not.toContain('/object/public/');
      else expect(res.url).toContain(`/object/public/${PHOTO_BUCKET}/${kind}/`);
    }
  });

  it('reject matrix: avatar/rx/unknown kinds 400 photo-bad-kind before any storage call', async () => {
    for (const kind of ['avatar', 'rx', 'nope', '', 'RX', 'Avatar']) {
      const { svc, calls } = recordingService();
      await expect(
        svc.uploadPhoto(OWNER, file, kind as PhotoKind),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'photo-bad-kind' },
      });
      expect(calls).toHaveLength(0);
    }
  });

  it('rejects avatar/rx even when storage is unconfigured (400, not 503 — nothing stored)', async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const { svc, calls } = recordingService();
    await expect(
      svc.uploadPhoto(OWNER, file, 'avatar' as PhotoKind),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.uploadPhoto(OWNER, file, 'rx' as PhotoKind),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it('DTO validation rejects avatar/rx and accepts every PHOTO_KINDS kind', async () => {
    for (const kind of ['avatar', 'rx', 'nope']) {
      const dto = Object.assign(new UploadPhotoDto(), { kind });
      const errors = await validate(dto);
      expect(errors.some((e) => e.property === 'kind')).toBe(true);
    }
    for (const kind of PHOTO_KINDS) {
      const dto = Object.assign(new UploadPhotoDto(), { kind });
      expect(await validate(dto)).toEqual([]);
    }
  });

  it('legacy rx URLs (private + old public bucket) sign for authed reads, strip for guests', () => {
    const priv = `${SUPABASE_URL}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/rx/${OWNER}/${FILE}.jpg`;
    const legacyPub = `${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/rx/${OWNER}/${FILE}.jpg`;
    for (const stored of [priv, legacyPub]) {
      const authed = rewriteSensitivePhotoUrls(
        { rxImageDataUrl: stored },
        'https://api.example.com',
        new WeakSet(),
        true,
        { userId: OWNER },
      ) as { rxImageDataUrl: string };
      expect(authed.rxImageDataUrl).toMatch(
        new RegExp(
          `^https://api\\.example\\.com/uploads/private/rx/${OWNER}/${FILE}\\.jpg\\?b=(photos-private|photos)&exp=\\d+&sig=[0-9a-f]{64}$`,
        ),
      );
      expect(authed.rxImageDataUrl).not.toContain('/object/public/');
      const guest = rewriteSensitivePhotoUrls(
        { rxImageDataUrl: stored },
        'https://api.example.com',
        new WeakSet(),
        false,
      ) as { rxImageDataUrl: string };
      expect(guest.rxImageDataUrl).toBe('');
    }
    // Embedded in free text / nested structures too (notification data).
    const nested = rewriteSensitivePhotoUrls(
      { data: { note: `see ${legacyPub} end` } },
      'https://api.example.com',
      new WeakSet(),
      false,
    ) as { data: { note: string } };
    expect(nested.data.note).not.toContain('rx/');
    // A legacy avatar URL is a plain public object: untouched.
    const avatar = `${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/avatar/${OWNER}/${FILE}.jpg`;
    expect(
      rewriteSensitivePhotoUrls(
        { imageUrl: avatar },
        'https://api.example.com',
        new WeakSet(),
        false,
      ),
    ).toEqual({ imageUrl: avatar });
  });

  it('signed-proxy download still serves legacy rx, refuses avatar/non-sensitive kinds', async () => {
    const { svc } = recordingService();
    const got = await svc.downloadPrivate(
      PRIVATE_PHOTO_BUCKET,
      `rx/${OWNER}/${FILE}.jpg`,
    );
    expect(got.contentType).toBe('image/jpeg');
    expect(got.body.equals(JPEG)).toBe(true);
    await expect(
      svc.downloadPrivate(PHOTO_BUCKET, `avatar/${OWNER}/${FILE}.jpg`),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      svc.downloadPrivate(PRIVATE_PHOTO_BUCKET, `rx/../${FILE}.jpg`),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('legacy rx/ and avatar/ objects stay deletable + listable for reset cleanup', async () => {
    const { svc, calls } = recordingService();
    await expect(
      svc.removeObject(`avatar/${OWNER}/${FILE}.jpg`),
    ).resolves.toEqual({ deleted: true, path: `avatar/${OWNER}/${FILE}.jpg` });
    await expect(svc.removeObject(`rx/${OWNER}/${FILE}.jpg`)).resolves.toEqual({
      deleted: true,
      path: `rx/${OWNER}/${FILE}.jpg`,
    });
    // avatar deletes from the public bucket only; rx tries private first.
    const deletes = calls
      .filter((c) => c.init?.method === 'DELETE')
      .map((c) => c.url);
    expect(deletes[0]).toContain(`/object/${PHOTO_BUCKET}/avatar/`);
    expect(deletes[1]).toContain(`/object/${PRIVATE_PHOTO_BUCKET}/rx/`);
    await expect(svc.listObjects('rx/')).resolves.toEqual([
      `rx/${OWNER}/${FILE}.jpg`,
    ]);
  });
});
