// Backup encryption (AES-256-GCM envelope) — local-only hardening.
// Covers the shared wire format between the TS service side
// (backup-crypto.ts + streamGzipToChunks) and the bare-node tools
// (tools/lib/backup-crypto.js, tools/lib/offsite-media.js,
// tools/restore-backup.js). Keys here are random per run and never
// leave the process; no network, no real data.
import { randomBytes, createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  encryptBackupBuffer as encryptTs,
  decryptBackupBuffer as decryptTs,
  parseBackupKey,
  loadBackupKeyFromEnv,
  isEncryptedBackup,
} from './backup-crypto';
import { streamGzipToChunks } from './backup-math';

import { createRequire } from 'module';

type JsCrypto = {
  encryptBackupBuffer: (
    buf: Buffer,
    key: Buffer,
    opts: { context: string },
  ) => Buffer;
  decryptBackupBuffer: (
    buf: Buffer,
    key: Buffer,
    opts: { context: string },
  ) => Buffer;
  isEncryptedBackup: (buf: Buffer) => boolean;
};
type BucketStore = {
  putObject: (bucket: string, key: string, body: Buffer) => Promise<unknown>;
  getObject: (bucket: string, key: string) => Promise<{ body: Buffer } | null>;
  listObjects: (bucket: string) => Promise<string[]>;
};
type OffsiteStore = {
  putObject: (
    key: string,
    body: Buffer,
    opts: Record<string, unknown>,
  ) => Promise<unknown>;
  getObject: (key: string) => Promise<{ body: Buffer }>;
  listObjects: (prefix: string) => Promise<string[]>;
};
type OffsiteApi = {
  MemoryBucketStore: new () => BucketStore;
  MemoryOffsiteStore: new () => OffsiteStore;
  backupBuckets: (opts: {
    source: BucketStore;
    dest: OffsiteStore;
    prefix: string;
    dryRun: boolean;
    encryptionKey?: Buffer;
    requireEncryption?: boolean;
  }) => Promise<{ encrypted: boolean }>;
  restoreBuckets: (opts: {
    source: OffsiteStore;
    target: BucketStore;
    prefix: string;
    dryRun: boolean;
    encryptionKey?: Buffer;
    requireEncryption?: boolean;
  }) => Promise<{
    ok: boolean;
    corrupt_source: Array<{ object: string }>;
  }>;
  exportBackupFile: (opts: {
    dest: OffsiteStore;
    prefix: string;
    fileName: string;
    body: Buffer;
    expectedSha256?: string;
    dryRun: boolean;
    encryptionKey?: Buffer;
    requireEncryption?: boolean;
  }) => Promise<{ key: string; encrypted: boolean }>;
  sha256Hex: (body: Buffer) => string;
};
type RestoreTool = {
  unwrapBackupFile: (
    buf: Buffer,
    opts: { key: Buffer | null; allowPlaintext: boolean },
  ) => { encrypted: boolean; plaintext: Buffer };
};

const requireModule = createRequire(__filename);
const jsCrypto = requireModule('../../tools/lib/backup-crypto.js') as JsCrypto;
const offsite = requireModule('../../tools/lib/offsite-media.js') as OffsiteApi;
const restoreTool = requireModule(
  '../../tools/restore-backup.js',
) as RestoreTool;

const key = randomBytes(32);
const wrongKey = randomBytes(32);
const PII = Buffer.from(
  JSON.stringify({
    format: 'diarb-negm-backup',
    phone: '01000000000',
    name: 'synthetic-customer',
  }),
);

