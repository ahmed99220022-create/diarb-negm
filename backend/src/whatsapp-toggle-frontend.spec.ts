// تنبيهات واتساب — دبابيس المصدر للواجهة (Ahmed 2026-12-08 22:33).
// زرّا «تفعيل» و«عدم تفعيل» جنب خيار «تنبيهات واتساب» في لوحة المالك
// (تبويب الإعدادات — owner-only أصلًا)، والافتراضي غير مفعّل.
// السلوك نفسه يُثبت حيًا في whatsapp-toggle.e2e-spec.ts؛ هنا تُثبَّت
// عناصر الواجهة بالنص حتى لا تُحذف أو تُبدَّل بصمت.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');

describe('WhatsApp toggle — frontend pins', () => {
  it('قسم «تنبيهات واتساب» في إعدادات المالك (للمالك فقط)', () => {
    expect(HTML).toContain('تنبيهات واتساب');
    expect(HTML).toContain('للمالك بس'); // RTL wave: «فقط» → «بس» (نفس المعنى، الصياغة المصرية)
    expect(HTML).toContain('الافتراضي غير مفعّل');
  });

  it('زرّان جنب الخيار: تفعيل + عدم تفعيل', () => {
    expect(HTML).toContain('id="wa-btn-enable"');
    expect(HTML).toContain('onclick="waEnable()"');
    expect(HTML).toContain('id="wa-btn-disable"');
    expect(HTML).toContain('onclick="waDisable()"');
  });

  it('الحالة ظاهرة + رقم الإرسال قابل للتغيير', () => {
    expect(HTML).toContain('id="wa-status-line"');
    expect(HTML).toContain('id="wa-number"');
    expect(HTML).toContain('onclick="waSaveNumber()"');
    expect(HTML).toContain('onclick="waCheckConnection()"');
  });

  it('تفعيل بلا ربط يفتح صفحة التفعيل في تبويب جديد', () => {
    expect(HTML).toContain("window.open(res.activationUrl, '_blank')");
    expect(HTML).toContain('needsConnection');
  });

  it('حارس الرحلة الواحدة على الزرّين (D10)', () => {
    expect(HTML).toContain('window.__waBusy');
  });

  it('أفعال المالك محروسة بـ guardOwnerOnly', () => {
    expect(HTML).toContain("guardOwnerOnly('تفعيل تنبيهات واتساب')");
    expect(HTML).toContain("guardOwnerOnly('عدم تفعيل تنبيهات واتساب')");
    expect(HTML).toContain("guardOwnerOnly('تغيير رقم إرسال واتساب')");
  });

  it('لما يكون غير مفعّل: صفر رسايل واتساب، وإشعارات التطبيق تكمل', () => {
    expect(HTML).toContain('مفيش أي رسالة واتساب بتتبعت');
    expect(HTML).toContain('إشعارات التطبيق بتكمل عادي');
  });

  it('لا رسايل تسويقية أبدًا — معاملات فقط', () => {
    expect(HTML).toContain('مفيش رسايل تسويقية');
  });

  it('الحالة تُجلب من الخادم مرة واحدة عند فتح الإعدادات', () => {
    expect(HTML).toContain("apiGet('/admin/whatsapp/status')");
  });

  it('«اكتب الرقم واضغط تفعيل»: زر التفعيل يحفظ الرقم من الحقل أولًا', () => {
    expect(HTML).toContain('«اكتب الرقم واضغط تفعيل»');
    expect(HTML).toContain('الرقم من الحقل يتحفظ أولًا لو اتغيّر');
    expect(HTML).toContain('الرقم بيتحفظ تلقائيًا مع الضغطة');
  });

  it('بيانات الربط في Meta ظاهرة: webhook + توكن التحقق + رابط التفعيل', () => {
    expect(HTML).toContain('بيانات الربط في Meta');
    expect(HTML).toContain('توكن التحقق');
    expect(HTML).toContain('فتح صفحة التفعيل في Meta');
    expect(HTML).toContain('onclick="waOpenActivation()"');
    expect(HTML).toContain('onclick="waCopyWebhook()"');
    expect(HTML).toContain('onclick="waCopyVerifyToken()"');
  });
});
