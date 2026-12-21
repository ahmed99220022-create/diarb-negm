'use strict';
/**
 * Offsite backup export + media (Supabase Storage bucket) backup /
 * restore / reconciliation — launch-gate tooling, free-now, no new
 * dependencies (Node crypto + fetch only).
 *
 * Why this exists: the in-app backup (src/backup) stores the DB
 * backup INSIDE the same database and carries only media URLs, so
 * losing the Supabase project loses the backup and every photo /
 * receipt with it. This module is the missing half:
 *   1. an offsite export abstraction — any S3-compatible store,
 *      env-gated and DISABLED by default, or a plain local directory
 *      (owner laptop / mounted drive) that needs no account at all;
 *   2. a media manifest with per-object bucket/path/size/sha256;
 *   3. bucket backup + restore + reconciliation that NAMES every
 *      missing or corrupt object instead of reporting a bare count.
 *
 * Safety contract:
 *   - Nothing here runs on import and nothing touches the network
 *     unless a caller constructs a store and calls it. The S3 store
 *     cannot even be constructed from env unless
 *     BACKUP_OFFSITE_ENABLED=true (see parseOffsiteConfig).
 *   - Secret VALUES never appear in errors, logs, manifests or
 *     reports — only env var NAMES.
 *   - Restore never overwrites a differing existing object unless
 *     force=true, never writes an object whose bytes fail the
 *     manifest size/sha256 check, and never deletes extra objects.
 *   - The manifest object is written LAST on backup: a prefix
 *     without media-manifest.json is an incomplete export.
 *
 * This file is plain CommonJS on purpose: backend/tools/*.js must
 * run with bare `node` on an operator machine (no build step, no
 * devDependencies), and the Jest spec in src/backup requires it
 * directly (same pattern as restore-denormalize.spec.ts).
 */
const nodeCrypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  isEncryptedBackup,
  encryptBackupBuffer,
  decryptBackupBuffer,
  keyFingerprint,
} = require('./backup-crypto');

const MEDIA_MANIFEST_FORMAT = 'diarb-negm-media-manifest';
const MEDIA_MANIFEST_VERSION = 1;
const MANIFEST_KEY_NAME = 'media-manifest.json';
const MANIFEST_ENCRYPTED_KEY_NAME = 'media-manifest.json.enc';
const DEFAULT_BUCKETS = ['photos', 'photos-private'];
const SHA256_RE = /^[0-9a-f]{64}$/;
const BUCKET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Symlink-escape guard for the local-dir stores: assertSafeKey stops
 *  `..` in the key, but a pre-existing symlink INSIDE the destination
 *  (planted, or a careless mount) would still redirect a restore
 *  write outside the root. Resolve the nearest existing ancestor and
 *  require its real path to stay under the root's real path. */
function assertNoSymlinkEscape(root, file) {
  let rootReal;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return;
  } // root not created yet
  let ancestor = path.dirname(file);
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor);
  }
  let ancestorReal;
  try {
    ancestorReal = fs.realpathSync(ancestor);
  } catch {
    return;
  }
  if (
    ancestorReal !== rootReal &&
    !ancestorReal.startsWith(rootReal + path.sep)
  ) {
    throw new Error(`local path escapes its root through a symlink: ${file}`);
  }
  // The target itself, if it exists as a symlink, must not redirect.
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      const targetReal = fs.realpathSync(file);
      if (
        targetReal !== rootReal &&
        !targetReal.startsWith(rootReal + path.sep)
      ) {
        throw new Error(
          `local path escapes its root through a symlink: ${file}`,
        );
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

/** Atomic local write: tmp file in the same directory + rename, so a
 *  crash/power loss mid-write never leaves a truncated object that a
 *  later reconcile would (correctly) call corrupt. */
async function writeFileAtomic(file, body) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${nodeCrypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

function sha256Hex(buf) {
  return nodeCrypto.createHash('sha256').update(buf).digest('hex');
}

/** Object key / in-bucket path validation. Rejects anything that
 *  could escape a prefix or a local directory: absolute paths,
 *  `..` / `.` segments, backslashes, empty segments, controls. */
function assertSafeKey(key, what = 'object key') {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error(`${what} must be a non-empty string`);
  }
  if (
    key.startsWith('/') ||
    key.includes('\\') ||
    [...key].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  ) {
    throw new Error(
      `${what} is not a safe relative path: ${JSON.stringify(key)}`,
    );
  }
  for (const seg of key.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(
        `${what} is not a safe relative path: ${JSON.stringify(key)}`,
      );
    }
  }
  return key;
}

function assertBucketName(bucket) {
  if (typeof bucket !== 'string' || !BUCKET_RE.test(bucket)) {
    throw new Error(`invalid bucket name: ${JSON.stringify(bucket)}`);
  }
  return bucket;
}

function encodeKeyPath(key) {
  return key.split('/').map(encodeURIComponent).join('/');
}

function guessContentType(p) {
  const ext = String(p).split('.').pop().toLowerCase();
  return (
    {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      pdf: 'application/pdf',
      json: 'application/json',
      gz: 'application/gzip',
    }[ext] || 'application/octet-stream'
  );
}

// ------------------------------------------------------------------
// Env config — S3-compatible offsite store, disabled by default.
// ------------------------------------------------------------------
const OFFSITE_ENV_NAMES = [
  'BACKUP_OFFSITE_ENABLED',
  'BACKUP_OFFSITE_REQUIRED',
  'BACKUP_OFFSITE_ENDPOINT',
  'BACKUP_OFFSITE_BUCKET',
  'BACKUP_OFFSITE_REGION',
  'BACKUP_OFFSITE_ACCESS_KEY_ID',
  'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
  'BACKUP_OFFSITE_PREFIX',
  'BACKUP_OFFSITE_FORCE_PATH_STYLE',
];

