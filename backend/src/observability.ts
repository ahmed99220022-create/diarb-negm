// Ultimate-infra + Phase6 Team D: free observability foundations,
// zero new dependencies, NO paid monitoring, NO external exporter.
//
// Before this, a live 500 left only `[http-500] METHOD url` + stack in
// Railway logs (kept days only on the free plan), with no way to tie a
// user's complaint to a log line, no slow-request trace, and no counters
// an uptime probe could read. This module adds, in-process only:
//   - X-Request-Id on every response (honours a sane inbound id so a
//     client/proxy trace survives; otherwise a fresh UUID). The id is
//     also attached to the request for the exception filter's log line.
//   - One structured JSON log line for slow requests (>= SLOW_MS,
//     default 2000, env SLOW_REQUEST_MS) — method, path (no query: it
//     can carry tokens/codes), status, ms, requestId. Never bodies,
//     headers, IPs, or user ids.
//   - Counters since boot (requests, 5xx, slow, by status class) +
//     uptime/memory snapshot, exposed via /health for free monitors.
// Counters reset on deploy/restart by design — they answer "is this
// instance healthy right now", not billing/history questions.
//
// Phase6 Team D foundations (all OFF by default, local/synthetic
// tested only — see docs/observability-phase6.md):
//   - redactForLog()/redactLogString(): one redaction choke point for
//     structured logs and error stacks (secrets, URL credentials,
//     Bearer/JWT, emails, EG mobiles). Wired into the slow-request
//     line and the [http-500] stack, which previously logged raw.
//   - Latency histogram (fixed buckets, no per-route labels — route
//     labels would explode cardinality and leak ids in paths).
//   - Gauge registry: DB pool / SSE / queue / backup providers are
//     registered in main.ts; a throwing/slow provider yields null,
//     never breaks a request or the metrics scrape.
//   - W3C traceparent hook, ONLY when OBSERVABILITY_TRACING_ENABLED
//     is on: parse/propagate ids, no exporter, no network call.
//   - Prometheus text rendering + access check for GET /metrics,
//     ONLY when OBSERVABILITY_METRICS_ENABLED is on AND a >=32-char
//     OBSERVABILITY_METRICS_TOKEN is presented (fail closed: flag on
//     without a strong token = endpoint stays 404).
// Nothing here phones home, samples users, or stores PII.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';

/** Bounded parse: Infinity/huge used to disable slow-request
 *  logging silently; NaN/negative fell through inconsistently.
 *  Valid range 100ms..60s, anything else = the 2000ms default.
 *  No external exporter exists (no OTEL/Sentry/metrics flag):
 *  counters are per-instance and reset on restart by design. */
export function parseSlowRequestMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 2000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 100 || n > 60_000) return 2000;
  return Math.floor(n);
}
export const SLOW_REQUEST_MS = parseSlowRequestMs(process.env.SLOW_REQUEST_MS);

/** Same flag grammar as scale-config: only explicit truthy = on. */
export function observabilityFlag(
  env: Record<string, string | undefined>,
  name: string,
): boolean {
  return ['true', '1', 'yes', 'on'].includes(
    (env[name] ?? '').trim().toLowerCase(),
  );
}

// ---------------------------------------------------------------------------
// Redaction — the single choke point before anything reaches a log sink.
// ---------------------------------------------------------------------------
const SENSITIVE_KEY =
  /(pass(word)?|secret|token|authorization|cookie|api[_-]?key|otp|pin|credential|database_url|connection[_-]?string|private[_-]?key|session|receipt|iban|card|cvv|email|phone|mobile|whatsapp|national[_-]?id|address|verification|otp[_-]?code|refresh|vapid|p256dh|endpoint|dn_refresh|supabase|delivery[_-]?code|location|gps|signature|instapay|wallet|bank)/i;
const MAX_LOG_STRING = 500;
const MAX_LOG_DEPTH = 4;
const MAX_LOG_KEYS = 32;

/** String(unknown) with explicit guards: primitives stringify as
 *  before, objects keep a custom toString (Error/Date/URL/Buffer/
 *  arrays) and plain objects render '[object Object]' (or their
 *  Symbol.toStringTag) — exactly what String() produced, without
 *  relying on Object's default stringification. */
