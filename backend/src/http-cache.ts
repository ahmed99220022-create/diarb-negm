// Perf (2026-12-12, branch perf-gzip-etag) — gzip + ETag/304 + cache
// للقوائم العامة، من غير dependency جديدة (zlib/crypto من Node نفسه).
//
// ليه: قياس قبل التعديل على seed محلي (main 03a8caa) — GET /products
// ‏125,787B وGET /vendors ‏93,070B وGET /resources ‏11,623B، كلها JSON
// عربي من غير Content-Encoding ومن غير Cache-Control. Express كان
// بيبعت weak ETag وبيرد 304 على If-None-Match، بس من غير Cache-Control
// المتصفح بيعيد التحقق كل مرة والسيرفر بيبني الرد كامل من القاعدة
// قبل ما يقارن الـETag — فالـ304 كان بيوفّر بايتات الشبكة بس، مش
// شغل القاعدة (وهو أصل أزمة egress بتاعة Supabase).
//
// اللي بيحصل هنا، بترتيب الأهمية:
// 1) gzip لأي رد قابل للضغط (JSON/text) ‏>= 1KB لما العميل يقبله.
// 2) القوائم العامة (allowlist تحت، GET من غير Authorization/Cookie
//    بس): Cache-Control: public, max-age + stale-while-revalidate،
//    وكاش ذاكرة على السيرفر بنفس الـTTL — فالطلب المتكرر لا يوصل
//    للمتصفح-للسيرفر أصلًا (داخل max-age)، ولو وصل (عميل تاني/إعادة
//    تحقق) بيرد من الذاكرة من غير ما يلمس القاعدة.
// 3) ETag قوي (SHA-256) لكل GET/HEAD ناجح، مختلف لنسخة gzip عن
//    identity، و304 فاضي لما If-None-Match يطابق. ده بيحل محل
//    ETag بتاع Express (مقفول في main.ts) عشان النسختين والكاش
//    يبقوا متسقين.
//
// أمان الكاش:
// - أي طلب فيه Authorization أو Cookie عمره ما بياخد ولا بيخزّن في
//   الكاش العام (ردود التاجر/المسجل بتختلف عن الضيف — أرقام التليفون
//   مثلًا بتظهر للمسجل بس)، وبياخد private, no-cache + ETag: إعادة
//   تحقق رخيصة (304) من غير ما أي كاش مشترك يخزّن رد خاص.
// - Vary: Accept-Encoding, Authorization, Cookie على القوائم العامة عشان
//   الكاشات المشتركة متخلطش نسخة الضيف بنسخة المسجل ولا المضغوط
//   بغير المضغوط.
// - أي mutation ناجحة (غير مسارات مستثناة زي /auth و/notifications)
//   بتمسح كاش السيرفر كله — بسيط ومحافظ؛ نسخة المتصفح بتفضل لحد
//   max-age (30-60 ثانية) وهو حد القدم المقصود.
// - الأخطاء وردود no-store (تنزيل النسخة الاحتياطية) وSet-Cookie
//   والملفات (Content-Disposition) بتعدي زي ما هي من غير ضغط/كاش.
import { createHash } from 'crypto';
import { gzip as gzipAsync } from 'zlib';
import { promisify } from 'util';

const gzip = promisify(gzipAsync);

/** أصغر حجم يستاهل ضغط — تحت كده الـgzip ممكن يكبّر الرد. */
export const GZIP_MIN_BYTES = 1024;
/** سقف التجميع في الذاكرة؛ أكبر من كده بيعدي streaming زي ما هو. */
export const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export interface PublicCacheRule {
  pattern: RegExp;
  maxAgeSec: number;
  /** PWA P2-10: bounded stale window. Price/stock/open-state lists
   *  may be at most maxAge+swr old (<=60s total); the rest get no
   *  stale serving at all. Previously SWR was 2x maxAge (90-180s,
   *  15min for the refund policy). */
  swrSec: number;
}

/** القوائم العامة اللي بتتقرأ من غير تسجيل وردّها واحد لكل الضيوف.
 *  محافظة عمدًا: مفيش /coupons (أكواد خصم)، مفيش /couriers ولا
 *  /delivery-companies (بيانات أشخاص)، مفيش أي حاجة فيها حالة
 *  مستخدم. الـTTL قصير لأن الأسعار/المخزون/الفتح بيتغيروا. */
