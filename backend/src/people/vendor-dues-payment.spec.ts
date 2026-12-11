// دفع المستحقات (أحمد 2026-12-08 22:26): كل إشعار مستحقات يصل
// push + صف جرس. هذه الوحدة تثبت أن notify() في PeopleService
// تحفظ الجرس وتستدعي PushService، وأن فشل الـpush لا يمنع الجرس،
// وأن notifyAdmins يبلّغ كل المالكين النشطين.
import { PeopleService } from './people.module';

const mkRepo = () => ({
  save: jest.fn(async (x: any) => x),
  create: jest.fn((x: any) => x),
  find: jest.fn(async (): Promise<any[]> => []),
  findOne: jest.fn(async () => null),
  findBy: jest.fn(async () => []),
  manager: { getRepository: () => ({ find: jest.fn(async () => []) }) },
});

function buildService(push: any, admins: any[] = []) {
  const notifications = mkRepo();
  const users = mkRepo();
  users.find = jest.fn(async () => admins);
  const svc = new (PeopleService as any)(
    mkRepo(), mkRepo(), mkRepo(), mkRepo(), mkRepo(), mkRepo(), mkRepo(),
    // كشف العمولة الشهري (أحمد 2026-12-09): مستودع CommissionStatement
    // الجديد — قبل paymentReceipts؛ بدونه تقع كل المستودعات بعده في
    // غير موضعها ويصمت notify() (الجرس يروح لمستودع آخر).
    mkRepo(),
    mkRepo(), mkRepo(), notifications, mkRepo(), mkRepo(), users,
    mkRepo(), mkRepo(), mkRepo(), mkRepo(), mkRepo(), mkRepo(),
    // سجل شروط التاجر التاريخي (إصلاح فلوس 2026-12-11) بعد
    // priceHistory — بدونه يقع الـ push في غير موضعه ويصمت.
    mkRepo(),
    // 3 مستودعات شركات التوصيل (courier-affiliation, Round 3) قبل
    // الـ DataSource — وإلا يقع الـ push في غير موضعه ويصمت.
    mkRepo(), mkRepo(), mkRepo(),
    // فكرة 2 (2026-12-10): مستودعا VendorTeamMember + الدعوات قبل الـ DataSource.
    mkRepo(), mkRepo(),
    { getRepository: () => mkRepo() },
    push,
  );
  return { svc, notifications, users };
}

describe('vendor dues notifications (push + bell)', () => {
  it('notify() يحفظ صف الجرس ويستدعي push بنفس العنوان والنص', async () => {
    const push = { sendToUser: jest.fn(async () => ({ ok: true })) };
    const { svc, notifications } = buildService(push);
    await (svc as any).notify('user-1', 'subscription', 'إيصال اشتراك جديد', 'أرسل التاجر إيصالًا', { vendorId: 'v-1' });
    expect(notifications.create).toHaveBeenCalledTimes(1);
    const row = (notifications.create as jest.Mock).mock.calls[0][0];
    expect(row.userId).toBe('user-1');
    expect(row.type).toBe('subscription');
    expect(row.titleAr).toBe('إيصال اشتراك جديد');
    expect(notifications.save).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledWith('user-1', expect.objectContaining({
      title: 'إيصال اشتراك جديد',
      body: 'أرسل التاجر إيصالًا',
    }));
  });

  it('فشل الـpush (503: غير مهيأ) لا يمنع حفظ الجرس', async () => {
    const push = { sendToUser: jest.fn(async () => { throw Object.assign(new Error('push not configured'), { status: 503 }); }) };
    const { svc, notifications } = buildService(push);
    await expect((svc as any).notify('user-1', 'subscription', 'تذكير', 'ادفع', {})).resolves.toBeUndefined();
    expect(notifications.save).toHaveBeenCalledTimes(1);
  });

  it('بلا PushService إطلاقًا: الجرس يُحفظ ولا يُرمى استثناء', async () => {
    const { svc, notifications } = buildService(undefined);
    await expect((svc as any).notify('user-1', 'subscription', 'تذكير', 'ادفع', {})).resolves.toBeUndefined();
    expect(notifications.save).toHaveBeenCalledTimes(1);
  });

  it('notifyAdmins() يبلّغ كل مالك نشط (جرس + push) ويحترم skip', async () => {
    const push = { sendToUser: jest.fn(async () => ({ ok: true })) };
    const admins = [
      { id: 'admin-1', role: 'admin', status: 'active' },
      { id: 'admin-2', role: 'admin', status: 'active' },
    ];
    const { svc, notifications } = buildService(push, admins);
    await (svc as any).notifyAdmins('subscription', 'إيصال جديد', 'أرسل التاجر إيصالًا', { vendorId: 'v-1' });
    expect(notifications.save).toHaveBeenCalledTimes(2);
    expect(push.sendToUser).toHaveBeenCalledTimes(2);
    const userIds = (push.sendToUser as jest.Mock).mock.calls.map((c) => c[0]).sort();
    expect(userIds).toEqual(['admin-1', 'admin-2']);
    (notifications.save as jest.Mock).mockClear();
    (push.sendToUser as jest.Mock).mockClear();
    await (svc as any).notifyAdmins('subscription', 'إيصال جديد', 'أرسل التاجر إيصالًا', {}, ['admin-1']);
    expect(notifications.save).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledWith('admin-2', expect.anything());
  });
});
