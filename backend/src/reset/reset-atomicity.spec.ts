// R64 (D28–D29 + D27) + WGF2 — حقن الفشل في إعادة التعيين: فشل
// الدلو بعد تثبيت المسح لا يلغي شيئًا ويُسجَّل (WGF2 GAP-3 —
// العقد القديم «الدلو أولًا يلغي قبل أي تغيير» استُبدل عمدًا)؛
// فشل قاعدة البيانات منتصف المسح يرجع كل شيء ويكتب
// admin.reset_failed مع بقاء سجل البدء؛ فشل البذرة يترك النظام
// ممسوحًا بلا بذرة (البديل الموثَّق في D28، المحدَّث في WGF2)؛
// مفتاح مكرر يعيد النتيجة المخزنة بلا إعادة تنفيذ؛ كلمة مرور
// خاطئة ترفض قبل لمس أي بيانات وتكتب admin.reset_password_failed.
// خدمة وهمية كاملة (لا قاعدة بيانات، لا شبكة).
import { HttpException, Logger, UnauthorizedException } from '@nestjs/common';
import { ResetService } from './reset.module';
import { DEFAULT_PLATFORM_OWNER_EMAIL } from '../rbac';

const ADMIN_ROW = {
  id: 'u-admin',
  role: 'admin',
  phone: '01000000000',
  // P0: reset execution is the Platform Owner alone (admin + owner email)
  email: DEFAULT_PLATFORM_OWNER_EMAIL,
  fullName: 'المالك',
};
// صفوف محذوفة في الخطة (ليست مستثناة): مستخدم + طلب + حجز +
// نشاط عادي، وإيصال برابط دلو (ليُختبر مسار الدلو أولًا).
const REGULAR_USER = {
  id: 'u-regular',
  role: 'customer',
  phone: '01012345678',
  email: null,
  fullName: 'عميل عادي',
};
const REGULAR_VENDOR = {
  id: 'v-demo',
  nameAr: 'نشاط تجريبي',
  ownerId: 'u-regular',
};
const REGULAR_ORDER = {
  id: 'o-regular',
  orderNumber: 'DN-OTHER-0001',
  vendorId: 'v-demo',
  userId: 'u-regular',
};
const REGULAR_BOOKING = {
  id: 'b-regular',
  bookingNumber: 'BK-OTHER-0001',
  vendorId: 'v-demo',
  userId: 'u-regular',
  date: '2026-12-10',
};
// Canonical storage path only (adversarial storage-owner fix:
// extractStoragePath rejects non-uuid owner/file segments, so a
// crafted receipt URL cannot aim reset deletes at arbitrary objects).
const BUCKET_RECEIPT = {
  id: 'r-bucket',
  orderId: null,
  bookingId: null,
  adId: null,
  receiptPhotoUrl:
    'https://example.supabase.co/storage/v1/object/public/photos/receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
};
const FIND_ROWS: Record<string, unknown[]> = {
  User: [ADMIN_ROW, REGULAR_USER],
  Vendor: [REGULAR_VENDOR],
  Order: [REGULAR_ORDER],
  Booking: [REGULAR_BOOKING],
  PaymentReceipt: [BUCKET_RECEIPT],
};

interface Harness {
  svc: ResetService;
  auditRows: Record<string, unknown>[];
  txCalls: number;
  txDeleteCalls: number;
  auth: { verifyPasswordForReset: jest.Mock };
  uploads: {
    configured: jest.Mock;
    removeObjects: jest.Mock;
    listObjects: jest.Mock;
  };
}

