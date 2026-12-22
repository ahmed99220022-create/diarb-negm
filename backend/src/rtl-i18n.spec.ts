// F32 RTL/i18n — regression spec (finish-32, worker rtl-i18n).
// Static invariants over frontend/index.html + unit tests for the server
// isolate helper. Pure, no DB boot (house rule for unit specs).
import * as fs from 'fs';
import * as path from 'path';
import { isolateLtrAr, PROTECTED_ACCOUNT_MESSAGE } from './common';

const FRONTEND = path.join(__dirname, '..', '..', 'frontend', 'index.html');
const LRI = '\u2066';
const PDI = '\u2069';

function stripComments(src: string): string {
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) =>
    '\n'.repeat((m.match(/\n/g) || []).length),
  );
  return noBlock
    .split('\n')
    .map((l) => {
      const idx = l.indexOf('//');
      if (
        idx > 0 &&
        (l.slice(0, idx).match(/'/g) || []).length % 2 === 0 &&
        (l.slice(0, idx).match(/"/g) || []).length % 2 === 0
      ) {
        return l.slice(0, idx);
      }
      return l;
    })
    .join('\n');
}

describe('isolateLtrAr (server, F32 RTL)', () => {
  it('wraps order/refund/booking codes in isolates', () => {
    const out = isolateLtrAr('تم إلغاء الطلب DN-12345');
    expect(out).toBe(`تم إلغاء الطلب ${LRI}DN-12345${PDI}`);
    // The code stays contiguous inside the isolates.
    expect(out).toContain('DN-12345');
  });

  it('wraps phones and emails', () => {
    expect(isolateLtrAr('اتصل على 01091463109')).toContain(
      `${LRI}01091463109${PDI}`,
    );
    expect(isolateLtrAr('اتصل على 0109 146 3109')).toContain(
      `${LRI}0109 146 3109${PDI}`,
    );
    expect(isolateLtrAr('راسل a@b.com')).toContain(`${LRI}a@b.com${PDI}`);
  });

  it('leaves plain Arabic untouched and is idempotent', () => {
    const plain = 'ماقدرناش نلاقي الطلب';
    expect(isolateLtrAr(plain)).toBe(plain);
    const once = isolateLtrAr('طلبك DN-1 و DN-2');
    expect(isolateLtrAr(once)).toBe(once);
    expect(isolateLtrAr(null)).toBe('');
    expect(isolateLtrAr(undefined)).toBe('');
  });
});

describe('PROTECTED_ACCOUNT_MESSAGE (F32 RTL)', () => {
  it('is Egyptian dialect', () => {
    expect(PROTECTED_ACCOUNT_MESSAGE).toBe('الحساب ده محمي وماينفعش يتمسح');
  });
});

describe('frontend RTL/i18n invariants (F32)', () => {
  const html = fs.readFileSync(FRONTEND, 'utf-8');
  const code = stripComments(html);

  it('is an Arabic RTL document', () => {
    expect(html).toContain('<html lang="ar" dir="rtl">');
  });

  it('keeps date/time/tel/email/url inputs LTR', () => {
    expect(html).toContain(
      'input[type="date"],input[type="time"]{direction:ltr}',
    );
    expect(html).toContain(
      'input[type="tel"],input[type="email"],input[type="url"]{direction:ltr}',
    );
  });

  it('uses Western digits + real Cairo time (Africa/Cairo, DST) for every displayed date/time', () => {
    // No bare 'ar-EG' locale in a toLocale* call (Arabic-Indic digits +
    // device timezone); every such call pins ar-EG-u-nu-latn + Africa/Cairo.
    expect(code).not.toMatch(/toLocale\w*\([^)]*'ar-EG'/);
    // P2-13: locale follows screen language (en-EG / ar-EG-u-nu-latn).
    expect(
      (code.match(/'en-EG':'ar-EG-u-nu-latn'/g) || []).length,
    ).toBeGreaterThanOrEqual(4);
    expect(html).toContain("timeZone:'Africa/Cairo'");
    // Correction 2026-12-09 (Part-B item 6): the clock is real
    // Africa/Cairo (IANA, DST automatic), NOT a fixed +03 offset —
    // Cairo is +02 in winter, and a fixed +03 would display one hour
    // ahead of real Cairo time. No fixed-offset machinery remains.
    expect(html).not.toContain('W3_PLATFORM_TZ_OFFSET_MS');
    expect(html).not.toContain('w3ShiftPlus3');
    // Every displayed time goes through w3FmtCairo / w3FmtCairoDate /
    // w3FmtCairoTime (all Africa/Cairo now).
    expect((code.match(/w3FmtCairo\(/g) || []).length).toBeGreaterThanOrEqual(
      30,
    );
    expect(
      (code.match(/w3FmtCairoDate\(/g) || []).length,
    ).toBeGreaterThanOrEqual(10);
    expect(
      (code.match(/w3FmtCairoTime\(/g) || []).length,
    ).toBeGreaterThanOrEqual(3);
    expect(html).toContain('function dateISO(');
    expect(html).toContain('function cairoToday(');
  });

  it('has no Eastern-Arabic digits in user-facing text', () => {
    // The only Eastern-digit lines left are the digit normalizers
    // (map + /[٠-٩]/ replacers), never a displayed string.
    const lines = code.split('\n');
    const hits = lines.filter((l) => /[١٢٣٤٥٦٧٨٩٠]/.test(l));
    expect(hits.length).toBe(6); // digit normalizers + 24h-pharmacy detection regex
    for (const h of hits) {
      expect(h).toMatch(/replace|\bmap\b|open24/);
    }
    // The pending-op toast uses Western 7 at the call site and in
    // DICT; no Eastern-digit DICT key may shadow it as a dead entry.
    expect(html).toContain('عملية معلّقة انتهت مهلتها (7 أيام)');
    expect(html).not.toContain('(٧ أيام)');
  });

  it('has no Fusha future / يمكنك / لديك / تعذّر / فقط in code regions', () => {
    const banned: Array<[string, RegExp]> = [
      ['سيتم', /سيتم/],
      ['سوف', /سوف/],
      ['ستظهر', /ستظهر/],
      ['سيظهر', /سيظهر/],
      ['سيُحذف', /سيُحذف/],
      ['سيرفض', /سيرفض/],
      ['يمكنك', /يمكنك/],
      ['لا يمكن', /لا يمكن/],
      ['يستطيع', /يستطيع/],
      // Standalone word only: «جلديه» (dermatology, doctor-specialty
      // search list) contains the substring but is not the Fusha word.
      ['لديك', /(?<![\u0600-\u06FF])لديك(?![\u0600-\u06FF])/],
      ['لديه', /(?<![\u0600-\u06FF])لديه(?![\u0600-\u06FF])/],
      ['تعذّر', /تعذّر/],
      ['فقط', /فقط/],
      ['فورًا', /فورًا/],
      ['أولًا', /أولًا/],
      ['نهائيًا', /نهائيًا/],
      ['حاليًا', /حاليًا/],
      ['مؤقتًا', /مؤقتًا/],
      ['تلقائيًا', /تلقائيًا/],
      ['لاحقًا', /لاحقًا/],
      ['مباشرة (adverb)', /(?<!ال)(?<!لل)مباشرة/],
      ['نقدًا', /نقدًا/],
      ['النقدي', /النقدي/],
      ['مسبقًا', /مسبقًا/],
      ['يدويًا', /يدويًا/],
      ['فعليًا', /فعليًا/],
      ['جارٍ', /جارٍ/],
      ['مجددًا', /مجددًا/],
      ['محليًا', /محليًا/],
      ['لم يعد', /لم يعد /],
      ['أصبح', /أصبح/],
      ['حذف نهائي', /حذف نهائي/],
      // Standalone حذف only: Egyptian conjugations (اتحذف، بيحذف،
      // تحذفها، نحذف) are dialect, not the Fusha bare noun. The old
      // lookbehinds flagged every conjugation as a false positive
      // while the real standalone uses hid behind the first hit.
      ['bare حذف', /(?<![\u0600-\u06FF])حذف(?![\u0600-\u06FF])/],
      ['bare ثم', / ثم /],
      ['bare imperative تأكد من', /(^|[\s'"(])تأكد من/],
    ];
    for (const [name, re] of banned) {
      // Match-null instead of not.toMatch(code): a failure must print
      // only the offending match, not dump the whole ~3.7MB frontend
      // into the CI log (19MB log + write EINVAL on CircleCI job 564).
      expect({ name, hit: code.match(re)?.[0] ?? null }).toEqual({
        name,
        hit: null,
      });
    }
  });

  it('has no past-passive أُ/سُ forms in code regions', () => {
    for (const form of ['أُرسل', 'أُضيف', 'أُنشئ', 'أُلغي', 'أُعيد', 'سُجّل']) {
      expect(code).not.toContain(form);
    }
  });

  it('isolates LTR tokens: ltr()/isolateLtr() exist and sinks use them', () => {
    expect(html).toContain('function ltr(x)');
    expect(html).toContain('function isolateLtr(text)');
    // ADV6 P2-5 + toast i18n: esc strips bidi, isolation re-applied
    // after escaping the TRANSLATED toast text (dnToastText), on
    // every toast/banner sink — never the raw untranslated msg.
    expect(
      (html.match(/isolateLtr\(esc\(dnToastText\(msg\)\)\)/g) || []).length,
    ).toBeGreaterThanOrEqual(4);
    expect(html).not.toContain('isolateLtr(esc(msg))');
    expect(html).toContain('text: isolateLtr(text)');
    // The confirm-button order numbers and receipt numbers render via ltr().
    expect(html).toContain('ltr(bk.no');
    expect(html).toContain('ltr(o.no');
    expect(html).toContain('ltr(pay.txn)');
    // The wipe-confirm keyword must stay byte-identical (code compares
    // the typed value against it).
    expect(html).toContain("=== 'احذف'");
  });
});
