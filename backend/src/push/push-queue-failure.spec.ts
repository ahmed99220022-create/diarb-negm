// P4 ops/integration (2026-12-17): a queued push whose every
// endpoint fails retryably must NOT be ACKed as delivered —
// runPushJob throws so the queue retries and finally
// dead-letters. Pruned endpoints (410) are permanent (no retry),
// partial success completes (no duplicate to delivered devices),
// and no subscriptions is a successful no-op.
import * as webpush from 'web-push';
import { PushService } from './push.module';
import { InProcessQueue } from '../scale/queue';

const KEYS = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbz-8s5X73g', auth: 'tBHItJI5svbpez7KI4CCXg' };

function serviceWith(rows: any[], sender: any) {
  const store = { rows: [...rows] };
  const repo: any = {
    find: jest.fn(async ({ where }: any) =>
      store.rows.filter((r) => !where?.userId || r.userId === where.userId)),
    delete: jest.fn(async (where: any) => {
      const before = store.rows.length;
      store.rows = store.rows.filter((r) => r.id !== where.id);
      return { affected: before - store.rows.length };
    }),
  };
  return { svc: new PushService(repo, sender), store };
}

const row = (id: string) => ({
  id, userId: 'u1',
  endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
  p256dh: KEYS.p256dh, auth: KEYS.auth,
});
const payload = { title: 'عنوان', body: 'نص', tag: 'order-1' };

describe('PushService queue failure honesty (P4)', () => {
  const OLD_ENV = { ...process.env };
  beforeAll(() => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:test@example.invalid';
    delete process.env.SCALE_QUEUE_ENABLED;
  });
  afterAll(() => { process.env = { ...OLD_ENV }; });

  it('all endpoints 500 -> throws (queue retries/DLQ, never delivered)', async () => {
    const sender = jest.fn(async () => {
      const e: any = new Error('push service down'); e.statusCode = 500; throw e;
    });
    const { svc } = serviceWith([row('a'), row('b')], sender);
    await expect(svc.runPushJob('u1', payload)).rejects.toThrow(/not delivered/);
    expect(sender).toHaveBeenCalledTimes(2);
  });

  it('network failure without statusCode -> throws', async () => {
    const sender = jest.fn(async () => { throw new Error('ECONNRESET'); });
    const { svc } = serviceWith([row('a')], sender);
    await expect(svc.runPushJob('u1', payload)).rejects.toThrow(/not delivered/);
  });

  it('all endpoints 410 pruned -> resolves (permanent, rows deleted)', async () => {
    const sender = jest.fn(async () => {
      const e: any = new Error('gone'); e.statusCode = 410; throw e;
    });
    const { svc, store } = serviceWith([row('a')], sender);
    await expect(svc.runPushJob('u1', payload)).resolves.toBeUndefined();
    expect(store.rows).toHaveLength(0);
  });

  it('partial success -> resolves (no duplicate to delivered device)', async () => {
    const sender = jest.fn(async (sub: any) => {
      if (sub.endpoint.endsWith('/a')) return { statusCode: 201 };
      const e: any = new Error('down'); e.statusCode = 503; throw e;
    });
    const { svc } = serviceWith([row('a'), row('b')], sender);
    await expect(svc.runPushJob('u1', payload)).resolves.toBeUndefined();
  });

  it('no subscriptions -> resolves (bell row is the durable record)', async () => {
    const sender = jest.fn(async () => ({ statusCode: 201 }));
    const { svc } = serviceWith([], sender);
    await expect(svc.runPushJob('u1', payload)).resolves.toBeUndefined();
    expect(sender).not.toHaveBeenCalled();
  });

  it('end-to-end in-process queue: failing push dead-letters after retries', async () => {
    const sender = jest.fn(async () => {
      const e: any = new Error('down'); e.statusCode = 500; throw e;
    });
    const { svc } = serviceWith([row('a')], sender);
    const q = new InProcessQueue(1, 10, 60_000, 1);
    q.register('push.send', async (job: any) =>
      svc.runPushJob(job.payload.userId, job.payload.payload));
    await q.enqueue('push.send', { userId: 'u1', payload });
    // drain() + retry timers: poll until dead-lettered (bounded).
    for (let i = 0; i < 100 && q.deadLetters().length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(q.deadLetters()).toHaveLength(1);
    expect(sender.mock.calls.length).toBe(3); // MAX_ATTEMPTS
    q.close();
  });
});
