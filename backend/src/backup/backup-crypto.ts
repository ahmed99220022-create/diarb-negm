// Authenticated encryption envelope for backup files — TS mirror of
// backend/tools/lib/backup-crypto.js (same wire format v1; the Jest
// spec in backup-encryption.spec.ts proves interop both ways).
// AES-256-GCM, Node crypto only. Key from BACKUP_ENCRYPTION_KEY
// (base64/hex) or BACKUP_ENCRYPTION_KEY_FILE (0600) — custody is
// separate from the backup files; the key is never logged and never
// appears in errors/manifests. Generate: `openssl rand -base64 32`.
// Wrong key / tamper / truncation all fail closed as
// `backup-decryption-failed` with no partial plaintext.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  CipherGCM,
} from 'crypto';
import { readFileSync, statSync } from 'fs';

const MAGIC = Buffer.from('DNENC1\n', 'utf8');
const ENVELOPE_FORMAT = 'diarb-negm-encrypted-backup';
const ENVELOPE_VERSION = 1;
const ALG = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 64 * 1024;

function assertKey(key: Buffer): Buffer {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(
      'backup-encryption-key-invalid: key must be 32 bytes (base64 or hex)',
    );
  }
  return key;
}

function assertContext(context: string): string {
  if (
    typeof context !== 'string' ||
    context.length === 0 ||
    context.length > 512 ||
    /\p{Cc}/u.test(context)
  ) {
    throw new Error('backup-encryption-context-invalid');
  }
  return context;
}

export function keyFingerprint(key: Buffer): string {
  assertKey(key);
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function parseBackupKey(material: unknown): Buffer {
  // Tolerate copy/paste whitespace and base64url / missing padding
  // (password managers often strip '='); a passphrase still refuses.
  const s =
    typeof material === 'string' ? material.replace(/\s+/g, '') : '';
  let buf: Buffer | null = null;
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

export function loadBackupKeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { required?: boolean } = {},
): Buffer | null {
  const inline = env.BACKUP_ENCRYPTION_KEY;
  const file = env.BACKUP_ENCRYPTION_KEY_FILE;
  if (inline && file) {
    throw new Error(
      'backup-encryption-key-invalid: set only one of BACKUP_ENCRYPTION_KEY / BACKUP_ENCRYPTION_KEY_FILE',
    );
  }
  if (!inline && !file) {
    if (opts.required) {
      throw new Error(
        'backup-encryption-key-missing: set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE (key custody is separate from the backup files)',
      );
    }
    return null;
  }
  if (inline) return parseBackupKey(inline);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file as string);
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
  return parseBackupKey(readFileSync(file as string, 'utf8'));
}

export function encryptionRequiredFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.BACKUP_ENCRYPTION_REQUIRED === 'true';
}

export function isEncryptedBackup(buf: Buffer): boolean {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > MAGIC.length + 4 &&
    buf.subarray(0, MAGIC.length).equals(MAGIC)
  );
}

function buildHeaderPrefix(
  key: Buffer,
  context: string,
  plaintextSize: number | null,
  plaintextSha256: string | null,
): { prefix: Buffer; nonce: Buffer } {
  const nonce = randomBytes(NONCE_BYTES);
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
  return { prefix: Buffer.concat([MAGIC, len, headerBytes]), nonce };
}

export function encryptBackupBuffer(
  plaintext: Buffer,
  key: Buffer,
  opts: { context: string },
): Buffer {
  assertKey(key);
  assertContext(opts.context);
  const sha = createHash('sha256').update(plaintext).digest('hex');
  const { prefix, nonce } = buildHeaderPrefix(
    key,
    opts.context,
    plaintext.length,
    sha,
  );
  const cipher = createCipheriv(ALG, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(prefix);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([prefix, ciphertext, cipher.getAuthTag()]);
}

/** Streaming encryption for BackupService: header prefix first,
 *  cipher in the middle, GCM tag appended by the caller after the
 *  cipher ends. plaintext size/sha are null (unknown up front). */
export function createBackupCipherStream(
  key: Buffer,
  context: string,
): { prefix: Buffer; cipher: CipherGCM } {
  assertKey(key);
  assertContext(context);
  const { prefix, nonce } = buildHeaderPrefix(key, context, null, null);
  const cipher = createCipheriv(ALG, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(prefix);
  return { prefix, cipher };
}

export function decryptBackupBuffer(
  buf: Buffer,
  key: Buffer | null,
  opts: { context?: string } = {},
): Buffer {
  if (!key) {
    throw new Error(
      'backup-encryption-key-missing: set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE (key custody is separate from the backup files)',
    );
  }
  assertKey(key);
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
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(
      buf.subarray(headerStart, headerEnd).toString('utf8'),
    ) as Record<string, unknown>;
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
  // Gap 2026-12-17: reject a key whose fingerprint does not
  // match the envelope key_id up front (wrong-key custody mixups
  // fail with the same closed error, before any decrypt attempt).
  if (header.key_id !== undefined && header.key_id !== keyFingerprint(key)) {
    throw new Error(
      'backup-decryption-failed: wrong key or corrupted/tampered backup',
    );
  }
  const nonce = Buffer.from(header.nonce, 'base64');
  if (nonce.length !== NONCE_BYTES) {
    throw new Error('backup-decryption-failed: malformed envelope nonce');
  }
  if (opts.context !== undefined && header.context !== opts.context) {
    throw new Error(
      'backup-decryption-failed: envelope context mismatch (file replayed under a different purpose)',
    );
  }
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv(ALG, key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(buf.subarray(0, headerEnd));
    decipher.setAuthTag(buf.subarray(buf.length - TAG_BYTES));
    plaintext = Buffer.concat([
      decipher.update(buf.subarray(headerEnd, buf.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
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
    const sha = createHash('sha256').update(plaintext).digest('hex');
    if (sha !== header.plaintext_sha256) {
      throw new Error('backup-decryption-failed: plaintext sha256 mismatch');
    }
  }
  return plaintext;
}
