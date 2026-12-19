// النسخ الاحتياطي الكامل — دبابيس مصدر الواجهة (أحمد 2026-12-11).
// القسم مخفي تمامًا عمّن لا يحمل admin.backup ومخفي قبل تفعيل
// الميزة على الخادم؛ السلوك الخادمي في platform-backup.e2e-spec.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('platform backup — frontend pins', () => {
  it('تبويب النسخ الاحتياطي في لوحة المالك بشرط الصلاحية ويبين حالة عدم التفعيل', () => {
    expect(HTML).toContain("['backup','النسخ الاحتياطي']");
    expect(HTML).toContain(
      "if(tab === 'backup') return (typeof wBackupCanView === 'function') && wBackupCanView(); /* ADM-043: status view shows OFF state too */",
    );
    expect(HTML).toContain("adminTab==='backup'");
    expect(HTML).toContain('function adminBackup()');
    expect(HTML).toContain("if(!wBackupCanView()) return '';");
    expect(HTML).toContain('if(window.__backupEnabled !== true){');
  });

  it('زر نسخة كاملة + تأكيد + تحذير بيانات حقيقية', () => {
    expect(HTML).toContain('نسخة احتياطية كاملة');
    // عيب حي 2026-12-11: confirm() المتصفح اتلغى بصمت فبان الزر
    // ميت — التأكيد داخل التطبيق بزر صريح ورسالة فورية.
    expect(HTML).toContain('onclick="wBackupCreateAsk()"');
    expect(HTML).toContain(
      'onclick="wBackupCreate()">أيوه، اعمل النسخة</button>',
    );
    expect(HTML).toContain('onclick="wBackupCreateCancel()"');
    expect(HTML).toContain("toast('جاري إنشاء النسخة الاحتياطية الكاملة…')");
    expect(HTML).not.toContain("if(!confirm('النسخة الاحتياطية الكاملة");
    expect(HTML).toContain('النسخ دي فيها بيانات حقيقية كاملة');
    expect(HTML).toContain('ما ترفعهاش لأي مكان عام');
    expect(HTML).toContain('3 الفجر بتوقيت القاهرة');
    expect(HTML).toContain('آخر 7 نسخ ليلية');
  });

  it('قائمة بالتاريخ والحجم وتنزيل ومسح بتأكيد لكل نسخة', () => {
    expect(HTML).toContain('النسخ الموجودة');
    expect(HTML).toContain('wBackupDownload(');
    expect(HTML).toContain('wBackupDelete(');
    expect(HTML).toContain('تمسح النسخة دي خالص؟');
    expect(HTML).toContain('/admin/backups/');
    expect(HTML).toContain('/admin/backups/status');
  });

  it('صلاحية admin.backup قابلة للمنح من محرر الأدوار بتحذير صريح', () => {
    expect(HTML).toContain(
      "['admin.backup','النسخ الاحتياطي الكامل (إنشاء وتنزيل ومسح)']",
    );
  });

  it('D-BK1: محرر الأدوار يرفض admin.backup على دور أساسي', () => {
    expect(HTML).toContain(
      "domain === 'admin.backup' && on && ['admin','customer','vendor','courier'].indexOf(_bkRoleName) > -1",
    );
    expect(HTML).toContain('صلاحية النسخ الاحتياطي ما تتكتبش على دور أساسي');
  });

  it('قسم استعادة مستقل داخل سيرفرات التحكم للمالك بس (أحمد 2026-12-19)', () => {
    expect(HTML).toContain('function ownerRestoreCard()');
    expect(HTML).toContain('h += ownerRestoreCard();');
    expect(HTML).toContain('id="owner-restore-card"');
    expect(HTML).toContain('استعادة نسخة احتياطية');
    expect(HTML).toContain('/restore-preview');
    expect(HTML).toContain('/admin/backups/restore-history');
    expect(HTML).toContain('owner-restore-confirm');
    expect(HTML).toContain('سجل تدقيق الاستعادة');
    // فصل Restore عن Rollback وData Reset مكتوب صراحة في القسم.
    expect(HTML).toContain('غير تصفير البيانات');
  });

  it('مهلة إنشاء الواجهة أطول من مهلة الخادم (31د مقابل 30د)', () => {
    expect(HTML).toContain(
      "apiPost('/admin/backups', {}, {timeoutMs: 1860000, retries: 0})",
    );
  });
});
