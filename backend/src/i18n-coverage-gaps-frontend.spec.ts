// i18n coverage gaps closure (2026-12-17): freezes the numbers from
// tools/i18n-coverage.mjs so any regression fails this spec.
//
// Before (main a2f012f2, which includes the R3 audit base 4085475 plus
// the translation-policy and display-audit merges): distinct 9106,
// full 8648, partial 145, none 313. The R3 audit at 4085475 alone was
// partial 74 / none 228 = 235 real UI gaps + 67 documented exclusions;
// the later merges added more untranslated UI strings, all fixed here.
// After: partial 0, none 67 — and the 67 are exactly the documented
// exclusions below, no real UI string among them. One swap vs the R3
// list: the guest-gate onclick fragment now composes fully (its Arabic
// label got a DICT entry), and a label === probe fragment from the
// display-audit code joined category A. 67 either way.
//
// The extraction + translation below replicate tools/i18n-coverage.mjs
// exactly (same regexes, same phrase-boundary rules), so this spec and
// the tool can never silently disagree about the metric.
//
// 2026-12-22 (i18n49 x size union + i18n neighbours): the neighbours
// branch documented 13 extra exclusions on its non-dedented base
// (comment fragment, $1 currency template, 11 _chromeWords keys).
// On the union head none of the 13 is untranslated any more — the
// chrome words gained DICT entries in the gate-49 work and the
// currency/comment forms changed — so they are pruned, not carried.
// The dedent instead surfaces one new category-A fragment (the U-06
// sheet language-button comment spanning code lines): 66 -> 67.
import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';

const html = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const m = html.match(/var DICT = (\{[\s\S]*?\n\});/);
if (!m) throw new Error('DICT not found in frontend/index.html');

const DICT = runInNewContext('(' + m[1] + ')') as Record<string, string>;
const KEYS = Object.keys(DICT).sort((a, b) => b.length - a.length);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const AR_LETTER = '[\\u0621-\\u064A\\u0671-\\u06D3]';
const RES = KEYS.filter(
  (k) => k.length >= 3 && (/\s/.test(k) || /[:\uFF1A\u00AB\u00BB()/]/.test(k)),
).map((k) => {
  const pre = new RegExp('^' + AR_LETTER).test(k)
    ? '(?<!' + AR_LETTER + ')'
    : '';
  const post = new RegExp(AR_LETTER + '$').test(k)
    ? '(?!' + AR_LETTER + ')'
    : '';
  return { k, re: new RegExp(pre + esc(k) + post, 'g') };
});
const AR = /[\u0600-\u06FF]/;
function translate(s: string): string {
  const core = s.trim();
  if (core in DICT) return DICT[core];
  let out = core;
  for (const { k, re } of RES)
    if (out.includes(k)) out = out.replace(re, DICT[k]);
  return out;
}

// The 67 intentional exclusions: every string the coverage tool may
// legitimately report as untranslated, with the reason per category.
// Anything outside this list staying Arabic in EN mode is a bug.
const EXCLUDED: string[] = [
  // A. Code / regex / comment fragments — extraction artefacts of JS source
  //    (replace() normalisers, indexOf probes, a comment, a label === probe).
  //    Never rendered as UI text; translating them would corrupt matching logic.
  "-1 && Q.indexOf('حساب')",
  ';      /* منطقة المستخدم المرجعية لترتيب «الأقرب» —',
  ': name).replace(/\\s*\\(أنت\\)\\s*$/,',
  ').replace(/،/g,',
  ').replace(/؛/g,',
  ').replace(/؟/g,',
  ').replace(/ـ/g,',
  ').replace(/\\s*ج\\.م$/,',
  ').replace(/^\\s*مدينة\\s*/,',
  ').replace(/^\\s*مركز\\s*/,',
  ').replace(/ئ/g,',
  ').replace(/ة/g,',
  ').replace(/ى/g,',
  '[\\s\\S]*?مسددون[\\s\\S]*?',
  '= الكل، وإلا مفتاح نوع أو',
  "';\nif(label === 'مفعّل') return '",
  // A2 (2026-12-22). U-06 sheet language-button comment spanning
  // dedented code lines — extraction artefact, never rendered.
  "'\n: '';\n/* U-06: مبدّل لغة داخل شريط الـsheet — التبديل في نفس الشاشة. */\nvar langBtn = '",
  // B. Arabic-Indic digits table — a digit-conversion lookup string,
  //    not copy; digits are converted by digits(), never translated.
  '٠١٢٣٤٥٦٧٨٩',
  // C. Proper name — a person's name (seed/demo doctor); names stay as-is.
  'د. محمد علي',
  // D. Unit-map keys — accusative count units translated by the regex
  //    unit map in translateString (e.g. '5 يومًا' -> '5 days'), so a DICT
  //    entry is neither needed nor correct for the bare key.
  'شهرًا',
  'مريضًا',
  'عميلًا',
  'مستندًا',
  'يومًا',
  'منتجًا',
  'موظفًا',
  'بلاغًا',
  'حسابًا',
  // E. Assistant/search intent keywords — Arabic matching vocabulary the
  //    smart assistant and search normaliser match user input against
  //    (incl. specialty synonyms and the owner's name as a search term).
  //    They are input patterns, never displayed UI; translating them
  //    would break Arabic intent matching.
  'اعمل ايه',
  'ابدأ منين',
  'مش فاهم',
  'ساعدني',
  'اعمل حساب',
  'اسجل حساب',
  'اطلب ازاي',
  'اشتري',
  'اتابع',
  'تتبع',
  'طلبي فين',
  'وصل فين',
  'الغي',
  'محفظه',
  'انضم',
  'ابيع',
  'افتح نشاط',
  'لغه',
  'انجليزي',
  'اكسل',
  'اضيف منتج',
  'أكد تحويل',
  'اجازه',
  'مش ظاهر',
  'مش باين',
  'عموله',
  'مهمه',
  'اسلم',
  'انضمام',
  'احمد نجاح',
  'جلديه',
  'نسا',
  'مخ',
  'اعصاب',
  'انف',
  'اذن',
  'مسالك',
  'جراحه',
  // F. Extraction fragments — pieces of longer strings split by the
  //    extractor ('يا' is half of a dnPick pair whose EN side is supplied
  //    at render; the other is a truncated escape). Not standalone UI.
  'يا',
];

