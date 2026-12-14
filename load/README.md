# Load suite — 1k → 100k executable, 250k/500k/1M planned

**No capacity claim lives here.** Localhost numbers share CPU
between generator and server and omit TLS, real RTT, LB and
mobile radios — regression signals only. A stage is "proven"
only by a run against staging shaped like production (LB,
PgBouncer, Redis, replicas, CDN, realistic data volume, TLS),
with generators on separate machines.

## Run (staging only)

```bash
# 0. Zero-dependency smoke (no k6 install; gate, not capacity):
BASE_URL=http://localhost:3001 node load/smoke.mjs

# 1. Bring up the staging-shaped stack
cp infra/compose/.env.example infra/compose/.env   # fill locally
docker compose -f infra/compose/docker-compose.staging.yml up --build

# 2. Smoke, then stages
BASE_URL=http://localhost:3001 k6 run load/k6/smoke.js
BASE_URL=http://localhost:3001 STAGE=1000  k6 run load/k6/main.js
BASE_URL=https://staging.example STAGE=10000 CUSTOMER_TOKEN=... VENDOR_TOKEN=... k6 run load/k6/main.js
# STAGE=50000 / 100000 need distributed generators (below).
```

The suite refuses known production hosts unless
`ALLOW_PROD_LOAD=I_UNDERSTAND` (approved window only).
Tokens come from pre-seeded staging accounts — never real users.

## Model

Concurrent users C, median think 30 s, ~2 API calls/action ⇒
API rps ≈ C/15 typical, ×4 burst. SSE holds 15% of C.
Persona mix: guest 35%, customer 40%, vendor 15%, courier 10%
(tune from real analytics once available).

| Stage | API rps (typical) | SSE held | Generators needed* |
|---:|---:|---:|---|
| 1k | ~67 | 150 | 1 |
| 10k | ~667 | 1.5k | 1–2 |
| 50k | ~3.3k | 7.5k | 4–8 |
| 100k | ~6.7k | 15k | 8–16 |
| 250k | ~17k | 37.5k | 25–50 |
| 500k | ~33k | 75k | 50–100 |
| 1M | ~67k | 150k† | 100–200 |

\* Per generator node ≈ 5–10k held SSE connections or 2–5k API
rps, whichever binds first; multiple source IPs/AZs so generator
port/NIC exhaustion never masquerades as a server limit.
† Full 1M concurrent means ~1M held sockets in reality (every
open app), not 15% — the 15% here is the *active-SSE* slice of
the API-mix model. Connection-fleet sizing (≥20 gateway nodes
at 50k each, ~30 provisioned) is in the architecture addendum.

## 250k / 500k / 1M plan (not runnable from one box)

1. Dedicated generator fleet (table above), multi-region if
   claiming global geography; provider quota pre-approval in
   writing (LB connections, IPs, bandwidth) — the classic
   late-discovered hard cap.
2. Costed test windows: a 4-hour 1M soak is itself a
   significant cloud bill; budget it as activation spend.
3. Legal/ToS clearance so the test is not throttled as an attack.
4. Extrapolate from 100k only for proven-linear components
   (gateway RAM/FD per connection) — never DB write contention,
   hot rows, or fan-out.
5. Per stage also run: 2–4 h soak (RSS slope = gate), 5× spike
   in 5 min, reconnect storm (kill a gateway node/AZ under
   load), chaos (Redis/queue/replica loss at peak), and a
   rolling deploy at 70% peak.

## Gates (all must pass to claim a stage)

p95 API < 300 ms, p99 < 800 ms (checkout p99 < 1.5 s); errors
< 0.1% excluding deliberate shed; ≤70% saturation CPU/FD/RAM on
every tier at peak; DB primary CPU ≤60%, replica lag < 2 s,
pool wait ≈ 0; queue lag < 30 s for order events; reconnect
storm ≥99% resumed ≤2 min with no API cascade; zero correctness
violations (double-booking, negative stock/wallet, duplicate
payment effect); soak RSS growth ≈ 0 after warm-up; cost per
1k concurrent measured and in budget.
