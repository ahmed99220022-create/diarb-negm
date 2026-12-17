// Audit-frontend-deep (Team I) — regression tests for the confirmed
// defects fixed in this branch:
//  1) PrivatePhotoInterceptor signed rx/receipt URLs for ANY request
//     carrying an Authorization header (bogus header on a public
//     read, or any logged-in user on a public/optional read where a
//     sensitive storage URL was planted in a text field). Signing
//     now requires a STRICT-guarded read (__dnStrictAuth + req.user,
//     set only by JwtAuthGuard after its DB checks).
//  2) Signed-URL base was built from unvalidated Host /
//     X-Forwarded-Proto headers (host-header poisoning).
//  3) ensureBucket trusted an existing bucket's privacy blindly — a
//     photos-private bucket created public would receive sensitive
//     uploads while the app believed them private.
//  4) TRUST_PROXY accepted any hop count (999 = trust-all chain).
//  5) Public-cache responses varied on Authorization but not Cookie.
import { of } from 'rxjs';
import {
  PrivatePhotoInterceptor,
  UploadsService,
  PRIVATE_PHOTO_BUCKET,
  PHOTO_BUCKET,
} from './uploads/uploads.module';
import { resolveTrustProxy } from './trust-proxy';
import { httpPerfMiddleware } from './http-cache';

const STORED =
  'https://ref.supabase.co/storage/v1/object/photos-private/rx/u-1/a.jpg';

function runInterceptor(req: Record<string, unknown>): Promise<unknown> {
  const interceptor = new PrivatePhotoInterceptor();
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
  const next = { handle: () => of({ img: STORED }) } as never;
  return new Promise((resolve, reject) => {
    interceptor
      .intercept(ctx, next)
      .subscribe({ next: resolve, error: reject });
  });
}

describe('audit-frontend-deep: private-photo signing gate', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret-for-signing-only-0123456789';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  const baseReq = {
    method: 'GET',
    path: '/vendors',
    protocol: 'https',
    headers: { host: 'api.example.com' },
  };

  it('bogus Authorization header on a public read does NOT get a signed URL', async () => {
    const out = (await runInterceptor({
      ...baseReq,
      headers: { host: 'api.example.com', authorization: 'Bearer bogus' },
    })) as { img: string };
    expect(out.img).toBe('');
  });

  it('optional-auth user (public read) does NOT get a signed URL', async () => {
    const out = (await runInterceptor({
      ...baseReq,
      headers: { host: 'api.example.com', authorization: 'Bearer valid' },
      user: { id: 'u-1', role: 'customer' },
    })) as { img: string };
    expect(out.img).toBe('');
  });

  it('strict-guarded read still gets the signed URL', async () => {
    const out = (await runInterceptor({
      ...baseReq,
      path: '/orders/mine',
      headers: { host: 'api.example.com', authorization: 'Bearer valid' },
      user: { id: 'u-1', role: 'customer' },
      __dnStrictAuth: true,
    })) as { img: string };
    expect(out.img).toMatch(
      /^https:\/\/api\.example\.com\/uploads\/private\/rx\/u-1\/a\.jpg\?b=photos-private&exp=\d+&sig=[0-9a-f]{64}$/,
    );
  });

  it('spoofed Host / X-Forwarded-Proto never mints a signed URL on that host', async () => {
    for (const headers of [
      {
        host: 'evil.example.com@api.example.com',
        authorization: 'Bearer valid',
      },
      {
        host: 'api.example.com',
        'x-forwarded-proto': 'javascript',
        authorization: 'Bearer valid',
      },
      { host: 'api.example.com/path', authorization: 'Bearer valid' },
    ]) {
      const out = (await runInterceptor({
        ...baseReq,
        path: '/orders/mine',
        headers,
        user: { id: 'u-1', role: 'customer' },
        __dnStrictAuth: true,
      })) as { img: string };
      expect(out.img).toBe('');
    }
  });
});

describe('audit-frontend-deep: ensureBucket privacy verification', () => {
  const OLD = { ...process.env };
  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example-ref.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  });
  afterEach(() => {
    process.env = { ...OLD };
  });

  function svcWithBucketBody(body: Record<string, unknown>) {
    let current = body;
    const fetchFn = jest.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT')
        current = {
          ...current,
          ...(JSON.parse(
            typeof init.body === 'string' ? init.body : '',
          ) as Record<string, unknown>),
        };
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(current),
        text: () => Promise.resolve(JSON.stringify(current)),
      } as Response);
    });
    return new UploadsService(fetchFn as never);
  }

  // Merge resolution (blocker-documents + audit-frontend-deep): a
  // mismatched flag is REPAIRED via bucket-update and the upload only
  // proceeds after the repair succeeds; a failed repair fails closed
  // (502) — never upload into a wrongly-public private bucket.
  it('repairs a private bucket reported public before any upload', async () => {
    const svc = svcWithBucketBody({ id: PRIVATE_PHOTO_BUCKET, public: true });
    await expect(
      svc.ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).resolves.toBeUndefined();
  });

  it('repairs the public bucket reported private', async () => {
    const svc = svcWithBucketBody({ id: PHOTO_BUCKET, public: false });
    await expect(svc.ensureBucket(PHOTO_BUCKET, true)).resolves.toBeUndefined();
  });

  it('accepts a bucket whose reported privacy matches', async () => {
    await expect(
      svcWithBucketBody({
        id: PRIVATE_PHOTO_BUCKET,
        public: false,
      }).ensureBucket(PRIVATE_PHOTO_BUCKET, false),
    ).resolves.toBeUndefined();
    await expect(
      svcWithBucketBody({ id: PHOTO_BUCKET, public: true }).ensureBucket(
        PHOTO_BUCKET,
        true,
      ),
    ).resolves.toBeUndefined();
  });
});

describe('audit-frontend-deep: trust proxy hop cap', () => {
  it('rejects excessive hop counts (trust-all by another name)', () => {
    expect(resolveTrustProxy({ TRUST_PROXY: '999' })).toBe(false);
    expect(resolveTrustProxy({ TRUST_PROXY: '6' })).toBe(false);
    expect(resolveTrustProxy({ TRUST_PROXY: '2' })).toBe(2);
    expect(resolveTrustProxy({ TRUST_PROXY: '1' })).toBe(1);
  });
});

describe('audit-frontend-deep: public cache Vary includes Cookie', () => {
  it('public list response varies on Accept-Encoding, Authorization and Cookie', async () => {
    const mw = httpPerfMiddleware();
    const headers = new Map<string, string>();
    const req: Record<string, unknown> = {
      method: 'GET',
      path: '/vendors',
      url: '/vendors',
      headers: {},
    };
    const res: Record<string, unknown> = {
      statusCode: 200,
      headersSent: false,
      setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v),
      getHeader: (k: string) => headers.get(k.toLowerCase()),
      removeHeader: (k: string) => headers.delete(k.toLowerCase()),
      writeHead: () => res,
      write: () => true,
      end: () => res,
    };
    await new Promise<void>((resolve) => {
      mw(req, res as never, () => {
        (res as { setHeader: (k: string, v: string) => void }).setHeader(
          'Content-Type',
          'application/json',
        );
        (res as { end: (b: string) => void }).end('[]');
        setTimeout(resolve, 20);
      });
    });
    const vary = headers.get('vary') ?? '';
    expect(vary).toContain('Accept-Encoding');
    expect(vary).toContain('Authorization');
    expect(vary).toContain('Cookie');
    expect(headers.get('cache-control')).toContain('public');
  });
});
