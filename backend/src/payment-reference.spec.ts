// R4-D409 — cross-type payment-reference uniqueness (unit layer).
// The HTTP races live in test/r4fix-payment-terms.e2e-spec.ts; here
// the compatibility matrix, the cross-table check semantics and the
// DB-claim behaviour are pinned with an in-memory fake manager.
import {
  assertPaymentReferenceFree,
  canonicalClaimMethods,
  claimPaymentReference,
  paymentMethodsCompatible,
  receiptRefLockKey,
} from './payment-reference';
import {
  AdCampaign,
  PaymentReceipt,
  PaymentReferenceClaim,
  SubscriptionPaymentReceipt,
} from './entities';
import type { EntityManager } from 'typeorm';

type RefRow = Record<string, unknown> & {
  id?: string;
  method?: string;
  receiptNumberNorm?: string;
  ownerId?: string;
};

function fakeManager(
  seed: {
    payment?: RefRow[];
    subscription?: RefRow[];
    ad?: RefRow[];
    claims?: RefRow[];
  } = {},
): { manager: EntityManager; claims: RefRow[] } {
  const stores = new Map<unknown, RefRow[]>([
    [PaymentReceipt, seed.payment ?? []],
    [SubscriptionPaymentReceipt, seed.subscription ?? []],
    [AdCampaign, seed.ad ?? []],
    [PaymentReferenceClaim, seed.claims ?? []],
  ]);
  let seq = 0;
  const manager = {
    getRepository: (entity: unknown) => {
      const rows = stores.get(entity)!;
      return {
        find: (opts?: { where?: { receiptNumberNorm?: string } }) => {
          const norm = opts?.where?.receiptNumberNorm;
          return Promise.resolve(
            norm ? rows.filter((r) => r.receiptNumberNorm === norm) : [...rows],
          );
        },
        findOne: (opts: {
          where: { method: string; receiptNumberNorm: string };
        }) =>
          Promise.resolve(
            rows.find(
              (r) =>
                r.method === opts.where.method &&
                r.receiptNumberNorm === opts.where.receiptNumberNorm,
            ) ?? null,
          ),
        create: (v: RefRow): RefRow => ({ ...v }),
        save: (v: RefRow): Promise<RefRow> => {
          if (
            rows.some(
              (r) =>
                r.method === v.method &&
                r.receiptNumberNorm === v.receiptNumberNorm,
            )
          ) {
            return Promise.reject(
              Object.assign(new Error('duplicate key'), { code: '23505' }),
            );
          }
          const row = { id: `claim-${seq++}`, ...v };
          rows.push(row);
          return Promise.resolve(row);
        },
        delete: (ids: string[]) => {
          for (const id of ids) {
            const i = rows.findIndex((r) => r.id === id);
            if (i >= 0) rows.splice(i, 1);
          }
          return Promise.resolve();
        },
      };
    },
  } as unknown as EntityManager;
  return { manager, claims: stores.get(PaymentReferenceClaim)! };
}

describe('R4-D409 payment-reference compatibility', () => {
  it('wallet claims all three cash wallets; bank claims bank_transfer', () => {
    expect(canonicalClaimMethods('wallet')).toEqual([
      'vodafone_cash',
      'etisalat_cash',
      'orange_cash',
    ]);
    expect(canonicalClaimMethods('bank')).toEqual(['bank_transfer']);
    expect(canonicalClaimMethods('instapay')).toEqual(['instapay']);
  });
  it('compatible: exact, wallet↔cash wallet, bank↔bank_transfer', () => {
    expect(paymentMethodsCompatible('instapay', 'instapay')).toBe(true);
    expect(paymentMethodsCompatible('wallet', 'vodafone_cash')).toBe(true);
    expect(paymentMethodsCompatible('etisalat_cash', 'wallet')).toBe(true);
    expect(paymentMethodsCompatible('bank', 'bank_transfer')).toBe(true);
  });
  it('incompatible: different wallets / different channels stay soft-warning only', () => {
    expect(paymentMethodsCompatible('vodafone_cash', 'etisalat_cash')).toBe(
      false,
    );
    expect(paymentMethodsCompatible('vodafone_cash', 'instapay')).toBe(false);
    expect(paymentMethodsCompatible('wallet', 'instapay')).toBe(false);
    expect(paymentMethodsCompatible('bank_transfer', 'instapay')).toBe(false);
  });
  it('one lock key per reference regardless of surface method code', () => {
    expect(receiptRefLockKey('ABC123')).toBe('receipt-ref:ABC123');
  });
});

