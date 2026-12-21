// اختبارات وحدة — دوال النسخ الاحتياطي النقية (قاهرة/ليلة/احتفاظ/حصة).
import {
  cairoParts,
  backupFileName,
  nightlyDateKey,
  nightlyDecision,
  retentionVictims,
  quotaVerdict,
  canonicalRow,
  DEFAULT_DB_QUOTA_BYTES,
  backupAccessAllowed,
  isBaseRoleName,
  nightlyFailureStats,
  runBackupBuild,
  streamGzipToChunks,
  ExternalMediaCollector,
} from './backup-math';
import type { BackupCancel } from './backup-math';
import { gunzipSync } from 'zlib';
import { randomBytes } from 'crypto';

describe('backup — Cairo time', () => {
  it('winter: UTC+2, summer DST: UTC+3 (Africa/Cairo zone, no fixed offset)', () => {
    // 2026-01-15 01:00 UTC = 03:00 Cairo (شتوي)
    expect(cairoParts(new Date('2026-01-15T01:00:00Z'))).toMatchObject({
      date: '2026-01-15',
      hour: 3,
    });
    // 2026-07-15 00:00 UTC = 03:00 Cairo (صيفي)
    expect(cairoParts(new Date('2026-07-15T00:00:00Z'))).toMatchObject({
      date: '2026-07-15',
      hour: 3,
    });
    // قبل منتصف الليل UTC بساعة = 02:00 قاهرة اليوم التالي شتويًا
    expect(cairoParts(new Date('2026-01-15T23:30:00Z'))).toMatchObject({
      date: '2026-01-16',
      hour: 1,
    });
  });
  it('nightlyDateKey: pg date column (Date at UTC midnight) matches Cairo date key — live banner bug 2026-12-11', () => {
    // postgres-date يرجع عمود date كائن Date؛ String().slice كان
    // «Fri Dec 11» فبانر «مفيش نسخة ليلية جاهزة» ظهر رغم الجاهزة.
    expect(nightlyDateKey(new Date('2026-12-11T00:00:00Z'))).toBe('2026-12-11');
    // الحالة الحقيقية: TZ=Africa/Cairo فعمود date يعود منتصف ليل
    // القاهرة المحلي (2026-12-10T22:00Z) — getUTCDate كان يرجع أمس
    // فبقي البانر ظاهرًا بعد إصلاح UTC (تحقق حي 22:37).
    expect(nightlyDateKey(new Date(2026, 11, 11))).toBe('2026-12-11');
    expect(nightlyDateKey(new Date('2026-12-10T22:00:00Z'))).toBe('2026-12-11');
    expect(nightlyDateKey('2026-12-11')).toBe('2026-12-11');
    expect(nightlyDateKey('2026-12-11T00:00:00.000Z')).toBe('2026-12-11');
    expect(nightlyDateKey(null)).toBeNull();
    expect(nightlyDateKey('Fri Dec 11')).toBeNull();
    expect(nightlyDateKey(new Date('invalid'))).toBeNull();
  });
  it('file name carries kind, Cairo stamp with seconds and short id', () => {
    const name = backupFileName(
      'nightly',
      new Date('2026-01-15T01:02:03Z'),
      'abcdef12-3456-7890',
    );
    expect(name).toBe(
      'diarb-negm-backup-nightly-20260115-030203-cairo-abcdef12.json.gz',
    );
  });
});

