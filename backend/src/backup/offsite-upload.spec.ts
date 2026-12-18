// Service-side offsite upload tests (activation fix 2026-12-18).
// Fake fetch only — no network, synthetic destination/credentials.
import { createHash } from 'crypto';
import {
  OffsiteUploader,
  parseOffsiteDestination,
  signS3Request,
} from './offsite-upload';
import type { OffsiteDestination } from './offsite-upload';

const dest: OffsiteDestination = {
  endpoint: 'https://s3.eu-central-003.backblazeb2.com',
  bucket: 'diarb-negm-prod-backup-20261218',
  region: 'eu-central-003',
  accessKeyId: 'synthetic-key-id',
  secretAccessKey: 'synthetic-secret',
  forcePathStyle: true,
};
const plan = {
  action: 'export' as const,
  objectKey: 'diarb-negm/database/backup-manual-x.json.gz.enc',
  sha256SidecarKey: 'diarb-negm/database/backup-manual-x.json.gz.enc.sha256',
  manifestKey: 'diarb-negm/database/backup-manual-x.json.gz.enc.manifest.json',
  verifyAfterPut: true as const,
  deleteLocalAfterExport: false as const,
};
const body = Buffer.from('synthetic-encrypted-backup-bytes');
const bodySha = createHash('sha256').update(body).digest('hex');

type Call = { url: string; method: string; headers: Record<string, string> };

function fakeFetch(
  opts: { failPutStatus?: number; headSize?: number; headSha?: string } = {},
) {
  const calls: Call[] = [];
  const fn = ((url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push({
      url: String(url),
      method,
      headers: init.headers as Record<string, string>,
    });
    if (method === 'PUT' && opts.failPutStatus) {
      return Promise.resolve(
        new Response('err', { status: opts.failPutStatus }),
      );
    }
    if (method === 'HEAD') {
      return Promise.resolve(
        new Response(null, {
          status: 200,
          headers: {
            'content-length': String(opts.headSize ?? body.length),
            'x-amz-meta-sha256': opts.headSha ?? bodySha,
          },
        }),
      );
    }
    return Promise.resolve(new Response('', { status: 200 }));
  }) as typeof fetch;
  return { fn, calls };
}

describe('offsite-upload (service-side exporter)', () => {
  it('PUTs backup+sidecar+manifest path-style, SigV4-signed, HEAD-verifies', async () => {
    const { fn, calls } = fakeFetch();
    const up = new OffsiteUploader(
      dest,
      fn,
      () => new Date('2026-12-18T16:00:00Z'),
    );
    const r = await up.uploadBackup(plan, body, { backupId: 'b1' });
    expect(r).toEqual({
      objectKey: plan.objectKey,
      sizeBytes: body.length,
      sha256: bodySha,
      sidecarKey: plan.sha256SidecarKey,
      manifestKey: plan.manifestKey,
      verified: true,
    });
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'PUT', 'PUT', 'HEAD']);
    expect(calls[0].url).toBe(
      'https://s3.eu-central-003.backblazeb2.com/' +
        'diarb-negm-prod-backup-20261218/' +
        'diarb-negm/database/backup-manual-x.json.gz.enc',
    );
    expect(calls[0].headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=synthetic-key-id\/20261218\/eu-central-003\/s3\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/,
    );
    expect(calls[0].headers['x-amz-meta-sha256']).toBe(bodySha);
    // Secret never rides in any header value.
    for (const c of calls) {
      expect(JSON.stringify(c.headers)).not.toContain('synthetic-secret');
    }
  });

  it('PUT failure throws code-only error, no success claimed', async () => {
    const { fn } = fakeFetch({ failPutStatus: 403 });
    const up = new OffsiteUploader(dest, fn);
    await expect(up.uploadBackup(plan, body, {})).rejects.toThrow(
      'offsite-upload-failed:put-http-403',
    );
  });

  it('HEAD size/sha mismatch fails verification', async () => {
    const a = fakeFetch({ headSize: body.length + 1 });
    await expect(
      new OffsiteUploader(dest, a.fn).uploadBackup(plan, body, {}),
    ).rejects.toThrow('offsite-upload-failed:verify-mismatch');
    const b = fakeFetch({ headSha: '0'.repeat(64) });
    await expect(
      new OffsiteUploader(dest, b.fn).uploadBackup(plan, body, {}),
    ).rejects.toThrow('offsite-upload-failed:verify-mismatch');
  });

  it('empty body refused before any request', async () => {
    const { fn, calls } = fakeFetch();
    await expect(
      new OffsiteUploader(dest, fn).uploadBackup(plan, Buffer.alloc(0), {}),
    ).rejects.toThrow('offsite-upload-invalid:empty-body');
    expect(calls).toHaveLength(0);
  });

  it('destination parsing: https only, no URL credentials, code-only errors', () => {
    const env = {
      BACKUP_OFFSITE_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com/',
      BACKUP_OFFSITE_BUCKET: 'diarb-negm-prod-backup-20261218',
      BACKUP_OFFSITE_REGION: 'eu-central-003',
      BACKUP_OFFSITE_ACCESS_KEY_ID: 'k',
      BACKUP_OFFSITE_SECRET_ACCESS_KEY: 's',
      BACKUP_OFFSITE_FORCE_PATH_STYLE: 'true',
    };
    expect(parseOffsiteDestination(env)).toEqual({
      ...dest,
      accessKeyId: 'k',
      secretAccessKey: 's',
    });
    expect(() =>
      parseOffsiteDestination({
        ...env,
        BACKUP_OFFSITE_ENDPOINT: 'http://s3.example.com',
      }),
    ).toThrow('offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT');
    expect(() =>
      parseOffsiteDestination({
        ...env,
        BACKUP_OFFSITE_ENDPOINT: 'https://user:pass@s3.example.com',
      }),
    ).toThrow('offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT');
    expect(() =>
      parseOffsiteDestination({ ...env, BACKUP_OFFSITE_BUCKET: 'Bad_Bucket' }),
    ).toThrow('offsite-destination-invalid:BACKUP_OFFSITE_BUCKET');
    const missing = { ...env, BACKUP_OFFSITE_SECRET_ACCESS_KEY: '' };
    expect(() => parseOffsiteDestination(missing)).toThrow(
      'offsite-destination-invalid:BACKUP_OFFSITE_SECRET_ACCESS_KEY',
    );
  });

  it('signing is deterministic for a fixed date', () => {
    const args = {
      method: 'PUT',
      url: new URL('https://s3.eu-central-003.backblazeb2.com/b/k.enc'),
      bodyHash: bodySha,
      region: 'eu-central-003',
      accessKeyId: 'k',
      secretAccessKey: 's',
      date: new Date('2026-12-18T16:00:00Z'),
    };
    expect(signS3Request(args)).toEqual(signS3Request(args));
  });
});
