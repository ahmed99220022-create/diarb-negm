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
import { UploadsService, PHOTO_BUCKET, PRIVATE_PHOTO_BUCKET, isBucketNotFoundBody, isBucketAlreadyExistsBody, extractStoragePath } from './uploads.module';

const SUPABASE_URL = 'https://example-ref.supabase.co';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function okResponse(status = 200, body: any = {}) {
  return {
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body),
  } as Response;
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
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if ((url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`)
        || url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) && !init?.method) {
        // M3: real Supabase returns the bucket config; ensureBucket
        // verifies public/limits/mimes against it.
        const isPrivate = url.endsWith(PRIVATE_PHOTO_BUCKET);
        return bucketExists
          ? okResponse(200, {
              id: isPrivate ? PRIVATE_PHOTO_BUCKET : PHOTO_BUCKET,
              public: !isPrivate, file_size_limit: 5 * 1024 * 1024,
              allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
            })
          : okResponse(404, { message: 'Bucket not found' });
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        return okResponse(200, { name: PHOTO_BUCKET });
      }
      if (url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`)
        || url.includes(`/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/`)) {
        return okResponse(uploadStatus, uploadStatus === 200 ? { Key: 'x' } : { message: 'boom' });
      }
      return okResponse(404, {});
    });
    return { svc: new UploadsService(fetchFn as any), calls, fetchFn };
  }

  const file = { buffer: JPEG, mimetype: 'image/jpeg', size: JPEG.length, originalname: 'dish.jpg' };

  it('reports not-configured when the Supabase env vars are missing', () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const { svc } = serviceWithFakeStorage(true);
    expect(svc.configured()).toBe(false);
  });

  it('uploadPhoto() throws 503 photo-storage-not-configured when unset', async () => {
    delete process.env.SUPABASE_URL;
    const { svc } = serviceWithFakeStorage(true);
    await expect(svc.uploadPhoto('u1', file, 'product')).rejects.toMatchObject({ status: 503 });
  });

  it('uploadPhoto() rejects a non-image mime type with 400', async () => {
    const { svc } = serviceWithFakeStorage(true);
    await expect(svc.uploadPhoto('u1', { ...file, mimetype: 'application/pdf' }, 'product'))
      .rejects.toMatchObject({ status: 400 });
  });

  it('uploadPhoto() rejects an unknown kind with 400', async () => {
    const { svc } = serviceWithFakeStorage(true);
    await expect(svc.uploadPhoto('u1', file, 'nope' as any)).rejects.toMatchObject({ status: 400 });
  });

  // R60 — 'receipt' is a real kind under receipt/<userId>/.
  // تدقيق أمني 2026-12-12: الإيصال حساس — دلو خاص ورابط غير عام.
  it("uploadPhoto() accepts kind 'receipt' and stores it in the private bucket", async () => {
    const { svc, calls } = serviceWithFakeStorage(true);
    const res = await svc.uploadPhoto('user-42', file, 'receipt');
    expect(res.bucket).toBe(PRIVATE_PHOTO_BUCKET);
    expect(res.url).toContain(`/object/${PRIVATE_PHOTO_BUCKET}/receipt/user-42/`);
    expect(res.url).not.toContain('/object/public/');
    expect(res.path.startsWith('receipt/user-42/')).toBe(true);
    expect(calls.some((c) => c.url.includes(`/object/${PRIVATE_PHOTO_BUCKET}/receipt/user-42/`))).toBe(true);
  });

  it('uploadPhoto() rejects a file over 5 MB with 400', async () => {
    const { svc } = serviceWithFakeStorage(true);
    const big = { buffer: Buffer.alloc(6 * 1024 * 1024), mimetype: 'image/jpeg', size: 6 * 1024 * 1024, originalname: 'big.jpg' };
    await expect(svc.uploadPhoto('u1', big, 'product')).rejects.toMatchObject({ status: 400 });
  });

  it('uploadPhoto() creates the bucket when missing, then uploads and returns a public URL', async () => {
    const { svc, calls } = serviceWithFakeStorage(false);
    const res = await svc.uploadPhoto('user-42', file, 'product');
    expect(res.bucket).toBe(PHOTO_BUCKET);
    expect(res.path).toMatch(/^product\/user-42\/[0-9a-f-]+\.jpg$/);
    expect(res.url).toBe(`${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/${res.path}`);
    // 1: GET bucket → 404; 2: POST create bucket; 3: POST object upload.
    expect(calls).toHaveLength(3);
    expect(calls[1].init?.method).toBe('POST');
    expect(JSON.parse(calls[1].init?.body as string)).toMatchObject({ id: PHOTO_BUCKET, public: true });
    expect(calls[2].url).toBe(`${SUPABASE_URL}/storage/v1/object/${PHOTO_BUCKET}/${res.path}`);
    expect((calls[2].init?.headers as any)['Content-Type']).toBe('image/jpeg');
    expect((calls[2].init?.headers as any).Authorization).toBe('Bearer test-service-role-key');
  });

  it('uploadPhoto() skips bucket creation when the bucket already exists', async () => {
    const { svc, calls } = serviceWithFakeStorage(true);
    await svc.uploadPhoto('user-42', file, 'vendor');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain(`/storage/v1/bucket/${PHOTO_BUCKET}`);
    expect(calls[1].url).toContain(`/storage/v1/object/${PHOTO_BUCKET}/vendor/user-42/`);
  });

  it('uploadPhoto() maps a storage failure to 502, not a 500', async () => {
    const { svc } = serviceWithFakeStorage(true, 500);
    await expect(svc.uploadPhoto('u1', file, 'ad')).rejects.toMatchObject({ status: 502 });
  });

  it('uploadPhoto() maps png/webp to the right extension', async () => {
    const { svc } = serviceWithFakeStorage(true);
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const png = await svc.uploadPhoto('u1', { ...file, buffer: pngBuf, size: pngBuf.length, mimetype: 'image/png' }, 'avatar');
    expect(png.path).toMatch(/\.png$/);
    const webpBuf = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP')]);
    const webp = await svc.uploadPhoto('u1', { ...file, buffer: webpBuf, size: webpBuf.length, mimetype: 'image/webp' }, 'rx');
    expect(webp.path).toMatch(/^rx\/u1\//);
    expect(webp.path).toMatch(/\.webp$/);
  });

  // ---- R56 (Defect 2: live POST /uploads/photo → 502 "check failed (HTTP 400)") ----
  // ensureBucket() against a fake Storage server, one case per branch.

  function serviceWithBucketStatus(bucketStatus: number, createStatus = 200, bucketBody: any = {}) {
    const calls: { url: string; init?: RequestInit }[] = [];
    let created = false;
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if ((url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`)
        || url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) && !init?.method) {
        // After a create (or a 409 race) the bucket exists with the
        // config we asked for — M3 re-verifies it.
        if (created) {
          return okResponse(200, {
            id: PHOTO_BUCKET, public: true, file_size_limit: 5 * 1024 * 1024,
            allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
          });
        }
        return okResponse(bucketStatus, bucketBody);
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        created = true;
        return okResponse(createStatus, { name: PHOTO_BUCKET });
      }
      return okResponse(404, {});
    });
    return { svc: new UploadsService(fetchFn as any), calls };
  }

  it('ensureBucket() resolves with no create call when the bucket exists (200)', async () => {
    const { svc, calls } = serviceWithBucketStatus(200, 200, {
      id: PHOTO_BUCKET, public: true, file_size_limit: 5 * 1024 * 1024,
      allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
    });
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${SUPABASE_URL}/storage/v1/bucket/${PHOTO_BUCKET}`);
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
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined as any);
    try {
      const { svc } = serviceWithBucketStatus(400, 200, { message: 'Invalid JWT' });
      let thrown: any;
      try {
        await svc.ensureBucket();
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toMatchObject({ status: 502 });
      const apiBody = JSON.stringify(thrown.getResponse());
      expect(apiBody).toContain('فحص تخزين الصور فشل (HTTP 400)');
      // The Supabase diagnostic ("Invalid JWT") must NOT reach the client…
      expect(apiBody).not.toContain('Invalid JWT');
      // …but MUST be in the server-side log so Railway logs identify it.
      expect(errSpy.mock.calls.flat().join(' ')).toContain('Invalid JWT');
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
    expect((calls[0].init?.headers as any).Authorization).toBe('Bearer test-service-role-key');
    expect((calls[0].init?.headers as any).apikey).toBe('test-service-role-key');
  });

  // ---- R56-F2b (Defect 2 root cause: real Supabase answers a missing
  // bucket with HTTP 400 + NoSuchBucket body, not HTTP 404) ----
  // The exact body real Supabase Storage sends for a missing bucket
  // (outer HTTP 400, inner statusCode "404") — re-verified live on the
  // project 2026-12-06 via the public-object route.
  const NO_SUCH_BUCKET_BODY = {
    statusCode: '404', error: 'Bucket not found',
    message: 'Bucket not found', code: 'NoSuchBucket',
  };

  it('classifiers: NoSuchBucket / BucketAlreadyExists bodies, and the negatives', () => {
    expect(isBucketNotFoundBody(JSON.stringify(NO_SUCH_BUCKET_BODY))).toBe(true);
    expect(isBucketNotFoundBody(JSON.stringify({ message: 'Invalid JWT' }))).toBe(false);
    expect(isBucketNotFoundBody('not json at all')).toBe(false);
    expect(isBucketNotFoundBody(JSON.stringify({ statusCode: '404', error: 'Object not found', message: 'Object not found' }))).toBe(false);
    expect(isBucketAlreadyExistsBody(JSON.stringify({ statusCode: '409', error: 'Bucket already exists', message: 'Bucket already exists', code: 'BucketAlreadyExists' }))).toBe(true);
    expect(isBucketAlreadyExistsBody(JSON.stringify(NO_SUCH_BUCKET_BODY))).toBe(false);
  });

  it('ensureBucket() treats HTTP 400 + NoSuchBucket body as "bucket missing" and creates it', async () => {
    const { svc, calls } = serviceWithBucketStatus(400, 200, NO_SUCH_BUCKET_BODY);
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(`${SUPABASE_URL}/storage/v1/bucket/${PHOTO_BUCKET}`);
    expect(calls[1].init?.method).toBe('POST');
    expect(JSON.parse(calls[1].init?.body as string)).toMatchObject({ id: PHOTO_BUCKET, public: true });
  });

  it('uploadPhoto() succeeds end-to-end when the bucket check answers 400 + NoSuchBucket', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if ((url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`)
        || url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) && !init?.method) {
        return okResponse(400, NO_SUCH_BUCKET_BODY);
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        return okResponse(200, { name: PHOTO_BUCKET });
      }
      if (url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`)
        || url.includes(`/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/`)) {
        return okResponse(200, { Key: 'x' });
      }
      return okResponse(404, {});
    });
    const svc = new UploadsService(fetchFn as any);
    const res = await svc.uploadPhoto('user-42', file, 'product');
    expect(res.bucket).toBe(PHOTO_BUCKET);
    expect(res.url).toBe(`${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/${res.path}`);
    expect(calls).toHaveLength(3);
  });

  it('ensureBucket() still 502s on HTTP 400 with a non-JSON body (classifier never crashes)', async () => {
    const badFetch = jest.fn(async (url: string) => {
      if (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`)) {
        return { ok: false, status: 400, text: async () => '<html>not json</html>' } as Response;
      }
      return okResponse(200, {});
    });
    const svc = new UploadsService(badFetch as any);
    await expect(svc.ensureBucket()).rejects.toMatchObject({ status: 502 });
    // And an empty-JSON body is equally not "bucket missing":
    const { svc: svcEmpty } = serviceWithBucketStatus(400, 200, {});
    await expect(svcEmpty.ensureBucket()).rejects.toMatchObject({ status: 502 });
  });

  it('ensureBucket() still 502s on HTTP 400 + a 404 body for something else (Object not found)', async () => {
    const { svc } = serviceWithBucketStatus(400, 200, {
      statusCode: '404', error: 'Object not found', message: 'Object not found', code: 'NoSuchKey',
    });
    await expect(svc.ensureBucket()).rejects.toMatchObject({ status: 502 });
  });

  it('ensureBucket() tolerates HTTP 400 + BucketAlreadyExists body from bucket creation (boot race)', async () => {
    let raceCreated = false;
    const raceFetch = jest.fn(async (url: string, init?: RequestInit) => {
      if ((url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`)
        || url.endsWith(`/storage/v1/bucket/${PRIVATE_PHOTO_BUCKET}`)) && !init?.method) {
        if (raceCreated) {
          return okResponse(200, {
            id: PHOTO_BUCKET, public: true, file_size_limit: 5 * 1024 * 1024,
            allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
          });
        }
        return okResponse(400, NO_SUCH_BUCKET_BODY);
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        raceCreated = true;
        return okResponse(400, { statusCode: '409', error: 'Bucket already exists', message: 'Bucket already exists', code: 'BucketAlreadyExists' });
      }
      return okResponse(404, {});
    });
    const svc = new UploadsService(raceFetch as any);
    await expect(svc.ensureBucket()).resolves.toBeUndefined();
    // GET + POST (already-exists) + GET re-verify config (M3).
    expect(raceFetch).toHaveBeenCalledTimes(3);
  });

  it('sends the exact Storage REST request shape over REAL fetch, and a 400/NoSuchBucket bucket check still uploads', async () => {
    // A real node:http server that behaves like REAL Supabase Storage
    // (missing bucket -> HTTP 400 + NoSuchBucket body) and records the
    // raw method, path and headers of every request. No fake fetch is
    // injected: the service uses the global fetch, exactly like prod.
    const seen: { method?: string; url?: string; headers: Record<string, string | string[] | undefined> }[] = [];
    let bucketExists = false;
    const stored = new Map<string, Buffer>();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const u = new URL(req.url ?? '', 'http://127.0.0.1');
        seen.push({ method: req.method, url: u.pathname, headers: { ...req.headers } });
        const json = (code: number, obj: any) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (req.method === 'GET' && u.pathname === `/storage/v1/bucket/${PHOTO_BUCKET}`) {
          if (bucketExists) return json(200, { id: PHOTO_BUCKET });
          return json(400, NO_SUCH_BUCKET_BODY);
        }
        if (req.method === 'POST' && u.pathname === '/storage/v1/bucket') {
          bucketExists = true;
          return json(200, { id: PHOTO_BUCKET });
        }
        if (req.method === 'POST' && u.pathname.startsWith(`/storage/v1/object/${PHOTO_BUCKET}/`)) {
          stored.set(u.pathname, body);
          return json(200, { Key: 'x' });
        }
        if (req.method === 'GET' && u.pathname.startsWith(`/storage/v1/object/public/${PHOTO_BUCKET}/`)) {
          const hit = stored.get(u.pathname.replace('/object/public/', '/object/'));
          if (!hit) return json(400, { statusCode: '404', error: 'Object not found', message: 'Object not found', code: 'NoSuchKey' });
          res.writeHead(200, { 'Content-Type': 'image/jpeg' });
          return res.end(hit);
        }
        return json(404, {});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as any).port;
      process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'wire-test-service-role-key';
      const svc = new UploadsService(); // real global fetch — no fake injected
      const res = await svc.uploadPhoto('u1', file, 'product');
      // Exact request shape on the wire (headers are lower-cased by Node):
      expect(seen).toHaveLength(3);
      expect(seen[0].method).toBe('GET');
      expect(seen[0].url).toBe(`/storage/v1/bucket/${PHOTO_BUCKET}`);
      expect(seen[0].headers['apikey']).toBe('wire-test-service-role-key');
      expect(seen[0].headers['authorization']).toBe('Bearer wire-test-service-role-key');
      expect(seen[1].method).toBe('POST');
      expect(seen[1].url).toBe('/storage/v1/bucket');
      expect(seen[2].method).toBe('POST');
      expect(seen[2].url).toBe(`/storage/v1/object/${PHOTO_BUCKET}/${res.path}`);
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
    expect(extractStoragePath(`${SUPABASE_URL}/storage/v1/object/public/photos/receipt/u1/abc.jpg`)).toBe('receipt/u1/abc.jpg');
    expect(extractStoragePath(`${SUPABASE_URL}/storage/v1/object/photos/product/u2/x.png?token=1`)).toBe('product/u2/x.png');
    expect(extractStoragePath('https://images.unsplash.com/photo-123?w=640')).toBeNull();
    expect(extractStoragePath('data:image/jpeg;base64,/9j/')).toBeNull();
    expect(extractStoragePath(null)).toBeNull();
    expect(extractStoragePath('')).toBeNull();
    expect(extractStoragePath(`${SUPABASE_URL}/storage/v1/object/public/photos/../etc/passwd`)).toBeNull();
  });

  function serviceWithFakeDelete(deleteStatus: number, listRows: Record<string, { name: string; id: string | null }[]> = {}) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/storage/v1/object/list/') && init?.method === 'POST') {
        const prefix = JSON.parse(String(init.body)).prefix as string;
        return okResponse(200, listRows[prefix] ?? []);
      }
      if (init?.method === 'DELETE' && url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`)) {
        return okResponse(deleteStatus, deleteStatus === 200 ? {} : { message: 'boom' });
      }
      return okResponse(404, {});
    });
    return { svc: new UploadsService(fetchFn as any), calls };
  }

  it('removeObject() DELETEs the object path and returns deleted:true', async () => {
    const { svc, calls } = serviceWithFakeDelete(200);
    await expect(svc.removeObject('receipt/u1/abc.jpg')).resolves.toEqual({ deleted: true, path: 'receipt/u1/abc.jpg' });
    // الحساس: الخاص أولًا (404 من الـfake) ثم العام القديم.
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(`${SUPABASE_URL}/storage/v1/object/${PRIVATE_PHOTO_BUCKET}/receipt/u1/abc.jpg`);
    expect(calls[1].init?.method).toBe('DELETE');
    expect(calls[1].url).toBe(`${SUPABASE_URL}/storage/v1/object/${PHOTO_BUCKET}/receipt/u1/abc.jpg`);
  });

  it('removeObject() treats a 404 as already-deleted (idempotent)', async () => {
    const { svc } = serviceWithFakeDelete(404);
    await expect(svc.removeObject('receipt/u1/abc.jpg')).resolves.toEqual({ deleted: true, path: 'receipt/u1/abc.jpg' });
  });

  it('removeObject() rejects unknown prefixes and ".." with 400 before any network call', async () => {
    const { svc, calls } = serviceWithFakeDelete(200);
    await expect(svc.removeObject('other/u1/x.jpg')).rejects.toMatchObject({ status: 400 });
    await expect(svc.removeObject('receipt/../u1/x.jpg')).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it('removeObject() maps a storage failure to 502', async () => {
    const { svc } = serviceWithFakeDelete(500);
    await expect(svc.removeObject('receipt/u1/abc.jpg')).rejects.toMatchObject({ status: 502 });
  });

  it('removeObjects() is best-effort: one failure is reported, the rest still delete', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('good.jpg')) return okResponse(200, {});
      return okResponse(500, { message: 'boom' });
    });
    const svc = new UploadsService(fetchFn as any);
    const res = await svc.removeObjects(['receipt/u1/good.jpg', 'receipt/u1/bad.jpg', 'receipt/u1/good.jpg']);
    expect(res.deleted).toBe(1);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].path).toBe('receipt/u1/bad.jpg');
    // R4-D502: reason is the Arabic diagnostic, never raw text.
    expect(res.failed[0].reason).toBe(
      'حذف ملف من التخزين — حصل خطأ داخلي أثناء التنفيذ، والتفاصيل مسجلة في سجل الخادم',
    );
    expect(calls).toHaveLength(2); // de-duplicated
  });

  it('removeObjects() network failure: failed[].reason is Arabic, raw «fetch failed» only in the server log (R4-D502 delta blocker)', async () => {
    // The reset 200 body carries storage.failed[].reason to the
    // owner; a thrown network error's English message must not.
    const fetchFn = jest.fn(async () => { throw new TypeError('fetch failed'); });
    const svc = new UploadsService(fetchFn as any);
    const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let res: Awaited<ReturnType<UploadsService['removeObjects']>>;
    try {
      res = await svc.removeObjects(['receipt/u1/x.jpg']);
    } finally {
      expect(logSpy.mock.calls.flat().join(' ')).toContain('fetch failed');
      logSpy.mockRestore();
    }
    expect(res.deleted).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].path).toBe('receipt/u1/x.jpg');
    expect(res.failed[0].reason).toBe(
      'حذف ملف من التخزين — حصل خطأ داخلي أثناء التنفيذ، والتفاصيل مسجلة في سجل الخادم',
    );
    expect(res.failed[0].reason).not.toContain('fetch failed');
    expect(res.failed[0].reason).toMatch(/[؀-ۿ]/);
  });

  it('listObjects() walks kind/ and kind/userId/ folders and returns full paths', async () => {
    const { svc } = serviceWithFakeDelete(200, {
      'receipt/': [{ name: 'user-1', id: null }, { name: 'user-2', id: null }],
      'receipt/user-1/': [{ name: 'a.jpg', id: 'x1' }, { name: 'b.jpg', id: 'x2' }],
      'receipt/user-2/': [{ name: 'c.jpg', id: 'x3' }],
    });
    const out = await svc.listObjects('receipt/');
    expect(out.sort()).toEqual(['receipt/user-1/a.jpg', 'receipt/user-1/b.jpg', 'receipt/user-2/c.jpg']);
  });
});
