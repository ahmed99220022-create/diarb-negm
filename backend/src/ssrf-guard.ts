// Audit-api-edge (M1/M2) — shared SSRF guard for every server-side
// fetch of a user-influenced URL (receipt-photo hashing, hosting
// health probe). Before this module each caller rolled its own
// checks: receipt-antifraud missed whole reserved ranges
// (0/8, CGNAT 100.64/10, 192.0.0/24, 198.18/15, 240/4, multicast,
// ::, IPv4-mapped IPv6) and both callers resolved-then-fetched, so
// a DNS-rebinding host could answer public first and private on
// the fetch (TOCTOU). Bodies were buffered whole before the size
// check ran.
//
// fetchPinnedPublicUrl closes all three: resolve ONCE, require
// EVERY answer to be a public address, then connect to that exact
// pinned IP (custom lookup) while keeping the original hostname
// for the Host header and TLS SNI/certificate verification.
// Redirects are never followed (3xx is returned to the caller),
// only default ports are allowed, credentials in the URL are
// refused, and the body is streamed with a hard byte cap.
import {
  lookup as dnsLookup,
  type LookupAddress,
  type LookupOptions,
} from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';

export class SsrfBlockedError extends Error {}

/** Expand an IPv6 literal to 8 hextets, handling `::` compression
 *  and a dotted-quad tail (`::ffff:127.0.0.1`). Null if malformed. */
function expandIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase().split('%')[0];
  const dotted = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return null;
    s =
      s.slice(0, dotted.index) +
      ((a << 8) | b).toString(16) +
      ':' +
      ((c << 8) | d).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const parts = [
    ...left,
    ...Array.from({ length: 8 - left.length - right.length }, () => '0'),
    ...right,
  ];
  const nums = parts.map((p) =>
    /^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN,
  );
  return nums.some(Number.isNaN) ? null : nums;
}

function ipv4ToNum(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n > 255)) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

const IPV4_RESERVED: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this host on this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT shared address space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata)
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC1918
  ['192.88.99.0', 24], // 6to4 relay anycast (deprecated, audit3 note)
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved (incl. 255.255.255.255)
];

function isReservedIpv4Num(n: number): boolean {
  return IPV4_RESERVED.some(([net, bits]) => {
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === ((ipv4ToNum(net) as number) & mask);
  });
}

/** True for any non-public IP literal: private, loopback,
 *  link-local, CGNAT, documentation, benchmarking, multicast,
 *  reserved, IPv6 ULA/link-local/multicast/unspecified, and
 *  IPv4-mapped/compatible IPv6 forms of any of those. A malformed
 *  literal is treated as reserved (fail closed). */
export function isPrivateOrReservedIp(ip: string): boolean {
  const s = String(ip ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const kind = isIP(s);
  if (kind === 4) {
    const n = ipv4ToNum(s);
    return n === null || isReservedIpv4Num(n);
  }
  if (kind === 6) {
    const h = expandIpv6(s);
    if (!h) return true;
    const [a, b, c, d, e, f, g, i] = h;
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d,
    // incl. :: and ::1) — judge by the embedded IPv4.
    if (
      a === 0 &&
      b === 0 &&
      c === 0 &&
      d === 0 &&
      e === 0 &&
      (f === 0xffff || f === 0)
    ) {
      return isReservedIpv4Num(((g << 16) | i) >>> 0);
    }
    if (a === 0x0064 && b === 0xff9b) return true; // NAT64 well-known/local-use
    if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // 100::/64 discard
    if (a === 0x2001 && b === 0x0db8) return true; // documentation
    // Audit3 SSRF-boundary note (cheap, same batch): Teredo
    // 2001::/32, ORCHID 2001:10::/28 + ORCHIDv2 2001:20::/28
    // (second hextet 0x0010-0x002f), deprecated site-local
    // fec0::/10 — none is a legitimate public fetch target.
    if (a === 0x2001 && b === 0x0000) return true; // Teredo
    if (a === 0x2001 && b >= 0x0010 && b <= 0x002f) return true; // ORCHID(/v2)
    if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((a & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if ((a & 0xff00) === 0xff00) return true; // multicast
    return false;
  }
  return true;
}

/** Synchronous literal-host check for operator-configured endpoints
 *  (offsite B2 / alert webhook, adv3 P2-5): true only for a public
 *  IP literal or a dotted public hostname. Loopback/private IPs,
 *  localhost/.local/.internal/.home.arpa, single-label (intranet)
 *  names and numeric IP forms are refused without DNS. DNS answers
 *  are checked separately (resolvePublicHost) before real fetches. */
export function isPublicHostLiteral(host: string): boolean {
  const h = String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!h) return false;
  if (isIP(h)) return !isPrivateOrReservedIp(h);
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa') ||
    !h.includes('.') ||
    /^\d+$/.test(h) ||
    /^0x[0-9a-f]+$/.test(h) ||
    !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)
  )
    return false;
  return true;
}

