// Adversarial audit 2 (2026-12-21) — backup/ops negative tests:
// env normalization gate-vs-runtime, decrypt-only OLD key, audit
// anchor truncation detection, stale verification state, restore
// write gate, B2 lifecycle explicit state. No DB/HTTP.
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { envBool, parseEnvBool } from '../env-bool';
import { assertProductionConfig } from '../prod-env';
import {
  decryptBackupBufferWithKeys,
  encryptBackupBuffer,
  encryptionRequiredFromEnv,
  loadBackupKeysFromEnv,
} from './backup-crypto';
import {
  backupAutomationStatus,
  parseBackupAutomationConfig,
} from './backup-automation';
import { parseOffsiteDestination } from './offsite-upload';
import {
  AUDIT_GENESIS_HASH,
  auditChainVerificationStatus,
  verifyAuditChain,
} from '../audit-hash-chain';
import {
  beginRestoreWriteGate,
  endRestoreWriteGate,
  restoreWriteGateMiddleware,
} from './restore-write-gate';

const b64 = (b: Buffer) => b.toString('base64');

describe('env normalization: gate and runtime agree', () => {
  it('TRUE/True/ true parse true; yes/1/on are invalid, never silent false', () => {
    for (const v of ['TRUE', 'True', ' true ', 'true'])
      expect(parseEnvBool(v)).toEqual({ state: 'value', value: true });
    for (const v of ['FALSE', 'false'])
      expect(parseEnvBool(v)).toEqual({ state: 'value', value: false });
    for (const v of ['yes', '1', 'on', 'tru', 'enabled'])
      expect(parseEnvBool(v)).toEqual({ state: 'invalid' });
    expect(() =>
      envBool({ PLATFORM_BACKUP_ENABLED: 'yes' }, 'PLATFORM_BACKUP_ENABLED'),
    ).toThrow(/PLATFORM_BACKUP_ENABLED must be exactly 'true' or 'false'/);
    expect(
      encryptionRequiredFromEnv({
        BACKUP_ENCRYPTION_REQUIRED: 'TRUE',
      }),
    ).toBe(true);
    expect(() =>
      encryptionRequiredFromEnv({
        BACKUP_ENCRYPTION_REQUIRED: 'yes',
      }),
    ).toThrow(/backup-env-invalid/);
  });

  const validProd = {
    NODE_ENV: 'production',
    JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
    DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
    MAIL_HOST: 'smtp.example.com',
    BACKUP_ENCRYPTION_KEY: b64(randomBytes(32)),
  };
  it('boot gate accepts TRUE exactly like runtime', () => {
    expect(() =>
      assertProductionConfig({
        ...validProd,
        PLATFORM_BACKUP_ENABLED: 'TRUE',
        BACKUP_ENCRYPTION_REQUIRED: 'True',
      }),
    ).not.toThrow();
  });
  it('boot gate refuses typo switches naming the variable + Railway hint', () => {
    expect(() =>
      assertProductionConfig({
        ...validProd,
        PLATFORM_BACKUP_ENABLED: 'yes',
        BACKUP_ENCRYPTION_REQUIRED: 'true',
      }),
    ).toThrow(
      /PLATFORM_BACKUP_ENABLED must be exactly[\s\S]*Required in Railway before publishing/,
    );
    expect(() =>
      assertProductionConfig({
        ...validProd,
        PLATFORM_BACKUP_ENABLED: 'true',
        BACKUP_ENCRYPTION_REQUIRED: 'true',
        BACKUP_OFFSITE_RETENTION_ENABLED: 'maybe',
      }),
    ).toThrow(/BACKUP_OFFSITE_RETENTION_ENABLED must be exactly/);
  });
  it('automation config collects invalid bools as errors (fail closed)', () => {
    const cfg = parseBackupAutomationConfig({
      PLATFORM_BACKUP_ENABLED: 'TRUE',
      BACKUP_OFFSITE_ENABLED: 'yes',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.errors).toContain('invalid-backup_offsite_enabled');
  });
  it('force-path-style invalid refuses instead of defaulting', () => {
    expect(() =>
      parseOffsiteDestination({
        BACKUP_OFFSITE_ENDPOINT: 'https://s3.example.com',
        BACKUP_OFFSITE_BUCKET: 'bucket-1',
        BACKUP_OFFSITE_REGION: 'eu-central-003',
        BACKUP_OFFSITE_ACCESS_KEY_ID: 'k',
        BACKUP_OFFSITE_SECRET_ACCESS_KEY: 's',
        BACKUP_OFFSITE_FORCE_PATH_STYLE: 'FALSE',
      }),
    ).not.toThrow();
    expect(() =>
      parseOffsiteDestination({
        BACKUP_OFFSITE_ENDPOINT: 'https://s3.example.com',
        BACKUP_OFFSITE_BUCKET: 'bucket-1',
        BACKUP_OFFSITE_REGION: 'eu-central-003',
        BACKUP_OFFSITE_ACCESS_KEY_ID: 'k',
        BACKUP_OFFSITE_SECRET_ACCESS_KEY: 's',
        BACKUP_OFFSITE_FORCE_PATH_STYLE: 'yes',
      }),
    ).toThrow(/BACKUP_OFFSITE_FORCE_PATH_STYLE/);
  });
});

describe('decrypt-only OLD key', () => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const plain = Buffer.from('backup-payload');
  it('old backup decrypts via OLD; new backup via current', () => {
    const oldEnc = encryptBackupBuffer(plain, oldKey, {
      context: 'db-backup',
    });
    const newEnc = encryptBackupBuffer(plain, newKey, {
      context: 'db-backup',
    });
    const keys = { current: newKey, old: oldKey };
    expect(
      decryptBackupBufferWithKeys(oldEnc, keys, { context: 'db-backup' }),
    ).toEqual(plain);
    expect(
      decryptBackupBufferWithKeys(newEnc, keys, { context: 'db-backup' }),
    ).toEqual(plain);
  });
  it('without OLD configured the old backup refuses closed', () => {
    const oldEnc = encryptBackupBuffer(plain, oldKey, {
      context: 'db-backup',
    });
    expect(() =>
      decryptBackupBufferWithKeys(
        oldEnc,
        { current: newKey, old: null },
        { context: 'db-backup' },
      ),
    ).toThrow(/wrong key/);
  });
  it('OLD == current and OLD without current are config errors', () => {
    expect(() =>
      loadBackupKeysFromEnv({
        BACKUP_ENCRYPTION_KEY: b64(newKey),
        BACKUP_ENCRYPTION_KEY_OLD: b64(newKey),
      }),
    ).toThrow(/must differ/);
    expect(() =>
      loadBackupKeysFromEnv({
        BACKUP_ENCRYPTION_KEY_OLD: b64(oldKey),
      }),
    ).toThrow(/decrypt-only/);
    const keys = loadBackupKeysFromEnv({
      BACKUP_ENCRYPTION_KEY: b64(newKey),
      BACKUP_ENCRYPTION_KEY_OLD: b64(oldKey),
    });
    expect(keys.current?.equals(newKey)).toBe(true);
    expect(keys.old?.equals(oldKey)).toBe(true);
  });
});