function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol' ||
    typeof value === 'function'
  ) {
    return String(value);
  }
  const toString: unknown = (value as { toString?: unknown }).toString;
  if (
    typeof toString === 'function' &&
    toString !== Object.prototype.toString
  ) {
    const result: unknown = toString.call(value);
    return typeof result === 'string' ? result : stringifyUnknown(result);
  }
  const tag: unknown = (value as Record<symbol, unknown>)[Symbol.toStringTag];
  return typeof tag === 'string' ? `[object ${tag}]` : '[object Object]';
}

/** Scrub secrets/PII out of a free-text log string (error messages and
 *  stacks routinely embed connection strings, bearer tokens, signed
 *  URLs and user emails/phones). Bounded length, newline-safe. */
export function redactLogString(
  input: unknown,
  maxLength = MAX_LOG_STRING,
): string {
  // Privacy audit 2026-12-15: Arabic-Indic/Eastern digits bypassed
  // every \d shape below (phone/OTP/national-id in ٠١٠… form leaked
  // verbatim). Normalise to ASCII first — log diagnostics only.
  let s = stringifyUnknown(input)
    .replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, (c) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    // Parenthesised phone head «(0101) 234 5678» — unfold so the
    // mobile shape below can match the whole number.
    .replace(/\((01[0125]\d{1,2})\)\s*(?=\d)/g, '$1 ');
  s = s
    // Phase8-B L-1: this app's OWN credential shapes, bare (not only
    // as token=…/Bearer): opaque refresh token dnr.<session>.<secret>
    // is the highest-value session credential and must never survive
    // an error message/stack that embeds it.
    .replace(
      /\bdnr\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
      '[redacted-refresh]',
    )
    // dn_refresh cookie value in a raw Cookie/Set-Cookie header, a
    // key=value pair, or a JSON-ish "dn_refresh":"…" pair.
    .replace(
      /\bdn_refresh(["']?\s*[:=]\s*["']?)[^"';\s,}\]]+/gi,
      'dn_refresh$1[redacted]',
    )
    // Whole Cookie/Set-Cookie header value (every cookie in it, not
    // just the first pair) when a header string slips into a log.
    .replace(/\b(cookie|set-cookie)(\s*[:=]\s*)[^\r\n]+/gi, '$1$2[redacted]')
    // Supabase API keys (new sb_secret_/sb_publishable_ shapes and
    // the sbp_ personal-access-token shape); service-role JWTs are
    // caught by the JWT rule below.
    .replace(
      /\b(?:sb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}|sbp_[A-Za-z0-9_-]{16,})\b/g,
      '[redacted-token]',
    )
    // Web-push endpoint URLs are capability URLs: the path alone
    // authorises sending to that device. Keep the service host for
    // diagnosis, drop the capability path/query entirely.
    .replace(
      /(https?:\/\/(?:fcm\.googleapis\.com|android\.googleapis\.com|[A-Za-z0-9-]+\.push\.apple\.com|[A-Za-z0-9.-]+\.push\.services\.mozilla\.com|[A-Za-z0-9.-]+\.notify\.windows\.com))\/[^\s'")\]]+/gi,
      '$1/[redacted]',
    )
    // VAPID keys in key=value / JSON-ish form (a bare 43-char
    // base64url private key is indistinguishable from any id, so
    // the contextual form is the enforceable rule; structured logs
    // drop vapid* keys via SENSITIVE_KEY).
    .replace(
      /\b(vapid[_-]?(?:private|public)?[_-]?key|vapid_private|vapid_public)(["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]{8,}/gi,
      '$1$2[redacted]',
    )
    .replace(
      /\b(generatedPasswords|generated[_-]?passwords?)\b["']?\s*[:=]\s*(\{[^}]*\}|"[^"]*"|'[^']*'|[^\s,;'"}\]]+)/gi,
      '$1=[redacted]',
    )
    // scheme://user:pass@host (postgres/redis/https signed URLs)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s'"]+@/gi, '$1[redacted]@')
    // Authorization: Bearer/Basic <value>, bare Bearer <jwt-ish>
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    // JWT shape
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
      '[redacted-jwt]',
    )
    // key=value / key: value for sensitive keys (quoted or bare;
    // privacy audit 2026-12-15: JSON-quoted keys "password":"…"
    // in a stringified object bypassed this — optional quote now).
    // Compound keys (refresh_token, access_token, …) named explicitly:
    // \btoken\b never matches inside refresh_token.
    .replace(
      /\b(password|passwd|secret|refresh[_-]?token|access[_-]?token|id[_-]?token|token|api[_-]?key|otp|authorization|cookie|email|phone|mobile|iban|card(?:[_-]?number)?|cvv|p256dh|endpoint|instapay|wallet(?:[_-]?number)?|national[_-]?id|delivery[_-]?code|verification[_-]?code|address|lat|lng|latitude|longitude|location|signature|bank[_-]?account|account(?:[_-]?(?:number|name))?|payment[_-]?details?)\b["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;'"}\]]+)/gi,
      '$1=[redacted]',
    )
    // query-string secrets if a full URL slipped through
    .replace(
      /([?&](?:token|code|otp|key|secret|signature|sig)=)[^&\s'"]+/gi,
      '$1[redacted]',
    )
    // well-known secret-token shapes (provider keys in error text)
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
      '[redacted-token]',
    )
    // emails + Egyptian mobiles (01xxxxxxxxx, optional +20, spaced)
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      '[redacted-email]',
    )
    // InstaPay handle has no TLD dot — the email shape misses it.
    .replace(/[A-Za-z0-9._-]+@instapay\b/gi, '[redacted-instapay]')
    .replace(
      /(?:(?:\+20|0020)[\s.-]?1[0125](?:[\s.-]?\d){8}|\b01[0125](?:[\s.-]?\d){8})\b/g,
      '[redacted-phone]',
    )
    // other international phones (+<country><number>, 8-15 digits)
    .replace(/\+\d[\d\s.-]{7,16}\d\b/g, '[redacted-phone]')
    // IBAN (EG + generic) and payment-card numbers (grouped or
    // 15-19 contiguous digits — redacting a long id in a log is
    // harmless, leaking a card number is not)
    .replace(
      /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/gi,
      '[redacted-iban]',
    )
    .replace(/\b(?:\d{4}[\s-]){3}\d{4}\b|\b\d{15,19}\b/g, '[redacted-card]')
    // Bare 11-14 digit runs: national id (14), bank/wallet account
    // numbers — same rule push masking already applies (>=11).
    .replace(/\b\d{11,14}\b/g, '[redacted-number]')
    // verification/OTP codes in prose ("code is 123456", "رمز التحقق 1234")
    .replace(
      /\b(otp|verification code|code|pin)\b(\s*(?:is|:|=)?\s*)\d{4,8}\b/gi,
      '$1$2[redacted-code]',
    )
    .replace(
      /((?:الكود|كود(?:\s+(?:التسليم|الاستلام|التأكيد|التحقق|التفعيل))?|رمز(?:\s+(?:التحقق|التأكيد|التسليم|الاستلام))?)\s*(?:هو|:|=)?\s*)\d{4,8}\b/g,
      '$1[redacted-code]',
    );
  const cap = Math.min(Math.max(maxLength, 0), 8000);
  if (s.length > cap) s = `${s.slice(0, cap)}…[truncated]`;
  return s;
}

