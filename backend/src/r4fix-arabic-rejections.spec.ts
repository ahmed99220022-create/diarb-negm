// R4-D502 (+ R4-D101 within its scope) — user-visible rejection
// messages are Arabic: every «X not found» NotFound, the
// revenueModel validation, the suspended / not-approved vendor
// 400s, the five ad-create rejections (itemPrice / price /
// paidAmount / receipt) and «Not enough stock». Status codes are
// unchanged; only the message language changed. Internal strings
// (seed reasons, storage bucket probes, logs) are not exceptions
// and stay as they are — this scan only reads throw sites.
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

function srcFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return srcFiles(p);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [p] : [];
  });
}

const files = srcFiles(__dirname);
const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');

describe('R4-D502 رسائل الرفض الظاهرة عربية', () => {
  it('لا رسالة not found إنجليزية في أي throw', () => {
    const hits = all.match(/throw new \w+Exception\((?:'|`)[^'`]*not found[^'`]*(?:'|`)/g);
    expect(hits).toBeNull();
  });

  it('لا Vendor is suspended / not approved / revenueModel إنجليزية', () => {
    expect(all).not.toContain("Exception('Vendor is suspended')");
    expect(all).not.toContain("Exception('Vendor is not approved yet')");
    expect(all).not.toMatch(/Exception\((?:'|`)[^'`]*revenueModel must/);
    expect(all).toContain('النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي');
    expect(all).toContain('النشاط لسه مش معتمد');
    expect(all).toContain(
      'نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين');
  });

  it('أسماء الكيانات العربية في NotFound (عينة حاسمة)', () => {
    for (const ar of [
      'النشاط غير موجود', 'الطلب غير موجود', 'المستخدم غير موجود',
      'الحجز غير موجود', 'المنتج غير موجود', 'العنوان غير موجود',
      'الإعلان غير موجود', 'المندوب غير موجود', 'الموظف غير موجود',
      'المنتج غير موجود عند النشاط ده',
    ]) {
      expect(all).toContain(`'${ar}'`);
    }
  });

  it('R4-D101: رفض إنشاء الإعلان الخمسة + نفاد المخزون عربي', () => {
    expect(all).not.toContain('itemPrice is required');
    expect(all).not.toContain('price must be the package price');
    expect(all).not.toContain('paidAmount must equal');
    expect(all).not.toContain('a paid ad needs a receipt');
    expect(all).not.toContain('Not enough stock');
    expect(all).toContain('سعر بيع السلعة إجباري للإعلان المبوب');
    expect(all).toContain('سعر الإعلان لازم يكون سعر الباقة (${serverPrice} جنيه)');
    expect(all).toContain('المبلغ المدفوع لازم يساوي سعر الباقة (${serverPrice} جنيه)');
    expect(all).toContain('الإعلان المدفوع محتاج رقم إيصال وطريقة دفع');
    expect(all).toContain('المخزون مش كافي من «${p.nameAr}»');
  });

  it('الواجهة تطابق الرسائل العربية الجديدة (لا كسر كتم/ترجمة)', () => {
    const html = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
    expect(html).toContain("m === 'النشاط غير موجود'");
    expect(html).toContain("msg === 'المستخدم غير موجود'");
  });
});
