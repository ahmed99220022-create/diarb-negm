// 30-second sanity run before any stage: proves BASE_URL and
// journeys work at trivial load. A GATE, not a demo (Phase3 Team
// C): thresholds fail the run (non-zero exit) if any check or
// request fails — previously k6 exited 0 with every request 500.
// Customer journey runs only when CUSTOMER_TOKEN is supplied
// (pre-seeded staging account); without it /auth/me 401s by design.
//   BASE_URL=http://localhost:3001 k6 run load/k6/smoke.js
// No k6 installed? load/smoke.mjs is the zero-dependency twin.
import { guardBaseUrl, journeys } from './lib.js';

guardBaseUrl();
export const options = {
  vus: 2,
  duration: '30s',
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate==0'],
    http_req_duration: ['p(95)<2000'],
  },
};
export default function () {
  journeys.guest();
  if (__ENV.CUSTOMER_TOKEN) journeys.customer(__ENV.CUSTOMER_TOKEN);
}
