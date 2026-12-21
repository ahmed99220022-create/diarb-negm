# Realtime gateway scale design — SSE first, WebSocket only if bidirectional

**Scope:** local design + test plan only. No production access, no
deploy, no purchase, no flag flipped. Every flag named here defaults
**OFF**; with no new env vars the app behaves exactly as today.
Companion numbers (connection fleet, heartbeat, reconnect-storm
arithmetic) live in the 1M-concurrent architecture addendum §3; this
doc is the realtime-specific contract and the reconnect/isolation
test plan. Nothing here is a capacity claim.

## 1. Current state (verified in code, 2026-12-13; realtime rows re-verified 2026-12-18)

| Piece | Today | Where |
|---|---|---|
| Transport | SSE `GET /push/events`, Bearer JWT, fetch+ReadableStream client (not `EventSource`, so the token never rides a URL) | `backend/src/push/push.module.ts` `PushController.events`; `frontend/index.html` `dnRtConnect` |
| Payload | Signal only `{kind, tag, at}` (<120 B), no title/body/PII; client refetches authorised data | `RealtimeService.emit`, `realtime.spec.ts` |
| Fan-out | In-process `Map<userId, Set<Subject>>`; optional Redis pub/sub (`SCALE_SSE_REDIS`, off) on one channel `dn:sse:events`, origin-echo dropped | `backend/src/scale/pubsub.ts`, `scale-config.ts` |
| Heartbeat | `ping` every 25 s, **one RxJS interval timer per connection, no jitter** | `RealtimeService.stream` |
| Caps | 5 streams/user, 6th evicts oldest **and now really closes its socket** (`event: evicted`, client parks 5 min). **Global per-process ceiling added 2026-12-14 (D-2):** `REALTIME_SSE_MAX_CONNECTIONS` (default 5,000, hard ceiling 50,000, invalid/above-ceiling refuses production boot); over it new connects shed `503` + jittered `Retry-After` 15–30 s (client parks, poll covers), existing streams untouched, own-tab replacement at the per-user cap still admitted (net-zero). No per-IP or per-class cap yet | `RealtimeService.stream`, `realtime-capacity.ts`, `dnRtConnect` |
| Client reconnect | **Full-jitter backoff** `wait = random(0, cap)`, cap 2 s → 30 s, parked via `retryUntil` so the 5 s connect-check cannot defeat it (2026-12-18); 503 shed honours jittered `Retry-After` and parks; 401/403 stops until token changes, logout/account-switch aborts | `dnRtConnect`, `realtime-sse-frontend.spec.ts` |
| Missed events | No event id, no `Last-Event-ID`; **resync on reconnect** (2026-12-18): a successful reconnect (not first connect) runs `dnRtRefresh` immediately (hidden-tab aware, 3 s throttled), so a signal missed during a disconnect self-heals instead of waiting for slow poll (2–4 min, still the fallback) | `dnRtConnect`, `dnRtRefresh`, `realtime-sse-frontend.spec.ts` |
| Auth lifetime | JWT + DB session check at connect, **plus revoke-closes-stream** (2026-12-14): immediate `closeUser` triggers + 15 s batched DB revalidation + bus `__revoke` | `JwtAuthGuard`, `PushController.events`, `realtime-revoke.spec.ts` |
| Redis sub client | Publish client reconnects lazily; **subscribe client resubscribes** after an unexpected socket close / failed subscribe (fixed 1 s delay; jittered delay + bus-health metric still owed, §4). Redis is OFF at stage A, so this only matters once `SCALE_SSE_REDIS` is approved on | `backend/src/scale/redis-resp.ts`, `pubsub.ts` `scheduleResubscribe`, `phase2-track-d-ops.spec.ts` |
| Slow consumer | **Bounded** (Fix E): per-connection coalescing queue (128 events, kind+tag), socket buffered-byte hard cap (`REALTIME_SSE_MAX_BUFFERED_BYTES`, default 256 KiB, never unlimited), slow consumer closed `evicted` after a 10 s grace; drops counted | `realtime-capacity.ts`, `realtime-backpressure.spec.ts` |
| Shutdown | `enableShutdownHooks` (SIGTERM drains HTTP) + SSE drain: stop accepting, close sockets with 'draining' terminal, tabs reconnect jittered + resync, poll covers the gap (signal-only, no data loss). Deploy-under-load at scale NOT TESTED, §7 | `backend/src/main.ts`, `push.module.ts` |
| Server timeouts | `requestTimeout=120s` verified locally (plain Node 24, loopback) **not** to kill a held SSE stream; Railway proxy behaviour NOT TESTED here | `main.ts`; local check 2026-12-13 |

Emitters today: push send, admin role change, recurring jobs — all
`kind:'notification'` signals. Courier GPS is uplink over REST and is
**not** part of this channel.