describe('audit anchor truncation detection', () => {
  function fakeDs(opts: {
    headSeq: string;
    headHash: string;
    anchorSeq?: string;
    anchorHash?: string;
    rows?: Array<Record<string, unknown>>;
    anchorRowHash?: string;
  }) {
    return {
      query: (sql: string) => {
        if (sql.includes('"seq" IS NULL')) return Promise.resolve([{ n: '0' }]);
        if (sql.includes('to_regclass'))
          return Promise.resolve([{ reg: 'audit_chain_anchor' }]);
        if (sql.includes('FROM public.audit_chain_anchor'))
          return Promise.resolve(
            opts.anchorSeq
              ? [{ seq: opts.anchorSeq, last_hash: opts.anchorHash }]
              : [],
          );
        if (sql.includes('audit_chain_head'))
          return Promise.resolve([
            { last_hash: opts.headHash, last_seq: opts.headSeq },
          ]);
        if (sql.includes('SELECT "entryHash" FROM public.audit_log'))
          return Promise.resolve(
            opts.anchorRowHash ? [{ entryHash: opts.anchorRowHash }] : [],
          );
        return Promise.resolve(opts.rows ?? []);
      },
    } as never;
  }
  const h1 = 'a'.repeat(64);
  const row1 = {
    seq_text: '1',
    prevHash: AUDIT_GENESIS_HASH,
    entryHash: h1,
    recomputed: h1,
  };
  it('rewound head+tail agreeing with each other still breaks vs anchor', async () => {
    // Chain truncated to seq 1, head rewound to match — the old
    // snapshot-trusting verifier called this clean.
    const r = await verifyAuditChain(
      fakeDs({
        headSeq: '1',
        headHash: h1,
        anchorSeq: '5',
        anchorHash: 'b'.repeat(64),
        rows: [row1],
      }),
    );
    expect(r.chainOk).toBe(false);
    expect(r.reason).toMatch(/rewound behind the last verification anchor/);
  });
  it('hash at anchor seq swapped breaks', async () => {
    const r = await verifyAuditChain(
      fakeDs({
        headSeq: '1',
        headHash: h1,
        anchorSeq: '1',
        anchorHash: 'b'.repeat(64),
        anchorRowHash: h1,
        rows: [row1],
      }),
    );
    expect(r.chainOk).toBe(false);
    expect(r.reason).toMatch(/anchor/);
  });
  it('head ahead of verified tail (concurrent appends) is fine', async () => {
    const r = await verifyAuditChain(
      fakeDs({
        headSeq: '2',
        headHash: 'c'.repeat(64),
        anchorSeq: '1',
        anchorHash: h1,
        anchorRowHash: h1,
        rows: [row1],
      }),
      { toSeq: 1, toHash: h1 },
    );
    expect(r.chainOk).toBe(true);
  });
});