function parseBoolEnv(env, name, defaultValue) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${name} must be "true" or "false"`);
}

function isProductionLikeEnv(env) {
  if (
    String(env.NODE_ENV || '')
      .trim()
      .toLowerCase() === 'production'
  )
    return true;
  return [
    'RAILWAY_DEPLOYMENT_ID',
    'RAILWAY_ENVIRONMENT_NAME',
    'RAILWAY_ENVIRONMENT_ID',
    'RAILWAY_ENVIRONMENT',
    'RAILWAY_PROJECT_ID',
    'RAILWAY_SERVICE_ID',
    'RAILWAY_GIT_COMMIT_SHA',
    'RENDER',
    'RENDER_SERVICE_ID',
    'RENDER_EXTERNAL_URL',
    'RENDER_INSTANCE_ID',
  ].some((k) => String(env[k] || '').trim() !== '');
}
function isPublicHostLiteralJs(host) {
  const h = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!h) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (h.includes(':')) return false; // IPv6 literal: refuse in prod endpoint
  return (
    h.includes('.') &&
    h !== 'localhost' &&
    !h.endsWith('.localhost') &&
    !h.endsWith('.local') &&
    !h.endsWith('.internal') &&
    !h.endsWith('.home.arpa') &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)
  );
}
function assertSafeEndpoint(raw, envName, env = process.env) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${envName} is not a valid URL`);
  }
  if (url.username || url.password) {
    throw new Error(
      `${envName} must not contain credentials — use the access-key env vars`,
    );
  }
  if (url.search || url.hash)
    throw new Error(`${envName} must not contain a query or fragment`);
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(
    url.hostname,
  );
  const prod = isProductionLikeEnv(env);
  const localDev =
    !prod &&
    (['development', 'test'].includes(
      String(env.NODE_ENV || '')
        .trim()
        .toLowerCase(),
    ) ||
      String(env.LOCAL_DEV || '')
        .trim()
        .toLowerCase() === 'true');
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && local && localDev)
  ) {
    throw new Error(
      `${envName} must be https (http loopback is local dev/test only)`,
    );
  }
  // Adv3 P2-5: production endpoint = public https origin only.
  if (
    prod &&
    (!isPublicHostLiteralJs(url.hostname) ||
      (url.pathname !== '/' && url.pathname !== ''))
  ) {
    throw new Error(
      `${envName} must be a public https origin in production (no loopback/internal host or path)`,
    );
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * Returns { enabled:false } unless BACKUP_OFFSITE_ENABLED=true.
 * When enabled, every required var must be present — the error
 * lists NAMES only. BACKUP_OFFSITE_REQUIRED=true with the feature
 * disabled is a contradiction and fails closed, so a typo can
 * never silently turn a required offsite copy into no copy.
 */
function parseOffsiteConfig(env = process.env) {
  const enabled = parseBoolEnv(env, 'BACKUP_OFFSITE_ENABLED', false);
  const required = parseBoolEnv(env, 'BACKUP_OFFSITE_REQUIRED', false);
  if (!enabled) {
    if (required) {
      throw new Error(
        'BACKUP_OFFSITE_REQUIRED=true but BACKUP_OFFSITE_ENABLED is not true — refusing to pretend offsite backup is on',
      );
    }
    return { enabled: false, required: false };
  }
  const requiredNames = [
    'BACKUP_OFFSITE_ENDPOINT',
    'BACKUP_OFFSITE_BUCKET',
    'BACKUP_OFFSITE_ACCESS_KEY_ID',
    'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
  ];
  const missing = requiredNames.filter((n) => !String(env[n] ?? '').trim());
  if (missing.length) {
    throw new Error(
      `offsite backup enabled but missing env vars: ${missing.join(', ')}`,
    );
  }
  const endpoint = assertSafeEndpoint(
    String(env.BACKUP_OFFSITE_ENDPOINT).trim(),
    'BACKUP_OFFSITE_ENDPOINT',
    env,
  );
  const bucket = String(env.BACKUP_OFFSITE_BUCKET).trim();
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error('BACKUP_OFFSITE_BUCKET is not a valid S3 bucket name');
  }
  const region = String(env.BACKUP_OFFSITE_REGION ?? '').trim() || 'us-east-1';
  if (!/^[a-z0-9-]+$/i.test(region))
    throw new Error('BACKUP_OFFSITE_REGION is invalid');
  let prefix = String(env.BACKUP_OFFSITE_PREFIX ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!prefix) prefix = 'diarb-negm';
  assertSafeKey(prefix, 'BACKUP_OFFSITE_PREFIX');
  return {
    enabled: true,
    required,
    endpoint,
    bucket,
    region,
    accessKeyId: String(env.BACKUP_OFFSITE_ACCESS_KEY_ID).trim(),
    secretAccessKey: String(env.BACKUP_OFFSITE_SECRET_ACCESS_KEY).trim(),
    prefix,
    forcePathStyle: parseBoolEnv(env, 'BACKUP_OFFSITE_FORCE_PATH_STYLE', true),
  };
}

/** Supabase Storage source/target config (names only in errors). */
function parseSupabaseStorageConfig(env = process.env) {
  const missing = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter(
    (n) => !String(env[n] ?? '').trim(),
  );
  if (missing.length) {
    throw new Error(
      `Supabase Storage access needs env vars: ${missing.join(', ')}`,
    );
  }
  return {
    url: assertSafeEndpoint(String(env.SUPABASE_URL).trim(), 'SUPABASE_URL'),
    key: String(env.SUPABASE_SERVICE_ROLE_KEY).trim(),
  };
}

// ------------------------------------------------------------------
// AWS Signature Version 4 (S3) — hand-rolled, no SDK dependency.
// ------------------------------------------------------------------
function hmac(key, data) {
  return nodeCrypto.createHmac('sha256', key).update(data).digest();
}

function signS3Request({
  method,
  url,
  headers = {},
  bodyHash,
  region,
  accessKeyId,
  secretAccessKey,
  date = new Date(),
}) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const all = {
    ...Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [
        k.toLowerCase(),
        String(v).trim(),
      ]),
    ),
    host: url.host,
    'x-amz-content-sha256': bodyHash,
    'x-amz-date': amzDate,
  };
  const signedHeaderNames = Object.keys(all).sort();
  const canonicalHeaders = signedHeaderNames
    .map((n) => `${n}:${all[n]}\n`)
    .join('');
  const canonicalQuery = [...url.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames.join(';'),
    bodyHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');
  const kSigning = hmac(
    hmac(
      hmac(
        hmac(Buffer.from(`AWS4${secretAccessKey}`, 'utf8'), dateStamp),
        region,
      ),
      's3',
    ),
    'aws4_request',
  );
  const signature = nodeCrypto
    .createHmac('sha256', kSigning)
    .update(stringToSign)
    .digest('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`,
  };
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
function xmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? xmlUnescape(m[1]) : null;
}

// ------------------------------------------------------------------
// Offsite stores: putObject / getObject / headObject / listObjects.
// get/head return null when the object does not exist.
// ------------------------------------------------------------------
class S3OffsiteStore {
  constructor(config, fetchFn = fetch, now = () => new Date()) {
    if (!config || config.enabled !== true) {
      throw new Error(
        'S3OffsiteStore needs an enabled config from parseOffsiteConfig (BACKUP_OFFSITE_ENABLED=true)',
      );
    }
    this.config = config;
    this.fetchFn = fetchFn;
    this.now = now;
    this.kind = 's3';
  }

  urlFor(key, query = {}) {
    const base = new URL(this.config.endpoint);
    let url;
    if (this.config.forcePathStyle) {
      url = new URL(
        `${this.config.endpoint}/${this.config.bucket}/${encodeKeyPath(key)}`,
      );
    } else {
      url = new URL(
        `${base.protocol}//${this.config.bucket}.${base.host}/${encodeKeyPath(key)}`,
      );
    }
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url;
  }

