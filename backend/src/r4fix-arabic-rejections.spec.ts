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
import {
  arabicUserMessage,
  arabicDiagnosticError,
  LoggingExceptionFilter,
} from './http-exception-filter';
import { HttpException, type ArgumentsHost } from '@nestjs/common';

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
      if (c === '\\') {
        buf += src.slice(i, i + 2);
        i += 2;
        continue;
      }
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

/** All string/template literals in a code fragment. A template's
 *  static chunks form ONE literal; literals inside its ${...}
 *  interpolations (ternary branches) are extracted recursively. */
function extractLiterals(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      let buf = '';
      while (j < text.length && text[j] !== c && text[j] !== '\n') {
        if (text[j] === '\\') {
          buf += text.slice(j, j + 2);
          j += 2;
          continue;
        }
        buf += text[j];
        j++;
      }
      out.push(buf);
      i = j + 1;
      continue;
    }
    if (c === '`') {
      let j = i + 1;
      let buf = '';
      while (j < text.length) {
        if (text[j] === '\\') {
          buf += text.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (text.startsWith('${', j)) {
          let d = 1;
          let k = j + 2;
          while (k < text.length && d) {
            if (text[k] === '{') d++;
            else if (text[k] === '}') d--;
            k++;
          }
          out.push(...extractLiterals(text.slice(j + 2, k - 1)));
          buf += ' ';
          j = k;
          continue;
        }
        if (text[j] === '`') {
          j++;
          break;
        }
        buf += text[j];
        j++;
      }
      out.push(buf);
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

/** R4-D502 (review note) — literals anywhere inside an
 *  Exception(...)/bad(...) argument: ternary branches, ?? fallbacks
 *  and concatenations, not only a direct first literal. Object
 *  code/error/reason values are contract codes, not messages, and
 *  are stripped first. Limit (documented): a message built in a
 *  variable elsewhere and passed by name is not seen here — the
 *  filter net arabises pure-English throws at response time. */
function argLiterals(src: string, callee: RegExp): string[] {
  const out: string[] = [];
  const re = new RegExp(callee.source, 'g');
  while (re.exec(src)) {
    let i = re.lastIndex; // just after '('
    let depth = 1;
    let arg = '';
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === "'" || c === '"' || c === '`') {
        // copy the literal verbatim (templates: keep ${...} raw)
        let j = i + 1;
        while (j < src.length) {
          if (src[j] === '\\') {
            j += 2;
            continue;
          }
          if (c === '`' && src.startsWith('${', j)) {
            let d = 1;
            j += 2;
            while (j < src.length && d) {
              if (src[j] === '{') d++;
              else if (src[j] === '}') d--;
              j++;
            }
            continue;
          }
          if (src[j] === c) {
            j++;
            break;
          }
          if (c !== '`' && src[j] === '\n') break;
          j++;
        }
        arg += src.slice(i, j);
        i = j;
        continue;
      }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        depth--;
        if (depth === 0) break;
      }
      arg += c;
      i++;
    }
    const cleaned = arg.replace(
      /\b(code|error|reason)\s*:\s*(['`"])(?:(?!\2).)*\2/g,
      ' ',
    );
    out.push(...extractLiterals(cleaned));
  }
  return out;
}

const CODE_LIKE = /^[A-Z][A-Z0-9_]*$/;
function pureEnglish(lit: string): boolean {
  const plain = lit.replace(/\$\{[^}]*\}/g, ' ').trim();
  if (!/[A-Za-z]{2}/.test(plain) || ARABIC.test(plain)) return false;
  if (CODE_LIKE.test(plain)) return false;
  // A lone lowercase/underscore token inside an argument is an
  // enum/field comparison ('cancelled', 'pending_cod'), not a
  // message; a lone Capitalised word ('Forbidden') still flags.
  if (!/\s/.test(plain) && !/^[A-Z][a-z]+$/.test(plain)) return false;
  return true;
}
/** Mixed Arabic+English: >=3 consecutive Latin words is an English
 *  sentence fragment hiding inside an Arabic message. Single/double
 *  tokens stay allowed (codes, payment methods, YYYY-MM-DD, HH:MM,
 *  enum values, brand names like Railway API). */
