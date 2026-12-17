// Phase-A (أ-3) — تدقيق سهولة وضع المنتجات والخدمات والإعلانات.
// إصلاحات UX منخفضة التعارض في frontend/index.html:
//  1) حقل صورة المنتج كان مكررًا مرتين بنفس المفتاح 'pf' (معرّفات DOM
//     مكررة imgfile-pf/imgprev-pf — المعاينة الثانية لا تتحدث أبدًا).
//  2) مسودات R15 (W6_DRAFTS) لنموذج المنتج والمبوبة لم تُمسح بعد النجاح،
//     فأعاد الرسم حقن قيم العنصر المحفوظ (ومنها رقم إيصال الإعلان) في
//     النموذج الفارغ — دعوة لتكرار الإضافة بالغلط.
//  3) نص الإعلان الممول (ar-text/ca-text) كان يُكتب ولا يُرسل أبدًا رغم
//     أن CreateAdDto يقبل description؛ وصورة إعلان التاجر كانت اسم ملف
//     نصيًا يُرسل كرابط مكسور — بقت رفعًا حقيقيًا من الجهاز.
//  4) تحقق مبكر برسالة لكل حقل + تركيز عليه (منتج/خدمة/مبوبة/إعداد)،
//     والسعر قبل الخصم الأصغر من السعر كان يُسقَط بصمت.
//  5) مقاسات الإعداد الأولي: تظهر للأزياء بس وإلزامية هناك، زي لوحة التاجر.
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

describe('Phase-A product/ad UX (frontend)', () => {
  it('كل كتل السكربت سليمة نحويًا', () => {
    const blocks = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (m) => m[1],
    );
    expect(blocks.length).toBeGreaterThan(10);
    for (const b of blocks) expect(() => new vm.Script(b)).not.toThrow();
  });

  it('حقل صورة المنتج مرة واحدة بس في نموذج التاجر (لا معرّفات مكررة)', () => {
    expect(count("imgUploadHTML('pf'")).toBe(1);
    expect(HTML).toContain('إضافة منتج أو خدمة جديدة');
    expect(HTML).toContain('المخزون / عدد المتاح');
  });

  it('مسودات نموذج المنتج تُمسح بعد نجاح الإضافة والتعديل', () => {
    // Unified: PF_DRAFT_FIELDS (incl. pf-quantity-type) cleared via
    // pfDraftClear() on both add + edit success paths.
    expect(HTML).toContain(
      "var PF_DRAFT_FIELDS = ['pf-name','pf-price','pf-old','pf-quantity-type','pf-stock','pf-kind','pf-unit','pf-color','pf-desc','pf-sizes'];",
    );
    expect(
      count("if(typeof pfDraftClear === 'function') pfDraftClear();"),
    ).toBe(2);
  });

  it('تحقق المنتج: رسالة لكل حقل والسعر قبل الخصم لا يُسقَط بصمت', () => {
    expect(HTML).toContain('السعر قبل الخصم لازم يكون أكبر من السعر الحالي');
    expect(HTML).toContain("document.getElementById('pf-old').focus()");
    expect(HTML).toContain('اكتب المخزون / عدد المتاح رقمًا صحيحًا');
  });

  it('الإعلان الممول: النص يُرسل والصورة رفع حقيقي لا اسم ملف', () => {
    expect(HTML).toContain("description: textEl ? textEl.value.trim() : ''");
    expect(HTML).toContain("imgUploadHTML('ar-ad', '')");
    expect(HTML).toContain("imgUploadHTML('ca-ad', '')");
    expect(HTML).toContain(
      "resolvePhotoValue((typeof imgVal === 'function') ? imgVal('ar-ad', '') : '', 'ad')",
    );
    expect(HTML).toContain(
      "resolvePhotoValue((typeof imgVal === 'function') ? imgVal('ca-ad', '') : '', 'ad')",
    );
    expect(HTML).not.toContain('اسم صورة الإعلان');
    expect(HTML).not.toContain('ad-banner-1.jpg');
    // تسميتا المنطقة المكررتان اتفرّقتا
    expect(HTML).toContain('نطاق المنطقة (زون)');
    expect(HTML).toContain('القرية / المنطقة المستهدفة');
  });

  it('المبوبة/العقارات: تحقق رقم التواصل ومسح المسودات بعد النجاح', () => {
    expect(HTML).toContain('اكتب رقم تواصل صحيح يبدأ بصفر');
    expect(HTML).toContain("'lst-'+kind+'-receipt'");
    expect(HTML).toContain("delete IMG_TMP['lst-'+kind]");
  });

  it('مقاسات الإعداد الأولي للأزياء بس واختيارية هناك (Ahmed ease)', () => {
    expect(HTML).toContain(
      'OB.d.cat===\'fashion\') ? \'<div class="field" style="margin-top:12px"><label for="obp-sizes">المقاسات المتاحة (اختياري)</label>',
    );
    expect(HTML).not.toContain(
      "OB.d.cat==='fashion' && !parseSizesList(v('obp-sizes')).length",
    );
  });
});
