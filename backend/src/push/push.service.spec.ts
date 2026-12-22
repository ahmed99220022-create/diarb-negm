// R55 — PushService unit tests (no network, no DB).
//
// VAPID keys here are generated fresh per run by web-push itself
// (test-only, never committed, never reused) — they prove the
// service accepts a well-formed config and refuses a missing one.
import * as webpush from 'web-push';
import {
  PushService,
  maskPhonesForPush,
  maskPrivateForPush,
  type PushSenderFn,
} from './push.module';

type SubRow = {
  id: string;
  userId?: string;
  endpoint: string;
  p256dh?: string;
  auth?: string;
  userAgent?: string;
  createdAt?: Date;
};

function fakeRepo() {
  return {
    rows: [] as SubRow[],
    findOne: jest.fn(({ where }: { where: { endpoint: string } }) => {
      return Promise.resolve(
        fakeRepoStore.rows.find((r) => r.endpoint === where.endpoint) ?? null,
      );
    }),
    create: jest.fn((dto: Omit<SubRow, 'id'>) => ({ id: 'new-id', ...dto })),
    save: jest.fn((row: SubRow) => Promise.resolve(row)),
    delete: jest.fn(
      (where: { id?: string; endpoint?: string; userId?: string }) => {
        void where;
        return Promise.resolve({ affected: 1 });
      },
    ),
    find: jest.fn((opts?: { where?: { userId?: string } }) => {
      void opts;
      return Promise.resolve(fakeRepoStore.rows);
    }),
  };
}
// Shared mutable store so findOne/find see the same rows.
const fakeRepoStore: { rows: SubRow[] } = { rows: [] };

// p256dh is the P-256 generator point (on-curve, 65 bytes): since
// run5 (41e588c9) subscribe() rejects off-curve/truncated keys 400,
// so fixtures must be real points. Attacker keys below are likewise
// valid-but-different (2G / another 16-byte auth) so the D-5 403
// proof-of-possession path — not the 400 key gate — is exercised.
const SUB = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint-1',
  keys: {
    // Valid-shape 65-byte P-256 point (coverage-mail P2-13 shape
    // validation rejects the old truncated example key).
    p256dh: webpush.generateVAPIDKeys().publicKey,
    auth: 'tBHItJI5svbpez7KI4CCXg',
  },
};

