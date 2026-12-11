// اختبارات وحدة — دوال النسخ الاحتياطي النقية (قاهرة/ليلة/احتفاظ/حصة).
import {
  cairoParts, backupFileName, nightlyDecision, retentionVictims,
  quotaVerdict, canonicalRow, DEFAULT_DB_QUOTA_BYTES,
} from './backup-math';

describe('backup — Cairo time', () => {
  it('winter: UTC+2, summer DST: UTC+3 (Africa/Cairo zone, no fixed offset)', () => {
    // 2026-01-15 01:00 UTC = 03:00 Cairo (شتوي)
    expect(cairoParts(new Date('2026-01-15T01:00:00Z'))).toMatchObject({ date: '2026-01-15', hour: 3 });
    // 2026-07-15 00:00 UTC = 03:00 Cairo (صيفي)
    expect(cairoParts(new Date('2026-07-15T00:00:00Z'))).toMatchObject({ date: '2026-07-15', hour: 3 });
    // قبل منتصف الليل UTC بساعة = 02:00 قاهرة اليوم التالي شتويًا
    expect(cairoParts(new Date('2026-01-15T23:30:00Z'))).toMatchObject({ date: '2026-01-16', hour: 1 });
  });
  it('file name carries kind, Cairo stamp with seconds and short id', () => {
    const name = backupFileName('nightly', new Date('2026-01-15T01:02:03Z'), 'abcdef12-3456-7890');
    expect(name).toBe('diarb-negm-backup-nightly-20260115-030203-cairo-abcdef12.json.gz');
  });
});

describe('backup — nightly decision', () => {
  const at = (iso: string) => new Date(iso); // شتوي: قاهرة = UTC+2
  const fresh = { hasTonight: false, failedAttempts: 0, lastFailedAtMs: null, quotaBlocked: false };
  it('no nightly before 03:00 Cairo', () => {
    expect(nightlyDecision(at('2026-01-15T00:59:00Z'), fresh).action).toBe('wait');
  });
  it('creates at/after 03:00, self-healing later the same Cairo day', () => {
    expect(nightlyDecision(at('2026-01-15T01:00:00Z'), fresh)).toEqual({ action: 'create', attemptNo: 1 });
    expect(nightlyDecision(at('2026-01-15T18:00:00Z'), fresh).action).toBe('create');
  });
  it('never duplicates tonight', () => {
    expect(nightlyDecision(at('2026-01-15T02:00:00Z'), { ...fresh, hasTonight: true }).action).toBe('wait');
  });
  it('retry waits 15 minutes and stops after 3 attempts, then alerts', () => {
    const failedAt = at('2026-01-15T01:00:00Z').getTime();
    expect(nightlyDecision(at('2026-01-15T01:10:00Z'),
      { ...fresh, failedAttempts: 1, lastFailedAtMs: failedAt }).action).toBe('wait');
    expect(nightlyDecision(at('2026-01-15T01:16:00Z'),
      { ...fresh, failedAttempts: 1, lastFailedAtMs: failedAt }))
      .toEqual({ action: 'create', attemptNo: 2 });
    expect(nightlyDecision(at('2026-01-15T02:30:00Z'),
      { ...fresh, failedAttempts: 3, lastFailedAtMs: failedAt }).action).toBe('alert-missing');
  });
  it('quota-blocked night does not spin retries; alerts from 04:00', () => {
    expect(nightlyDecision(at('2026-01-15T01:30:00Z'),
      { ...fresh, failedAttempts: 1, quotaBlocked: true }).action).toBe('wait');
    expect(nightlyDecision(at('2026-01-15T02:00:00Z'),
      { ...fresh, failedAttempts: 1, quotaBlocked: true }).action).toBe('alert-missing');
  });
});

describe('backup — retention keeps newest 7 ready regardless of date gaps', () => {
  it('9 ready -> 2 oldest victims; 7 or fewer -> none', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ id: `n${9 - i}` }));
    expect(retentionVictims(rows)).toEqual(['n2', 'n1']);
    expect(retentionVictims(rows.slice(0, 7))).toEqual([]);
    expect(retentionVictims([])).toEqual([]);
  });
});

describe('backup — quota hard limit', () => {
  const MB = 1024 * 1024;
  it('warns at 60% db or 200MB of backups, without refusing', () => {
    expect(quotaVerdict({ dbBytes: 300 * MB, quotaBytes: DEFAULT_DB_QUOTA_BYTES, backupsBytes: 0, lastReadyBytes: null }))
      .toMatchObject({ warn: true, refuse: false });
    expect(quotaVerdict({ dbBytes: 100 * MB, quotaBytes: DEFAULT_DB_QUOTA_BYTES, backupsBytes: 200 * MB, lastReadyBytes: null }))
      .toMatchObject({ warn: true, refuse: false });
  });
  it('refuses at 80% db', () => {
    expect(quotaVerdict({ dbBytes: 400 * MB, quotaBytes: DEFAULT_DB_QUOTA_BYTES, backupsBytes: 0, lastReadyBytes: null }).refuse)
      .toBe(true);
  });
  it('refuses when current + estimate (last ready x1.2) exceeds 85%', () => {
    // 350MB + 80MB*1.2=96MB => 446MB > 425MB
    expect(quotaVerdict({ dbBytes: 350 * MB, quotaBytes: DEFAULT_DB_QUOTA_BYTES, backupsBytes: 0, lastReadyBytes: 80 * MB }).refuse)
      .toBe(true);
    // 350MB + 50MB*1.2=60MB => 410MB <= 425MB
    expect(quotaVerdict({ dbBytes: 350 * MB, quotaBytes: DEFAULT_DB_QUOTA_BYTES, backupsBytes: 0, lastReadyBytes: 50 * MB }).refuse)
      .toBe(false);
  });
  it('estimate falls back to 10% of db size with no ready backup', () => {
    expect(quotaVerdict({ dbBytes: 100 * MB, quotaBytes: DEFAULT_DB_QUOTA_BYTES, backupsBytes: 0, lastReadyBytes: null }).estimateBytes)
      .toBe(10 * MB);
  });
});

describe('backup — canonical row serialization', () => {
  it('key order does not matter; bytea/dates/bigints are lossless-tagged', () => {
    const a = canonicalRow({ b: 1, a: Buffer.from([1, 2]), c: new Date('2026-01-15T00:00:00Z') });
    const b = canonicalRow({ c: new Date('2026-01-15T00:00:00Z'), a: Buffer.from([1, 2]), b: 1 });
    expect(a).toBe(b);
    expect(a).toContain('__bytea_b64');
    expect(canonicalRow({ n: BigInt('9007199254740993') })).toContain('9007199254740993');
    expect(canonicalRow({ x: null })).toBe('{"x":null}');
  });
});