/** Deep-redact a structured log payload: sensitive keys dropped to
 *  '[redacted]', strings scrubbed, depth/keys bounded, cycles safe.
 *  Numbers/booleans/null pass through (counts are the point). */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  if (typeof value === 'string') return redactLogString(value);
  if (value instanceof Error) {
    // `msg`, not `message`: log-only shape, and the R4-D502 source
    // guard rightly flags raw `.message` assigned to a message field.
    return { name: value.name, msg: redactLogString(value.message) };
  }
  if (depth >= MAX_LOG_DEPTH) return '[truncated-depth]';
  if (Array.isArray(value)) {
    return value.slice(0, MAX_LOG_KEYS).map((v) => redactForLog(v, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(
      0,
      MAX_LOG_KEYS,
    )) {
      out[k] = SENSITIVE_KEY.test(k)
        ? '[redacted]'
        : redactForLog(v, depth + 1);
    }
    return out;
  }
  return redactLogString(value);
}

/** Audit-log details redaction (gap audit 2026-12-15) — the ONE
 *  recursive redactor for audit READ surfaces (GET /admin/audit-log,
 *  GET /finance/approvals). Unlike redactForLog it preserves the
 *  full shape (no key/depth truncation at log bounds): amounts,
 *  methods, order/receipt numbers and vendor ids survive for
 *  reconciliation, while secrets/tokens/passwords, phones/emails
 *  and payment details (bank account, wallets, InstaPay, card, IBAN)
 *  are masked at ANY depth, in arrays too, whatever the value type
 *  (a numeric phone/apiKey masks like a string). Free-text strings
 *  are scrubbed by redactLogString (embedded phone/email/JWT/card).
 *  Read-side on purpose: stored details keep idempotencyKey etc. for
 *  internal replay lookups, and legacy rows written before any
 *  write-side masking are covered too. Key matching is by camelCase
 *  segment so paymentMethod/paymentStatus/walletBalance survive
 *  while paymentDetails/wallets/walletNumber mask. */
