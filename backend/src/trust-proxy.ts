// Audit-arch2 — Express 'trust proxy' resolution.
//
// The backend runs behind Railway's edge proxy, but nothing set
// trust proxy, so req.ip was the PROXY's address for every client:
// the per-IP auth flood guard in main.ts (300/min, code-sending
// 120/min) was effectively one global bucket for all users — one
// busy minute (or one attacker) 429s everybody — and backup audit
// rows recorded the proxy IP instead of the actor's.
//
// Trusting X-Forwarded-For unconditionally would be worse: a
// directly-exposed instance would let anyone spoof the header and
// evade the per-IP caps. So: default ON (1 hop) only when the
// platform itself says we are behind its proxy (Railway injects
// RAILWAY_DEPLOYMENT_ID / RAILWAY_ENVIRONMENT_NAME), OFF otherwise
// (local dev, tests, direct VPS). TRUST_PROXY overrides either way:
// '0'/'false' = off, a positive integer = that many hops,
// 'true' = 1 hop (never Express's trust-all, which trusts a
// client-supplied chain of any length).

import { RAILWAY_MARKERS, RENDER_MARKERS } from './prod-env';

export function resolveTrustProxy(
  env: NodeJS.ProcessEnv = process.env,
): number | false {
  const raw = env.TRUST_PROXY?.trim().toLowerCase();
  if (raw !== undefined && raw !== '') {
    if (raw === '0' || raw === 'false' || raw === 'no') return false;
    if (raw === 'true' || raw === 'yes') return 1;
    const n = Number(raw);
    // Audit-frontend-deep: cap the hop count. TRUST_PROXY=999 was
    // accepted verbatim — Express then trusts a client-supplied
    // X-Forwarded-For chain of any length, i.e. trust-all, and the
    // per-IP auth flood guards become spoofable. Real chains here
    // are 1 (Railway) or 2 (CDN + Railway); 5 is generous headroom.
    if (Number.isInteger(n) && n > 0 && n <= 5) return n;
    return false; // unparseable/excessive: fail closed, never trust-all
  }
  // Phase8-C: Render (documented fallback) also fronts the service
  // with its own proxy — without this, req.ip is Render's proxy for
  // every client and the per-IP guards collapse to one bucket there.
  if (RAILWAY_MARKERS.some((k) => (env[k] ?? '').trim() !== '')) return 1;
  if (RENDER_MARKERS.some((k) => (env[k] ?? '').trim() !== '')) return 1;
  return false;
}
