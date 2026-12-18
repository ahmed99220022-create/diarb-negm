// Diarb Negm load suite — stages 1k -> 100k concurrent.
//   BASE_URL=http://localhost:3001 STAGE=1000 k6 run load/k6/main.js
//   BASE_URL=https://staging.example STAGE=100000 \
//     CUSTOMER_TOKEN=... VENDOR_TOKEN=... k6 run load/k6/main.js
//
// Model: concurrent users C, median think time 30s, ~2 API calls
// per action. API scenarios use arrival-rate executors sized
// C/30*2 rps; the SSE scenario holds C*0.15 connections.
// 250k/500k/1M are PLANNED, not runnable from one box — see
// load/README.md for generator fleet + quota requirements.
//
// Tokens: pre-seeded staging accounts only. Never production
// credentials, never real user data.
import { sleep } from 'k6';
import { guardBaseUrl, journeys } from './lib.js';

const STAGE = Number(__ENV.STAGE || 1000);
const STAGES = [1000, 10000, 50000, 100000];
if (!STAGES.includes(STAGE)) {
  throw new Error(
    `STAGE must be one of ${STAGES.join('/')} (250k+ needs the distributed plan in load/README.md)`,
  );
}
guardBaseUrl();

const apiRps = Math.round((STAGE / 30) * 2); // typical think time
const sseVus = Math.round(STAGE * 0.15);
const ramp = __ENV.RAMP || '2m';
const hold = __ENV.HOLD || '5m';

export const options = {
  scenarios: {
    api_mix: {
      executor: 'ramping-arrival-rate',
      startRate: Math.max(1, Math.round(apiRps * 0.1)),
      timeUnit: '1s',
      preAllocatedVUs: Math.min(2000, Math.max(50, Math.round(apiRps / 2))),
      maxVUs: Math.min(10000, Math.max(200, apiRps * 2)),
      stages: [
        { target: apiRps, duration: ramp },
        { target: apiRps, duration: hold },
        { target: 0, duration: '1m' },
      ],
      exec: 'apiMix',
    },
    sse_hold: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { target: sseVus, duration: ramp },
        { target: sseVus, duration: hold },
        { target: 0, duration: '1m' },
      ],
      exec: 'sseHold',
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    // Gates from the architecture addendum §6.3. Scoped to
    // api_mix (Phase3 Team C): SSE holds end in client timeouts
    // by design, and counting them in the global failure/check
    // rates made the gate unpassable-or-meaningless. SSE success
    // is judged by held-connection count + reconnect behaviour in
    // the stage report, not by http_req_failed.
    'http_req_duration{scenario:api_mix}': ['p(95)<300', 'p(99)<800'],
    'http_req_failed{scenario:api_mix}': ['rate<0.001'],
    'checks{scenario:api_mix}': ['rate>0.999'],
  },
};

function think() {
  // Lognormal-ish think time, median ~30s, tail to bursts.
  const base = Number(__ENV.THINK_SEC || 30);
  sleep(Math.max(1, base * (0.3 + Math.random() * 1.4)));
}

export function apiMix() {
  const r = Math.random();
  if (r < 0.35) journeys.guest();
  else if (r < 0.75) journeys.customer(__ENV.CUSTOMER_TOKEN);
  else if (r < 0.9) journeys.vendor(__ENV.VENDOR_TOKEN);
  else journeys.courier(__ENV.COURIER_TOKEN);
  think();
}

export function sseHold() {
  journeys.sseHold(__ENV.CUSTOMER_TOKEN);
}
