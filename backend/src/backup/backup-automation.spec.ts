// Phase 5 Team A — backup automation foundations (all OFF by default).
// Synthetic env objects / rows / fetch only: no real key, destination,
// webhook, DB or media is touched.
import {
  backupAutomationStatus,
  clearBackupAlertDedupeForTests,
  dispatchBackupAlert,
  isoWeekKey,
  offsiteExportPlan,
  parseBackupAutomationConfig,
  scheduledNightlyDecision,
  tieredRetentionPlan,
} from './backup-automation';
import type { RetentionRow } from './backup-automation';

const env = (o: Record<string, string> = {}) => o as NodeJS.ProcessEnv;

describe('backup automation config — defaults OFF, legacy behaviour', () => {
  it('empty env: disabled, 03:00/04:00 Cairo, keep 7/4/3 tiers OFF, no errors', () => {
    const c = parseBackupAutomationConfig(env());
    expect(c.enabled).toBe(false);
    expect(c.schedule).toEqual({ hourCairo: 3, alertHourCairo: 4 });
    expect(c.retention).toEqual({
      tiersEnabled: false,
      dailyKeep: 7,
      weeklyKeep: 4,
      monthlyKeep: 3,
    });
    expect(c.offsite).toMatchObject({
      enabled: false,
      required: false,
      configured: false,
    });
    expect(c.alerts).toEqual({
      webhookEnabled: false,
      webhookConfigured: false,
    });
    expect(c.keyCustody).toEqual({
      keyConfigured: false,
      bothKeyVarsSet: false,
      oldKeyConfigured: false,
    });
    expect(c.errors).toEqual([]);
  });
  it('status summary leaks no values (no URL/bucket/key/prefix)', () => {
    const s = backupAutomationStatus(
      env({
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/secret-path',
        BACKUP_OFFSITE_BUCKET: 'secret-bucket',
        BACKUP_ENCRYPTION_KEY: 'synthetic-not-a-real-key',
        BACKUP_OFFSITE_PREFIX: 'secret-prefix',
      }),
    );
    const json = JSON.stringify(s);
    expect(json).not.toContain('secret');
    expect(json).not.toContain('example.invalid');
    expect(s.keyConfigured).toBe(true);
    expect(s.alertWebhookConfigured).toBe(true);
  });
  it('invalid hours / retention bounds are error codes, defaults kept', () => {
    const c = parseBackupAutomationConfig(
      env({
        BACKUP_NIGHTLY_HOUR_CAIRO: '24',
        BACKUP_RETENTION_DAILY_KEEP: '0',
        BACKUP_RETENTION_WEEKLY_KEEP: 'x',
        BACKUP_RETENTION_MONTHLY_KEEP: '99',
      }),
    );
    expect(c.schedule.hourCairo).toBe(3);
    expect(c.retention.dailyKeep).toBe(7);
    expect(c.errors).toEqual(
      expect.arrayContaining([
        'out-of-range-backup_nightly_hour_cairo',
        'out-of-range-backup_retention_daily_keep',
        'invalid-backup_retention_weekly_keep',
        'out-of-range-backup_retention_monthly_keep',
      ]),
    );
  });
  it('alert hour must be after schedule hour', () => {
    const c = parseBackupAutomationConfig(
      env({
        BACKUP_NIGHTLY_HOUR_CAIRO: '5',
        BACKUP_NIGHTLY_ALERT_HOUR_CAIRO: '5',
      }),
    );
    expect(c.errors).toContain('alert-hour-not-after-schedule-hour');
    const ok = parseBackupAutomationConfig(
      env({ BACKUP_NIGHTLY_HOUR_CAIRO: '5' }),
    );
    expect(ok.schedule).toEqual({ hourCairo: 5, alertHourCairo: 6 });
    expect(ok.errors).toEqual([]);
  });
  it('offsite required/enabled without full config or encryption fails closed', () => {
    expect(
      parseBackupAutomationConfig(env({ BACKUP_OFFSITE_REQUIRED: 'true' }))
        .errors,
    ).toContain('offsite-required-but-not-enabled');
    expect(
      parseBackupAutomationConfig(env({ BACKUP_OFFSITE_ENABLED: 'true' }))
        .errors,
    ).toEqual(
      expect.arrayContaining([
        'offsite-enabled-but-incomplete-config',
        'offsite-requires-encryption-required',
      ]),
    );
  });
  it('fully configured offsite (synthetic names) + encryption required = no errors', () => {
    const c = parseBackupAutomationConfig(
      env({
        BACKUP_OFFSITE_ENABLED: 'true',
        BACKUP_OFFSITE_REQUIRED: 'true',
        BACKUP_OFFSITE_ENDPOINT: 'https://s3.example.invalid',
        BACKUP_OFFSITE_BUCKET: 'b',
        BACKUP_OFFSITE_REGION: 'r',
        BACKUP_OFFSITE_ACCESS_KEY_ID: 'synthetic-id',
        BACKUP_OFFSITE_SECRET_ACCESS_KEY: 'synthetic-secret',
        BACKUP_ENCRYPTION_REQUIRED: 'true',
        BACKUP_ENCRYPTION_KEY_FILE: '/nonexistent/synthetic.key',
      }),
    );
    expect(c.errors).toEqual([]);
    expect(c.offsite.configured).toBe(true);
  });
  it('webhook must be https without embedded credentials', () => {
    for (const url of [
      'http://hooks.example.invalid/x',
      'https://user:pass@hooks.example.invalid/x',
      'not-a-url',
    ]) {
      const c = parseBackupAutomationConfig(
        env({
          BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
          BACKUP_ALERT_WEBHOOK_URL: url,
        }),
      );
      expect(c.errors).toContain(
        'alert-webhook-enabled-but-not-https-configured',
      );
    }
  });
  it('key custody: both vars / required-without-key are errors, presence only', () => {
    expect(
      parseBackupAutomationConfig(
        env({
          BACKUP_ENCRYPTION_KEY: 'synthetic',
          BACKUP_ENCRYPTION_KEY_FILE: '/x',
        }),
      ).errors,
    ).toContain('both-backup-key-vars-set');
    expect(
      parseBackupAutomationConfig(
        env({
          BACKUP_ENCRYPTION_REQUIRED: 'true',
        }),
      ).errors,
    ).toContain('encryption-required-but-no-key-configured');
  });
  it('traversal prefix refused and replaced by safe default', () => {
    const c = parseBackupAutomationConfig(
      env({ BACKUP_OFFSITE_PREFIX: '../etc' }),
    );
    expect(c.offsite.prefix).toBe('diarb-negm');
    expect(c.errors).toContain('invalid-backup-offsite-prefix');
  });
});