/** True only for a loopback literal / localhost name (incl. a
 *  bucket.localhost virtual-host form). Callers combine this with
 *  isLocalDevEnv() to scope the pinned-fetch allowLoopback escape
 *  hatch to an explicitly local target — a public-shaped name that
 *  resolves private (rebinding) stays blocked even in dev. */
export function isLoopbackHostLiteral(host: string): boolean {
  const h = String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '127.0.0.1' ||
    h === '::1'
  );
}

/** Adv5-sec P2-3: the ONE way callers compute the pinned-fetch
 *  allowLoopback escape — local-dev flag AND a loopback-literal
 *  target. Passing the flag alone (expansion/hosting before this)
 *  skipped every private/reserved check, so a public-shaped name
 *  rebinding to a private address passed in dev. Unparseable
 *  target = no escape (the fetch itself then fails closed). */
export function loopbackEscapeAllowed(
  target: string,
  localDev: boolean,
): boolean {
  if (!localDev) return false;
  let host = String(target ?? '');
  try {
    host = new URL(host).hostname;
  } catch {
    /* bare hostname form */
  }
  return isLoopbackHostLiteral(host);
}

export type DnsLookupFn = (
  host: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: DnsLookupFn = (host) =>
  new Promise((resolve) => {
    dnsLookup(host, { all: true }, (err, addrs) => {
      if (err || !addrs) return resolve([]);
      resolve(addrs.map((a) => ({ address: a.address, family: a.family })));
    });
  });

/** Resolve a hostname and require every answer to be public.
 *  Returns the validated addresses (IPv4 first). Throws
 *  SsrfBlockedError on a private/reserved answer, a local-only
 *  name, or no answer. `allowLoopback` is the explicit local
 *  dev/test escape hatch (callers gate it on isLocalDevEnv). */
export async function resolvePublicHost(
  host: string,
  opts: { allowLoopback?: boolean; lookupFn?: DnsLookupFn } = {},
): Promise<Array<{ address: string; family: number }>> {
  const h = String(host ?? '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!h) throw new SsrfBlockedError('empty host');
  const kind = isIP(h);
  if (kind) {
    if (!opts.allowLoopback && isPrivateOrReservedIp(h)) {
      throw new SsrfBlockedError('private IP literal');
    }
    return [{ address: h, family: kind }];
  }
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  ) {
    if (!opts.allowLoopback) throw new SsrfBlockedError('local hostname');
  }
  // Single-number / hex IP forms (2130706433, 0x7f000001) are
  // interpreted as IPs by some resolvers — never resolve them.
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/.test(h)) {
    throw new SsrfBlockedError('numeric host form');
  }
  const addrs = await (opts.lookupFn ?? defaultLookup)(h);
  if (!addrs.length) throw new SsrfBlockedError('DNS lookup failed');
  if (
    !opts.allowLoopback &&
    addrs.some((a) => isPrivateOrReservedIp(a.address))
  ) {
    throw new SsrfBlockedError('host resolves to a private/reserved address');
  }
  return [...addrs].sort((x, y) => x.family - y.family);
}

/** Node lookup callback shape: address list when `all` is set,
 *  single address + family otherwise. */
type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

