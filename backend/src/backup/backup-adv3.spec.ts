/**
 * Adv3 backup/ops fixes (2026-12-21): P1-1..4 + P2-1..10 unit
 * coverage. Source assertions pin the wiring that needs a live DB
 * to exercise (local-only retention, watchdog, run-all lock).
 */
import * as fs from 'fs';
import * as path from 'path';
import { parseOpsBool, opsBool } from '../env-bool';
import { assertProductionConfig } from '../prod-env';
import { isPublicHostLiteral } from '../ssrf-guard';
import {
  parseBackupMaxMinutes,
  parseBackupQuotaBytes,
  parseRestoreGateMaxMinutes,
} from './backup-math';
import {
  beginRestoreWriteGate,
  endRestoreWriteGate,
  requestRestoreCancel,
  assertRestoreGateWithinDeadline,
  restoreWriteGateMiddleware,
} from './restore-write-gate';
import {
  clearBackupAlertDedupeForTests,
  dispatchBackupAlert,
  parseBackupAutomationConfig,
} from './backup-automation';
import { OffsiteUploader } from './offsite-upload';
import { runWithSchedulerTaskTimeout } from '../people/subscription-scheduler.service';

interface RestoreTool {
  restoreConnectionConfig: (
    url: string,
    opts?: { allowInsecureRemote?: boolean },
  ) => { ssl: unknown; insecure?: boolean };
  missingPolicyRoles: (doc: unknown, existing: string[]) => string[];
  isDenyOnlyPolicy: (pol: Record<string, unknown>) => boolean;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const restoreTool = require('../../tools/restore-backup.js') as RestoreTool;

const validProd = {
  NODE_ENV: 'production',
  PLATFORM_BACKUP_ENABLED: 'true',
  BACKUP_ENCRYPTION_REQUIRED: 'true',
  BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
  JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8',
  DATABASE_URL: 'postgresql://u:p@db.example.com:5432/db?sslmode=verify-full',
  GMAIL_CLIENT_ID: 'a',
  GMAIL_CLIENT_SECRET: 'b',
  GMAIL_REFRESH_TOKEN: 'c',
};

describe('adv3 P1-1/P2-1 ops bool + prod gate', () => {
  it('parseOpsBool accepts spellings, rejects typo', () => {
    expect(parseOpsBool(undefined)).toEqual({ state: 'unset' });
    expect(parseOpsBool(' TRUE ')).toEqual({ state: 'value', value: true });
    expect(parseOpsBool('off')).toEqual({ state: 'value', value: false });
    expect(parseOpsBool('flase')).toEqual({ state: 'invalid' });
    expect(opsBool({ SEED: 'FALSE' }, 'SEED', true)).toBe(false);
    expect(opsBool({ MAIL_SECURE: 'TRUE' }, 'MAIL_SECURE', false)).toBe(true);
  });
  it('prod gate refuses typo SCHEDULER_ENABLED/SEED/MAIL_SECURE', () => {
    expect(() => assertProductionConfig(validProd as never)).not.toThrow();
    for (const k of ['SCHEDULER_ENABLED', 'SEED', 'MAIL_SECURE']) {
      expect(() =>
        assertProductionConfig({ ...validProd, [k]: 'flase' }),
      ).toThrow(new RegExp(k));
    }
    // API-only replica stays legal.
    expect(() =>
      assertProductionConfig({
        ...validProd,
        SCHEDULER_ENABLED: 'false',
      }),
    ).not.toThrow();
  });
  it('prod gate refuses DB_POOL_MODE typo + bad numerics', () => {
    expect(() =>
      assertProductionConfig({ ...validProd, DB_POOL_MODE: 'sesion' }),
    ).toThrow(/DB_POOL_MODE/);
    expect(() =>
      assertProductionConfig({
        ...validProd,
        BACKUP_MAX_MINUTES: '9999',
      }),
    ).toThrow(/BACKUP_MAX_MINUTES/);
    expect(() =>
      assertProductionConfig({
        ...validProd,
        BACKUP_DB_QUOTA_BYTES: '0',
      }),
    ).toThrow(/BACKUP_DB_QUOTA_BYTES/);
    expect(() =>
      assertProductionConfig({
        ...validProd,
        RESTORE_GATE_MAX_MINUTES: '1',
      }),
    ).toThrow(/RESTORE_GATE_MAX_MINUTES/);
  });
  it('numeric parsers are fail-closed with ranges', () => {
    expect(parseBackupMaxMinutes(undefined)).toBe(30);
    expect(parseBackupMaxMinutes('120')).toBe(120);
    expect(() => parseBackupMaxMinutes('121')).toThrow(/BACKUP_MAX_MINUTES/);
    expect(() => parseBackupMaxMinutes('abc')).toThrow(/BACKUP_MAX_MINUTES/);
    expect(() => parseBackupMaxMinutes('0')).toThrow(/BACKUP_MAX_MINUTES/);
    expect(parseBackupQuotaBytes(undefined)).toBe(500 * 1024 * 1024);
    expect(() => parseBackupQuotaBytes('1024')).toThrow(
      /BACKUP_DB_QUOTA_BYTES/,
    );
    expect(parseRestoreGateMaxMinutes(undefined)).toBe(45);
    expect(() => parseRestoreGateMaxMinutes('4')).toThrow(
      /RESTORE_GATE_MAX_MINUTES/,
    );
  });
});

describe('adv3 P2-5 public host literal + endpoint gate', () => {
  it('isPublicHostLiteral', () => {
    expect(isPublicHostLiteral('s3.eu-central-003.backblazeb2.com')).toBe(true);
    expect(isPublicHostLiteral('8.8.8.8')).toBe(true);
    expect(isPublicHostLiteral('127.0.0.1')).toBe(false);
    expect(isPublicHostLiteral('10.0.0.5')).toBe(false);
    expect(isPublicHostLiteral('169.254.169.254')).toBe(false);
    expect(isPublicHostLiteral('localhost')).toBe(false);
    expect(isPublicHostLiteral('db.internal')).toBe(false);
    expect(isPublicHostLiteral('metadata')).toBe(false);
  });
  it('prod gate refuses internal offsite/webhook endpoints', () => {
    expect(() =>
      assertProductionConfig({
        ...validProd,
        BACKUP_OFFSITE_ENABLED: 'true',
        BACKUP_OFFSITE_ENDPOINT: 'https://127.0.0.1:9000',
        BACKUP_OFFSITE_BUCKET: 'b',
        BACKUP_OFFSITE_REGION: 'eu',
        BACKUP_OFFSITE_ACCESS_KEY_ID: 'k',
        BACKUP_OFFSITE_SECRET_ACCESS_KEY: 's',
      }),
    ).toThrow(/BACKUP_OFFSITE_ENDPOINT/);
    expect(() =>
      assertProductionConfig({
        ...validProd,
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.internal/x',
      }),
    ).toThrow(/BACKUP_ALERT_WEBHOOK_URL/);
  });
});

describe('adv3 P1-3 restore gate deadline/cancel', () => {
  afterEach(() => endRestoreWriteGate());
  it('deadline checkpoint throws coded error; cancel too', () => {
    beginRestoreWriteGate(Date.now() - 46 * 60_000);
    let code1 = '';
    try {
      assertRestoreGateWithinDeadline();
    } catch (e) {
      code1 = (e as { code?: string }).code ?? '';
    }
    expect(code1).toBe('restore-gate-deadline-exceeded');
    endRestoreWriteGate();
    beginRestoreWriteGate();
    expect(requestRestoreCancel()).toBe(true);
    let code2 = '';
    try {
      assertRestoreGateWithinDeadline();
    } catch (e) {
      code2 = (e as { code?: string }).code ?? '';
    }
    expect(code2).toBe('restore-cancelled-by-owner');
  });
  it('middleware exempts restore-cancel, blocks other writes', () => {
    beginRestoreWriteGate();
    const mw = restoreWriteGateMiddleware();
    const run = (method: string, url: string) => {
      let status = 0;
      let nexted = false;
      const res = {
        set: () => res,
        status: (c: number) => {
          status = c;
          return res;
        },
        json: () => res,
      };
      mw({ method, url }, res, () => {
        nexted = true;
      });
      return { status, nexted };
    };
    expect(run('POST', '/admin/backups/restore-cancel').nexted).toBe(true);
    expect(run('POST', '/orders').status).toBe(503);
    expect(run('GET', '/orders').nexted).toBe(true);
  });
});

describe('adv3 P2-4 webhook dedupe', () => {
  it('same alert deduped for 24h on success; failure retries after 15m', async () => {
    clearBackupAlertDedupeForTests();
    let calls = 0;
    let failNext = false;
    const cfg = parseBackupAutomationConfig({
      BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
      BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.com/x',
    });
    const sinks = (nowMs: number) =>
      ({
        ownerNotify: () => Promise.resolve(),
        webhookUrl: 'https://hooks.example.com/x',
        nowMs,
        fetchFn: () => {
          calls++;
          return Promise.resolve({
            ok: !failNext,
            status: failNext ? 500 : 200,
          });
        },
      }) as never;
    const ev = { type: 'backup_nightly_missing', dedupeKey: 'k1' } as never;
    const a = await dispatchBackupAlert(ev, cfg, sinks(1_000_000));
    const b = await dispatchBackupAlert(ev, cfg, sinks(1_060_000));
    expect(a.webhook).toBe('sent');
    expect(b.webhook).toBe('deduped');
    expect(calls).toBe(1);
    // Failure: deduped inside 15m, retried after.
    clearBackupAlertDedupeForTests();
    failNext = true;
    const c = await dispatchBackupAlert(ev, cfg, sinks(2_000_000));
    const d = await dispatchBackupAlert(ev, cfg, sinks(2_060_000));
    failNext = false;
    const e = await dispatchBackupAlert(
      ev,
      cfg,
      sinks(2_000_000 + 16 * 60_000),
    );
    expect(c.webhook).toBe('failed');
    expect(d.webhook).toBe('deduped');
    expect(e.webhook).toBe('sent');
    expect(calls).toBe(3);
    clearBackupAlertDedupeForTests();
  });
});

describe('adv3 P2-10 offsite listing truncation', () => {
  it('listKeys throws on truncated listing instead of partial retention', async () => {
    const page =
      '<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>' +
      '<NextContinuationToken>tok</NextContinuationToken>' +
      '<Contents><Key>a.enc</Key></Contents></ListBucketResult>';
    const up = new OffsiteUploader(
      {
        endpoint: 'https://s3.example.com',
        bucket: 'b',
        region: 'eu',
        accessKeyId: 'k',
        secretAccessKey: 's',
        forcePathStyle: true,
      },
      () => Promise.resolve(new Response(page, { status: 200 })),
    );
    await expect(up.listKeys('p/', 2)).rejects.toThrow(/list-truncated/);
  });
});

describe('adv3 P2-6 scheduler zombie hold', () => {
  it('exclusive timeout holds until zombie settles; onTimeout fires first', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const order: string[] = [];
    const p = runWithSchedulerTaskTimeout(
      'adv3-zombie',
      async () => {
        await gate;
        order.push('settled');
      },
      20,
      {
        holdUntilSettled: true,
        onTimeout: () => order.push('timeout-notified'),
      },
    );
    const assertion = expect(p).rejects.toThrow(/timed out/);
    await new Promise((r) => setTimeout(r, 60));
    expect(order).toEqual(['timeout-notified']); // still held
    release();
    await assertion;
    expect(order).toEqual(['timeout-notified', 'settled']);
  });
});