  async request(method, key, { body = null, headers = {}, query = {} } = {}) {
    const url = this.urlFor(key, query);
    const bodyHash = sha256Hex(body ?? Buffer.alloc(0));
    const signed = signS3Request({
      method,
      url,
      headers,
      bodyHash,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      date: this.now(),
    });
    delete signed.host; // fetch sets Host itself
    let res;
    try {
      res = await this.fetchFn(url.toString(), {
        method,
        headers: signed,
        body: body ?? undefined,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new Error(
        `offsite-s3-${method.toLowerCase()} network failure for key ${key}: ${e.message}`,
      );
    }
    return res;
  }

  async errorFrom(res, op, key) {
    let code = '';
    try {
      const text = await res.text();
      code = xmlTag(text, 'Code') || '';
    } catch {
      /* body unreadable — status is enough */
    }
    return new Error(
      `offsite-s3-${op} failed HTTP ${res.status}${code ? ` (${code})` : ''} for key ${key}`,
    );
  }

  async putObject(
    key,
    body,
    { contentType = 'application/octet-stream', metadata = {} } = {},
  ) {
    assertSafeKey(key);
    if (!Buffer.isBuffer(body))
      throw new Error('putObject body must be a Buffer');
    const headers = { 'content-type': contentType };
    for (const [k, v] of Object.entries(metadata)) {
      if (!/^[a-z0-9-]+$/i.test(k) || /[\r\n]/.test(String(v))) {
        throw new Error(`invalid object metadata: ${k}`);
      }
      headers[`x-amz-meta-${k.toLowerCase()}`] = String(v);
    }
    const res = await this.request('PUT', key, { body, headers });
    if (!res.ok) throw await this.errorFrom(res, 'put', key);
    return { key, sizeBytes: body.length, sha256: sha256Hex(body) };
  }

  async getObject(key) {
    assertSafeKey(key);
    const res = await this.request('GET', key);
    if (res.status === 404) return null;
    if (!res.ok) throw await this.errorFrom(res, 'get', key);
    const body = Buffer.from(await res.arrayBuffer());
    return {
      body,
      contentType: res.headers.get('content-type') || guessContentType(key),
      metadata: { sha256: res.headers.get('x-amz-meta-sha256') || null },
    };
  }

  async headObject(key) {
    assertSafeKey(key);
    const res = await this.request('HEAD', key);
    if (res.status === 404) return null;
    if (!res.ok) throw await this.errorFrom(res, 'head', key);
    return {
      sizeBytes: Number(res.headers.get('content-length') ?? NaN),
      metadata: { sha256: res.headers.get('x-amz-meta-sha256') || null },
    };
  }

  async listObjects(prefix) {
    assertSafeKey(prefix, 'list prefix');
    const keys = [];
    let token = null;
    for (;;) {
      const query = { 'list-type': '2', prefix };
      if (token) query['continuation-token'] = token;
      // Listing targets the bucket root, not an object key.
      const url = this.config.forcePathStyle
        ? new URL(`${this.config.endpoint}/${this.config.bucket}`)
        : new URL(
            `${new URL(this.config.endpoint).protocol}//${this.config.bucket}.${new URL(this.config.endpoint).host}/`,
          );
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const signed = signS3Request({
        method: 'GET',
        url,
        headers: {},
        bodyHash: sha256Hex(Buffer.alloc(0)),
        region: this.config.region,
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        date: this.now(),
      });
      delete signed.host;
      const res = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: signed,
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw await this.errorFrom(res, 'list', prefix);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g))
        keys.push(xmlUnescape(m[1]));
      if (xmlTag(xml, 'IsTruncated') !== 'true') break;
      token = xmlTag(xml, 'NextContinuationToken');
      if (!token)
        throw new Error(
          'offsite-s3-list truncated without a continuation token',
        );
    }
    return keys.sort();
  }
}

/** In-memory offsite store — synthetic tests only, never selectable
 *  from env, so it can never masquerade as a real offsite copy. */
class MemoryOffsiteStore {
  constructor() {
    this.objects = new Map();
    this.kind = 'memory';
    this.putOrder = [];
  }
  async putObject(
    key,
    body,
    { contentType = 'application/octet-stream', metadata = {} } = {},
  ) {
    assertSafeKey(key);
    this.objects.set(key, {
      body: Buffer.from(body),
      contentType,
      metadata: { ...metadata },
    });
    this.putOrder.push(key);
    return { key, sizeBytes: body.length, sha256: sha256Hex(body) };
  }
  async getObject(key) {
    assertSafeKey(key);
    const o = this.objects.get(key);
    return o
      ? {
          body: Buffer.from(o.body),
          contentType: o.contentType,
          metadata: { ...o.metadata },
        }
      : null;
  }
  async headObject(key) {
    assertSafeKey(key);
    const o = this.objects.get(key);
    return o ? { sizeBytes: o.body.length, metadata: { ...o.metadata } } : null;
  }
  async listObjects(prefix) {
    assertSafeKey(prefix, 'list prefix');
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

/** Local-directory offsite store — the free-now destination (owner
 *  laptop, external drive, mounted folder). Explicit operator
 *  choice via CLI flag; never a default. */
class LocalDirOffsiteStore {
  constructor(rootDir) {
    if (!rootDir)
      throw new Error('LocalDirOffsiteStore needs a root directory');
    this.root = path.resolve(rootDir);
    this.kind = 'local-dir';
  }
  fileFor(key) {
    assertSafeKey(key);
    const file = path.resolve(this.root, ...key.split('/'));
    if (file !== this.root && !file.startsWith(this.root + path.sep)) {
      throw new Error(`object key escapes the destination directory: ${key}`);
    }
    assertNoSymlinkEscape(this.root, file);
    return file;
  }
  async putObject(
    key,
    body,
    { contentType = 'application/octet-stream' } = {},
  ) {
    const file = this.fileFor(key);
    await writeFileAtomic(file, body);
    return {
      key,
      sizeBytes: body.length,
      sha256: sha256Hex(body),
      contentType,
    };
  }
  async getObject(key) {
    const file = this.fileFor(key);
    try {
      const body = await fs.promises.readFile(file);
      return { body, contentType: guessContentType(key), metadata: {} };
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EISDIR') return null;
      throw e;
    }
  }
  async headObject(key) {
    const file = this.fileFor(key);
    try {
      const st = await fs.promises.stat(file);
      return st.isFile() ? { sizeBytes: st.size, metadata: {} } : null;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  async listObjects(prefix) {
    assertSafeKey(prefix, 'list prefix');
    const out = [];
    const walk = async (dir, rel) => {
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (e.code === 'ENOENT') return;
        throw e;
      }
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), childRel);
        else if (e.isFile() && childRel.startsWith(prefix)) out.push(childRel);
      }
    };
    await walk(this.root, '');
    return out.sort();
  }
}

