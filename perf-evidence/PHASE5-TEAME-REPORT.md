# Phase5/6 Team E — load smoke + failure injection (candidate 1b27387)

LOCAL ONLY. Candidate `1b2738757fe497834abb04a0ceb227c2dc70b3ba`
verified in `~/workspace/diarb-negm-8752c9c-chain-order-fix-20261214`;
work in own worktree `~/workspace/diarb-negm-phase5-teamE-1b27387`,
branch `phase5/teamE-load-failure-1b27387`. Own throwaway PG 16 on
127.0.0.1:5597 (`/var/tmp/pg-p5e-data`, DB `diarb_p5e`, synthetic
seed only, `uuid_generate_v4()` shim = `gen_random_uuid()`), API
:3597, scheduler OFF, SSE cap 10 (boot env), platform backup
enabled locally only with `BACKUP_APP_COMMIT=<candidate>`, rate
limits at local ceilings (12000/6000), **session cap UNSET / idle
OFF** (env explicitly unset). No prod target/push/deploy/purchase/
backup activation. Live baseline untouched.

**No capacity claim.** Generator + API + DB share one contended VM
(load avg 1.6–8.4 during runs). rps/latency = regression and
failure-behaviour signals only. Staging stage gates remain
p95<300 ms / p99<800 ms / errors<0.1% (`load/README.md`), unproven
at 1k/10k/50k/100k; 250k–1M planned only.

## Deliverable

`load/failure.mjs` (zero-dep, **loopback-only** — refuses any
non-loopback `BASE_URL` exit 2, verified vs staging.example;
`load/smoke.mjs` prod-host refusal re-verified exit 2) +
`load/README.md` failure/staged-execution sections. Predefined
gates are constants in the harness and printed in its JSON:
baseline 0 errors, p95<2000, p99<4000 (local contended box);
SSE exact cap held + excess 503/`Retry-After` 15–30 + slot frees;
queue shed>0 + dedupe + drain + poison dead-letters; DB-slow
health p95<1000, no hang >12 s, clean recovery; DB-down health
200 / ready 503 / authed 503 (not 500) bounded, recovery ≤30 s
without API restart; worker `kill -9` mid-load bounded, restart
ready ≤60 s; backup-under-load dump+restore-list OK, platform
backup `ready`, load errors <1%. Each load phase records
p50/p95/p99/max, statuses/errors, API RSS peak + CPU-tick delta,
DB conns/active/size.

## Results — two consecutive full runs, both exit 0 (allPass)

| phase | run 1 | run 2 | verdict |
|---|---|---|---|
| smoke (`load/smoke.mjs`) | 100 req c10, 0 fail, p95 703, p99 822, 44 rps | 200 req c20, 0 fail, p95 480, p99 690, 95 rps | PASS |
| baseline 300 req c20 mixed guest+`/auth/me` | 0 err, p50 173/p95 483/p99 647/max 694 ms, 97 rps, RSS peak 206 MB, CPU Δ77 ticks, DB 11 conns/12.4 MB | 0 err, p50 195/p95 509/p99 688/max 926, 87 rps, RSS 214 MB, CPU Δ69, DB 11/12.6 MB | PASS |
| SSE shed (cap 10, 15 attempted, 3 users) | held 10/10, shed 5×503, Retry-After in 15–30, reopen 200 after close | identical | PASS |
| queue backlog (compiled `InProcessQueue`, conc 2, maxPending 50, 90 enqueues) | accepted 52, shed 38, dedupe hit, done 52, dead 1 (poison, after retries), drain 1994 ms | accepted 52, shed 38, done 52, dead 1, drain 2284 ms | PASS |
| DB slow (4 s ACCESS EXCLUSIVE lock on `users`) | health p95 198 ms; 10×`/auth/me` all 200, max 3713 ms (waited out lock, no hang); recovery 100 req 0 err | health p95 42 ms; max 3668 ms; recovery 0 err | PASS |
| backup under load (400 req c20 + `pg_dump -Fc`; then 300 req + platform backup POST) | dump 342,511 B, `pg_restore --list` 573 entries, load 0 err p95 478, RSS peak 243 MB; platform 201 `ready`, 58,263 B, 82 tables, 362 rows, load 0 err p95 483 | dump 724,291 B (incl. run-1 backup chunks), list 573, load 0 err p95 728; platform 201 `ready`, 59,713 B, 82 tables, 379 rows, load 0 err p95 805 | PASS |
| DB down (`pg_ctl -m immediate stop`) | `/health` 200, `/health/ready` 503, `/auth/me` 503 in 4 ms; PG restart → ready 200 in 300 ms, **same API pid**, recovery 0 err | 200/503/503 in 46 ms; ready in 299 ms, same pid, 0 err | PASS |
| worker crash (`kill -9` API mid-load, 200 req c20) | in-flight 111×200 + 89×conn-fail, max 238 ms (no hangs); restart ready 7147 ms; pre-crash token `/auth/me` 200; recovery 150 req 0 err | 128×200 + 72×fail, max 177 ms; ready 10120 ms; old token 200; recovery 0 err | PASS |

