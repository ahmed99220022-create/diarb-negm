// جولة 4 — تعريب الواجهة (مسح frontend-english-sweep، جدولا أ وب):
// أ: إزالة الإنجليزية بين قوسين المرشحة (TOTAL/No-Show/Latitude/
// Longitude/COD/coupons.manage في title) وأسماء طرق الدفع بالعربية
// بصياغة W3_METHOD_AR.
// ب: عرض enum الخام (status/role/severity/action/actorRole/kind)
// ودوال التسمية التي كانت ترجع الكود عند غياب الترجمة — النمط الآمن:
// تسمية عربية أو «—»، لا الكود الخام أبدًا، والنص العربي الحر يمر.
// رسائل الخادم (جدول ج) خارج النطاق هنا — يعالجها فرع candidates.
// بلا DB/HTTP — يقرأ frontend/index.html فقط ويشغّل دواله الفعلية.
import * as fs from 'fs';
import * as path from 'path';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}

// استخراج كتلة الحارس الفعلية (من arHasArabic حتى auditDetailsLabelAr)
// وتشغيلها كما هي — لا نسخ منطق.
const guardSrc = extract(
  /function arHasArabic\(v\)\{[\s\S]*?\n\}\n\/\* F32 RTL:/)
  .replace(/\n\/\* F32 RTL:$/, '');
const escSrc = extract(/function esc\(s\)\{[^\n]*\}/);
const fns: any = new Function(
  `${escSrc}\n${guardSrc}\n`
  + 'return {statusLabelAr, roleLabelAr, severityLabelAr, kindLabelAr,'
  + ' actionLabelAr, auditDetailsLabelAr, enumLabelAr};')();

describe('R4 frontend-arabic — جدول أ: لا إنجليزية بين قوسين', () => {
  it('المرشحات الستة غائبة من النص الظاهر', () => {
    for (const gone of ['(TOTAL)', '(No-Show)', '(Latitude)',
      '(Longitude)', 'قبول COD', 'بس (coupons.manage)']) {
      expect(html).not.toContain(gone);
    }
    expect(html).toContain('<b>الإجمالي</b>');
    expect(html).toContain('عدم الحضور أو الإلغاء');
    expect(html).toContain('خط العرض');
    expect(html).toContain('خط الطول');
    expect(html).toContain('(أو قبول الدفع عند الاستلام)');
    expect(html).toContain(
      'title="صلاحية الكوبونات هي «إدارة» بس — باقي الخانات لا تمنح شيئًا"');
  });
  it('أسماء طرق الدفع عربية بصياغة W3_METHOD_AR في كل الأسطح', () => {
    for (const gone of ['Vodafone Cash', 'Etisalat Cash',
      'Orange Cash', '>InstaPay<', "name:'InstaPay'"]) {
      expect(html).not.toContain(gone);
    }
    // PAY_METHODS + خريطة الاسترداد + خيارات وسيلة الاسترداد
    expect(html).toContain("{id:'vodafone',   name:'فودافون كاش',");
    expect(html).toContain("{id:'orange',     name:'أورانج كاش',");
    expect(html).toContain("vodafone_cash:'فودافون كاش'");
    expect(html).toContain(
      '<option value="vodafone_cash">فودافون كاش</option>');
    expect(html).toContain('<option value="instapay">إنستا باي</option>');
    // أكواد الخادم/القيم كما هي — العرض فقط تغيّر
    expect(html).toContain("var W3_METHOD_AR = {vodafone_cash:'فودافون كاش'");
    expect(html).toContain('value="etisalat_cash"');
  });
});

