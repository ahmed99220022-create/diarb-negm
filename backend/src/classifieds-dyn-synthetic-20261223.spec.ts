// Dynamic synthetic classifieds check (2026-12-23): free-two limit,
// duplicate-idempotency race, delete/expire reopening. In-memory
// store with faithful PG tx semantics: a 23505 inside a transaction
// aborts it (25P02 on next statement) until ROLLBACK TO SAVEPOINT;
// advisory xact locks serialise per key until tx end.
import { OpsService } from './ops/ops.module';
import { CatalogService } from './catalog/catalog.module';
import { applyAdReviewInTx } from './ad-review-tx';
import {
  AdCampaign,
  AdPayment,
  AuditLog,
  Category,
  PaymentReferenceClaim,
  Vendor,
} from './entities';
import { QueryFailedError } from 'typeorm';
import type { AuthedUser } from './common';

type Row = Record<string, unknown> & { id?: string };
const U = (id: string): AuthedUser =>
  ({ id, role: 'customer' }) as unknown as AuthedUser;
const MERGED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CARS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ESTATE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLASSIFIEDS = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const statusOf = (e: unknown): number | undefined =>
  e && typeof e === 'object'
    ? ((e as { getStatus?: () => number }).getStatus?.() ??
      (e as { status?: number }).status)
    : undefined;
const errCodeOf = (e: unknown): unknown =>
  e && typeof e === 'object' ? (e as { error?: unknown }).error : undefined;

interface Tx {
  aborted: boolean;
  savepoints: Map<string, number>;
  inserted: { rows: Row[]; id?: string }[];
  releases: (() => void)[];
}