describe('adv3 P1-2/P2-8 restore tool helpers', () => {
  it('SSL config: loopback plain ok, remote needs TLS', () => {
    expect(
      restoreTool.restoreConnectionConfig('postgres://u:p@127.0.0.1:5432/db')
        .ssl,
    ).toBe(false);
    expect(() =>
      restoreTool.restoreConnectionConfig('postgres://u:p@db.example.com/db'),
    ).toThrow(/without TLS refused/);
    expect(
      restoreTool.restoreConnectionConfig(
        'postgres://u:p@db.example.com/db?sslmode=verify-full',
      ).ssl,
    ).toEqual({ rejectUnauthorized: true });
    expect(
      restoreTool.restoreConnectionConfig('postgres://u:p@db.example.com/db', {
        allowInsecureRemote: true,
      }).insecure,
    ).toBe(true);
  });
  it('missing policy roles + deny-only detection', () => {
    const doc = {
      manifest: {
        tables: [
          {
            name: 't',
            rls: {
              policies: [
                { name: 'p1', roles: '{anon,authenticated}', qual: 'false' },
                { name: 'p2', roles: '{public}', qual: 'true' },
              ],
            },
          },
        ],
      },
    };
    expect(restoreTool.missingPolicyRoles(doc, ['authenticated'])).toEqual([
      'anon',
    ]);
    expect(
      restoreTool.isDenyOnlyPolicy({
        qual: '(false)',
        permissive: 'PERMISSIVE',
      }),
    ).toBe(true);
    // adv4 P2-5: legacy unknown kind is not safe to skip.
    expect(restoreTool.isDenyOnlyPolicy({ qual: '(false)' })).toBe(false);
    expect(restoreTool.isDenyOnlyPolicy({ qual: 'true' })).toBe(false);
    expect(restoreTool.isDenyOnlyPolicy({})).toBe(false);
  });
});

