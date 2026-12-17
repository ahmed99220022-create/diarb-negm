// OFF-13/14 (2026-12-14): finance idempotency replay must be scoped to
// resource + intent (amount/method/kind/period), not action+key alone.
// A reused key for a DIFFERENT legitimate payment must not replay the
// prior audit (payment silently not recorded, UI shows success); the
// SAME intent with the same key must still replay (no duplicate).
import * as fs from 'fs';
import * as path from 'path';
import { PeopleService } from './people/people.module';

function svcWithRows(rows: any[]) {
  const svc: any = Object.create(PeopleService.prototype);
  svc.audit = {
    createQueryBuilder: () => {
      const qb: any = {
        where: () => qb,
        andWhere: () => qb,
        orderBy: () => qb,
        getOne: async () => rows[0] ?? null,
        getMany: async () => rows,
      };
      return qb;
    },
  };
  return svc;
}

const commRow = (over: Record<string, unknown> = {}) => ({
  id: 'a1', action: 'commission.cash_paid', actorId: 'owner-1',
  details: { vendorId: 'v1', amount: 100, method: 'cash', idempotencyKey: 'k1', ...over },
});

describe('OFF-14 priorIdempotentAudit scoping', () => {
  it('same resource + same amount/method replays (no duplicate financial op)', async () => {
    const svc = svcWithRows([commRow()]);
    const prior = await svc.priorIdempotentAudit('commission.cash_paid', 'k1',
      { vendorId: 'v1', amount: 100, method: 'cash' });
    expect(prior?.id).toBe('a1');
  });

  it('different amount with reused key does NOT replay — legit next payment proceeds', async () => {
    const svc = svcWithRows([commRow()]);
    const prior = await svc.priorIdempotentAudit('commission.cash_paid', 'k1',
      { vendorId: 'v1', amount: 250, method: 'cash' });
    expect(prior).toBeNull();
  });

  it('different method / different resource with reused key does NOT replay', async () => {
    const svc = svcWithRows([commRow()]);
    expect(await svc.priorIdempotentAudit('commission.cash_paid', 'k1',
      { vendorId: 'v1', amount: 100, method: 'instapay' })).toBeNull();
    expect(await svc.priorIdempotentAudit('commission.cash_paid', 'k1',
      { vendorId: 'v2', amount: 100, method: 'cash' })).toBeNull();
  });

  it('finds the matching row among several audits sharing a key', async () => {
    const svc = svcWithRows([
      commRow(),
      { ...commRow({ amount: 250 }), id: 'a2' },
    ]);
    const prior = await svc.priorIdempotentAudit('commission.cash_paid', 'k1',
      { vendorId: 'v1', amount: 250, method: 'cash' });
    expect(prior?.id).toBe('a2');
  });

  it('call sites pass intent expectations (wiring pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'people', 'people.module.ts'), 'utf-8');
    expect(src).toMatch(/priorIdempotentAudit\(\s*'commission\.cash_paid',\s*idempotencyKey,\s*\{/);
    expect(src).toMatch(/priorIdempotentAudit\(\s*'delivery_company\.payment_recorded',\s*dto\.idempotencyKey,\s*\{/);
    expect(src).toMatch(/priorIdempotentAudit\(\s*'subscription\.paid',\s*dto\?\.idempotencyKey,\s*\{/);
    expect(src).toMatch(/priorIdempotentAudit\(\s*'subscription\.cash_paid',\s*opts\.idempotencyKey,\s*\{/);
  });

  it('OFF-14 ads unique-race catch enforces createdBy like the pre-check (no cross-account leak)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'ops', 'ops.module.ts'), 'utf-8');
    const i = src.indexOf('Unique-key race');
    expect(i).toBeGreaterThan(-1);
    const slice = src.slice(i, i + 900);
    expect(slice).toContain('createdById');
    expect(slice).toContain('ForbiddenException');
  });
});