describe('i18n coverage — no real UI string left untranslated', () => {
  it('partial = 0 and none = exactly the 67 documented exclusions', () => {
    const src = html
      .replace(/data:image[^"']+/g, '')
      .replace(/var DICT = \{[\s\S]*?\n\};/, '');
    const counts = new Map<string, number>();
    const add = (t: string) => {
      t = t.trim();
      if (t && AR.test(t) && !/[{}+]/.test(t))
        counts.set(t, (counts.get(t) || 0) + 1);
    };
    for (const t of src.matchAll(/>([^<>]{2,90})</g)) add(t[1]);
    for (const t of src.matchAll(/'([^'\n]{2,90})'|"([^"\n]{2,90})"/g)) {
      const v = t[1] || t[2];
      if (!/[<>]/.test(v)) add(v);
    }
    const partial: string[] = [];
    const none: string[] = [];
    for (const [s] of counts) {
      const out = translate(s);
      if (!AR.test(out)) continue;
      if (out !== s) partial.push(s);
      else none.push(s);
    }
    // No partially-translated UI string may remain or regress.
    expect(partial).toEqual([]);
    // Untranslated = the documented exclusions, nothing more, and
    // every exclusion is still present (a stale entry fails too, so
    // the list is pruned deliberately, never silently).
    expect(none.sort()).toEqual([...EXCLUDED].sort());
    expect(EXCLUDED.length).toBe(67);
    expect(new Set(EXCLUDED).size).toBe(67);
  }, 120000);

  it('2026-12-22 pruning: chrome words translate, U-06 is a comment', () => {
    // The neighbours branch excluded the _chromeWords guard keys as
    // untranslated; on the union head they are DICT entries, so they
    // must not come back as exclusions.
    const guard = html.match(/var _chromeWords = \{[^}]*\}/)?.[0] ?? '';
    for (const w of [
      'بين',
      'أي',
      'هو',
      'هي',
      'ما',
      'لم',
      'لن',
      'أن',
      'إن',
      'أو',
      'ثم',
    ]) {
      expect(guard).toContain(`'${w}':1`);
      expect(DICT).toHaveProperty(w);
      expect(EXCLUDED).not.toContain(w);
    }
    // The $1 currency template exclusion is likewise pruned: the
    // reverse form no longer exists in the union frontend.
    expect(html).not.toContain("'$1 ج.م'");
    expect(EXCLUDED).not.toContain('$1 ج.م');
    // The one new exclusion is the U-06 comment above the sheet
    // language button, not rendered copy.
    expect(html).toContain(
      '/* U-06: مبدّل لغة داخل شريط الـsheet — التبديل في نفس الشاشة. */',
    );
    expect(html).toContain("var langBtn = '<button");
  });

  it('exclusions are not DICT entries (they must stay Arabic patterns)', () => {
    for (const s of EXCLUDED) expect(DICT).not.toHaveProperty(s);
  });

  it('representative fixed gaps translate fully (exact DICT entries)', () => {
    const cases: Array<[string, string]> = [
      [
        'الإلغاء نهائي وماينفعش التراجع عنه.',
        'Cancellation is final and cannot be undone.',
      ],
      [
        'أكّد إلغاء طلب الروشتة ده',
        'Confirm cancelling this prescription request',
      ],
      ['استفسار عن عقار', 'Property inquiry'],
      ['المدفوع المؤكد', 'Confirmed paid'],
      [
        'ما اتدفعش مبلغ مؤكد لسه، فمفيش استرداد.',
        'No confirmed amount has been paid yet, so there is no refund.',
      ],
      [
        'حجز ملعب النجوم الخماسي — BK-1000',
        'Al-Nujoom five-a-side pitch booking — BK-1000',
      ],
      ['استيراد من Excel', 'Import from Excel'],
      ['أفضّل التواصل واتساب', 'I prefer WhatsApp contact'],
      ['— محجوز/معلّق:', '— held/pending:'],
    ];
    for (const [ar, en] of cases) {
      expect(DICT[ar]).toBe(en);
      expect(translate(ar)).toBe(en);
      expect(translate(ar)).not.toMatch(AR);
    }
  });
});