export const PUBLIC_CACHE_RULES: PublicCacheRule[] = [
  { pattern: /^\/categories$/, maxAgeSec: 60, swrSec: 0 },
  { pattern: /^\/vendors$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/vendors\/[^/]+$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/vendors\/[^/]+\/products$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/products$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/products\/[^/]+$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/resources$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/banners$/, maxAgeSec: 60, swrSec: 0 },
  { pattern: /^\/news$/, maxAgeSec: 60, swrSec: 0 },
  { pattern: /^\/jobs$/, maxAgeSec: 60, swrSec: 0 },
  { pattern: /^\/drugs$/, maxAgeSec: 60, swrSec: 0 },
  { pattern: /^\/reviews$/, maxAgeSec: 30, swrSec: 30 },
  { pattern: /^\/delivery-fees(\/matrix)?$/, maxAgeSec: 60, swrSec: 0 },
  { pattern: /^\/public-settings$/, maxAgeSec: 60, swrSec: 0 },
  {
    pattern: /^\/ads\/(active|types|areas|packages)$/,
    maxAgeSec: 60,
    swrSec: 0,
  },
  { pattern: /^\/refunds\/policy$/, maxAgeSec: 60, swrSec: 0 },
];

export function publicCacheRule(path: string): PublicCacheRule | undefined {
  return PUBLIC_CACHE_RULES.find((r) => r.pattern.test(path));
}

/** PWA P2-8: personal/financial surfaces must not sit in the browser
 *  HTTP cache on a shared device after logout. `private, no-cache`
 *  still stores the body on disk (revalidation only); these paths get
 *  `private, no-store`. Other private GETs keep no-cache + ETag. */
const SENSITIVE_PRIVATE_PREFIXES = [
  '/auth',
  '/orders',
  '/bookings',
  '/wallet',
  '/finance',
  '/reports',
  '/admin',
  '/notifications',
  '/push',
  '/subscriptions',
  '/payments',
  '/refunds',
  '/tickets',
  '/favorites',
  '/recurring-orders',
  '/stock-watch',
  '/team-invitations',
  '/join-requests',
  '/addresses',
  '/couriers',
  '/delivery-companies',
  '/users',
  '/me',
];
export function isSensitivePrivatePath(path: string): boolean {
  const p = path.toLowerCase();
  return SENSITIVE_PRIVATE_PREFIXES.some(
    (pre) => p === pre || p.startsWith(`${pre}/`),
  );
}

/** PHASE3-PERF: cache key with query params in canonical (sorted)
 *  order — ?limit=100&offset=0 and ?offset=0&limit=100 are the same
 *  response but used to occupy two entries and miss each other.
 *  All params are kept (unknown ones may affect the response);
 *  only their order is normalised. */
export function normalizeCacheKey(path: string, rawQuery: string): string {
  if (!rawQuery) return `${path}?`;
  const pairs = [...new URLSearchParams(rawQuery).entries()]
    // GEO-EXTRA P2-3 (defense in depth): coordinates in a cache key
    // are rounded to 3 decimals (~100 m) — precise client GPS must
    // never sit in server memory keys. (Nearest/q requests are
    // excluded from the public cache entirely below.)
    .map(([k, v]): [string, string] => {
      if ((k === 'lat' || k === 'lng') && v.trim() !== '') {
        const n = Number(v);
        if (Number.isFinite(n)) return [k, n.toFixed(3)];
      }
      return [k, v];
    })
    .sort(([a, av], [b, bv]) =>
      a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
    );
  return `${path}?${new URLSearchParams(pairs).toString()}`;
}

/** mutation على المسارات دي مبتغيّرش أي قائمة عامة، فمبتمسحش الكاش
 *  (تسجيل الدخول والإشعارات والمفضلة بتحصل كتير لكل مستخدم). */
/** GEO-EXTRA P2-3/P2-4: query shapes excluded from the public
 *  cache — free-text search (unbounded unique keys = eviction
 *  pollution) and anything carrying client coordinates / nearest
 *  ordering (precise GPS in URLs, keys and shared caches). */
