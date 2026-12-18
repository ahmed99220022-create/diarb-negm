// عميل SSE في الواجهة: اتصال بتوكن، تحديث فوري عند الإشارة،
// إعادة اتصال بتراجع، وpolling البطيء احتياطي (2-4 دقائق).
import { readFileSync } from 'fs';
import { join } from 'path';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('realtime SSE frontend', () => {
  it('يتصل بـ/push/events بتوكن Bearer ويقرأ التدفق', () => {
    expect(html).toContain("API_BASE + '/push/events'");
    expect(html).toContain("'Accept': 'text/event-stream'");
    expect(html).toContain('res.body.getReader()');
  });
  it('الإشارة تحدّث الإشعارات والطلبات فورًا وترسم بأمان', () => {
    expect(html).toContain('function dnRtRefresh()');
    expect(html).toContain('w4SyncNotifs()');
    expect(html).toContain('w4SyncMyOrders()');
    expect(html).toContain('w6SafeRender()');
  });
  it('إعادة اتصال بتراجع لحد 30 ثانية ووقف بلا توكن', () => {
    expect(html).toContain('Math.min(30000, __dnRt.backoff * 2)');
    expect(html).toContain('if(!tok){ dnRtStop(); return; }');
  });
  it('401/403 يوقف إعادة الاتصال لحد ما التوكن يتغير', () => {
    expect(html).toContain('__dnRt.deadToken = tok');
    expect(html).toContain(
      'if(__dnRt.deadToken && __dnRt.deadToken === tok) return;',
    );
  });
  it('التبويب المطرود (evicted) يقف 5 دقائق بلا دوران طرد', () => {
    expect(html).toContain("block.indexOf('event: evicted')");
    expect(html).toContain('__dnRt.evictedUntil = Date.now() + 300000');
    expect(html).toContain(
      'if(__dnRt.evictedToken === tok && Date.now() < __dnRt.evictedUntil) return;',
    );
  });
  it('revoked من الخادم يوقف إعادة الاتصال بنفس التوكن', () => {
    expect(html).toContain("block.indexOf('event: revoked')");
    expect(html).toContain(
      'if(__dnRt.revoked){ __dnRt.revoked = false; __dnRt.deadToken = tok; return; }',
    );
  });
  it('permissions-changed يعيد الاتصال (مش توكن ميت) عشان الصلاحيات تتقرأ من جديد', () => {
    expect(html).toContain("block.indexOf('permissions-changed') >= 0");
  });
  it('503 shed (D-2 global ceiling) honours Retry-After and parks, no 2s retry', () => {
    expect(html).toContain("res.headers.get('Retry-After')");
    expect(html).toContain('__dnRt.shedUntil = Date.now() + sw');
    expect(html).toContain('if(Date.now() < __dnRt.shedUntil) return;');
  });
  it('full-jitter reconnect: wait = random(0, cap), and the 5s check cannot defeat the park', () => {
    // Design §5.1: deterministic 2s→30s synchronises a mass
    // disconnect into a thundering herd. Full jitter spreads it.
    expect(html).toContain(
      'var wait = Math.floor(Math.random() * __dnRt.backoff);',
    );
    // The 5s interval calls dnRtConnect unconditionally; without a
    // park guard it reconnected at ≤5s whatever the backoff said.
    expect(html).toContain(
      'if(__dnRt.retryToken === tok && Date.now() < __dnRt.retryUntil) return;',
    );
    expect(html).toContain('__dnRt.retryUntil = Date.now() + wait;');
  });
  it('resync on reconnect (not first connect): missed signal self-heals, no 2-4min poll wait', () => {
    // Design §5.2: payload is a signal, not data — refetching on
    // reconnect closes the disconnect gap without replay machinery.
    // dnRtRefresh itself is hidden-tab aware + 3s throttled.
    expect(html).toContain('if(__dnRt.everConnected) dnRtRefresh();');
    expect(html).toContain('__dnRt.everConnected = true;');
  });
  it('polling البطيء لسه موجود احتياطيًا', () => {
    expect(html).toContain('dnPollIntervalMs');
    expect(html).toContain('120000');
  });
});
