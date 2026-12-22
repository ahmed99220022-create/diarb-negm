// Service-side offsite upload for ready encrypted DB backups
// (activation fix, 2026-12-18). Before this module the service only
// PLANNED the export (backup.offsite_planned audit) and the actual
// upload lived in the operator CLI — so enabling BACKUP_OFFSITE_*
// in production could never put an object in the bucket, which is
// exactly what the first activation attempt proved (bucket stayed
// at 0 files). This module performs the real S3 PUT the plan
// describes: backup object + .sha256 sidecar + manifest, then a
// HEAD verify (size + sha256 metadata) before claiming success.
//
// Safety posture mirrors tools/lib/offsite-media.js (same SigV4
// signing, path-style support for Backblaze B2): https endpoint
// only (http allowed solely for loopback test doubles), no
// credentials in the endpoint URL, bucket/region/key validation,
// error CODES only — secret values never appear in errors, logs,
// audit details or return values. Fetch is injected for tests.
import { createHash, createHmac } from 'crypto';
import type { OffsiteExportPlan } from './backup-automation';
import { parseEnvBool } from '../env-bool';
import { isLocalDevEnv, isProductionLike } from '../prod-env';
import {
  fetchPinnedPublicUrl,
  isLoopbackHostLiteral,
  isPublicHostLiteral,
  SsrfBlockedError,
  type DnsLookupFn,
} from '../ssrf-guard';

export interface OffsiteDestination {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface OffsiteUploadResult {
  objectKey: string;
  sizeBytes: number;
  sha256: string;
  sidecarKey: string;
  manifestKey: string;
  verified: true;
}

type FetchFn = typeof fetch;

const sha256Hex = (b: Buffer): string =>
  createHash('sha256').update(b).digest('hex');
const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac('sha256', key).update(data).digest();

/** Parse the destination from env. Throws a code-only Error
 *  ('offsite-destination-invalid:<var-name>') — never a value. */
export function parseOffsiteDestination(
  env: NodeJS.ProcessEnv = process.env,
): OffsiteDestination {
  const need = (name: string): string => {
    const v = (env[name] ?? '').trim();
    if (!v) throw new Error(`offsite-destination-invalid:${name}`);
    return v;
  };
  const endpointRaw = need('BACKUP_OFFSITE_ENDPOINT').replace(/\/+$/, '');
  let endpoint: URL;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    throw new Error('offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT');
  }
  const loopback =
    endpoint.hostname === '127.0.0.1' ||
    endpoint.hostname === 'localhost' ||
    endpoint.hostname === '::1';
  // Adv3 P2-5: loopback http is a local dev/test double only. In
  // production-like envs the endpoint must be a public https
  // origin (no path/query/credentials, no internal host) — a
  // dev-copied value must never receive the backup + SigV4
  // signatures + retention DELETEs.
  const prod = isProductionLike(env);
  if (
    (endpoint.protocol !== 'https:' &&
      !(loopback && endpoint.protocol === 'http:' && isLocalDevEnv(env))) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (prod &&
      (!isPublicHostLiteral(endpoint.hostname) ||
        (endpoint.pathname !== '/' && endpoint.pathname !== '')))
  ) {
    throw new Error('offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT');
  }
  const bucket = need('BACKUP_OFFSITE_BUCKET');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error('offsite-destination-invalid:BACKUP_OFFSITE_BUCKET');
  }
  const region = need('BACKUP_OFFSITE_REGION');
  if (!/^[a-z0-9-]+$/i.test(region)) {
    throw new Error('offsite-destination-invalid:BACKUP_OFFSITE_REGION');
  }
  return {
    endpoint: endpointRaw,
    bucket,
    region,
    accessKeyId: need('BACKUP_OFFSITE_ACCESS_KEY_ID'),
    secretAccessKey: need('BACKUP_OFFSITE_SECRET_ACCESS_KEY'),
    forcePathStyle: (() => {
      const parsed = parseEnvBool(env.BACKUP_OFFSITE_FORCE_PATH_STYLE);
      if (parsed.state === 'invalid')
        throw new Error(
          'offsite-destination-invalid:BACKUP_OFFSITE_FORCE_PATH_STYLE',
        );
      return parsed.state === 'value' ? parsed.value : true;
    })(),
  };
}

function encodeKeyPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

function assertSafeKey(key: string): void {
  if (
    !key ||
    key.startsWith('/') ||
    key.includes('\\') ||
    key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..') ||
    [...key].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  ) {
    throw new Error('offsite-upload-invalid:object-key');
  }
}