const CACHEABLE_QUERY_PARAMS = new Set([
  'limit',
  'offset',
  'page',
  'categoryId',
  'status',
  'ownerId',
  'sort',
  'area',
  'sectionId',
  'zone',
  'type',
  'vendorId',
  'openNow',
  'from',
  'to',
  'favoritesFirst',
  'withSubs',
  'specialization',
  'targetSectionId',
]);
export function isUncacheablePublicQuery(rawQuery: string): boolean {
  if (!rawQuery) return false;
  const params = new URLSearchParams(rawQuery);
  if ((params.get('q') ?? '').trim() !== '') return true;
  if (params.has('lat') || params.has('lng')) return true;
  if (params.get('sort') === 'nearest') return true;
  // ADV5-GEO P2-6: unknown params used to enter the cache key —
  // /vendors?x=1..200 evicted every hot entry from the 200-entry
  // cache, and search-shaped params under other names (nameAr=…)
  // polluted it the same way. Only known list params are cacheable.
  for (const [key, value] of params.entries()) {
    // An empty value (?q=) changes no result set — cacheable.
    if (value !== '' && !CACHEABLE_QUERY_PARAMS.has(key)) return true;
  }
  return false;
}

/** بحث مرشح الفريق POST قرائي (2026-12-22، الاسم+الموبايل بالجسم لا
 *  الـURL): لا يغيّر أي قائمة عامة، فنجاحه لا يُبطل الكاش العام —
 *  وإلا كل بحث طرد /vendors و/products و/resources و/reviews. */
export function isReadOnlyCandidateSearchPost(path: string): boolean {
  return /^\/vendors\/[^/]+\/(team-invitations|delivery-company)\/search$/.test(
    path,
  );
}

const NO_INVALIDATE_PREFIXES = [
  '/auth',
  '/notifications',
  '/push',
  '/favorites',
  '/stock-watch',
  '/tickets',
  '/tasks',
  '/wallet',
  '/finance',
  '/reports',
];

/** Capacity P2-6: which public-cache path prefixes a successful
 *  mutation can stale. Known mutation families drop only their
 *  affected lists (an order no longer evicts categories/banners/
 *  news/jobs/settings); anything unmapped returns null = clear all
 *  (the previous conservative behaviour). */
export function cacheInvalidationPrefixes(path: string): string[] | null {
  const seg = path.split('/')[1] ?? '';
  const map: Record<string, string[]> = {
    vendors: ['/vendors', '/products', '/resources', '/reviews'],
    products: ['/products', '/vendors'],
    resources: ['/resources', '/vendors'],
    categories: ['/categories', '/vendors', '/products', '/resources'],
    banners: ['/banners'],
    news: ['/news'],
    jobs: ['/jobs', '/vendors'],
    drugs: ['/drugs', '/products'],
    reviews: ['/reviews', '/vendors', '/products'],
    'delivery-fees': ['/delivery-fees'],
    ads: ['/ads'],
    refunds: ['/refunds'],
    orders: ['/products', '/vendors', '/resources'],
    bookings: ['/resources', '/vendors', '/products'],
    coupons: ['/vendors', '/products'],
  };
  return map[seg] ?? null;
}

const COMPRESSIBLE =
  /^(application\/json|application\/javascript|text\/|image\/svg\+xml|application\/xml)/i;

export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let gzipQ: number | undefined;
  let starQ: number | undefined;
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().split(';');
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    if (name.trim().toLowerCase() === 'gzip') gzipQ = q;
    if (name.trim() === '*') starQ = q;
  }
  return (gzipQ ?? starQ ?? 0) > 0;
}

/** ETag قوي من جسم الرد نفسه؛ نسخة gzip ليها ETag مختلف لأنها
 *  تمثيل مختلف على السلك (strong validator لازم يفرّق). */
export function etagFor(body: Buffer, encoding: 'gzip' | 'identity'): string {
  const hash = createHash('sha256')
    .update(body)
    .digest('base64url')
    .slice(0, 27);
  return `"${body.length.toString(16)}-${hash}${encoding === 'gzip' ? '-gz' : ''}"`;
}

/** مقارنة If-None-Match بمعنى RFC 9110: قائمة، `*`، ومقارنة ضعيفة
 *  (بنقارن بعد نزع W/). */
