// «جرّب كمان» — تثبيت الفرونت (better-features فكرة 6) بالفحص المصدري،
// نفس نمط fix-r2-courier-frontend.spec.ts: الصف يعيش جوه صفحة التاجر
// بس (renderBizPage)، صف أفقي واحد، ويتخفي خالص بلا سجل كافي أو
// للضيف، ومن غير أي عنصر جديد على الرئيسية.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('try-also — frontend pins (صفحة التاجر بس)', () => {
  it('الصف يتركب جوه renderBizPage بس (بعد شبكة المنتجات)', () => {
    const fn = HTML.indexOf('function renderBizPage(){');
    expect(fn).toBeGreaterThan(-1);
    const slice = HTML.slice(fn, fn + 12000);
    expect(slice).toContain('h += tryAlsoRowHTML(b.id);');
    // الرئيسية لا تستدعي الصف أبدًا — مفيش زحمة إضافية عليها.
    expect(HTML).not.toContain('tryAlsoRowHTML(b)');
    expect((HTML.match(/tryAlsoRowHTML\(/g) || []).length).toBe(2); // التعريف + استدعاء صفحة التاجر
  });

  it('عنوان الصف «جرّب كمان» + النوعان بوسومهما', () => {
    expect(HTML).toContain('<h2>جرّب كمان</h2>');
    expect(HTML).toContain('طلبته قبل كده');
    expect(HTML).toContain('اشتروا مع بعض');
  });

  it('صف أفقي واحد بتمرير جانبي (flex + overflow-x) — مش شبكة ولا قسم جديد', () => {
    const fn = HTML.indexOf('function tryAlsoRowHTML(bizId){');
    expect(fn).toBeGreaterThan(-1);
    const slice = HTML.slice(fn, fn + 3000);
    expect(slice).toContain('display:flex');
    expect(slice).toContain('overflow-x:auto');
    expect(slice).not.toContain('prod-grid');
  });

  it('يجلب من GET /try-also مع vendorId ومنتجات السلة للاستبعاد', () => {
    expect(HTML).toContain('apiGet(q).then(function(d){');
    expect(HTML).toContain("'/try-also?vendorId='+encodeURIComponent(bizId)");
    expect(HTML).toContain("'&cart='+encodeURIComponent(cart.join(','))");
  });

  it('الضيف (من غير توكن) مفيش صف — وبلا بيانات يتخفي خالص', () => {
    const fn = HTML.indexOf('function tryAlsoRowHTML(bizId){');
    const slice = HTML.slice(fn, fn + 3000);
    expect(slice).toContain(
      "if(!(typeof getToken==='function' && getToken())) return '';",
    );
    expect(slice).toContain("if(!prev.length && !tog.length) return '';");
  });

  it('أي فشل في الجلب يخفي الصف — مش رسالة خطأ', () => {
    const fn = HTML.indexOf('function tryAlsoFetch(bizId){');
    expect(fn).toBeGreaterThan(-1);
    const slice = HTML.slice(fn, fn + 2500);
    expect(slice).toContain('}).catch(function(){');
    expect(slice).toContain('data:{previouslyOrdered:[], boughtTogether:[]}');
  });

  it('المنتج المقترح يشتغل زر «أضف للسلة» عليه (يثبّت في S.products)', () => {
    expect(HTML).toContain('function tryAlsoLocalProduct(s, bizId){');
    expect(HTML).toContain(
      'if(s && s.id && !prodOf(s.id)) S.products.push(tryAlsoLocalProduct(s, bizId));',
    );
    expect(HTML).toContain('prodCard(tryAlsoLocalProduct(s, bizId), false)');
  });

  it('فلترة لحظية: اللي دخل السلة بعد الجلب يتشال من الصف', () => {
    const fn = HTML.indexOf('function tryAlsoRowHTML(bizId){');
    const slice = HTML.slice(fn, fn + 3000);
    expect(slice).toContain(
      'filter(function(s){ return s && !inCart[s.id]; })',
    );
  });
});