## 2. Decision: stay SSE; WebSocket is a later, separate question

Traffic is server→client signals only; every client action already
has an authorised REST endpoint. SSE wins on: plain HTTP (LB/CDN/
proxy friendly, no upgrade), auto-reconnect semantics, fetch-client
keeps Bearer auth out of URLs, one-way = smaller attack surface.
WebSocket only becomes justified if a genuinely bidirectional,
low-latency feature lands (in-app chat with typing/presence, courier
position streaming at >1 msg/5 s). If it does, it enters as a
**second channel on the same gateway** (§4) with the same ticket,
caps and isolation — not a rewrite, and SSE stays for notifications.
Do not build WS speculatively: it doubles the protocol test surface
for zero current features.

## 3. Staged path (each stage flag-gated, reversible by flag-off)

| Stage | Shape | Trigger to enter | Flags (all default OFF) |
|---|---|---|---|
| **A. Today** | SSE in API process, 1 replica correct | — | none set |
| **B. Multi-replica API** | 2+ API replicas + Redis bus fan-out; fix §7 gaps 1–4 first | First paid multi-replica deploy | `SCALE_REDIS_ENABLED` + `SCALE_SSE_REDIS` (exist) |
| **C. Separate gateway fleet** | Dedicated connection-holding service behind L4 LB, ~50k conn/node, API publishes to bus only | ~100–250k concurrent, or API deploys dropping sockets becomes the pain (addendum §5) | `SCALE_GATEWAY_ENABLED`, `SCALE_GATEWAY_URL` (proposed, §5) |
| **D. Sharded topics + replay** | Bus sharded by user-hash; optional short replay window | Single-channel fan-out measured hot, or payload stops being signal-only | `SCALE_SSE_SHARDS` (proposed) |

Stage B is the only near-term work and it is mostly gap-fixing, not
new infrastructure. Stage C must not start before stage-B reconnect
evidence exists (§8 gates).

## 4. Gateway contract (stage C; stage B implements the same semantics in-process)

- **Ticket, not session JWT.** API mints a short-lived (60 s),
  single-audience signed ticket (`sub=userId`, `cls=customer|vendor|
  courier|owner`, `exp`, `jti`) via an authenticated endpoint;
  gateway verifies signature locally — **no DB credentials, no DB
  query per connect or per event** on the gateway. Client connects
  with the ticket in an `Authorization` header (fetch client already
  does this); never in a query string (logs).
- **Topic derived, never supplied.** Subscription is `user:<sub>`
  from the ticket claims. A client-supplied userId/topic parameter
  is ignored or rejected — this is the isolation root (§6).
- **Envelope v2** (bus + wire): `{v:2, id, kind, tag, at, origin}`.
  `id` is a per-user monotonic sequence (or ULID) enabling dedupe
  and optional resume; payload stays signal-only. v1 `{kind,tag,at}`
  remains accepted during migration (expand→contract).
- **Heartbeat:** 25–45 s, **per-connection jitter ±20%**, one hashed
  timing wheel per node (no per-connection timers). LB idle timeout
  > 2× heartbeat. Comment-frame or `ping` event, ≤30 B.
- **Backpressure:** per-connection buffered-byte cap (start 64 KB);
  signals coalesce (max 1 pending `notification` signal per user —
  the client refetch makes duplicates worthless); over cap ⇒ drop
  signal, then close with `retry:` hint if still stalled. One
  stalled phone must never grow node memory.
- **Admission:** per-node connection ceiling; over it, `503` +
  `Retry-After` (jittered server-side) instead of accept-then-die.
  Per-user cap stays 5 (evict oldest). Per-class quotas (§6).
- **Drain:** on deploy/SIGTERM stop accepting, send `event: drain`
  with a reconnect window spread over minutes, close sockets in
  jittered batches, exit only when empty or window elapsed. Never
  hard-kill a node holding 50k sockets.