export function ifNoneMatchMatches(
  header: string | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const strip = (t: string) => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => {
    const v = strip(t);
    return v === '*' || v === strip(etag);
  });
}

interface CacheEntry {
  body: Buffer;
  gzipped?: Buffer;
  contentType: string;
  storedAt: number;
  maxAgeSec: number;
}

/** كاش ذاكرة للقوائم العامة: TTL لكل مدخل، سقف عدد وحجم، إخلاء
 *  الأقدم (Map بيحفظ ترتيب الإدخال). عملية واحدة على Railway، فده
 *  كفاية ومفيش Redis ولا dependency. */
export class PublicResponseCache {
  private entries = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(
    private maxEntries = 200,
    private maxTotalBytes = 20 * 1024 * 1024,
    private now: () => number = () => Date.now(),
  ) {}

  get(key: string): (CacheEntry & { ageSec: number }) | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    const ageMs = this.now() - e.storedAt;
    if (ageMs >= e.maxAgeSec * 1000) {
      this.delete(key);
      return undefined;
    }
    // PHASE3-PERF: true LRU — a hit refreshes recency, so the hot
    // /vendors entry is not FIFO-evicted by one-off search keys.
    this.entries.delete(key);
    this.entries.set(key, e);
    return { ...e, ageSec: Math.floor(ageMs / 1000) };
  }

  set(key: string, entry: Omit<CacheEntry, 'storedAt'>): void {
    if (entry.body.length > this.maxTotalBytes) return;
    this.delete(key);
    this.entries.set(key, { ...entry, storedAt: this.now() });
    this.totalBytes += entry.body.length + (entry.gzipped?.length ?? 0);
    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxTotalBytes
    ) {
      const oldest = this.entries.keys().next().value as string;
      this.delete(oldest);
    }
  }

  /** خزّن نسخة gzip المحسوبة على المدخل نفسه عشان متتحسبش كل مرة. */
  setGzipped(key: string, gzipped: Buffer): void {
    const e = this.entries.get(key);
    if (!e) return;
    // PHASE3-PERF: gzip bytes count toward the memory bound too —
    // they were unaccounted, so the real footprint exceeded
    // maxTotalBytes by every cached entry's compressed copy.
    this.totalBytes += gzipped.length - (e.gzipped?.length ?? 0);
    e.gzipped = gzipped;
    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxTotalBytes
    ) {
      const oldest = this.entries.keys().next().value as string;
      if (oldest === key && this.entries.size === 1) break;
      this.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  /** Capacity P2-6: drop only entries whose path starts with one of
   *  `prefixes` (keys are `path?query`); returns how many dropped. */
  deleteByPrefixes(prefixes: string[]): number {
    let dropped = 0;
    for (const key of [...this.entries.keys()]) {
      const path = key.split('?')[0];
      if (prefixes.some((pre) => path === pre || path.startsWith(`${pre}/`))) {
        this.delete(key);
        dropped++;
      }
    }
    return dropped;
  }

  get size(): number {
    return this.entries.size;
  }

  private delete(key: string): void {
    const e = this.entries.get(key);
    if (e) {
      this.totalBytes -= e.body.length + (e.gzipped?.length ?? 0);
      this.entries.delete(key);
    }
  }
}

type HeaderValue = string | string[] | undefined;
type ResponseChunk = string | Uint8Array;
type EndCallback = () => void;

/** Structural slice of Express req/res this middleware touches —
 *  explicit types instead of `any`, same runtime objects. The
 *  `?.` guards below stay for test doubles that may omit
 *  `once`/`getHeader`; `write`/`end`/`writeHead` are re-wrapped
 *  in place, so their signatures stay the loose Node ones. */
interface HttpPerfRequest {
  method?: string;
  path?: string;
  url?: string;
  headers?: Record<string, HeaderValue>;
  __dnCacheWaited?: boolean;
}
interface HttpPerfResponse {
  statusCode: number;
  headersSent: boolean;
  getHeader(name: string): string | string[] | number | undefined;
  setHeader(name: string, value: string): unknown;
  removeHeader(name: string): unknown;
  once(event: string, listener: () => void): unknown;
  write: (chunk: ResponseChunk, ...rest: unknown[]) => unknown;
  end: (chunk?: ResponseChunk | EndCallback, ...rest: unknown[]) => unknown;
  writeHead: (...args: unknown[]) => unknown;
}