function makeWorld() {
  const ads: Row[] = [];
  const audit: Row[] = [];
  const claims: Row[] = [];
  const categories: Row[] = [
    { id: CARS, slug: 'cars', isActive: true },
    { id: ESTATE, slug: 'real-estate', isActive: true },
    { id: CLASSIFIEDS, slug: 'classifieds', isActive: true },
  ];
  const vendors: Row[] = [
    {
      id: MERGED,
      nameAr: 'الإعلانات المبوبة',
      ownerId: 'owner-1',
      categoryId: CLASSIFIEDS,
      carsKind: null,
      status: 'approved',
    },
  ];
  const users: Row[] = [
    { id: 'user-a', role: 'customer', canAds: true, fullName: 'A' },
    { id: 'user-b', role: 'customer', canAds: true, fullName: 'B' },
    { id: 'owner-1', role: 'admin', canAds: true, fullName: 'O' },
  ];
  const locks = new Map<string, Promise<void>>();

  const matchValue = (actual: unknown, v: unknown): boolean => {
    // TypeORM FindOperator (Not(IsNull()) etc.) as used by the
    // duplicate-receipt scan.
    if (v && typeof v === 'object' && '_type' in (v as Row)) {
      const op = v as { _type: string; _value?: unknown };
      if (op._type === 'isNull') return actual == null;
      if (op._type === 'not') return !matchValue(actual, op._value);
      if (op._type === 'equal') return actual === op._value;
      return false;
    }
    return actual === v;
  };
  const match = (row: Row, where: Row): boolean =>
    Object.entries(where ?? {}).every(([k, v]) => matchValue(row[k], v));

  function repo(rows: Row[], tx?: Tx, kind?: string) {
    const guard = () => {
      if (tx?.aborted) {
        const e = new Error(
          'current transaction is aborted, commands ignored until end of transaction block',
        ) as Error & { code: string };
        e.code = '25P02';
        throw e;
      }
    };
    return {
      find: (opts?: { where?: Row | Row[] }) => {
        guard();
        const w = opts?.where;
        const out = !w
          ? rows
          : Array.isArray(w)
            ? rows.filter((r) => w.some((x) => match(r, x)))
            : rows.filter((r) => match(r, w));
        return Promise.resolve(out.map((r) => ({ ...r })));
      },
      findOne: (opts: { where: Row }) => {
        guard();
        const r = rows.find((x) => match(x, opts.where));
        return Promise.resolve(r ? { ...r } : null);
      },
      create: (x: Row) => ({ ...x }),
      save: (x: Row) => {
        guard();
        if (
          kind === 'claims' &&
          claims.some(
            (c) =>
              c.method === x.method &&
              c.receiptNumberNorm === x.receiptNumberNorm,
          )
        ) {
          if (tx) tx.aborted = true;
          const e = new Error(
            'duplicate key value violates unique constraint',
          ) as Error & { code: string };
          e.code = '23505';
          return Promise.reject(e);
        }
        if (kind === 'ads' && x.idempotencyKey) {
          if (ads.some((a) => a.idempotencyKey === x.idempotencyKey)) {
            if (tx) tx.aborted = true;
            const e = new Error(
              'duplicate key value violates unique constraint',
            ) as Error & { code: string };
            e.code = '23505';
            return Promise.reject(e);
          }
        }
        const row = { ...x, id: x.id ?? uuid() };
        rows.push(row);
        tx?.inserted.push({ rows, id: row.id });
        return Promise.resolve({ ...row });
      },
      update: (criteria: Row, partial: Row) => {
        guard();
        let affected = 0;
        for (const r of rows)
          if (match(r, criteria)) {
            Object.assign(r, partial);
            affected++;
          }
        return Promise.resolve({ affected });
      },
      remove: (x: Row | Row[]) => {
        guard();
        for (const item of Array.isArray(x) ? x : [x]) {
          const i = rows.findIndex((r) => r.id === item.id);
          if (i >= 0) rows.splice(i, 1);
        }
        return Promise.resolve(x);
      },
      delete: (criteria: Row) => {
        guard();
        for (let i = rows.length - 1; i >= 0; i--)
          if (match(rows[i], criteria)) rows.splice(i, 1);
        return Promise.resolve({ affected: 1 });
      },
    };
  }

  const auditCount = (userId: string) =>
    audit.filter(
      (a) =>
        a.action === 'ad.deleted' &&
        (a.details as Row)?.freeTwoConsumed === true &&
        (a.details as Row)?.createdById === userId,
    ).length;

  function query(tx: Tx | undefined) {
    return async (sql: string, params?: unknown[]) => {
      if (/pg_advisory_xact_lock/.test(sql)) {
        const key = String(params?.[0]);
        const prev = locks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const mine = new Promise<void>((r) => (release = r));
        locks.set(
          key,
          prev.then(() => mine),
        );
        await prev;
        tx?.releases.push(release);
        return [];
      }
      if (/SAVEPOINT/.test(sql) && !/ROLLBACK|RELEASE/.test(sql)) {
        if (tx?.aborted) throw new Error('25P02 aborted');
        // Faithful enough: remember how many rows THIS tx had
        // inserted; rollback removes only those (never a winner
        // committed by another tx after the savepoint).
        tx?.savepoints.set(
          sql.trim().split(/\s+/).pop()!,
          tx.inserted.length,
        );
        return [];
      }
      if (/ROLLBACK TO SAVEPOINT/.test(sql)) {
        if (tx) {
          tx.aborted = false;
          const at = tx.savepoints.get(sql.trim().split(/\s+/).pop()!);
          if (at != null) {
            for (const ins of tx.inserted.splice(at)) {
              const i = ins.rows.findIndex((r) => r.id === ins.id);
              if (i >= 0) ins.rows.splice(i, 1);
            }
          }
        }
        return [];
      }
      if (/RELEASE SAVEPOINT/.test(sql)) return [];
      if (/FROM audit_log/.test(sql)) {
        if (tx?.aborted) {
          const e = new Error('current transaction is aborted') as Error & {
            code: string;
          };
          e.code = '25P02';
          throw e;
        }
        if (/COUNT\(\*\)/.test(sql))
          return [{ n: auditCount(String(params?.[0])) }];
        return audit
          .filter(
            (a) =>
              (a.action === 'ad.deleted' ||
                a.action === 'ad.free_two_consumed') &&
              (a.details as Row)?.freeTwoConsumed === true &&
              (a.details as Row)?.createdById === String(params?.[0]),
          )
          .map((a) => ({ resourceId: a.resourceId, details: a.details }));
      }
      return [];
    };
  }

  const repoFor = (entity: unknown, tx?: Tx) => {
    if (entity === AdCampaign) return repo(ads, tx, 'ads');
    if (entity === AuditLog) return repo(audit, tx, 'audit');
    if (entity === PaymentReferenceClaim) return repo(claims, tx, 'claims');
    if (entity === AdPayment) return repo([], tx);
    if (entity === Vendor) return repo(vendors, tx);
    if (entity === Category) return repo(categories, tx);
    return repo([], tx);
  };

  const ds = {
    query: query(undefined),
    getRepository: (e: unknown) => repoFor(e),
    manager: {
      getRepository: (e: unknown) => repoFor(e),
      query: query(undefined),
    },
    transaction: async (cb: (mgr: unknown) => Promise<unknown>) => {
      const tx: Tx = {
        aborted: false,
        savepoints: new Map(),
        inserted: [],
        releases: [],
      };
      const mgr = {
        query: query(tx),
        queryRunner: { isTransactionActive: true },
        getRepository: (e: unknown) => repoFor(e, tx),
        findOne: (entity: unknown, opts: { where: Row }) =>
          repoFor(entity, tx).findOne(opts),
        create: (_e: unknown, x: Row) => ({ ...x }),
        save: (entity: unknown, x: Row) => repoFor(entity, tx).save(x),
      };
      try {
        return await cb(mgr);
      } finally {
        for (const r of tx.releases) r();
      }
    },
  };

  function svc() {
    const s = Object.create(OpsService.prototype) as Row & {
      createAd: OpsService['createAd'];
      deleteAd: OpsService['deleteAd'];
      updateAd: OpsService['updateAd'];
    };
    s.ads = repo(ads, undefined, 'ads');
    s.vendors = repo(vendors);
    s.categories = repo(categories);
    s.users = repo(users);
    s.config = { findOne: () => Promise.resolve(null) };
    s.team = {
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
    };
    s.audit = repo(audit, undefined, 'audit');
    s.adPayments = repo([]);
    s.adReceipts = repo([]);
    s.ds = ds;
    s.people = { assertFirstSubscriptionPaid: () => Promise.resolve() };
    s.log = () => Promise.resolve(undefined);
    s.notify = () => Promise.resolve(undefined);
    s.notifyAdmins = () => Promise.resolve(undefined);
    s.limiter = { reserve: () => Promise.resolve(true) };
    return s;
  }
  return { ads, audit, claims, svc, ds, vendors, users, categories };
}

