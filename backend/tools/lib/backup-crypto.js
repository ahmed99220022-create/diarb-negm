'use strict';
/**
 * Authenticated encryption envelope for backup files/objects.
 * Node crypto only (AES-256-GCM), no dependency, bare-node safe.
 *
 * Wire format v1 (identical in src/backup/backup-crypto.ts — the
 * Jest spec proves TS<->JS interop both ways):
 *   magic "DNENC1\n" (7 bytes)
 *   header length, uint32 big-endian
 *   header JSON (utf8): { format, version, alg, key_id, nonce,
 *     context, created_at_utc, plaintext_size, plaintext_sha256 }
 *   ciphertext (same length as plaintext)
 *   GCM tag (16 bytes, trailing)
 * The magic+length+header bytes are the GCM AAD, so editing any
 * header field (context, key_id, nonce, sizes) fails decryption.
 * `context` binds an envelope to its purpose (e.g. "db-backup",
 * "media-object:photos/a.jpg", "media-manifest"): an envelope
 * replayed under a different purpose is refused even with the key.
 * plaintext_size/sha256 are set for whole-buffer encryption and
 * null for streamed encryption (unknown up front; the GCM tag +
 * the stored ciphertext sha256 cover integrity there).
 *
 * Key custody: the 32-byte key comes from BACKUP_ENCRYPTION_KEY
 * (base64 or hex) or BACKUP_ENCRYPTION_KEY_FILE (0600 file with
 * base64/hex) — never from the backup itself, never logged, never
 * in an error message. Generate: `openssl rand -base64 32`.
 * key_id is a truncated sha256 fingerprint of the key (rotation
 * identification only; not usable to decrypt).
 *
 * Failure contract (fail-closed, indistinguishable on purpose):
 * wrong key / tampered / truncated all throw
 * `backup-decryption-failed`; a non-envelope throws
 * `backup-not-encrypted`; missing key `backup-encryption-key-missing`;
 * malformed key `backup-encryption-key-invalid`.
 */
const nodeCrypto = require('crypto');
const fs = require('fs');

const MAGIC = Buffer.from('DNENC1\n', 'utf8');
const ENVELOPE_FORMAT = 'diarb-negm-encrypted-backup';
const ENVELOPE_VERSION = 1;
const ALG = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 64 * 1024;

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(
      'backup-encryption-key-invalid: key must be 32 bytes (base64 or hex)',
    );
  }
  return key;
}

function assertContext(context) {
  if (
    typeof context !== 'string' ||
    context.length === 0 ||
    context.length > 512 ||
    [...context].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  ) {
    throw new Error('backup-encryption-context-invalid');
  }
  return context;
}

function keyFingerprint(key) {
  assertKey(key);
  return nodeCrypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** Parse base64 (44 chars, padded) or hex (64 chars) key material.
 *  Anything else — including a passphrase — is refused: a weak
 *  human password must never silently become the backup key. */
function parseBackupKey(material) {
  const s = String(material == null ? '' : material).replace(/\s+/g, '');
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) buf = Buffer.from(s, 'hex');
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s))
    buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!buf || buf.length !== KEY_BYTES) {
    throw new Error(
      'backup-encryption-key-invalid: expected 32-byte key as base64 (openssl rand -base64 32) or 64-char hex',
    );
  }
  return buf;
}

/**
 * Load the key from env. Returns null when neither var is set
 * (caller decides whether that is allowed); throws when required
 * and missing, when both are set (ambiguous custody), when the
 * key file is group/world-readable, or when material is malformed.
 */
function loadBackupKeyFromEnv(env = process.env, { required = false } = {}) {
  const inline = env.BACKUP_ENCRYPTION_KEY;
  const file = env.BACKUP_ENCRYPTION_KEY_FILE;
  if (inline && file) {
    throw new Error(
      'backup-encryption-key-invalid: set only one of BACKUP_ENCRYPTION_KEY / BACKUP_ENCRYPTION_KEY_FILE',
    );
  }
  if (!inline && !file) {
    if (required) {
      throw new Error(
        'backup-encryption-key-missing: set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE (key custody is separate from the backup files)',
      );
    }
    return null;
  }
  if (inline) return parseBackupKey(inline);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new Error(
      'backup-encryption-key-missing: BACKUP_ENCRYPTION_KEY_FILE does not exist or is unreadable',
    );
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error(
      'backup-encryption-key-invalid: key file permissions must be 0600 (not group/world-readable)',
    );
  }
  return parseBackupKey(fs.readFileSync(file, 'utf8'));
}