describe('backup — nightly decision', () => {
  const at = (iso: string) => new Date(iso); // شتوي: قاهرة = UTC+2
  const fresh = {
    hasTonight: false,
    failedAttempts: 0,
    lastFailedAtMs: null,
    quotaBlocked: false,
  };
  it('no nightly before 03:00 Cairo', () => {
    expect(nightlyDecision(at('2026-01-15T00:59:00Z'), fresh).action).toBe(
      'wait',
    );
  });
  it('creates at/after 03:00, self-healing later the same Cairo day', () => {
    expect(nightlyDecision(at('2026-01-15T01:00:00Z'), fresh)).toEqual({
      action: 'create',
      attemptNo: 1,
    });
    expect(nightlyDecision(at('2026-01-15T18:00:00Z'), fresh).action).toBe(
      'create',
    );
  });
  it('never duplicates tonight', () => {
    expect(
      nightlyDecision(at('2026-01-15T02:00:00Z'), {
        ...fresh,
        hasTonight: true,
      }).action,
    ).toBe('wait');
  });
  it('retry waits 15 minutes and stops after 3 attempts, then alerts', () => {
    const failedAt = at('2026-01-15T01:00:00Z').getTime();
    expect(
      nightlyDecision(at('2026-01-15T01:10:00Z'), {
        ...fresh,
        failedAttempts: 1,
        lastFailedAtMs: failedAt,
      }).action,
    ).toBe('wait');
    expect(
      nightlyDecision(at('2026-01-15T01:16:00Z'), {
        ...fresh,
        failedAttempts: 1,
        lastFailedAtMs: failedAt,
      }),
    ).toEqual({ action: 'create', attemptNo: 2 });
    expect(
      nightlyDecision(at('2026-01-15T02:30:00Z'), {
        ...fresh,
        failedAttempts: 3,
        lastFailedAtMs: failedAt,
      }).action,
    ).toBe('alert-missing');
  });
  it('quota-blocked night does not spin retries; alerts from 04:00', () => {
    expect(
      nightlyDecision(at('2026-01-15T01:30:00Z'), {
        ...fresh,
        failedAttempts: 1,
        quotaBlocked: true,
      }).action,
    ).toBe('wait');
    expect(
      nightlyDecision(at('2026-01-15T02:00:00Z'), {
        ...fresh,
        failedAttempts: 1,
        quotaBlocked: true,
      }).action,
    ).toBe('alert-missing');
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
    expect(
      quotaVerdict({
        dbBytes: 300 * MB,
        quotaBytes: DEFAULT_DB_QUOTA_BYTES,
        backupsBytes: 0,
        lastReadyBytes: null,
      }),
    ).toMatchObject({ warn: true, refuse: false });
    expect(
      quotaVerdict({
        dbBytes: 100 * MB,
        quotaBytes: DEFAULT_DB_QUOTA_BYTES,
        backupsBytes: 200 * MB,
        lastReadyBytes: null,
      }),
    ).toMatchObject({ warn: true, refuse: false });
  });
  it('refuses at 80% db', () => {
    expect(
      quotaVerdict({
        dbBytes: 400 * MB,
        quotaBytes: DEFAULT_DB_QUOTA_BYTES,
        backupsBytes: 0,
        lastReadyBytes: null,
      }).refuse,
    ).toBe(true);
  });
  it('refuses when current + estimate (last ready x1.2) exceeds 85%', () => {
    // 350MB + 80MB*1.2=96MB => 446MB > 425MB
    expect(
      quotaVerdict({
        dbBytes: 350 * MB,
        quotaBytes: DEFAULT_DB_QUOTA_BYTES,
        backupsBytes: 0,
        lastReadyBytes: 80 * MB,
      }).refuse,
    ).toBe(true);
    // 350MB + 50MB*1.2=60MB => 410MB <= 425MB
    expect(
      quotaVerdict({
        dbBytes: 350 * MB,
        quotaBytes: DEFAULT_DB_QUOTA_BYTES,
        backupsBytes: 0,
        lastReadyBytes: 50 * MB,
      }).refuse,
    ).toBe(false);
  });
  it('estimate falls back to 10% of db size with no ready backup', () => {
    expect(
      quotaVerdict({
        dbBytes: 100 * MB,
        quotaBytes: DEFAULT_DB_QUOTA_BYTES,
        backupsBytes: 0,
        lastReadyBytes: null,
      }).estimateBytes,
    ).toBe(10 * MB);
  });
});

describe('backup — canonical row serialization', () => {
  it('key order does not matter; bytea/dates/bigints are lossless-tagged', () => {
    const a = canonicalRow({
      b: 1,
      a: Buffer.from([1, 2]),
      c: new Date('2026-01-15T00:00:00Z'),
    });
    const b = canonicalRow({
      c: new Date('2026-01-15T00:00:00Z'),
      a: Buffer.from([1, 2]),
      b: 1,
    });
    expect(a).toBe(b);
    expect(a).toContain('__bytea_b64');
    expect(canonicalRow({ n: BigInt('9007199254740993') })).toContain(
      '9007199254740993',
    );
    expect(canonicalRow({ x: null })).toBe('{"x":null}');
  });
});