function mixedEnglish(lit: string): boolean {
  if (!ARABIC.test(lit)) return false;
  const plain = lit
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b(YYYY|MM|DD|HH)([-:](YYYY|MM|DD|HH))+\b/g, ' ')
    .replace(/[A-Za-z]+(?:[._/-][A-Za-z0-9]+)+/g, ' ');
  return /(?:[A-Za-z]{2,}[ \t]+){2,}[A-Za-z]{2,}/.test(plain);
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
      'SUPABASE_SERVICE_ROLE_KEY',
      'VAPID_PRIVATE_KEY',
      'GMAIL_REFRESH_TOKEN',
    ]) {
      // The names may exist in config code, never inside a
      // quoted user message.
      expect(all).not.toMatch(
        new RegExp(`(Exception\\(|message:)\\s*['\`][^'\`]*${name}`),
      );
    }
  });

  it('عائلات حاسمة عربية (NotFound/موقوف/نموذج إيراد/D101/مخزون/حجز)', () => {
    const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const ar of [
      'النشاط غير موجود',
      'الطلب غير موجود',
      'المستخدم غير موجود',
      'النشاط موقوف مؤقتًا',
      'النشاط لسه مش معتمد',
      'نموذج الإيراد لازم يكون واحد من',
      'سعر بيع السلعة إجباري للإعلان المبوب',
      'المخزون مش كافي من',
      'طلبات الصيدليات دفع مقدّم كامل بس',
      'النشاط ده مش بيوفّر طريقة الدفع دي',
      'الطلب ده مش بتاعك',
      'الحجز ده مش بتاعك',
      'الموعد ده محجوز أصلًا',
      'خارج مواعيد العمل',
      'ماعندكش صلاحية تنفيذ هذا الإجراء (الصلاحية المطلوبة:',
      'لازم تسجّل دخولك الأول',
    ]) {
      expect(all).toContain(ar);
    }
  });

  it('شبكة الفلتر المركزية: افتراضيات الإطار عربية والعربي يمر كما هو', () => {
    expect(arabicUserMessage(404, 'Cannot GET /nope')).toBe(
      'المسار المطلوب غير موجود',
    );
    expect(arabicUserMessage(404, 'Not Found')).toBe('المطلوب غير موجود');
    expect(arabicUserMessage(401, 'Unauthorized')).toBe(
      'لازم تسجّل دخولك الأول',
    );
    expect(arabicUserMessage(500, 'Internal server error')).toBe(
      'حدث خطأ داخلي في الخادم — حاول مرة أخرى',
    );
    // Any future English throw is caught by status class.
    expect(arabicUserMessage(400, 'Some future English rejection')).toContain(
      'الطلب غير صحيح',
    );
    expect(arabicUserMessage(403, 'Missing permission(s): x.y')).toBe(
      'ماعندكش صلاحية تنفيذ هذا الإجراء',
    );
    // Arabic source messages and codes pass through untouched.
    expect(arabicUserMessage(400, 'النشاط موقوف مؤقتًا')).toBe(
      'النشاط موقوف مؤقتًا',
    );
    expect(arabicUserMessage(409, ['English one', 'رسالة عربية'])).toEqual([
      'في تعارض مع الحالة الحالية — حدّث الصفحة وحاول مرة أخرى',
      'رسالة عربية',
    ]);
  });

  it('مسح موسّع: ternary/fallback داخل Exception ووسائط bad() عربية', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const lits = [
        ...argLiterals(src, /\w+Exception\(/),
        ...argLiterals(src, /\bbad\(/),
      ];
      for (const lit of lits) {
        if (pureEnglish(lit)) {
          offenders.push(`${f.split('/').slice(-2).join('/')}: ${lit}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('مسح موسّع: لا جملة إنجليزية مختبئة داخل رسالة عربية مختلطة', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const lits = [
        ...argLiterals(src, /\w+Exception\(/),
        ...argLiterals(src, /\bbad\(/),
        ...[...src.matchAll(/message:\s*(['`"])((?:(?!\1).)*)\1/g)].map(
          (x) => x[2],
        ),
      ];
      for (const lit of lits) {
        if (mixedEnglish(lit)) {
          offenders.push(`${f.split('/').slice(-2).join('/')}: ${lit}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // The two mixed residuals this scan caught are fixed at source.
    const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(all).not.toContain('a publishing section is required');
    expect(all).not.toContain('Unsupported vehicleType');
    expect(all).toContain('منح البيع محتاج قسم نشر واحد');
    expect(all).toContain('نوع المركبة غير مدعوم');
    expect(all).not.toContain('Pass months instead');
    expect(all).not.toContain('an unpaid order cannot');
    expect(all).not.toContain('Only an open');
  });

  it('الفلتر يعرّب error الحر في 5xx وerrors[] ويحفظ الأكواد', () => {
    const run = (status: number, body: Record<string, unknown>) => {
      type FilterBody = {
        error?: string;
        errors?: string[];
        dbRolledBack?: boolean;
      };
      let out: FilterBody = {};
      const host = {
        switchToHttp: () => ({
          getResponse: () => ({
            status: () => ({
              json: (b: FilterBody) => {
                out = b;
              },
            }),
          }),
          getRequest: () => ({ method: 'POST', url: '/admin/reset' }),
        }),
      };
      const spy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      try {
        new LoggingExceptionFilter().catch(
          new HttpException(body, status),
          host as unknown as ArgumentsHost,
        );
      } finally {
        spy.mockRestore();
      }
      return out;
    };
    // Reset 500 shape: raw English reason in `error`, no message.
    const reset = run(500, {
      reset: false,
      mode: 'demo',
      error: 'duplicate key value violates unique constraint',
      dbRolledBack: true,
    });
    expect(reset.error).toContain('حدث خطأ داخلي');
    expect(reset.dbRolledBack).toBe(true);
    // Code-like error and <500 contract untouched.
    expect(
      run(409, { error: 'DUPLICATE_RECEIPT_NUMBER', message: 'إيصال مكرر' })
        .error,
    ).toBe('DUPLICATE_RECEIPT_NUMBER');
    expect(
      run(400, { error: 'Bad Request', message: 'الطلب غير صحيح' }).error,
    ).toBe('Bad Request');
    // errors[] strings arabised, Arabic entries pass.
    expect(
      run(400, { errors: ['English diagnostic', 'خطأ عربي'] }).errors,
    ).toEqual(['الطلب غير صحيح — راجع البيانات وحاول مرة أخرى', 'خطأ عربي']);
    // 200-report diagnostic helper is Arabic and names the context.
    expect(arabicDiagnosticError('المهمة اليومية')).toContain('المهمة اليومية');
    expect(arabicDiagnosticError('x')).toMatch(/[؀-ۿ]/);
    // No report source pushes raw e.message into errors[]/error.
    const all = files.map((f) => readFileSync(f, 'utf8')).join('\n');
    expect(all).not.toMatch(/errors\.push\([^)]*\.message/);
    expect(all).not.toMatch(/error: \(e as Error\)\?\.message/);
    // R4-D502 delta blocker: the object-field shape the first guard
    // missed — `failed.push({ path: p, reason: e.message })` in
    // uploads.removeObjects shipped raw English («fetch failed»)
    // in the reset 200 body. Any diagnostic field (reason/error/
    // message/note/seedError) assigned from a raw `.message` on a
    // non-log line is an offender, whatever the variable is named
    // and whether the push is single- or multi-line (the field
    // line itself is caught). Log lines (console./logger.) are
    // where the raw text belongs, so they are exempt.
    const rawField =
      /\b(reason|error|message|note|seedError)\s*:\s*[^,\n]*\.message\b/;
    const rawPushObject = /\.push\(\s*\{[^}]*\.message\b/;
    const offenders: string[] = [];
    for (const f of files) {
      // استدعاء console/logger متعدد الأسطر (بعد تنسيق الإنتاج)
      // أسطره الداخلية أسطر سجل أيضًا — نتتبع عمق أقواس الاستدعاء
      // من فاتحة console./logger./Logger حتى يقفل، والسلاسل النصية
      // محذوفة قبل العد حتى لا تخدعنا أقواسها؛ حقول payload الحقيقية
      // خارج كتلة السجل ما زالت تفشل.
      let logDepth = 0;
      readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const stripped = line.replace(
            /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
            "''",
          );
          const opensLog =
            /(?:console|\.log|logger)\.(?:error|warn|log|info|debug)\s*\(/.test(
              stripped,
            ) ||
            /logger\.|Logger/.test(line);
          const inLog = logDepth > 0 || opensLog;
          if (!inLog && (rawField.test(line) || rawPushObject.test(line))) {
            offenders.push(
              `${f.split('/').slice(-2).join('/')}:${i + 1}: ${line.trim()}`,
            );
          }
          if (logDepth > 0 || opensLog) {
            const opens = (stripped.match(/\(/g) ?? []).length;
            const closes = (stripped.match(/\)/g) ?? []).length;
            logDepth = Math.max(0, logDepth + opens - closes);
          }
        });
    }
    expect(offenders).toEqual([]);
  });

  it('الواجهة تطابق الرسائل العربية الجديدة (لا كسر كتم/ترجمة)', () => {
    const html = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(html).toContain("m === 'النشاط غير موجود'");
    expect(html).toContain("msg === 'المستخدم غير موجود'");
    expect(html).toContain('انتهت صلاحيته');
    expect(html).toContain('المندوب مشغول');
  });
});
