// دفع المستحقات (أحمد 2026-12-08 22:26): كل إشعار مستحقات يصل
// push + صف جرس. هذه الوحدة تثبت أن notify() في PeopleService
// تحفظ الجرس وتستدعي PushService، وأن فشل الـpush لا يمنع الجرس،
// وأن notifyAdmins يبلّغ كل المالكين النشطين.
import { PeopleService } from './people.module';

interface NotificationRow {
  userId?: string;
  type?: string;
  titleAr?: string;
  bodyAr?: string;
  data?: Record<string, unknown>;
}

interface AdminRow {
  id: string;
  role: string;
  status: string;
}

interface MockRepo {
  save: jest.Mock<Promise<NotificationRow>, [NotificationRow]>;
  create: jest.Mock<NotificationRow, [NotificationRow]>;
  find: jest.Mock<Promise<AdminRow[]>, [unknown?]>;
  findOne: jest.Mock<Promise<null>, [unknown?]>;
  findBy: jest.Mock<Promise<NotificationRow[]>, [unknown?]>;
  manager: {
    getRepository: () => {
      find: jest.Mock<Promise<NotificationRow[]>, [unknown?]>;
    };
  };
}

interface PushPayloadLike {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

interface PushMock {
  sendToUser: jest.Mock<Promise<{ ok: boolean }>, [string, PushPayloadLike]>;
}

interface NotifyService {
  notify: (
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data?: Record<string, unknown>,
  ) => Promise<void>;
  notifyAdmins: (
    type: string,
    titleAr: string,
    bodyAr: string,
    data?: Record<string, unknown>,
    skip?: string[],
  ) => Promise<void>;
}

type PeopleServiceCtor = new (...args: unknown[]) => NotifyService;

const mkRepo = (): MockRepo => ({
  save: jest.fn((x: NotificationRow) => Promise.resolve(x)),
  create: jest.fn((x: NotificationRow) => x),
  find: jest.fn(() => Promise.resolve([] as AdminRow[])),
  findOne: jest.fn(() => Promise.resolve(null)),
  findBy: jest.fn(() => Promise.resolve([] as NotificationRow[])),
  manager: {
    getRepository: () => ({
      find: jest.fn(() => Promise.resolve([] as NotificationRow[])),
    }),
  },
});

function buildService(
  push?: PushMock,
  admins: AdminRow[] = [],
): { svc: NotifyService; notifications: MockRepo; users: MockRepo } {
  const notifications = mkRepo();
  const users = mkRepo();
  users.find = jest.fn(() => Promise.resolve(admins));
  const svc = new (PeopleService as unknown as PeopleServiceCtor)(
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    // كشف العمولة الشهري (أحمد 2026-12-09): مستودع CommissionStatement
    // الجديد — قبل paymentReceipts؛ بدونه تقع كل المستودعات بعده في
    // غير موضعها ويصمت notify() (الجرس يروح لمستودع آخر).
    mkRepo(),
    mkRepo(),
    mkRepo(),
    notifications,
    mkRepo(),
    mkRepo(),
    users,
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    mkRepo(),
    // سجل شروط التاجر التاريخي (إصلاح فلوس 2026-12-11) بعد
    // priceHistory — بدونه يقع الـ push في غير موضعه ويصمت.
    mkRepo(),
    // 3 مستودعات شركات التوصيل (courier-affiliation, Round 3) قبل
    // الـ DataSource — وإلا يقع الـ push في غير موضعه ويصمت.
    mkRepo(),
    mkRepo(),
    mkRepo(),
    // فكرة 2 (2026-12-10): مستودعا VendorTeamMember + الدعوات قبل الـ DataSource.
    mkRepo(),
    mkRepo(),
    { getRepository: () => mkRepo() },
    push,
  );
  return { svc, notifications, users };
}

describe('vendor dues notifications (push + bell)', () => {
  it('notify() يحفظ صف الجرس ويستدعي push بنفس العنوان والنص', async () => {
    const push: PushMock = {
      sendToUser: jest.fn<Promise<{ ok: boolean }>, [string, PushPayloadLike]>(
        () => Promise.resolve({ ok: true }),
      ),
    };
    const { svc, notifications } = buildService(push);
    await svc.notify(
      'user-1',
      'subscription',
      'إيصال اشتراك جديد',
      'أرسل التاجر إيصالًا',
      { vendorId: 'v-1' },
    );
    expect(notifications.create).toHaveBeenCalledTimes(1);
    const row = notifications.create.mock.calls[0][0];
    expect(row.userId).toBe('user-1');
    expect(row.type).toBe('subscription');
    expect(row.titleAr).toBe('إيصال اشتراك جديد');
    expect(notifications.save).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        title: 'إيصال اشتراك جديد',
        body: 'أرسل التاجر إيصالًا',
      }),
    );
  });

  it('فشل الـpush (503: غير مهيأ) لا يمنع حفظ الجرس', async () => {
    const push: PushMock = {
      sendToUser: jest.fn<Promise<{ ok: boolean }>, [string, PushPayloadLike]>(
        () =>
          Promise.reject(
            Object.assign(new Error('push not configured'), { status: 503 }),
          ),
      ),
    };
    const { svc, notifications } = buildService(push);
    await expect(
      svc.notify('user-1', 'subscription', 'تذكير', 'ادفع', {}),
    ).resolves.toBeUndefined();
    expect(notifications.save).toHaveBeenCalledTimes(1);
  });

  it('بلا PushService إطلاقًا: الجرس يُحفظ ولا يُرمى استثناء', async () => {
    const { svc, notifications } = buildService(undefined);
    await expect(
      svc.notify('user-1', 'subscription', 'تذكير', 'ادفع', {}),
    ).resolves.toBeUndefined();
    expect(notifications.save).toHaveBeenCalledTimes(1);
  });

  it('notifyAdmins() يبلّغ كل مالك نشط (جرس + push) ويحترم skip', async () => {
    const push: PushMock = {
      sendToUser: jest.fn<Promise<{ ok: boolean }>, [string, PushPayloadLike]>(
        () => Promise.resolve({ ok: true }),
      ),
    };
    const admins = [
      { id: 'admin-1', role: 'admin', status: 'active' },
      { id: 'admin-2', role: 'admin', status: 'active' },
    ];
    const { svc, notifications } = buildService(push, admins);
    await svc.notifyAdmins('subscription', 'إيصال جديد', 'أرسل التاجر إيصالًا', {
      vendorId: 'v-1',
    });
    expect(notifications.save).toHaveBeenCalledTimes(2);
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
    const userIds = push.sendToUser.mock.calls.map((c) => c[0]).sort();
    expect(userIds).toEqual(['admin-1', 'admin-2']);
    notifications.save.mockClear();
    push.sendToUser.mockClear();
    await svc.notifyAdmins(
      'subscription',
      'إيصال جديد',
      'أرسل التاجر إيصالًا',
      {},
      ['admin-1'],
    );
    expect(notifications.save).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledWith('admin-2', expect.anything());
  });
});