describe('scheduled nightly decision honours configured Cairo hours', () => {
  const fresh = {
    hasTonight: false,
    failedAttempts: 0,
    lastFailedAtMs: null,
    quotaBlocked: false,
  };
  it('custom 05:00 schedule: wait at 04:00 Cairo, create at 05:00 (winter UTC+2)', () => {
    const c = parseBackupAutomationConfig(
      env({ BACKUP_NIGHTLY_HOUR_CAIRO: '5' }),
    );
    expect(
      scheduledNightlyDecision(new Date('2026-01-15T02:00:00Z'), fresh, c)
        .action,
    ).toBe('wait');
    expect(
      scheduledNightlyDecision(new Date('2026-01-15T03:00:00Z'), fresh, c),
    ).toEqual({ action: 'create', attemptNo: 1 });
  });
  it('default schedule unchanged (03:00 Cairo)', () => {
    const c = parseBackupAutomationConfig(env());
    expect(
      scheduledNightlyDecision(new Date('2026-01-15T00:59:00Z'), fresh, c)
        .action,
    ).toBe('wait');
    expect(
      scheduledNightlyDecision(new Date('2026-01-15T01:00:00Z'), fresh, c)
        .action,
    ).toBe('create');
  });
});

describe('tiered GFS retention', () => {
  const row = (
    id: string,
    date: string,
    kind = 'nightly',
    status = 'ready',
  ): RetentionRow => ({ id, kind, status, nightlyDateCairo: date });
  // 90 consecutive synthetic nightlies, newest first: 2026-12-14 .. 2026-09-16
  const rows: RetentionRow[] = Array.from({ length: 90 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 11, 14) - i * 86_400_000);
    return row(`n${i}`, d.toISOString().slice(0, 10));
  });
  it('keeps 7 daily + weekly/monthly anchors, victims are the rest', () => {
    const plan = tieredRetentionPlan(rows, {
      dailyKeep: 7,
      weeklyKeep: 4,
      monthlyKeep: 3,
    });
    const keptIds = Object.keys(plan.kept);
    // daily 7; weekly anchors for 4 distinct ISO weeks (some overlap
    // daily); monthly anchors Dec/Nov/Oct (Dec overlaps daily).
    expect(keptIds.length).toBeGreaterThan(7);
    expect(keptIds.length).toBeLessThanOrEqual(7 + 4 + 3);
    expect(plan.victims.length).toBe(90 - keptIds.length);
    expect(plan.kept['n0']).toContain('daily');
    expect(plan.victims).not.toContain('n0');
    // Oldest (September) is beyond 3 monthly anchors -> victim.
    expect(plan.victims).toContain('n89');
    // A November anchor survives via monthly even outside daily/weekly.
    const nov = rows.find((r) =>
      String(r.nightlyDateCairo).startsWith('2026-11'),
    );
    expect(plan.kept[nov!.id]).toContain('monthly');
  });
  it('manual/running/failed and unparseable-date rows are never victims', () => {
    const mixed = [
      ...rows,
      row('manual1', '2026-01-01', 'manual'),
      row('running1', '2026-12-14', 'nightly', 'running'),
      row('failed1', '2026-12-13', 'nightly', 'failed'),
      {
        id: 'nodate',
        kind: 'nightly',
        status: 'ready',
        nightlyDateCairo: null,
      },
    ];
    const plan = tieredRetentionPlan(mixed, {
      dailyKeep: 7,
      weeklyKeep: 4,
      monthlyKeep: 3,
    });
    for (const id of ['manual1', 'running1', 'failed1', 'nodate']) {
      expect(plan.victims).not.toContain(id);
      expect(plan.kept[id]).toContain('protected');
    }
  });
  it('weekly/monthly zero = daily-only; newest always survives', () => {
    const plan = tieredRetentionPlan(rows, {
      dailyKeep: 7,
      weeklyKeep: 0,
      monthlyKeep: 0,
    });
    expect(Object.keys(plan.kept).length).toBe(7);
    expect(plan.victims.length).toBe(83);
    const one = tieredRetentionPlan(rows.slice(0, 1), {
      dailyKeep: 1,
      weeklyKeep: 0,
      monthlyKeep: 0,
    });
    expect(one.victims).toEqual([]);
  });
  it('isoWeekKey: Mon-start ISO weeks across year boundary', () => {
    expect(isoWeekKey('2026-12-14')).toBe('2026-W51'); // Monday
    expect(isoWeekKey('2027-01-01')).toBe('2026-W53'); // Friday
    expect(isoWeekKey('garbage')).toBeNull();
  });
});

