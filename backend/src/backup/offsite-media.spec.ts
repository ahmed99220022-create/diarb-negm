// Launch-gate offsite/media backup tooling — unit tests over
// backend/tools/lib/offsite-media.js (plain CommonJS so the CLI
// runs with bare node; required here like restore-backup.js in
// restore-denormalize.spec.ts). No network: S3 and Supabase are
// fake fetch functions; bucket/offsite stores are in-memory.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { createRequire } from 'module';

type OffsiteConfig = {
  enabled: boolean;
  required?: boolean;
  region?: string;
  prefix?: string;
  forcePathStyle?: boolean;
  bucket?: string;
  [key: string]: unknown;
};
type FetchInit = {
  method?: string;
  headers: Record<string, string>;
  body?: string;
};
type FakeResponse = ReturnType<typeof fakeResponse>;
type FetchFn = (url: string, init?: FetchInit) => Promise<FakeResponse>;
type StoredObject = { body: Buffer; [key: string]: unknown };
type OffsiteStore = {
  putObject: (
    key: string,
    body: Buffer,
    opts?: { contentType?: string; metadata?: Record<string, string> },
  ) => Promise<unknown>;
  getObject: (key: string) => Promise<StoredObject | null>;
  headObject: (key: string) => Promise<unknown>;
  listObjects: (prefix: string) => Promise<string[]>;
};
type MemoryOffsiteStoreT = OffsiteStore & {
  objects: Map<string, StoredObject>;
  putOrder: string[];
};
type BucketStore = {
  listObjects: (bucket: string) => Promise<string[]>;
  getObject: (bucket: string, path: string) => Promise<StoredObject | null>;
  putObject: (
    bucket: string,
    path: string,
    body: Buffer,
    opts?: { upsert?: boolean },
  ) => Promise<unknown>;
};
type ManifestEntry = {
  bucket: string;
  path: string;
  size_bytes: number;
  sha256: string;
};
type Manifest = {
  objects_count: number;
  total_bytes: number;
  by_bucket: Record<string, number>;
  objects: ManifestEntry[];
  manifest_sha256: string;
};
type OffsiteLib = {
  parseOffsiteConfig: (env: Record<string, string>) => OffsiteConfig;
  parseSupabaseStorageConfig: (env: Record<string, string>) => unknown;
  signS3Request: (opts: Record<string, unknown>) => {
    authorization: string;
  };
  S3OffsiteStore: new (
    cfg: OffsiteConfig,
    fetchFn?: FetchFn,
    now?: () => Date,
  ) => OffsiteStore;
  MemoryOffsiteStore: new () => MemoryOffsiteStoreT;
  buildMediaManifest: (entries: ManifestEntry[], now?: Date) => Manifest;
  parseMediaManifest: (raw: string | Buffer | Manifest) => Manifest;
  reconcileMediaManifest: (
    m: Manifest,
    actual: ManifestEntry[],
  ) => {
    ok: boolean;
    missing: string[];
    corrupt: Array<{ object: string; reason: string }>;
    extra: string[];
  };
  MemoryBucketStore: new (
    seed?: Record<string, Record<string, Buffer>>,
  ) => BucketStore;
  SupabaseBucketStore: new (
    cfg: { url: string; key: string },
    fetchFn: FetchFn,
  ) => BucketStore;
  backupBuckets: (opts: {
    source: BucketStore;
    dest: OffsiteStore;
    prefix: string;
    dryRun: boolean;
  }) => Promise<{
    planned_keys: string[];
    objects_count: number;
    manifest_sha256: string;
  }>;
  exportBackupFile: (opts: {
    dest: OffsiteStore;
    prefix: string;
    fileName: string;
    body: Buffer;
    expectedSha256?: string;
    dryRun: boolean;
  }) => Promise<{
    written_keys: string[];
    key: string;
    sidecar_key: string;
  }>;
  restoreBuckets: (opts: {
    source: OffsiteStore;
    target: BucketStore;
    prefix: string;
    dryRun: boolean;
    force?: boolean;
  }) => Promise<{
    planned: string[];
    ok: boolean;
    skipped_identical: string[];
    restored: string[];
    conflicts: Array<{ object: string }>;
    corrupt_source: Array<{ object: string }>;
    missing_source: string[];
    reconciliation: { ok: boolean };
  }>;
  sha256Hex: (body: Buffer) => string;
};
const requireModule = createRequire(__filename);
const lib = requireModule('../../tools/lib/offsite-media.js') as OffsiteLib;
const {
  parseOffsiteConfig,
  parseSupabaseStorageConfig,
  signS3Request,
  S3OffsiteStore,
  MemoryOffsiteStore,
  buildMediaManifest,
  parseMediaManifest,
  reconcileMediaManifest,
  MemoryBucketStore,
  SupabaseBucketStore,
  backupBuckets,
  exportBackupFile,
  restoreBuckets,
  sha256Hex,
} = lib;