/** AWS SigV4 signing, same construction as the operator CLI lib. */
export function signS3Request(opts: {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  bodyHash: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  date?: Date;
}): Record<string, string> {
  const date = opts.date ?? new Date();
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const all: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(opts.headers ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        String(v).trim(),
      ]),
    ),
    host: opts.url.host,
    'x-amz-content-sha256': opts.bodyHash,
    'x-amz-date': amzDate,
  };
  const signedNames = Object.keys(all).sort();
  const canonicalHeaders = signedNames.map((n) => `${n}:${all[n]}\n`).join('');
  const canonicalQuery = [...opts.url.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const canonicalRequest = [
    opts.method.toUpperCase(),
    opts.url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedNames.join(';'),
    opts.bodyHash,
  ].join('\n');
  const scope = `${dateStamp}/${opts.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');
  const kSigning = hmac(
    hmac(
      hmac(hmac(`AWS4${opts.secretAccessKey}`, dateStamp), opts.region),
      's3',
    ),
    'aws4_request',
  );
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign)
    .digest('hex');
  return {
    ...all,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedNames.join(';')}, Signature=${signature}`,
  };
}

interface RawResponse {
  status: number;
  ok: boolean;
  header(name: string): string | null;
  text: string;
}

export class OffsiteUploader {
  constructor(
    private readonly dest: OffsiteDestination,
    private readonly fetchFn: FetchFn = fetch,
    private readonly now: () => Date = () => new Date(),
    /** Test seam for the pinned path's DNS (rebinding negatives);
     *  production construction passes none. */
    private readonly pinnedOpts: { lookupFn?: DnsLookupFn } = {},
  ) {}

  private urlFor(key: string): URL {
    assertSafeKey(key);
    if (this.dest.forcePathStyle) {
      return new URL(
        `${this.dest.endpoint}/${this.dest.bucket}/${encodeKeyPath(key)}`,
      );
    }
    const base = new URL(this.dest.endpoint);
    return new URL(
      `${base.protocol}//${this.dest.bucket}.${base.host}/${encodeKeyPath(key)}`,
    );
  }

  /** Sec-adv4 P2-2: EVERY real request goes through
   *  fetchPinnedPublicUrl on the ACTUAL request URL — resolve
   *  once, every answer public, connect to that pinned IP,
   *  redirects never followed, default port only. The old shape
   *  resolved the endpoint host once per instance (dnsChecked)
   *  then let fetch re-resolve (TOCTOU rebinding window), and
   *  with virtual-host style the real host (bucket.endpoint) was
   *  never DNS-checked at all — signed PUT/DELETE requests could
   *  land on an internal address. Loopback stays reachable only
   *  for an explicitly local target in a local-dev env (the
   *  loopback test double parseOffsiteDestination allows).
   *  Injected fetch (tests) keeps the old seam untouched. */
  private async transport(
    method: string,
    url: URL,
    signedHeaders: Record<string, string>,
    body: Buffer | null,
    errLabel: string,
    maxBytes: number,
  ): Promise<RawResponse> {
    if (this.fetchFn !== fetch) {
      let res: Response;
      try {
        res = await this.fetchFn(url.toString(), {
          method,
          headers: signedHeaders,
          body: body ? new Uint8Array(body) : undefined,
          signal: AbortSignal.timeout(120_000),
          redirect: 'error',
        });
      } catch {
        throw new Error(`offsite-upload-failed:${errLabel}-network`);
      }
      return {
        ok: res.ok,
        status: res.status,
        header: (name) => res.headers.get(name),
        text: await res.text().catch(() => ''),
      };
    }
    try {
      const res = await fetchPinnedPublicUrl(url.toString(), {
        method,
        headers: signedHeaders,
        body: body ?? undefined,
        timeoutMs: 120_000,
        maxBytes,
        allowLoopback: isLocalDevEnv() && isLoopbackHostLiteral(url.hostname),
        lookupFn: this.pinnedOpts.lookupFn,
      });
      return {
        ok: res.ok,
        status: res.status,
        header: (name) => {
          const v = res.headers[name.toLowerCase()];
          return Array.isArray(v) ? v.join(', ') : (v ?? null);
        },
        text: res.body.toString('utf8'),
      };
    } catch (e) {
      if (e instanceof SsrfBlockedError)
        throw new Error('offsite-destination-invalid:BACKUP_OFFSITE_ENDPOINT');
      throw new Error(`offsite-upload-failed:${errLabel}-network`);
    }
  }

