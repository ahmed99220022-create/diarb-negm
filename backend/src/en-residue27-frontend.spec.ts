// EN residue 27 (2026-12-16, local synthetic): the last real-UI strings
// from en-residue-3c177c1.md, fixed on top of bf4e2eb. Exercises the
// REAL frontend translateString (extracted verbatim from index.html),
// not a re-implementation, including composites the coverage extractor
// cannot see (split text nodes, count suffixes, dynamic % suffix).
import { readFileSync } from 'fs';
import { join } from 'path';
import * as vm from 'vm';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const seg = html.slice(
  html.indexOf('var DICT = {'),
  html.indexOf("var lang = 'ar';"),
);
interface I18nSandbox extends vm.Context {
  DICT?: Record<string, string>;
  translateString?: (s: string) => string;
}
const sandbox: I18nSandbox = {};
vm.createContext(sandbox);
vm.runInContext(seg, sandbox);
if (!sandbox.DICT || !sandbox.translateString) {
  throw new Error('frontend DICT/translateString not found');
}
const DICT: Record<string, string> = sandbox.DICT;
const translateString: (s: string) => string = sandbox.translateString;

const AR = /[\u0600-\u06FF]/;

describe('EN residue 27 — real UI strings fully translate', () => {
  it.each([
    ['تذاكر دعم لسه مفتوحة', 'Support tickets still open'],
    ['متوسط زمن أول رد', 'Average first response time'],
    ['متوسط زمن الحل', 'Average resolution time'],
    ['بند', 'items'],
    ['لم يصلني باقي الدفع', 'I did not receive the remaining payment'],
    ['للمالك أو مفوّض الإعدادات', 'For the owner or settings delegate'],
    ['مناديب الشركة', 'Company couriers'],
    ['دعوات الانضمام الواردة', 'Incoming join invitations'],
    ['كشف حسابي المنفصل', 'My separate account statement'],
    ['إعادة تعيين الفلاتر', 'Reset filters'],
    ['تصدير المستحقات CSV', 'Export dues CSV'],
    ['تصدير المستحقات Excel (.xlsx)', 'Export dues Excel (.xlsx)'],
    [
      'اسم صاحب الحساب كما يظهر عند الدفع (مثال: محمد أحمد)',
      'Account holder name as it appears at payment (Example: Mohamed Ahmed)',
    ],
    [
      'اكتب اسم المنتج الأول عشان نولّد له صورة.',
      'Enter the product name first so we can generate an image for it.',
    ],
    [
      'التوليد ما كملش — حاول مرة أخرى.',
      'Generation did not finish — try again.',
    ],
    [
      'تم اعتماد الصورة المولّدة — هتظهر مع المنتج.',
      'Generated image approved — it will appear with the product.',
    ],
    [
      'ماقدرناش نعتمد الصورة — حاول مرة أخرى.',
      'We could not approve the image — try again.',
    ],
    [
      'ماقدرناش نرفض الصورة — حاول مرة أخرى.',
      'We could not reject the image — try again.',
    ],
    [
      'ماقدرناش نجيب رصيدك دلوقتي — ده مش صفر',
      'We could not fetch your balance right now — this is not zero',
    ],
    ['مهام داخلية لسه شغالة', 'Internal tasks still in progress'],
    ['تجاوزت موعدها النهائي', 'Past their deadline'],
    ['خلصت واتسجلت', 'Completed and recorded'],
    ['من تاريخ الاستحقاق', 'From due date'],
    ['ليه', 'Due to us'],
    ['وعليه', 'Due from us'],
  ])('%s -> %s', (ar, en) => {
    expect(translateString(ar)).toBe(en);
    expect(translateString(ar)).not.toMatch(AR);
  });

  it('split-node / dynamic composites of the same items translate', () => {
    // Commission line is two text nodes around a <b>…</b>.
    expect(translateString('عمولة المنصة: ')).toBe('Platform commission: ');
    expect(translateString(' (جاري تحميلها من المنصة…)')).toBe(
      ' (loading it from the platform…)',
    );
    // Count suffix is count-aware; unavailable count has its own phrase.
    expect(translateString('1 بند')).toBe('1 item');
    expect(translateString('5 بند')).toBe('5 items');
    expect(translateString('غير متاح بند')).toBe('Items unavailable');
    // Headings with appended count / affiliation.
    expect(translateString('مناديب الشركة (3)')).toBe('Company couriers (3)');
    expect(translateString('مناديب الشركة (غير متاح)')).toBe(
      'Company couriers (Unavailable)',
    );
    expect(translateString('كشف حسابي المنفصل — حر')).toBe(
      'My separate account statement — Freelance',
    );
    // Arabic percent sign + direction word (budget-compare delta).
    expect(translateString('+5٪ (زيادة)')).toBe('+5% (Increase)');
    expect(translateString('-3٪ (نقصان)')).toBe('-3% (Decrease)');
    expect(translateString('0٪ (ثابت)')).toBe('0% (Fixed)');
  });

  it('single-word keys never rewrite user text; names stay Arabic', () => {
    expect(translateString('ليه كده يا صاحبي')).toContain('ليه');
    expect(translateString('هذا بند مهم')).toContain('بند');
    expect(DICT['محمد السيد']).toBeUndefined();
    expect(translateString('محمد السيد')).toBe('محمد السيد');
  });
});
