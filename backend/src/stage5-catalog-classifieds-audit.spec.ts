// Stage5 independent post-merge audit — catalog/classifieds slice
// (2026-12-22, on cb3841b2). P1: the classifieds7 targeted receipt
// candidate query (SQL translate/regexp mirror) was NOT a superset
// of normalizeReceiptRef — exotic-script references that the JS
// norm folds (NFKC fullwidth/circled/math, every Nd digit block)
// were stripped by the SQL regexp, never loaded as candidates, and
// their owner could re-spend the same transfer on a second ad
// (claim row is own-held; assertAdCampaignReceiptFree is the only
// guard for the same owner). P2: catalog updateProduct patch
// dropped the recomputed imageAiGenerated flag, and a sizes-only
// (or sizePrices-only) edit rewrote the other field from the
// pre-lock snapshot, clobbering a concurrent edit.
import { readFileSync } from 'fs';
import { join } from 'path';
import { isValidReceiptRef, normalizeReceiptRef } from './receipt-antifraud';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

/** The pre-fix SQL fold, simulated: translate 3 digit blocks, then
 *  strip everything non-ASCII-alnum, upper-case. */
function oldSqlFold(raw: string): string {
  const blocks = ['٠١٢٣٤٥٦٧٨٩', '۰۱۲۳۴۵۶۷۸۹', '０１２３４５６７８９'];
  return [...raw]
    .map((c) => {
      for (const b of blocks) {
        const i = b.indexOf(c);
        if (i >= 0) return String(i);
      }
      return c;
    })
    .join('')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

/** The fixed candidate rule's exotic branch: raw contains a char
 *  outside the alphabet the SQL fold handles exactly. */
const SAFE_ALPHABET = /^[A-Za-z0-9٠-٩۰-۹０-９\s\-–—_.#/:;،٬']+$/;

describe('stage5 audit P1: ad receipt candidate query is a JS-norm superset', () => {
  const exotic: Array<[string, string]> = [
    ['१२३४५६', '123456'], // Devanagari Nd block (foldUnicodeDigits)
    ['ＡＢＣ123456', 'ABC123456'], // fullwidth letters (NFKC)
    ['①②③④⑤⑥', '123456'], // circled digits (NFKC)
    ['𝟏𝟐𝟑𝟒𝟓𝟔', '123456'], // math bold digits (NFKC)
  ];

  it.each(exotic)(
    'stored %s is a valid reference whose JS norm is %s',
    (raw, norm) => {
      expect(isValidReceiptRef(raw)).toBe(true);
      expect(normalizeReceiptRef(raw)).toBe(norm);
      expect(normalizeReceiptRef(norm)).toBe(norm);
    },
  );

  it.each(exotic)(
    'pre-fix SQL fold missed %s; exotic branch loads it as candidate',
    (raw, norm) => {
      // The bug: SQL candidate equality never matched the stored row.
      expect(oldSqlFold(raw)).not.toBe(norm);
      // The fix: such a row is loaded via the exotic-alphabet branch
      // and JS re-verification decides exactly.
      expect(SAFE_ALPHABET.test(raw)).toBe(false);
    },
  );

  it('safe-alphabet references still fold identically in SQL and JS', () => {
    for (const raw of [
      'ABC-123456',
      '١٢٣٤٥٦',
      '۱۲۳۴۵۶',
      '１２３４５６',
      'ab 123/456',
    ]) {
      expect(SAFE_ALPHABET.test(raw)).toBe(true);
      expect(oldSqlFold(raw)).toBe(normalizeReceiptRef(raw));
    }
  });

  it('ops query carries the exotic branch + exact JS re-verification', () => {
    const ops = src('ops/ops.module.ts');
    expect(ops).toContain('a."receiptNumber" !~');
    expect(ops).toContain('[:space:]');
    expect(ops).toContain(
      "normalizeReceiptRef(a.receiptNumber ?? '') === norm",
    );
  });
});

describe('stage5 audit P2: product edit patch integrity', () => {
  const catalog = src('catalog/catalog.module.ts');

  it('recomputed AI-image label rides the locked patch', () => {
    expect(catalog).toContain('imageAiGenerated: p.imageAiGenerated,');
  });

  it('single-field sizes/sizePrices edit re-derives from locked row', () => {
    // adv8 P2-5 superseded the XOR single-field re-derive: when
    // EITHER field is sent, both are re-derived as a union from
    // the locked row. Pin that stronger union.
    expect(catalog).toContain(
      'if (sizes !== undefined || sizePrices !== undefined) {',
    );
    expect(catalog).toContain('locked.sizePrices');
    expect(catalog).toContain('locked.sizes');
    expect(catalog).toContain('const union = [');
    expect(catalog).toContain('patch.sizes = union.length ? union : null;');
    expect(catalog).toContain(
      'patch.sizePrices = priced.length ? priced : null;',
    );
  });
});