- **Bus:** Redis Streams (or Kafka/NATS at stage D) rather than
  pub/sub if replay is wanted; pub/sub acceptable while payload is
  signal-only **provided** resync-on-reconnect (§5) exists, because
  a lost signal then self-heals. Subscriber must resubscribe with
  backoff+jitter after any drop and expose a health metric —
  silent death (today's gap) is the one unacceptable mode.

## 5. Reconnect protocol (the defining failure mode)

Client (all stages; stage-B work, no gateway needed):

1. **Full-jitter exponential backoff:** `wait = random(0, min(30s,
   2s × 2^attempt))`. Deterministic backoff synchronises a mass
   disconnect into a thundering herd (addendum §3.4: one AZ loss at
   naive retry ≈ 167k induced API rps).
2. **Resync on (re)connect:** immediately after a successful
   reconnect (not first connect), run the same refresh as a signal
   (`dnRtRefresh`, already throttled to 3 s and hidden-tab aware).
   This closes the missed-signal gap without replay machinery —
   correct because the payload is a signal, not data.
3. **Honour `Retry-After`** on 429/503 (plus own jitter); 401/403
   keeps today's stop-until-token-changes; token change / logout
   aborts immediately (already true).
4. **Dedupe** by envelope `id` once v2 lands; until then the 3 s
   refresh throttle already bounds duplicate work.

Server: admission `503 + Retry-After` under saturation; accept-rate
limiting per node; pre-warmed headroom ≥ largest node/AZ share;
snapshot/refetch endpoints served from cache so a reconnect wave
does not stampede the DB (the refresh fan-out is the real load:
notifications + orders + tasks + tickets per client).

## 6. Isolation

- **Per-user:** topic from ticket/JWT only; emit reaches owner only;
  cap eviction touches only that user. Proven today by
  `realtime-gateway-isolation.spec.ts` (50-user fan-out, eviction,
  unsubscribe cleanup, bus frame filtering).
- **Per-class bulkheads:** customer / vendor / courier / owner get
  separate quotas (and at stage C, separate node pools if needed).
  A vendor-dashboard stampede or a courier-GPS flood must not starve
  customer order signals. Owner class is tiny and highest priority.
- **Per-vendor:** a single huge vendor's employees are many users —
  add a per-vendor connection budget at stage C so one tenant cannot
  consume a node's quota.
- **Revocation:** logout / password change / account disable /
  impersonation end must close open streams. Stage B: periodic
  session revalidation (e.g. every 5 min, jittered) or a
  `session-revoked` bus event keyed by user; stage C: short ticket
  TTL + revocation list checked on heartbeat tick. Signal-only
  payload lowers, but does not remove, this requirement.
- **Network identity:** Egyptian carrier CGNAT ⇒ never cap or
  rate-limit by IP alone; IP is one signal beside user/device/class.
- **Payload discipline is isolation:** no titles, bodies, phone
  numbers, amounts, or other users' ids on the wire or the bus —
  asserted by key-set test; any new `kind` needs the same review.
- **Bus trust:** every replica/gateway sees every event on the
  single channel today (userIds included). Internal-only, but stage
  D sharding by user-hash bounds both load and blast radius; bus
  credentials are per-service, gateway gets subscribe-only.

## 7. Known gaps, in fix order (stage B prerequisites)

Classified 2026-12-18 against the code (ported 2026-12-21 onto a
base that has since implemented more of them): the former todos in
`realtime-gateway-isolation.spec.ts` are now executable tests
('realtime gateway gaps — implemented'). What remains below is
scale-stage work, not single-replica (stage A) launch blockers —
the single process is bounded by the global ceiling + per-user
and per-class caps + jittered `Retry-After` shed, the payload is
signal-only, and slow polling covers any shed/dropped tab, so
none of it can lose data or grow memory unboundedly today. Do not
flip `SCALE_*` flags, add replicas, or claim million-concurrent
capacity on the strength of these local tests.

1. ~~Client backoff has no jitter (§5.1).~~ Done 2026-12-18:
   full jitter `random(0, cap)`, cap 2 s→30 s, `retryUntil` park
   (`realtime-sse-frontend.spec.ts`).
2. ~~No resync-on-reconnect (§5.2).~~ Done 2026-12-18:
   reconnect runs `dnRtRefresh` immediately (not first connect).
3. ~~Redis subscriber never resubscribes.~~ Done earlier
   (`scheduleResubscribe`, `phase2-track-d-ops.spec.ts` proves a
   second SUBSCRIBE after the socket is killed). Still owed
   before a multi-replica claim: jittered resubscribe delay +
   bus-health metric (§4); real-Redis failover NOT TESTED.
4. ~~Open streams survive revocation (§6).~~ Done 2026-12-14
   (`realtime-revoke.spec.ts`).
5. ~~No global/per-class admission cap, no `503 + Retry-After`.~~
   Global per-process cap + shed done 2026-12-14 (D-2,
   `realtime-global-cap.spec.ts`); client honours `Retry-After`
   and parks. Per-class quotas implemented since (admission
   classes with quota fractions in `push.module.ts`, proven by
   'per-class admission quotas' in
   `realtime-gateway-isolation.spec.ts`).
6. ~~No slow-consumer byte cap/coalescing.~~ Done (Fix E,
   `realtime-backpressure.spec.ts`).
7. Per-connection heartbeat timers, unjittered. (Not one of the
   seven todos; stage-C timing-wheel work, §4.)
8. ~~No graceful SSE drain on deploy.~~ Implemented since:
   drain stops accepting and closes sockets with a 'draining'
   terminal so tabs reconnect jittered (proven by 'graceful
   drain' in `realtime-gateway-isolation.spec.ts`); deploy-under-
   load at multi-replica scale remains NOT TESTED.
9. **No admission token / accept-rate limiting** (the
   `Retry-After` half is done both sides). Activation
   condition: before multi-replica/gateway scale, where a
   reconnect wave must be shaped across nodes.

The implementing changes converted the former `it.todo` gaps in
`realtime-gateway-isolation.spec.ts` into executable tests; item
9 (admission token / accept-rate) and the §4 scale polish remain
open scale-stage gates.

## 8. Reconnect / isolation test plan

**Already executable locally (flag-off, loopback only):**
`realtime.spec.ts` (owner-only <50 ms, cap 5, signal even without
VAPID), `realtime-sse-frontend.spec.ts` (client wiring, backoff,
401 stop, poll fallback), `scale.spec.ts` (flag-off defaults, bus
wiring, fake-Redis RESP), `realtime-gateway-isolation.spec.ts`
(flag-off bus null, 50-user isolation + payload key-set, eviction
isolation, unsubscribe cleanup, 25 s heartbeat, bus drops
own-origin/malformed/shapeless frames, delivers remote to owner
only) + executable gap tests (§7, classified 2026-12-18, ported 2026-12-21).

**To add with each gap fix (unit/integration, local):**
jitter distribution bounds (seeded RNG, wait ∈ [0, cap], mean ≈
cap/2); resync fires once per reconnect and not on first connect,
respecting hidden-tab + 3 s throttle; fake-Redis kill/restart ⇒
subscriber resubscribes and delivery resumes, health flag flips;
revocation closes streams ≤ revalidation interval; admission cap ⇒
503 + `Retry-After` and existing streams unaffected (**done D-2**: unit + real-HTTP loopback proof in `realtime-global-cap.spec.ts`); slow consumer
(non-reading socket) ⇒ coalesce then close, node memory flat;
drain ⇒ new connects refused, existing get `drain` + spread closes.

**Two-replica integration (staging-shaped, local compose):**
event created on replica A reaches tab on B; kill B ⇒ client
reconnects to A and resyncs; kill Redis ⇒ local delivery + poll,
no crash, alarm fires; kill API replica holding sockets ⇒
reconnect wave shape measured (accept rate, refresh rps, DB pool
wait), not just "it reconnected".

**Load/chaos (staging only, per `load/README.md` gates):**
held-connection stages 1k→10k→50k→100k (SSE slice + full-socket
model), reconnect storm (kill node, then AZ share), deploy under
70% peak, 2–4 h soak (RSS slope, FD count, timer count), hot-topic
fan-out (one vendor, 10k watchers, coalescing on), slow-consumer
mix (5% stalled sockets). Gates: ≥99% clients resumed ≤2 min, no
API-tier cascade, error <0.1% excl. deliberate shed, ≤70%
CPU/FD/RAM saturation, zero cross-user deliveries (asserted in the
generator, not eyeballed), cost per 1k concurrent recorded.
250k/500k/1M remain planned-not-claimed until distributed-generator
evidence exists.

**Adversarial isolation:** forged/expired ticket, ticket for user A
with topic parameter for user B, replayed ticket after `jti` use,
class escalation in claims, oversized/malformed bus frames,
connection flood from one user/device/vendor, heartbeat starvation
attempt. All must fail closed with no other user's signal observed.

## 9. Flags & rollback

Existing: `SCALE_REDIS_ENABLED`, `SCALE_SSE_REDIS` (master + sub-flag
+ valid `REDIS_URL`, else in-process fallback + boot warning —
verified). Proposed (stage C/D, not implemented): 
`SCALE_GATEWAY_ENABLED`, `SCALE_GATEWAY_URL`, `SCALE_SSE_SHARDS`.
Rollback lever at every stage is flag-off → today's in-process SSE
+ slow poll; no schema change is required by any stage above, so
rollback never needs a destructive migration. Flipping any flag in
production is a paid-activation step needing Ahmed's separate
explicit approval (`docs/global-scale-activation-checklist.md`).

## 10. Open decisions (not blocking stage B)

- Session-expiry policy interacts with §6 revocation cadence —
  Ahmed's call, already tracked elsewhere; gateway ticket TTL is
  independent of it.
- Whether courier GPS ever needs WS uplink (§2) — decide from real
  courier-frequency data, not speculation.
- Gateway implementation language at stage C (tuned Node vs Go) —
  decide from stage-B per-connection memory measurements.

**NOT TESTED:** live-browser reconnect behaviour (full-jitter distribution and resync-on-reconnect are pinned by frontend string tests + code review, not yet observed in a real browser disconnect/reconnect), Railway/proxy idle-timeout behaviour on held SSE,
real Redis failover, multi-replica delivery on staging, any
connection count above local unit scale, mobile-radio reconnect
behaviour. No capacity number in this doc is measured evidence.
