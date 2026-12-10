// تقريب المال العشري الموحّد (R2-D102، 2026-12-10).
//
// السياسة الموثقة لكل الأسطح (API / SQL / CSV / كشوف / واجهة):
//  - كل مبلغ وكل عمولة سطر تُقرَّب لقرشين (جنيهين عشريين) بقاعدة
//    «النصف لأعلى بعيدًا عن الصفر» — نفس ROUND(numeric, 2) في
//    PostgreSQL حرفيًا، فلا يختلف قرش بين سطح وسطح.
//  - العمولة تُقرَّب لكل طلب/حجز على حدة ثم تُجمع المقرَّبة، لا
//    تُجمع الخام ثم تُقرَّب مرة واحدة (طلبان 10.05 عند 10% =
//    1.01 + 1.01 = 2.02 في كل سطح، لا 2.01).
//  - مثال التثبيت: 10.05 × 10% = 1.005 عشريًا → 1.01 دائمًا.
//
// لماذا لا Math.round(n * 100) / 100؟ لأن 10.05 * 10 / 100 في
// float هو 1.0049999999999999 فينزل لـ 1.00، بينما SQL العشري
// يعطي 1.01 (عيب R2-D102). هنا نقرأ التمثيل العشري الأقصر
// للرقم (String(n) — وهو ما كتبه الإنسان/القاعدة أصلًا: 1.005)
// ونقرّبه بأرقام صحيحة (BigInt) بلا أي float في الطريق.
//
// ملف نقي بلا أي استيراد — تستورده finance-buckets وrefund-rules
// وبقية حسابات المال حتى لا توجد نسخة ثانية من القاعدة.

/** قرّب مبلغًا لقرشين: النصف لأعلى بعيدًا عن الصفر (= PG ROUND). */
export function round2(n: number): number {
  const v = Number(n) || 0;
  if (!Number.isFinite(v) || v === 0) return 0;
  const sign = v < 0 ? -1 : 1;
  // التمثيل العشري الأقصر: "1.005" / "100.5" / "1e-7" / "1.23e+21".
  const s = String(Math.abs(v));
  const [mantissa, expPart] = s.split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dot = mantissa.indexOf('.');
  const intPart = dot === -1 ? mantissa : mantissa.slice(0, dot);
  const fracPart = dot === -1 ? '' : mantissa.slice(dot + 1);
  // القيمة = digits × 10^(exp - fracPart.length). القروش =
  // القيمة × 100، فالأس الفعّال للقروش:
  const digits = BigInt(intPart + fracPart || '0');
  const scale = exp - fracPart.length + 2;
  let cents: bigint;
  if (scale >= 0) {
    cents = digits * 10n ** BigInt(scale);
  } else {
    const divisor = 10n ** BigInt(-scale);
    const q = digits / divisor;
    const r = digits % divisor;
    // النصف فأكثر يصعد (بعيدًا عن الصفر — الإشارة خارج الحساب).
    cents = r * 2n >= divisor ? q + 1n : q;
  }
  return cents === 0n ? 0 : sign * (Number(cents) / 100);
}

/** فكّ رقم عشري لأرقام صحيحة: القيمة = digits × 10^-scale. */
function decimalParts(v: number): { sign: number; digits: bigint; scale: number } {
  const s = String(Math.abs(v));
  const [mantissa, expPart] = s.split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dot = mantissa.indexOf('.');
  const intPart = dot === -1 ? mantissa : mantissa.slice(0, dot);
  const fracPart = dot === -1 ? '' : mantissa.slice(dot + 1);
  return {
    sign: v < 0 ? -1 : 1,
    digits: BigInt(intPart + fracPart || '0'),
    scale: fracPart.length - exp,
  };
}

/** عمولة سطر واحد: المحصّل الصافي × النسبة% مقرَّبة للقرش —
 *  الصيغة الوحيدة للعمولة في كل سطح (نفس ROUND في SQL).
 *  الضرب عشري exact بأرقام صحيحة: لا float في الطريق أصلًا،
 *  فـ 10.05 × 10% = 1.005 → 1.01 كما في PostgreSQL. */
export function commissionOf(collected: number, ratePercent: number): number {
  const base = round2(collected);
  const rate = Number(ratePercent) || 0;
  if (base === 0 || rate === 0 || !Number.isFinite(rate)) return 0;
  const b = decimalParts(base); // scale = 2 دائمًا بعد round2
  const r = decimalParts(rate);
  // العمولة بالقروش = base × rate / 100 × 100 = base × rate
  // = b.digits × r.digits × 10^-(b.scale + r.scale).
  const num = b.digits * r.digits;
  const scale = b.scale + r.scale;
  let cents: bigint;
  if (scale <= 0) {
    cents = num * 10n ** BigInt(-scale);
  } else {
    const divisor = 10n ** BigInt(scale);
    const q = num / divisor;
    const rem = num % divisor;
    cents = rem * 2n >= divisor ? q + 1n : q;
  }
  return cents === 0n ? 0 : b.sign * r.sign * (Number(cents) / 100);
}