const AUDIT_SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'bearer',
  'otp',
  'pin',
  'cvv',
  'iban',
  'instapay',
  'phone',
  'mobile',
  'whatsapp',
  'email',
  'address',
  'wallet',
  'wallets',
  'card',
  'session',
  // Batch gaps completeness: national-id parts, precise location,
  // and signed/capability URLs (proof/document/photo links in audit
  // details are bearer URLs — the audit list must not hand them out).
  'national',
  'latitude',
  'longitude',
  'lat',
  'lng',
  'coordinates',
  'url',
  'urls',
  // Privacy audit 2026-12-15: push capability endpoint/keys, precise
  // location object, and signature values in audit details.
  'endpoint',
  'p256dh',
  'vapid',
  'location',
  'gps',
  'signature',
]);
const AUDIT_SENSITIVE_JOINED: ReadonlySet<string> = new Set([
  'apikey',
  'privatekey',
  'cardnumber',
  'bankaccount',
  'accountnumber',
  'accountname',
  'walletnumber',
  'nationalid',
  'idempotencykey',
  'paymentdetails',
  'paymentdetail',
  'verificationcode',
  'accesstoken',
  'refreshtoken',
  'bankaccountnumber',
  'nationalidnumber',
  'accountholder',
  'holdername',
  'documentnumber',
  // Privacy audit 2026-12-15: delivery OTP + private photo fields
  // whose key carries no 'url' segment (signed/capability links).
  'deliverycode',
  'receiptphoto',
  'proofphoto',
  'documentphoto',
]);
function isAuditSensitiveKey(key: string): boolean {
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (segments.some((s) => AUDIT_SENSITIVE_SEGMENTS.has(s))) return true;
  return AUDIT_SENSITIVE_JOINED.has(segments.join(''));
}
/** Scrub a free-text audit display field (actorName/resourceName):
 *  names survive, embedded phone/email/secret shapes do not. */
export function redactAuditText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = redactLogString(stringifyUnknown(value), 500);
  return s === '' ? null : s;
}

export function redactAuditDetails(
  value: unknown,
  depth = 0,
  seen: Set<object> = new Set(),
): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  if (typeof value === 'string') return redactLogString(value, 8000);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (depth >= 8 || seen.has(value)) return '[redacted]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((v) => redactAuditDetails(v, depth + 1, seen));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] =
          isAuditSensitiveKey(k) &&
          v !== null &&
          v !== undefined &&
          v !== '' &&
          typeof v !== 'boolean'
            ? '[redacted]'
            : redactAuditDetails(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return redactLogString(value, 8000);
}

/** Path for logs: query stripped (codes/tokens) and id-like segments
 *  (UUID, long digits/hex) collapsed to :id so a log line never
 *  carries a user/order id and routes stay aggregatable. */
export function logSafePath(raw: unknown): string {
  const path = stringifyUnknown(raw).split('?')[0].split('#')[0];
  return path
    .split('/')
    .map((seg) =>
      /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(seg) ||
      /^\d{6,}$/.test(seg) ||
      /^[0-9a-f]{24,}$/i.test(seg)
        ? ':id'
        : seg,
    )
    .join('/')
    .slice(0, 200);
}

/** One structured JSON log line. Event names are a closed, sanitised
 *  vocabulary; fields pass redactForLog. Returns the line (tests). */
