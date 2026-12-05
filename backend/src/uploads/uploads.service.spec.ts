// R55 — UploadsService unit tests (no network, no DB).
//
// The "Supabase Storage server" is a fake fetch function: it records
// every call and answers like the Storage REST API (GET bucket → 404
// then POST bucket → 200, POST object → 200). No real credentials,
// no real project — the point is the request shape, not the host.
import { UploadsService, PHOTO_BUCKET } from './uploads.module';

const SUPABASE_URL = 'https://example-ref.supabase.co';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function okResponse(status = 200, body: any = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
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
});
