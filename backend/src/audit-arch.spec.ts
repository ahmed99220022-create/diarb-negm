// Audit-arch (2026-12-12) — architecture/backend/DB audit fixes:
// bounded rate-limit maps, scheduler overlap/late-registration/
// suspend-share, readiness probe, entity indexes + ALL_ENTITIES
// uniqueness, and source pins for the commerce lock-order/atomic-
// restock/tx-manager fixes (behavioural proof for those is the e2e
// order suites on a real PG; these pins stop silent regressions).
import { readFileSync } from 'fs';
import { join } from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import type { DataSource } from 'typeorm';
import { pruneRateLimitMap } from './rate-limit-window';
import { ALL_ENTITIES } from './entities';
import { HealthController } from './app.module';

jest.mock('./people/people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import { SubscriptionSchedulerService } from './people/subscription-scheduler.service';
import type { PeopleService } from './people/people.module';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(25);
  }
  return fn();
}

describe('pruneRateLimitMap (bounded auth maps)', () => {
  it('no-op at or below cap', () => {
    const m = new Map([
      ['a', 1],
      ['b', 2],
    ]);
    pruneRateLimitMap(m, () => true, 2);
    expect(m.size).toBe(2);
  });
  it('drops expired only — never evicts an unexpired entry (M4)', () => {
    const m = new Map<string, number>();
    for (let i = 0; i < 10; i++) m.set(`k${i}`, i);
    pruneRateLimitMap(m, (v) => v < 3, 5, true);
    // Old behaviour evicted k3/k4 too (oldest-inserted), which let
    // identifier rotation reset active login lockouts.
    expect([...m.keys()]).toEqual(['k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9']);
  });
});

describe('scheduler audit-arch fixes', () => {
  it('interval task never overlaps itself', async () => {
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    let calls = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    const err = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    svc.registerIntervalTask(
      'slow',
      async () => {
        calls++;
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await sleep(160);
        concurrent--;
      },
      40,
    );
    svc.start();
    expect(await waitFor(() => calls >= 3)).toBe(true);
    svc.stop();
    err.mockRestore();
    expect(maxConcurrent).toBe(1);
  });

  it('registerIntervalTask after start() actually runs', async () => {
    const svc = new SubscriptionSchedulerService(
      null as unknown as PeopleService,
    );
    const err = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    svc.start();
    let calls = 0;
    svc.registerIntervalTask(
      'late',
      () => {
        calls++;
        return Promise.resolve();
      },
      40,
    );
    expect(await waitFor(() => calls >= 2)).toBe(true);
    svc.stop();
    err.mockRestore();
  });

  it('suspend-enabled caller does not share the boot suspend:false run', async () => {
    const suspended: string[] = [];
    let snapshotCalls = 0;
    const people = {
      subscriptionGraceDays: (): Promise<number> => Promise.resolve(7),
      schedulerSnapshot: async () => {
        snapshotCalls++;
        if (snapshotCalls === 1) await sleep(120); // boot run in flight
        return [
          {
            vendor: {
              id: 'v1',
              nameAr: 'نشاط',
              status: 'approved',
              manuallySuspended: false,
              revenueModel: 'subscription',
            },
            summary: {
              owedMonths: 1,
              owedAmount: 300,
              startsAt: '2026-12-01',
              paidMonths: [],
              lastPaidAt: null,
              endsAt: null,
            },
            subscription: { id: 's1', status: 'active', graceUntil: null },
          },
        ];
      },
      expireGrace: (): Promise<boolean> => Promise.resolve(false),
      suspendVendorInternal: (id: string): Promise<void> => {
        suspended.push(id);
        return Promise.resolve();
      },
      sendDueReminder: (): Promise<{ sent: boolean }> =>
        Promise.resolve({ sent: false }),
    };
    const svc = new SubscriptionSchedulerService(
      people as unknown as PeopleService,
    );
    const dec10 = new Date('2026-12-10T12:00:00');
    const boot = svc.runDailyJob(dec10, { suspend: false });
    const manual = svc.runDailyJob(dec10, { suspend: true });
    const [bootReport, manualReport] = await Promise.all([boot, manual]);
    expect(bootReport.suspendEnabled).toBe(false);
    expect(bootReport.suspended).toEqual([]);
    expect(manualReport.suspendEnabled).toBe(true);
    expect(manualReport.suspended.map((x) => x.vendorId)).toEqual(['v1']);
    expect(suspended).toEqual(['v1']);
  });
});

