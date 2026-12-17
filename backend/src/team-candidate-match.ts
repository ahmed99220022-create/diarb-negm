// بحث إضافة موظف/مندوب لفريق نشاط (أحمد 2026-12-10 11:23):
// «الاسم يكون مطابق ٧٠٪ بس رقم الموبايل مطابق ١٠٠٪» — الرقم شرط
// تام (يُفرض في people.module قبل استدعاء هنا)، والاسم يكفي تشابهه
// مع الاسم المسجّل بنسبة 70٪ أو أكتر بعد تطبيع عربي.
// المقياس: Levenshtein ratio = 1 - مسافة التحرير / طول الأطول،
// على الاسمين بعد التطبيع (همزات/ألفات/تاء مربوطة/ياء/تشكيل/
// مسافات زايدة). وحدة نقية بلا imports عشان اختبارات الوحدة.

export const TEAM_NAME_SIMILARITY_THRESHOLD = 0.7;

/** تطبيع عربي للمقارنة بس — الاسم المتخزن نفسه ما بيتغيّرش. */
export function normalizeArabicName(name: string): string {
  return String(name ?? '')
    .replace(/[ً-ٰٟ]/g, '') // تشكيل
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ـ/g, '') // تطويل
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n];
}

/** نسبة تشابه الاسمين بعد التطبيع: 0..1 (1 = متطابق بعد التطبيع). */
export function teamNameSimilarity(a: string, b: string): number {
  const x = normalizeArabicName(a);
  const y = normalizeArabicName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/** الاسم المُدخل يكفي لو تشابهه مع المسجّل ≥ 70٪. */
export function teamNameMatches(input: string, registered: string): boolean {
  return (
    teamNameSimilarity(input, registered) >= TEAM_NAME_SIMILARITY_THRESHOLD
  );
}