/** String() for a header value, without stringifying objects:
 *  arrays join with ',' exactly as String(array) did. */
function headerToString(value: string | string[] | number | undefined): string {
  if (Array.isArray(value)) return value.join(',');
  return value === undefined ? '' : String(value);
}

function chunkToBuffer(chunk: ResponseChunk, rest: unknown[]): Buffer {
  const encoding =
    typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined;
  return typeof chunk === 'string'
    ? Buffer.from(chunk, encoding)
    : Buffer.from(chunk);
}

function findCallback(args: unknown[]): EndCallback | undefined {
  return args.find((a): a is EndCallback => typeof a === 'function');
}

/** Function.prototype.bind is typed `any` in the TS lib; bind while
 *  preserving the method's own signature. */
function boundMethod<F extends (...args: never[]) => unknown>(
  fn: F,
  self: HttpPerfResponse,
): F {
  return fn.bind(self) as F;
}

function appendVary(res: HttpPerfResponse, values: string[]): void {
  const existing = res.getHeader?.('Vary');
  const existingStr = Array.isArray(existing)
    ? existing.join(',')
    : typeof existing === 'string'
      ? existing
      : '';
  const parts = new Set<string>(
    existingStr
      .split(',')
      .map((s: string) => s.trim())
      .filter(Boolean),
  );
  for (const v of values) parts.add(v);
  res.setHeader('Vary', [...parts].join(', '));
}

export interface HttpPerfOptions {
  cache?: PublicResponseCache;
  /** Phase6 Team C: called when a successful mutation clears the
   *  local public cache, so main.ts can broadcast the invalidation
   *  to other replicas (SCALE_SSE_REDIS). Absent = local-only clear,
   *  the historical behaviour. */
  onInvalidate?: () => void;
  /** Global-scale CDN mode (SCALE_CDN_ENABLED): public lists also
   *  carry s-maxage + CDN-Cache-Control/Surrogate-Control so a CDN
   *  in front of the API can serve guests without touching origin.
   *  Credentialed/private responses are untouched (never shared-
   *  cacheable — see header). Absent = today's headers exactly. */
  cdn?: { sMaxAgeSec: number; staleWhileRevalidateSec: number };
}

/** Middleware واحد بيعمل التلاتة. يتركّب بدري في main.ts قبل
 *  الـroutes، وETag بتاع Express يتقفل هناك. */
