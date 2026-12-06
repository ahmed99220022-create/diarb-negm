// R64 (D28–D29 + D27) — حقن الفشل في إعادة التعيين: فشل الدلو
// يُلغي قبل أي تغيير في قاعدة البيانات؛ فشل قاعدة البيانات
// منتصف المسح يرجع كل شيء ويكتب admin.reset_failed؛ فشل البذرة
// يترك النظام ممسوحًا بلا بذرة (البديل الموثَّق في D28)؛ مفتاح
// مكرر يعيد النتيجة المخزنة بلا إعادة تنفيذ؛ كلمة مرور خاطئة
// ترفض قبل لمس أي بيانات وتكتب admin.reset_password_failed.
// خدمة وهمية كاملة (لا قاعدة بيانات، لا شبكة).
import { HttpException, UnauthorizedException } from '@nestjs/common';
import { ResetService } from './reset.module';

const ADMIN_ROW = { id: 'u-admin', role: 'admin', phone: '01000000000', email: null, fullName: 'المالك' };
// صفوف محذوفة في الخطة (ليست مستثناة): مستخدم + طلب + حجز +
// نشاط عادي، وإيصال برابط دلو (ليُختبر مسار الدلو أولًا).
const REGULAR_USER = { id: 'u-regular', role: 'customer', phone: '01012345678', email: null, fullName: 'عميل عادي' };
const REGULAR_VENDOR = { id: 'v-demo', nameAr: 'نشاط تجريبي', ownerId: 'u-regular' };
const REGULAR_ORDER = { id: 'o-regular', orderNumber: 'DN-OTHER-0001', vendorId: 'v-demo', userId: 'u-regular' };
const REGULAR_BOOKING = { id: 'b-regular', bookingNumber: 'BK-OTHER-0001', vendorId: 'v-demo', userId: 'u-regular', date: '2026-12-10' };
const BUCKET_RECEIPT = {
  id: 'r-bucket', orderId: null, bookingId: null, adId: null,
  receiptPhotoUrl: 'https://example.supabase.co/storage/v1/object/public/photos/receipt/u1/x.jpg',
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
  uploads: { configured: jest.Mock; removeObjects: jest.Mock; listObjects: jest.Mock };
}