export function structuredLogLine(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown> = {},
): string {
  const safeEvent = /^[a-z][a-z0-9_.-]{0,63}$/.test(event)
    ? event
    : 'unknown_event';
  return JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event: safeEvent,
    ...(redactForLog(fields) as Record<string, unknown>),
  });
}
export function logStructured(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const line = structuredLogLine(level, event, fields);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------
// Counters + latency histogram (per-instance, reset on restart).
// ---------------------------------------------------------------------------
export const LATENCY_BUCKETS_MS = [
  10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000,
] as const;

const startedAt = Date.now();
const counters = {
  requests: 0,
  errors5xx: 0,
  slow: 0,
  byClass: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 },
  latencyBuckets: new Array(LATENCY_BUCKETS_MS.length + 1).fill(0) as number[],
  latencySumMs: 0,
  latencyMaxMs: 0,
};

export function recordLatencyForTest(ms: number): void {
  recordLatency(ms);
}
function recordLatency(ms: number): void {
  const v = Math.max(0, Math.floor(ms));
  counters.latencySumMs += v;
  if (v > counters.latencyMaxMs) counters.latencyMaxMs = v;
  const idx = LATENCY_BUCKETS_MS.findIndex((b) => v <= b);
  counters.latencyBuckets[idx === -1 ? LATENCY_BUCKETS_MS.length : idx] += 1;
}

/** Approximate percentile from bucket counts (upper bound of the
 *  bucket the percentile lands in; null when no samples). Honest
 *  bucket-resolution estimate, not a stored sample quantile. */
export function latencyPercentile(p: number): number | null {
  const total = counters.latencyBuckets.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const target = Math.max(1, Math.ceil((p / 100) * total));
  let seen = 0;
  for (let i = 0; i < counters.latencyBuckets.length; i++) {
    seen += counters.latencyBuckets[i];
    if (seen >= target) {
      return i < LATENCY_BUCKETS_MS.length
        ? LATENCY_BUCKETS_MS[i]
        : counters.latencyMaxMs;
    }
  }
  return counters.latencyMaxMs;
}

/** Inbound ids are echoed into logs/headers — accept only a tight,
 *  bounded charset so a caller cannot inject log lines or bloat. */
export function saneRequestId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return /^[A-Za-z0-9._-]{8,64}$/.test(id) ? id : null;
}

// ---------------------------------------------------------------------------
// Tracing hook (OFF by default): W3C traceparent parse/propagate only.
// No exporter, no sampling decision leaves the process, ids are random
// and carry no user information.
// ---------------------------------------------------------------------------
export interface TraceContext {
  traceId: string;
  spanId: string;
  sampled: boolean;
}

/** Strict W3C traceparent: version-traceid-spanid-flags, lowercase
 *  hex, non-zero ids. Anything else = null (never echoed raw). */
