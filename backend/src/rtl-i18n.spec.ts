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
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length));
  return noBlock
    .split('\n')
    .map((l) => {
      const idx = l.indexOf('//');
      if (idx > 0 && (l.slice(0, idx).match(/'/g) || []).length % 2 === 0 && (l.slice(0, idx).match(/"/g) || []).length % 2 === 0) {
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
    expect(isolateLtrAr('اتصل على 01091463109')).toContain(`${LRI}01091463109${PDI}`);
    expect(isolateLtrAr('اتصل على 0109 146 3109')).toContain(`${LRI}0109 146 3109${PDI}`);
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
    expect(html).toContain('input[type="date"],input[type="time"]{direction:ltr}');
    expect(html).toContain('input[type="tel"],input[type="email"],input[type="url"]{direction:ltr}');
  });

  it('uses Western digits + one platform clock (+03) for every displayed date/time', () => {
    // No bare 'ar-EG' locale in a toLocale* call (Arabic-Indic digits +
    // device timezone).
    expect(code).not.toMatch(/toLocale\w*\([^)]*'ar-EG'/);
    // Part-B (بند 6): the clock is a single fixed +03 offset, not
    // Africa/Cairo (which is +02 in winter). Every displayed time
    // goes through w3FmtCairo / w3FmtCairoDate / w3FmtCairoTime, and
    // the few remaining Arabic-locale toLocale* calls format the
    // +03-shifted date with timeZone:'UTC' — never Africa/Cairo and
    // never the device zone.
    expect(html).toContain('var W3_PLATFORM_TZ_OFFSET_MS = 3 * 3600 * 1000;');
    expect((code.match(/w3FmtCairo\(/g) || []).length).toBeGreaterThanOrEqual(30);
    expect((code.match(/w3FmtCairoDate\(/g) || []).length).toBeGreaterThanOrEqual(10);
    expect((code.match(/w3FmtCairoTime\(/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(code).not.toMatch(/toLocale\w*\([^)]*timeZone:'Africa\/Cairo'/);
    expect(html).toContain('function dateISO(');
    expect(html).toContain('function cairoToday(');
  });

  it('has no Eastern-Arabic digits in user-facing text', () => {
    // The only Eastern-digit lines left are the digit normalizers
    // (map + /[٠-٩]/ replacers), never a displayed string.
    const lines = code.split('\n');
    const hits = lines.filter((l) => /[١٢٣٤٥٦٧٨٩٠]/.test(l));
    expect(hits.length).toBe(3);
    for (const h of hits) {
      expect(h).toMatch(/replace|\bmap\b/);
    }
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
      ['لديك', /لديك/],
      ['لديه', /لديه/],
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
      ['bare حذف', /(?<![الُا])حذف/],
      ['bare ثم', / ثم /],
      ['bare imperative تأكد من', /(^|[\s'"(])تأكد من/],
    ];
    for (const [name, re] of banned) {
      expect(code).not.toMatch(re);
      void name;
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
    expect(html).toContain('esc(isolateLtr(msg))');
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
