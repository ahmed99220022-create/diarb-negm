// News single-flight detach/cap synthetic regressions (2026-12-23).
// Mock req/res only — no DB/network. Downstream is a controllable
// deferred per upstream call so invalidation can land mid-flight.
import { EventEmitter } from 'events';
import { httpPerfMiddleware, PublicResponseCache } from './http-cache';

class MockRes extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  body = '';
  private headers = new Map<string, string>();
  getHeader(n: string) {
    return this.headers.get(n.toLowerCase());
  }
  setHeader(n: string, v: string) {
    this.headers.set(n.toLowerCase(), v);
    return this;
  }
  removeHeader(n: string) {
    this.headers.delete(n.toLowerCase());
    return this;
  }
  writeHead(code: number) {
    this.statusCode = code;
    return this;
  }
  write() {
    return true;
  }
  end(chunk?: unknown, cb?: unknown) {
    if (typeof chunk === 'string') this.body = chunk;
    else if (Buffer.isBuffer(chunk)) this.body = chunk.toString();
    this.headersSent = true;
    const done = typeof chunk === 'function' ? chunk : cb;
    setImmediate(() => {
      this.emit('finish');
      if (typeof done === 'function') (done as () => void)();
    });
    return this;
  }
}

interface Upstream {
  url: string;
  res: MockRes;
  respond: (body: string, status?: number) => void;
}

function harness() {
  const cache = new PublicResponseCache();
  const mw = httpPerfMiddleware({ cache });
  const upstream: Upstream[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const request = (method: string, url: string) => {
    const req: Record<string, unknown> = {
      method,
      path: url.split('?')[0],
      url,
      headers: {},
    };
    const res = new MockRes();
    mw(req as never, res as never, () => {
      // Count GET leaders only — mutations are not single-flight.
      if (method === 'GET') {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
      }
      const up: Upstream = {
        url,
        res,
        respond: (body, status = 200) => {
          if (method === 'GET') concurrent--;
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(body);
        },
      };
      upstream.push(up);
    });
    return res;
  };
  const flush = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
  };
  const mutate = async (url = '/news') => {
    const res = request('POST', url);
    upstream[upstream.length - 1].respond('{}');
    await flush();
    return res;
  };
  return {
    cache,
    upstream,
    request,
    flush,
    mutate,
    maxConcurrent: () => maxConcurrent,
  };
}

