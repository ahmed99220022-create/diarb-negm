// جولة إصلاح 2 — F3 واجهة: R2-D501 (coupons.manage في الواجهة والمصفوفة)،
// R2-D502 (سعر منتج كسري > 0)، R2-D503 (المبوبة ليست نشاط تاجر).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function count(needle: string): number {
  return HTML.split(needle).length - 1;
}
function inputTag(id: string): string {
  const m = HTML.match(new RegExp(`<input id="${id}"[^>]*>`));
  if (!m) throw new Error(`input ${id} not found`);
  return m[0];
}

describe('R2-F3 frontend (D501/D502/D503)', () => {
  it('كل كتل السكربت سليمة نحويًا', () => {
    const blocks = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (m) => m[1],
    );
    expect(blocks.length).toBeGreaterThan(10);
    for (const b of blocks) expect(() => new vm.Script(b)).not.toThrow();
  });

  it('R2-D501: coupons.manage لها صف في المصفوفة وترجمة في SRV_DOM وdomMap', () => {
    expect(HTML).toContain("['coupons','الكوبونات (إدارة)']");
    expect(HTML).toContain("['marketing','التسويق']");
    expect(HTML).not.toContain('التسويق والكوبونات');
    expect(HTML).toContain("coupons:'coupons'");
    expect(HTML).toContain("coupons: 'coupons'");
    // خانة «إدارة» بس فعّالة للكوبونات — R4-D453/P-02 عمّم التعطيل
    // على كل خانة خاملة عبر permCellInert في الرسمين (coupons.manage
    // الكود الحقيقي الوحيد للكوبونات، فباقي خاناتها خاملة تلقائيًا).
    expect(count('permCellInert(d[0], k[0])')).toBe(2);
    expect(HTML).toContain('coupons.manage');
    expect(HTML).toContain("if(domain === 'coupons' && key !== 'm')");
  });

  it('R2-D501: تبويب العروض وأفعال الكوبونات مربوطة بـ coupons.manage لا marketing', () => {
    expect(HTML).toContain("offers:'coupons'");
    expect(HTML).not.toContain("offers:'marketing'");
    expect(HTML).toContain("if(tab === 'offers') return canNow('coupons','m')");
    expect(count("guardPerm('coupons','m'")).toBe(4);
    expect(HTML).not.toContain("guardPerm('marketing','w','إنشاء الكوبونات");
    expect(HTML).not.toContain("guardPerm('marketing','d','مسح الكوبونات')");
    // مفوَّض الكوبونات يرى الكوبونات بس، ومدير الأسعار يرى الأسعار بس
    expect(HTML).toContain("var canCoupons = canNow('coupons','m');");
    expect(HTML).toContain(
      "var canPrices = canNow('merchants','w') || canNow('merchants','m');",
    );
    expect(HTML).toContain('if(canCoupons){');
    expect(HTML).toContain('if(canPrices){');
  });

  it('R2-D502: حقول سعر المنتج بلا min=1 وتقبل الكسري، والحارس العربي > 0 قائم', () => {
    for (const id of ['pf-price', 'obp-price']) {
      const tag = inputTag(id);
      // audit-ui: min="0" (price never negative) — but never min="1",
      // which blocked fractional/sub-1 prices (R2-D502 intent).
      expect(tag).toContain('min="0"');
      expect(tag).not.toContain('min="1"');
      expect(tag).toContain('step="any"');
    }
    // سعر المالك السريع ap-<id> وسعر تعديل المالك الكامل
    const ap = HTML.match(/<input id="ap-'\+p\.id\+'"[^>]*>/);
    expect(ap).not.toBeNull();
    expect(ap![0]).toContain('min="0"');
    expect(ap![0]).not.toContain('min="1"');
    expect(ap![0]).toContain('step="any"');
    expect(inputTag('w45-p-price')).toContain('min="0"');
    expect(inputTag('w45-p-price')).not.toContain('min="1"');
    // الرفض العربي للصفر/السالب في المسارات الثلاثة
    expect(HTML).toContain(
      "if(!(price > 0)){ toast('اكتب سعرًا صحيحًا أكبر من صفر (بالجنيه).', true); document.getElementById('pf-price').focus(); return; }",
    );
    expect(HTML).toContain(
      "if(!(price > 0)){ toast('اكتب سعرًا صحيحًا أكبر من صفر (بالجنيه).', true); var _obP = document.getElementById('obp-price');",
    );
    expect(HTML).toContain(
      "if(!(price>0)){ toast('أدخل سعر صحيح أكبر من صفر.', true); return; }",
    );
  });

  it('R2-D503: قوائم نشاط التاجر تستبعد المبوبة وتوجّه لإعلان الأهالي', () => {
    // كل قائمة انضمام/إعداد/اعتماد/منح/إضافة نشاط تمر بالمساعد الموحّد
    for (const sel of ['jrs-cat', 'adv-cat', 'ob-cat', 'mf-cat']) {
      const line = HTML.split('\n').find((l) =>
        l.includes(`<select id="${sel}"`),
      );
      expect(line).toBeDefined();
      expect(line).toContain('vendorCatOptions(');
      expect(line).toContain('classifiedAdHintHTML(');
    }
    expect(count("vendorCatOptions(r.cat||'')")).toBe(2);
    expect(count('vendorCatOptions(jrCatVal')).toBe(1);
    expect(HTML).toContain(
      "vendorCatOptions(cu.sellerCat||'', '— اختر قسم النشر —')",
    );
    expect(HTML).toContain("vendorCatOptions(b.cat||'')");
    // توجيه واضح بزر لمسار إعلان الأهالي في قوائم العميل
    expect(HTML).toContain('onclick="goCat(\\\'classified\\\')"');
    expect(HTML).toContain('انشر إعلان أهالي من الإعلانات المبوبة');
    expect(HTML).toContain('مش نشاط تاجر');
    // حرّاس تنفيذ: قيمة مبوبة قديمة/مسودة لا تمر في أي مسار
    expect(count('isClassifiedCatId(')).toBeGreaterThanOrEqual(12);
    expect(HTML).toContain('classifiedVendorCatMsg()');
  });

  it('R2-D503: vendorCatOptions يستبعد news والمبوبة ويعطّل الاختيار القديم', () => {
    const start = HTML.indexOf('function isClassifiedCatId');
    const end = HTML.indexOf('function classifiedVendorCatMsg');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const src = HTML.slice(start, end);
    const sandbox: Record<string, unknown> = {
      S: {
        cats: [
          { id: 'food', slug: 'restaurants', name: 'مطاعم' },
          { id: 'classified', slug: 'classifieds', name: 'الإعلانات المبوبة' },
          { id: 'news', slug: 'news', name: 'الأخبار' },
          { id: 'shops', slug: 'shops', name: 'محلات' },
        ],
      },
      esc: (x: unknown) => String(x),
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    const opts = (sandbox.vendorCatOptions as (id: string) => string)('food');
    expect(opts).toContain('value="food" selected');
    expect(opts).toContain('value="shops"');
    expect(opts).not.toContain('value="classified"');
    expect(opts).not.toContain('value="news"');
    const legacy = (sandbox.vendorCatOptions as (id: string) => string)(
      'classified',
    );
    expect(legacy).toContain('disabled');
    expect(legacy).toContain('ليست نشاط تاجر');
    expect(legacy).not.toContain('value="classified"');
    const hint = (sandbox.classifiedAdHintHTML as (b: boolean) => string)(true);
    expect(hint).toContain("goCat('classified')");
  });
});