describe('stale verification state', () => {
  it('old verdict is stale with age; unknown is stale', async () => {
    const now = new Date('2026-12-21T12:00:00Z');
    const ds = {
      query: () =>
        Promise.resolve([
          {
            verify_status: 'verified',
            verify_checked_at: '2026-12-20T00:00:00Z',
            verify_broken_at_seq: null,
            verify_legacy_rows: '0',
            verify_last_seq: '3',
            verify_full_at: '2026-12-20T00:00:00Z',
            anchor_seq: '3',
          },
        ]),
    } as never;
    const st = await auditChainVerificationStatus(ds, now);
    expect(st.status).toBe('verified');
    expect(st.stale).toBe(true);
    expect(st.ageSeconds).toBe(36 * 3600);
    const bad = {
      query: () => Promise.reject(new Error('down')),
    } as never;
    expect(await auditChainVerificationStatus(bad, now)).toMatchObject({
      status: 'unknown',
      stale: true,
    });
  });
});

describe('restore write gate + lifecycle state + boot order', () => {
  afterEach(() => endRestoreWriteGate());
  it('writes get explicit 503 while gate held; reads pass', () => {
    const mw = restoreWriteGateMiddleware();
    const run = (method: string, path: string) => {
      let nexted = false;
      let status = 0;
      let body: unknown;
      mw(
        { method, path },
        {
          set: () => undefined,
          status: (code: number) => {
            status = code;
            return {
              json: (b: unknown) => {
                body = b;
              },
            };
          },
        },
        () => {
          nexted = true;
        },
      );
      return { nexted, status, body };
    };
    expect(run('POST', '/orders').nexted).toBe(true);
    beginRestoreWriteGate();
    const blocked = run('POST', '/orders');
    expect(blocked.nexted).toBe(false);
    expect(blocked.status).toBe(503);
    expect(JSON.stringify(blocked.body)).toContain('restore-in-progress');
    expect(run('GET', '/orders').nexted).toBe(true);
    endRestoreWriteGate();
    expect(run('POST', '/orders').nexted).toBe(true);
  });
  it('B2 bucket lifecycle is explicit unmanaged state, not silent', () => {
    const st = backupAutomationStatus({});
    expect(st.offsiteBucketLifecycle).toBe('unmanaged-owner-decision-pending');
    expect(st.oldKeyConfigured).toBe(false);
  });
  it('chain verification is scheduled after listen, not before', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const listenAt = main.indexOf('await app.listen(port)');
    const verifyAt = main.indexOf('void runAuditChainVerification');
    expect(listenAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeGreaterThan(listenAt);
    expect(main).toContain('restoreWriteGateMiddleware()');
  });
});