describe('PushService (R55 VAPID web push)', () => {
  const OLD_ENV = { ...process.env };
  let keys: webpush.VapidKeys;

  beforeAll(() => {
    keys = webpush.generateVAPIDKeys();
  });

  beforeEach(() => {
    fakeRepoStore.rows = [];
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  function service(sender?: PushSenderFn) {
    type FakeRepo = ReturnType<typeof fakeRepo> & {
      manager?: { query: jest.Mock; transaction: jest.Mock };
    };
    const repo: FakeRepo = fakeRepo();
    // Bind the shared store into the fake repo's closures.
    repo.findOne = jest.fn(({ where }: { where: { endpoint: string } }) =>
      Promise.resolve(
        fakeRepoStore.rows.find((r) => r.endpoint === where.endpoint) ?? null,
      ),
    );
    repo.find = jest.fn(({ where }: { where?: { userId?: string } }) =>
      Promise.resolve(
        fakeRepoStore.rows.filter(
          (r) => !where?.userId || r.userId === where.userId,
        ),
      ),
    );
    repo.delete = jest.fn(
      (where: { id?: string; endpoint?: string; userId?: string }) => {
        const before = fakeRepoStore.rows.length;
        // The service prunes by {id} and unsubscribes by {userId, endpoint}.
        fakeRepoStore.rows = fakeRepoStore.rows.filter((r) => {
          if (where.id) return r.id !== where.id;
          return !(
            r.endpoint === where.endpoint &&
            (!where.userId || r.userId === where.userId)
          );
        });
        return Promise.resolve({
          affected: before - fakeRepoStore.rows.length,
        });
      },
    );
    return {
      svc: new PushService(repo as never, sender),
      repo,
    };
  }

  it('reports not-configured when any VAPID env var is missing', () => {
    delete process.env.VAPID_PRIVATE_KEY;
    const { svc } = service();
    expect(svc.configured()).toBe(false);
    expect(svc.vapidPublicKey()).toBeNull();
  });

  it('reports configured + public key when all three env vars are set', () => {
    const { svc } = service();
    expect(svc.configured()).toBe(true);
    expect(svc.vapidPublicKey()).toBe(keys.publicKey);
  });

  it('subscribe() throws 503 push-not-configured when VAPID is missing', async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    const { svc } = service();
    await expect(svc.subscribe('u1', SUB)).rejects.toMatchObject({
      status: 503,
    });
  });

  it('subscribe() creates a new row for a fresh endpoint', async () => {
    const { svc, repo } = service();
    const res = await svc.subscribe('u1', SUB);
    expect(res).toEqual({ subscribed: true, updated: false });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      }),
    );
  });

  it('subscribe() refreshes the keys when the endpoint already exists', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: 'old',
        auth: 'old',
      },
    ];
    const { svc, repo } = service();
    const res = await svc.subscribe('u1', SUB);
    expect(res.updated).toBe(true);
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({ p256dh: SUB.keys.p256dh }),
    );
  });

  // D-5 (phase4 audit): knowing a victim's endpoint URL must not let
  // another account steal the row. Reassignment to a DIFFERENT user
  // requires proof of possession: BOTH subscription keys exactly as
  // stored (the same browser re-subscribing after an account switch
  // presents the identical endpoint + keys). Same-user key rotation
  // stays allowed.
  it('D-5: subscribe() refuses cross-user reassignment when p256dh differs', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'victim',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const { svc, repo } = service();
    await expect(
      svc.subscribe('attacker', {
        endpoint: SUB.endpoint,
        keys: {
          p256dh: webpush.generateVAPIDKeys().publicKey,
          auth: SUB.keys.auth,
        },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fakeRepoStore.rows[0].userId).toBe('victim');
    expect(fakeRepoStore.rows[0].p256dh).toBe(SUB.keys.p256dh);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('D-5: subscribe() refuses cross-user reassignment when only auth differs', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'victim',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const { svc, repo } = service();
    await expect(
      svc.subscribe('attacker', {
        endpoint: SUB.endpoint,
        keys: {
          p256dh: SUB.keys.p256dh,
          auth: Buffer.alloc(16, 9).toString('base64url'),
        },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fakeRepoStore.rows[0].userId).toBe('victim');
    expect(fakeRepoStore.rows[0].auth).toBe(SUB.keys.auth);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('D-5: subscribe() allows same-device account switch when both keys match', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
        userAgent: 'Chrome',
      },
    ];
    const { svc } = service();
    const res = await svc.subscribe('u2', SUB);
    expect(res).toEqual({ subscribed: true, updated: true });
    expect(fakeRepoStore.rows[0].userId).toBe('u2');
    expect(fakeRepoStore.rows[0].p256dh).toBe(SUB.keys.p256dh);
    expect(fakeRepoStore.rows[0].auth).toBe(SUB.keys.auth);
  });

  it('D-5: subscribe() allows same-user key rotation on its own endpoint', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: 'oldP256dhValue000',
        auth: 'oldAuthValue00000',
      },
    ];
    const { svc } = service();
    const res = await svc.subscribe('u1', SUB);
    expect(res.updated).toBe(true);
    expect(fakeRepoStore.rows[0].userId).toBe('u1');
    expect(fakeRepoStore.rows[0].p256dh).toBe(SUB.keys.p256dh);
    expect(fakeRepoStore.rows[0].auth).toBe(SUB.keys.auth);
  });

  it('Phase4: subscribe() serialises cap+possession checks under advisory xact locks', async () => {
    // Live race on 872c6a3: 20 concurrent subscribes landed 11 rows
    // past the 10-device cap. With a real manager the check+write
    // must run in one transaction, account lock before endpoint lock.
    const { svc, repo } = service();
    const queries: string[] = [];
    repo.manager = {
      query: jest.fn(() => Promise.resolve([])),
      transaction: jest.fn(
        (
          cb: (tx: {
            query: (sql: string, params: string[]) => Promise<void>;
            getRepository: () => unknown;
          }) => Promise<unknown>,
        ) =>
          Promise.resolve(
            cb({
              query: jest.fn((sql: string, params: string[]) => {
                void sql;
                queries.push(params[0]);
                return Promise.resolve();
              }),
              getRepository: () => repo,
            }),
          ),
      ),
    };
    const res = await svc.subscribe('u1', SUB);
    expect(res).toEqual({ subscribed: true, updated: false });
    expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
    expect(queries).toEqual([
      'push-subscribe:user:u1',
      `push-subscribe:endpoint:${SUB.endpoint}`,
    ]);
  });

  it('subscribe() rejects a non-http(s) endpoint', async () => {
    const { svc } = service();
    await expect(
      svc.subscribe('u1', { ...SUB, endpoint: 'ftp://x/y' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('unsubscribe() removes only the caller’s row', async () => {
    fakeRepoStore.rows = [{ id: 'r1', userId: 'u1', endpoint: SUB.endpoint }];
    const { svc } = service();
    const res = await svc.unsubscribe('u1', SUB.endpoint);
    expect(res.removed).toBe(true);
    expect(fakeRepoStore.rows).toHaveLength(0);
  });

  it('sendToUser() reports zero subscriptions when the user has none', async () => {
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    const res = await svc.sendToUser('u1', { title: 't', body: 'b' });
    expect(res).toEqual({ subscriptions: 0, sent: 0, failed: 0, results: [] });
    expect(sender).not.toHaveBeenCalled();
  });

  it('sendToUser() sends an encrypted payload to each subscription', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    const res = await svc.sendToUser('u1', {
      title: 'طلبك خرج للتوصيل',
      body: 'الكابتن في الطريق إليك',
      url: '/orders/1',
    });
    expect(res.sent).toBe(1);
    expect(res.failed).toBe(0);
    expect(sender).toHaveBeenCalledTimes(1);
    const [sub, payload, opts] = sender.mock.calls[0] as unknown as [
      { endpoint: string },
      string,
      { TTL: number; topic?: string },
    ];
    expect(sub.endpoint).toBe(SUB.endpoint);
    expect(JSON.parse(payload)).toEqual(
      expect.objectContaining({ title: 'طلبك خرج للتوصيل', url: '/orders/1' }),
    );
    expect(opts.TTL).toBe(4 * 3600); // coverage-mail P2-8 stale-text bound
  });

  it('sendToUser() passes an explicit tag through to the payload and the FCM topic', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    const res = await svc.sendToUser('u1', {
      title: 't',
      body: 'b',
      tag: 'order-123',
    });
    expect(res.sent).toBe(1);
    const [sub, payload, opts] = sender.mock.calls[0] as unknown as [
      { endpoint: string },
      string,
      { TTL: number; topic?: string },
    ];
    expect(sub.endpoint).toBe(SUB.endpoint);
    expect((JSON.parse(payload) as { tag: string }).tag).toBe('order-123');
    // Same order → same FCM topic, so a newer update replaces the older in transit.
    expect(opts.topic).toBe('order-123');
  });

  it('sendToUser() masks customer phones in the lock-screen payload only', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    await svc.sendToUser('u1', {
      title: 'إيصال دفع جديد لطلب',
      body: 'إيصال من أحمد (01012345678) بقيمة 250 جنيه — راجع الإيصال',
    });
    const [, payload] = sender.mock.calls[0] as unknown as [
      unknown,
      string,
      unknown,
    ];
    const parsed = JSON.parse(payload) as { body: string };
    expect(parsed.body).not.toContain('01012345678');
    expect(parsed.body).toContain('رقم مخفي');
    expect(parsed.body).not.toContain('250'); // coverage-mail P1-5 amount masked
  });

  it('sendToUser() gives each untagged send its own tag so distinct pushes stack', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    await svc.sendToUser('u1', { title: 't1', body: 'b1' });
    await svc.sendToUser('u1', { title: 't2', body: 'b2' });
    expect(sender).toHaveBeenCalledTimes(2);
    const [, payload1] = sender.mock.calls[0] as unknown as [
      unknown,
      string,
      unknown,
    ];
    const [, payload2, opts2] = sender.mock.calls[1] as unknown as [
      unknown,
      string,
      { topic?: string },
    ];
    const tag1 = (JSON.parse(payload1) as { tag: string }).tag;
    const tag2 = (JSON.parse(payload2) as { tag: string }).tag;
    expect(typeof tag1).toBe('string');
    expect(tag1.length).toBeGreaterThan(0);
    expect(tag2).not.toBe(tag1);
    expect(opts2.topic).toBe(tag2);
  });

  it('sendToUser() prunes a subscription the push service reports gone (410)', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const err = Object.assign(new Error('gone'), { statusCode: 410 });
    const sender = jest.fn(() => {
      return Promise.reject(err);
    });
    const { svc } = service(sender);
    const res = await svc.sendToUser('u1', { title: 't', body: 'b' });
    expect(res.sent).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.results[0].pruned).toBe(true);
    expect(fakeRepoStore.rows).toHaveLength(0);
  });

  it('sendToUser() keeps a subscription on a transient failure (no prune)', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const err = Object.assign(new Error('boom'), { statusCode: 500 });
    const sender = jest.fn(() => {
      return Promise.reject(err);
    });
    const { svc } = service(sender);
    const res = await svc.sendToUser('u1', { title: 't', body: 'b' });
    expect(res.results[0].pruned).toBeUndefined();
    expect(fakeRepoStore.rows).toHaveLength(1);
  });

  it('listMine() never leaks encryption keys', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
        userAgent: 'Chrome',
        createdAt: new Date(),
      },
    ];
    const { svc } = service();
    const rows = await svc.listMine('u1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('p256dh');
    expect(rows[0]).not.toHaveProperty('auth');
    expect(rows[0]).not.toHaveProperty('endpoint');
    expect(rows[0].endpointHash).toMatch(/^[0-9a-f]{64}$/);
  });

  // PUSH-PREP (finish-line slice) — the real-device plan relies on the
  // self-test hook (POST /push/test -> sendTest) and on unsubscribe
  // only ever touching the caller's own rows. A test push must NEVER
  // reach another user's device: sendTest is scoped to the caller.
  it('sendTest() sends only to the caller’s own subscriptions, never to another user’s', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
      {
        id: 'r2',
        userId: 'u2',
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint-2',
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    const res = await svc.sendTest('u1');
    expect(res.subscriptions).toBe(1);
    expect(res.sent).toBe(1);
    expect(res.failed).toBe(0);
    expect(sender).toHaveBeenCalledTimes(1);
    const [sub, payload] = sender.mock.calls[0] as unknown as [
      { endpoint: string },
      string,
    ];
    expect(sub.endpoint).toBe(SUB.endpoint);
    expect(JSON.parse(payload)).toEqual(
      expect.objectContaining({
        title: 'ديرب نجم — إشعار تجريبي',
        body: 'وصل الإشعار! ستظهر هنا تحديثات طلباتك وحجوزاتك.',
      }),
    );
  });

  it('P-1: wire payload carries no name/address/delivery code/phone', async () => {
    fakeRepoStore.rows = [
      {
        id: 'r1',
        userId: 'u1',
        endpoint: SUB.endpoint,
        p256dh: SUB.keys.p256dh,
        auth: SUB.keys.auth,
      },
    ];
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    await svc.sendToUser('u1', {
      title: 'طلب جديد من «أحمد نجاح»',
      body: 'العنوان: شارع الجمهورية رقم 12، كود التسليم: 4821، هاتف 01012345678',
    });
    const payload = JSON.parse(
      (sender.mock.calls[0] as unknown as [unknown, string])[1],
    ) as { title: string; body: string };
    for (const leak of ['أحمد', 'الجمهورية', '4821', '01012345678']) {
      expect(payload.title).not.toContain(leak);
      expect(payload.body).not.toContain(leak);
    }
    expect(payload.body).toContain('مخفي');
  });

  it('sendTest() reports zero subscriptions when the caller has none', async () => {
    const sender = jest.fn(() =>
      Promise.resolve({ statusCode: 201, body: '', headers: {} }),
    );
    const { svc } = service(sender);
    const res = await svc.sendTest('u1');
    expect(res).toEqual({ subscriptions: 0, sent: 0, failed: 0, results: [] });
    expect(sender).not.toHaveBeenCalled();
  });
});

