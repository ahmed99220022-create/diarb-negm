/**
 * Adv4 backup/ops fixes (2026-12-21): P1-1..5 + P2-1..10.
 * Behavioural where pure (gate cancel states, build abort,
 * webhook dedupe, restore-tool policy kinds); source pins for
 * DB/transport wiring that needs a live DB/B2 to exercise.
 */
import * as fs from 'fs';
import * as path from 'path';
import { runBackupBuild, throwIfBackupCancelled } from './backup-math';
import type { BackupCancel } from './backup-math';
import {
  beginRestoreWriteGate,
  endRestoreWriteGate,
  markRestorePointOfNoReturn,
  requestRestoreCancel,
  requestRestoreCancelState,
} from './restore-write-gate';
import {
  clearBackupAlertDedupeForTests,
  dispatchBackupAlert,
  parseBackupAutomationConfig,
} from './backup-automation';

interface RestoreTool {
  isDenyOnlyPolicy: (pol: Record<string, unknown>) => boolean;
  manifestProblems: (doc: unknown) => string[];
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const restoreTool = require('../../tools/restore-backup.js') as RestoreTool;

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('adv4 P1-3 gate cancel honesty', () => {
  afterEach(() => endRestoreWriteGate());
  it('cancel before commit accepted, after point of no return too-late', () => {
    expect(requestRestoreCancelState()).toBe('not-active');
    beginRestoreWriteGate();
    expect(requestRestoreCancelState()).toBe('cancel-requested');
    endRestoreWriteGate();
    beginRestoreWriteGate();
    markRestorePointOfNoReturn();
    expect(requestRestoreCancelState()).toBe('too-late-point-of-no-return');
    expect(requestRestoreCancel()).toBe(false);
  });
  it('safety build abort interrupts via shouldAbort', async () => {
    let abort = false;
    const build = async (cancel: BackupCancel) => {
      for (let i = 0; i < 100; i++) {
        throwIfBackupCancelled(cancel);
        await new Promise((r) => setTimeout(r, 50));
      }
      return 'done';
    };
    const p = runBackupBuild(build, 60_000, () => abort);
    setTimeout(() => {
      abort = true;
    }, 120);
    await expect(p).rejects.toThrow('restore-cancelled-by-owner');
  });
  it('restore transaction checkpoints + remaining-time statement timeout', () => {
    const restore = read('backup-restore.ts');
    expect(restore).toContain('markRestorePointOfNoReturn');
    expect(restore).toContain('remainingBeforeSafety * 0.6');
    expect(restore).not.toContain('Math.max(60_000');
    expect(restore).toContain('await checkpoint()');
  });
});

describe('adv4 P1-1/P1-4/P2-9 run-all chain', () => {
  const runAll = fs.readFileSync(
    path.join(__dirname, '../../migrations/run-all.sh'),
    'utf8',
  );
  const verify = fs.readFileSync(
    path.join(__dirname, '../../migrations/verify-chain.sh'),
    'utf8',
  );
  it('money-medium orphan chained in run-all + verify-chain', () => {
    expect(runAll).toContain('  money-medium-receipt-photo-unfetchable.sql');
    expect(verify).toContain('  money-medium-receipt-photo-unfetchable.sql');
    expect(verify).toContain('  money-adv3-courier-cash-settled.sql');
    const readme = fs.readFileSync(
      path.join(__dirname, '../../migrations/README.md'),
      'utf8',
    );
    expect(readme).toContain('money-medium-receipt-photo-unfetchable.sql');
  });
  it('convergent approval is per-file name:sha256, blanket refused', () => {
    expect(runAll).toContain('",$f:$sum,"');
    expect(runAll).not.toContain(
      '"${ALLOW_CONVERGENT_CHECKSUM_CHANGE:-}" = "1"',
    );
    const precheck = fs.readFileSync(
      path.join(__dirname, '../../migrations/checksum-precheck.sh'),
      'utf8',
    );
    expect(precheck).toContain('MISMATCH-CONVERGENT');
    expect(precheck).toContain('ALLOW_CONVERGENT_CHECKSUM_CHANGE=');
  });
  it('pooler refused, lock liveness + 60s wait, own-tx files unwrapped', () => {
    expect(runAll).toContain('transaction-mode pooler');
    expect(runAll).toContain('assert_lock_alive');
    expect(runAll).toContain('-lt 600');
    expect(runAll).toContain('manages its own BEGIN/COMMIT');
  });
});

describe('adv4 P1-2 dead UI + lint scope', () => {
  it('w64UserCountsLine definition and call are gone', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    expect(html).not.toContain('w64UserCountsLine');
    expect(html).toContain('dnDeletePreviewCountsLine(preview)');
    expect(html).toContain('res.tooLate');
  });
});

