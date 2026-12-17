// فحص حي 2026-12-10 (ب) — «المشتركين» حمّلت في ~50 ثانية.
// القراءات اللي السويب راكب عليها (listSubscribers / duesSummary /
// listDue) كانت await للسويب كله قبل القراءة، والسويب غير المخنوق
// بيكرر batch الملخصات + تذكير متسلسل لكل تاجر مدين — فأول تحميل
// بعد صحيان Railway بيعدّي مهلة الواجهة. الإصلاح: kick في الخلفية
// (kickDueSubscriptionSweep) والمسار اليدوي بس هو الـ awaited.
// تثبيت مصدري على نمط مواصفات الواجهة في المشروع.
import * as fs from 'fs';
import * as path from 'path';

const SRC = fs.readFileSync(path.join(__dirname, 'people.module.ts'), 'utf-8');

describe('due-sweep never blocks owner reads', () => {
  it('the three owner reads kick the sweep in the background', () => {
    expect(SRC.match(/this\.kickDueSubscriptionSweep\(\);/g)).toHaveLength(3);
  });

  it('no read path awaits the sweep (only the manual POST returns its result)', () => {
    expect(SRC).not.toContain('await this.runDueSubscriptionSweep()');
    expect(SRC).toContain('return this.svc.runDueSubscriptionSweep(');
  });

  it('the kick is fire-and-forget with logged failures', () => {
    const start = SRC.indexOf('private kickDueSubscriptionSweep()');
    expect(start).toBeGreaterThan(-1);
    const body = SRC.slice(
      start,
      SRC.indexOf('async runDueSubscriptionSweep', start),
    );
    expect(body).toContain('void this.runDueSubscriptionSweep()');
    expect(body).toContain('.catch(');
    expect(body).toContain('[due-sweep] background sweep failed:');
  });
});
