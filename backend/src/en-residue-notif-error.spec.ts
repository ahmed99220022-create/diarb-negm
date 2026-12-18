// EN residue burn-down + notification/error EN (2026-12-15, local).
import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException } from '@nestjs/common';
import { prepareNotification } from './notification-copy';
import { LoggingExceptionFilter } from './http-exception-filter';
import { applyContentI18n, translateArToEn } from './content-i18n';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('notification EN twin', () => {
  it('prepareNotification returns English title/body, Arabic preserved', () => {
    const p = prepareNotification(
      'u1',
      'order',
      'تم تأكيد الطلب',
      'طلبك في الطريق — المبلغ 250 جنيه',
      { orderId: 'o1' },
    );
    expect(p.titleAr).toContain('تأكيد');
    expect(p.titleEn).not.toMatch(/[؀-ۿ]/);
    expect(p.bodyEn).not.toMatch(/[؀-ۿ]/);
    expect(p.bodyEn).toContain('250');
  });
  it('subscriber pair fills titleEn/bodyEn on a Notification-shaped entity', () => {
    const e: Record<string, unknown> = {
      titleAr: 'تم إلغاء الحجز',
      bodyAr: 'حجزك ملغي',
      titleEn: null,
      bodyEn: null,
    };
    applyContentI18n(e);
    expect(String(e.titleEn)).not.toMatch(/[؀-ۿ]/);
    expect(String(e.bodyEn)).not.toMatch(/[؀-ۿ]/);
    expect(e.titleAr).toBe('تم إلغاء الحجز');
  });
  it('migration chained before RLS sweep, RLS in same file', () => {
    const mig = join(__dirname, '..', 'migrations');
    const sql = readFileSync(join(mig, 'notification-en-columns.sql'), 'utf8');
    expect(sql).toContain('"titleEn"');
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    for (const f of ['run-all.sh', 'verify-chain.sh']) {
      const chain = readFileSync(join(mig, f), 'utf8');
      expect(chain.indexOf('notification-en-columns.sql')).toBeLessThan(
        chain.indexOf('rls-deny-all-tables.sql'),
      );
    }
  });
  it('frontend bell renders notification via dnContentSpan EN twin', () => {
    expect(html).toContain('dnContentSpan(n.title, n.titleEn || n.title)');
    expect(html).toContain('textEn: w14txtEn');
  });
});

describe('error EN twin', () => {
  function runFilter(exc: unknown) {
    let body: Record<string, unknown> = {};
    const res = {
      setHeader: jest.fn(),
      status: jest.fn(() => ({
        json: (b: Record<string, unknown>) => {
          body = b;
        },
      })),
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({ method: 'POST', path: '/x', requestId: 'r1' }),
      }),
    };
    new LoggingExceptionFilter().catch(exc, host as never);
    return body;
  }
  it('Arabic message unchanged, messageEn added without Arabic', () => {
    const body = runFilter(
      new BadRequestException('اكتب سعرًا صحيحًا أكبر من صفر'),
    );
    expect(body.message).toBe('اكتب سعرًا صحيحًا أكبر من صفر');
    expect(String(body.messageEn)).not.toMatch(/[؀-ۿ]/);
    expect(String(body.messageEn).length).toBeGreaterThan(3);
  });
  it('array messages map elementwise', () => {
    const body = runFilter(
      new BadRequestException(['رقم الموبايل مطلوب', 'كلمة المرور قصيرة']),
    );
    expect(Array.isArray(body.messageEn)).toBe(true);
    for (const m of body.messageEn as string[]) expect(m).not.toMatch(/[؀-ۿ]/);
  });
  it('frontend picks messageEn on EN screen', () => {
    expect(html).toContain('data.messageEn');
    expect(html).toContain('Too many attempts — try again in 15 minutes');
  });
  it('system-word translation has no Arabic residue', () => {
    expect(translateArToEn('تم تأكيد الطلب')).not.toMatch(/[؀-ۿ]/);
    expect(translateArToEn('حدث خطأ داخلي في الخادم')).not.toMatch(/[؀-ۿ]/);
  });
});

describe('DICT burn-down', () => {
  it('frequent phrases present', () => {
    for (const k of [
      'لا توجد',
      'ماقدرناش نلاقي',
      'حالة الطلب',
      'تم إلغاء الطلب',
      'لا توجد مهام توصيل',
    ]) {
      expect(html).toContain(`'${k}':`);
    }
  });
});

describe('EN residue next chunk (largest surfaces)', () => {
  const m = html.match(/var DICT = (\{[\s\S]*?\n\});/);
  const DICT = eval('(' + (m as RegExpMatchArray)[1] + ')') as Record<
    string,
    string
  >;
  const KEYS = Object.keys(DICT).sort((a, b) => b.length - a.length);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const RES = KEYS.filter((k) => k.length >= 3 && /\s/.test(k)).map((k) => ({
    k,
    re: new RegExp(
      '(?<![\u0600-\u06FF])' + esc(k) + '(?![\u0600-\u06FF])',
      'g',
    ),
  }));
  const tr = (s: string) => {
    if (s in DICT) return DICT[s];
    let out = s;
    for (const { k, re } of RES)
      if (out.includes(k)) out = out.replace(re, DICT[k]);
    return out;
  };
  it.each([
    'رسوم التوصيل (ج.م)',
    '10 صباحًا — 10 مساءً',
    'إدارة الأقسام',
    'طلبات الخدمات المنزلية',
    'جاري تحميل الكوبونات من المنصة…',
    'إجمالي العمولات',
    'حفظ إعدادات المنصة',
    'تتبع الطلب',
    'لا تملك صلاحية عرض قائمة الدخل (يلزم budget.view) — اطلبها من مالك المنصة.',
    'ماقدرناش نحمّل بيانات التحويل لهذا الطلب/الحجز — أعد المحاولة بعد لحظات.',
  ])('fully translates %s', (s) => {
    expect(tr(s)).not.toMatch(/[\u0600-\u06FF]/);
  });
  it('person names are not dictionary-mangled', () => {
    expect(DICT['محمد السيد']).toBeUndefined();
    expect(DICT['سارة عبد الله']).toBeUndefined();
  });
  it('next chunk: dict grew past 6500 entries, samples fully translate', () => {
    expect(Object.keys(DICT).length).toBeGreaterThanOrEqual(8600);
    for (const s of [
      'مهام نشطة',
      'حجز طاولة',
      'بحث بالصوت',
      'التقارير والإحصاءات',
      'مسح منتج',
      'صلاحية غير كافية',
      'إغلاق كل الأجهزة التانية',
      'الأماكن والمناطق',
      'هتدفع كام وامتى؟',
      'رقم الطلب / الحجز',
      'كاش بالكامل عند الحضور',
      'توصيل إلى عنواني',
      'حفظ رقمي ومتابعة الطلب',
      'تم اعتماد مسؤول التوصيل.',
      'إعدادات المدينة تُحفظ من قسم «إعدادات المدينة والرسوم» في لوحة الإدارة.',
      'تفعيل تنبيهات واتساب',
      'لا توجد أصناف في هذا الطلب.',
      'التقارير المالية',
      'تم حفظ سياسة الاسترجاع — الحدود والنص المعتمد يسريان على طول على الحجوزات الجديدة.',
    ]) {
      expect(tr(s)).not.toMatch(/[\u0600-\u06FF]/);
    }
  });
});