// ------------------------------------------------------------------
// Media manifest: per-object bucket/path/size_bytes/sha256.
// ------------------------------------------------------------------
function validateMediaEntry(e) {
  if (!e || typeof e !== 'object')
    throw new Error('media manifest entry must be an object');
  assertBucketName(e.bucket);
  assertSafeKey(e.path, 'media object path');
  if (!Number.isInteger(e.size_bytes) || e.size_bytes < 0) {
    throw new Error(
      `media object ${e.bucket}/${e.path}: size_bytes must be a non-negative integer`,
    );
  }
  if (!SHA256_RE.test(String(e.sha256 || ''))) {
    throw new Error(
      `media object ${e.bucket}/${e.path}: sha256 missing or malformed`,
    );
  }
  const out = {
    bucket: e.bucket,
    path: e.path,
    size_bytes: e.size_bytes,
    sha256: e.sha256,
  };
  // Encrypted exports: size_bytes/sha256 stay the PLAINTEXT values
  // (reconcile compares the restored target against them) and the
  // stored ciphertext is described separately. Both or neither.
  const hasStored =
    e.stored_size_bytes !== undefined ||
    e.stored_sha256 !== undefined ||
    e.encrypted !== undefined;
  if (hasStored) {
    if (
      e.encrypted !== true ||
      !Number.isInteger(e.stored_size_bytes) ||
      e.stored_size_bytes <= 0 ||
      !SHA256_RE.test(String(e.stored_sha256 || ''))
    ) {
      throw new Error(
        `media object ${e.bucket}/${e.path}: encrypted entry needs stored_size_bytes + stored_sha256`,
      );
    }
    out.encrypted = true;
    out.stored_size_bytes = e.stored_size_bytes;
    out.stored_sha256 = e.stored_sha256;
  }
  if (e.content_type !== undefined && e.content_type !== null) {
    if (typeof e.content_type !== 'string' || /[\r\n]/.test(e.content_type)) {
      throw new Error(
        `media object ${e.bucket}/${e.path}: content_type invalid`,
      );
    }
    out.content_type = e.content_type;
  }
  return out;
}

function manifestDigest(objects) {
  // Legacy lines unchanged; encrypted entries append their stored
  // (ciphertext) size+sha so swapping a stored object breaks the
  // manifest digest too, not only the per-object check.
  const lines = objects.map((o) =>
    o.encrypted
      ? `${o.bucket}/${o.path}\t${o.size_bytes}\t${o.sha256}\tenc\t${o.stored_size_bytes}\t${o.stored_sha256}`
      : `${o.bucket}/${o.path}\t${o.size_bytes}\t${o.sha256}`,
  );
  return sha256Hex(Buffer.from(lines.join('\n'), 'utf8'));
}

function buildMediaManifest(entries, createdAt = new Date(), opts = {}) {
  const objects = entries
    .map(validateMediaEntry)
    .sort((a, b) =>
      `${a.bucket}/${a.path}` < `${b.bucket}/${b.path}` ? -1 : 1,
    );
  const seen = new Set();
  for (const o of objects) {
    const name = `${o.bucket}/${o.path}`;
    if (seen.has(name))
      throw new Error(`duplicate media object in manifest: ${name}`);
    seen.add(name);
  }
  const byBucket = {};
  let totalBytes = 0;
  for (const o of objects) {
    byBucket[o.bucket] = (byBucket[o.bucket] ?? 0) + 1;
    totalBytes += o.size_bytes;
  }
  const encrypted = opts.encrypted === true;
  // All-or-nothing: a manifest claiming encryption with a plaintext
  // entry (or vice versa) is a tamper/confusion signal.
  for (const o of objects) {
    if (encrypted && !o.encrypted) {
      throw new Error(
        `media manifest encrypted but entry ${o.bucket}/${o.path} is not`,
      );
    }
    if (!encrypted && o.encrypted) {
      throw new Error(
        `media manifest not encrypted but entry ${o.bucket}/${o.path} is`,
      );
    }
  }
  return {
    format: MEDIA_MANIFEST_FORMAT,
    format_version: MEDIA_MANIFEST_VERSION,
    created_at_utc: createdAt.toISOString(),
    encrypted,
    ...(encrypted
      ? { encryption: 'aes-256-gcm', key_id: opts.keyId || null }
      : {}),
    objects_count: objects.length,
    total_bytes: totalBytes,
    by_bucket: byBucket,
    objects,
    manifest_sha256: manifestDigest(objects),
  };
}

/** Parse + fully verify a manifest (structure, counts, digest).
 *  Any tampering or truncation fails here, naming the problem. */
function parseMediaManifest(input) {
  let doc = input;
  if (Buffer.isBuffer(input)) doc = JSON.parse(input.toString('utf8'));
  else if (typeof input === 'string') doc = JSON.parse(input);
  if (
    !doc ||
    doc.format !== MEDIA_MANIFEST_FORMAT ||
    doc.format_version !== MEDIA_MANIFEST_VERSION
  ) {
    throw new Error(
      `unknown media manifest format: ${doc && doc.format} v${doc && doc.format_version}`,
    );
  }
  if (!Array.isArray(doc.objects))
    throw new Error('media manifest objects must be an array');
  const rebuilt = buildMediaManifest(
    doc.objects,
    new Date(doc.created_at_utc || Date.now()),
    { encrypted: doc.encrypted === true, keyId: doc.key_id || null },
  );
  if (doc.objects_count !== rebuilt.objects_count) {
    throw new Error(
      `media manifest objects_count ${doc.objects_count} != objects ${rebuilt.objects_count}`,
    );
  }
  if (doc.total_bytes !== rebuilt.total_bytes) {
    throw new Error(
      `media manifest total_bytes ${doc.total_bytes} != sum(size_bytes) ${rebuilt.total_bytes}`,
    );
  }
  if (JSON.stringify(doc.by_bucket) !== JSON.stringify(rebuilt.by_bucket)) {
    throw new Error('media manifest by_bucket does not match its objects');
  }
  if (doc.manifest_sha256 !== rebuilt.manifest_sha256) {
    throw new Error(
      'media manifest manifest_sha256 mismatch — manifest was altered or truncated',
    );
  }
  return rebuilt;
}

/**
 * Compare a manifest against actually-observed objects
 * ([{bucket,path,size_bytes,sha256}]). Names every problem:
 * missing and corrupt fail (ok=false); extra objects are named
 * but do not fail — restore must never delete extras on its own.
 */