export interface PinnedFetchResult {
  status: number;
  ok: boolean;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** GET a user-influenced URL with DNS pinning (see module header).
 *  Throws SsrfBlockedError for a blocked target and a plain Error
 *  for transport failures / body over `maxBytes` / timeout. */
export async function fetchPinnedPublicUrl(
  rawUrl: string,
  opts: {
    timeoutMs: number;
    maxBytes: number;
    allowLoopback?: boolean;
    lookupFn?: DnsLookupFn;
    headers?: Record<string, string>;
    /** Audit3 P2-4: non-GET callers (generic card gateway POST
     *  checkout/refund) get the same pinning/no-redirect guard
     *  instead of raw fetch. Default GET, no body — existing
     *  callers unchanged. */
    method?: string;
    body?: string | Buffer;
    /** Operator-configured endpoints only (offsite B2, alert
     *  webhook — adv4 P2-7): the URL comes from env config, not
     *  a user, so a non-default port is the operator's choice.
     *  DNS pinning/public-answer rules still apply in full. */
    allowNonDefaultPort?: boolean;
    /** Adv4 P2-10: streaming request body (offsite backup PUT).
     *  Chunks are written as they arrive — the whole body is
     *  never buffered. contentLength is required with it (the
     *  caller verified size/sha256 before streaming). */
    bodyStream?: AsyncIterable<Buffer>;
    contentLength?: number;
  },
): Promise<PinnedFetchResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('invalid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SsrfBlockedError('only http(s) URLs');
  }
  if (url.username || url.password)
    throw new SsrfBlockedError('URL credentials');
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;
  if (
    !opts.allowLoopback &&
    !opts.allowNonDefaultPort &&
    port !== defaultPort
  ) {
    throw new SsrfBlockedError('non-default port');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = await resolvePublicHost(host, opts);
  const pinned = addrs[0];
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise<PinnedFetchResult>((resolve, reject) => {
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: host,
        port,
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? 'GET',
        agent: false,
        // Pin: whatever DNS says NOW, connect to the validated IP.
        // Host header + TLS SNI/cert check still use `host`.
        lookup: (
          _hostname: string,
          lookupOpts: LookupOptions,
          cb: PinnedLookupCallback,
        ) => {
          if (lookupOpts?.all)
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          else cb(null, pinned.address, pinned.family);
        },
        ...(url.protocol === 'https:' && !isIP(host)
          ? { servername: host }
          : {}),
        headers: {
          Accept: '*/*',
          ...(opts.body != null
            ? { 'Content-Length': String(Buffer.byteLength(opts.body)) }
            : opts.bodyStream != null && opts.contentLength != null
              ? { 'Content-Length': String(opts.contentLength) }
              : {}),
          ...(opts.headers ?? {}),
        },
      } as http.RequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > opts.maxBytes) {
            req.destroy(new Error('response body too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(opts.timeoutMs, () =>
      req.destroy(new Error('fetch timeout')),
    );
    req.on('error', reject);
    const bodyStream = opts.bodyStream;
    if (bodyStream != null) {
      // Stream with backpressure; a source error destroys the
      // request (the caller rolls back the partial object).
      void (async () => {
        try {
          for await (const chunk of bodyStream) {
            if (!req.write(chunk)) {
              await new Promise<void>((r) => req.once('drain', r));
            }
          }
          req.end();
        } catch (e) {
          req.destroy(e instanceof Error ? e : new Error('body stream failed'));
        }
      })();
    } else {
      req.end(opts.body);
    }
  });
}

/** Stream a fetch() Response body with a hard byte cap — the cap
 *  is enforced WHILE downloading, not after buffering the whole
 *  body. Returns null when the body exceeds the cap. Falls back
 *  to arrayBuffer() for fake responses without a web stream
 *  (unit tests), still enforcing the cap on the result. */
export async function readResponseBodyCapped(
  res: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  const len = res.headers?.get?.('content-length');
  if (len && Number(len) > maxBytes) return null;
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        const value = result.value;
        total += value?.length ?? 0;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > maxBytes ? null : buf;
}
