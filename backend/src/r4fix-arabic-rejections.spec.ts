// R4-D502 (full table) + R4-D101 — every user-visible rejection
// message in backend/src is Arabic at the source: the independent
// inventory (round4/english-messages-inventory.md) counted 1084
// certainly-visible + 172 possible English message-sites at
// f9e604e; this scan pins zero pure-English exception/object
// messages left, and the exception filter arabises framework
// defaults as the central safety net. Status codes and
// code/error/reason fields are unchanged.
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { arabicUserMessage } from './http-exception-filter';

function srcFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return srcFiles(p);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [p] : [];
  });
}

const files = srcFiles(__dirname);
const ARABIC = /[؀-ۿ]/;

/** String literals passed directly to *Exception(...) — handles
 *  template interpolations containing quotes/Arabic. */
function exceptionMessages(src: string): string[] {
  const out: string[] = [];
  const re = /\w+Exception\(\s*(['`"])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const q = m[1];
    let i = re.lastIndex;
    let buf = '';
    while (i < src.length) {
      const c = src[i];
      if (c === '\\') { buf += src.slice(i, i + 2); i += 2; continue; }
      if (q === '`' && src.startsWith('${', i)) {
        let depth = 1;
        let j = i + 2;
        while (j < src.length && depth) {
          if (src[j] === '{') depth++;
          else if (src[j] === '}') depth--;
          j++;
        }
        buf += src.slice(i, j);
        i = j;
        continue;
      }
      if (c === q) break;
      if (q !== '`' && c === '\n') break;
      buf += c;
      i++;
    }
    out.push(buf);
  }
  return out;
}

describe('R4-D502 كل رسائل الرفض الظاهرة عربية (الجدول كله)', () => {
  it('مسح مصدري: صفر رسالة استثناء إنجليزية خالصة', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const msg of exceptionMessages(src)) {
        // Strip interpolations: Arabic inside ${...} (weekday
        // names) must not mask an English sentence around it.
        const plain = msg.replace(/\$\{[^}]*\}/g, ' ');
        if (/[A-Za-z]{2}/.test(plain) && !ARABIC.test(plain)) {
          offenders.push(`${f.split('/').slice(-2).join('/')}: ${msg}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('مسح مصدري: صفر message إنجليزية في أجسام كائنات/ردود', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/message:\s*(['`"])((?:(?!\1).)*)\1/g)) {
        const plain = m[2].replace(/\$\{[^}]*\}/g, ' ');
        if (/[A-Za-z]{3}/.test(plain) && !ARABIC.test(plain)) {
          offenders.push(`${f.split('/').slice(-2).join('/')}: ${m[2]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('لا أسماء متغيرات بيئة في أي رسالة ظاهرة', () => {
    const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const name of [
      'SUPABASE_SERVICE_ROLE_KEY', 'VAPID_PRIVATE_KEY', 'GMAIL_REFRESH_TOKEN',
    ]) {
      // The names may exist in config code, never inside a
      // quoted user message.
      expect(all).not.toMatch(new RegExp(`(Exception\\(|message:)\\s*['\`][^'\`]*${name}`));
    }
  });

  it('عائلات حاسمة عربية (NotFound/موقوف/نموذج إيراد/D101/مخزون/حجز)', () => {
    const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const ar of [
      'النشاط غير موجود', 'الطلب غير موجود', 'المستخدم غير موجود',
      'النشاط موقوف مؤقتًا', 'النشاط لسه مش معتمد',
      'نموذج الإيراد لازم يكون واحد من',
      'سعر بيع السلعة إجباري للإعلان المبوب',
      'المخزون مش كافي من',
      'طلبات الصيدليات دفع مقدّم بس',
      'النشاط ده مش بيوفّر طريقة الدفع دي',
      'الطلب ده مش بتاعك', 'الحجز ده مش بتاعك',
      'الموعد ده محجوز أصلًا',
      'خارج مواعيد العمل',
      'ماعندكش صلاحية تنفيذ هذا الإجراء (الصلاحية المطلوبة:',
      'لازم تسجّل دخولك الأول',
    ]) {
      expect(all).toContain(ar);
    }
  });

  it('شبكة الفلتر المركزية: افتراضيات الإطار عربية والعربي يمر كما هو', () => {
    expect(arabicUserMessage(404, 'Cannot GET /nope')).toBe('المسار المطلوب غير موجود');
    expect(arabicUserMessage(404, 'Not Found')).toBe('المطلوب غير موجود');
    expect(arabicUserMessage(401, 'Unauthorized')).toBe('لازم تسجّل دخولك الأول');
    expect(arabicUserMessage(500, 'Internal server error'))
      .toBe('حدث خطأ داخلي في الخادم — حاول مرة أخرى');
    // Any future English throw is caught by status class.
    expect(arabicUserMessage(400, 'Some future English rejection'))
      .toContain('الطلب غير صحيح');
    expect(arabicUserMessage(403, 'Missing permission(s): x.y'))
      .toBe('ماعندكش صلاحية تنفيذ هذا الإجراء');
    // Arabic source messages and codes pass through untouched.
    expect(arabicUserMessage(400, 'النشاط موقوف مؤقتًا')).toBe('النشاط موقوف مؤقتًا');
    expect(arabicUserMessage(409, ['English one', 'رسالة عربية']))
      .toEqual(['في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى', 'رسالة عربية']);
  });

  it('الواجهة تطابق الرسائل العربية الجديدة (لا كسر كتم/ترجمة)', () => {
    const html = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');
    expect(html).toContain("m === 'النشاط غير موجود'");
    expect(html).toContain("msg === 'المستخدم غير موجود'");
    expect(html).toContain('انتهت صلاحيته');
    expect(html).toContain('المندوب مشغول');
  });
});