function reconcileMediaManifest(manifestInput, actualEntries) {
  const manifest = parseMediaManifest(manifestInput);
  const actual = new Map();
  for (const e of actualEntries.map(validateMediaEntry)) {
    const name = `${e.bucket}/${e.path}`;
    if (actual.has(name))
      throw new Error(`duplicate observed media object: ${name}`);
    actual.set(name, e);
  }
  const missing = [];
  const corrupt = [];
  const expectedNames = new Set();
  for (const o of manifest.objects) {
    const name = `${o.bucket}/${o.path}`;
    expectedNames.add(name);
    const a = actual.get(name);
    if (!a) {
      missing.push(name);
      continue;
    }
    if (a.size_bytes !== o.size_bytes) {
      corrupt.push({
        object: name,
        reason: 'size-mismatch',
        expected_size_bytes: o.size_bytes,
        actual_size_bytes: a.size_bytes,
        expected_sha256: o.sha256,
        actual_sha256: a.sha256,
      });
    } else if (a.sha256 !== o.sha256) {
      corrupt.push({
        object: name,
        reason: 'sha256-mismatch',
        expected_size_bytes: o.size_bytes,
        actual_size_bytes: a.size_bytes,
        expected_sha256: o.sha256,
        actual_sha256: a.sha256,
      });
    }
  }
  const extra = [...actual.keys()].filter((n) => !expectedNames.has(n)).sort();
  missing.sort();
  corrupt.sort((a, b) => (a.object < b.object ? -1 : 1));
  return {
    ok: missing.length === 0 && corrupt.length === 0,
    expected_count: manifest.objects_count,
    actual_count: actual.size,
    missing,
    corrupt,
    extra,
  };
}

// ------------------------------------------------------------------
// Bucket stores (the media source/target): list / get / put.
// get returns null when the object does not exist.
// ------------------------------------------------------------------
class MemoryBucketStore {
  constructor(seed = {}) {
    this.buckets = new Map();
    for (const [bucket, objects] of Object.entries(seed)) {
      for (const [p, body] of Object.entries(objects)) {
        this.putSync(
          bucket,
          p,
          Buffer.isBuffer(body) ? body : Buffer.from(body),
        );
      }
    }
    this.kind = 'memory';
  }
  putSync(bucket, p, body, contentType) {
    assertBucketName(bucket);
    assertSafeKey(p, 'media object path');
    if (!this.buckets.has(bucket)) this.buckets.set(bucket, new Map());
    this.buckets.get(bucket).set(p, {
      body: Buffer.from(body),
      contentType: contentType || guessContentType(p),
    });
  }
  async listObjects(bucket) {
    assertBucketName(bucket);
    return [...(this.buckets.get(bucket)?.keys() ?? [])].sort();
  }
  async getObject(bucket, p) {
    assertBucketName(bucket);
    assertSafeKey(p, 'media object path');
    const o = this.buckets.get(bucket)?.get(p);
    return o ? { body: Buffer.from(o.body), contentType: o.contentType } : null;
  }
  async putObject(bucket, p, body, { contentType, upsert = false } = {}) {
    const existing = await this.getObject(bucket, p);
    if (existing && !upsert)
      throw new Error(`bucket object already exists: ${bucket}/${p}`);
    this.putSync(bucket, p, body, contentType);
    return { bucket, path: p, sizeBytes: body.length, sha256: sha256Hex(body) };
  }
}

/** Bucket store over a local directory laid out <root>/<bucket>/<path>
 *  — backup from / restore to a downloaded bucket folder, and the
 *  synthetic-test fixture. */
class LocalDirBucketStore {
  constructor(rootDir) {
    if (!rootDir) throw new Error('LocalDirBucketStore needs a root directory');
    this.root = path.resolve(rootDir);
    this.kind = 'local-dir';
  }
  fileFor(bucket, p) {
    assertBucketName(bucket);
    assertSafeKey(p, 'media object path');
    const file = path.resolve(this.root, bucket, ...p.split('/'));
    const bucketRoot = path.join(this.root, bucket);
    if (!file.startsWith(bucketRoot + path.sep)) {
      throw new Error(
        `media object path escapes its bucket directory: ${bucket}/${p}`,
      );
    }
    assertNoSymlinkEscape(this.root, file);
    return file;
  }
  async listObjects(bucket) {
    assertBucketName(bucket);
    const bucketRoot = path.join(this.root, bucket);
    const out = [];
    const walk = async (dir, rel) => {
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (e.code === 'ENOENT') return;
        throw e;
      }
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), childRel);
        else if (e.isFile()) out.push(childRel);
      }
    };
    await walk(bucketRoot, '');
    return out.sort();
  }
  async getObject(bucket, p) {
    try {
      const body = await fs.promises.readFile(this.fileFor(bucket, p));
      return { body, contentType: guessContentType(p) };
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EISDIR') return null;
      throw e;
    }
  }
  async putObject(bucket, p, body, { upsert = false } = {}) {
    const file = this.fileFor(bucket, p);
    if (!upsert && fs.existsSync(file)) {
      throw new Error(`bucket object already exists: ${bucket}/${p}`);
    }
    await writeFileAtomic(file, body);
    return { bucket, path: p, sizeBytes: body.length, sha256: sha256Hex(body) };
  }
}

/** Supabase Storage bucket store (service-role key from env only).
 *  List walks folders recursively with offset pagination — the
 *  in-app listBucketObjects is depth/pagination limited for reset
 *  cleanup; a backup must enumerate EVERYTHING. */
