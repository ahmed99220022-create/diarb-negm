// الاستضافة والرصيد — دوال نقية (بلا Nest وبلا DB)، حتى تغطيها وحدة
// الاختبارات مثل role-permissions.ts (الوحدة لا تستورد typeorm).
//
// مصدرا الأرقام:
//  1) Railway GraphQL API (backboard.railway.com/graphql/v2) لما يكون
//     RAILWAY_API_TOKEN متظبطًا — قراءة حيّة للاستهلاك الفعلي.
//  2) تقدير من عدّادات الباكند نفسه (طلبات + وقت تشغيل) لما مفيش توكن —
//     ومكتوب عليه بوضوح في الواجهة إنه تقدير مش رقم Railway.
//
// أسعار Railway المعلنة (2026): معالج 20 دولار لكل vCPU شهريًا، ذاكرة
// 10 دولار للجيجا شهريًا، بيانات خارجة 0.05 دولار للجيجا، والشهر
// 43,200 دقيقة. وحدات قياس الاستخدام في الـ API: CPU_USAGE دقائق
// vCPU، وMEMORY_USAGE_GB دقائق جيجا، وNETWORK_TX_GB جيجا خارجة،
// وDISK_USAGE_GB دقائق جيجا.

import { isLocalDevEnv } from '../prod-env';

/** الرصيد المجاني الشهري لحساب ديرب نجم على Railway (دولار). */
export const HOSTING_CREDIT_LIMIT_USD = 5;
/** دقائق الشهر التي يحسب عليها Railway (30 يومًا). */
export const HOSTING_MONTH_MINUTES = 43200;
/** تكلفة شهر كامل والخدمة صاحية طول الوقت بحجمها الحالي (0.4 جيجا
 *  ذاكرة ≈ 4 دولار + معالج ≈ 1 دولار) — سقف التقدير الشهري. */
export const HOSTING_FULL_MONTH_ESTIMATE_USD = 5;
/** Railway ينام بعد 5–10 دقائق بلا استخدام في الخطة المجانية — كل
 *  طلب يبقي الخدمة صاحية ~10 دقائق بعده (نموذج التقدير). */
export const HOSTING_AWAKE_MINUTES_PER_REQUEST = 10;
/** رابط صفحة الفوترة في Railway — الدفع نفسه يتم هناك، برّه التطبيق. */
export const RAILWAY_BILLING_URL = 'https://railway.com/account/billing';

/** مزودو الاستضافة الذين تعرفهم اللوحة + ملاحظات باقتهم المجانية. */
export const HOSTING_PROVIDERS: ReadonlyArray<{
  id: string; name: string; freeNoteAr: string;
}> = [
  {
    id: 'railway',
    name: 'Railway',
    freeNoteAr: 'رصيد 5 دولار شهريًا — الخدمة تنام بعد 5–10 دقائق بلا استخدام، وتتوقف عند انتهاء الرصيد حتى الشهر التالي.',
  },
  {
    id: 'render',
    name: 'Render',
    freeNoteAr: '750 ساعة شهريًا — الخدمة تنام بعد 15 دقيقة بلا استخدام وتستيقظ في نحو دقيقة؛ باندويث مجاني 5 جيجا شهريًا.',
  },
  {
    id: 'zeabur',
    name: 'Zeabur',
    freeNoteAr: 'رصيد 5 دولار شهريًا مثل Railway — بلا بطاقة.',
  },
];

/** هل هذا المزود معروف للوحة؟ */
export function isKnownHostingProvider(id: unknown): id is string {
  return typeof id === 'string'
    && HOSTING_PROVIDERS.some((p) => p.id === id);
}

// ---------------------------------------------------------------------------
// عدّاد الطلبات (في الذاكرة — يُصفَّر مع كل إقلاع للعملية، مثل نوم
// Railway نفسه بعد الخمول؛ التقدير إذن حدّ أدنى منذ آخر إقلاع، والقراءة
// الحيّة من Railway هي الحقيقة حين يتوفر التوكن).
// ---------------------------------------------------------------------------
let hostingRequestCount = 0;
const hostingBootAt = new Date();

/** تُستدعى من الـ interceptor مع كل طلب HTTP يصل الباكند. */
export function bumpHostingRequests(): void {
  hostingRequestCount += 1;
}