const estateDto = (over: Row = {}) =>
  ({
    package: 'weekly',
    titleAr: 'شقة للبيع في ديرب',
    price: 0,
    kind: 'listing',
    itemPrice: 500000,
    targetSectionId: ESTATE,
    adType: 'شقة للبيع',
    contactPhone: '01012345678',
    ...over,
  }) as never;
const carDto = (over: Row = {}) =>
  estateDto({
    titleAr: 'عربية مستعملة',
    itemPrice: 300000,
    targetSectionId: CARS,
    adType: 'سيارات ومركبات',
    ...over,
  });

const paidDto = (over: Row = {}) =>
  estateDto({
    titleAr: 'كنبة للبيع',
    price: 200,
    paidAmount: 200,
    itemPrice: 5000,
    targetSectionId: CLASSIFIEDS,
    adType: 'أثاث مستعمل',
    receiptNumber: '123456789',
    paymentMethod: 'instapay',
    ...over,
  });

describe('classifieds dynamic synthetic', () => {
  it('two free ads succeed, third is blocked 403 FREE_LISTINGS_LIMIT', async () => {
    const w = makeWorld();
    const s = w.svc();
    await s.createAd(U('user-a'), estateDto());
    await s.createAd(U('user-a'), carDto());
    const err = await s
      .createAd(U('user-a'), estateDto({ titleAr: 'شقة تانية' }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err)).toBe(403);
    expect((err as { response?: Row })?.response?.error ?? errCodeOf(err)).toBe(
      'FREE_LISTINGS_LIMIT',
    );
    expect(w.ads).toHaveLength(2);
  });

  it('concurrent duplicate idempotencyKey (two users): one ad, loser 403 not 25P02, tx usable after', async () => {
    const w = makeWorld();
    const s1 = w.svc();
    const s2 = w.svc();
    const results = await Promise.allSettled([
      s1.createAd(U('user-a'), estateDto({ idempotencyKey: 'dup-key-1' })),
      s2.createAd(U('user-b'), estateDto({ idempotencyKey: 'dup-key-1' })),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(w.ads).toHaveLength(1);
    const reason = (bad[0] as PromiseRejectedResult).reason as Row;
    expect(reason.code).not.toBe('25P02');
    expect(statusOf(reason)).toBe(403);
    // Loser's transaction was not poisoned: he can still post his own ad.
    const loserId = w.ads[0].createdById === 'user-a' ? 'user-b' : 'user-a';
    await w.svc().createAd(U(loserId), carDto());
    expect(w.ads).toHaveLength(2);
  });

  it('same-user concurrent duplicate returns same ad once', async () => {
    const w = makeWorld();
    const results = await Promise.allSettled([
      w.svc().createAd(U('user-a'), estateDto({ idempotencyKey: 'dup-key-2' })),
      w.svc().createAd(U('user-a'), estateDto({ idempotencyKey: 'dup-key-2' })),
    ]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const ids = results.map(
      (r) => ((r as PromiseFulfilledResult<Row>).value as Row).id,
    );
    expect(ids[0]).toBe(ids[1]);
    expect(w.ads).toHaveLength(1);
  });

  it('deleting a consuming free ad does not reopen the free slot', async () => {
    const w = makeWorld();
    const s = w.svc();
    const a1 = (await s.createAd(U('user-a'), estateDto())) as unknown as Row;
    await s.createAd(U('user-a'), carDto());
    await s.deleteAd(String(a1.id), U('user-a'));
    expect(w.ads).toHaveLength(1);
    const err = await s
      .createAd(U('user-a'), estateDto({ titleAr: 'محاولة بعد الحذف' }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err)).toBe(403);
    expect(w.ads).toHaveLength(1);
  });

  it('expired approved free ad still consumes; rejected does not', async () => {
    const w = makeWorld();
    const s = w.svc();
    const a1 = (await s.createAd(U('user-a'), estateDto())) as unknown as Row;
    const row = w.ads.find((a) => a.id === a1.id)!;
    row.status = 'approved';
    row.endsAt = '2020-01-01';
    await s.createAd(U('user-a'), carDto());
    const err = await s
      .createAd(U('user-a'), estateDto({ titleAr: 'ثالث بعد الانتهاء' }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err)).toBe(403);

    const w2 = makeWorld();
    const s2 = w2.svc();
    const b1 = (await s2.createAd(U('user-a'), estateDto())) as unknown as Row;
    w2.ads.find((a) => a.id === b1.id)!.status = 'rejected';
    await s2.createAd(U('user-a'), carDto());
    // Only the car consumes (rejected estate does not): one more fits.
    await s2.createAd(U('user-a'), estateDto({ titleAr: 'شقة بديلة' }));
    expect(w2.ads).toHaveLength(3);
    // Deleting the rejected ad must not create a consuming tombstone:
    // after deleting it the count is still 2, next is blocked, and a
    // fresh user is unaffected (sanity).
    await s2.deleteAd(String(b1.id), U('user-a'));
    const err2 = await s2
      .createAd(U('user-a'), carDto({ titleAr: 'عربية تانية' }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err2)).toBe(403);
  });


  const seedAd = (w: ReturnType<typeof makeWorld>, over: Row = {}): Row => {
    const row: Row = {
      id: uuid(),
      vendorId: MERGED,
      createdById: 'user-a',
      kind: null,
      adType: 'شقة للبيع',
      targetSectionId: null,
      status: 'approved',
      titleAr: 'إعلان قديم',
      price: 0,
      itemPrice: 100000,
      ...over,
    };
    w.ads.push(row);
    return row;
  };
  const blocked403 = async (fn: () => Promise<unknown>) => {
    const err = await fn().then(
      () => null,
      (e: unknown) => e,
    );
    expect(statusOf(err)).toBe(403);
    return err;
  };

  it('kind=null witnesses: two legacy free ads block third, bulk delete keeps block', async () => {
    const w = makeWorld();
    const s = w.svc();
    const a1 = seedAd(w);
    const a2 = seedAd(w, { adType: 'سيارات ومركبات', titleAr: 'عربية قديمة' });
    await blocked403(() => s.createAd(U('user-a'), estateDto()));
    expect(w.ads).toHaveLength(2);
    // Bulk removal of both witnesses (the only bulk shape the API
    // allows: deleteAd per row; no ads bulk endpoint exists).
    await s.deleteAd(String(a1.id), U('user-a'));
    await s.deleteAd(String(a2.id), U('user-a'));
    expect(w.ads).toHaveLength(0);
    expect(
      w.audit.filter(
        (a) =>
          a.action === 'ad.deleted' &&
          (a.details as Row)?.freeTwoConsumed === true,
      ),
    ).toHaveLength(2);
    await blocked403(() => s.createAd(U('user-a'), estateDto()));
    expect(w.ads).toHaveLength(0);
  });

  it('kind=listing + kind=null consume; campaign/other kind do not', async () => {
    const w = makeWorld();
    const s = w.svc();
    seedAd(w, { kind: 'campaign' });
    seedAd(w, { kind: 'other' });
    // Neither campaign nor unknown kind eats a free slot.
    await s.createAd(U('user-a'), estateDto());
    seedAd(w, { kind: null, adType: 'أرض للبيع' });
    await blocked403(() => s.createAd(U('user-a'), carDto()));
    // Single delete of the kind=null witness does not reopen either.
    const legacy = w.ads.find((a) => a.kind === null)!;
    await s.deleteAd(String(legacy.id), U('user-a'));
    await blocked403(() => s.createAd(U('user-a'), carDto()));
  });

  it('reclassification via updateAd cannot free a consumed slot; kind/status/isDemo/owner are not editable', async () => {
    const w = makeWorld();
    const s = w.svc();
    const a1 = seedAd(w, { kind: 'listing', status: 'pending' });
    seedAd(w, { kind: null });
    const err = await s
      .updateAd(String(a1.id), U('user-a'), { adType: 'موبايلات' } as never)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err)).toBe(400);
    expect(w.ads.find((a) => a.id === a1.id)?.adType).toBe('شقة للبيع');
    // Whitelist: smuggled fields are ignored, title still edits.
    await s.updateAd(String(a1.id), U('user-a'), {
      titleAr: 'عنوان معدل',
      kind: 'campaign',
      status: 'rejected',
      isDemo: true,
      createdById: 'user-b',
      vendorId: MERGED,
    } as never);
    const row = w.ads.find((a) => a.id === a1.id)!;
    expect(row.titleAr).toBe('عنوان معدل');
    expect(row.kind).toBe('listing');
    expect(row.status).toBe('pending');
    expect(row.createdById).toBe('user-a');
    expect(row.isDemo).toBeUndefined();
    await blocked403(() => s.createAd(U('user-a'), carDto()));
  });

  it('approved->rejected keeps the slot consumed (marker); pending->rejected frees it', async () => {
    const w = makeWorld();
    const s = w.svc();
    const a1 = seedAd(w, { kind: 'listing' });
    seedAd(w, { kind: null, adType: 'أرض للبيع' });
    await w.ds.transaction((mgr: unknown) =>
      applyAdReviewInTx(mgr as never, {
        adId: String(a1.id),
        status: 'rejected',
        reviewerId: 'owner-1',
      }),
    );
    expect(w.ads.find((a) => a.id === a1.id)?.status).toBe('rejected');
    await blocked403(() => s.createAd(U('user-a'), carDto()));
    // Re-approve then delete: marker + tombstone for same ad count once,
    // the other witness still blocks (no double-count freeing/overcount).
    await w.ds.transaction((mgr: unknown) =>
      applyAdReviewInTx(mgr as never, {
        adId: String(a1.id),
        status: 'approved',
        reviewerId: 'owner-1',
      }),
    );
    await s.deleteAd(String(a1.id), U('user-a'));
    await blocked403(() => s.createAd(U('user-a'), carDto()));

    const w2 = makeWorld();
    const s2 = w2.svc();
    const b1 = seedAd(w2, { kind: 'listing', status: 'pending' });
    seedAd(w2, { kind: null });
    await w2.ds.transaction((mgr: unknown) =>
      applyAdReviewInTx(mgr as never, {
        adId: String(b1.id),
        status: 'rejected',
        reviewerId: 'owner-1',
      }),
    );
    // Never published: explicit rule frees exactly this slot.
    await s2.createAd(U('user-a'), carDto());
    await blocked403(() => s2.createAd(U('user-a'), estateDto()));
  });

  it('replay ownership has no admin exception', async () => {
    const w = makeWorld();
    const s = w.svc() as Row & {
      assertAdReplay: (
        prior: Row,
        user: AuthedUser,
        dto: Row,
      ) => Promise<void>;
    };
    const prior = seedAd(w, { kind: 'listing', idempotencyKey: 'k-admin' });
    const admin = { id: 'owner-1', role: 'admin' } as unknown as AuthedUser;
    const err = await s
      .assertAdReplay(prior, admin, { titleAr: 'إعلان قديم', kind: 'listing' })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err)).toBe(403);
    // The owner himself still replays.
    await s.assertAdReplay(prior, U('user-a'), {
      titleAr: 'إعلان قديم',
      kind: 'listing',
    });
  });


  it('vendor cascade delete writes tombstones: kind=null witnesses keep blocking', async () => {
    const w = makeWorld();
    const s = w.svc();
    seedAd(w); // kind=null, vendorId=MERGED
    seedAd(w, { kind: 'listing', adType: 'أرض للبيع' });
    seedAd(w, { kind: 'campaign', adType: 'شقة للبيع' });
    // Generic tx fakes: guards count 0, raw DELETEs recorded, the
    // ad_campaigns delete actually removes the seeded rows.
    const generic = {
      count: () => Promise.resolve(0),
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(null),
      create: (x: Row) => ({ ...x }),
      save: (x: Row) => Promise.resolve(x),
      delete: () => Promise.resolve({ affected: 0 }),
    };
    const tx = {
      query: (sql: string) => {
        if (/DELETE FROM ad_campaigns/.test(sql)) w.ads.length = 0;
        return Promise.resolve([]);
      },
      getRepository: (e: unknown) =>
        e === AdCampaign
          ? {
              ...generic,
              find: () => Promise.resolve(w.ads.map((a) => ({ ...a }))),
            }
          : e === AuditLog
            ? {
                ...generic,
                save: (x: Row) => {
                  w.audit.push({ ...x, id: uuid() });
                  return Promise.resolve(x);
                },
              }
            : generic,
    };
    const catalog = Object.create(CatalogService.prototype) as Row & {
      deleteVendorCascade: (
        id: string,
        v: Row,
        nameAr: string,
        ownerId: string,
        admin: AuthedUser,
      ) => Promise<void>;
    };
    catalog.ds = {
      transaction: (cb: (m: unknown) => Promise<unknown>) => cb(tx),
    };
    catalog.audit = {
      create: (x: Row) => ({ ...x }),
      save: (x: Row) => Promise.resolve(x),
    };
    catalog.users = { findOne: () => Promise.resolve(null) };
    catalog.vendors = { count: () => Promise.resolve(1) };
    catalog.notify = () => Promise.resolve(undefined);
    const admin = { id: 'owner-1', role: 'admin' } as unknown as AuthedUser;
    await catalog.deleteVendorCascade(
      MERGED,
      { id: MERGED, nameAr: 'الإعلانات المبوبة', ownerId: 'owner-1' },
      'الإعلانات المبوبة',
      'owner-1',
      admin,
    );
    expect(w.ads).toHaveLength(0);
    // Exactly the two consuming witnesses tombstoned, not campaign.
    expect(
      w.audit.filter(
        (a) =>
          a.action === 'ad.deleted' &&
          (a.details as Row)?.freeTwoConsumed === true,
      ),
    ).toHaveLength(2);
    await blocked403(() => s.createAd(U('user-a'), estateDto()));
  });

  it('replay by another account AND by admin is 403, never the ad', async () => {
    const w = makeWorld();
    const s = w.svc();
    const mine = (await s.createAd(
      U('user-a'),
      estateDto({ idempotencyKey: 'own-key-1' }),
    )) as unknown as Row;
    for (const caller of [
      U('user-b'),
      { id: 'owner-1', role: 'admin' } as unknown as AuthedUser,
    ]) {
      const err = await s
        .createAd(caller, estateDto({ idempotencyKey: 'own-key-1' }))
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(statusOf(err)).toBe(403);
    }
    expect(w.ads).toHaveLength(1);
    // The in-lock / in-tx / raced paths go through assertAdReplay:
    // pin that it has no admin exemption either.
    const assertReplay = (
      s as unknown as {
        assertAdReplay: (
          prior: Row,
          user: AuthedUser,
          dto: Row,
        ) => Promise<void>;
      }
    ).assertAdReplay.bind(s);
    await expect(
      assertReplay(
        mine,
        { id: 'owner-1', role: 'admin' } as unknown as AuthedUser,
        { titleAr: 'شقة للبيع في ديرب', kind: 'listing' },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertReplay(mine, U('user-a'), {
        titleAr: 'شقة للبيع في ديرب',
        kind: 'listing',
      }),
    ).resolves.toBeUndefined();
  });

  it('padded idempotencyKey replays the trimmed stored key', async () => {
    const w = makeWorld();
    const s = w.svc();
    const first = (await s.createAd(
      U('user-a'),
      estateDto({ idempotencyKey: '  pad-key-1  ' }),
    )) as unknown as Row;
    const retry = (await s.createAd(
      U('user-a'),
      estateDto({ idempotencyKey: 'pad-key-1' }),
    )) as unknown as Row;
    expect(retry.id).toBe(first.id);
    expect(w.ads).toHaveLength(1);
    expect(w.ads[0].idempotencyKey).toBe('pad-key-1');
    // Whitespace-only key is no key: no '' lookup, stored null,
    // and it does not replay the padded winner.
    const blank = (await s.createAd(
      U('user-a'),
      estateDto({ idempotencyKey: '   ' }),
    )) as unknown as Row;
    expect(blank.id).not.toBe(first.id);
    expect(blank.idempotencyKey ?? null).toBeNull();
    expect(w.ads).toHaveLength(2);
  });

  it('paid path: concurrent duplicate key+receipt replays once, no orphan claim', async () => {
    const base = makeWorld();
    await base.svc().createAd(U('user-a'), paidDto({ idempotencyKey: 'paid-0' }));
    const singleClaims = base.claims.length;
    expect(singleClaims).toBeGreaterThan(0);

    const w = makeWorld();
    const results = await Promise.allSettled([
      w.svc().createAd(U('user-a'), paidDto({ idempotencyKey: 'paid-1' })),
      w.svc().createAd(U('user-a'), paidDto({ idempotencyKey: 'paid-1' })),
    ]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const ids = results.map(
      (r) => ((r as PromiseFulfilledResult<Row>).value as Row).id,
    );
    expect(ids[0]).toBe(ids[1]);
    expect(w.ads).toHaveLength(1);
    // Loser's claim was rolled back to the savepoint: exactly the
    // winner's claim set remains, not a second orphan set.
    expect(w.claims).toHaveLength(singleClaims);
  });

  it('paid path: same receipt, different key/account is 409, one ad', async () => {
    const w = makeWorld();
    const s = w.svc();
    await s.createAd(U('user-a'), paidDto({ idempotencyKey: 'paid-a' }));
    const err = await s
      .createAd(U('user-b'), paidDto({ idempotencyKey: 'paid-b' }))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(statusOf(err)).toBe(409);
    expect(w.ads).toHaveLength(1);
  });

  it('trio patch: healLedger fallback 23505 rolls back to savepoint, tx stays usable', async () => {
    const queries: string[] = [];
    let aborted = false;
    const ad: Row = {
      id: uuid(),
      vendorId: MERGED,
      status: 'approved',
      paidAmount: 100,
      price: 100,
      receiptNumber: 'R-1',
      paymentMethod: 'instapay',
      paymentStatus: 'receipt_submitted',
      paidAt: new Date(),
    };
    const adsRepo = {
      findOne: () => Promise.resolve({ ...ad }),
      update: (_c: Row, partial: Row) => {
        if (aborted) throw new Error('25P02 aborted');
        Object.assign(ad, partial);
        return Promise.resolve({ affected: 1 });
      },
    };
    const paymentsRepo = {
      find: () => Promise.resolve([]),
      create: (x: Row) => x,
      save: () => {
        aborted = true;
        const driver = Object.assign(new Error('dup'), { code: '23505' });
        return Promise.reject(
          new QueryFailedError('insert', [], driver as never),
        );
      },
      // no createQueryBuilder -> fallback save() path under test
    };
    const mgr = {
      queryRunner: { isTransactionActive: true },
      query: (sql: string) => {
        queries.push(sql);
        if (/ROLLBACK TO SAVEPOINT/.test(sql)) aborted = false;
        return Promise.resolve([]);
      },
      getRepository: (e: unknown) =>
        e === AdCampaign
          ? adsRepo
          : e === AdPayment
            ? paymentsRepo
            : repoStub(),
    };
    function repoStub() {
      return { findOne: () => Promise.resolve(null) };
    }
    const out = await applyAdReviewInTx(mgr as never, {
      adId: String(ad.id),
      status: 'approved',
      reviewerId: 'owner-1',
    });
    expect(out.deduped).toBe(true);
    expect(queries).toEqual([
      'SAVEPOINT ad_ledger_heal',
      'ROLLBACK TO SAVEPOINT ad_ledger_heal',
      'RELEASE SAVEPOINT ad_ledger_heal',
    ]);
    expect(ad.paymentStatus).toBe('verified');
  });
});