describe('offsite export plan — OFF / refuse / plan', () => {
  const input = {
    backupId: 'synthetic-id',
    sizeBytes: 1234,
    encrypted: true,
    fileName:
      'diarb-negm-backup-nightly-20261214-030000-cairo-abcd1234.json.gz.enc',
    sha256: 'a'.repeat(64),
    keyId: '0123456789abcdef',
  };
  const onEnv = env({
    BACKUP_OFFSITE_ENABLED: 'true',
    BACKUP_OFFSITE_ENDPOINT: 'https://s3.example.invalid',
    BACKUP_OFFSITE_BUCKET: 'b',
    BACKUP_OFFSITE_REGION: 'r',
    BACKUP_OFFSITE_ACCESS_KEY_ID: 'synthetic-id',
    BACKUP_OFFSITE_SECRET_ACCESS_KEY: 'synthetic-secret',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY_FILE: '/nonexistent/synthetic.key',
  });
  it('disabled by default: skip, no plan', () => {
    expect(
      offsiteExportPlan(input, parseBackupAutomationConfig(env())),
    ).toEqual({ action: 'skip-disabled' });
  });
  it('enabled + encrypted: deterministic keys, verify-after-put, never delete local', () => {
    const plan = offsiteExportPlan(input, parseBackupAutomationConfig(onEnv));
    expect(plan).toMatchObject({
      action: 'export',
      verifyAfterPut: true,
      deleteLocalAfterExport: false,
      objectKey: `diarb-negm/database/${input.fileName}`,
    });
    if (plan.action === 'export') {
      expect(plan.sha256SidecarKey).toBe(`${plan.objectKey}.sha256`);
      expect(plan.manifestKey).toBe(`${plan.objectKey}.manifest.json`);
    }
  });
  it('plaintext / missing sha / empty / unsafe name always refused', () => {
    const c = parseBackupAutomationConfig(onEnv);
    expect(offsiteExportPlan({ ...input, encrypted: false }, c)).toEqual({
      action: 'refuse',
      reason: 'plaintext-backup',
    });
    expect(offsiteExportPlan({ ...input, sha256: null }, c)).toEqual({
      action: 'refuse',
      reason: 'missing-sha256',
    });
    expect(offsiteExportPlan({ ...input, sizeBytes: 0 }, c)).toEqual({
      action: 'refuse',
      reason: 'empty-backup',
    });
    expect(
      offsiteExportPlan({ ...input, fileName: '../../etc/passwd.enc' }, c)
        .action,
    ).toBe('refuse');
    expect(offsiteExportPlan({ ...input, fileName: 'x.json.gz' }, c)).toEqual({
      action: 'refuse',
      reason: 'unsafe-file-name',
    });
  });
});

