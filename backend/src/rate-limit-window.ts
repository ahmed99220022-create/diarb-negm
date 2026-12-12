// Audit-arch (2026-12-12) — bounded in-process rate-limit maps.
//
// The auth flood guard (main.ts, per-IP) and the login-failure
// counter (auth.module.ts, per-identifier) kept one Map entry per
// key FOREVER: entries were only filtered/deleted when the same key
// came back. An attacker rotating IPs/identifiers grows the map
// without bound until the single Railway instance OOMs — a memory
// leak on the exact surface meant to absorb abuse.
//
// pruneRateLimitMap: drop expired entries first; if the map is
// still above the cap, evict oldest-inserted entries (Map preserves
// insertion order) down to the cap. Eviction can only weaken a
// limit for keys idle longest — bounded memory wins, and the cap
// (10k keys) is far above legitimate concurrent identifiers.

export const RATE_LIMIT_MAP_CAP = 10_000;

export function pruneRateLimitMap<V>(
  map: Map<string, V>,
  isExpired: (value: V) => boolean,
  cap: number = RATE_LIMIT_MAP_CAP,
): void {
  if (map.size <= cap) return;
  for (const [key, value] of map) {
    if (isExpired(value)) map.delete(key);
  }
  while (map.size > cap) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