  /** Adv4 P2-7 signing seam: sign once, then the sec-adv4
   *  pinned transport above (default port only, loopback only
   *  for an explicit local target in local dev, lookupFn seam). */
  private async rawRequest(
    method: string,
    url: URL,
    body: Buffer | null,
    headers: Record<string, string>,
    bodyHash: string,
    errLabel: string,
    maxBytes: number,
  ): Promise<RawResponse> {
    const signed = signS3Request({
      method,
      url,
      headers,
      bodyHash,
      region: this.dest.region,
      accessKeyId: this.dest.accessKeyId,
      secretAccessKey: this.dest.secretAccessKey,
      date: this.now(),
    });
    delete signed.host; // transport sets Host itself
    return this.transport(method, url, signed, body, errLabel, maxBytes);
  }

  private async request(
    method: string,
    key: string,
    body: Buffer | null,
    headers: Record<string, string> = {},
  ): Promise<RawResponse> {
    const url = this.urlFor(key);
    let res: RawResponse;
    try {
      res = await this.rawRequest(
        method,
        url,
        body,
        headers,
        sha256Hex(body ?? Buffer.alloc(0)),
        method.toLowerCase(),
        1024 * 1024,
      );
    } catch (e) {
      if (
        e instanceof Error &&
        e.message.startsWith('offsite-destination-invalid:')
      )
        throw e;
      throw new Error(`offsite-upload-failed:${method.toLowerCase()}-network`);
    }
    if (!res.ok) {
      // Status only, never the body (may echo keys).
      throw new Error(
        `offsite-upload-failed:${method.toLowerCase()}-http-${res.status}`,
      );
    }
    return res;
  }

  /** Streaming PUT of the backup object (adv4 P2-10): pinned
   *  transport writes source chunks as they arrive; bytes are
   *  re-counted/re-hashed in flight and a mismatch throws (the
   *  caller deletes the partial object). Injected fetch
   *  collects — test doubles only. */
  private async requestStreamPut(
    key: string,
    source: () => AsyncIterable<Buffer>,
    sizeBytes: number,
    sha256: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const url = this.urlFor(key);
    let seen = 0;
    const hash = createHash('sha256');
    const tracked = async function* (): AsyncGenerator<Buffer> {
      for await (const buf of source()) {
        seen += buf.length;
        hash.update(buf);
        yield buf;
      }
    };
    let res: RawResponse;
    try {
      if (this.fetchFn !== fetch) {
        const parts: Buffer[] = [];
        for await (const buf of tracked()) parts.push(buf);
        res = await this.rawRequest(
          'PUT',
          url,
          Buffer.concat(parts),
          headers,
          sha256,
          'put',
          1024 * 1024,
        );
      } else {
        const signed = signS3Request({
          method: 'PUT',
          url,
          headers,
          bodyHash: sha256,
          region: this.dest.region,
          accessKeyId: this.dest.accessKeyId,
          secretAccessKey: this.dest.secretAccessKey,
          date: this.now(),
        });
        delete signed.host;
        const r = await fetchPinnedPublicUrl(url.toString(), {
          method: 'PUT',
          bodyStream: tracked(),
          contentLength: sizeBytes,
          headers: signed,
          // Inactivity timeout: a large upload may run longer
          // in total, a stalled socket may not.
          timeoutMs: 120_000,
          maxBytes: 1024 * 1024,
          allowLoopback:
            isLocalDevEnv() && isLoopbackHostLiteral(url.hostname),
          lookupFn: this.pinnedOpts.lookupFn,
        });
        res = {
          status: r.status,
          ok: r.ok,
          header: (n) => {
            const v = r.headers[n.toLowerCase()];
            return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
          },
          text: r.body.toString('utf8'),
        };
      }
    } catch {
      throw new Error('offsite-upload-failed:put-network');
    }
    if (!res.ok) {
      throw new Error(`offsite-upload-failed:put-http-${res.status}`);
    }
    if (seen !== sizeBytes || hash.digest('hex') !== sha256) {
      throw new Error('offsite-upload-invalid:assembled-mismatch');
    }
  }

  /** DELETE one object (retention + partial-upload rollback). */
  async deleteObject(key: string): Promise<void> {
    await this.request('DELETE', key, null);
  }

  /** Adv8-backup P2-1: HEAD existence check. S3 DELETE of a
   *  missing key succeeds silently, so a delete derived from a
   *  changed prefix could claim 'deleted' while the real copy
   *  survives. Callers verify presence before and absence
   *  after; only 404 means absent — any other failure throws
   *  (unknown is never reported as absent). */
  async headObjectExists(key: string): Promise<boolean> {
    try {
      await this.request('HEAD', key, null);
      return true;
    } catch (e) {
      if (
        e instanceof Error &&
        e.message === 'offsite-upload-failed:head-http-404'
      )
        return false;
      throw e;
    }
  }

