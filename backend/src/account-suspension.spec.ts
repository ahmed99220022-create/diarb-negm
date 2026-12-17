// R4-D421 — إشعار تعليق/حظر الحساب العام ورسالة رفض الدخول.
import {
  suspensionNoticeFor,
  accountStatusLoginMessageAr,
} from './account-suspension';

describe('R4-D421 إشعار تعليق الحساب', () => {
  it('نشط -> موقوف: إشعار عام واحد بلا سبب/مدة/اعتراض', () => {
    const n = suspensionNoticeFor('active', 'suspended');
    expect(n?.actionKind).toBe('account_suspended');
    expect(n?.titleAr).toBe('تم تعليق حسابك');
    expect(n?.bodyAr).toContain('تواصل مع الدعم');
    expect(n?.bodyAr).not.toMatch(/سبب|لأن|يوم|أسبوع|اعتراض|استئناف/);
  });
  it('نشط -> محظور، وموقوف -> محظور: إشعار حظر عام', () => {
    expect(suspensionNoticeFor('active', 'banned')?.titleAr).toBe(
      'تم حظر حسابك',
    );
    expect(suspensionNoticeFor('suspended', 'banned')?.actionKind).toBe(
      'account_banned',
    );
    expect(suspensionNoticeFor('banned', 'suspended')?.actionKind).toBe(
      'account_suspended',
    );
  });
  it('تعليق مكرر بلا تغيير: لا إشعار ثانٍ', () => {
    expect(suspensionNoticeFor('suspended', 'suspended')).toBeNull();
    expect(suspensionNoticeFor('banned', 'banned')).toBeNull();
    expect(suspensionNoticeFor('active', 'active')).toBeNull();
  });
  it('فك التعليق: لا نسخة تعليق', () => {
    expect(suspensionNoticeFor('suspended', 'active')).toBeNull();
    expect(suspensionNoticeFor('banned', 'active')).toBeNull();
  });
  it('رسالة رفض الدخول عربية عامة بلا حالة خام', () => {
    for (const s of ['suspended', 'banned', 'whatever', null, undefined]) {
      const m = accountStatusLoginMessageAr(s as any);
      expect(m).toMatch(/[\u0600-\u06FF]/);
      expect(m).not.toContain('suspended');
      expect(m).not.toContain('banned');
    }
    expect(accountStatusLoginMessageAr('suspended')).toContain('موقوف');
    expect(accountStatusLoginMessageAr('banned')).toContain('محظور');
  });
});