const execFileAsync = promisify(execFile);

function fakeResponse({
  status = 200,
  body = '',
  headers = {},
}: {
  status?: number;
  body?: string | Buffer;
  headers?: Record<string, string>;
} = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: () => Promise.resolve(buf.toString('utf8')),
    json: () => Promise.resolve(JSON.parse(buf.toString('utf8')) as unknown),
    arrayBuffer: () =>
      Promise.resolve(
        buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
      ),
  };
}

const ENABLED_ENV = {
  BACKUP_OFFSITE_ENABLED: 'true',
  BACKUP_OFFSITE_ENDPOINT: 'https://s3.example.test',
  BACKUP_OFFSITE_BUCKET: 'diarb-backups',
  BACKUP_OFFSITE_ACCESS_KEY_ID: 'test-access-key',
  BACKUP_OFFSITE_SECRET_ACCESS_KEY: 'test-secret-value',
};

describe('offsite config — env-gated, disabled by default', () => {
  it('empty env = disabled, no validation, no network surface', () => {
    expect(parseOffsiteConfig({})).toEqual({ enabled: false, required: false });
    expect(
      parseOffsiteConfig({ BACKUP_OFFSITE_ENABLED: 'false' }).enabled,
    ).toBe(false);
  });

  it('required=true while disabled fails closed (typo cannot silently disable)', () => {
    expect(() =>
      parseOffsiteConfig({ BACKUP_OFFSITE_REQUIRED: 'true' }),
    ).toThrow(/BACKUP_OFFSITE_REQUIRED=true but BACKUP_OFFSITE_ENABLED/);
  });

  it('enabled but incomplete lists NAMES only, never values', () => {
    let err: Error | null = null;
    try {
      parseOffsiteConfig({
        BACKUP_OFFSITE_ENABLED: 'true',
        BACKUP_OFFSITE_SECRET_ACCESS_KEY: 'super-secret-value-123',
      });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toContain('BACKUP_OFFSITE_ENDPOINT');
    expect(err!.message).toContain('BACKUP_OFFSITE_BUCKET');
    expect(err!.message).toContain('BACKUP_OFFSITE_ACCESS_KEY_ID');
    expect(err!.message).not.toContain('super-secret-value-123');
  });

  it('rejects http endpoints, credential-bearing URLs, bad buckets/prefixes', () => {
    expect(() =>
      parseOffsiteConfig({
        ...ENABLED_ENV,
        BACKUP_OFFSITE_ENDPOINT: 'http://s3.example.test',
      }),
    ).toThrow(/must be https/);
    expect(() =>
      parseOffsiteConfig({
        ...ENABLED_ENV,
        BACKUP_OFFSITE_ENDPOINT: 'https://user:pass@s3.example.test',
      }),
    ).toThrow(/must not contain credentials/);
    expect(() =>
      parseOffsiteConfig({
        ...ENABLED_ENV,
        BACKUP_OFFSITE_BUCKET: 'Bad_Bucket!',
      }),
    ).toThrow(/not a valid S3 bucket name/);
    expect(() =>
      parseOffsiteConfig({
        ...ENABLED_ENV,
        BACKUP_OFFSITE_PREFIX: '../escape',
      }),
    ).toThrow(/not a safe relative path/);
    expect(() =>
      parseOffsiteConfig({ ...ENABLED_ENV, BACKUP_OFFSITE_ENABLED: 'yes' }),
    ).toThrow(/must be "true" or "false"/);
  });

  it('valid config defaults: region us-east-1, prefix diarb-negm, path-style on', () => {
    const cfg = parseOffsiteConfig(ENABLED_ENV);
    expect(cfg).toMatchObject({
      enabled: true,
      required: false,
      region: 'us-east-1',
      prefix: 'diarb-negm',
      forcePathStyle: true,
      bucket: 'diarb-backups',
    });
    // http localhost is allowed for a local MinIO-style test rig
    // in local dev/test only (adv3 P2-5: never in production-like).
    expect(
      parseOffsiteConfig({
        ...ENABLED_ENV,
        NODE_ENV: 'test',
        BACKUP_OFFSITE_ENDPOINT: 'http://127.0.0.1:9000',
      }).enabled,
    ).toBe(true);
    expect(() =>
      parseOffsiteConfig({
        ...ENABLED_ENV,
        NODE_ENV: 'production',
        BACKUP_OFFSITE_ENDPOINT: 'http://127.0.0.1:9000',
      }),
    ).toThrow(/https/);
  });

  it('S3 store refuses construction from a disabled config', () => {
    expect(() => new S3OffsiteStore({ enabled: false })).toThrow(
      /BACKUP_OFFSITE_ENABLED=true/,
    );
  });

  it('Supabase config errors name vars only', () => {
    expect(() =>
      parseSupabaseStorageConfig({ SUPABASE_SERVICE_ROLE_KEY: 'k-secret' }),
    ).toThrow(/SUPABASE_URL/);
    try {
      parseSupabaseStorageConfig({ SUPABASE_SERVICE_ROLE_KEY: 'k-secret' });
    } catch (e) {
      expect((e as Error).message).not.toContain('k-secret');
    }
  });
});

describe('S3-compatible store — SigV4 over injected fetch', () => {
  it('signs PUT with payload hash; secret never appears in headers or URL', async () => {
    const calls: Array<{ url: string; init: FetchInit }> = [];
    const fetchFn = (url: string, init: FetchInit) => {
      calls.push({ url, init });
      return Promise.resolve(fakeResponse({ status: 200 }));
    };
    const store = new S3OffsiteStore(
      parseOffsiteConfig(ENABLED_ENV),
      fetchFn,
      () => new Date('2026-12-13T00:00:00Z'),
    );
    const body = Buffer.from('hello offsite');
    await store.putObject('diarb-negm/run1/media/photos/a b.jpg', body, {
      contentType: 'image/jpeg',
      metadata: { sha256: sha256Hex(body) },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://s3.example.test/diarb-backups/diarb-negm/run1/media/photos/a%20b.jpg',
    );
    const h = calls[0].init.headers;
    expect(h['x-amz-content-sha256']).toBe(sha256Hex(body));
    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-access-key\/20261213\/us-east-1\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/,
    );
    expect(JSON.stringify(calls[0])).not.toContain('test-secret-value');
  });

  it('virtual-hosted style when force-path-style=false', async () => {
    const calls: Array<{ url: string; init: FetchInit }> = [];
    const store = new S3OffsiteStore(
      parseOffsiteConfig({
        ...ENABLED_ENV,
        BACKUP_OFFSITE_FORCE_PATH_STYLE: 'false',
      }),
      (url: string, init: FetchInit) => {
        calls.push({ url, init });
        return Promise.resolve(fakeResponse());
      },
    );
    await store.headObject('x/y.json');
    expect(calls[0].url).toBe('https://diarb-backups.s3.example.test/x/y.json');
  });

  it('get 404 = null; error surfaces S3 code, not credentials', async () => {
    const notFound = new S3OffsiteStore(parseOffsiteConfig(ENABLED_ENV), () =>
      Promise.resolve(
        fakeResponse({
          status: 404,
          body: '<Error><Code>NoSuchKey</Code></Error>',
        }),
      ),
    );
    await expect(notFound.getObject('a/b')).resolves.toBeNull();
    const denied = new S3OffsiteStore(parseOffsiteConfig(ENABLED_ENV), () =>
      Promise.resolve(
        fakeResponse({
          status: 403,
          body: '<Error><Code>AccessDenied</Code></Error>',
        }),
      ),
    );
    await expect(denied.getObject('a/b')).rejects.toThrow(
      /HTTP 403 \(AccessDenied\)/,
    );
  });

  it('list paginates with continuation tokens and unescapes keys', async () => {
    const pages = [
      '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok2</NextContinuationToken>' +
        '<Contents><Key>p/a&amp;b.jpg</Key></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated>' +
        '<Contents><Key>p/c.jpg</Key></Contents></ListBucketResult>',
    ];
    const urls: string[] = [];
    const store = new S3OffsiteStore(
      parseOffsiteConfig(ENABLED_ENV),
      (url: string) => {
        urls.push(url);
        return Promise.resolve(fakeResponse({ body: pages[urls.length - 1] }));
      },
    );
    await expect(store.listObjects('p')).resolves.toEqual([
      'p/a&b.jpg',
      'p/c.jpg',
    ]);
    expect(urls[1]).toContain('continuation-token=tok2');
  });

  it('signing is deterministic for fixed inputs', () => {
    const opts = {
      method: 'GET',
      url: new URL('https://s3.example.test/b/k?list-type=2&prefix=p'),
      headers: {},
      bodyHash: sha256Hex(Buffer.alloc(0)),
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      date: new Date('2026-12-13T01:02:03Z'),
    };
    expect(signS3Request(opts).authorization).toBe(
      signS3Request(opts).authorization,
    );
    expect(
      signS3Request({ ...opts, bodyHash: sha256Hex(Buffer.from('x')) })
        .authorization,
    ).not.toBe(signS3Request(opts).authorization);
  });
});

describe('media manifest — per-object path/size/sha256', () => {
  const entries = [
    {
      bucket: 'photos',
      path: 'product/u1/a.jpg',
      size_bytes: 3,
      sha256: sha256Hex(Buffer.from('aaa')),
    },
    {
      bucket: 'photos-private',
      path: 'receipt/u1/r.jpg',
      size_bytes: 3,
      sha256: sha256Hex(Buffer.from('bbb')),
    },
  ];

  it('builds sorted manifest with counts, totals, digest; round-trips', () => {
    const m = buildMediaManifest(
      [...entries].reverse(),
      new Date('2026-12-13T00:00:00Z'),
    );
    expect(m.objects_count).toBe(2);
    expect(m.total_bytes).toBe(6);
    expect(m.by_bucket).toEqual({ photos: 1, 'photos-private': 1 });
    // Lexicographic by "bucket/path": 'photos-private/...' sorts
    // before 'photos/...' ('-' < '/') — deterministic either way.
    expect(m.objects[0].bucket).toBe('photos-private');
    expect(parseMediaManifest(JSON.stringify(m))).toEqual(m);
  });

  it('tampering with any object size/hash breaks the digest check', () => {
    const m = buildMediaManifest(entries);
    const tampered = JSON.parse(JSON.stringify(m)) as Manifest;
    tampered.objects[0].size_bytes = 999;
    expect(() => parseMediaManifest(tampered)).toThrow(
      /total_bytes|manifest_sha256/,
    );
    const tampered2 = JSON.parse(JSON.stringify(m)) as Manifest;
    tampered2.objects[0].sha256 = sha256Hex(Buffer.from('evil'));
    expect(() => parseMediaManifest(tampered2)).toThrow(
      /manifest_sha256 mismatch/,
    );
  });

  it('rejects duplicates, traversal paths, malformed hashes', () => {
    expect(() => buildMediaManifest([entries[0], entries[0]])).toThrow(
      /duplicate media object/,
    );
    expect(() =>
      buildMediaManifest([{ ...entries[0], path: '../escape.jpg' }]),
    ).toThrow(/not a safe relative path/);
    expect(() =>
      buildMediaManifest([{ ...entries[0], sha256: 'xyz' }]),
    ).toThrow(/sha256 missing or malformed/);
  });

  it('reconcile NAMES missing, corrupt (size + sha), and extra objects', () => {
    const m = buildMediaManifest([
      ...entries,
      {
        bucket: 'photos',
        path: 'vendor/u2/logo.png',
        size_bytes: 4,
        sha256: sha256Hex(Buffer.from('logo')),
      },
    ]);
    const rec = reconcileMediaManifest(m, [
      // a.jpg present but same-size different bytes
      {
        bucket: 'photos',
        path: 'product/u1/a.jpg',
        size_bytes: 3,
        sha256: sha256Hex(Buffer.from('zzz')),
      },
      // receipt present but truncated
      {
        bucket: 'photos-private',
        path: 'receipt/u1/r.jpg',
        size_bytes: 1,
        sha256: sha256Hex(Buffer.from('b')),
      },
      // logo.png missing; one extra object present
      {
        bucket: 'photos',
        path: 'product/u9/extra.jpg',
        size_bytes: 2,
        sha256: sha256Hex(Buffer.from('ex')),
      },
    ]);
    expect(rec.ok).toBe(false);
    expect(rec.missing).toEqual(['photos/vendor/u2/logo.png']);
    expect(rec.corrupt.map((c) => [c.object, c.reason])).toEqual([
      ['photos-private/receipt/u1/r.jpg', 'size-mismatch'],
      ['photos/product/u1/a.jpg', 'sha256-mismatch'],
    ]);
    expect(rec.extra).toEqual(['photos/product/u9/extra.jpg']);
    // Extra alone does not fail reconciliation.
    const clean = reconcileMediaManifest(m, [
      ...m.objects,
      {
        bucket: 'photos',
        path: 'product/u9/extra.jpg',
        size_bytes: 2,
        sha256: sha256Hex(Buffer.from('ex')),
      },
    ]);
    expect(clean.ok).toBe(true);
    expect(clean.extra).toHaveLength(1);
  });
});

describe('bucket backup / restore — memory stores', () => {
  const seed = () =>
    new MemoryBucketStore({
      photos: {
        'product/u1/a.jpg': Buffer.from('aaa'),
        'vendor/u2/logo.png': Buffer.from('logo'),
      },
      'photos-private': { 'receipt/u1/r.jpg': Buffer.from('receipt') },
    });

  it('dry-run backup writes nothing; execute writes manifest LAST', async () => {
    const dest = new MemoryOffsiteStore();
    const dry = await backupBuckets({
      source: seed(),
      dest,
      prefix: 'run1',
      dryRun: true,
    });
    expect(dry.planned_keys).toHaveLength(4);
    expect(dest.objects.size).toBe(0);
    const done = await backupBuckets({
      source: seed(),
      dest,
      prefix: 'run1',
      dryRun: false,
    });
    expect(done.objects_count).toBe(3);
    expect(dest.putOrder[dest.putOrder.length - 1]).toBe(
      'run1/media-manifest.json',
    );
    const stored = await dest.getObject('run1/media-manifest.json');
    expect(parseMediaManifest(stored!.body).manifest_sha256).toBe(
      done.manifest_sha256,
    );
  });

  it('restore: identical skipped, missing restored, differing needs force', async () => {
    const dest = new MemoryOffsiteStore();
    await backupBuckets({
      source: seed(),
      dest,
      prefix: 'run1',
      dryRun: false,
    });
    const target = new MemoryBucketStore({
      photos: {
        'product/u1/a.jpg': Buffer.from('aaa'),
        'vendor/u2/logo.png': Buffer.from('XXXX'),
      },
    });
    const dry = await restoreBuckets({
      source: dest,
      target,
      prefix: 'run1',
      dryRun: true,
      force: true,
    });
    expect(dry.planned.sort()).toEqual([
      'photos-private/receipt/u1/r.jpg',
      'photos/vendor/u2/logo.png',
    ]);
    expect(
      await target.getObject('photos-private', 'receipt/u1/r.jpg'),
    ).toBeNull();

    const noForce = await restoreBuckets({
      source: dest,
      target,
      prefix: 'run1',
      dryRun: false,
    });
    expect(noForce.ok).toBe(false);
    expect(noForce.skipped_identical).toEqual(['photos/product/u1/a.jpg']);
    expect(noForce.restored).toEqual(['photos-private/receipt/u1/r.jpg']);
    expect(noForce.conflicts.map((c) => c.object)).toEqual([
      'photos/vendor/u2/logo.png',
    ]);
    // Corrupt target object untouched without force.
    expect(
      (await target.getObject('photos', 'vendor/u2/logo.png'))!.body.toString(),
    ).toBe('XXXX');

    const forced = await restoreBuckets({
      source: dest,
      target,
      prefix: 'run1',
      dryRun: false,
      force: true,
    });
    expect(forced.ok).toBe(true);
    expect(forced.reconciliation.ok).toBe(true);
    expect(
      (await target.getObject('photos', 'vendor/u2/logo.png'))!.body.toString(),
    ).toBe('logo');
  });

  it('corrupt or missing OFFSITE objects are named and never written', async () => {
    const dest = new MemoryOffsiteStore();
    await backupBuckets({
      source: seed(),
      dest,
      prefix: 'run1',
      dryRun: false,
    });
    // Damage the export itself: corrupt one object, delete another.
    const key = 'run1/media/photos/product/u1/a.jpg';
    dest.objects.get(key)!.body = Buffer.from('zzz');
    dest.objects.delete('run1/media/photos/vendor/u2/logo.png');
    const target = new MemoryBucketStore();
    const res = await restoreBuckets({
      source: dest,
      target,
      prefix: 'run1',
      dryRun: false,
      force: true,
    });
    expect(res.ok).toBe(false);
    expect(res.corrupt_source.map((c) => c.object)).toEqual([
      'photos/product/u1/a.jpg',
    ]);
    expect(res.missing_source).toEqual(['photos/vendor/u2/logo.png']);
    expect(await target.getObject('photos', 'product/u1/a.jpg')).toBeNull();
    expect(res.restored).toEqual(['photos-private/receipt/u1/r.jpg']);
  });

  it('restore refuses a prefix with no manifest (incomplete export)', async () => {
    await expect(
      restoreBuckets({
        source: new MemoryOffsiteStore(),
        target: new MemoryBucketStore(),
        prefix: 'nope',
        dryRun: true,
      }),
    ).rejects.toThrow(/no media manifest/);
  });

  it('export-db verifies expected sha before writing, sidecar after', async () => {
    const dest = new MemoryOffsiteStore();
    const body = Buffer.from('gzip-bytes');
    await expect(
      exportBackupFile({
        dest,
        prefix: 'run1',
        fileName: 'b.json.gz',
        body,
        expectedSha256: sha256Hex(Buffer.from('other')),
        dryRun: false,
      }),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(dest.objects.size).toBe(0);
    const dry = await exportBackupFile({
      dest,
      prefix: 'run1',
      fileName: 'b.json.gz',
      body,
      dryRun: true,
    });
    expect(dry.written_keys).toEqual([]);
    const done = await exportBackupFile({
      dest,
      prefix: 'run1',
      fileName: 'b.json.gz',
      body,
      expectedSha256: sha256Hex(body),
      dryRun: false,
    });
    expect(done.key).toBe('run1/database/b.json.gz');
    const sidecar = await dest.getObject(done.sidecar_key);
    expect(sidecar!.body.toString()).toBe(`${sha256Hex(body)}  b.json.gz\n`);
  });
});

describe('Supabase bucket store — fake Storage REST', () => {
  it('lists recursively with pagination, gets and puts with service headers', async () => {
    const calls: Array<{ url: string; init: FetchInit }> = [];
    const fetchFn = (url: string, init: FetchInit = { headers: {} }) => {
      calls.push({ url, init });
      if (url.includes('/object/list/photos')) {
        const { prefix, offset } = JSON.parse(init.body ?? '{}') as {
          prefix: string;
          offset: number;
        };
        if (prefix === '' && offset === 0) {
          return Promise.resolve(
            fakeResponse({
              body: JSON.stringify([
                { name: 'product', id: null },
                ...Array.from({ length: 999 }, (_, i) => ({
                  name: `f${i}.jpg`,
                  id: `id${i}`,
                })),
              ]),
            }),
          );
        }
        if (prefix === '' && offset === 1000) {
          return Promise.resolve(
            fakeResponse({
              body: JSON.stringify([{ name: 'last.jpg', id: 'id-last' }]),
            }),
          );
        }
        if (prefix === 'product/') {
          return Promise.resolve(
            fakeResponse({
              body: JSON.stringify([{ name: 'a.jpg', id: 'id-a' }]),
            }),
          );
        }
      }
      if (url.endsWith('/object/photos/product/a.jpg') && !init.method) {
        return Promise.resolve(
          fakeResponse({
            body: Buffer.from('aaa'),
            headers: { 'content-type': 'image/jpeg' },
          }),
        );
      }
      if (url.endsWith('/object/photos/new.jpg') && init.method === 'POST') {
        return Promise.resolve(fakeResponse({ body: '{}' }));
      }
      return Promise.resolve(fakeResponse({ status: 404, body: '{}' }));
    };
    const store = new SupabaseBucketStore(
      { url: 'https://example-ref.supabase.co', key: 'svc-key' },
      fetchFn,
    );
    const paths = await store.listObjects('photos');
    expect(paths).toHaveLength(1001);
    expect(paths).toContain('product/a.jpg');
    expect(paths).toContain('last.jpg');
    const got = await store.getObject('photos', 'product/a.jpg');
    expect(got!.body.toString()).toBe('aaa');
    expect(await store.getObject('photos', 'missing.jpg')).toBeNull();
    await store.putObject('photos', 'new.jpg', Buffer.from('n'), {
      upsert: true,
    });
    const put = calls.find((c) => c.url.endsWith('/object/photos/new.jpg'));
    expect(put!.init.headers['x-upsert']).toBe('true');
    expect(put!.init.headers.Authorization).toBe('Bearer svc-key');
    // Key travels only in headers, never in a URL.
    expect(calls.every((c) => !c.url.includes('svc-key'))).toBe(true);
  });
});

describe('CLI synthetic-test (dry-run + damage + repair, temp dirs)', () => {
  it('exits 0 with every step ok', async () => {
    // Under __dirname, not os.tmpdir(): the shared VM /tmp tmpfs
    // can be full from other workers (observed 2026-12-13).
    const tmp = fs.mkdtempSync(path.join(__dirname, '.offsite-spec-'));
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          path.join(__dirname, '..', '..', 'tools', 'media-backup.js'),
          'synthetic-test',
        ],
        { env: { ...process.env, TMPDIR: tmp }, timeout: 60_000 },
      );
      const report = JSON.parse(stdout) as {
        synthetic_test: string;
        steps: Array<{ ok: boolean }>;
      };
      expect(report.synthetic_test).toBe('ok');
      expect(report.steps.every((s) => s.ok)).toBe(true);
      expect(report.steps.length).toBeGreaterThanOrEqual(10);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 90_000);

  it('S3 destination via CLI is refused while disabled (exit 2)', async () => {
    const env = { ...process.env };
    delete env.BACKUP_OFFSITE_ENABLED;
    await expect(
      execFileAsync(
        process.execPath,
        [
          path.join(__dirname, '..', '..', 'tools', 'media-backup.js'),
          'export-db',
          '--file',
          __filename,
          '--dest',
          's3',
          '--prefix',
          'x',
        ],
        { env, timeout: 30_000 },
      ),
    ).rejects.toMatchObject({ code: 2 });
  }, 60_000);
});
