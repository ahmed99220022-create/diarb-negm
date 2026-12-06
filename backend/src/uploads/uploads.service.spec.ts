// R55 — UploadsService unit tests (no network, no DB).
//
// The "Supabase Storage server" is a fake fetch function: it records
// every call and answers like the Storage REST API (GET bucket → 404
// then POST bucket → 200, POST object → 200). No real credentials,
// no real project — the point is the request shape, not the host.
import { Logger } from '@nestjs/common';
import { UploadsService, PHOTO_BUCKET } from './uploads.module';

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
      if (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`) && !init?.method) {
        return bucketExists ? okResponse(200, { id: PHOTO_BUCKET }) : okResponse(404, { message: 'Bucket not found' });
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        return okResponse(200, { name: PHOTO_BUCKET });
      }
      if (url.includes(`/storage/v1/object/${PHOTO_BUCKET}/`)) {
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
    const png = await svc.uploadPhoto('u1', { ...file, mimetype: 'image/png' }, 'avatar');
    expect(png.path).toMatch(/\.png$/);
    const webp = await svc.uploadPhoto('u1', { ...file, mimetype: 'image/webp' }, 'rx');
    expect(webp.path).toMatch(/^rx\/u1\//);
    expect(webp.path).toMatch(/\.webp$/);
  });

  // ---- R56 (Defect 2: live POST /uploads/photo → 502 "check failed (HTTP 400)") ----
  // ensureBucket() against a fake Storage server, one case per branch.

  function serviceWithBucketStatus(bucketStatus: number, createStatus = 200, bucketBody: any = {}) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith(`/storage/v1/bucket/${PHOTO_BUCKET}`) && !init?.method) {
        return okResponse(bucketStatus, bucketBody);
      }
      if (url.endsWith('/storage/v1/bucket') && init?.method === 'POST') {
        return okResponse(createStatus, { name: PHOTO_BUCKET });
      }
      return okResponse(404, {});
    });
    return { svc: new UploadsService(fetchFn as any), calls };
  }

  it('ensureBucket() resolves with no create call when the bucket exists (200)', async () => {
    const { svc, calls } = serviceWithBucketStatus(200, 200, { id: PHOTO_BUCKET });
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
    expect(calls).toHaveLength(2);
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
      expect(apiBody).toContain('Photo storage check failed (HTTP 400)');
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
});