class SupabaseBucketStore {
  constructor(config, fetchFn = fetch) {
    if (!config || !config.url || !config.key) {
      throw new Error(
        'SupabaseBucketStore needs {url, key} from parseSupabaseStorageConfig',
      );
    }
    this.config = config;
    this.fetchFn = fetchFn;
    this.kind = 'supabase';
  }
  headers(extra = {}) {
    return {
      apikey: this.config.key,
      Authorization: `Bearer ${this.config.key}`,
      ...extra,
    };
  }
  async call(url, init, what) {
    let res;
    try {
      res = await this.fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new Error(`supabase-storage ${what} network failure: ${e.message}`);
    }
    return res;
  }
  async listObjects(bucket, { maxObjects = 1_000_000 } = {}) {
    assertBucketName(bucket);
    const out = [];
    const visited = new Set();
    const walk = async (prefix, depth) => {
      if (depth > 32)
        throw new Error(
          `supabase-storage list: folder nesting too deep under ${bucket}/${prefix}`,
        );
      if (visited.has(prefix)) return;
      visited.add(prefix);
      const pageSize = 1000;
      for (let offset = 0; ; offset += pageSize) {
        const res = await this.call(
          `${this.config.url}/storage/v1/object/list/${bucket}`,
          {
            method: 'POST',
            headers: this.headers({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ prefix, limit: pageSize, offset }),
          },
          `list ${bucket}/${prefix}`,
        );
        if (!res.ok) {
          throw new Error(
            `supabase-storage list failed HTTP ${res.status} for bucket ${bucket} prefix ${JSON.stringify(prefix)}`,
          );
        }
        const rows = await res.json().catch(() => null);
        if (!Array.isArray(rows)) {
          throw new Error(
            `supabase-storage list returned a non-array for bucket ${bucket}`,
          );
        }
        for (const row of rows) {
          if (!row || typeof row.name !== 'string' || row.name === '') continue;
          const full = `${prefix}${row.name}`;
          if (row.id == null) await walk(`${full}/`, depth + 1);
          else {
            assertSafeKey(full, 'media object path');
            out.push(full);
            if (out.length > maxObjects) {
              throw new Error(
                `supabase-storage list exceeded maxObjects=${maxObjects} in bucket ${bucket} — refusing an unbounded backup`,
              );
            }
          }
        }
        if (rows.length < pageSize) break;
      }
    };
    await walk('', 0);
    return [...new Set(out)].sort();
  }
  async getObject(bucket, p) {
    assertBucketName(bucket);
    assertSafeKey(p, 'media object path');
    const res = await this.call(
      `${this.config.url}/storage/v1/object/${bucket}/${encodeKeyPath(p)}`,
      { headers: this.headers() },
      `get ${bucket}/${p}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(
        `supabase-storage get failed HTTP ${res.status} for ${bucket}/${p}`,
      );
    }
    return {
      body: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || guessContentType(p),
    };
  }
  async putObject(bucket, p, body, { contentType, upsert = false } = {}) {
    assertBucketName(bucket);
    assertSafeKey(p, 'media object path');
    const res = await this.call(
      `${this.config.url}/storage/v1/object/${bucket}/${encodeKeyPath(p)}`,
      {
        method: 'POST',
        headers: this.headers({
          'Content-Type': contentType || guessContentType(p),
          'x-upsert': upsert ? 'true' : 'false',
        }),
        body,
      },
      `put ${bucket}/${p}`,
    );
    if (!res.ok) {
      throw new Error(
        `supabase-storage put failed HTTP ${res.status} for ${bucket}/${p}`,
      );
    }
    return { bucket, path: p, sizeBytes: body.length, sha256: sha256Hex(body) };
  }
}

// ------------------------------------------------------------------
// Operations. All writes honour dryRun; callers (CLI) default to
// dry-run and require an explicit --execute.
// ------------------------------------------------------------------
function mediaObjectKey(prefix, bucket, p, encrypted = false) {
  assertSafeKey(prefix, 'export prefix');
  assertBucketName(bucket);
  assertSafeKey(p, 'media object path');
  return `${prefix}/media/${bucket}/${p}${encrypted ? '.enc' : ''}`;
}
function manifestKey(prefix, encrypted = false) {
  assertSafeKey(prefix, 'export prefix');
  return `${prefix}/${encrypted ? MANIFEST_ENCRYPTED_KEY_NAME : MANIFEST_KEY_NAME}`;
}

function assertEncryptionKeyIfRequired(encryptionKey, requireEncryption) {
  if (requireEncryption && !encryptionKey) {
    throw new Error(
      'backup-encryption-key-missing: encryption is required but no key is configured (BACKUP_ENCRYPTION_KEY / BACKUP_ENCRYPTION_KEY_FILE)',
    );
  }
}

/** Load + verify the media manifest for a prefix, decrypting when
 *  the export is encrypted. Encrypted manifest is checked FIRST so
 *  a plaintext manifest planted beside it cannot downgrade the
 *  restore. Returns null when neither manifest exists (incomplete
 *  export). Plaintext manifest + requireEncryption = refused. */
async function loadMediaManifest(
  source,
  prefix,
  { encryptionKey = null, requireEncryption = false } = {},
) {
  const encKey = manifestKey(prefix, true);
  const encObj = await source.getObject(encKey);
  if (encObj) {
    const plain = decryptBackupBuffer(encObj.body, encryptionKey, {
      context: 'media-manifest',
    });
    const manifest = parseMediaManifest(plain);
    if (!manifest.encrypted) {
      throw new Error(
        'media manifest decrypted but does not declare encryption — refusing',
      );
    }
    return { manifest, encrypted: true, manifest_key: encKey };
  }
  const plainKey = manifestKey(prefix, false);
  const plainObj = await source.getObject(plainKey);
  if (!plainObj) return null;
  if (requireEncryption) {
    throw new Error(
      'plaintext media manifest refused: encryption is required (BACKUP_ENCRYPTION_REQUIRED) but this export is not encrypted',
    );
  }
  if (isEncryptedBackup(plainObj.body)) {
    throw new Error(
      'media manifest is encrypted but stored under the plaintext name — refusing',
    );
  }
  return {
    manifest: parseMediaManifest(plainObj.body),
    encrypted: false,
    manifest_key: plainKey,
  };
}

/** Observed entries (bucket/path/size/sha256) for a bucket store —
 *  downloads every object to hash it. NOTE for Supabase sources:
 *  this is egress; schedule it, do not loop it. */
async function snapshotBucketEntries(store, buckets = DEFAULT_BUCKETS) {
  const entries = [];
  for (const bucket of buckets) {
    const paths = await store.listObjects(bucket);
    for (const p of paths) {
      const got = await store.getObject(bucket, p);
      if (!got)
        throw new Error(
          `media object vanished during snapshot: ${bucket}/${p}`,
        );
      entries.push({
        bucket,
        path: p,
        size_bytes: got.body.length,
        sha256: sha256Hex(got.body),
        content_type: got.contentType || guessContentType(p),
      });
    }
  }
  return entries;
}

async function reconcileBuckets({ manifest, target, buckets }) {
  const parsed = parseMediaManifest(manifest);
  const scope = buckets ?? [...new Set(parsed.objects.map((o) => o.bucket))];
  const actual = await snapshotBucketEntries(target, scope);
  return reconcileMediaManifest(parsed, actual);
}

/**
 * Back up buckets to an offsite store under `<prefix>/media/...`,
 * manifest last at `<prefix>/media-manifest.json`. Sequential by
 * design (bounded memory: one object at a time; bounded egress).
 * Dry-run still reads + hashes the source (that is what makes the
 * manifest true) but writes nothing.
 */
async function backupBuckets({
  source,
  dest,
  prefix,
  buckets = DEFAULT_BUCKETS,
  dryRun = true,
  now = new Date(),
  encryptionKey = null,
  requireEncryption = false,
}) {
  assertSafeKey(prefix, 'export prefix');
  assertEncryptionKeyIfRequired(encryptionKey, requireEncryption);
  const encrypted = !!encryptionKey;
  const entries = [];
  const writtenKeys = [];
  const plannedKeys = [];
  for (const bucket of buckets) {
    const paths = await source.listObjects(bucket);
    for (const p of paths) {
      const got = await source.getObject(bucket, p);
      if (!got)
        throw new Error(`media object vanished during backup: ${bucket}/${p}`);
      const entry = {
        bucket,
        path: p,
        size_bytes: got.body.length,
        sha256: sha256Hex(got.body),
        content_type: got.contentType || guessContentType(p),
      };
      // Encrypt before anything leaves this process; the manifest
      // (itself encrypted) records plaintext + stored hashes, the
      // destination only ever sees ciphertext + ciphertext sha.
      const storedBody = encrypted
        ? encryptBackupBuffer(got.body, encryptionKey, {
            context: `media-object:${bucket}/${p}`,
          })
        : got.body;
      if (encrypted) {
        entry.encrypted = true;
        entry.stored_size_bytes = storedBody.length;
        entry.stored_sha256 = sha256Hex(storedBody);
      }
      entries.push(entry);
      const key = mediaObjectKey(prefix, bucket, p, encrypted);
      plannedKeys.push(key);
      if (!dryRun) {
        await dest.putObject(key, storedBody, {
          contentType: encrypted
            ? 'application/octet-stream'
            : entry.content_type,
          metadata: { sha256: sha256Hex(storedBody) },
        });
        const head = await dest.headObject(key);
        if (
          !head ||
          head.sizeBytes !== storedBody.length ||
          (head.metadata &&
            head.metadata.sha256 &&
            head.metadata.sha256 !== sha256Hex(storedBody))
        ) {
          throw new Error(
            `offsite write verification failed for ${key} (size/metadata mismatch after PUT)`,
          );
        }
        writtenKeys.push(key);
      }
    }
  }
  const manifest = buildMediaManifest(entries, now, {
    encrypted,
    keyId: encrypted ? keyFingerprint(encryptionKey) : null,
  });
  const mKey = manifestKey(prefix, encrypted);
  plannedKeys.push(mKey);
  if (!dryRun) {
    const manifestPlain = Buffer.from(
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
    const manifestBody = encrypted
      ? encryptBackupBuffer(manifestPlain, encryptionKey, {
          context: 'media-manifest',
        })
      : manifestPlain;
    await dest.putObject(mKey, manifestBody, {
      contentType: encrypted ? 'application/octet-stream' : 'application/json',
      metadata: { sha256: sha256Hex(manifestBody) },
    });
    writtenKeys.push(mKey);
  }
  return {
    dry_run: dryRun,
    prefix,
    buckets: [...buckets],
    encrypted,
    objects_count: manifest.objects_count,
    total_bytes: manifest.total_bytes,
    manifest_sha256: manifest.manifest_sha256,
    manifest,
    planned_keys: plannedKeys,
    written_keys: writtenKeys,
  };
}

/**
 * Export one DB backup file offsite under `<prefix>/database/`
 * with a sha256 sidecar. Verifies the caller's expected sha256
 * before writing and the stored size/metadata after.
 */
async function exportBackupFile({
  dest,
  prefix,
  fileName,
  body,
  expectedSha256 = null,
  dryRun = true,
  encryptionKey = null,
  requireEncryption = false,
}) {
  assertSafeKey(prefix, 'export prefix');
  if (!Buffer.isBuffer(body))
    throw new Error('exportBackupFile body must be a Buffer');
  assertSafeKey(fileName, 'backup file name');
  if (fileName.includes('/'))
    throw new Error('backup file name must not contain a path');
  // expectedSha256 always describes the INPUT file as given (the
  // stored sha in the backup row / operator record).
  const inputSha256 = sha256Hex(body);
  if (expectedSha256 && expectedSha256 !== inputSha256) {
    throw new Error(
      `backup file sha256 mismatch: expected ${expectedSha256}, computed ${inputSha256} — refusing to export`,
    );
  }
  const alreadyEncrypted = isEncryptedBackup(body);
  assertEncryptionKeyIfRequired(
    encryptionKey,
    requireEncryption && !alreadyEncrypted,
  );
  // Plaintext + key -> encrypt here so plaintext never reaches the
  // destination. Already-encrypted (BackupService with a key) ->
  // pass through byte-identical. Plaintext + no key + not required
  // -> legacy export, reported as encrypted:false.
  const storedBody =
    !alreadyEncrypted && encryptionKey
      ? encryptBackupBuffer(body, encryptionKey, { context: 'db-backup' })
      : body;
  const encrypted = alreadyEncrypted || !!encryptionKey;
  const storedName =
    encrypted && !fileName.endsWith('.enc') ? `${fileName}.enc` : fileName;
  const sha256 = sha256Hex(storedBody);
  const key = `${prefix}/database/${storedName}`;
  const sidecarKey = `${key}.sha256`;
  if (!dryRun) {
    await dest.putObject(key, storedBody, {
      contentType: encrypted
        ? 'application/octet-stream'
        : guessContentType(fileName),
      metadata: { sha256 },
    });
    const head = await dest.headObject(key);
    if (
      !head ||
      head.sizeBytes !== storedBody.length ||
      (head.metadata && head.metadata.sha256 && head.metadata.sha256 !== sha256)
    ) {
      throw new Error(
        `offsite write verification failed for ${key} (size/metadata mismatch after PUT)`,
      );
    }
    await dest.putObject(
      sidecarKey,
      Buffer.from(`${sha256}  ${storedName}\n`, 'utf8'),
      {
        contentType: 'text/plain',
      },
    );
  }
  return {
    dry_run: dryRun,
    key,
    sidecar_key: sidecarKey,
    encrypted,
    size_bytes: storedBody.length,
    sha256,
    input_sha256: inputSha256,
    planned_keys: [key, sidecarKey],
    written_keys: dryRun ? [] : [key, sidecarKey],
  };
}

/**
 * Restore buckets from an offsite export. Per object, in order:
 * fetch from offsite -> verify size+sha256 against the manifest
 * (corrupt/missing source objects are NAMED and skipped, never
 * written) -> compare with the target (identical = skip; differing
 * = conflict unless force) -> write (unless dryRun). Afterwards,
 * when verifyTarget and not dryRun, the target is reconciled
 * against the manifest and must come back clean.
 */
async function restoreBuckets({
  source,
  target,
  prefix,
  dryRun = true,
  force = false,
  verifyTarget = true,
  encryptionKey = null,
  requireEncryption = false,
  only = null,
}) {
  assertSafeKey(prefix, 'export prefix');
  // Manifest first: wrong/missing key or plaintext-in-required-mode
  // throws here, before a single target write.
  const loaded = await loadMediaManifest(source, prefix, {
    encryptionKey,
    requireEncryption,
  });
  if (!loaded) {
    throw new Error(
      `no media manifest at ${manifestKey(prefix)} or ${manifestKey(prefix, true)} — incomplete or wrong export prefix, refusing to restore`,
    );
  }
  const manifest = loaded.manifest;
  // Partial media restore (Phase 5): `only` selects exact
  // bucket/path objects or bucket/prefix/ selectors. Every selector
  // must match >=1 manifest object or the whole restore refuses
  // BEFORE any write (a typo must not silently restore nothing /
  // a subset). Unselected objects are neither fetched nor written,
  // and reconciliation is scoped to the selection.
  let selectedObjects = manifest.objects;
  if (only !== null && only !== undefined) {
    if (!Array.isArray(only) || only.length === 0) {
      throw new Error(
        'only must be a non-empty array of bucket/path or bucket/prefix/ selectors',
      );
    }
    for (const sel of only)
      assertSafeKey(
        sel.endsWith('/') ? sel.slice(0, -1) : sel,
        'only selector',
      );
    const matches = (o, sel) => {
      const name = `${o.bucket}/${o.path}`;
      return sel.endsWith('/') ? name.startsWith(sel) : name === sel;
    };
    for (const sel of only) {
      if (!manifest.objects.some((o) => matches(o, sel))) {
        throw new Error(
          `only selector matches no object in this export: ${sel} — refusing partial restore`,
        );
      }
    }
    selectedObjects = manifest.objects.filter((o) =>
      only.some((sel) => matches(o, sel)),
    );
  }
  const restored = [];
  const planned = [];
  const skippedIdentical = [];
  const conflicts = [];
  const corruptSource = [];
  const missingSource = [];
  for (const o of selectedObjects) {
    const name = `${o.bucket}/${o.path}`;
    const key = mediaObjectKey(prefix, o.bucket, o.path, manifest.encrypted);
    const got = await source.getObject(key);
    if (!got) {
      missingSource.push(name);
      continue;
    }
    // Encrypted: verify the stored ciphertext against the manifest
    // first, then decrypt (GCM tag + context), then verify the
    // plaintext. Any failure names the object corrupt; its bytes
    // are never written. Plaintext exports keep the legacy check
    // and an envelope under a plaintext manifest is corrupt.
    let plainBody = got.body;
    if (manifest.encrypted) {
      const storedSha = sha256Hex(got.body);
      if (
        got.body.length !== o.stored_size_bytes ||
        storedSha !== o.stored_sha256
      ) {
        corruptSource.push({
          object: name,
          reason:
            got.body.length !== o.stored_size_bytes
              ? 'stored-size-mismatch'
              : 'stored-sha256-mismatch',
          expected_size_bytes: o.stored_size_bytes,
          actual_size_bytes: got.body.length,
          expected_sha256: o.stored_sha256,
          actual_sha256: storedSha,
        });
        continue;
      }
      try {
        plainBody = decryptBackupBuffer(got.body, encryptionKey, {
          context: `media-object:${o.bucket}/${o.path}`,
        });
      } catch {
        corruptSource.push({
          object: name,
          reason: 'decryption-failed',
          expected_size_bytes: o.size_bytes,
          actual_size_bytes: got.body.length,
          expected_sha256: o.sha256,
          actual_sha256: storedSha,
        });
        continue;
      }
    } else if (isEncryptedBackup(got.body)) {
      corruptSource.push({
        object: name,
        reason: 'encrypted-object-in-plaintext-export',
        expected_size_bytes: o.size_bytes,
        actual_size_bytes: got.body.length,
        expected_sha256: o.sha256,
        actual_sha256: sha256Hex(got.body),
      });
      continue;
    }
    const actualSha = sha256Hex(plainBody);
    if (plainBody.length !== o.size_bytes || actualSha !== o.sha256) {
      corruptSource.push({
        object: name,
        reason:
          plainBody.length !== o.size_bytes
            ? 'size-mismatch'
            : 'sha256-mismatch',
        expected_size_bytes: o.size_bytes,
        actual_size_bytes: plainBody.length,
        expected_sha256: o.sha256,
        actual_sha256: actualSha,
      });
      continue;
    }
    const existing = await target.getObject(o.bucket, o.path);
    if (
      existing &&
      sha256Hex(existing.body) === o.sha256 &&
      existing.body.length === o.size_bytes
    ) {
      skippedIdentical.push(name);
      continue;
    }
    if (existing && !force) {
      conflicts.push({
        object: name,
        reason: 'target-differs',
        expected_sha256: o.sha256,
        actual_sha256: sha256Hex(existing.body),
      });
      continue;
    }
    if (dryRun) {
      planned.push(name);
      continue;
    }
    await target.putObject(o.bucket, o.path, plainBody, {
      contentType: o.content_type || guessContentType(o.path),
      upsert: force,
    });
    restored.push(name);
  }
  let reconciliation = null;
  if (verifyTarget && !dryRun) {
    const scoped =
      selectedObjects === manifest.objects
        ? manifest
        : buildMediaManifest(
            selectedObjects,
            new Date(manifest.created_at_utc),
            { encrypted: manifest.encrypted, keyId: manifest.key_id || null },
          );
    reconciliation = await reconcileBuckets({ manifest: scoped, target });
  }
  const ok =
    conflicts.length === 0 &&
    corruptSource.length === 0 &&
    missingSource.length === 0 &&
    (reconciliation === null || reconciliation.ok);
  return {
    ok,
    dry_run: dryRun,
    force,
    prefix,
    encrypted: manifest.encrypted,
    manifest_sha256: manifest.manifest_sha256,
    objects_count: manifest.objects_count,
    only: only || null,
    selected_count: selectedObjects.length,
    restored,
    planned,
    skipped_identical: skippedIdentical,
    conflicts,
    corrupt_source: corruptSource,
    missing_source: missingSource,
    reconciliation,
  };
}

module.exports = {
  MEDIA_MANIFEST_FORMAT,
  MEDIA_MANIFEST_VERSION,
  MANIFEST_KEY_NAME,
  MANIFEST_ENCRYPTED_KEY_NAME,
  loadMediaManifest,
  DEFAULT_BUCKETS,
  OFFSITE_ENV_NAMES,
  sha256Hex,
  assertSafeKey,
  assertBucketName,
  guessContentType,
  parseOffsiteConfig,
  parseSupabaseStorageConfig,
  signS3Request,
  S3OffsiteStore,
  MemoryOffsiteStore,
  LocalDirOffsiteStore,
  buildMediaManifest,
  parseMediaManifest,
  reconcileMediaManifest,
  MemoryBucketStore,
  LocalDirBucketStore,
  SupabaseBucketStore,
  mediaObjectKey,
  manifestKey,
  snapshotBucketEntries,
  reconcileBuckets,
  backupBuckets,
  exportBackupFile,
  restoreBuckets,
};
