// Coverage-service fix round (2026-12-21): pure/unit pins for the
// P1/P2 fixes that do not need a database. DB-backed paths
// (unique bookingId, recruiter history rows, leader fencing
// against real Postgres, Redis) are NOT covered here.
import { recruiterAt } from './recruiter-history';
import { toMinorUnits, toE164 } from './global/locale-config';
import {
  canonicalStatus,
  deriveEmployeeLifecycle,
} from './workflow/status-engine';
import { computeOnboardingReadiness } from './workflow/onboarding-readiness';
import { InProcessCache } from './scale/cache';
import { InProcessQueue } from './scale/queue';
import { signBusEvent, verifyBusEvent } from './scale/pubsub';

describe('coverage-service P1-8 recruiter attribution', () => {
  const history = [
    {
      employeeId: 'emp-a',
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      effectiveTo: new Date('2026-06-01T00:00:00Z'),
    },
    {
      employeeId: 'emp-b',
      effectiveFrom: new Date('2026-06-01T00:00:00Z'),
      effectiveTo: null,
    },
  ];
  it('credits the recruiter at sale time, not the current one', () => {
    expect(recruiterAt(history, 'emp-b', '2026-03-01T00:00:00Z')).toBe('emp-a');
    expect(recruiterAt(history, 'emp-b', '2026-07-01T00:00:00Z')).toBe('emp-b');
  });
  it('falls back to current recruiter pre-history', () => {
    expect(recruiterAt([], 'emp-b', '2025-01-01T00:00:00Z')).toBe('emp-b');
    expect(recruiterAt([], null, '2025-01-01T00:00:00Z')).toBeNull();
  });
});

describe('coverage-service P2-9 global money/phone', () => {
  it('toMinorUnits is half-up decimal, never negative', () => {
    expect(toMinorUnits(1.005, 'EGP')).toBe(101);
    expect(toMinorUnits(-5, 'EGP')).toBeNull();
    expect(toMinorUnits(10, 'XXX')).toBeNull();
  });
  it('toE164 validates Egyptian mobile shape', () => {
    expect(toE164('0100 000 0004')).toBe('+201000000004');
    expect(toE164('01300000004')).toBeNull();
    expect(toE164('+999123456')).toBeNull();
  });
});

describe('coverage-service P2-7 workflow honesty', () => {
  it('no_show/terminated/closed are not completed', () => {
    expect(canonicalStatus('booking', 'no_show')).toBe('no_show');
    expect(canonicalStatus('ticket', 'closed')).toBe('cancelled');
  });
  it('inactive team / pending invitation beat stale active account', () => {
    expect(
      deriveEmployeeLifecycle({
        accountStatus: 'active',
        teamMemberStatus: 'inactive',
      }),
    ).toBe('suspended');
    expect(
      deriveEmployeeLifecycle({
        accountStatus: 'active',
        invitationStatus: 'pending',
      }),
    ).toBe('invited');
    expect(
      deriveEmployeeLifecycle({ invitationStatus: 'rejected' }),
    ).toBeNull();
    expect(deriveEmployeeLifecycle({ accountStatus: 'garbage' })).toBeNull();
  });
});

describe('coverage-service P2-8 onboarding', () => {
  it('rejected vendor cannot request approval', () => {
    const r = computeOnboardingReadiness({
      hasOwnerAccount: true,
      ownerPhoneVerified: true,
      hasCategory: true,
      nameAr: 'مطعم',
      phone: '01000000000',
      city: 'ديرب نجم',
      area: 'وسط البلد',
      enabledPaymentMethods: ['cash_on_delivery'],
      offeringCount: 3,
      workingDays: [0, 1, 2],
      workingHours: { from: '10:00', to: '22:00' },
      vendorStatus: 'rejected',
      powersOn: false,
    });
    expect(r.canRequestApproval).toBe(false);
    expect(r.nextStepKey).toBeNull();
  });
});

describe('coverage-service P2-14 cache', () => {
  it('ttl<=0 stores nothing; del during load does not resurrect', async () => {
    const c = new InProcessCache(10, () => Date.now(), 1024);
    await c.set('a', 'x', 0);
    expect(await c.get('a')).toBeNull();
    let resolveLoad: (v: string) => void = () => undefined;
    const p = c.getOrLoad(
      'b',
      60_000,
      () => new Promise<string>((res) => (resolveLoad = res)),
    );
    await c.del('b');
    resolveLoad('loaded');
    expect(await p).toBe('loaded');
    expect(await c.get('b')).toBeNull();
  });
});

describe('coverage-service P2-15 queue/pubsub', () => {
  it('dedupe is scoped by job type; oversized payload rejected', async () => {
    const q = new InProcessQueue();
    const seen: string[] = [];
    q.register('a', () => {
      seen.push('a');
      return Promise.resolve();
    });
    q.register('b', () => {
      seen.push('b');
      return Promise.resolve();
    });
    await q.enqueue('a', {}, { idempotencyKey: 'k1' });
    await q.enqueue('b', {}, { idempotencyKey: 'k1' });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.sort()).toEqual(['a', 'b']);
    await expect(
      q.enqueue('a', { blob: 'x'.repeat(300 * 1024) }),
    ).rejects.toThrow();
    await q.close();
  });
  it('stale signed bus events are dropped', () => {
    const secret = 'test-secret';
    const mk = (at: number, nonce: string) => {
      const ev = {
        userId: 'u1',
        kind: '__invalidate',
        at,
        origin: 'test',
        nonce,
      };
      return { ...ev, sig: signBusEvent(ev, secret) };
    };
    expect(verifyBusEvent(mk(Date.now() - 10 * 60 * 1000, 'n1'), secret)).toBe(
      false,
    );
    expect(verifyBusEvent(mk(Date.now(), 'n2'), secret)).toBe(true);
  });
});