function encryptionRequiredFromEnv(env = process.env) {
  // Same normalization as the app (env-bool.ts): TRUE/true only,
  // anything else is an explicit error, never a silent false.
  const v = (env.BACKUP_ENCRYPTION_REQUIRED ?? '').trim().toLowerCase();
  if (v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(
    "backup-env-invalid:BACKUP_ENCRYPTION_REQUIRED must be exactly 'true' or 'false' (case-insensitive) when set",
  );
}

function loadKeyPair(env, inlineName, fileName, required) {
  const inline = env[inlineName];
  const file = env[fileName];
  if (inline && file)
    throw new Error(
      `backup-encryption-key-invalid: set only one of ${inlineName} / ${fileName}`,
    );
  if (!inline && !file) {
    if (required)
      throw new Error(
        `backup-encryption-key-missing: set ${inlineName} or ${fileName} (key custody is separate from the backup files)`,
      );
    return null;
  }
  if (inline) return parseBackupKey(inline);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new Error(
      `backup-encryption-key-missing: ${fileName} does not exist or is unreadable`,
    );
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
    throw new Error(
      'backup-encryption-key-invalid: key file permissions must be 0600 (not group/world-readable)',
    );
  return parseBackupKey(fs.readFileSync(file, 'utf8'));
}

/** Current key (encrypt + decrypt) plus decrypt-only OLD key for
 *  pre-rotation backups. OLD must differ and needs a current. */
function loadBackupKeysFromEnv(env = process.env, { required = false } = {}) {
  const current = loadBackupKeyFromEnv(env, { required });
  const old = loadKeyPair(
    env,
    'BACKUP_ENCRYPTION_KEY_OLD',
    'BACKUP_ENCRYPTION_KEY_OLD_FILE',
    false,
  );
  if (old && !current)
    throw new Error(
      'backup-encryption-key-invalid: BACKUP_ENCRYPTION_KEY_OLD is decrypt-only and requires a current BACKUP_ENCRYPTION_KEY',
    );
  if (old && current && old.equals(current))
    throw new Error(
      'backup-encryption-key-invalid: BACKUP_ENCRYPTION_KEY_OLD must differ from BACKUP_ENCRYPTION_KEY',
    );
  return { current, old };
}

function decryptBackupBufferWithKeys(buf, keys, opts = {}) {
  const candidates = [keys.current, keys.old].filter(Boolean);
  if (!candidates.length)
    throw new Error(
      'backup-encryption-key-missing: set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE (key custody is separate from the backup files)',
    );
  let lastError = null;
  for (const key of candidates) {
    try {
      return decryptBackupBuffer(buf, key, opts);
    } catch (e) {
      lastError = e;
      if (!/wrong key/.test(lastError.message)) throw lastError;
    }
  }
  throw lastError;
}

function isEncryptedBackup(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > MAGIC.length + 4 &&
    buf.subarray(0, MAGIC.length).equals(MAGIC)
  );
}