  /** List keys under a prefix (S3 ListObjectsV2, paginated). */
  async listKeys(prefix: string, maxPages = 100): Promise<string[]> {
    const keys: string[] = [];
    let token: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const url = this.dest.forcePathStyle
        ? new URL(`${this.dest.endpoint}/${this.dest.bucket}`)
        : new URL(
            `${new URL(this.dest.endpoint).protocol}//${this.dest.bucket}.${new URL(this.dest.endpoint).host}`,
          );
      url.searchParams.set('list-type', '2');
      url.searchParams.set('prefix', prefix);
      if (token) url.searchParams.set('continuation-token', token);
      let res: RawResponse;
      try {
        res = await this.rawRequest(
          'GET',
          url,
          null,
          {},
          sha256Hex(Buffer.alloc(0)),
          'list',
          16 * 1024 * 1024,
        );
      } catch (e) {
        if (
          e instanceof Error &&
          e.message.startsWith('offsite-destination-invalid:')
        )
          throw e;
        throw new Error('offsite-upload-failed:list-network');
      }
      if (!res.ok) {
        throw new Error(`offsite-upload-failed:list-http-${res.status}`);
      }
      const xml = res.text;
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g))
        keys.push(
          m[1]
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&amp;/g, '&'),
        );
      const next =
        /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
      if (!next) {
        token = null;
        break;
      }
      token = next[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
    }
    // Adv3 P2-10: a truncated listing must never drive retention
    // (it would plan deletions on a partial picture). Explicit
    // failure; retention retries on the next export.
    if (token) throw new Error('offsite-upload-failed:list-truncated');
    return keys;
  }

  /** PUT the encrypted backup + sidecar + manifest, then
   *  HEAD-verify size and sha256 metadata. Any failure rolls
   *  back every object already PUT (best-effort DELETE, reverse
   *  order) so a partial upload leaves no orphans; the original
   *  code-only error is rethrown and success is never claimed.
   *  Adv4 P2-10: the backup body STREAMS from source() — the
   *  caller verifies size/sha256 first, SigV4 signs the known
   *  hash, the pinned transport writes chunks as they arrive,
   *  and memory stays O(chunk) at any backup size. Bytes are
   *  re-counted/re-hashed while streaming; a source that
   *  changed since verification fails and rolls back. The
   *  injected-fetch test path collects the stream (test
   *  doubles are small). */
  async uploadBackupStream(
    plan: Extract<OffsiteExportPlan, { action: 'export' }>,
    source: () => AsyncIterable<Buffer>,
    sizeBytes: number,
    sha256: string,
    manifest: Record<string, unknown>,
  ): Promise<OffsiteUploadResult> {
    if (!sizeBytes || sizeBytes <= 0) {
      throw new Error('offsite-upload-invalid:empty-body');
    }
    const putKeys: string[] = [];
    try {
      await this.requestStreamPut(plan.objectKey, source, sizeBytes, sha256, {
        'content-type': 'application/octet-stream',
        'x-amz-meta-sha256': sha256,
      });
      putKeys.push(plan.objectKey);
      const sidecar = Buffer.from(`${sha256}  ${plan.objectKey}\n`, 'utf8');
      await this.request('PUT', plan.sha256SidecarKey, sidecar, {
        'content-type': 'text/plain',
      });
      putKeys.push(plan.sha256SidecarKey);
      const manifestBody = Buffer.from(
        JSON.stringify({ ...manifest, objectKey: plan.objectKey, sha256 }),
        'utf8',
      );
      await this.request('PUT', plan.manifestKey, manifestBody, {
        'content-type': 'application/json',
      });
      putKeys.push(plan.manifestKey);
      const head = await this.request('HEAD', plan.objectKey, null);
      const headSize = Number(head.header('content-length') ?? NaN);
      const headSha = head.header('x-amz-meta-sha256');
      if (headSize !== sizeBytes || headSha !== sha256) {
        throw new Error('offsite-upload-failed:verify-mismatch');
      }
    } catch (e) {
      for (const key of [...putKeys].reverse()) {
        await this.deleteObject(key).catch(() => undefined);
      }
      throw e;
    }
    return {
      objectKey: plan.objectKey,
      sizeBytes,
      sha256,
      sidecarKey: plan.sha256SidecarKey,
      manifestKey: plan.manifestKey,
      verified: true,
    };
  }

  async uploadBackup(
    plan: Extract<OffsiteExportPlan, { action: 'export' }>,
    body: Buffer,
    manifest: Record<string, unknown>,
  ): Promise<OffsiteUploadResult> {
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new Error('offsite-upload-invalid:empty-body');
    }
    const sha256 = sha256Hex(body);
    async function* once(): AsyncGenerator<Buffer> {
      await Promise.resolve();
      yield body;
    }
    return this.uploadBackupStream(plan, once, body.length, sha256, manifest);
  }
}