export function httpPerfMiddleware(options: HttpPerfOptions = {}) {
  const cache = options.cache ?? new PublicResponseCache();
  const onInvalidate = options.onInvalidate;
  const cdn = options.cdn;
  // PHASE3-PERF single-flight: on a cache miss/expiry every concurrent
  // guest request used to run the full controller+DB path (thundering
  // herd at each 30s TTL boundary). The first miss leads; identical
  // concurrent GETs wait for it to populate the cache, then serve the
  // hit. A leader that errors / does not cache wakes waiters, which
  // then proceed normally; a 10s cap bounds the wait either way.
  const inFlight = new Map<string, Promise<void>>();
  const publicCc = (rule: PublicCacheRule) =>
    publicCacheControl(rule.maxAgeSec, rule.swrSec, cdn);
  const cdnHeaders = (): Record<string, string> | undefined =>
    cdn
      ? {
          'CDN-Cache-Control': `public, s-maxage=${cdn.sMaxAgeSec}, stale-while-revalidate=${cdn.staleWhileRevalidateSec}`,
          'Surrogate-Control': `max-age=${cdn.sMaxAgeSec}`,
        }
      : undefined;

  return function httpPerf(
    req: HttpPerfRequest,
    res: HttpPerfResponse,
    next: () => void,
  ): void {
    // (named so a single-flight waiter can re-enter once, below)
    const method = (req.method ?? 'GET').toUpperCase();
    const path: string = req.path ?? (req.url ?? '').split('?')[0];
    const isGetLike = method === 'GET' || method === 'HEAD';
    const hasCredentials = Boolean(
      req.headers?.authorization || req.headers?.cookie,
    );
    // AUDIT-PERF: SSE لازم يعدّي streaming زي ما هو — تجميع الرد هنا كان
    // بيحبس أحداث /push/events في الذاكرة لحد ما الاتصال يقفل (أو 4MB)،
    // فالتحديث اللحظي مبيوصلش أبدًا رغم إن الاتصال مفتوح.
    if (headerToString(req.headers?.accept).includes('text/event-stream')) {
      next();
      return;
    }
    // GEO-EXTRA P2-3/P2-4: search (q=) and nearest/GPS requests
    // never enter the public cache — precise coordinates must not
    // live in cache keys/shared caches, and 200 unique guest
    // searches must not evict every hot entry. They get the
    // private/no-cache treatment like credentialed requests.
    const rawQuery = (req.url ?? '').split('?')[1] ?? '';
    const rule =
      isGetLike && !hasCredentials && !isUncacheablePublicQuery(rawQuery)
        ? publicCacheRule(path)
        : undefined;
    const cacheKey = rule ? normalizeCacheKey(path, rawQuery) : undefined;
    const acceptEncoding = req.headers?.['accept-encoding'];
    const wantGzip = acceptsGzip(
      typeof acceptEncoding === 'string' ? acceptEncoding : undefined,
    );

    // مسح الكاش بعد أي mutation ناجحة ممكن تغيّر قائمة عامة.
    if (
      !isGetLike &&
      !isReadOnlyCandidateSearchPost(path) &&
      !NO_INVALIDATE_PREFIXES.some(
        (p) => path === p || path.startsWith(`${p}/`),
      )
    ) {
      res.once('finish', () => {
        if (res.statusCode < 400) {
          const prefixes = cacheInvalidationPrefixes(path);
          if (prefixes) cache.deleteByPrefixes(prefixes);
          else cache.clear();
          onInvalidate?.();
        }
      });
    }

    // رد من كاش السيرفر: من غير controller ومن غير قاعدة بيانات.
    if (rule && cacheKey && method === 'GET') {
      const hit = cache.get(cacheKey);
      if (hit) {
        void serveBody(req, res, {
          body: hit.body,
          gzipped: hit.gzipped,
          contentType: hit.contentType,
          status: 200,
          cacheControl: publicCc(rule),
          vary: ['Accept-Encoding', 'Authorization', 'Cookie'],
          wantGzip,
          isGetLike,
          extraHeaders: {
            'X-Cache': 'HIT',
            Age: String(hit.ageSec),
            ...cdnHeaders(),
          },
          onGzipped: (gz) => cache.setGzipped(cacheKey, gz),
        });
        return;
      }
      // PHASE3-PERF single-flight (see inFlight above): wait for the
      // leader once, then re-enter — normally a HIT; if the leader
      // failed to cache, this request proceeds as a normal miss
      // (the flag prevents a second wait / livelock).
      const leader = inFlight.get(cacheKey);
      if (leader && !req.__dnCacheWaited) {
        req.__dnCacheWaited = true;
        void Promise.race([
          leader,
          new Promise<void>((r) => setTimeout(r, 10_000).unref?.()),
        ]).then(() => httpPerf(req, res, next));
        return;
      }
      if (!leader) {
        let wake!: () => void;
        const done = new Promise<void>((r) => {
          wake = r;
        });
        inFlight.set(cacheKey, done);
        const release = () => {
          if (inFlight.get(cacheKey) === done) inFlight.delete(cacheKey);
          wake();
        };
        res.once?.('finish', release);
        res.once?.('close', release);
      }
    }

    // HEAD: Express/Node بيحذف الجسم قبل ما يوصلنا، فمفيش جسم نحسب
    // منه ETag أو نضغطه — بنسيب Content-Length زي ما Express حطه
    // (لازم يطابق GET) ونضيف Cache-Control/Vary بس.
    if (method === 'HEAD') {
      const origEndHead = boundMethod(res.end, res);
      res.end = (chunk?: ResponseChunk | EndCallback, ...rest: unknown[]) => {
        res.end = origEndHead;
        if (!res.getHeader?.('Cache-Control') || isSensitivePrivatePath(path)) {
          res.setHeader(
            'Cache-Control',
            res.statusCode >= 400 || isSensitivePrivatePath(path)
              ? 'private, no-store'
              : rule
                ? publicCc(rule)
                : 'private, no-cache',
          );
        }
        appendVary(
          res,
          rule
            ? ['Accept-Encoding', 'Authorization', 'Cookie']
            : ['Accept-Encoding'],
        );
        return origEndHead(chunk, ...rest);
      };
      next();
      return;
    }

    // تجميع الرد لحد ما يخلص، وبعدين قرار واحد: كاش/ضغط/ETag/304.
    const chunks: Buffer[] = [];
    let buffered = 0;
    let passthrough = false;
    const origWrite = boundMethod(res.write, res);
    const origEnd = boundMethod(res.end, res);
    const origWriteHead = boundMethod(res.writeHead, res);
    let headArgs: unknown[] | undefined;

    const flushPassthrough = () => {
      passthrough = true;
      // AUDIT-PERF: رجّع الدوال الأصلية — وإلا origWrite هينده
      // _implicitHeader اللي بينده writeHead المغلفة فتتحبس الهيدرز
      // والجسم يطلع خام من غير سطر حالة (Parse Error عند العميل).
      res.write = origWrite;
      res.end = origEnd;
      res.writeHead = origWriteHead;
      if (headArgs && !res.headersSent) origWriteHead(...headArgs);
      for (const c of chunks) origWrite(c);
      chunks.length = 0;
    };

    res.writeHead = (...args: unknown[]) => {
      headArgs = args;
      // حالة/هيدرز ممكن تتبدل قبل الإرسال الفعلي؛ statusCode بيتظبط هنا.
      if (typeof args[0] === 'number') res.statusCode = args[0];
      return res;
    };
    res.write = (chunk: ResponseChunk, ...rest: unknown[]) => {
      if (passthrough) return origWrite(chunk, ...rest);
      // شبكة أمان: معالج ضبط Content-Type: text/event-stream من غير
      // Accept مطابق — فرّغ وعدّي streaming من أول chunk.
      if (
        headerToString(res.getHeader?.('Content-Type')).includes(
          'text/event-stream',
        )
      ) {
        flushPassthrough();
        return origWrite(chunk, ...rest);
      }
      const buf = chunkToBuffer(chunk, rest);
      chunks.push(buf);
      buffered += buf.length;
      if (buffered > MAX_BUFFER_BYTES) flushPassthrough();
      const cb = findCallback(rest);
      cb?.();
      return true;
    };
    res.end = (chunk?: ResponseChunk | EndCallback, ...rest: unknown[]) => {
      if (passthrough) return origEnd(chunk, ...rest);
      if (chunk && typeof chunk !== 'function') {
        const buf = chunkToBuffer(chunk, rest);
        chunks.push(buf);
        buffered += buf.length;
      }
      const cb = findCallback([chunk, ...rest]);
      const body = Buffer.concat(chunks);
      chunks.length = 0;
      // استرجاع الأصلي قبل الإرسال عشان serveBody يكتب على طول.
      res.write = origWrite;
      res.end = origEnd;
      res.writeHead = origWriteHead;

      const status = res.statusCode ?? 200;
      const contentType = headerToString(res.getHeader?.('Content-Type'));
      const existingCc = headerToString(res.getHeader?.('Cache-Control'));
      const bypass =
        Boolean(res.getHeader?.('Content-Encoding')) ||
        Boolean(res.getHeader?.('Content-Disposition')) ||
        Boolean(res.getHeader?.('Set-Cookie')) ||
        existingCc.includes('no-store') ||
        status === 204 ||
        status === 304 ||
        (contentType !== '' && !COMPRESSIBLE.test(contentType)) ||
        body.length > MAX_BUFFER_BYTES;
      if (bypass) {
        // PWA P2-8: downloads (financial CSV/XLSX reports) bypass the
        // cache layer — stamp an explicit no-store instead of relying
        // on browser defaults, unless the handler already chose one.
        if (
          res.getHeader?.('Content-Disposition') &&
          !existingCc.includes('no-store')
        ) {
          res.setHeader('Cache-Control', 'private, no-store');
        }
        if (headArgs && !res.headersSent) origWriteHead(...headArgs);
        return origEnd(body, cb);
      }

      const cacheable = Boolean(
        rule && cacheKey && method === 'GET' && status === 200,
      );
      if (cacheable && rule && cacheKey) {
        cache.set(cacheKey, { body, contentType, maxAgeSec: rule.maxAgeSec });
      }
      const cacheControl =
        isSensitivePrivatePath(path) && !cacheable
          ? 'private, no-store'
          : existingCc
            ? existingCc
            : cacheable && rule
              ? publicCc(rule)
              : status >= 400 ||
                  !isGetLike ||
                  path.toLowerCase().startsWith('/auth/')
                ? 'no-store'
                : 'private, no-cache';

      void serveBody(req, res, {
        body,
        contentType,
        status,
        cacheControl,
        vary: rule
          ? ['Accept-Encoding', 'Authorization', 'Cookie']
          : ['Accept-Encoding'],
        wantGzip,
        isGetLike,
        extraHeaders:
          rule && method === 'GET' && status === 200
            ? { 'X-Cache': 'MISS', ...cdnHeaders() }
            : undefined,
        onGzipped:
          cacheable && cacheKey
            ? (gz) => cache.setGzipped(cacheKey, gz)
            : undefined,
      }).then(() => cb?.());
      return res;
    };

    next();
  };
}

