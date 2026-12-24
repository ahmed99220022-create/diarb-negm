// OFF-13/14 (2026-12-14): finance idempotency replay must be scoped to
// resource + intent (amount/method/kind/period), not action+key alone.
// A reused key for a DIFFERENT legitimate payment must not replay the
// prior audit (payment silently not recorded, UI shows success); the
// SAME intent with the same key must still replay (no duplicate).
import * as fs from 'fs';
import * as path from 'path';
import { PeopleService } from './people/people.module';

interface AuditRow {
  id: string;
  action: string;
  actorId: string;
  details: Record<string, unknown>;
}

interface AuditQueryBuilder {
  where: () => AuditQueryBuilder;
  andWhere: () => AuditQueryBuilder;
  orderBy: () => AuditQueryBuilder;
  getOne: () => Promise<AuditRow | null>;
  getMany: () => Promise<AuditRow[]>;
}

/** Typed view of the private method + injected audit repository the
 *  spec exercises on a bare prototype instance (no Nest container). */
interface PeopleServiceHarness {
  audit: { createQueryBuilder: () => AuditQueryBuilder };
  priorIdempotentAudit: (
    action: string,
    key?: string | null,
    expect?: Record<string, unknown>,
  ) => Promise<AuditRow | null>;
}

function svcWithRows(rows: AuditRow[]): PeopleServiceHarness {
  const svc = Object.create(
    PeopleService.prototype,
  ) as unknown as PeopleServiceHarness;
  svc.audit = {
    createQueryBuilder: (): AuditQueryBuilder => {
      const qb: AuditQueryBuilder = {
        where: (): AuditQueryBuilder => qb,
        andWhere: (): AuditQueryBuilder => qb,
        orderBy: (): AuditQueryBuilder => qb,
        getOne: (): Promise<AuditRow | null> =>
          Promise.resolve(rows[0] ?? null),
        getMany: (): Promise<AuditRow[]> => Promise.resolve(rows),
      };
      return qb;
    },
  };
  return svc;
}

const commRow = (over: Record<string, unknown> = {}): AuditRow => ({
  id: 'a1',
  action: 'commission.cash_paid',
  actorId: 'owner-1',
  details: {
    vendorId: 'v1',
    amount: 100,
    method: 'cash',
    idempotencyKey: 'k1',
    ...over,
  },
});

describe('OFF-14 priorIdempotentAudit scoping', () => {
  it('same resource + same amount/method replays (no duplicate financial op)', async () => {
    const svc = svcWithRows([commRow()]);
    const prior = await svc.priorIdempotentAudit('commission.cash_paid', 'k1', {
      vendorId: 'v1',
      amount: 100,
      method: 'cash',
    });
    expect(prior?.id).toBe('a1');
  });

  it('different amount with reused key 409s — never a silent second money op (O3)', async () => {
    const svc = svcWithRows([commRow()]);
    await expect(
      svc.priorIdempotentAudit('commission.cash_paid', 'k1', {
        vendorId: 'v1',
        amount: 250,
        method: 'cash',
      }),
    ).rejects.toThrow(/بمحتوى مختلف/);
  });

  it('different method / different resource with reused key 409s (O3)', async () => {
    const svc = svcWithRows([commRow()]);
    await expect(
      svc.priorIdempotentAudit('commission.cash_paid', 'k1', {
        vendorId: 'v1',
        amount: 100,
        method: 'instapay',
      }),
    ).rejects.toThrow(/بمحتوى مختلف/);
    await expect(
      svc.priorIdempotentAudit('commission.cash_paid', 'k1', {
        vendorId: 'v2',
        amount: 100,
        method: 'cash',
      }),
    ).rejects.toThrow(/بمحتوى مختلف/);
  });

  it('finds the matching row among several audits sharing a key', async () => {
    const svc = svcWithRows([
      commRow(),
      { ...commRow({ amount: 250 }), id: 'a2' },
    ]);
    const prior = await svc.priorIdempotentAudit('commission.cash_paid', 'k1', {
      vendorId: 'v1',
      amount: 250,
      method: 'cash',
    });
    expect(prior?.id).toBe('a2');
  });

  it('call sites pass intent expectations (wiring pin)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'people', 'people.module.ts'),
      'utf-8',
    );
    // \s* between tokens: call sites are prettier-wrapped across lines.
    expect(src).toMatch(
      /priorIdempotentAudit\(\s*'commission\.cash_paid',\s*idempotencyKey,\s*\{/,
    );
    expect(src).toMatch(
      /priorIdempotentAudit\(\s*'delivery_company\.payment_recorded',\s*dto\.idempotencyKey,\s*\{/,
    );
    expect(src).toMatch(
      /priorIdempotentAudit\(\s*'subscription\.paid',\s*dto\?\.idempotencyKey,\s*\{/,
    );
    expect(src).toMatch(
      /priorIdempotentAudit\(\s*'subscription\.cash_paid',\s*opts\.idempotencyKey,\s*\{/,
    );
  });

  it('OFF-14 ads unique-race catch enforces createdBy like the pre-check (no cross-account leak)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'ops', 'ops.module.ts'),
      'utf-8',
    );
    const i = src.indexOf('Unique-key race');
    expect(i).toBeGreaterThan(-1);
    const slice = src.slice(i, i + 900);
    // Guard extracted to assertAdReplay (createdById ownership +
    // ForbiddenException inside it); race path must call it.
    expect(slice).toContain('assertAdReplay(prior, user, dto)');
    expect(src).toContain('prior.createdById === user.id');
  });
});
