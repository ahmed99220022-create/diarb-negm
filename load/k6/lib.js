// Shared helpers for the Diarb Negm load suite.
// SAFETY: BASE_URL is mandatory and known production hosts are
// refused unless ALLOW_PROD_LOAD=I_UNDERSTAND is set explicitly
// (a deliberate, approved production load window only).
import http from 'k6/http';
import { check } from 'k6';

export const BASE = (__ENV.BASE_URL || '').replace(/\/$/, '');
const PROD_HOSTS = [
  'diarb-negm-production.up.railway.app',
  'ahmed99220022-create.github.io',
  'diarb-negm.pages.dev',
];

export function guardBaseUrl() {
  if (!BASE)
    throw new Error(
      'BASE_URL is required (staging URL, e.g. http://localhost:3001)',
    );
  // Parse properly (Phase3 Team C): string splitting let
  // https://anything@<prod-host> slip past the guard because the
  // "host" segment carried userinfo. URL parsing + scheme and
  // userinfo refusal close that; trailing-dot hostnames too.
  let u;
  try {
    u = new URL(BASE);
  } catch {
    throw new Error(`BASE_URL is not a valid URL: ${BASE}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`BASE_URL must be http(s), got ${u.protocol}`);
  }
  if (u.username || u.password)
    throw new Error('BASE_URL must not carry credentials');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (PROD_HOSTS.includes(host) && __ENV.ALLOW_PROD_LOAD !== 'I_UNDERSTAND') {
    throw new Error(
      `Refusing to load-test production host ${host}. Use staging, or set ALLOW_PROD_LOAD=I_UNDERSTAND for an approved window.`,
    );
  }
}

export function authHeaders(token) {
  return token ? { headers: { Authorization: `Bearer ${token}` } } : {};
}

export function getOk(path, params, label) {
  const res = http.get(`${BASE}${path}`, {
    ...params,
    tags: { journey: label },
  });
  check(res, { [`${label} ${path} 200`]: (r) => r.status === 200 });
  return res;
}

// Persona journeys (mix weights in main.js). Think times are
// applied by the caller via sleep() with jitter.
export const journeys = {
  guest() {
    getOk('/categories', {}, 'guest');
    getOk('/vendors?limit=100', {}, 'guest');
    getOk('/products?limit=100', {}, 'guest');
    getOk(
      '/vendors?q=' + encodeURIComponent(__ENV.SEARCH_TERM || 'مطعم'),
      {},
      'guest-search',
    );
  },
  customer(token) {
    const p = authHeaders(token);
    getOk('/vendors?limit=100', p, 'customer');
    getOk('/products?limit=100', p, 'customer');
    getOk('/auth/me', p, 'customer');
  },
  vendor(token) {
    const p = authHeaders(token);
    getOk('/auth/me', p, 'vendor');
    getOk('/vendors?limit=100', p, 'vendor');
  },
  courier(token) {
    const p = authHeaders(token);
    getOk('/auth/me', p, 'courier');
  },
  // SSE hold: one long-lived connection per VU. k6 has no stable
  // SSE client in core; a GET with a long timeout holds the
  // socket the same way for connection-count purposes.
  sseHold(token) {
    const res = http.get(`${BASE}/push/events`, {
      ...authHeaders(token),
      headers: {
        ...(authHeaders(token).headers || {}),
        Accept: 'text/event-stream',
      },
      timeout: __ENV.SSE_HOLD || '60s',
      tags: { journey: 'sse-hold' },
    });
    check(res, { 'sse connected': (r) => r.status === 200 || r.status === 0 });
  },
};