describe('R4 frontend-arabic — حارس enum: عربي أو «—» لا كود خام', () => {
  it('status: قيم الخادم المعروفة عربية والمجهول «—»', () => {
    expect(fns.statusLabelAr('approved')).toBe('معتمد');
    expect(fns.statusLabelAr('pending_approval')).toBe('بانتظار الاعتماد');
    expect(fns.statusLabelAr('suspended')).toBe('موقوف');
    expect(fns.statusLabelAr('no_show')).toBe('لم يحضر');
    expect(fns.statusLabelAr('available')).toBe('متاح');
    expect(fns.statusLabelAr('busy')).toBe('مشغول');
    expect(fns.statusLabelAr('ok')).toBe('يعمل');
    expect(fns.statusLabelAr('some_future_code')).toBe('—');
    expect(fns.statusLabelAr('')).toBe('—');
    expect(fns.statusLabelAr(null)).toBe('—');
    expect(fns.statusLabelAr(undefined)).toBe('—');
  });
  it('role/actorRole: المدعو العادي يرى دورًا عربيًا لا staff/courier', () => {
    expect(fns.roleLabelAr('staff')).toBe('موظف');
    expect(fns.roleLabelAr('courier')).toBe('مسؤول توصيل');
    expect(fns.roleLabelAr('manager')).toBe('مدير');
    expect(fns.roleLabelAr('cashier')).toBe('كاشير');
    expect(fns.roleLabelAr('receptionist')).toBe('موظف استقبال');
    expect(fns.roleLabelAr('admin')).toBe('مالك المنصة');
    expect(fns.roleLabelAr('customer')).toBe('عميل');
    expect(fns.roleLabelAr('weird_role')).toBe('—');
    // المسمى الوظيفي العربي الحر يمر كما هو
    expect(fns.roleLabelAr('موظفة استقبال')).toBe('موظفة استقبال');
    // مواضع الدعوة الثلاثة تمر عبر الحارس
    expect(html.split('esc(roleLabelAr(inv.role))').length - 1).toBe(2);
    expect(html).toContain('esc(roleLabelAr(inv.role || \'staff\'))');
    expect(html).toContain('esc(roleLabelAr(m.role || \'staff\'))');
    expect(html).toContain('esc(roleLabelAr(a.actorRole))');
  });
  it('severity/kind: مخالفات ودفتر مالي ومستحقات بلا كود خام', () => {
    expect(fns.severityLabelAr('minor')).toBe('بسيطة');
    expect(fns.severityLabelAr('major')).toBe('كبيرة');
    expect(fns.severityLabelAr('critical')).toBe('حرجة');
    expect(fns.severityLabelAr('whatever')).toBe('—');
    expect(fns.kindLabelAr('receipt')).toBe('إيصال مؤكد');
    expect(fns.kindLabelAr('commission')).toBe('عمولة');
    expect(fns.kindLabelAr('employee_commission')).toBe('عمولة موظف');
    expect(fns.kindLabelAr('viewing')).toBe('معاينة');
    expect(fns.kindLabelAr('unknown_kind')).toBe('—');
    // نوع عربي حر (طلب خدمة) يمر كما هو
    expect(fns.kindLabelAr('صيانة سباكة')).toBe('صيانة سباكة');
    expect(html).toContain('esc(severityLabelAr(x.severity))');
    expect(html).toContain('esc(kindLabelAr(e.kind))');
    expect(html).toContain('WRC_KIND_AR[it.kind] || kindLabelAr(it.kind)');
  });
  it('action: أكواد التدقيق تُركَّب عربيًا والمجهول «إجراء مسجل»', () => {
    expect(fns.actionLabelAr('user.login')).toBe('تسجيل دخول — مستخدم');
    expect(fns.actionLabelAr('vendor.violation')).toBe('مخالفة — نشاط');
    expect(fns.actionLabelAr('booking.receipt_confirmed'))
      .toBe('تأكيد إيصال الدفع — حجز');
    expect(fns.actionLabelAr('employee.password_reset'))
      .toBe('إعادة تعيين كلمة المرور — موظف');
    expect(fns.actionLabelAr('future.thing')).toBe('إجراء مسجل');
    expect(fns.actionLabelAr('')).toBe('—');
    // نشاط عربي حر يمر كما هو
    expect(fns.actionLabelAr('اتضاف إلى الفريق')).toBe('اتضاف إلى الفريق');
    expect(html).toContain('esc(actionLabelAr(a.action))');
  });
  it('تفاصيل التدقيق: بلا مفاتيح/JSON إنجليزي خام', () => {
    const out = fns.auditDetailsLabelAr({
      severity: 'major', reason: 'تأخير متكرر', vendorId: 'uuid-123',
      permissions: ['products.create'], amount: 150,
    });
    expect(out).toContain('الخطورة: كبيرة');
    expect(out).toContain('السبب: تأخير متكرر');
    expect(out).toContain('المبلغ: 150');
    expect(out).not.toContain('severity');
    expect(out).not.toContain('uuid-123');
    expect(out).not.toContain('products.create');
    expect(fns.auditDetailsLabelAr(null)).toBe('');
    expect(html).not.toContain('JSON.stringify(a.details)');
  });
});

