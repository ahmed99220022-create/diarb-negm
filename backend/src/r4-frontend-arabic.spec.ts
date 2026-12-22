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
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
// AR/EN in-place switch (2026-12-15): the embedded i18n dictionary
// legitimately holds English VALUES (e.g. 'فودافون كاش':'Vodafone Cash')
// shown only after the user switches to English. The Arabic-default
// surface must still carry no English — so absence checks run on the
// file with the DICT block removed, never weakened for the rest.
const htmlNoDict = html.replace(/var DICT = \{[\s\S]*?\n\};/, 'var DICT = {};');
if (htmlNoDict === html) throw new Error('i18n DICT block not found');

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}

// استخراج كتلة الحارس الفعلية (من arHasArabic حتى auditDetailsLabelAr)
// وتشغيلها كما هي — لا نسخ منطق.
const guardSrc = extract(
  /function arHasArabic\(v\)\{[\s\S]*?\n\}\n\/\* F32 RTL:/,
).replace(/\n\/\* F32 RTL:$/, '');
const escSrc = extract(/function esc\(s\)\{[^\n]*\}/);
type LabelFn = (v: unknown) => string;
const fns = (
  vm.compileFunction(
    `${escSrc}\n${guardSrc}\n` +
      'return {statusLabelAr, roleLabelAr, severityLabelAr, kindLabelAr,' +
      ' actionLabelAr, auditDetailsLabelAr, enumLabelAr, docTypeLabelAr};',
  ) as unknown as () => {
    statusLabelAr: LabelFn;
    roleLabelAr: LabelFn;
    severityLabelAr: LabelFn;
    kindLabelAr: LabelFn;
    actionLabelAr: LabelFn;
    auditDetailsLabelAr: LabelFn;
    enumLabelAr: LabelFn;
    docTypeLabelAr: LabelFn;
  }
)();

