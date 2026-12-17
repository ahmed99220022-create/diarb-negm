// Launch-gate audit: GLOBAL_RATE_LIMIT_IP/USER were uncapped — a
// harness value (huge / Infinity) silently disabled the global
// flood cap, including in production. The env resolver and the
// middleware itself now clamp to hard ceilings and fall back to
// the defaults on invalid values; prod-env.spec.ts covers the
// production boot refusal for above-ceiling/invalid values.
import {
  globalRateLimitMiddleware,
  resolveGlobalRateLimits,
  GLOBAL_RATE_LIMIT_IP_DEFAULT,
  GLOBAL_RATE_LIMIT_USER_DEFAULT,
  GLOBAL_RATE_LIMIT_IP_MAX,
  GLOBAL_RATE_LIMIT_USER_MAX,
} from './rate-limit-window';

describe('resolveGlobalRateLimits (capped env tuning)', () => {
  it('defaults when unset or blank', () => {
    const d = {
      ipLimit: GLOBAL_RATE_LIMIT_IP_DEFAULT,
      userLimit: GLOBAL_RATE_LIMIT_USER_DEFAULT,
    };
    expect(resolveGlobalRateLimits({})).toEqual(d);
    expect(
      resolveGlobalRateLimits({
        GLOBAL_RATE_LIMIT_IP: '  ',
        GLOBAL_RATE_LIMIT_USER: '',
      }),
    ).toEqual(d);
  });

  it('valid in-range values pass through (harness raise + tightening)', () => {
    expect(
      resolveGlobalRateLimits({
        GLOBAL_RATE_LIMIT_IP: '5000',
        GLOBAL_RATE_LIMIT_USER: '300',
      }),
    ).toEqual({ ipLimit: 5000, userLimit: 300 });
    expect(
      resolveGlobalRateLimits({
        GLOBAL_RATE_LIMIT_IP: String(GLOBAL_RATE_LIMIT_IP_MAX),
        GLOBAL_RATE_LIMIT_USER: String(GLOBAL_RATE_LIMIT_USER_MAX),
      }),
    ).toEqual({
      ipLimit: GLOBAL_RATE_LIMIT_IP_MAX,
      userLimit: GLOBAL_RATE_LIMIT_USER_MAX,
    });
  });

  it('above-ceiling / Infinity values clamp to the ceiling, never unlimited', () => {
    expect(
      resolveGlobalRateLimits({
        GLOBAL_RATE_LIMIT_IP: '999999999',
        GLOBAL_RATE_LIMIT_USER: 'Infinity',
      }),
    ).toEqual({
      ipLimit: GLOBAL_RATE_LIMIT_IP_MAX,
      userLimit: GLOBAL_RATE_LIMIT_USER_MAX,
    });
    expect(
      resolveGlobalRateLimits({
        GLOBAL_RATE_LIMIT_IP: '1e999', // Number -> Infinity
        GLOBAL_RATE_LIMIT_USER: String(GLOBAL_RATE_LIMIT_USER_MAX + 1),
      }),
    ).toEqual({
      ipLimit: GLOBAL_RATE_LIMIT_IP_MAX,
      userLimit: GLOBAL_RATE_LIMIT_USER_MAX,
    });
  });

  it('disabling/invalid values fall back to defaults, never to unlimited', () => {
    for (const bad of ['0', '-1', 'abc', 'NaN']) {
      expect(
        resolveGlobalRateLimits({
          GLOBAL_RATE_LIMIT_IP: bad,
          GLOBAL_RATE_LIMIT_USER: bad,
        }),
      ).toEqual({
        ipLimit: GLOBAL_RATE_LIMIT_IP_DEFAULT,
        userLimit: GLOBAL_RATE_LIMIT_USER_DEFAULT,
      });
    }
  });

  it('fractional values floor, with a floor of 1', () => {
    expect(
      resolveGlobalRateLimits({
        GLOBAL_RATE_LIMIT_IP: '2500.9',
        GLOBAL_RATE_LIMIT_USER: '0.5',
      }),
    ).toEqual({ ipLimit: 2500, userLimit: 1 });
  });
});

describe('globalRateLimitMiddleware (ceiling enforced at the middleware)', () => {
  function run(
    mw: ReturnType<typeof globalRateLimitMiddleware>,
    times: number,
  ) {
    let nexted = 0;
    let lastStatus = 0;
    for (let i = 0; i < times; i++) {
      interface MockRes {
        set: () => undefined;
        status: (s: number) => MockRes;
        json: () => MockRes;
      }
      const res: MockRes = {
        set: () => undefined,
        status: (s: number) => {
          lastStatus = s;
          return res;
        },
        json: () => res,
      };
      mw(
        { path: '/vendors', method: 'GET', ip: '1.2.3.4', headers: {} },
        res,
        () => {
          nexted++;
        },
      );
    }
    return { nexted, lastStatus };
  }

  it('an Infinity/huge option still caps at the ceiling', () => {
    const mw = globalRateLimitMiddleware({
      ipLimit: Number.POSITIVE_INFINITY,
      userLimit: 999_999_999,
    });
    const r = run(mw, GLOBAL_RATE_LIMIT_IP_MAX + 1);
    expect(r.nexted).toBe(GLOBAL_RATE_LIMIT_IP_MAX);
    expect(r.lastStatus).toBe(429);
  });

  it('a zero/negative/NaN option falls back to the default, not unlimited', () => {
    for (const bad of [0, -5, NaN]) {
      const mw = globalRateLimitMiddleware({ ipLimit: bad, userLimit: bad });
      const r = run(mw, GLOBAL_RATE_LIMIT_IP_DEFAULT + 1);
      expect(r.nexted).toBe(GLOBAL_RATE_LIMIT_IP_DEFAULT);
      expect(r.lastStatus).toBe(429);
    }
  });
});