describe('R4 frontend-arabic — دوال التسمية لا ترجع الكود الخام', () => {
  it('methodLabel/subPayMethodLabel/r63/w3/vehicle/zones/reset/bucket', () => {
    const paySrc = extract(/var PAY_METHODS = \[[\s\S]*?\n\];/);
    const methodSrc = extract(/function methodLabel\(id\)\{[^\n]*\}/);
    const subSrc = extract(/var SUB_PAY_METHODS = \[[\s\S]*?\n\];/);
    const subLabelSrc = extract(/function subPayMethodLabel\(id\)\{[^\n]*\}/);
    const m: any = new Function(
      `${paySrc}\n${methodSrc}\n${subSrc}\n${subLabelSrc}\n`
      + 'return {methodLabel, subPayMethodLabel};')();
    expect(m.methodLabel('vodafone')).toBe('فودافون كاش');
    expect(m.methodLabel('vodafone_cash')).toBe('فودافون كاش');
    expect(m.methodLabel('cash_on_delivery')).toBe('الدفع عند الاستلام');
    expect(m.methodLabel('visa')).toBe('—');
    expect(m.methodLabel('')).toBe('—');
    expect(m.subPayMethodLabel('instapay')).toBe('إنستا باي');
    expect(m.subPayMethodLabel('mystery')).toBe('—');
    // بدائل خام سابقة غائبة حرفيًا
    for (const gone of ["return id||'—'", 'return local || code;',
      'return esc(String(v));', 'W3_ZONE_AR_FALLBACK[id] || id',
      'w45ResetKindLabels[k] || String(k)',
      "|| (b || '—')", '(ORDER_LABELS[st]||st)',
      '(TASK_LABELS[t.status]||t.status)',
      'W3_METHOD_AR[d.method]||d.method',
      'esc(inv.role)', "esc(m.role || 'staff')",
      'esc(x.severity', 'esc(a.actorRole', 'esc(e.kind',
      'esc(cr.status)', 'esc(sub.paymentMethod']) {
      expect(html).not.toContain(gone);
    }
  });
  it('cancelReasonLabel: كود معروف/نص حر/كود مجهول', () => {
    const fn: any = new Function(
      `${extract(/function cancelReasonLabel\(r\)\{[^\n]*\}/)};`
      + ' return cancelReasonLabel;')();
    expect(fn('vendor_refused')).toBe('رفضه صاحب النشاط');
    expect(fn('العميل طلب الإلغاء')).toBe('العميل طلب الإلغاء');
    expect(fn('some_new_code')).toBe('سبب غير مذكور');
    expect(fn('')).toBe('');
  });
  it('مواضع status المباشرة المؤكدة تمر عبر الحارس', () => {
    for (const site of ['esc(statusLabelAr(it.status))',
      'esc(statusLabelAr(r.status))', 'esc(statusLabelAr(cr.status))',
      'esc(statusLabelAr(v.status))',
      'esc(statusLabelAr(v.subscription.status))',
      'esc(statusLabelAr(d.courier.availability))',
      'esc(statusLabelAr(t.status))', 'esc(statusLabelAr(ad.status))',
      'esc(statusLabelAr(a.status))', 'esc(statusLabelAr(l.status))',
      'esc(orderStatusLabel(o.status))', 'esc(orderStatusLabel(e.status))',
      'esc(w3MethodLabelAr(sub.paymentMethod))']) {
      expect(html).toContain(site);
    }
  });
  it('بنية HTML: كتل سكربت 40/40 وإغلاق واحد', () => {
    expect(html.split('</body>').length - 1).toBe(1);
    expect(html.split('</html>').length - 1).toBe(1);
    const lines = html.split('\n').map((l) => l.trim());
    const opens = lines.filter((l) => l === '<script>').length
      + (html.includes('<script>try{var _t') ? 1 : 0);
    const closes = lines.filter((l) => l === '</script>').length
      + (html.includes('</script>') && html.includes('<script>try{var _t') ? 1 : 0);
    expect(opens).toBe(40);
    expect(closes).toBe(40);
  });
});