describe('alert dispatch — owner always, webhook OFF by default', () => {
  beforeEach(() => clearBackupAlertDedupeForTests());
  const event = {
    type: 'backup_nightly_missing' as const,
    dedupeKey: 'nightly-missing-2026-12-14',
    reasonCode: 'attempts-exhausted',
  };
  it('default: owner notified, webhook disabled, fetch never called', async () => {
    const fetchFn = jest.fn();
    const owner = jest.fn(() => Promise.resolve(undefined));
    const r = await dispatchBackupAlert(
      event,
      parseBackupAutomationConfig(env()),
      {
        ownerNotify: owner,
        fetchFn: fetchFn as never,
        webhookUrl: 'https://hooks.example.invalid/x',
      },
    );
    expect(r).toEqual({ ownerNotified: true, webhook: 'disabled' });
    expect(owner).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('enabled https webhook: allowlist payload only, no secrets/file data', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const fetchFn = jest.fn((url: string, init: RequestInit) => {
      calls.push([url, init]);
      return Promise.resolve({ ok: true } as Response);
    });
    const c = parseBackupAutomationConfig(
      env({
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/synthetic',
      }),
    );
    const r = await dispatchBackupAlert(event, c, {
      ownerNotify: () => Promise.resolve(undefined),
      fetchFn: fetchFn as never,
      webhookUrl: 'https://hooks.example.invalid/synthetic',
    });
    expect(r.webhook).toBe('sent');
    const rawBody = calls[0][1].body;
    const body = JSON.parse(
      typeof rawBody === 'string' ? rawBody : '',
    ) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'at',
      'backupId',
      'dedupeKey',
      'reasonCode',
      'type',
    ]);
    expect(JSON.stringify(body)).not.toContain('example.invalid');
  });
  it('webhook failure / owner failure never throw into backup path', async () => {
    const c = parseBackupAutomationConfig(
      env({
        BACKUP_ALERT_WEBHOOK_ENABLED: 'true',
        BACKUP_ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/synthetic',
      }),
    );
    const r = await dispatchBackupAlert(event, c, {
      ownerNotify: () => {
        return Promise.reject(new Error('synthetic'));
      },
      fetchFn: () => {
        return Promise.reject(new Error('synthetic net'));
      },
      webhookUrl: 'https://hooks.example.invalid/synthetic',
    });
    expect(r).toEqual({ ownerNotified: false, webhook: 'failed' });
  });
});
