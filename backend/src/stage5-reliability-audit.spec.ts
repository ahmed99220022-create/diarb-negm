// Stage5 independent reliability audit (2026-12-22) — merge-union
// defects: WhatsApp ops outcome recorded success on skipped/failed
// resolves, mail quota counters leaked on partial reserve failure,
// push direct-send semaphore could exceed its cap, and the sliding
// limiter counted denied hits (extending lockout past Retry-After).
import * as fs from 'fs';
import * as path from 'path';
import { FixedWindowLimiter } from './rate-limit-window';
import { MailerService } from './mail/mailer.service';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

describe('stage5 reliability audit: limiter denied hits', () => {
  it('denied flood does not inflate the bucket or extend lockout', () => {
    const lim = new FixedWindowLimiter(100);
    for (let i = 0; i < 10; i++)
      expect(lim.hit('k', 10, 60_000, 1000)).toBe(true);
    const denied = lim.hitWithRetry('k', 10, 60_000, 2000);
    expect(denied.allowed).toBe(false);
    for (let i = 0; i < 100; i++)
      expect(lim.hit('k', 10, 60_000, 2000)).toBe(false);
    // Retry-After is honest: admitted at now+retryAfterMs.
    expect(lim.hit('k', 10, 60_000, 2000 + denied.retryAfterMs)).toBe(true);
  });
  it('retry-after inside the decaying tail is real, not until-reset', () => {
    const lim = new FixedWindowLimiter(100);
    for (let i = 0; i < 10; i++) lim.hit('k', 10, 60_000, 1000);
    const after = lim.hitWithRetry('k', 10, 60_000, 61_500);
    expect(after.allowed).toBe(false);
    expect(after.retryAfterMs).toBeLessThan(10_000);
    expect(lim.hit('k', 10, 60_000, 61_500 + after.retryAfterMs)).toBe(true);
  });
});