function makeHarness(opts: { bucketFails?: boolean; txThrowsAt?: number } = {}): Harness {
  const auditRows: Record<string, unknown>[] = [];
  let txCalls = 0;
  let txDeleteCalls = 0;
  const ds = {
    getRepository: (c: { name: string }) => ({
      find: async () => (FIND_ROWS[c.name] ?? []),
      findOne: async () => (c.name === 'User' ? ADMIN_ROW : null),
      save: async (row: Record<string, unknown>) => { auditRows.push(row); return row; },
      create: (x: Record<string, unknown>) => x,
      delete: async () => ({ affected: 0 }),
      update: async () => ({}),
      remove: async (x: unknown) => x,
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      txCalls += 1;
      const tx = {
        getRepository: () => ({
          find: async () => [],
          delete: async () => {
            txDeleteCalls += 1;
            if (opts.txThrowsAt != null && txDeleteCalls >= opts.txThrowsAt) {
              throw new Error('simulated DB failure mid-wipe');
            }
            return { affected: 0 };
          },
          update: async () => ({}),
        }),
      };
      return cb(tx);
    },
  } as never;
  const uploads = {
    configured: jest.fn(() => false),
    // فشل الدلو يُحاكى فقط عند وجود مسارات فعلية (بلا مسارات
    // لا شيء ليُحذف ولا فشل).
    removeObjects: jest.fn(async (paths: string[]) =>
      paths.length && opts.bucketFails
        ? { deleted: 0, failed: paths.map((p) => ({ path: p, reason: 'storage boom' })) }
        : { deleted: paths.length, failed: [] }),
    listObjects: jest.fn(async () => []),
  } as never;
  const auth = { verifyPasswordForReset: jest.fn(async () => ADMIN_ROW) } as never;
  const svc = new ResetService(ds, {} as never, {} as never, {} as never, {} as never, uploads, auth);
  return {
    svc, auditRows,
    get txCalls() { return txCalls; },
    get txDeleteCalls() { return txDeleteCalls; },
    auth: auth as unknown as { verifyPasswordForReset: jest.Mock },
    uploads: uploads as unknown as Harness['uploads'],
  };
}

const ADMIN = { id: 'u-admin', role: 'admin' } as never;
const REQ = (mode: 'demo' | 'factory', requestId: string) =>
  ({ mode, password: 'correct-password', requestId } as never);

describe('R64 reset atomicity + idempotency (D28–D29)', () => {
  it('bucket failure aborts before ANY database change (transaction never runs)', async () => {
    const h = makeHarness({ bucketFails: true });
    await expect(h.svc.reset(ADMIN, REQ('demo', 'req-bucket-1'))).rejects.toThrow(HttpException);
    expect(h.txCalls).toBe(0);
    expect(h.auditRows.some((r) => r.action === 'admin.reset_failed')).toBe(true);
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(false);
  });

  it('DB failure mid-wipe rolls back: error surfaces, reset_failed audit, seed never runs', async () => {
    const h = makeHarness({ txThrowsAt: 3 });
    const seedSpy = jest.spyOn(h.svc, 'demoSeed').mockResolvedValue({ seeded: true } as never);
    let caught: unknown;
    try {
      await h.svc.reset(ADMIN, REQ('demo', 'req-db-1'));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(500);
    expect((caught as { response: { dbRolledBack: boolean } }).response.dbRolledBack).toBe(true);
    expect(h.txCalls).toBe(1);
    expect(seedSpy).not.toHaveBeenCalled();
    expect(h.auditRows.some((r) => r.action === 'admin.reset_failed')).toBe(true);
  });

  it('seed failure (demo) leaves the system wiped-but-unseeded: wipe committed, seedError reported', async () => {
    const h = makeHarness();
    jest.spyOn(h.svc, 'demoSeed').mockRejectedValue(new Error('seed boom'));
    const out = await h.svc.reset(ADMIN, REQ('demo', 'req-seed-1')) as unknown as Record<string, unknown>;
    expect(h.txCalls).toBe(1);
    expect(out.reset).toBe(true);
    expect(out.seeded).toBeNull();
    expect(out.seedError).toBe('seed boom');
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(true);
  });

  it('idempotency: same requestId twice runs once and replays the stored result', async () => {
    const h = makeHarness();
    jest.spyOn(h.svc, 'demoSeed').mockResolvedValue({ seeded: true, vendors: 1 } as never);
    const first = await h.svc.reset(ADMIN, REQ('demo', 'req-dup-1')) as unknown as Record<string, unknown>;
    const second = await h.svc.reset(ADMIN, REQ('demo', 'req-dup-1')) as unknown as Record<string, unknown>;
    expect(h.txCalls).toBe(1);
    expect(second.idempotentReplay).toBe(true);
    expect(second.deleted).toEqual(first.deleted);
  });

  it('wrong password refuses before touching any data + writes admin.reset_password_failed', async () => {
    const h = makeHarness();
    h.auth.verifyPasswordForReset = jest.fn(async () => { throw new UnauthorizedException('Invalid password'); }) as never;
    await expect(h.svc.reset(ADMIN, REQ('factory', 'req-pw-1'))).rejects.toThrow('Invalid password');
    expect(h.txCalls).toBe(0);
    expect(h.uploads.removeObjects).not.toHaveBeenCalled();
    expect(h.auditRows.some((r) => r.action === 'admin.reset_password_failed')).toBe(true);
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(false);
  });

  it('a refused reset is NOT stored: retrying the same requestId with the correct password runs (merge fix, D29)', async () => {
    const h = makeHarness();
    h.auth.verifyPasswordForReset = jest.fn(async () => { throw new UnauthorizedException('Invalid password'); }) as never;
    await expect(h.svc.reset(ADMIN, REQ('factory', 'req-retry-1'))).rejects.toThrow('Invalid password');
    expect(h.txCalls).toBe(0);
    // الواجهة تُبقي مفتاح النافذة المفتوحة بعد الرفض — إعادة
    // المحاولة بنفس المفتاح وكلمة سر صحيحة يجب أن تنفّذ، لا أن
    // تعيد رفض 401 المخزن.
    h.auth.verifyPasswordForReset = jest.fn(async () => ADMIN_ROW) as never;
    const out = await h.svc.reset(ADMIN, REQ('factory', 'req-retry-1')) as unknown as Record<string, unknown>;
    expect(out.reset).toBe(true);
    expect(out.idempotentReplay).toBeUndefined();
    expect(h.txCalls).toBe(1);
    expect(h.auditRows.some((r) => r.action === 'admin.reset')).toBe(true);
  });

  it('missing mode / password / requestId are refused with 400 and never stored', async () => {
    const h = makeHarness();
    await expect(h.svc.reset(ADMIN, { mode: 'bogus', password: 'x', requestId: 'r1' } as never)).rejects.toThrow('mode must be demo or factory');
    await expect(h.svc.reset(ADMIN, { mode: 'demo', password: '', requestId: 'r2' } as never)).rejects.toThrow('password is required');
    await expect(h.svc.reset(ADMIN, { mode: 'demo', password: 'x', requestId: '' } as never)).rejects.toThrow('requestId is required');
    expect(h.txCalls).toBe(0);
  });
});
