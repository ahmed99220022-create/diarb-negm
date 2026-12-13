// 30-second sanity run before any stage: proves BASE_URL,
// tokens and journeys work at trivial load.
//   BASE_URL=http://localhost:3001 k6 run load/k6/smoke.js
import { guardBaseUrl, journeys } from './lib.js';

guardBaseUrl();
export const options = { vus: 2, duration: '30s' };
export default function () {
  journeys.guest();
  journeys.customer(__ENV.CUSTOMER_TOKEN);
}
