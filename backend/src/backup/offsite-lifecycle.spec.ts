// Offsite lifecycle (fixF 2026-12-21): partial-upload orphan rollback
// + owner-adjustable retention planner/config. Fake fetch only.
import { createHash } from 'crypto';
import { OffsiteUploader } from './offsite-upload';
import type { OffsiteDestination } from './offsite-upload';
import {
  offsiteRetentionPlan,
  parseBackupAutomationConfig,
  backupAutomationStatus,
} from './backup-automation';

const dest: OffsiteDestination = {
  endpoint: 'https://s3.example.test',
  bucket: 'synthetic-bucket',
  region: 'eu-test-1',
  accessKeyId: 'synthetic-key-id',
  secretAccessKey: 'synthetic-secret',
  forcePathStyle: true,
};
const plan = {
  action: 'export' as const,
  objectKey: 'diarb-negm/database/b.json.gz.enc',
  sha256SidecarKey: 'diarb-negm/database/b.json.gz.enc.sha256',
  manifestKey: 'diarb-negm/database/b.json.gz.enc.manifest.json',
  verifyAfterPut: true as const,
  deleteLocalAfterExport: false as const,
};
const body = Buffer.from('synthetic-encrypted-bytes');
const bodySha = createHash('sha256').update(body).digest('hex');

function fakeFetch(opts: {
  failOnPut?: number;
  headSha?: string;
  deleteFails?: boolean;
}) {
  const calls: { method: string; url: string }[] = [];
  let puts = 0;
  const fn = ((url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url: String(url) });
    if (method === 'PUT') {
      puts++;
      if (opts.failOnPut === puts)
        return Promise.resolve(new Response('err', { status: 500 }));
    }
    if (method === 'DELETE' && opts.deleteFails)
      return Promise.resolve(new Response('err', { status: 500 }));
    if (method === 'HEAD')
      return Promise.resolve(
        new Response(null, {
          status: 200,
          headers: {
            'content-length': String(body.length),
            'x-amz-meta-sha256': opts.headSha ?? bodySha,
          },
        }),
      );
    return Promise.resolve(new Response('', { status: 200 }));
  }) as typeof fetch;
  return { fn, calls };
}

describe('offsite partial-upload rollback', () => {
  it('sidecar PUT failure deletes the already-PUT object, rethrows', async () => {
    const { fn, calls } = fakeFetch({ failOnPut: 2 });
    const up = new OffsiteUploader(dest, fn);
    await expect(up.uploadBackup(plan, body, {})).rejects.toThrow(
      'offsite-upload-failed:put-http-500',
    );
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].url).toContain('b.json.gz.enc');
    expect(deletes[0].url).not.toContain('sha256');
  });

  it('HEAD verify mismatch deletes all three objects, newest first', async () => {
    const { fn, calls } = fakeFetch({ headSha: 'f'.repeat(64) });
    const up = new OffsiteUploader(dest, fn);
    await expect(up.uploadBackup(plan, body, {})).rejects.toThrow(
      'verify-mismatch',
    );
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes.map((d) => d.url.split('/').pop())).toEqual([
      'b.json.gz.enc.manifest.json',
      'b.json.gz.enc.sha256',
      'b.json.gz.enc',
    ]);
  });

  it('cleanup failure never masks the original error', async () => {
    const { fn } = fakeFetch({ failOnPut: 2, deleteFails: true });
    const up = new OffsiteUploader(dest, fn);
    await expect(up.uploadBackup(plan, body, {})).rejects.toThrow(
      'offsite-upload-failed:put-http-500',
    );
  });

  it('first PUT failure deletes nothing', async () => {
    const { fn, calls } = fakeFetch({ failOnPut: 1 });
    const up = new OffsiteUploader(dest, fn);
    await expect(up.uploadBackup(plan, body, {})).rejects.toThrow();
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });
});

const set = (stamp: string, kind = 'nightly') => {
  const base = `diarb-negm/database/diarb-negm-backup-${kind}-${stamp}-cairo-abcd1234.json.gz.enc`;
  return [base, `${base}.sha256`, `${base}.manifest.json`];
};

describe('offsiteRetentionPlan', () => {
  it('keeps newest N complete sets, victims are older complete sets', () => {
    const keys = [
      ...set('20261219-030000'),
      ...set('20261221-030000'),
      ...set('20261220-030000'),
    ];
    const plan = offsiteRetentionPlan(keys, 2);
    expect(plan.keptSets).toHaveLength(2);
    expect(plan.keptSets[0]).toContain('20261221');
    expect(plan.victimKeys).toEqual(set('20261219-030000').sort());
    expect(plan.orphanSets).toEqual([]);
  });

  it('orphan partial sets are victims except the newest partial', () => {
    const orphanOld = set('20261218-030000').slice(0, 1); // object only
    const orphanNew = set('20261221-040000').slice(0, 2); // no manifest
    const keys = [...set('20261220-030000'), ...orphanOld, ...orphanNew];
    const plan = offsiteRetentionPlan(keys, 14);
    expect(plan.orphanSets).toHaveLength(2);
    expect(plan.victimKeys).toEqual(orphanOld);
    expect(plan.keptSets).toHaveLength(1);
  });

  it('never touches keys outside the database-backup shape', () => {
    const keys = [
      'diarb-negm/media/photos/x.enc',
      'other/database/b.json.gz.enc',
      'diarb-negm/database/readme.txt',
      ...set('20261219-030000'),
      ...set('20261220-030000'),
    ];
    const plan = offsiteRetentionPlan(keys, 1);
    // 'other/database/...' matches the shape and is a partial set;
    // it is the only orphan, so spared as newest partial.
    expect(plan.victimKeys).toEqual(set('20261219-030000').sort());
    expect(plan.victimKeys.join(' ')).not.toContain('media');
    expect(plan.victimKeys.join(' ')).not.toContain('readme');
  });

  it('keep is floored at 1; empty listing plans nothing', () => {
    expect(offsiteRetentionPlan([], 14)).toEqual({
      keptSets: [],
      victimKeys: [],
      orphanSets: [],
    });
    const plan = offsiteRetentionPlan(
      [...set('20261219-030000'), ...set('20261220-030000')],
      0,
    );
    expect(plan.keptSets).toHaveLength(1);
  });
});

describe('offsite retention config (owner-adjustable, OFF default)', () => {
  it('defaults: retention OFF, keep 14', () => {
    const c = parseBackupAutomationConfig({});
    expect(c.offsite.retentionEnabled).toBe(false);
    expect(c.offsite.retentionKeep).toBe(14);
    const st = backupAutomationStatus({});
    expect(st.offsiteRetentionEnabled).toBe(false);
    expect(st.offsiteRetentionKeep).toBe(14);
  });
  it('owner can enable + adjust keep; invalid keep is a config error', () => {
    const c = parseBackupAutomationConfig({
      BACKUP_OFFSITE_RETENTION_ENABLED: 'true',
      BACKUP_OFFSITE_RETENTION_KEEP: '30',
    });
    expect(c.offsite.retentionEnabled).toBe(true);
    expect(c.offsite.retentionKeep).toBe(30);
    const bad = parseBackupAutomationConfig({
      BACKUP_OFFSITE_RETENTION_KEEP: '9999',
    });
    expect(bad.errors).toContain(
      'out-of-range-backup_offsite_retention_keep',
    );
    expect(bad.offsite.retentionKeep).toBe(14);
  });
});