describe('health readiness', () => {
  it('ready when DB ping answers, 503 when it fails or is absent', async () => {
    const ok = new HealthController({
      query: (): Promise<{ '?column?': number }[]> =>
        Promise.resolve([{ '?column?': 1 }]),
    } as unknown as DataSource);
    await expect(ok.ready()).resolves.toMatchObject({
      status: 'ready',
      db: 'ok',
    });
    const bad = new HealthController({
      query: (): Promise<never> => Promise.reject(new Error('down')),
    } as unknown as DataSource);
    await expect(bad.ready()).rejects.toMatchObject({ status: 503 });
    const none = new HealthController();
    await expect(none.ready()).rejects.toMatchObject({ status: 503 });
    // Liveness shape unchanged.
    expect(ok.health()).toMatchObject({ status: 'ok' });
  });
});

describe('entities audit-arch', () => {
  it('ALL_ENTITIES has no duplicates', () => {
    expect(new Set(ALL_ENTITIES).size).toBe(ALL_ENTITIES.length);
  });
  it('hot-path indexes are declared with migration-matching names', () => {
    const names = getMetadataArgsStorage()
      .indices.map((i) => i.name)
      .filter(Boolean);
    for (const n of [
      'IDX_arch_otp_phone_purpose_created',
      'IDX_arch_otp_email_purpose_created',
      'IDX_arch_order_history_order_created',
      'IDX_arch_deliveries_status_created',
      'IDX_arch_notifications_user_read_created',
      'IDX_arch_settlements_vendor_period',
      'IDX_arch_tickets_status_created',
      'IDX_arch_company_tasks_assignee_status',
    ])
      expect(names).toContain(n);
    const sql = readFileSync(
      join(__dirname, '..', 'migrations', 'audit-arch-indexes.sql'),
      'utf8',
    );
    for (const n of names.filter((x) => String(x).startsWith('IDX_arch_'))) {
      expect(sql).toContain(`"${n}"`);
    }
  });
});

describe('commerce/main source pins', () => {
  const commerce = readFileSync(
    join(__dirname, 'commerce', 'commerce.module.ts'),
    'utf8',
  );
  const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
  it('product locks taken in global productId order in create + edit', () => {
    expect(commerce).toContain('lockOrderedItems');
    expect(commerce).toContain('lockOrderedEditItems');
  });
  it('no non-tx repository reads inside commerce transactions', () => {
    expect(commerce).not.toContain(
      'await this.config.findOne({ where: { key: GLOBAL_COMMISSION_RATE_KEY } })\n        ?? await this.config',
    );
    expect(commerce).toContain('tx.findOne(AppConfig');
    expect(commerce).toMatch(
      /resolveForOrder\(\s*couponCode,\s*subtotal,\s*vendor\.id,\s*tx,\s*\{ userId: user\.id \},?\s*\)/,
    );
  });
  it('restock is an atomic claim + increment, not read-modify-write', () => {
    expect(commerce).toMatch(
      /\{ id: o\.id, stockRestored: false \},\s*\{ stockRestored: true \}/,
    );
    expect(commerce).toContain('UPDATE products SET stock = stock + $1');
    expect(commerce).not.toContain(
      'p.stock += it.quantity;\n        await this.products.save(p);',
    );
  });
  it('dedupe uses real camelCase columns; boot failure exits', () => {
    expect(main).toContain('ORDER BY "emailVerified" DESC, "createdAt" ASC');
    expect(main).not.toContain('email_verified');
    expect(main).toContain('enableShutdownHooks');
    expect(main).toContain('[bootstrap] fatal:');
  });
});