describe('backup — D-BK1 access verdict (base-role extras never count)', () => {
  const base = {
    userRole: 'customer',
    userStatus: 'active',
    // Owner identity = admin + owner email; metadata reads are
    // what a grant may do (full create/download/delete is pinned
    // owner-only in sec-adversarial-20261221.spec.ts).
    userEmail: 'ahmed99220022@gmail.com',
    ownerEmail: 'ahmed99220022@gmail.com',
    action: 'metadata' as const,
    customRoleName: null,
    customRolePermissions: null,
    scopeVendorId: null,
  };
  it('active owner passes; suspended owner does not', () => {
    expect(backupAccessAllowed({ ...base, userRole: 'admin' })).toBe('owner');
    expect(
      backupAccessAllowed({
        ...base,
        userRole: 'admin',
        userStatus: 'suspended',
      }),
    ).toBeNull();
  });
  it('plain customer/vendor/courier never pass, even if base row held the permission', () => {
    // الحارس لا يمرر إضافات الدور الأساسي أصلًا: بلا دور مخصص = رفض.
    for (const role of ['customer', 'vendor', 'courier']) {
      expect(backupAccessAllowed({ ...base, userRole: role })).toBeNull();
    }
  });
  it('custom role named as a base role never passes', () => {
    for (const name of [
      'admin',
      'customer',
      'vendor',
      'courier',
      ' Customer ',
    ]) {
      expect(
        backupAccessAllowed({
          ...base,
          customRoleName: name,
          customRolePermissions: ['admin.backup'],
        }),
      ).toBeNull();
      expect(isBaseRoleName(name)).toBe(true);
    }
  });
  it('unscoped custom role with explicit admin.backup passes; scoped or wildcard-only does not', () => {
    expect(
      backupAccessAllowed({
        ...base,
        customRoleName: 'backup-keeper',
        customRolePermissions: ['admin.backup'],
      }),
    ).toBe('granted');
    expect(
      backupAccessAllowed({
        ...base,
        customRoleName: 'backup-keeper',
        customRolePermissions: ['admin.backup'],
        scopeVendorId: 'v-1',
      }),
    ).toBeNull();
    expect(
      backupAccessAllowed({
        ...base,
        customRoleName: 'backup-keeper',
        customRolePermissions: ['*'],
      }),
    ).toBeNull();
    expect(
      backupAccessAllowed({
        ...base,
        userStatus: 'suspended',
        customRoleName: 'backup-keeper',
        customRolePermissions: ['admin.backup'],
      }),
    ).toBeNull();
  });
});

describe('backup — nightly quota failures do not burn attempts', () => {
  it('three quota refusals then space frees: zero attempts counted', () => {
    const failed = [0, 1, 2].map((i) => ({
      error: 'مساحة القاعدة قربت تمتلئ — النسخة اترفضت حمايةً للتطبيق',
      finishedAt: new Date(Date.UTC(2026, 0, 15, 1, i * 20)),
      createdAt: new Date(Date.UTC(2026, 0, 15, 1, i * 20)),
    }));
    expect(nightlyFailureStats(failed)).toEqual({
      failedAttempts: 0,
      lastFailedAtMs: null,
      quotaFailed: true,
    });
  });
  it('real failures still count with their last time', () => {
    const stats = nightlyFailureStats([
      {
        error: 'فشل إنشاء النسخة',
        finishedAt: '2026-01-15T01:00:00Z',
        createdAt: '2026-01-15T01:00:00Z',
      },
      {
        error: 'مساحة القاعدة وصلت حد الخطر أثناء الإنشاء — النسخة اتوقفت',
        finishedAt: '2026-01-15T01:20:00Z',
        createdAt: '2026-01-15T01:20:00Z',
      },
    ]);
    expect(stats.failedAttempts).toBe(1);
    expect(stats.lastFailedAtMs).toBe(Date.parse('2026-01-15T01:00:00Z'));
    expect(stats.quotaFailed).toBe(true);
  });
});