function publicCacheControl(
  maxAgeSec: number,
  swrSec: number,
  cdn?: { sMaxAgeSec: number; staleWhileRevalidateSec: number },
): string {
  const base = `public, max-age=${maxAgeSec}, stale-while-revalidate=${swrSec}`;
  return cdn
    ? `${base}, s-maxage=${cdn.sMaxAgeSec}, stale-if-error=${cdn.staleWhileRevalidateSec}`
    : base;
}

interface ServeArgs {
  body: Buffer;
  gzipped?: Buffer;
  contentType: string;
  status: number;
  cacheControl: string;
  vary: string[];
  wantGzip: boolean;
  isGetLike: boolean;
  extraHeaders?: Record<string, string>;
  onGzipped?: (gz: Buffer) => void;
}

async function serveBody(
  req: HttpPerfRequest,
  res: HttpPerfResponse,
  a: ServeArgs,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const compressible = a.contentType === '' || COMPRESSIBLE.test(a.contentType);
  const useGzip =
    a.wantGzip &&
    compressible &&
    a.body.length >= GZIP_MIN_BYTES &&
    a.status !== 204;

  let out = a.body;
  if (useGzip) {
    out = a.gzipped ?? (await gzip(a.body, { level: 6 }));
    if (!a.gzipped) a.onGzipped?.(out);
  }

  if (a.contentType) res.setHeader('Content-Type', a.contentType);
  res.setHeader('Cache-Control', a.cacheControl);
  appendVary(res, a.vary);
  if (a.extraHeaders) {
    for (const [k, v] of Object.entries(a.extraHeaders)) res.setHeader(k, v);
  }
  if (useGzip) res.setHeader('Content-Encoding', 'gzip');
  else res.removeHeader?.('Content-Encoding');

  // ETag/304 للقراءات الناجحة بس؛ إعادة التحقق بعد ما الـauth
  // والـguards اشتغلوا خلاص (الـmiddleware بيغلّف الرد، مش بيسبقه)
  // إلا في حالة كاش القوائم العامة وهي أصلًا من غير credentials.
  if (a.isGetLike && a.status === 200 && !a.cacheControl.includes('no-store')) {
    const etag = etagFor(a.body, useGzip ? 'gzip' : 'identity');
    res.setHeader('ETag', etag);
    const ifNoneMatch = req.headers?.['if-none-match'];
    if (
      ifNoneMatchMatches(
        typeof ifNoneMatch === 'string' ? ifNoneMatch : undefined,
        etag,
      )
    ) {
      res.removeHeader?.('Content-Type');
      res.removeHeader?.('Content-Length');
      res.removeHeader?.('Content-Encoding');
      res.statusCode = 304;
      res.end();
      return;
    }
  }

  res.statusCode = a.status;
  res.setHeader('Content-Length', String(out.length));
  if (method === 'HEAD') res.end();
  else res.end(out);
}
