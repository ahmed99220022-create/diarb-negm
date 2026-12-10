// R4-D445..D450 — نصوص الإشعارات: وحدة نقية + مسح ثابت يمنع رجوع
// الإنجليزي الخام/UUID/undefined في قوالب الإشعارات المؤكدة، دون
// كسر أسماء مستخدمين/منتجات حرة.
import * as fs from 'fs';
import * as path from 'path';
import {
  cleanNotificationText, prepareNotification, paymentMethodAr, statusAr,
  roleAr, permissionsAr, walletProviderAr, reportActionAr,
  suspensionReasonAr, moneyAr, percentAr, dateAr, monthAr, nameOrAr,
  notificationDestination, notificationDestinationUrl,
} from './notification-copy';

const UUID = '123e4567-e89b-12d3-a456-426614174000';

describe('R4-D445 تعريب القيم الخام', () => {
  it('طرق الدفع والمحافظ والأدوار والحالات وإجراءات البلاغ', () => {
    expect(paymentMethodAr('cash')).toBe('نقدي');
    expect(paymentMethodAr('wallet')).toBe('محفظة إلكترونية');
    expect(paymentMethodAr('instapay')).toBe('إنستاباي');
    expect(paymentMethodAr('bank_transfer')).toBe('تحويل بنكي');
    expect(paymentMethodAr('something_new')).toBe('طريقة دفع أخرى');
    expect(walletProviderAr('vodafone')).toBe('فودافون كاش');
    expect(walletProviderAr('etisalat')).toBe('اتصالات كاش');
    expect(roleAr('staff')).toBe('موظف');
    expect(roleAr('courier')).toBe('مسؤول توصيل');
    expect(statusAr('rejected')).toBe('مرفوض');
    expect(statusAr('open')).toBe('مفتوح');
    expect(reportActionAr('ban')).toBe('حظر الحساب المخالف');
    expect(reportActionAr('disable')).toBe('تعطيل المحتوى المخالف');
  });
  it('الصلاحيات بالعربي لا مفاتيح خام', () => {
    const out = permissionsAr(['orders.view', 'orders.confirm_payment', 'bookings.view']);
    expect(out).toContain('عرض الطلبات');
    expect(out).toContain('تأكيد الدفع الطلبات');
    expect(out).not.toMatch(/[a-z]+\.[a-z_]+/);
    expect(permissionsAr([])).toBe('بلا صلاحيات لوحة');
  });
  it('سبب التعليق: يدوي لا يُعلَّل بسداد، والمتأخر بالعربي', () => {
    expect(suspensionReasonAr('manual')).toContain('يدوي');
    expect(suspensionReasonAr('owed 2 month(s), 500 EGP')).toBe('تأخر سداد شهرين بقيمة 500 جنيه');
    expect(suspensionReasonAr('owed 1 month(s), 250.00 EGP')).toContain('شهر واحد');
  });
  it('التنظيف يعرب الأنماط المؤكدة في سياقها', () => {
    expect(cleanNotificationText('سجّل المالك استلام عمولة 100 جنيه (bank_transfer)'))
      .toContain('(تحويل بنكي)');
    expect(cleanNotificationText('حالة طلب انضمام نشاط «س» أصبحت: suspended'))
      .toContain('أصبحت: موقوف مؤقتًا');
    expect(cleanNotificationText('حدّث طلب الخدمة «سباكة» إلى: assigned'))
      .toContain('إلى: تم إسناده');
    expect(cleanNotificationText('دعاك نشاط «س» بدور «courier»')).toContain('بدور «مسؤول توصيل»');
    expect(cleanNotificationText('حدّث دورك (الدور: staff)')).toContain('(الدور: موظف)');
    expect(cleanNotificationText('صلاحياتك: orders.view، bookings.confirm_payment'))
      .not.toMatch(/orders\.|bookings\./);
    expect(cleanNotificationText('إجراء بشأن بلاغك (ban)')).toContain('(حظر الحساب المخالف)');
    expect(cleanNotificationText('بيانات الدفع: محفظة vodafone 01001234567'))
      .toContain('فودافون كاش');
    expect(cleanNotificationText(`تم تعليق نشاط «س» (owed 3 month(s), 900 EGP)`))
      .toContain('تأخر سداد 3 شهور بقيمة 900 جنيه');
  });
  it('أسماء حرة تشبه قيمًا خامًا لا تُمس', () => {
    const out = cleanNotificationText('طلب جديد من «Cash Ahmed» لمنتج «Wallet Case» في نشاط «Open Mall»');
    expect(out).toContain('Cash Ahmed');
    expect(out).toContain('Wallet Case');
    expect(out).toContain('Open Mall');
  });
});