describe('backup-crypto envelope (TS + JS wire-compatible)', () => {
  it('round-trips and hides plaintext; TS<->JS interop both ways', () => {
    const encTs = encryptTs(PII, key, { context: 'db-backup' });
    expect(isEncryptedBackup(encTs)).toBe(true);
    expect(encTs.includes(Buffer.from('01000000000'))).toBe(false);
    expect(encTs.includes(Buffer.from('synthetic-customer'))).toBe(false);
    expect(decryptTs(encTs, key, { context: 'db-backup' }).equals(PII)).toBe(
      true,
    );
    // JS tool decrypts what the service encrypted, and vice versa.
    expect(
      jsCrypto
        .decryptBackupBuffer(encTs, key, { context: 'db-backup' })
        .equals(PII),
    ).toBe(true);
    const encJs = jsCrypto.encryptBackupBuffer(PII, key, {
      context: 'db-backup',
    });
    expect(decryptTs(encJs, key, { context: 'db-backup' }).equals(PII)).toBe(
      true,
    );
    // Random nonce: same plaintext encrypts differently every time.
    expect(encryptTs(PII, key, { context: 'db-backup' }).equals(encTs)).toBe(
      false,
    );
  });

  it('wrong key, tamper, truncation, header edit, context swap all refuse', () => {
    const enc = encryptTs(PII, key, { context: 'db-backup' });
    expect(() => decryptTs(enc, wrongKey, { context: 'db-backup' })).toThrow(
      /backup-decryption-failed/,
    );
    const flipped = Buffer.from(enc);
    flipped[flipped.length - 20] ^= 0xff; // inside ciphertext
    expect(() => decryptTs(flipped, key, { context: 'db-backup' })).toThrow(
      /backup-decryption-failed/,
    );
    expect(() =>
      decryptTs(enc.subarray(0, enc.length - 10), key, {
        context: 'db-backup',
      }),
    ).toThrow(/backup-decryption-failed/);
    expect(() =>
      decryptTs(enc.subarray(0, 20), key, { context: 'db-backup' }),
    ).toThrow(/backup-decryption-failed|not-encrypted/);
    // Header is AAD: editing context inside the header breaks the tag.
    const headerEdited = Buffer.from(
      enc.toString('latin1').replace('db-backup', 'db-backuq'),
      'latin1',
    );
    expect(() =>
      decryptTs(headerEdited, key, { context: 'db-backuq' }),
    ).toThrow(/backup-decryption-failed/);
    // A media object envelope cannot be replayed as a DB backup.
    const mediaEnc = encryptTs(PII, key, {
      context: 'media-object:photos/a.jpg',
    });
    expect(() => decryptTs(mediaEnc, key, { context: 'db-backup' })).toThrow(
      /backup-decryption-failed|context/,
    );
    // Plaintext is not an envelope.
    expect(isEncryptedBackup(PII)).toBe(false);
    expect(() => decryptTs(PII, key, { context: 'db-backup' })).toThrow(
      /not-encrypted/,
    );
  });

  it('key parsing: base64/hex 32 bytes only; errors never echo the value', () => {
    expect(parseBackupKey(key.toString('base64')).equals(key)).toBe(true);
    expect(parseBackupKey(key.toString('hex')).equals(key)).toBe(true);
    // Copy/paste tolerance: whitespace, base64url, missing padding.
    const b64 = key.toString('base64');
    expect(parseBackupKey(` ${b64.slice(0, 20)}\n${b64.slice(20)} `).equals(key)).toBe(true);
    expect(parseBackupKey(b64.replace(/=$/, '')).equals(key)).toBe(true);
    expect(
      parseBackupKey(
        b64.replace(/\+/g, '-').replace(/\//g, '_'),
      ).equals(key),
    ).toBe(true);
    // A long passphrase is still refused, never silently derived.
    expect(() =>
      parseBackupKey('a-very-long-password-manager-password-123!'),
    ).toThrow(/backup-encryption-key-invalid/);
    const bad = 'short-secret-value';
    let err: Error | null = null;
    try {
      parseBackupKey(bad);
    } catch (e) {
      err = e as Error;
    }
    expect(err!.message).toMatch(/backup-encryption-key-invalid/);
    expect(err!.message).not.toContain(bad);
    expect(() => parseBackupKey(randomBytes(16).toString('base64'))).toThrow(
      /backup-encryption-key-invalid/,
    );
  });

  it('key loading: env or 0600 key file; missing/invalid fail closed', () => {
    expect(loadBackupKeyFromEnv({})).toBeNull();
    expect(() => loadBackupKeyFromEnv({}, { required: true })).toThrow(
      /backup-encryption-key-missing/,
    );
    expect(
      loadBackupKeyFromEnv({
        BACKUP_ENCRYPTION_KEY: key.toString('base64'),
      })!.equals(key),
    ).toBe(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-key-'));
    try {
      const file = path.join(dir, 'key.txt');
      fs.writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600 });
      expect(
        loadBackupKeyFromEnv({ BACKUP_ENCRYPTION_KEY_FILE: file })!.equals(key),
      ).toBe(true);
      fs.chmodSync(file, 0o644);
      expect(() =>
        loadBackupKeyFromEnv({ BACKUP_ENCRYPTION_KEY_FILE: file }),
      ).toThrow(/permissions/);
      // Both set = ambiguous custody, refuse rather than guess.
      fs.chmodSync(file, 0o600);
      expect(() =>
        loadBackupKeyFromEnv({
          BACKUP_ENCRYPTION_KEY: key.toString('base64'),
          BACKUP_ENCRYPTION_KEY_FILE: file,
        }),
      ).toThrow(/only one/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('streamGzipToChunks with encryption (BackupService path)', () => {
  it('streams gzip inside the envelope; JS decrypt + gunzip recovers JSON', async () => {
    const chunks: Buffer[] = [];
    const cancel = { aborted: false, reason: '' };
    const json = JSON.stringify({
      format: 'diarb-negm-backup',
      rows: [1, 2, 3],
      phone: '01000000000',
    });
    const out = await streamGzipToChunks({
      chunkBytes: 64,
      cancel,
      encryptionKey: key,
      encryptionContext: 'db-backup',
      flushChunk: (buf) => {
        chunks.push(Buffer.from(buf));

        return Promise.resolve();
      },
      produce: async (write) => {
        await write(json);
      },
    });
    const file = Buffer.concat(chunks);
    expect(out.sizeBytes).toBe(file.length);
    expect(out.sha256).toBe(createHash('sha256').update(file).digest('hex'));
    expect(isEncryptedBackup(file)).toBe(true);
    expect(file.includes(Buffer.from('01000000000'))).toBe(false);
    const plainGz = jsCrypto.decryptBackupBuffer(file, key, {
      context: 'db-backup',
    });
    expect(gunzipSync(plainGz).toString('utf8')).toBe(json);
    expect(() =>
      jsCrypto.decryptBackupBuffer(file, wrongKey, { context: 'db-backup' }),
    ).toThrow(/backup-decryption-failed/);
  });

  it('without a key the legacy plaintext gzip stream is unchanged', async () => {
    const chunks: Buffer[] = [];
    const cancel = { aborted: false, reason: '' };
    await streamGzipToChunks({
      chunkBytes: 1024,
      cancel,
      flushChunk: (buf) => {
        chunks.push(Buffer.from(buf));

        return Promise.resolve();
      },
      produce: async (write) => {
        await write('{"ok":true}');
      },
    });
    expect(gunzipSync(Buffer.concat(chunks)).toString('utf8')).toBe(
      '{"ok":true}',
    );
  });
});

describe('restore-backup unwrap: plaintext needs an explicit flag', () => {
  it('encrypted file decrypts with key; missing/wrong key refuse', () => {
    const enc = jsCrypto.encryptBackupBuffer(PII, key, {
      context: 'db-backup',
    });
    const ok = restoreTool.unwrapBackupFile(enc, {
      key,
      allowPlaintext: false,
    });
    expect(ok.encrypted).toBe(true);
    expect(ok.plaintext.equals(PII)).toBe(true);
    expect(() =>
      restoreTool.unwrapBackupFile(enc, { key: null, allowPlaintext: false }),
    ).toThrow(/backup-encryption-key-missing/);
    expect(() =>
      restoreTool.unwrapBackupFile(enc, {
        key: wrongKey,
        allowPlaintext: false,
      }),
    ).toThrow(/backup-decryption-failed/);
  });

  it('legacy plaintext refused by default, accepted only with allowPlaintext', () => {
    expect(() =>
      restoreTool.unwrapBackupFile(PII, { key, allowPlaintext: false }),
    ).toThrow(/plaintext.*refused/i);
    const ok = restoreTool.unwrapBackupFile(PII, {
      key: null,
      allowPlaintext: true,
    });
    expect(ok.encrypted).toBe(false);
    expect(ok.plaintext.equals(PII)).toBe(true);
  });
});

describe('offsite media encryption (objects + manifest + db export)', () => {
  async function seedSource() {
    const source = new offsite.MemoryBucketStore();
    await source.putObject(
      'photos',
      'product/a.jpg',
      Buffer.from('photo-bytes-a'),
    );
    await source.putObject(
      'photos-private',
      'receipt/r1.jpg',
      Buffer.from('receipt-bytes-secret'),
    );
    return source;
  }

  it('encrypted backup stores only ciphertext; restore + reconcile clean', async () => {
    const source = await seedSource();
    const dest = new offsite.MemoryOffsiteStore();
    const result = await offsite.backupBuckets({
      source,
      dest,
      prefix: 'enc/run-1',
      dryRun: false,
      encryptionKey: key,
    });
    expect(result.encrypted).toBe(true);
    const keys = await dest.listObjects('enc/run-1');
    expect(keys).toContain('enc/run-1/media-manifest.json.enc');
    expect(keys).not.toContain('enc/run-1/media-manifest.json');
    for (const k of keys) {
      const obj = await dest.getObject(k);
      expect(obj.body.includes(Buffer.from('receipt-bytes-secret'))).toBe(
        false,
      );
      expect(obj.body.includes(Buffer.from('photo-bytes-a'))).toBe(false);
      expect(jsCrypto.isEncryptedBackup(obj.body)).toBe(true);
    }
    const target = new offsite.MemoryBucketStore();
    const restored = await offsite.restoreBuckets({
      source: dest,
      target,
      prefix: 'enc/run-1',
      dryRun: false,
      encryptionKey: key,
    });
    expect(restored.ok).toBe(true);
    expect(
      (
        await target.getObject('photos-private', 'receipt/r1.jpg')
      )?.body.toString(),
    ).toBe('receipt-bytes-secret');
  });

  it('restore with wrong/missing key writes nothing; tampered object named corrupt', async () => {
    const source = await seedSource();
    const dest = new offsite.MemoryOffsiteStore();
    await offsite.backupBuckets({
      source,
      dest,
      prefix: 'enc/run-2',
      dryRun: false,
      encryptionKey: key,
    });
    const target = new offsite.MemoryBucketStore();
    await expect(
      offsite.restoreBuckets({
        source: dest,
        target,
        prefix: 'enc/run-2',
        dryRun: false,
        encryptionKey: wrongKey,
      }),
    ).rejects.toThrow(/backup-decryption-failed/);
    expect(await target.listObjects('photos')).toEqual([]);
    await expect(
      offsite.restoreBuckets({
        source: dest,
        target,
        prefix: 'enc/run-2',
        dryRun: false,
      }),
    ).rejects.toThrow(/backup-encryption-key-missing/);
    expect(await target.listObjects('photos')).toEqual([]);

    // Flip a ciphertext byte in one stored object: restore names it
    // corrupt and does not write it; the other object still restores.
    const objKey = 'enc/run-2/media/photos/product/a.jpg.enc';
    const stored = await dest.getObject(objKey);
    const tampered = Buffer.from(stored.body);
    tampered[tampered.length - 20] ^= 0xff;
    await dest.putObject(objKey, tampered, {});
    const res = await offsite.restoreBuckets({
      source: dest,
      target,
      prefix: 'enc/run-2',
      dryRun: false,
      encryptionKey: key,
    });
    expect(res.ok).toBe(false);
    expect(res.corrupt_source.map((c) => c.object)).toContain(
      'photos/product/a.jpg',
    );
    expect(await target.getObject('photos', 'product/a.jpg')).toBeNull();
    expect(
      (
        await target.getObject('photos-private', 'receipt/r1.jpg')
      )?.body.toString(),
    ).toBe('receipt-bytes-secret');
  });

  it('requireEncryption refuses plaintext backup/export/restore paths', async () => {
    const source = await seedSource();
    const dest = new offsite.MemoryOffsiteStore();
    await expect(
      offsite.backupBuckets({
        source,
        dest,
        prefix: 'enc/run-3',
        dryRun: false,
        requireEncryption: true,
      }),
    ).rejects.toThrow(/backup-encryption-key-missing/);
    await expect(
      offsite.exportBackupFile({
        dest,
        prefix: 'enc/run-3',
        fileName: 'b.json.gz',
        body: Buffer.from('plain-gzip'),
        dryRun: false,
        requireEncryption: true,
      }),
    ).rejects.toThrow(/backup-encryption-key-missing/);
    // Plaintext export exists; encrypted-mode restore must refuse it.
    await offsite.backupBuckets({
      source,
      dest,
      prefix: 'plain/run-1',
      dryRun: false,
    });
    const target = new offsite.MemoryBucketStore();
    await expect(
      offsite.restoreBuckets({
        source: dest,
        target,
        prefix: 'plain/run-1',
        dryRun: false,
        encryptionKey: key,
        requireEncryption: true,
      }),
    ).rejects.toThrow(/plaintext.*refused/i);
    expect(await target.listObjects('photos')).toEqual([]);
  });

  it('export-db encrypts a plaintext file, passes through an encrypted one', async () => {
    const dest = new offsite.MemoryOffsiteStore();
    const plain = Buffer.from('gzip-bytes-with-pii');
    const exported = await offsite.exportBackupFile({
      dest,
      prefix: 'enc/db-1',
      fileName: 'b.json.gz',
      body: plain,
      expectedSha256: offsite.sha256Hex(plain),
      dryRun: false,
      encryptionKey: key,
    });
    expect(exported.key).toBe('enc/db-1/database/b.json.gz.enc');
    expect(exported.encrypted).toBe(true);
    const stored = await dest.getObject(exported.key);
    expect(stored.body.includes(Buffer.from('pii'))).toBe(false);
    expect(
      jsCrypto
        .decryptBackupBuffer(stored.body, key, { context: 'db-backup' })
        .equals(plain),
    ).toBe(true);

    const already = jsCrypto.encryptBackupBuffer(plain, key, {
      context: 'db-backup',
    });
    const again = await offsite.exportBackupFile({
      dest,
      prefix: 'enc/db-2',
      fileName: 'b.json.gz.enc',
      body: already,
      dryRun: false,
      encryptionKey: key,
    });
    expect(again.key).toBe('enc/db-2/database/b.json.gz.enc');
    expect((await dest.getObject(again.key)).body.equals(already)).toBe(true);
  });
});