describe('news single-flight detach + cap', () => {
  it('N1: post-invalidation request leads fresh, stale leader neither stored nor public', async () => {
    const h = harness();
    const leader = h.request('GET', '/news');
    expect(h.upstream).toHaveLength(1);
    await h.mutate('/news');
    const waiter = h.request('GET', '/news');
    // Must NOT join the pre-invalidation leader: a second upstream.
    expect(h.upstream).toHaveLength(3); // leader + mutation + fresh
    h.upstream[2].respond('FRESH');
    await h.flush();
    expect(waiter.body).toBe('FRESH');
    h.upstream[0].respond('OLD');
    await h.flush();
    expect(leader.body).toBe('OLD');
    expect(leader.getHeader('Cache-Control')).toContain('no-store');
    const again = h.request('GET', '/news');
    await h.flush();
    expect(again.body).toBe('FRESH');
    expect(again.getHeader('X-Cache')).toBe('HIT');
    expect(h.upstream).toHaveLength(3);
  });

  it('S11: detached leaders capped at 2 concurrent per key; excess waits, never joins old', async () => {
    const h = harness();
    const r1 = h.request('GET', '/news');
    await h.mutate('/news');
    const r2 = h.request('GET', '/news');
    await h.mutate('/news');
    const r3 = h.request('GET', '/news');
    const r4 = h.request('GET', '/news');
    await h.flush();
    // 2 leaders + 2 mutations; r3/r4 wait instead of stampeding.
    expect(h.upstream).toHaveLength(4);
    expect(h.maxConcurrent()).toBeLessThanOrEqual(2);
    h.upstream[0].respond('OLD1');
    await h.flush();
    // One slot freed: exactly one of r3/r4 leads, the other joins it.
    expect(h.upstream).toHaveLength(5);
    h.upstream[2].respond('OLD2');
    h.upstream[4].respond('FRESH3');
    await h.flush();
    expect(r1.body).toBe('OLD1');
    expect(r2.body).toBe('OLD2');
    expect(r3.body).toBe('FRESH3');
    expect(r4.body).toBe('FRESH3');
    expect(h.maxConcurrent()).toBeLessThanOrEqual(2);
  });

  it('S11 loop: 10 invalidations during slow GETs keep concurrency <= 2', async () => {
    const h = harness();
    const bodies: MockRes[] = [h.request('GET', '/news')];
    for (let i = 0; i < 10; i++) {
      await h.mutate('/news');
      bodies.push(h.request('GET', '/news'));
    }
    await h.flush();
    expect(h.maxConcurrent()).toBeLessThanOrEqual(2);
    // Drain: respond to every upstream GET as it appears.
    let answered = 0;
    for (let round = 0; round < 30; round++) {
      const gets = h.upstream.filter((u) => u.res.body === '');
      if (!gets.length) break;
      for (const u of gets) u.respond(`B${answered++}`);
      await h.flush();
    }
    await h.flush();
    for (const b of bodies) expect(b.body).not.toBe('');
    expect(h.maxConcurrent()).toBeLessThanOrEqual(2);
  });

  it('S9/S5: detach matches explicit flight.path — /news query variant detached, /vendors untouched', async () => {
    const h = harness();
    h.request('GET', '/news?limit=5');
    h.request('GET', '/vendors');
    await h.mutate('/news');
    const newsWaiter = h.request('GET', '/news?limit=5');
    const vendorsWaiter = h.request('GET', '/vendors');
    await h.flush();
    // news led fresh (new upstream), vendors joined its leader.
    const getUrls = h.upstream.map((u) => u.url);
    expect(getUrls.filter((u) => u.startsWith('/news?'))).toHaveLength(2);
    expect(getUrls.filter((u) => u === '/vendors')).toHaveLength(1);
    h.upstream.find((u) => u.url === '/vendors')!.respond('VENDORS');
    h.upstream.filter((u) => u.url.startsWith('/news?'))[1].respond('FRESH');
    h.upstream.filter((u) => u.url.startsWith('/news?'))[0].respond('OLD');
    await h.flush();
    expect(newsWaiter.body).toBe('FRESH');
    expect(vendorsWaiter.body).toBe('VENDORS');
  });

  it('S10: detached leader finishing late does not evict the fresh leader (identity cleanup)', async () => {
    const h = harness();
    h.request('GET', '/news');
    await h.mutate('/news');
    const fresh = h.request('GET', '/news');
    h.upstream[0].respond('OLD');
    await h.flush();
    const joiner = h.request('GET', '/news');
    await h.flush();
    // Joiner waits on the fresh leader — no third upstream GET.
    expect(h.upstream.filter((u) => u.url === '/news')).toHaveLength(3); // 2 GET + 1 POST
    h.upstream[2].respond('FRESH');
    await h.flush();
    expect(fresh.body).toBe('FRESH');
    expect(joiner.body).toBe('FRESH');
  });

  it('S15/S16: invalidation detach is synchronous; simultaneous joiners share one fresh leader', async () => {
    const h = harness();
    h.request('GET', '/news');
    h.request('GET', '/news?limit=5');
    // Mutation finish handler must detach both variants in the same
    // tick — requests issued immediately after see no old leader.
    const post = h.request('POST', '/news');
    void post;
    h.upstream[2].respond('{}');
    await h.flush(2);
    const a = h.request('GET', '/news');
    const b = h.request('GET', '/news');
    const c = h.request('GET', '/news?limit=5');
    // Same tick: a leads, b joins a (no upstream), c leads its variant.
    const gets = h.upstream.filter((u) => u.url.startsWith('/news'));
    expect(gets).toHaveLength(5); // 2 old + POST + a + c
    h.upstream[3].respond('FRESH');
    h.upstream[4].respond('FRESH5');
    h.upstream[0].respond('OLD');
    h.upstream[1].respond('OLD5');
    await h.flush();
    expect(a.body).toBe('FRESH');
    expect(b.body).toBe('FRESH');
    expect(c.body).toBe('FRESH5');
  });

  it('remote clear() (main.ts replica path) also detaches flights', async () => {
    const h = harness();
    h.request('GET', '/news');
    h.cache.clear();
    const waiter = h.request('GET', '/news');
    expect(h.upstream).toHaveLength(2);
    h.upstream[1].respond('FRESH');
    h.upstream[0].respond('OLD');
    await h.flush();
    expect(waiter.body).toBe('FRESH');
    const again = h.request('GET', '/news');
    await h.flush();
    expect(again.body).toBe('FRESH');
    expect(h.upstream).toHaveLength(2);
  });

  it('leader error wakes waiter to lead fresh; error not cached', async () => {
    const h = harness();
    const leader = h.request('GET', '/news');
    const waiter = h.request('GET', '/news');
    h.upstream[0].respond('BOOM', 500);
    await h.flush();
    expect(leader.body).toBe('BOOM');
    expect(h.upstream).toHaveLength(2);
    h.upstream[1].respond('FRESH');
    await h.flush();
    expect(waiter.body).toBe('FRESH');
  });
});