/** لقطة العدّادات الحالية (للاختبارات وإعادة الضبط). */
export function hostingMetricsSnapshot(): { requestCount: number; bootAt: Date } {
  return { requestCount: hostingRequestCount, bootAt: hostingBootAt };
}

/** إعادة ضبط العدّاد (الاختبارات فقط). */
export function resetHostingMetricsForTests(): void {
  hostingRequestCount = 0;
}

export interface HostingEstimate {
  /** الدولار المقدّر استهلاكه منذ أول الشهر. */
  usedUsd: number;
  /** الدولار المتبقي من الرصيد. */
  remainingUsd: number;
  /** نسبة الاستهلاك من الرصيد (0–100). */
  percentUsed: number;
  /** معدل الحرق اليومي المقدّر (دولار/يوم). */
  dailyBurnUsd: number;
  /** تاريخ انتهاء الرصيد المتوقع (ISO) أو null إن كان المعدل صفرًا. */
  projectedExhaustionDate: string | null;
  /** دقائق الصحو المقدّرة منذ أول الشهر. */
  awakeMinutes: number;
}

/**
 * تقدير الاستهلاك منذ أول الشهر من عدّادات الباكند:
 * دقائق الصحو ≈ min(دقائق انقضت، طلبات × 10)، والتكلفة =
 * (دقائق الصحو / 43,200) × 5 دولار (تكلفة شهر صاحٍ بالكامل).
 * أول الشهر بتوقيت UTC (دورة فوترة Railway شهرية تقويمية).
 */
export function estimateHostingUsage(
  now: Date,
  requestCount: number,
): HostingEstimate {
  const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const elapsedMinutes = Math.max(0, (now.getTime() - periodStart.getTime()) / 60000);
  const elapsedDays = elapsedMinutes / 1440;
  const awakeMinutes = Math.min(
    elapsedMinutes,
    Math.max(0, requestCount) * HOSTING_AWAKE_MINUTES_PER_REQUEST,
  );
  const usedUsd = Math.round(
    (awakeMinutes / HOSTING_MONTH_MINUTES) * HOSTING_FULL_MONTH_ESTIMATE_USD * 100,
  ) / 100;
  const remainingUsd = Math.max(
    0,
    Math.round((HOSTING_CREDIT_LIMIT_USD - usedUsd) * 100) / 100,
  );
  const percentUsed = Math.min(
    100,
    Math.round((usedUsd / HOSTING_CREDIT_LIMIT_USD) * 1000) / 10,
  );
  // معدل الحرق: الاستهلاك مقسومًا على الأيام المنقضية (يوم واحد على
  // الأقل، حتى لا ينفجر المعدل في أول ساعات الشهر).
  const dailyBurnUsd = Math.round(
    (usedUsd / Math.max(elapsedDays, 1)) * 100,
  ) / 100;
  let projectedExhaustionDate: string | null = null;
  if (dailyBurnUsd > 0 && remainingUsd > 0) {
    const daysLeft = remainingUsd / dailyBurnUsd;
    projectedExhaustionDate = new Date(
      now.getTime() + daysLeft * 86400000,
    ).toISOString().slice(0, 10);
  }
  return {
    usedUsd, remainingUsd, percentUsed, dailyBurnUsd,
    projectedExhaustionDate, awakeMinutes: Math.round(awakeMinutes),
  };
}