export function parseTraceparent(raw: unknown): TraceContext | null {
  if (typeof raw !== 'string') return null;
  const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(
    raw.trim(),
  );
  if (!m || m[1] === 'ff') return null;
  if (/^0+$/.test(m[2]) || /^0+$/.test(m[3])) return null;
  return {
    traceId: m[2],
    spanId: m[3],
    sampled: (parseInt(m[4], 16) & 1) === 1,
  };
}
export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.sampled ? '01' : '00'}`;
}
function newSpanId(): string {
  let id = randomBytes(8).toString('hex');
  if (/^0+$/.test(id)) id = '0000000000000001';
  return id;
}
export function tracingEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return observabilityFlag(env, 'OBSERVABILITY_TRACING_ENABLED');
}

// ---------------------------------------------------------------------------
// Gauge registry: subsystem providers (DB pool, SSE, queue, backup).
// Values are finite numbers only; names are a sanitised vocabulary;
// a provider that throws/hangs yields null for its gauges.
// ---------------------------------------------------------------------------
export type GaugeValues = Record<string, number | null>;
export type GaugeProvider = () => GaugeValues | Promise<GaugeValues>;
const gaugeProviders = new Map<string, GaugeProvider>();
const GAUGE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

export function registerGaugeProvider(
  name: string,
  provider: GaugeProvider,
): void {
  if (!GAUGE_NAME.test(name)) return;
  gaugeProviders.set(name, provider);
}
export function clearGaugeProvidersForTest(): void {
  gaugeProviders.clear();
}

export async function collectGauges(
  timeoutMs = 500,
): Promise<Record<string, GaugeValues>> {
  const out: Record<string, GaugeValues> = {};
  await Promise.all(
    [...gaugeProviders.entries()].map(async ([name, provider]) => {
      try {
        const values = await Promise.race([
          Promise.resolve().then(provider),
          new Promise<never>((_, reject) => {
            const t = setTimeout(
              () => reject(new Error('gauge timeout')),
              timeoutMs,
            );
            t.unref?.();
          }),
        ]);
        const clean: GaugeValues = {};
        for (const [k, v] of Object.entries(values ?? {})) {
          if (GAUGE_NAME.test(k)) {
            clean[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
          }
        }
        out[name] = clean;
      } catch {
        out[name] = {};
      }
    }),
  );
  return out;
}

export function observabilitySnapshot() {
  const mem = process.memoryUsage();
  return {
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    requests: counters.requests,
    errors5xx: counters.errors5xx,
    errorRate5xx: counters.requests
      ? Math.round((counters.errors5xx / counters.requests) * 10_000) / 10_000
      : 0,
    slowRequests: counters.slow,
    byClass: { ...counters.byClass },
    latency: {
      count: counters.latencyBuckets.reduce((a, b) => a + b, 0),
      sumMs: counters.latencySumMs,
      maxMs: counters.latencyMaxMs,
      p50Ms: latencyPercentile(50),
      p95Ms: latencyPercentile(95),
      p99Ms: latencyPercentile(99),
      bucketsMs: [...LATENCY_BUCKETS_MS],
      bucketCounts: [...counters.latencyBuckets],
    },
    memoryRssMb: Math.round(mem.rss / 1024 / 1024),
    memoryHeapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
  };
}

/** Test hook: counters are module state. */
export function resetObservabilityForTest() {
  counters.requests = 0;
  counters.errors5xx = 0;
  counters.slow = 0;
  counters.byClass = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
  counters.latencyBuckets = Array.from(
    { length: LATENCY_BUCKETS_MS.length + 1 },
    () => 0,
  );
  counters.latencySumMs = 0;
  counters.latencyMaxMs = 0;
}

// ---------------------------------------------------------------------------
// Prometheus exposition (rendered only behind the gated /metrics).
// Metric names here are the contract infra/observability/alerts.yml
// and dashboard.json reference — keep them in sync.
// ---------------------------------------------------------------------------
export function renderPrometheusMetrics(
  snap: ReturnType<typeof observabilitySnapshot>,
  gauges: Record<string, GaugeValues> = {},
): string {
  const lines: string[] = [];
  const metric = (
    name: string,
    type: string,
    help: string,
    samples: string[],
  ) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
  };
  metric(
    'diarb_http_requests_total',
    'counter',
    'HTTP requests since boot by status class',
    Object.entries(snap.byClass).map(
      ([cls, n]) => `diarb_http_requests_total{class="${cls}"} ${n}`,
    ),
  );
  metric(
    'diarb_http_errors_5xx_total',
    'counter',
    'HTTP 5xx responses since boot',
    [`diarb_http_errors_5xx_total ${snap.errors5xx}`],
  );
  metric(
    'diarb_http_slow_requests_total',
    'counter',
    'Requests at/over SLOW_REQUEST_MS since boot',
    [`diarb_http_slow_requests_total ${snap.slowRequests}`],
  );
  const bucketSamples: string[] = [];
  let cumulative = 0;
  snap.latency.bucketsMs.forEach((bound, i) => {
    cumulative += snap.latency.bucketCounts[i];
    bucketSamples.push(
      `diarb_http_request_duration_ms_bucket{le="${bound}"} ${cumulative}`,
    );
  });
  cumulative += snap.latency.bucketCounts[snap.latency.bucketCounts.length - 1];
  bucketSamples.push(
    `diarb_http_request_duration_ms_bucket{le="+Inf"} ${cumulative}`,
  );
  bucketSamples.push(
    `diarb_http_request_duration_ms_sum ${snap.latency.sumMs}`,
  );
  bucketSamples.push(
    `diarb_http_request_duration_ms_count ${snap.latency.count}`,
  );
  metric(
    'diarb_http_request_duration_ms',
    'histogram',
    'HTTP request latency ms since boot',
    bucketSamples,
  );
  metric('diarb_process_uptime_seconds', 'gauge', 'Process uptime seconds', [
    `diarb_process_uptime_seconds ${snap.uptimeSec}`,
  ]);
  metric('diarb_process_memory_rss_mb', 'gauge', 'Process RSS memory MB', [
    `diarb_process_memory_rss_mb ${snap.memoryRssMb}`,
  ]);
  for (const [group, values] of Object.entries(gauges)) {
    for (const [key, v] of Object.entries(values)) {
      if (v === null) continue; // unmeasured != zero; omit, never fake
      const name = `diarb_${group}_${key}`;
      lines.push(`# TYPE ${name} gauge`, `${name} ${v}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** /metrics access: OFF unless the flag is on AND a strong token is
 *  configured AND presented. Fail closed in every other case so the
 *  endpoint is indistinguishable from absent (404 at the route). */