describe('adv3 wiring (source pins)', () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, rel), 'utf8');
  it('local-only kept, safety deferred, watchdog, retention caps', () => {
    const svc = read('backup.service.ts');
    expect(svc).toContain("status = 'local-only'");
    expect(svc).toContain('createSafetyBackup');
    expect(svc).toContain('watchdogTick');
    expect(svc).toContain('local-only-retry-gap');
    const restore = read('backup-restore.ts');
    expect(restore).toContain("['ready', 'local-only']");
    expect(restore).toContain('exportExistingBackup');
    expect(restore).toContain('assertRestoreGateWithinDeadline');
    const main = read('../main.ts');
    expect(main).toContain('watchdogTick');
    const runAll = fs.readFileSync(
      path.join(__dirname, '../../migrations/run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('dn-run-all-migrations');
    expect(runAll).toContain('ALLOW_CONVERGENT_CHECKSUM_CHANGE');
    expect(runAll).toContain('ON_ERROR_STOP=1 -1');
    const tool = fs.readFileSync(
      path.join(__dirname, '../../tools/restore-backup.js'),
      'utf8',
    );
    expect(tool).toContain('missingPolicyRoles');
    expect(tool).toContain('allow-missing-objects');
    expect(tool).toContain('RLS forced on');
  });
});