describe('adv4 P1-5/P2-1/P2-2/P2-10 backup service wiring', () => {
  const svc = read('backup.service.ts');
  it('deferred safety lands local-only, watchdog sweeps all kinds', () => {
    expect(svc).toContain('deferNeedsOffsite');
    expect(svc).toContain("deferNeedsOffsite ? 'local-only' : 'ready'");
    expect(svc).toContain('retryLocalOnlyUploads');
    expect(svc).toContain('watchdog-config-invalid-');
    expect(svc).toContain('watchdog-backup-disabled-');
    expect(svc).not.toContain('Number(localOnly.attemptNo) < 3');
  });
  it('age from createdAt, incremental prune, tx re-check delete', () => {
    expect(svc).toContain('max("createdAt") FILTER (WHERE status = \'ready\')');
    expect(svc).toContain(
      'pruneForSafetyQuota(\n          opts.excludeFromPruneId,\n          1,',
    );
    expect(svc).toContain('FOR UPDATE');
  });
  it('offsite export streams chunks, never Buffer.concat of all', () => {
    expect(svc).toContain('uploadBackupStream');
    expect(svc).not.toContain(
      'Buffer.concat(chunks.map((c) => Buffer.from(c.data)))',
    );
    const offsite = read('offsite-upload.ts');
    expect(offsite).toContain('fetchPinnedPublicUrl');
    expect(offsite).not.toContain('private dnsChecked');
    expect(offsite).toContain('bodyStream: tracked()');
  });
});

describe('adv4 P2-3/P2-4 audit chain', () => {
  const chain = read('../audit-hash-chain.ts');
  it('index built concurrently before boot tx, boot verify full', () => {
    expect(chain).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_partial_chain',
    );
    expect(chain).toContain('forceFull');
    const main = read('../main.ts');
    expect(main).toContain('forceFull: true');
  });
  it('unlock failure destroys session, skipped stale is unknown', () => {
    expect(chain).toContain('pg_terminate_backend(pg_backend_pid())');
    expect(chain).toContain("'unknown'");
    expect(chain).toContain('trustworthy');
  });
});

describe('adv4 P2-5 restore tool policy kinds', () => {
  it('deny-only skip only for permissive', () => {
    expect(
      restoreTool.isDenyOnlyPolicy({
        qual: '(false)',
        permissive: 'PERMISSIVE',
      }),
    ).toBe(true);
    expect(
      restoreTool.isDenyOnlyPolicy({
        qual: '(false)',
        permissive: 'RESTRICTIVE',
      }),
    ).toBe(false);
    expect(restoreTool.isDenyOnlyPolicy({ qual: '(false)' })).toBe(false);
  });
  it('manifestProblems validates permissive value', () => {
    const doc = {
      manifest: {
        tables_count: 1,
        rows_total: 0,
        tables: [
          {
            name: 't',
            row_count: 0,
            content_sha256: 'a'.repeat(64),
            rls: { policies: [{ name: 'p', permissive: 'MAYBE' }] },
          },
        ],
      },
      tables: { t: [] },
    };
    expect(restoreTool.manifestProblems(doc).join(' ')).toContain('permissive');
  });
  it('roles before BEGIN, policies restored for rls-disabled tables', () => {
    const tool = fs.readFileSync(
      path.join(__dirname, '../../tools/restore-backup.js'),
      'utf8',
    );
    expect(tool.indexOf('CREATE ROLE')).toBeLessThan(
      tool.indexOf("await client.query('BEGIN')"),
    );
    expect(tool).toContain('AS ${kind} FOR ${cmd}');
    expect(tool).toContain('legacyPermissiveAssumed');
    const svc = read('backup.service.ts');
    expect(svc).toContain('permissive\n           FROM pg_policies');
  });
});

describe('adv4 P2-6/P2-7 webhook dedupe + pinning', () => {
  const cfg = parseBackupAutomationConfig({
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
    BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.com/x',
  });
  it('concurrent dispatch sends once; expired entries pruned', async () => {
    clearBackupAlertDedupeForTests();
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true } as Response;
    }) as typeof fetch;
    const sinks = {
      ownerNotify: () => Promise.resolve(),
      fetchFn,
      webhookUrl: 'https://hooks.example.com/x',
      nowMs: 1_000_000,
    };
    const event = { type: 'backup_failed' as const, dedupeKey: 'k1' };
    const [a, b] = await Promise.all([
      dispatchBackupAlert(event, cfg, sinks),
      dispatchBackupAlert(event, cfg, sinks),
    ]);
    expect(calls).toBe(1);
    expect([a.webhook, b.webhook].sort()).toEqual(['deduped', 'sent']);
    // 25h later the entry is pruned and it sends again.
    const c = await dispatchBackupAlert(event, cfg, {
      ...sinks,
      nowMs: 1_000_000 + 25 * 3600_000,
    });
    expect(c.webhook).toBe('sent');
    expect(calls).toBe(2);
  });
  it('real webhook path is DNS-pinned', () => {
    const automation = read('backup-automation.ts');
    expect(automation).toContain('fetchPinnedPublicUrl(sinks.webhookUrl');
    expect(automation).toContain('webhookInFlight');
    expect(automation).toContain('pruneWebhookDedupe');
  });
});

describe('adv4 P2-8 scheduler zombies', () => {
  it('daily exclusive per-task lock + interval escalation', () => {
    const sched = read('../people/subscription-scheduler.service.ts');
    expect(sched).toContain('daily-task:${name}');
    expect(sched).toContain('intervalZombies');
    expect(sched).toContain('zombie-');
  });
});