function makeHarness(
  opts: { bucketFails?: boolean; txThrowsAt?: number } = {},
): Harness {
  const auditRows: Record<string, unknown>[] = [];
  let txCalls = 0;
  let txDeleteCalls = 0;
  const ds = {
    getRepository: (c: { name: string }) => ({
      find: () => Promise.resolve(FIND_ROWS[c.name] ?? []),
      findOne: () => Promise.resolve(c.name === 'User' ? ADMIN_ROW : null),
      save: (row: Record<string, unknown>) => {
        auditRows.push(row);
        return Promise.resolve(row);
      },
      create: (x: Record<string, unknown>) => x,
      delete: () => Promise.resolve({ affected: 0 }),
      update: () => Promise.resolve({}),
      remove: (x: unknown) => Promise.resolve(x),
    }),
    transaction: (cb: (tx: unknown) => Promise<unknown>) => {
      txCalls += 1;
      const tx = {
        getRepository: () => ({
          find: () => Promise.resolve([]),
          findOne: () => Promise.resolve(null),
          delete: () => {
            txDeleteCalls += 1;
            if (opts.txThrowsAt != null && txDeleteCalls >= opts.txThrowsAt) {
              return Promise.reject(new Error('simulated DB failure mid-wipe'));
            }
            return Promise.resolve({ affected: 0 });
          },
          update: () => Promise.resolve({}),
          count: () => Promise.resolve(0),
        }),
      };
      return Promise.resolve(cb(tx));
    },
    // Tier-1 step-up (auth/stepup-coverage): demoSeed requires a
    // fresh proof (reset stamps it via verifyPasswordForReset).
    query: (sql: string) =>
      Promise.resolve(
        String(sql).includes('FROM auth_sessions')
          ? [
              {
                authTimeAt: new Date(),
                stepUpRequired: false,
                revokedAt: null,
                expiresAt: new Date(Date.now() + 3600_000),
              },
            ]
          : [],
      ),
  } as never;
  const uploads = {
    configured: jest.fn(() => false),
    // فشل الدلو يُحاكى فقط عند وجود مسارات فعلية (بلا مسارات
    // لا شيء ليُحذف ولا فشل).
    removeObjects: jest.fn((paths: string[]) =>
      Promise.resolve(
        paths.length && opts.bucketFails
          ? {
              deleted: 0,
              failed: paths.map((p) => ({ path: p, reason: 'storage boom' })),
            }
          : { deleted: paths.length, failed: [] },
      ),
    ),
    listObjects: jest.fn(() => Promise.resolve([])),
  } as never;
  const auth = {
    verifyPasswordForReset: jest.fn(() => Promise.resolve(ADMIN_ROW)),
  } as never;
  const svc = new ResetService(
    ds,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    uploads,
    auth,
  );
  return {
    svc,
    auditRows,
    get txCalls() {
      return txCalls;
    },
    get txDeleteCalls() {
      return txDeleteCalls;
    },
    auth: auth,
    uploads: uploads,
  };
}

const ADMIN = { id: 'u-admin', role: 'admin', sid: 's-admin' } as never;
// Bound preview: fetch a fresh previewHash for the mode, then build
// the execute body with the typed phrase (replay re-proves phrase).
const REQ = async (h: Harness, mode: 'demo' | 'factory', requestId: string) => {
  const pv = await h.svc.preview(ADMIN, mode);
  return {
    mode,
    password: 'correct-password',
    requestId,
    confirmText: 'احذف',
    previewHash: pv.previewHash,
  } as never;
};