## Findings / defects

- **No product defect found.** One initial FAIL was harness/boot
  config, not code: platform backup create returned 500
  «إصدار التطبيق مش معروف» because `BACKUP_APP_COMMIT` (or
  Railway/build SHA) was unset — fail-closed by design
  (`backup.service.ts appCommit()`). Setting it to the candidate
  SHA locally → 201 `ready` both runs. Documented in harness
  header + README so the next team does not rediscover it.
- Two harness bugs found & fixed during bring-up (SSE held-stream
  detection — fetch resolves on headers; missed child `close`
  event hanging the DB-slow phase; poison enqueue while queue
  full). Final harness is the committed version; both evidence
  runs used it.
- DB-slow behaviour note: authed requests **wait out** a 4 s lock
  (statement_timeout 30 s, pool checkout 5 s) rather than shedding
  — bounded and correct here, but a >5 s stall will convert queued
  checkouts to 503+Retry-After (pool-timeout mapping) and a >30 s
  query is killed by statement_timeout. Staging failure matrix
  should probe the 5 s/30 s knees explicitly.
- Queue proof scope: `SCALE_QUEUE_ENABLED` is OFF by default and
  was OFF in the API; the backlog phase proves the bounded
  in-process primitive (shed/dedupe/retry/DLQ). Redis reliable
  queue + separate worker fleet remain staging-only proof.
- RSS: baseline peak ~206–214 MB, backup-under-load peak
  243–245 MB on this seed; no soak run, leak neither proven nor
  excluded.

## Staged plan (executable design, in `load/README.md`)

1k→10k→50k→100k: per stage preflight (staging-shaped stack,
separate generators, quotas, abort thresholds) → smoke → k6
ramp/hold (`STAGE=<n>`) → 2–4 h soak + 5× spike → failure matrix
at 70% peak (replica kill/reconnect storm, worker kill, Redis
loss, DB failover, lock injection incl. 5 s/30 s knees,
backup+restore-to-scratch under load, rolling deploy) → exit only
on all gates twice consecutively + cost/1k recorded. 250k/500k/1M:
planned only (generator fleet 25–200 nodes, provider quotas,
costed windows, legal/ToS) — no extrapolation for DB contention/
hot rows/fan-out, no capacity claim from localhost.

## NOT RUN / residual

k6 stages (no k6 binary + no staging), soak, Redis queue, DB
failover/replica lag, multi-replica SSE/reconnect storm, TLS/LB/
CDN path, realistic data volume (seed DB 12.4 MB), full jest/
python/chromium (integration gate owns; targeted specs below).

Targeted specs PASS: `scale` + `realtime-global-cap` +
`backup-math` = 3 suites, 60/60 (`--maxWorkers=1 --no-cache`;
`/var/tmp` tmpfs was 100% full from other teams, jest cache
redirected). `nest build` PASS before boot.