describe('R4-D409 cross-table check', () => {
  it('live subscription receipt blocks an order submit (the missing direction)', async () => {
    const { manager } = fakeManager({
      subscription: [
        {
          method: 'instapay',
          receiptNumberNorm: 'REF0001',
          status: 'pending',
          submittedBy: 'vendor-owner',
          vendorId: 'v1',
          kind: 'subscription',
        },
      ],
    });
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'instapay',
        receiptNumber: 'REF0001',
        submitterId: 'cust',
        tables: ['subscription', 'ad'],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('live ad blocks a subscription submit; wallet ad blocks vodafone order', async () => {
    const { manager } = fakeManager({
      ad: [
        {
          id: 'ad1',
          receiptNumber: 'REF0002',
          paymentMethod: 'wallet',
          status: 'pending',
          createdById: 'advertiser',
        },
      ],
    });
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'vodafone_cash',
        receiptNumber: 'REF0002',
        submitterId: 'cust',
        tables: ['ad'],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('same number under a different method: allowed + crossMethod warning', async () => {
    const { manager } = fakeManager({
      subscription: [
        {
          method: 'instapay',
          receiptNumberNorm: 'REF0003',
          status: 'confirmed',
          submittedBy: 'x',
          vendorId: 'v1',
          kind: 'subscription',
        },
      ],
      ad: [
        {
          id: 'ad1',
          receiptNumber: 'REF0003',
          paymentMethod: 'bank_transfer',
          status: 'approved',
          createdById: 'y',
        },
      ],
    });
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'vodafone_cash',
        receiptNumber: 'REF0003',
        submitterId: 'cust',
        tables: ['subscription', 'ad'],
      }),
    ).resolves.toEqual({ crossMethod: true });
  });
  it('rejected row frees the number for its submitter only', async () => {
    const { manager } = fakeManager({
      payment: [
        {
          kind: 'order',
          orderId: 'o1',
          method: 'instapay',
          receiptNumberNorm: 'REF0004',
          status: 'rejected',
          userId: 'cust',
        },
      ],
    });
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'instapay',
        receiptNumber: 'REF0004',
        submitterId: 'cust',
        tables: ['payment'],
      }),
    ).resolves.toEqual({ crossMethod: false });
    await expect(
      assertPaymentReferenceFree(manager, {
        method: 'instapay',
        receiptNumber: 'REF0004',
        submitterId: 'other',
        tables: ['payment'],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe('R4-D409 DB claim', () => {
  it('second submitter with same method+reference gets Arabic 409', async () => {
    const { manager, claims } = fakeManager();
    await claimPaymentReference(manager, {
      method: 'instapay',
      receiptNumber: 'REF0005',
      ownerId: 'a',
      kind: 'order',
    });
    await expect(
      claimPaymentReference(manager, {
        method: 'instapay',
        receiptNumber: 'REF0005',
        ownerId: 'b',
        kind: 'subscription',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(claims).toHaveLength(1);
  });
  it('wallet claim blocks each cash wallet; different wallet stays free', async () => {
    const { manager, claims } = fakeManager();
    await claimPaymentReference(manager, {
      method: 'wallet',
      receiptNumber: 'REF0006',
      ownerId: 'a',
      kind: 'subscription',
    });
    expect(claims.map((c) => c.method).sort()).toEqual([
      'etisalat_cash',
      'orange_cash',
      'vodafone_cash',
    ]);
    await expect(
      claimPaymentReference(manager, {
        method: 'etisalat_cash',
        receiptNumber: 'REF0006',
        ownerId: 'b',
        kind: 'order',
      }),
    ).rejects.toMatchObject({ status: 409 });
    // A vodafone claim does NOT block etisalat (soft warning only).
    const other = fakeManager();
    await claimPaymentReference(other.manager, {
      method: 'vodafone_cash',
      receiptNumber: 'REF0006',
      ownerId: 'a',
      kind: 'order',
    });
    await expect(
      claimPaymentReference(other.manager, {
        method: 'etisalat_cash',
        receiptNumber: 'REF0006',
        ownerId: 'b',
        kind: 'booking',
      }),
    ).resolves.toBeTruthy();
  });
  it('same owner re-claims after rejection; partial wallet claim rolls back on conflict', async () => {
    const { manager, claims } = fakeManager({
      claims: [
        {
          id: 'c0',
          method: 'vodafone_cash',
          receiptNumberNorm: 'REF0007',
          ownerId: 'a',
          kind: 'order',
        },
      ],
    });
    // Own existing vodafone claim + wallet submit by same owner: held.
    await claimPaymentReference(manager, {
      method: 'wallet',
      receiptNumber: 'REF0007',
      ownerId: 'a',
      kind: 'subscription',
    });
    expect(claims).toHaveLength(3);
    // Another owner's wallet claim hits the vodafone wall: the two
    // rows it inserted first (etisalat/orange order-independent) are
    // rolled back, nothing of theirs remains.
    const before = claims.length;
    await expect(
      claimPaymentReference(manager, {
        method: 'wallet',
        receiptNumber: 'REF0007',
        ownerId: 'b',
        kind: 'ad',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(claims).toHaveLength(before);
    expect(claims.some((c) => c.ownerId === 'b')).toBe(false);
  });
  it('release undoes only rows this call inserted', async () => {
    const { manager, claims } = fakeManager({
      claims: [
        {
          id: 'c0',
          method: 'vodafone_cash',
          receiptNumberNorm: 'REF0008',
          ownerId: 'a',
          kind: 'order',
        },
      ],
    });
    const handle = await claimPaymentReference(manager, {
      method: 'wallet',
      receiptNumber: 'REF0008',
      ownerId: 'a',
      kind: 'subscription',
    });
    expect(claims).toHaveLength(3);
    await handle.release();
    expect(claims.map((c) => c.id)).toEqual(['c0']);
  });
});