describe('R64 reset atomicity + idempotency (D28–D29, WGF2)', () => {
  it('bucket failure no longer aborts the wipe: DB commits, storage failure is recorded, nothing dangles (WGF2 GAP-3)', async () => {
    // Old D28 contract (bucket-first aborts before any DB change) is
    // deliberately replaced: storage is deleted AFTER the DB commit, so
    // a bucket failure can no longer leave a deleted object with a
    // surviving row — the wipe commits and the failed paths are recorded
    // in the completion audit row as a durable pending-deletes log.
    const h = makeHarness({ bucketFails: true });
    jest.spyOn(h.svc, 'demoSeed').mockResolvedValue({ seeded: true } as never);
    const out = (await h.svc.reset(
      ADMIN,
      await REQ(h, 'demo', 'req-bucket-1'),
    )) as unknown as Record<string, unknown>;
    expect(h.txCalls).toBe(1);
    expect(out.reset).toBe(true);
    const storage = out.storage as {
      deleted: number;
      failed: { path: string }[];
    };
    expect(storage.deleted).toBe(0);
    expect(storage.failed).toHaveLength(1);
    expect(storage.failed[0].path).toBe(
      'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    );
    const row = h.auditRows.find(
      (r) => r.action === 'admin.reset',
    ) as unknown as {
      details: { storageFailed: number; storageFailedPaths: string[] };
    };
    expect(row).toBeTruthy();
    expect(row.details.storageFailed).toBe(1);
    expect(row.details.storageFailedPaths).toEqual([
      'receipt/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.jpg',
    ]);
    expect(h.auditRows.some((r) => r.action === 'admin.reset_failed')).toBe(
      false,
    );
  });

  it('audit trail: started -> deleted -> completion, all carrying the same requestId (WGF2 GAP-2)', async () => {
    const h = makeHarness();
    jest.spyOn(h.svc, 'demoSeed').mockResolvedValue({ seeded: true } as never);
    const out = (await h.svc.reset(
      ADMIN,
      await REQ(h, 'demo', 'req-audit-1'),
    )) as unknown as Record<string, unknown>;
    expect(out.reset).toBe(true);
    const actions = h.auditRows.map((r) => r.action);
    expect(actions).toEqual([
      'admin.reset_started',
      'admin.reset_deleted',
      'admin.reset',
    ]);
    for (const r of h.auditRows) {
      expect(
        (r as unknown as { details: { requestId: string } }).details.requestId,
      ).toBe('req-audit-1');
    }
  });

  it('DB failure mid-wipe: started row survives, no deleted/completion row, reset_failed audit, seed never runs (WGF2 GAP-2)', async () => {
    const h = makeHarness({ txThrowsAt: 3 });
    const seedSpy = jest
      .spyOn(h.svc, 'demoSeed')
      .mockResolvedValue({ seeded: true } as never);
    let caught: unknown;
    try {
      await h.svc.reset(ADMIN, await REQ(h, 'demo', 'req-db-1'));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(500);
    expect(
      (caught as { response: { dbRolledBack: boolean } }).response.dbRolledBack,
    ).toBe(true);
    expect(h.txCalls).toBe(1);
    expect(seedSpy).not.toHaveBeenCalled();
    expect(h.auditRows.some((r) => r.action === 'admin.reset_started')).toBe(
      true,
    );
    expect(h.auditRows.some((r) => r.action === 'admin.reset_deleted')).toBe(
      false,
    );
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(false);
    expect(h.auditRows.some((r) => r.action === 'admin.reset_failed')).toBe(
      true,
    );
  });

  it('seed failure (demo) leaves the system wiped-but-unseeded: wipe committed, seedError reported, audit trail complete (WGF2 GAP-1)', async () => {
    const h = makeHarness();
    jest.spyOn(h.svc, 'demoSeed').mockRejectedValue(new Error('seed boom'));
    // R4-D502: seedError is arabised at the source — the raw English
    // cause belongs in the server log only, never in the reset 200
    // body or the completion audit row.
    const logSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    let out: Record<string, unknown>;
    try {
      out = await h.svc.reset(ADMIN, await REQ(h, 'demo', 'req-seed-1'));
    } finally {
      expect(logSpy.mock.calls.flat().join(' ')).toContain('seed boom');
      logSpy.mockRestore();
    }
    expect(h.txCalls).toBe(1);
    expect(out.reset).toBe(true);
    expect(out.seeded).toBeNull();
    expect(out.seedError).toBe(
      'بذر البيانات التجريبية بعد إعادة التعيين — حصل خطأ داخلي أثناء التنفيذ، والتفاصيل مسجلة في سجل الخادم',
    );
    expect(String(out.seedError)).not.toContain('seed boom');
    expect(h.auditRows.map((r) => r.action)).toEqual([
      'admin.reset_started',
      'admin.reset_deleted',
      'admin.reset',
    ]);
    const row = h.auditRows.find(
      (r) => r.action === 'admin.reset',
    ) as unknown as { details: { seedError: string; seeded: boolean } };
    expect(row.details.seedError).toBe(out.seedError);
    expect(row.details.seedError).not.toContain('seed boom');
    expect(row.details.seeded).toBe(false);
  });

  it('idempotency: same requestId twice runs once and replays the stored result', async () => {
    const h = makeHarness();
    jest
      .spyOn(h.svc, 'demoSeed')
      .mockResolvedValue({ seeded: true, vendors: 1 } as never);
    const first = (await h.svc.reset(
      ADMIN,
      await REQ(h, 'demo', 'req-dup-1'),
    )) as unknown as Record<string, unknown>;
    const second = (await h.svc.reset(
      ADMIN,
      await REQ(h, 'demo', 'req-dup-1'),
    )) as unknown as Record<string, unknown>;
    expect(h.txCalls).toBe(1);
    expect(second.idempotentReplay).toBe(true);
    expect(second.deleted).toEqual(first.deleted);
  });

  it('wrong password refuses before touching any data + writes admin.reset_password_failed, no started row', async () => {
    const h = makeHarness();
    h.auth.verifyPasswordForReset = jest.fn(() => {
      return Promise.reject(new UnauthorizedException('Invalid password'));
    }) as never;
    await expect(
      h.svc.reset(ADMIN, await REQ(h, 'factory', 'req-pw-1')),
    ).rejects.toThrow('Invalid password');
    expect(h.txCalls).toBe(0);
    expect(h.uploads.removeObjects).not.toHaveBeenCalled();
    expect(
      h.auditRows.some((r) => r.action === 'admin.reset_password_failed'),
    ).toBe(true);
    expect(h.auditRows.some((r) => r.action === 'admin.reset_started')).toBe(
      false,
    );
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(false);
  });

  it('a refused reset is NOT stored: retrying the same requestId with the correct password runs (merge fix, D29)', async () => {
    const h = makeHarness();
    h.auth.verifyPasswordForReset = jest.fn(() => {
      return Promise.reject(new UnauthorizedException('Invalid password'));
    }) as never;
    await expect(
      h.svc.reset(ADMIN, await REQ(h, 'factory', 'req-retry-1')),
    ).rejects.toThrow('Invalid password');
    expect(h.txCalls).toBe(0);
    // الواجهة تُبقي مفتاح النافذة المفتوحة بعد الرفض — إعادة
    // المحاولة بنفس المفتاح وكلمة سر صحيحة يجب أن تنفّذ، لا أن
    // تعيد رفض 401 المخزن.
    h.auth.verifyPasswordForReset = jest.fn(() =>
      Promise.resolve(ADMIN_ROW),
    ) as never;
    const out = (await h.svc.reset(
      ADMIN,
      await REQ(h, 'factory', 'req-retry-1'),
    )) as unknown as Record<string, unknown>;
    expect(out.reset).toBe(true);
    expect(out.idempotentReplay).toBeUndefined();
    expect(h.txCalls).toBe(1);
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(true);
  });

  it('concurrent demoSeed: the second call is refused 409 while the first runs (WGF2 GAP-1 guard)', async () => {
    const h = makeHarness();
    const first = h.svc.demoSeed(ADMIN);
    await expect(h.svc.demoSeed(ADMIN)).rejects.toThrow(
      'في بذر تجريبي شغال دلوقتي',
    );
    // The first (mock-backed) seed fails for lack of categories — that
    // is the harness, not the guard: the flag must clear so a later
    // seed can run again.
    await expect(first).rejects.toThrow('created nothing');
    await expect(h.svc.demoSeed(ADMIN)).rejects.toThrow('created nothing');
  });

  it('missing mode / password / requestId are refused with 400 and never stored', async () => {
    const h = makeHarness();
    await expect(
      h.svc.reset(ADMIN, {
        mode: 'bogus',
        password: 'x',
        requestId: 'r1',
      } as never),
    ).rejects.toThrow('الوضع لازم يكون تجريبي أو مصنع');
    await expect(
      h.svc.reset(ADMIN, {
        mode: 'demo',
        password: '',
        requestId: 'r2',
      } as never),
    ).rejects.toThrow('كلمة المرور إجبارية');
    await expect(
      h.svc.reset(ADMIN, {
        mode: 'demo',
        password: 'x',
        requestId: '',
      } as never),
    ).rejects.toThrow('معرّف الطلب إجباري');
    expect(h.txCalls).toBe(0);
  });
});