// ---------------------------------------------------------------------------
// تحويل رد Railway GraphQL إلى دولار. الـ API يعيد 200 حتى عند الفشل —
// أي رد بلا قياسات مفهومة يعيد null فيتحول المتصل إلى التقدير.
// الأشكال المقبولة (دفاعيًا، لأن Railway لا تنشر مخططًا ثابتًا):
//   { measurements: [{ measurement: 'CPU_USAGE', value: n }, ...] }
//   { cpuUsage, memoryUsageGb, networkTxGb, diskUsageGb }
// ---------------------------------------------------------------------------
export function railwayUsageToUsd(input: unknown): {
  usedUsd: number;
  breakdownUsd: { cpu: number; memory: number; egress: number; disk: number };
} | null {
  if (typeof input !== 'object' || input === null) return null;
  const obj = input as Record<string, unknown>;
  let cpuMin = 0;
  let memGbMin = 0;
  let egressGb = 0;
  let diskGbMin = 0;
  let found = false;
  if (Array.isArray(obj.measurements)) {
    for (const m of obj.measurements as Record<string, unknown>[]) {
      if (typeof m !== 'object' || m === null) continue;
      const name = String((m as Record<string, unknown>).measurement ?? '');
      const value = Number((m as Record<string, unknown>).value);
      if (!Number.isFinite(value) || value < 0) continue;
      // قياس مجهول الاسم لا يُحتسب — رد بلا قياسات معروفة يعيد null
      // فيتحول المتصل إلى التقدير.
      if (name === 'CPU_USAGE') { cpuMin = value; found = true; }
      else if (name === 'MEMORY_USAGE_GB') { memGbMin = value; found = true; }
      else if (name === 'NETWORK_TX_GB') { egressGb = value; found = true; }
      else if (name === 'DISK_USAGE_GB') { diskGbMin = value; found = true; }
    }
  }
  const flat = (key: string): number | null => {
    const v = Number(obj[key]);
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const cpuFlat = flat('cpuUsage');
  const memFlat = flat('memoryUsageGb');
  const egrFlat = flat('networkTxGb');
  const diskFlat = flat('diskUsageGb');
  if (cpuFlat !== null) { cpuMin = cpuFlat; found = true; }
  if (memFlat !== null) { memGbMin = memFlat; found = true; }
  if (egrFlat !== null) { egressGb = egrFlat; found = true; }
  if (diskFlat !== null) { diskGbMin = diskFlat; found = true; }
  if (!found) return null;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const breakdownUsd = {
    cpu: round2((cpuMin * 20) / HOSTING_MONTH_MINUTES),
    memory: round2((memGbMin * 10) / HOSTING_MONTH_MINUTES),
    egress: round2(egressGb * 0.05),
    disk: round2((diskGbMin * 0.15) / HOSTING_MONTH_MINUTES),
  };
  const usedUsd = round2(
    breakdownUsd.cpu + breakdownUsd.memory + breakdownUsd.egress + breakdownUsd.disk,
  );
  return { usedUsd, breakdownUsd };
}

// ---------------------------------------------------------------------------
// التحقق من رابط الباكند الجديد (طلب تغيير المزود).
// ---------------------------------------------------------------------------
/** رابط HTTP(S) عام صالح؟ يرفض localhost/loopback إلا في وضع التطوير
 *  المحلي (LOCAL_DEV=true — الاختبارات فقط). */
export function isPrivateOrReservedIpLiteral(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return true;
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
      || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0) || a >= 224;
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1') return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateOrReservedIpLiteral(mapped[1]);
    // URL parsers normalise ::ffff:127.0.0.1 to ::ffff:7f00:1.
    const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16); const lo = parseInt(mappedHex[2], 16);
      return isPrivateOrReservedIpLiteral(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const first = h.split(':')[0];
    const n = first ? parseInt(first, 16) : 0;
    return (n >= 0xfc00 && n <= 0xfdff) || (n >= 0xfe80 && n <= 0xfebf)
      || (n >= 0xff00) || n === 0x2001 && h.startsWith('2001:db8');
  }
  // Decimal/octal/hex single-number IP forms (2130706433 = 127.0.0.1).
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/.test(h)) return true;
  return false;
}
export function normalizeBackendBaseUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim().replace(/\/+$/, '');
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal');
  if (loopback && !(isLocalDevEnv() && process.env.LOCAL_DEV === 'true')) return null;
  // Ultimate-security (SSRF): the health check fetches this URL
  // server-side. Private/reserved IP literals (cloud metadata
  // 169.254.169.254, RFC1918, loopback, CGNAT, documentation,
  // multicast, IPv6 ULA/link-local/loopback and v4-mapped forms)
  // must never be probed, whatever scheme/port was supplied.
  // NOTE: a public hostname resolving to a private address (DNS
  // rebinding) is not caught here — see audit report residual.
  if (isPrivateOrReservedIpLiteral(host) && !(isLocalDevEnv() && process.env.LOCAL_DEV === 'true')) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  if (u.search || u.hash) return null;
  return `${u.protocol}//${u.host}`;
}

/** رابط فحص الصحة لرابط باكند موحّد. */
export function healthCheckUrl(normalizedBaseUrl: string): string {
  return `${normalizedBaseUrl}/health`;
}