describe('R4-D448 فراغات وundefined وUUID ومرسل وLTR', () => {
  it('لا «» ولا () ولا undefined ولا UUID في النص النظيف', () => {
    const out = cleanNotificationText(
      `النشاط: «» العميل: «» هاتف () طلب undefined نشاط «${UUID}» خطة ${UUID}`);
    expect(out).not.toContain('«»');
    expect(out).not.toContain('()');
    expect(out).not.toContain('undefined');
    expect(out).not.toContain(UUID);
    expect(out).toContain('غير محدد');
  });
  it('nameOrAr بديل عربي آمن', () => {
    expect(nameOrAr(null, 'نشاط غير محدد')).toBe('نشاط غير محدد');
    expect(nameOrAr(UUID, 'نشاط غير محدد')).toBe('نشاط غير محدد');
    expect(nameOrAr('مطعم الشيف', 'x')).toBe('مطعم الشيف');
  });
  it('senderName دائمًا موجود: عميل/نشاط/فاعل/المنصة', () => {
    expect(prepareNotification('u1', 'order', 'طلب', 'نص',
      { customerId: 'u1', merchantName: 'مطعم الشيف' }).data.senderName).toBe('مطعم الشيف');
    expect(prepareNotification('owner', 'order', 'طلب', 'نص',
      { customerId: 'u1', customerName: 'أحمد', merchantName: 'مطعم الشيف' }).data.senderName).toBe('أحمد');
    expect(prepareNotification('u1', 'account', 'تنبيه', 'نص', {}).data.senderName).toBe('ديرب نجم');
    expect(prepareNotification('u1', 'account', 'تنبيه', 'نص',
      { senderName: 'مالك المنصة' }).data.senderName).toBe('مالك المنصة');
  });
  it('عزل LTR للأكواد والهاتف في كل الوحدات', () => {
    const out = cleanNotificationText('طلب DN-123 وتذكرة TK-9 وطلب خدمة SR-4 هاتف 01001234567');
    expect(out).toContain('\u2066DN-123\u2069');
    expect(out).toContain('\u2066TK-9\u2069');
    expect(out).toContain('\u2066SR-4\u2069');
    expect(out).toContain('\u206601001234567\u2069');
  });
});

describe('R4-D446 وجهة push وactionKind', () => {
  it('طلب/حجز/تذكرة وجهة دقيقة لا الجذر', () => {
    const o = prepareNotification('u1', 'order', 'طلب جديد', 'نص', { orderId: UUID });
    expect(o.url).toBe(`./#notif/order/${UUID}`);
    expect(o.data.actionKind).toBe('open_destination');
    expect(o.tag).toBe(`order-${UUID}`);
    const b = prepareNotification('u1', 'booking', 'حجز', 'نص', { bookingId: UUID });
    expect(b.url).toBe(`./#notif/booking/${UUID}`);
    const t = prepareNotification('u1', 'ticket', 'تذكرة', 'نص', { ticketId: UUID });
    expect(t.url).toBe(`./#notif/ticket/${UUID}`);
  });
  it('actionKind القائم لا يُستبدل، ووجهة النشاط بلا زر إجراء', () => {
    const r = prepareNotification('u1', 'payment', 'إيصال', 'نص',
      { orderId: UUID, actionKind: 'receipt_review' });
    expect(r.data.actionKind).toBe('receipt_review');
    const v = prepareNotification('u1', 'vendor', 'شروط', 'نص', { vendorId: UUID });
    expect(v.url).toBe(`./#notif/vendor/${UUID}`);
    expect(v.data.actionKind).toBeUndefined();
  });
  it('بلا وجهة حقيقية: fallback الجذر فقط، ولا روابط خارجية/javascript', () => {
    expect(prepareNotification('u1', 'account', 'تنبيه', 'نص', {}).url).toBe('/');
    expect(notificationDestination('order', { orderId: 'javascript:alert(1)' })).toBeNull();
    expect(notificationDestination('order', { orderId: 'https://evil.example' })).toBeNull();
    expect(notificationDestinationUrl(null)).toBe('/');
    expect(prepareNotification('u1', 'budget_alert', 'ميزانية', 'نص', {}).url)
      .toBe('./#notif/finance/alerts');
  });
});

