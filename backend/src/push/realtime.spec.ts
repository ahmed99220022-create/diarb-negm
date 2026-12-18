// تحديث لحظي SSE (2026-12-12): إشارة صغيرة لصاحبها بس، فورًا،
// بلا نص ولا بيانات حساسة؛ حد الاتصالات وتنظيفها عند الإغلاق.
import { RealtimeService, PushService } from './push.module';

describe('RealtimeService (SSE)', () => {
  it('emit يوصل لصاحبه بس وفورًا (<50ms) وبلا نص', (done) => {
    const rt = new RealtimeService();
    const t0 = Date.now();
    let gotOther = false;
    const subOther = rt.stream('user-b').subscribe((m) => {
      if (m.type === 'dn') gotOther = true;
    });
    const sub = rt.stream('user-a').subscribe((m) => {
      if (m.type !== 'dn') return;
      try {
        expect(Date.now() - t0).toBeLessThan(50);
        expect(gotOther).toBe(false);
        const data = m.data as Record<string, unknown>;
        expect(data.kind).toBe('notification');
        expect(data.title).toBeUndefined();
        expect(data.body).toBeUndefined();
        // الإشارة خفيفة: أقل من 120 بايت على السلك
        expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(120);
        sub.unsubscribe();
        subOther.unsubscribe();
        done();
      } catch (e) {
        done(e as Error);
      }
    });
    expect(
      rt.emit('user-a', {
        kind: 'notification',
        tag: 'order-1',
        at: Date.now(),
      }),
    ).toBe(1);
    expect(rt.emit('nobody', { kind: 'notification', at: Date.now() })).toBe(0);
  });

  it('حد 5 اتصالات: السادس يقفل الأقدم، والإلغاء ينضف', () => {
    const rt = new RealtimeService();
    const subs = Array.from({ length: 6 }, () =>
      rt.stream('u').subscribe(() => {}),
    );
    expect(rt.connectionCount('u')).toBe(5);
    subs.forEach((s) => s.unsubscribe());
    expect(rt.connectionCount('u')).toBe(0);
  });

  it('sendToUser يبعت الإشارة اللحظية حتى لو VAPID مش مهيأ', async () => {
    const rt = new RealtimeService();
    const seen: string[] = [];
    const sub = rt.stream('u1').subscribe((m) => {
      if (m.type === 'dn') seen.push('dn');
    });
    const repo = { find: () => Promise.resolve([]) } as never;
    const svc = new PushService(repo, undefined, rt);
    const old = { ...process.env };
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
    try {
      await expect(
        svc.sendToUser('u1', { title: 'طلب جديد', body: '...' }),
      ).rejects.toThrow();
    } finally {
      Object.assign(process.env, old);
    }
    expect(seen).toEqual(['dn']);
    sub.unsubscribe();
  });
});
