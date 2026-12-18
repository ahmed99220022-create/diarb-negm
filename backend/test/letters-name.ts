// R61 name-script rule (register / register-email): every part of
// fullName must be Arabic-script or Latin letters only — no digits,
// hyphens or symbols — and the name needs >= 4 parts. Test fixtures
// historically embedded suite tags («R11 test user», `... ${tag}`,
// «بلا-صلاحية»), which the rule now rejects with 400 before the
// suite under test even starts. This is the Jest twin of
// test-e2e.py's _letters_only_name/_pad_name: spell digits out as
// Arabic words (distinct tags stay distinct), turn hyphens /
// underscores into separators, drop any other symbol, and pad to
// four parts with «عام». Fixture-only — production validation in
// src/common.ts (isNameScriptValid) is untouched, and suites that
// intentionally assert the rejection keep their raw literals.
const DIGIT_WORDS: Record<string, string> = {
  '0': 'صفر',
  '1': 'واحد',
  '2': 'اثنان',
  '3': 'ثلاثة',
  '4': 'أربعة',
  '5': 'خمسة',
  '6': 'ستة',
  '7': 'سبعة',
  '8': 'ثمانية',
  '9': 'تسعة',
};

export function lettersOnlyName(name: string): string {
  const out: string[] = [];
  for (const ch of name) {
    if (DIGIT_WORDS[ch]) out.push(` ${DIGIT_WORDS[ch]} `);
    else if (ch === '-' || ch === '_') out.push(' ');
    else out.push(ch);
  }
  const parts = out
    .join('')
    .split(/\s+/)
    .filter(Boolean)
    // Drop parts that still carry symbols (e.g. «أ2» -> «أ اثنان»
    // is fine; a bare «F32Notif»-style mixed part keeps only its
    // letters so the part is single-script).
    .map((p) => {
      if (
        /^[\u0621-\u064A\u066E-\u06D3\u06FA-\u06FC\u06FF\u064B-\u0652\u0670]+$/.test(
          p,
        )
      )
        return p;
      if (/^[A-Za-z]+$/.test(p)) return p;
      const arabic = p.replace(
        /[^\u0621-\u064A\u066E-\u06D3\u06FA-\u06FC\u06FF\u064B-\u0652\u0670]/g,
        '',
      );
      const latin = p.replace(/[^A-Za-z]/g, '');
      // Mixed-script part: keep the longer script's letters; the
      // other script would fail the whole-part rule either way.
      return arabic.length >= latin.length ? arabic : latin;
    })
    .filter(Boolean);
  while (parts.length < 4) parts.push('عام');
  return parts.join(' ');
}