describe('R4-D450 مبالغ وتواريخ موحدة', () => {
  it('مبلغ بلا .00 زائدة وجنيه واحدة ونسبة عربية', () => {
    expect(moneyAr('250.00')).toBe('250 جنيه');
    expect(moneyAr(250.5)).toBe('250.5 جنيه');
    expect(percentAr(10)).toBe('10٪');
    expect(cleanNotificationText('بقيمة 250.00 جنيه وعمولة 10% و500 ج.م'))
      .toBe('بقيمة 250 جنيه وعمولة 10٪ و500 جنيه');
  });
  it('تواريخ وشهور ISO بالعربي', () => {
    expect(dateAr('2026-12-17')).toBe('17 ديسمبر 2026');
    expect(monthAr('2026-12')).toBe('ديسمبر 2026');
    expect(cleanNotificationText('شغال لحد 2026-12-17 وكشف عمولة شهر 2026-12'))
      .toBe('شغال لحد 17 ديسمبر 2026 وكشف عمولة شهر ديسمبر 2026');
  });
});

// مسح ثابت: قوالب الإشعارات المؤكدة في المصدر لا تحمل الخام أصلًا.
describe('R4-D445..D450 مسح ثابت للمصدر', () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf-8');
  const modules = [
    'admin/admin.module.ts', 'catalog/catalog.module.ts', 'commerce/commerce.module.ts',
    'jobs/jobs.module.ts', 'ops/ops.module.ts', 'people/people.module.ts',
    'reports/reports.module.ts', 'reviews/reviews.module.ts',
    'service-requests/service-requests.module.ts', 'finance/finance.module.ts',
    'auth/auth.module.ts', 'stock-watch/stock-watch.module.ts',
    'recurring/recurring.service.ts',
  ];
  it('كل notify/إنشاء مباشر يمر بـprepareNotification ولا push بجذر حرفي', () => {
    for (const m of modules) {
      const s = src(m);
      expect(s).toContain('prepareNotification');
      expect(s).not.toMatch(/sendToUser\([^)]*url: '\/'/);
    }
  });
  it('لا قوالب خام مؤكدة: طريقة دفع/دور/صلاحية/حالة/UUID احتياطي', () => {
    const people = src('people/people.module.ts');
    expect(people).not.toMatch(/\(\$\{(?:opts\.|r\.)?method\}\)/);
    expect(people).not.toContain('بدور «${inv.role}»');
    expect(people).not.toContain('clean.join');
    expect(people).not.toContain('vendor?.nameAr ?? vendorId');
    expect(people).not.toContain('plan.nameAr ?? planId');
    expect(people).not.toContain('محفظة ${k}');
    expect(src('catalog/catalog.module.ts')).not.toContain('أصبحت: ${status}');
    expect(src('catalog/catalog.module.ts')).not.toMatch(/عمولة \$\{Number\(v\.commissionPercent\)\}%/);
    expect(src('service-requests/service-requests.module.ts')).not.toContain('إلى: ${dto.status}');
    expect(src('ops/ops.module.ts')).not.toContain('(الدور: ${saved.role})');
    expect(src('reports/reports.module.ts')).not.toContain('(${r.actionTaken ?? dto.action})');
    expect(src('commerce/commerce.module.ts')).not.toContain('(${receipt.method})');
    expect(src('commerce/commerce.module.ts')).not.toContain('${o?.orderNumber} —');
  });
  it('D447: لا push ثانٍ لـ«المندوب قرب منك» بوسم مختلف', () => {
    const people = src('people/people.module.ts');
    expect(people).not.toContain('courierNearbyPushTag(order.id)');
    expect(people).toContain("'courier_nearby'");
  });
  it('D449: عناوين إيصال مميزة ومعاينة/مقابلة وتعليق يدوي', () => {
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain("'إيصال دفع جديد لطلب'");
    expect(commerce).toContain("'إيصال دفع جديد لحجز'");
    expect(commerce).not.toContain("'إيصال دفع جديد',");
    expect(commerce).toContain("notifyAdmins('viewing', _r35vTitle");
    const people = src('people/people.module.ts');
    expect(people).toContain('بقرار من إدارة المنصة');
    expect(people).toContain('suspensionReasonAr(reason)');
  });
  it('الواجهة تستقبل وجهة الإشعار وزر الفتح', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');
    expect(html).toContain('notifKind');
    expect(html).toContain('function openNotifDestination');
    expect(html).toContain("'open_destination'");
  });
});
