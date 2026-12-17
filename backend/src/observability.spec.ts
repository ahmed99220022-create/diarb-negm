import { EventEmitter } from 'events';
import {
  saneRequestId,
  observabilityMiddleware,
  observabilitySnapshot,
  resetObservabilityForTest,
} from './observability';

function run(
  headers: Record<string, string>,
  status: number,
  url = '/vendors?token=secret',
) {
  const req: {
    headers: Record<string, string>;
    method: string;
    url: string;
    path: string;
    requestId?: string;
  } = { headers, method: 'GET', url, path: url.split('?')[0] };
  const resHeaders: Record<string, string> = {};
  const res = Object.assign(new EventEmitter(), {
    statusCode: status,
    headers: resHeaders,
    setHeader(k: string, v: string) {
      resHeaders[k] = v;
    },
  });
  let nexted = false;
  observabilityMiddleware()(req, res, () => {
    nexted = true;
  });
  res.emit('finish');
  res.emit('close'); // must not double-count
  return { req, res, nexted };
}

describe('observability (ultimate-infra)', () => {
  beforeEach(() => resetObservabilityForTest());

  it('accepts only bounded, log-safe inbound request ids', () => {
    expect(saneRequestId('abc-12345')).toBe('abc-12345');
    expect(saneRequestId('x')).toBeNull();
    expect(saneRequestId('bad id\n[http-500] forged')).toBeNull();
    expect(saneRequestId('a'.repeat(65))).toBeNull();
    expect(saneRequestId(undefined)).toBeNull();
  });

  it('echoes a sane inbound id, generates one otherwise, counts once', () => {
    const a = run({ 'x-request-id': 'trace-1234' }, 200);
    expect(a.nexted).toBe(true);
    expect(a.res.headers['X-Request-Id']).toBe('trace-1234');
    expect(a.req.requestId).toBe('trace-1234');
    const b = run({}, 503);
    expect(b.res.headers['X-Request-Id']).toMatch(/^[0-9a-f-]{36}$/);
    const snap = observabilitySnapshot();
    expect(snap.requests).toBe(2);
    expect(snap.errors5xx).toBe(1);
    expect(snap.byClass).toMatchObject({ '2xx': 1, '5xx': 1 });
    expect(snap.uptimeSec).toBeGreaterThanOrEqual(0);
    expect(snap.memoryRssMb).toBeGreaterThan(0);
  });
});