describe('backup — D-BK2 abort actually stops the stream', () => {
  it('quota-abort mid-write: producer wakes, no hang, root error preserved', async () => {
    const cancel: BackupCancel = { aborted: false, reason: '' };
    let flushed = 0;
    let produced = 0;
    const started = Date.now();
    await expect(
      streamGzipToChunks({
        chunkBytes: 64 * 1024,
        cancel,
        flushChunk: () => {
          try {
            flushed++;
            if (flushed === 2) {
              cancel.aborted = true;
              cancel.reason = 'quota-abort';
              throw new Error('quota-abort');
            }
            return Promise.resolve();
          } catch (__err) {
            return Promise.reject(
              __err instanceof Error ? __err : new Error('unknown error'),
            );
          }
        },
        produce: async (write) => {
          // بيانات غير قابلة للضغط: قطع حقيقية تتوالى والمنتج
          // ينتظر drain فعلًا حين يموت المستهلك.
          for (let i = 0; i < 200; i++) {
            produced++;
            await write(randomBytes(48 * 1024).toString('base64'));
          }
        },
      }),
    ).rejects.toThrow('quota-abort');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(flushed).toBe(2);
    expect(produced).toBeLessThan(200);
    expect(cancel.aborted).toBe(true);
  }, 15000);

  it('happy path round-trips and reports size/sha of the gzip bytes', async () => {
    const cancel: BackupCancel = { aborted: false, reason: '' };
    const chunks: Buffer[] = [];
    const payload = JSON.stringify({ hello: 'نسخة', rows: [1, 2, 3] });
    const out = await streamGzipToChunks({
      chunkBytes: 16,
      cancel,
      flushChunk: (buf) => {
        chunks.push(Buffer.from(buf));
        return Promise.resolve();
      },
      produce: async (write) => {
        await write(payload);
      },
    });
    const joined = Buffer.concat(chunks);
    expect(joined.length).toBe(out.sizeBytes);
    expect(gunzipSync(joined).toString('utf8')).toBe(payload);
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('producer error destroys gzip and settles the consumer', async () => {
    const cancel: BackupCancel = { aborted: false, reason: '' };
    await expect(
      streamGzipToChunks({
        chunkBytes: 1024,
        cancel,
        flushChunk: () => Promise.resolve(undefined),
        produce: async (write) => {
          await write(randomBytes(8192).toString('base64'));
          throw new Error('verify-mismatch:users');
        },
      }),
    ).rejects.toThrow('verify-mismatch:users');
    expect(cancel.aborted).toBe(true);
  }, 15000);
});

describe('backup — D-BK2 timeout cancels and waits for settle', () => {
  it('timeout rejects only after the build observed cancel and finished', async () => {
    let settled = false;
    const started = Date.now();
    await expect(
      runBackupBuild(async (cancel) => {
        while (!cancel.aborted) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 30));
        settled = true;
        throw new Error(cancel.reason);
      }, 50),
    ).rejects.toThrow('backup-timeout');
    expect(settled).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
  }, 15000);

  it('build error propagates after settle; success passes through', async () => {
    await expect(
      runBackupBuild(() => {
        try {
          throw new Error('quota-abort');
        } catch (__err) {
          return Promise.reject(
            __err instanceof Error ? __err : new Error('unknown error'),
          );
        }
      }, 5000),
    ).rejects.toThrow('quota-abort');
    await expect(runBackupBuild(() => Promise.resolve(42), 5000)).resolves.toBe(
      42,
    );
  });
});

describe('backup — external media inventory (final-security)', () => {
  it('inventories distinct Storage refs per bucket + data URLs, ignores other URLs', () => {
    const c = new ExternalMediaCollector();
    c.addValue({
      imageUrl:
        'https://x.supabase.co/storage/v1/object/public/photos/products/a.jpg',
    });
    c.addValue({
      imageUrl:
        'https://x.supabase.co/storage/v1/object/public/photos/products/a.jpg',
    }); // dup ref
    c.addValue({
      data: {
        receipt:
          'https://x.supabase.co/storage/v1/object/photos-private/receipt/r1.jpg?token=zzz',
      },
    });
    c.addValue({ imageUrl: 'data:image/jpeg;base64,/9j/abc' });
    c.addValue({ imageUrl: 'https://images.pexels.com/photos/1/x.jpeg' });
    c.addValue([
      {
        nested:
          'https://x.supabase.co/storage/v1/object/public/photos/rx%20one.jpg',
      },
    ]);
    const inv = c.inventory();
    expect(inv.storage_refs_total).toBe(4);
    expect(inv.storage_refs_distinct).toBe(3);
    expect(inv.by_bucket).toEqual({ photos: 2, 'photos-private': 1 });
    expect(inv.data_url_images).toBe(1);
    expect(inv.paths_sha256).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic: same refs in another order -> same hash.
    const c2 = new ExternalMediaCollector();
    c2.addValue('https://y/storage/v1/object/photos-private/receipt/r1.jpg');
    c2.addValue('https://y/storage/v1/object/public/photos/rx%20one.jpg');
    c2.addValue('https://y/storage/v1/object/public/photos/products/a.jpg');
    expect(c2.inventory().paths_sha256).toBe(inv.paths_sha256);
    // sortedPaths names every distinct object a media backup must
    // cover (launch-gate offsite tooling), sorted and deduped.
    expect(c.sortedPaths()).toEqual([
      'photos-private/receipt/r1.jpg',
      'photos/products/a.jpg',
      'photos/rx one.jpg',
    ]);
    expect(c2.sortedPaths()).toEqual(c.sortedPaths());
  });
  it('empty inventory hashes the empty list, counts zero', () => {
    const inv = new ExternalMediaCollector().inventory();
    expect(inv.storage_refs_distinct).toBe(0);
    expect(inv.by_bucket).toEqual({});
  });
});