describe('maskPhonesForPush — خصوصية هاتف العميل على شاشة القفل', () => {
  it('masks Egyptian mobiles in local, +20, 0020 and spaced forms', () => {
    expect(
      maskPhonesForPush('إيصال من أحمد (01012345678) بقيمة 250 جنيه'),
    ).toBe('إيصال من أحمد (رقم مخفي) بقيمة 250 جنيه');
    expect(maskPhonesForPush('اتصل على +201112345678 دلوقتي')).toBe(
      'اتصل على رقم مخفي دلوقتي',
    );
    expect(maskPhonesForPush('00201512345678')).toBe('رقم مخفي');
    expect(maskPhonesForPush('0101 234 5678')).toBe('رقم مخفي');
  });
  it('leaves order numbers, amounts and short codes untouched', () => {
    expect(maskPhonesForPush('الطلب DN-12345 بقيمة 250.5 جنيه وكود 4821')).toBe(
      'الطلب DN-12345 بقيمة 250.5 جنيه وكود 4821',
    );
    expect(maskPhonesForPush('مبلغ 1012345678 جنيه')).toBe(
      'مبلغ 1012345678 جنيه',
    );
  });
  // تدقيق الإشعارات الأخير (2026-12-11): بيانات دفع المالك في نص
  // إشعار الموافقة على الشروط كانت تصل شاشة القفل مكشوفة.
  it('masks owner payment details: bank account, IBAN, InstaPay handle', () => {
    const body =
      'ادفع 300 جنيه على: حساب بنكي البنك الأهلي 1234567890123456، ' +
      'إنستاباي owner@instapay، فودافون كاش 01001234567، وأرسل الإيصال';
    const masked = maskPhonesForPush(body);
    expect(masked).not.toContain('1234567890123456');
    expect(masked).not.toContain('owner@instapay');
    expect(masked).not.toContain('01001234567');
    expect(masked).toContain('300 جنيه');
    expect(
      maskPhonesForPush('حساب EG380019000500000000263180002 للتحويل'),
    ).toBe('حساب رقم مخفي للتحويل');
    expect(maskPhonesForPush('حساب 1234 5678 9012 3456')).toBe('حساب رقم مخفي');
  });
  it('masks mobiles in Arabic-Indic digits and dot-separated form (free-text receipt ref)', () => {
    expect(maskPhonesForPush('إيصال ٠١٠١٢٣٤٥٦٧٨ بقيمة 250 جنيه')).toBe(
      'إيصال رقم مخفي بقيمة 250 جنيه',
    );
    expect(maskPhonesForPush('إيصال 0101.234.5678')).toBe('إيصال رقم مخفي');
    expect(maskPhonesForPush('إيصال 0101-234-5678')).toBe('إيصال رقم مخفي');
  });
  it('masks email (new-registration notice) but keeps dates', () => {
    expect(
      maskPhonesForPush('مستخدم جديد سجّل: «أحمد» (ahmed@example.com)'),
    ).toBe('مستخدم جديد سجّل: «أحمد» (رقم مخفي)');
    expect(maskPhonesForPush('تجربتك شغالة لحد 2026-12-31')).toBe(
      'تجربتك شغالة لحد 2026-12-31',
    );
  });
  // فريق 13 جولة 1 (2026-12-12): صيغ كانت تتسرب لشاشة القفل.
  it('masks parenthesised and slash-separated mobiles, and landlines', () => {
    expect(maskPhonesForPush('موبايل العميل (0101) 234 5678')).toBe(
      'موبايل العميل رقم مخفي',
    );
    expect(maskPhonesForPush('موبايل 0101/234/5678')).toBe('موبايل رقم مخفي');
    expect(maskPhonesForPush('هاتف 0223456789')).toBe('هاتف رقم مخفي');
  });
  it('masks short/slash bank accounts and bare InstaPay handles in owner payment text', () => {
    const body =
      'ادفع 300 جنيه على: حساب بنكي البنك الأهلي 12345678901، ' +
      'إنستاباي ahmed.nagah، فودافون كاش 01001234567، وأرسل الإيصال';
    const masked = maskPhonesForPush(body);
    expect(masked).not.toContain('12345678901');
    expect(masked).not.toContain('ahmed.nagah');
    expect(masked).not.toContain('01001234567');
    expect(masked).toContain('300 جنيه');
    expect(maskPhonesForPush('حساب بنكي بنك مصر 1234/5678/9012')).toBe(
      'حساب بنكي بنك مصر رقم مخفي',
    );
    expect(maskPhonesForPush('حساب 1234/5678/9012/3456')).toBe('حساب رقم مخفي');
  });
  it('keeps order numbers and slash dates intact', () => {
    expect(maskPhonesForPush('طلب DN-20261212-1234 بقيمة 1500 جنيه')).toBe(
      'طلب DN-20261212-1234 بقيمة 1500 جنيه',
    );
    expect(maskPhonesForPush('موعدك 31/12/2026 الساعة 10')).toBe(
      'موعدك 31/12/2026 الساعة 10',
    );
  });
});