export function metricsAccessAllowed(
  env: Record<string, string | undefined>,
  presentedToken: unknown,
): boolean {
  if (!observabilityFlag(env, 'OBSERVABILITY_METRICS_ENABLED')) return false;
  const configured = (env.OBSERVABILITY_METRICS_TOKEN ?? '').trim();
  if (configured.length < 32) return false;
  if (typeof presentedToken !== 'string' || !presentedToken) return false;
  const a = createHash('sha256').update(configured).digest();
  const b = createHash('sha256').update(presentedToken).digest();
  return timingSafeEqual(a, b);
}

/** Structural slice of Express req/res this middleware touches —
 *  explicit types instead of `any`, same runtime objects. */
interface ObservabilityRequest {
  headers?: Record<string, string | string[] | undefined>;
  method?: string;
  path?: string;
  url?: string;
  requestId?: string;
  traceContext?: TraceContext;
}
interface ObservabilityResponse {
  statusCode?: number;
  setHeader?(name: string, value: string): unknown;
  once?(event: string, listener: () => void): unknown;
}

export function observabilityMiddleware() {
  return (
    req: ObservabilityRequest,
    res: ObservabilityResponse,
    next: () => void,
  ) => {
    const requestId =
      saneRequestId(req.headers?.['x-request-id']) ?? randomUUID();
    req.requestId = requestId;
    res.setHeader?.('X-Request-Id', requestId);
    // Tracing hook: only when explicitly enabled (default OFF =
    // byte-identical headers to before). Inbound traceparent is
    // parsed strictly; a fresh span id is minted per request.
    if (tracingEnabled()) {
      const inbound = parseTraceparent(req.headers?.traceparent);
      const ctx: TraceContext = inbound
        ? {
            traceId: inbound.traceId,
            spanId: newSpanId(),
            sampled: inbound.sampled,
          }
        : {
            traceId: randomBytes(16)
              .toString('hex')
              .replace(/^0{32}$/, '00000000000000000000000000000001'),
            spanId: newSpanId(),
            sampled: false,
          };
      req.traceContext = ctx;
      res.setHeader?.('traceparent', formatTraceparent(ctx));
    }
    const t0 = Date.now();
    let counted = false;
    const finish = () => {
      if (counted) return;
      counted = true;
      const ms = Date.now() - t0;
      const status = Number(res.statusCode ?? 0);
      counters.requests += 1;
      recordLatency(ms);
      const cls =
        status >= 200 && status < 300
          ? '2xx'
          : status >= 300 && status < 400
            ? '3xx'
            : status >= 400 && status < 500
              ? '4xx'
              : status >= 500 && status < 600
                ? '5xx'
                : 'other';
      counters.byClass[cls] += 1;
      if (status >= 500) counters.errors5xx += 1;
      if (ms >= SLOW_REQUEST_MS) {
        counters.slow += 1;
        // Path only, never the query string (may carry codes/tokens);
        // id-like segments collapsed (logSafePath).
        console.warn(
          '[slow-request]',
          structuredLogLine('warn', 'http.slow_request', {
            requestId,
            ...(req.traceContext ? { traceId: req.traceContext.traceId } : {}),
            method: req.method,
            path: logSafePath(req.path ?? req.url ?? ''),
            status,
            ms,
          }),
        );
      }
    };
    res.once?.('finish', finish);
    res.once?.('close', finish);
    next();
  };
}