function buildHeaderPrefix(key, context, plaintextSize, plaintextSha256) {
  const nonce = nodeCrypto.randomBytes(NONCE_BYTES);
  const header = {
    format: ENVELOPE_FORMAT,
    version: ENVELOPE_VERSION,
    alg: ALG,
    key_id: keyFingerprint(key),
    nonce: nonce.toString('base64'),
    context,
    created_at_utc: new Date().toISOString(),
    plaintext_size: plaintextSize,
    plaintext_sha256: plaintextSha256,
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(headerBytes.length, 0);
  const prefix = Buffer.concat([MAGIC, len, headerBytes]);
  return { prefix, nonce, header };
}

function encryptBackupBuffer(plaintext, key, { context } = {}) {
  assertKey(key);
  assertContext(context);
  if (!Buffer.isBuffer(plaintext))
    throw new Error('encryptBackupBuffer plaintext must be a Buffer');
  const sha = nodeCrypto.createHash('sha256').update(plaintext).digest('hex');
  const { prefix, nonce } = buildHeaderPrefix(
    key,
    context,
    plaintext.length,
    sha,
  );
  const cipher = nodeCrypto.createCipheriv(ALG, key, nonce, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(prefix);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([prefix, ciphertext, cipher.getAuthTag()]);
}

/** Parse + validate the envelope header. Throws
 *  backup-not-encrypted for non-envelopes and
 *  backup-decryption-failed for malformed/truncated envelopes. */
function parseEnvelope(buf) {
  if (!isEncryptedBackup(buf)) {
    throw new Error(
      'backup-not-encrypted: file is not a diarb-negm encrypted backup envelope',
    );
  }
  const headerLen = buf.readUInt32BE(MAGIC.length);
  const headerStart = MAGIC.length + 4;
  const headerEnd = headerStart + headerLen;
  if (
    headerLen === 0 ||
    headerLen > MAX_HEADER_BYTES ||
    buf.length < headerEnd + TAG_BYTES
  ) {
    throw new Error(
      'backup-decryption-failed: truncated or malformed envelope',
    );
  }
  let header;
  try {
    header = JSON.parse(buf.subarray(headerStart, headerEnd).toString('utf8'));
  } catch {
    throw new Error('backup-decryption-failed: malformed envelope header');
  }
  if (
    !header ||
    header.format !== ENVELOPE_FORMAT ||
    header.version !== ENVELOPE_VERSION ||
    header.alg !== ALG ||
    typeof header.context !== 'string' ||
    typeof header.nonce !== 'string'
  ) {
    throw new Error('backup-decryption-failed: unsupported envelope header');
  }
  const nonce = Buffer.from(header.nonce, 'base64');
  if (nonce.length !== NONCE_BYTES) {
    throw new Error('backup-decryption-failed: malformed envelope nonce');
  }
  return {
    header,
    nonce,
    prefix: buf.subarray(0, headerEnd),
    ciphertext: buf.subarray(headerEnd, buf.length - TAG_BYTES),
    tag: buf.subarray(buf.length - TAG_BYTES),
  };
}

function decryptBackupBuffer(buf, key, { context } = {}) {
  if (!key) {
    throw new Error(
      'backup-encryption-key-missing: set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE (key custody is separate from the backup files)',
    );
  }
  assertKey(key);
  const { header, nonce, prefix, ciphertext, tag } = parseEnvelope(buf);
  // Gap 2026-12-17: explicit key_id check (custody mixups fail
  // closed before any decrypt attempt, same error as wrong key).
  if (header.key_id !== undefined && header.key_id !== keyFingerprint(key)) {
    throw new Error(
      'backup-decryption-failed: wrong key or corrupted/tampered backup',
    );
  }
  if (context !== undefined && header.context !== context) {
    throw new Error(
      'backup-decryption-failed: envelope context mismatch (file replayed under a different purpose)',
    );
  }
  let plaintext;
  try {
    const decipher = nodeCrypto.createDecipheriv(ALG, key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(prefix);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // Wrong key, tamper and truncation are deliberately
    // indistinguishable; no partial plaintext ever escapes.
    throw new Error(
      'backup-decryption-failed: wrong key or corrupted/tampered backup',
    );
  }
  if (
    header.plaintext_size !== null &&
    header.plaintext_size !== undefined &&
    plaintext.length !== header.plaintext_size
  ) {
    throw new Error('backup-decryption-failed: plaintext size mismatch');
  }
  if (header.plaintext_sha256) {
    const sha = nodeCrypto.createHash('sha256').update(plaintext).digest('hex');
    if (sha !== header.plaintext_sha256) {
      throw new Error('backup-decryption-failed: plaintext sha256 mismatch');
    }
  }
  return plaintext;
}

module.exports = {
  MAGIC,
  ENVELOPE_FORMAT,
  ENVELOPE_VERSION,
  parseBackupKey,
  loadBackupKeyFromEnv,
  loadBackupKeysFromEnv,
  decryptBackupBufferWithKeys,
  encryptionRequiredFromEnv,
  keyFingerprint,
  isEncryptedBackup,
  encryptBackupBuffer,
  decryptBackupBuffer,
  parseEnvelope,
  buildHeaderPrefix,
};
