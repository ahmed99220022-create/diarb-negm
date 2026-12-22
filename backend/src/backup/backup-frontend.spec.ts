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
    expect(HTML).toContain("actionPreview('backup.restore'");
    expect(HTML).not.toContain('/restore-preview');
    expect(HTML).toContain('/admin/backups/restore-history');
    expect(HTML).toContain('owner-restore-confirm');
    expect(HTML).toContain('سجل تدقيق الاستعادة');
    // فصل Restore عن Rollback وData Reset مكتوب صراحة في القسم.
    expect(HTML).toContain('غير تصفير البيانات');
    // ملفات التخزين الخارجي: تحذير ثابت قبل المعاينة + عدد في
    // المعاينة + تنبيه بعد النجاح (أدلة حسن 2026-12-19).
    // Ported onto be1aa4d3: the evolved card states the same
    // boundary in its own wording (external box + count + reconcile).
    expect(HTML).toContain('الصور والإيصالات مش جوه النسخة الاحتياطية');
    expect(HTML).toContain(
      'Photos and receipts are not inside the backup',
    );
    expect(HTML).toContain('pv.externalMediaRefs');
    expect(HTML).toContain(
      'الملفات الخارجية نفسها مش مشمولة في النسخة الاحتياطية',
    );
  });

  it('ملاحظات حسن البصرية: ملخص فوري وتفاصيل مطوية وتحذير خارجي مستقل', () => {
    // ملخص فوري بالحكم قبل أي تفاصيل.
    expect(HTML).toContain('restore-summary');
    expect(HTML).toContain('النسخة الاحتياطية سليمة ومتوافقة');
    // التفاصيل والتحذيرات مطوية، وشرح آلية الاستعادة مطوي كمان.
    expect(HTML).toContain('details class="restore-details"');
    expect(HTML).toContain('تفاصيل الفحص والتحذيرات');
    expect(HTML).toContain('إزاي الاستعادة بتشتغل؟');
    // تحذير الملفات الخارجية صندوق مستقل واضح بعدد الملفات.
    expect(HTML).toContain('restore-external');
    expect(HTML).toContain('الصور والإيصالات مش جوه النسخة الاحتياطية');
    expect(HTML).toContain('externalMediaRefs');
    // غياب الجرد = غير معروف لا صفر (gap external_media).
    expect(HTML).toContain('pv.externalMedia.known');
    expect(HTML).toContain('غير معروف — النسخة دي مفيهاش جرد ملفات خارجية');
    expect(HTML).toContain('does not mean zero');
    expect(HTML).toContain('extReconcile');
    // زر التنفيذ كبير وواضح، وخانات بعرض كامل وحجم خط 16 للموبايل.
    expect(HTML).toContain('restore-execute');
    expect(HTML).toContain(
      '#owner-restore-card .restore-execute{width:100%;min-height:56px',
    );
    expect(HTML).toContain(
      '@media (max-width:480px){#owner-restore-card .form-actions .btn{flex:1 1 100%',
    );
    // مصطلحات عربية موحدة: «نسخة أمان» و«نسخة احتياطية» بس.
    expect(HTML).not.toContain('نسخة حماية');
    expect(HTML).not.toContain('نسخة الحماية');
    expect(HTML).toContain('فحص النسخة الاحتياطية');
    // ملخص فوري كامل (حسن): تاريخ وحجم وجداول وسجلات وحالة تحقق
    // قبل التفاصيل المطوية، وزر بصياغة عربية موحدة.
    expect(HTML).toContain('حالة التحقق: ناجح');
    expect(HTML).toContain('حالة التحقق: فاشل');
    // أسباب الرفض الخام من الخادم تظهر للمالك، مش حكم عام بس.
    expect(HTML).toContain('restore-problems');
    expect(HTML).toContain('pv.problems.map');
    expect(HTML).toContain('أسباب الرفض:');
    expect(HTML).toContain('استعادة النسخة الاحتياطية الآن');
    expect(HTML).not.toContain("msT('استعادة النسخة الاحتياطية دي دلوقتي'");
    const summaryAt = HTML.indexOf('restore-summary" style');
    const foldedAt = HTML.indexOf('تفاصيل الفحص والتحذيرات');
    const summaryBlock = HTML.slice(summaryAt, foldedAt);
    expect(summaryBlock).toContain('wBackupFmtSize(pv.sizeBytes)');
    expect(summaryBlock).toContain('pv.tablesCount');
    expect(summaryBlock).toContain('pv.backupRows');
    expect(summaryBlock).toContain('حالة التحقق');
  });

  it('تعديلات حسن 2026-12-19: بيئة مستهدفة وفرق سجلات وبصمة وزر تدميري', () => {
    expect(HTML).toContain('restore-target');
    expect(HTML).toContain('البيئة المستهدفة: ');
    expect(HTML).toContain('pv.targetDatabase');
    expect(HTML).toContain('restore-diff');
    expect(HTML).toContain('تحذير: فرق عدد السجلات');
    expect(HTML).toContain('رقم النسخة الاحتياطية: ');
    expect(HTML).toContain('ownerRestoreCopyFingerprint');
    expect(HTML).toContain('نسخ البصمة');
    expect(HTML).toContain('مربوط بالنسخة والبيئة والبصمة المعروضة فوق');
    expect(HTML).toContain(
      'background:linear-gradient(135deg,#b91c1c,#7f1d1d)',
    );
    expect(HTML).not.toContain('btn btn-green restore-execute');
    expect(HTML).toContain('الملفات الخارجية نفسها مش مشمولة');
    expect(HTML).toContain('restore-confirm-field{margin-top:22px}');
  });

  it('مراجعة Gemini البصرية 2026-12-19: قائمة قصيرة وسهم طي وplaceholder وبصمة monospace وإطار جانبي', () => {
    // 1) نص خيار النسخة مختصر (من غير كلمات المنطقة الزمنية والثواني)
    // عشان ما يتقصش على الموبايل، مع ellipsis احتياطي.
    expect(HTML).toContain(
      "replace(' Africa/Cairo', '').replace(/(\\d{2}:\\d{2}):\\d{2}/, '$1')",
    );
    expect(HTML).toContain('#owner-restore-card select{text-overflow:ellipsis');
    expect(HTML).toContain("replace('ميجابايت','ميجا')");
    // 2) سهم طي واضح لصندوقي الطي وبيلف عند الفتح.
    expect(HTML).toContain('details.restore-details summary::after');
    expect(HTML).toContain("content:'\\25BE'");
    expect(HTML).toContain(
      'details.restore-details[open] summary::after{transform:rotate(180deg)}',
    );
    // 3) placeholder تعليمي مش الكلمة لوحدها، عربي وإنجليزي.
    expect(HTML).toContain("(en ? 'Type RESTORE' : 'اكتب كلمة استعادة')");
    expect(HTML).not.toContain("placeholder=\"' + (en ? 'RESTORE'");
    // 4) البصمة monospace في الملخص والتفاصيل.
    expect(HTML).toContain(
      '.restore-fingerprint{overflow-wrap:normal;word-break:normal',
    );
    expect(HTML).toContain(
      '.restore-fp-group{display:inline-block;white-space:nowrap}',
    );
    expect(HTML).toContain(
      '#owner-restore-card select{text-overflow:ellipsis;white-space:nowrap;overflow:hidden;padding-inline-end:28px;font-size:16px}',
    );
    expect(HTML).toContain(
      '.notice-green.restore-summary{border-inline-start:6px solid #16a34a}',
    );
    expect(HTML).toContain('.restore-actions .btn{flex:1 1 0;min-height:52px');
    expect(HTML).toContain('ui-monospace');
    expect(HTML).toContain('slice(0, 16)).match(/.{1,4}/g');
    // 5) إطار جانبي مميز للبيئة المستهدفة والتحذيرات.
    expect(HTML).toContain(
      '.restore-target{margin-top:12px;font-size:1.05rem;font-weight:900;line-height:1.7;border-inline-start:6px solid #b91c1c}',
    );
    expect(HTML).toContain('border-inline-start:6px solid #d97706');
    expect(HTML).toContain(
      '.restore-external{border-inline-start:6px solid #b91c1c}',
    );
  });

  it('مراجعة كلود البصرية 2026-12-19: أرقام عريضة واسم قاعدة ثابت وبصمة مجمعة وشارة بيئة', () => {
    // أرقام السجلات والفرق عريضة في الملخص والتحذير.
    expect(HTML).toContain("'<b>' + pv.backupRows + '</b>'");
    expect(HTML).toContain("'<b>' + pv.currentRows + '</b>'");
    expect(HTML).toContain("'<b>' + rowDiff + '</b>'");
    // اسم قاعدة البيانات سطر مستقل ما ينكسرش.
    expect(HTML).toContain('.restore-db-name{display:block;white-space:nowrap');
    expect(HTML).toContain('class="restore-db-name"');
    // البصمة monospace بمجموعات 4 للقراءة (النسخ من الحالة الخام).
    expect(HTML).toContain('match(/.{1,4}/g');
    // شارة بيئة + اسم القاعدة جنب زر الاستعادة.
    expect(HTML).toContain('restore-env-badge');
    expect(HTML).toContain("msT('البيئة: ','Environment: ') + envLabel");
    const badgeAt = HTML.indexOf('class="restore-env-badge">');
    const executeAt = HTML.indexOf('btn restore-execute');
    expect(badgeAt).toBeGreaterThan(-1);
    expect(executeAt).toBeGreaterThan(badgeAt);
    // جولة كلود التانية: اسم القاعدة سطر مقصود داخل الشارة، ورقم النسخة ما ينكسرش.
    expect(HTML).toContain('.restore-env-db{display:block;white-space:nowrap');
    expect(HTML).toContain('class="restore-env-db"');
    expect(HTML).toContain('.restore-backup-id{white-space:nowrap');
    expect(HTML).toContain('class="restore-backup-id"');
  });

  it('مهلة إنشاء الواجهة أطول من مهلة الخادم (31د مقابل 30د)', () => {
    expect(HTML).toContain(
      "apiPost('/admin/backups', {}, {timeoutMs: 1860000, retries: 0})",
    );
  });
});