describe('stage5 reliability audit: mail quota reserve cleanup', () => {
  const old = { ...process.env };
  afterEach(() => {
    process.env = { ...old };
  });

  function fakeDs(failOn: (sql: string, key: string) => boolean) {
    const store = new Map<string, number>();
    const calls: Array<{ sql: string; key: string }> = [];
    const query = async (sql: string, params: unknown[]) => {
      await Promise.resolve();
      const key = String(params[0]);
      calls.push({ sql, key });
      if (failOn(sql, key)) throw new Error('db boom');
      if (sql.includes('INSERT INTO app_config')) {
        const n = (store.get(key) ?? 0) + 1;
        store.set(key, n);
        return [{ n }];
      }
      if (sql.includes('DELETE FROM app_config')) {
        store.delete(key);
        return [];
      }
      if (sql.includes('UPDATE app_config')) {
        const isAddr = key.includes('mail-rate:distinct:');
        const n = Math.max(0, (store.get(key) ?? (isAddr ? 1 : 0)) - 1);
        store.set(key, n);
        return [{ n }];
      }
      return [];
    };
    return { ds: { query }, store, calls };
  }

  it('DB error after the hour bump releases the hour counter', async () => {
    const { ds, store } = fakeDs(
      (sql, key) =>
        sql.includes('INSERT INTO app_config') && key.includes('mail-rate:d:'),
    );
    const svc = new MailerService(ds as never);
    await expect(
      (
        svc as never as { reserveMailQuota(e: string): Promise<unknown> }
      ).reserveMailQuota('a@example.com'),
    ).rejects.toThrow();
    const hourKey = [...store.keys()].find((k) => k.includes('mail-rate:h:'));
    expect(store.get(hourKey as string)).toBe(0);
  });

  it('distinct slot is refcounted across concurrent same-address sends', async () => {
    const { ds, store } = fakeDs(() => false);
    const svc = new MailerService(ds as never);
    const reserveMethod = (
      svc as never as {
        reserveMailQuota: (e: string) => Promise<() => Promise<void>>;
      }
    ).reserveMailQuota;
    const reserve = (e: string) =>
      reserveMethod.call(svc, e) as Promise<() => Promise<void>>;
    const releaseA = await reserve('a@example.com');
    const releaseB = await reserve('a@example.com');
    const distinctKey = [...store.keys()].find((k) =>
      k.includes('distinct-count'),
    ) as string;
    expect(store.get(distinctKey)).toBe(1);
    // Twin A fails and releases: slot stays counted for B.
    await releaseA();
    expect(store.get(distinctKey)).toBe(1);
    // B also releases: slot freed exactly once.
    await releaseB();
    expect(store.get(distinctKey)).toBe(0);
    // Release is idempotent.
    await releaseB();
    expect(store.get(distinctKey)).toBe(0);
  });

  // Stage7 union regression: the merge truncated the reserve try
  // block (hour/day bumps and the claim INSERT head were lost,
  // leaving raw SQL that broke the backend build). Pin that a
  // reservation actually counts against every counter and that
  // release frees every counter — a "fix" that merely deleted
  // the SQL remnants would compile but never enforce the caps.
  it('reserve bumps hour, day and distinct; release frees all', async () => {
    const { ds, store } = fakeDs(() => false);
    const svc = new MailerService(ds as never);
    const svcTyped = svc as never as {
      reserveMailQuota: (e: string) => Promise<() => Promise<void>>;
    };
    const get = (frag: string) =>
      store.get([...store.keys()].find((k) => k.includes(frag)) as string);
    const release = await svcTyped.reserveMailQuota('a@example.com');
    expect(get('mail-rate:h:')).toBe(1);
    expect(get('mail-rate:d:')).toBe(1);
    expect(get('distinct-count')).toBe(1);
    await release();
    expect(get('mail-rate:h:')).toBe(0);
    expect(get('mail-rate:d:')).toBe(0);
    expect(get('distinct-count')).toBe(0);
  });

  it('hour-cap refusal releases its bump and touches nothing else', async () => {
    process.env.MAIL_GLOBAL_HOUR_CAP = '1';
    const { ds, store } = fakeDs(() => false);
    const svc = new MailerService(ds as never);
    const svcTyped = svc as never as {
      reserveMailQuota: (e: string) => Promise<() => Promise<void>>;
    };
    const get = (frag: string) =>
      store.get([...store.keys()].find((k) => k.includes(frag)) as string);
    await svcTyped.reserveMailQuota('a@example.com');
    await expect(svcTyped.reserveMailQuota('b@example.com')).rejects.toThrow();
    // The refused send burned no quota: counters stay at the
    // first reservation's values.
    expect(get('mail-rate:h:')).toBe(1);
    expect(get('mail-rate:d:')).toBe(1);
    expect(get('distinct-count')).toBe(1);
  });
});

describe('stage5 reliability audit: push/whatsapp union pins', () => {
  it('whatsapp ops outcome follows res.ok/res.error, not resolve', () => {
    const src = read('backend/src/push/push.module.ts');
    expect(src).toContain('if (res?.ok) recordOpsOutcome');
    expect(src).toContain('else if (res?.error) recordOpsOutcome');
    expect(src).not.toContain(".then(() => recordOpsOutcome('whatsapp'");
  });
  it('push direct semaphore transfers slots and wakes waiters ungranted on destroy', () => {
    const src = read('backend/src/push/push.module.ts');
    expect(src).toContain('releaseDirectSlot');
    // Waiters are {resolve,reject,timer} entries (reliability8
    // bounded queue): destroy drains them all, clears timers and
    // rejects (never grants); release transfers the slot to the
    // head waiter without changing directRunning.
    expect(src).toContain('for (const w of this.directWaiters.splice(0))');
    expect(src).toContain('w.reject(new Error(');
    expect(src).toContain('next.resolve(true); // slot transfers');
    expect(src).toContain('this.directWaiters.length > 0');
  });
});