describe('maskPrivateForPush — Phase8-B P-1 names/addresses/codes', () => {
  it('masks delivery/OTP codes but keeps the instruction without digits', () => {
    expect(maskPrivateForPush('كود التسليم: 4821 — قوله للكابتن')).toBe(
      'كود التسليم: مخفي — قوله للكابتن',
    );
    expect(maskPrivateForPush('رمز التحقق ٩٨٧٦٥٤')).toBe('رمز التحقق مخفي');
    expect(
      maskPrivateForPush('أدخل كود التسليم في تطبيقك لتأكيد الاستلام'),
    ).toBe('أدخل كود التسليم في تطبيقك لتأكيد الاستلام');
    // Generic short order code (no delivery/OTP label) stays.
    expect(maskPrivateForPush('الطلب DN-12345 وكود 4821')).toBe(
      'الطلب DN-12345 وكود 4821',
    );
  });
  it('masks addresses after their label and bare street+number', () => {
    expect(
      maskPrivateForPush(
        'العنوان: شارع الجمهورية رقم 12، ديرب نجم — هاتف 01012345678',
      ),
    ).toBe('العنوان: مخفي، ديرب نجم — هاتف رقم مخفي');
    expect(maskPrivateForPush('التوصيل إلى شارع البحر عمارة 7 الليلة')).toBe(
      'التوصيل إلى عنوان مخفي الليلة',
    );
  });
  it('masks quoted names/shops and narrow unquoted sender names', () => {
    expect(
      maskPrivateForPush('وصل مسؤول التوصيل «محمد علي» لتسليم طلبك DN-9'),
    ).toBe('وصل مسؤول التوصيل «مخفي» لتسليم طلبك DN-9');
    expect(
      maskPrivateForPush('مستخدم جديد سجّل: «أحمد نجاح» (ahmed@example.com)'),
    ).toBe('مستخدم جديد سجّل: «مخفي» (رقم مخفي)');
    expect(
      maskPrivateForPush('إيصال من أحمد نجاح (01012345678) بقيمة 250 جنيه'),
    ).toBe('إيصال من مخفي (رقم مخفي) بقيمة مبلغ مخفي');
    expect(maskPrivateForPush('العميل: سارة محمد، الطلب جاهز')).toBe(
      'العميل: مخفي، الطلب جاهز',
    );
  });
  it('keeps fixed UI labels and amounts/order numbers readable', () => {
    expect(
      maskPrivateForPush(
        'اضغط «تم الاستلام» بعد استلام طلبك DN-12345 بقيمة 250 جنيه',
      ),
    ).toBe('اضغط «تم الاستلام» بعد استلام طلبك DN-12345 بقيمة مبلغ مخفي');
  });
  it('masks medicine after its label (rx context)', () => {
    expect(maskPrivateForPush('الدواء: أموكسيسيلين 500، جاهز للاستلام')).toBe(
      'الدواء: مخفي، جاهز للاستلام',
    );
  });
  it('is idempotent (masked again at queue + wire)', () => {
    const once = maskPrivateForPush(
      'كود التسليم: 4821 للعميل «أحمد» 01012345678',
    );
    expect(maskPrivateForPush(once)).toBe(once);
  });
});