describe('R4 frontend-arabic — جدول أ: لا إنجليزية بين قوسين', () => {
  it('المرشحات الستة غائبة من النص الظاهر', () => {
    for (const gone of [
      '(TOTAL)',
      '(No-Show)',
      '(Latitude)',
      '(Longitude)',
      'قبول COD',
      'بس (coupons.manage)',
    ]) {
      expect(htmlNoDict).not.toContain(gone);
    }
    expect(html).toContain('<b>الإجمالي</b>');
    expect(html).toContain('عدم الحضور أو الإلغاء');
    expect(html).toContain('خط العرض');
    expect(html).toContain('خط الطول');
    expect(html).toContain('(أو قبول الدفع عند الاستلام)');
    expect(html).toContain('title="خانة بلا مقابل في المنصة — لا تمنح شيئًا"');
  });
  it('أسماء طرق الدفع عربية بصياغة W3_METHOD_AR في كل الأسطح', () => {
    for (const gone of [
      'Vodafone Cash',
      'Etisalat Cash',
      'Orange Cash',
      '>InstaPay<',
      "name:'InstaPay'",
    ]) {
      expect(htmlNoDict).not.toContain(gone);
    }
    // PAY_METHODS + خريطة الاسترداد + خيارات وسيلة الاسترداد
    expect(html).toContain("{id:'vodafone',   name:'فودافون كاش',");
    expect(html).toContain("{id:'orange',     name:'أورانج كاش',");
    expect(html).toContain("vodafone_cash:'فودافون كاش'");
    expect(html).toContain(
      '<option value="vodafone_cash">فودافون كاش</option>',
    );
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
    expect(html).toContain("esc(roleLabelAr(inv.role || 'staff'))");
    expect(html).toContain("esc(roleLabelAr(m.role || 'staff'))");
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
    expect(fns.actionLabelAr('booking.receipt_confirmed')).toBe(
      'تأكيد إيصال الدفع — حجز',
    );
    expect(fns.actionLabelAr('employee.password_reset')).toBe(
      'إعادة تعيين كلمة المرور — موظف',
    );
    expect(fns.actionLabelAr('future.thing')).toBe('إجراء مسجل');
    expect(fns.actionLabelAr('')).toBe('—');
    // نشاط عربي حر يمر كما هو
    expect(fns.actionLabelAr('اتضاف إلى الفريق')).toBe('اتضاف إلى الفريق');
    expect(html).toContain('esc(actionLabelAr(a.action))');
  });
  it('تفاصيل التدقيق: بلا مفاتيح/JSON إنجليزي خام', () => {
    const out = fns.auditDetailsLabelAr({
      severity: 'major',
      reason: 'تأخير متكرر',
      vendorId: 'uuid-123',
      permissions: ['products.create'],
      amount: 150,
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
    const m = (
      vm.compileFunction(
        `${paySrc}\n${methodSrc}\n${subSrc}\n${subLabelSrc}\n` +
          'return {methodLabel, subPayMethodLabel};',
      ) as unknown as () => {
        methodLabel: LabelFn;
        subPayMethodLabel: LabelFn;
      }
    )();
    expect(m.methodLabel('vodafone')).toBe('فودافون كاش');
    expect(m.methodLabel('vodafone_cash')).toBe('فودافون كاش');
    expect(m.methodLabel('cash_on_delivery')).toBe('الدفع عند الاستلام');
    expect(m.methodLabel('visa')).toBe('—');
    expect(m.methodLabel('')).toBe('—');
    expect(m.subPayMethodLabel('instapay')).toBe('إنستا باي');
    expect(m.subPayMethodLabel('mystery')).toBe('—');
    // بدائل خام سابقة غائبة حرفيًا
    for (const gone of [
      "return id||'—'",
      'return local || code;',
      'return esc(String(v));',
      'W3_ZONE_AR_FALLBACK[id] || id',
      'w45ResetKindLabels[k] || String(k)',
      "|| (b || '—')",
      '(ORDER_LABELS[st]||st)',
      '(TASK_LABELS[t.status]||t.status)',
      'W3_METHOD_AR[d.method]||d.method',
      'esc(inv.role)',
      "esc(m.role || 'staff')",
      'esc(x.severity',
      'esc(a.actorRole',
      'esc(e.kind',
      'esc(cr.status)',
      'esc(sub.paymentMethod',
    ]) {
      expect(html).not.toContain(gone);
    }
  });
  it('cancelReasonLabel: كود معروف/نص حر/كود مجهول', () => {
    const fn = (
      vm.compileFunction(
        `${extract(/function cancelReasonLabel\(r\)\{[^\n]*\}/)};` +
          ' return cancelReasonLabel;',
      ) as unknown as () => LabelFn
    )();
    expect(fn('vendor_refused')).toBe('رفضه صاحب النشاط');
    expect(fn('العميل طلب الإلغاء')).toBe('العميل طلب الإلغاء');
    expect(fn('some_new_code')).toBe('سبب غير مذكور');
    expect(fn('')).toBe('');
  });
  it('مواضع status المباشرة المؤكدة تمر عبر الحارس', () => {
    for (const site of [
      'esc(statusLabelAr(it.status))',
      'esc(statusLabelAr(r.status))',
      'esc(statusLabelAr(cr.status))',
      'esc(statusLabelAr(v.status))',
      'esc(statusLabelAr(v.subscription.status))',
      'esc(statusLabelAr(d.courier.availability))',
      'esc(statusLabelAr(t.status))',
      'esc(statusLabelAr(ad.status))',
      'esc(statusLabelAr(a.status))',
      'esc(statusLabelAr(l.status))',
      'esc(orderStatusLabel(o.status))',
      'esc(orderStatusLabel(e.status))',
      'esc(w3MethodLabelAr(sub.paymentMethod))',
    ]) {
      expect(html).toContain(site);
    }
  });
  it('بنية HTML: كتل سكربت 45/45 وإغلاق واحد', () => {
    // 41 + AR/EN switch (2026-12-15): early <head> lang/dir script
    // (_l, same one-line shape as theme _t) + the i18n engine block.
    expect(html.split('</body>').length - 1).toBe(1);
    expect(html.split('</html>').length - 1).toBe(1);
    const lines = html.split('\n').map((l) => l.trim());
    // Non-exact-line blocks: theme _t (open+close on one line),
    // P2-4 catch-log (open carries its comment, close is an exact
    // line), lang _l (exact open line, close ends its code line).
    const inlineOpens =
      (html.includes('<script>try{var _t') ? 1 : 0) +
      (html.includes('<script>/* P2-4') ? 1 : 0);
    const inlineCloses =
      (html.includes('<script>try{var _t') ? 1 : 0) +
      (html.includes("setAttribute('dir','ltr');}}catch(e)") ? 1 : 0);
    const opens = lines.filter((l) => l === '<script>').length + inlineOpens;
    const closes = lines.filter((l) => l === '</script>').length + inlineCloses;
    expect(opens).toBe(45); // + batchgaps wallet-accounts/permissions-import block
    expect(closes).toBe(45);
  });
});

describe('R4-D451 — بقايا تعريب: دور/مكان/قسم/خرائط مضمّنة/تدقيق', () => {
  it('اسم الدور الخام لا يظهر بين قوسين ولا كتسمية', () => {
    const src = extract(/function wfinRoleLabel\(r\)\{[\s\S]*?\n\}/);
    const fn = (
      vm.compileFunction(
        `${extract(/function arHasArabic\(v\)\{[^\n]*\}/)}\n${src}\n` +
          'return wfinRoleLabel;',
      ) as unknown as () => (
        r: { name: string; description?: string } | null,
      ) => string
    )();
    expect(fn({ name: 'vendor_receptionist' })).toBe('موظف استقبال');
    expect(fn({ name: 'role-content' })).toBe('مدير محتوى');
    expect(fn({ name: 'role-accountant' })).toBe('محاسب');
    expect(fn({ name: 'role-support' })).toBe('موظف دعم فني');
    expect(fn({ name: 'some_custom_code' })).toBe('دور مخصص');
    expect(fn({ name: 'مسؤول مخزون' })).toBe('مسؤول مخزون');
    expect(
      fn({
        name: 'role-x',
        description: 'مدير فرع: صلاحيات الفرع',
      }),
    ).toBe('مدير فرع');
    expect(fn(null)).toBe('—');
    // لا قوسين باسم خام في صفحة الأدوار ولا شريط الفحص الحي
    expect(html).not.toContain("esc(wfinRoleLabel(r)) + ' <span");
    expect(html).not.toContain("esc(label) + '» (' + esc(storedName)");
    expect(html).not.toContain('esc(u.customRoleName)');
    expect(html).not.toContain('return rr.name;');
    // حقل إعادة التسمية يبقى يعرض الاسم المخزّن للتحرير عمدًا،
    // والإرسال كما هو {name} — الكود المخزّن لم يتغير
    expect(html).toContain(
      'id="w45-role-name-\' + r.id + \'" data-no-i18n value="\' + esc(r.name)',
    );
    expect(html).toContain("apiPatch('/admin/roles/' + roleId, {name: name})");
  });

  it('w3PlaceTypeAr/w4CatName/outings/docType: عربي آمن لا slug خام', () => {
    const ar = extract(/function arHasArabic\(v\)\{[^\n]*\}/);
    const enumFn = extract(
      /function enumLabelAr\(map, v, fallback\)\{[\s\S]*?\n\}/,
    );
    const place = (
      vm.compileFunction(
        `${ar}\n${enumFn}\n${extract(/function w3PlaceTypeAr\(t\)\{[\s\S]*?\n\}/)}\n` +
          'return w3PlaceTypeAr;',
      ) as unknown as () => LabelFn
    )();
    expect(place('center')).toBe('مدينة');
    expect(place('hamlet')).toBe('عزبة');
    expect(place('future_type')).toBe('—');
    expect(place('')).toBe('—');
    expect(place('قرية جديدة')).toBe('قرية جديدة');

    const cat = (
      vm.compileFunction(
        `${ar}\nvar S = {cats: [{id: 'food', name: 'مطاعم'}]};\n` +
          'function catOf(id){ return S.cats.filter((c) => c.id === id)[0] || null; }\n' +
          `${extract(/function w4CatName\(localId\)\{[^\n]*\}/)}\nreturn w4CatName;`,
      ) as unknown as () => LabelFn
    )();
    expect(cat('food')).toBe('مطاعم');
    expect(cat('unknown-slug')).toBe('قسم غير مصنّف');
    expect(cat('')).toBe('قسم غير مصنّف');
    expect(cat('قسم مكتوب')).toBe('قسم مكتوب');

    const out = (
      vm.compileFunction(
        `${ar}\n${extract(/var OUTINGS_SUBTYPES = \[[^\n]*\];/)}\n` +
          `${extract(/function outingsSubtypeLabel\(s\)\{[\s\S]*?\n\}/)}\n` +
          'return outingsSubtypeLabel;',
      ) as unknown as () => LabelFn
    )();
    expect(out('kids_play')).toBe('ملاهي أطفال');
    expect(out('new_code')).toBe('مكان ألعاب');
    expect(out('حديقة مائية')).toBe('حديقة مائية');

    expect(fns.docTypeLabelAr('national_id')).toBe('بطاقة الرقم القومي');
    expect(fns.docTypeLabelAr('trade_license')).toBe('السجل التجاري');
    expect(fns.docTypeLabelAr('weird_doc')).toBe('مستند');
    expect(fns.docTypeLabelAr('السجل التجاري')).toBe('السجل التجاري');
    expect(html).not.toContain('esc(d.docType)');
    expect(html).not.toContain("|| (t||'—')");
    expect(html).not.toContain("localId || '—'");
  });

  it('خرائط الحالة المضمّنة لها fallback — لا undefined', () => {
    for (const site of [
      '[found.refundRec.status] || statusLabelAr(found.refundRec.status)',
      "[d.status] || '—')",
      "(ITASK_LABELS[t.status] || '—')",
      "(ITASK_PRIORITIES[t.priority||'normal'] || '—')",
      "(TICKET_LABELS[st] || '—')",
      '[newStatus] || statusLabelAr(newStatus)',
      '[cu.status] || statusLabelAr(cu.status)',
      ': statusLabelAr(st))',
    ]) {
      expect(html).toContain(site);
    }
    // لا خريطة مضمّنة بقيمة بيانات بلا fallback (القائمة الحرفية
    // المغلقة في خيارات حالة الطلب مستثناة — قيمها من نفس القائمة)
    const embedded =
      html.match(
        /\(\{[a-z_]+:'[^']*'(,[a-z_]+:'[^']*')+\}\)\[[^\]]+\](\s*\|\|)?/g,
      ) || [];
    const unguarded = embedded.filter(
      (m) => !m.includes('||') && !m.endsWith('[s]'),
    );
    expect(unguarded).toEqual([]);
  });

  it('تغطية إجراءات التدقيق: كل أكواد الباكند الفعلية عربية', () => {
    // استخراج الأكواد الفعلية من الباكند كما تُكتب في سجل التدقيق:
    // action: 'x.y' + مساعدات log/audit + ternary + تعدادات القوالب
    // الديناميكية الثمانية كاملة (D451 دلتا3): ستة قوالب action: `...`
    // وقالبا مساعد this.log(...) في ops (verification_document.${status}
    // وad.${status}) — كل قالب تدقيق في الباكند بأي صيغة معروفة يجب
    // أن يكون واحدًا منها (حارس أسفل)، وقيمه القابلة للوصول من
    // التحقق/الاتحادات/DTO مزروعة هنا كلها:
    // vendor.${status} اتحاد VendorStatus، user.${status} تحقق
    // setUserStatus (active/suspended/banned)، canReview/canAds
    // allow/deny، report.${dto.action} ‏@IsIn، courier.${status}
    // اتحاد CourierStatus شاملًا pending_approval الكامنة،
    // verification_document.${status} اتحاد reviewDocument
    // (approved/rejected)، ad.${status} اتحاد reviewAd
    // (approved/rejected/stopped/banned).
    const root = path.join(__dirname);
    const codes = new Set<string>([
      'vendor.pending',
      'vendor.approved',
      'vendor.rejected',
      'vendor.suspended',
      'user.login',
      'user.active',
      'user.suspended',
      'user.banned',
      'user.canReview.allow',
      'user.canReview.deny',
      'user.canAds.allow',
      'user.canAds.deny',
      'report.ban',
      'report.disable',
      'report.dismiss',
      'courier.pending_approval',
      'courier.approved',
      'courier.rejected',
      'courier.suspended',
      'verification_document.approved',
      'verification_document.rejected',
      'ad.approved',
      'ad.rejected',
      'ad.stopped',
      'ad.banned',
      // delegationAction variable (ops): granted/revoked literals
      // are assignments, not action: — seed them (applied/expired
      // are literal action: and extracted). Labelled via
      // emergency_delegation resource + granted/revoked/applied/
      // expired verbs in the frontend.
      'emergency_delegation.granted',
      'emergency_delegation.revoked',
      // action-registry template ${def.audit.action}.${outcome}:
      // 5 defs x started/executed/refused/replayed/failed/preview (failed+preview seeded 2026-12-21)
      'action.provider.status.started',
      'action.provider.status.executed',
      'action.provider.status.refused',
      'action.provider.status.replayed',
      'action.provider.status.failed',
      'action.provider.draft.save.started',
      'action.provider.draft.save.executed',
      'action.provider.draft.save.refused',
      'action.provider.draft.save.replayed',
      'action.provider.draft.save.failed',
      'action.provider.rollback.started',
      'action.provider.rollback.executed',
      'action.provider.rollback.refused',
      'action.provider.rollback.replayed',
      'action.provider.rollback.failed',
      'action.provider.rollback.preview',
      'action.provider.activate.started',
      'action.provider.activate.executed',
      'action.provider.activate.refused',
      'action.provider.activate.replayed',
      'action.provider.activate.failed',
      'action.provider.activate.preview',
      'action.backup.restore.started',
      'action.backup.restore.executed',
      'action.backup.restore.refused',
      'action.backup.restore.replayed',
      'action.backup.restore.failed',
      'action.backup.restore.preview',
      // 2026-12-22 admin/ops migration: account/test/freeze defs
      // (preview:false, so no .preview outcome) x 5 outcomes; their
      // 3 base audit literals are extracted from the defs directly.
      'action.provider.account.save.started',
      'action.provider.account.save.executed',
      'action.provider.account.save.refused',
      'action.provider.account.save.replayed',
      'action.provider.account.save.failed',
      'action.provider.test.started',
      'action.provider.test.executed',
      'action.provider.test.refused',
      'action.provider.test.replayed',
      'action.provider.test.failed',
      'action.provider.freeze.started',
      'action.provider.freeze.executed',
      'action.provider.freeze.refused',
      'action.provider.freeze.replayed',
      'action.provider.freeze.failed',
    ]);
    const templates = new Set<string>();
    const concats = new Set<string>();
    const varActions = new Set<string>();
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) {
          const src = fs.readFileSync(full, 'utf-8');
          const pats = [
            /\baction:\s*'([a-z][\w-]*\.[\w.]+)'/g,
            /(?:this\.log|this\.audit|this\.recordAuthAudit|logExpense|logReceivablesAudit|auditAction:)\s*\(?\s*(?:[^,()]*,\s*)?'([a-z][\w-]*\.[\w.]+)'/g,
            // RC-F1: this.auditTx(tx, actorId, 'x.y', ...) — الكود
            // الوسيط الثالث (تدقيق ذري داخل معاملة التسوية)
            /this\.auditTx\s*\(\s*[^,()]+,\s*[^,()]+,\s*'([a-z][\w-]*\.[\w.]+)'/g,
            // ternary قد يتقسم على أسطر بعد تنسيق الإنتاج
            // (action: cond\n ? 'x.y'\n : 'x.z') — الشرط بلا
            // فاصلة/قوس كائن حتى لا نعبر لحقل آخر
            /\baction:\s*[^,;{}]{0,200}?\?\s*'([a-z][\w-]*\.[\w.]+)'\s*:\s*'([a-z][\w-]*\.[\w.]+)'/g,
          ];
          for (const re of pats) {
            let m: RegExpExecArray | null;
            while ((m = re.exec(src))) {
              codes.add(m[1]);
              if (m[2]) codes.add(m[2]);
            }
          }
          // أي قالب تدقيق ديناميكي جديد بلا تعداد مزروع يفشل هنا —
          // بكل الصيغ المعروفة (D451 دلتا3): action: `...` (بمسافة
          // قبل النقطتين أو بدونها)، auditAction: `...`، وقالب
          // وسيطًا ثانيًا لمساعدات this.log/audit/logExpense/
          // logReceivablesAudit (الوسيط الثاني هو كود التدقيق؛
          // قوالب الوسائط اللاحقة مثل resourceId ليست أكوادًا)
          const tres = [
            /\baction\s*:\s*`([^`]+)`/g,
            /auditAction\s*:\s*`([^`]+)`/g,
            /(?:this\.(?:log|audit|logExpense|logReceivablesAudit)|logExpense|logReceivablesAudit)\s*\(\s*[^,()]+,\s*`([^`]+)`/g,
            /this\.auditTx\s*\(\s*[^,()]+,\s*[^,()]+,\s*`([^`]+)`/g,
          ];
          for (const tre of tres) {
            let tm: RegExpExecArray | null;
            while ((tm = tre.exec(src))) templates.add(tm[1]);
          }
          // دمج سلاسل 'x.' + y كود تدقيق: لا وجود له اليوم، وأي
          // ظهور جديد يفشل حتى يُزرع تعداده ويُسمّى
          const cres = [
            /\b(?:action|auditAction)\s*:\s*'([a-z][\w-]*\.)'\s*\+/g,
            /(?:this\.(?:log|audit|logExpense|logReceivablesAudit)|logExpense|logReceivablesAudit)\s*\(\s*[^,()]+,\s*'([a-z][\w-]*\.)'\s*\+/g,
            /this\.auditTx\s*\(\s*[^,()]+,\s*[^,()]+,\s*'([a-z][\w-]*\.)'\s*\+/g,
          ];
          for (const cre of cres) {
            let cm: RegExpExecArray | null;
            while ((cm = cre.exec(src))) concats.add(cm[1]);
          }
          // كود تدقيق بمتغير action: someVar — المعروفة بالضبط
          // أسفل (opts.auditAction قيمتاه الحرفيتان مستخرجتان،
          // LOGIN_AUDIT_ACTION = 'user.login' مزروع، q.action
          // فلتر استعلام وr.action تمرير قراءة لا كتابة)؛
          // 'string' إعلان نوع في توقيعات المساعدات لا كود
          // \b: multiTransaction: true is not an audit action
          const vre = /\baction\s*:\s*([A-Za-z_$][\w$.]*)\s*[,}]/g;
          let vm: RegExpExecArray | null;
          while ((vm = vre.exec(src))) {
            // 'string' is a type annotation; true/false are TypeORM
            // select flags (select: { action: true }), not audit codes.
            if (!['string', 'true', 'false'].includes(vm[1]))
              varActions.add(vm[1]);
          }
        }
      }
    };
    walk(root);
    // القوالب الديناميكية الثمانية المعروفة فقط — قالب تاسع بأي
    // صيغة معروفة يعني تعدادًا جديدًا يجب زرعه أعلاه وتسميته
    // قبل أن يمر الاختبار، ولا دمج سلاسل ولا متغير كود جديد
    expect([...templates].sort()).toEqual([
      // gap-ops F: audit.find QUERY template only — the writes are
      // the literals commission/subscription.receipt_already_settled
      // (already extracted + labelled receipt_already_settled).
      '${def.audit.action}.${outcome}',
      '${kind}.receipt_already_settled',
      'ad.${status}',
      'courier.${status}',
      'report.${dto.action}',
      'user.${status}',
      "user.canAds.${canAds ? 'allow' : 'deny'}",
      "user.canReview.${canReview ? 'allow' : 'deny'}",
      'vendor.${status}',
      'verification_document.${status}',
    ]);
    expect([...concats]).toEqual([]);
    expect([...varActions].sort()).toEqual([
      'LOGIN_AUDIT_ACTION',
      'delegationAction',
      'opts.auditAction',
      'q.action',
      'r.action',
    ]);
    // D451 دلتا3: الكون الفعلي 223 كودًا محروسًا بالضبط (222
    // قابلًا للوصول + courier.pending_approval الكامنة): 199 من
    // الأنماط الحرفية + بذور/تعدادات القوالب الثمانية — منها
    // أكواد قالبَي this.log الستة التي أغفلها عدّ دلتا2 (217)
    // + 8 أكواد backup.* الملتقطة بالأنماط الحرفية (النسخة
    // الاحتياطية، 2026-12-11) = 231
    // + 3 أكواد تأخر العمولة/تجميد النشاط (أحمد 2026-12-11:
    // commission.deadline_extended + vendor.activity_frozen/
    // activity_unfrozen) = 234.
    // + 1 كود تسوية كشف العمولة بعد استرداد (إصلاح فلوس
    // 2026-12-11: commission.statement_reconciled) = 235
    // + 2 كودا تأكيد إيصال بعد الإلغاء (order/booking.
    // receipt_confirmed_after_cancel، تدقيق أخير 2026-12-11) = 237.
    expect(codes.size).toBe(386); // 353 +3 migrated def literals +15 seeded outcomes (2026-12-22 account/test/freeze, labels verified in frontend) // +27 labelled codes captured since 326 pin (generic-label check below proves each is labelled) // +1 legacy.high_risk_refused +1 vendor.delete_started +8 registry failed/preview outcomes (2026-12-21 legacy closure, labelled) // +1 admin.storage_delete_started +1 admin.user_delete_started (pre-audits 2026-12-21, labelled) // +26 action-registry def/outcome codes action-registry outcome codes 2026-12-20 // +3 auth audit 2026-12-20 (user.logout/user.refresh_reuse_detected/user.password_changed, labelled) // +1 backup.restore_execute (audit binding 2026-12-20, labelled) // +1 expansion_center.account_saved (2026-12-18); // إعادة عدّ الجودة 272 (ternary متعدد الأسطر التقط 10 أكواد حقيقية؛ pin الـ270 كان ناقص 2) +9 gap-ops/emergency codes on the candidate since c52c1bd (booking auto_completed_past_due/emergency_proposal_expired/emergency_rejected/no_show, emergency_delegation applied/expired, order delivered_over_courier_forced/refund_unresolvable, pending.escalated — all labelled) +2 emergency_delegation granted/revoked seeded above = 283; both ternary patterns extract the identical 283-code set from the merged tree // +1 emergency_regroup // +3 emergency-recovery extra-slot/choice/waitlisted // +4 captured expansion_center draft/test/activate/rollback; freeze/unfreeze ternary labelled draft/test/activate/freeze/unfreeze/rollback (2026-12-16) // +card credentials_saved/connection_tested wizard // +card refund/dispute codes // +2 card_gateway enabled/disabled captured literally; checkout_* ternary literals labelled in frontend (2026-12-16) // +admin.broadcast +resource.emergency_absence_set/cleared (missing screens + clinic emergency, 2026-12-16) // +vendor_team.permissions_import* incl. permissions_import*_rejected captured by the multiline-ternary pattern (batchgaps, labelled in frontend) // +admin.config_changed/courier.availability_changed (batch audit, one already counted); union: vendor_team 4; timed_options.updated removed with its registry (option_toggle.set/clear are variable-action, labelled in frontend)
    const generic = [...codes].filter(
      (c) => fns.actionLabelAr(c) === 'إجراء مسجل',
    );
    expect(generic).toEqual([]);
    for (const c of codes) {
      expect(fns.actionLabelAr(c)).toMatch(/[\u0600-\u06FF]/);
      expect(fns.actionLabelAr(c)).not.toContain(c);
    }
    // أمثلة كانت تسقط إلى generic في المراجعة
    expect(fns.actionLabelAr('vendor.suspended')).toBe('إيقاف — نشاط');
    expect(fns.actionLabelAr('vendor.terms_agreed')).toBe(
      'الموافقة على الشروط — نشاط',
    );
    expect(fns.actionLabelAr('subscription.paid')).toBe('دفع — اشتراك');
    expect(fns.actionLabelAr('admin.reset')).toBe(
      'إعادة تعيين المنصة — إدارة المنصة',
    );
    expect(fns.actionLabelAr('refund.cash_hold_set')).toBe(
      'حجز مبلغ كاش — استرداد',
    );
    expect(fns.actionLabelAr('vendor_team.invitation_sent')).toBe(
      'إرسال دعوة — فريق النشاط',
    );
    // أكواد القوالب الديناميكية التي سقطت generic في مراجعة دلتا D451
    expect(fns.actionLabelAr('user.active')).toBe('تفعيل الحساب — مستخدم');
    // banned فعل محايد (دلتا3): يخدم user.banned وad.banned معًا
    // بلا تصادم — «حظر — مستخدم»/«حظر — إعلان» لا «حظر الحساب — إعلان»
    expect(fns.actionLabelAr('user.banned')).toBe('حظر — مستخدم');
    expect(fns.actionLabelAr('user.canReview.allow')).toBe(
      'السماح بالتقييمات — مستخدم',
    );
    expect(fns.actionLabelAr('user.canReview.deny')).toBe(
      'منع التقييمات — مستخدم',
    );
    expect(fns.actionLabelAr('user.canAds.allow')).toBe(
      'السماح بنشر الإعلانات — مستخدم',
    );
    expect(fns.actionLabelAr('user.canAds.deny')).toBe(
      'منع نشر الإعلانات — مستخدم',
    );
    expect(fns.actionLabelAr('report.ban')).toBe(
      'حظر الإعلان المُبلَّغ عنه — بلاغ',
    );
    expect(fns.actionLabelAr('report.disable')).toBe(
      'تعطيل النشاط المُبلَّغ عنه — بلاغ',
    );
    expect(fns.actionLabelAr('report.dismiss')).toBe(
      'تجاهل البلاغ دون إجراء — بلاغ',
    );
    expect(fns.actionLabelAr('courier.pending_approval')).toBe(
      'بانتظار الاعتماد — مسؤول توصيل',
    );
    // أكواد قالبَي this.log في ops (دلتا3) بتسميات دقيقة
    expect(fns.actionLabelAr('verification_document.approved')).toBe(
      'اعتماد — مستند توثيق',
    );
    expect(fns.actionLabelAr('verification_document.rejected')).toBe(
      'رفض — مستند توثيق',
    );
    expect(fns.actionLabelAr('ad.approved')).toBe('اعتماد — إعلان');
    expect(fns.actionLabelAr('ad.rejected')).toBe('رفض — إعلان');
    expect(fns.actionLabelAr('ad.stopped')).toBe('إيقاف — إعلان');
    expect(fns.actionLabelAr('ad.banned')).toBe('حظر — إعلان');
    // إصابات rtl-i18n التسع الخاصة بالفرع (سطر ACTION_VERB_AR)
    // أُصلحت بصياغة مصرية: تعذّر×3 ومؤقتًا وحذف×5
    expect(fns.actionLabelAr('booking.refund_unresolvable')).toBe(
      'استرداد ماقدرناش نحلّه — حجز',
    );
    expect(fns.actionLabelAr('receipt.photo_unfetchable')).toBe(
      'ماقدرناش نجيب صورة الإيصال — إيصال',
    );
    expect(fns.actionLabelAr('refund.payout_photo_unfetchable')).toBe(
      'ماقدرناش نجيب صورة إثبات الصرف — استرداد',
    );
    expect(fns.actionLabelAr('vendor.activation_paused')).toBe(
      'إيقاف التفعيل لفترة مؤقتة — نشاط',
    );
    expect(fns.actionLabelAr('product.deleted')).toBe('مسح — منتج');
    expect(fns.actionLabelAr('expense.category_deleted')).toBe(
      'مسح فئة — مصروف',
    );
    expect(fns.actionLabelAr('admin.reset_deleted')).toBe(
      'مسح بيانات إعادة التعيين — إدارة المنصة',
    );
    expect(fns.actionLabelAr('admin.storage_deleted')).toBe(
      'مسح ملف من التخزين — إدارة المنصة',
    );
    expect(fns.actionLabelAr('budget.recurring_rule_deleted')).toBe(
      'مسح قاعدة مصروف متكرر — ميزانية',
    );
    // المجهول وحده يبقى generic آمنًا بلا كود خام
    expect(fns.actionLabelAr('future.thing')).toBe('إجراء مسجل');
    expect(fns.statusLabelAr('receipt_submitted')).toBe('تم إرسال الإيصال');
    expect(fns.kindLabelAr('fee_change')).toBe('تغيير رسوم');
  });
});
