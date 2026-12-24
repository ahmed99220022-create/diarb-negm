// Dynamic synthetic: search / people / guest privacy + frozen vendor.
import { CatalogService, publicVendor } from './catalog/catalog.module';
import { PeopleService } from './people/people.module';
import { teamNameMatches, normalizeArabicName } from './team-candidate-match';

const VID = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';
const ADMIN = '44444444-4444-4444-8444-444444444444';
const CAT = '55555555-5555-4555-8555-555555555555';
const SECRET_WALLET = '01099998888';
const vendorRow = (over: Record<string, unknown> = {}) => ({
  id: VID,
  ownerId: OWNER,
  categoryId: CAT,
  nameAr: 'مطعم الإخلاص',
  nameEn: 'Ikhlas',
  description: 'وصف عام',
  descriptionAr: 'وصف عام',
  descriptionEn: 'desc',
  phone: '01011112222',
  status: 'approved',
  activityFrozen: false,
  frozenAt: new Date(),
  frozenById: ADMIN,
  freezeReason: 'SECRET_FREEZE_REASON',
  manuallySuspended: false,
  activationState: 'active',
  trialEndsAt: null,
  trialDays: null,
  commissionPercent: 17,
  commissionExplicit: true,
  revenueModel: 'both',
  depositAmount: 5000,
  paymentMode: 'partial',
  pendingEscalatedAt: new Date(),
  wrongfulRejectStrikes: 3,
  recruitedByEmployeeId: STRANGER,
  firstListingAllowed: false,
  termsAgreedAt: new Date(),
  pendingTerms: { x: 1 },
  isDemo: true,
  carsKind: null,
  paymentDetails: {
    wallets: { vodafone: SECRET_WALLET },
    instapay: 'secret@instapay',
    bankAccount: '1234567890123',
    bankAccountName: 'SECRET_HOLDER',
  },
  enabledPaymentMethods: ['wallet', 'instapay', 'bank'],
  ratingAvg: 4.5,
  ratingCount: 10,
  lat: 30.1,
  lng: 31.2,
  area: 'ديرب نجم',
  city: 'الشرقية',
  createdAt: new Date(),
  updatedAt: new Date(),
  workingDays: null,
  workingHours: null,
  closedFrom: null,
  closedUntil: null,
  ...over,
});
const ownerRow = {
  id: OWNER,
  fullName: 'صاحب النشاط السري',
  phone: '01077776666',
  email: 'owner@synthetic.test',
  role: 'customer',
  gender: 'male',
  status: 'active',
};
const strangerRow = {
  id: STRANGER,
  fullName: 'عميل غريب',
  phone: '01055554444',
  role: 'customer',
  status: 'active',
};
const adminRow = {
  id: ADMIN,
  fullName: 'المالك',
  phone: '01000000000',
  role: 'admin',
  status: 'active',
};
const usersById: Record<string, Record<string, unknown>> = {
  [OWNER]: ownerRow,
  [STRANGER]: strangerRow,
  [ADMIN]: adminRow,
};

function makeCatalog(row: Record<string, unknown>) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  interface Qb {
    andWhere: (...a: unknown[]) => Qb;
    where: (...a: unknown[]) => Qb;
    orderBy: (...a: unknown[]) => Qb;
    addOrderBy: (...a: unknown[]) => Qb;
    limit: (...a: unknown[]) => Qb;
    offset: (...a: unknown[]) => Qb;
    leftJoin: (...a: unknown[]) => Qb;
    setParameter: (...a: unknown[]) => Qb;
    setParameters: (...a: unknown[]) => Qb;
    getMany: () => Promise<Array<Record<string, unknown>>>;
  }
  const qb = {} as Qb;
  for (const m of [
    'andWhere',
    'where',
    'orderBy',
    'addOrderBy',
    'limit',
    'offset',
    'leftJoin',
    'setParameter',
    'setParameters',
  ] as const)
    qb[m] = (...a: unknown[]) => {
      if (m.includes('Where')) {
        clauses.push(typeof a[0] === 'string' ? a[0] : '');
        if (a[1]) params.push(a[1]);
      }
      return qb;
    };
  qb.getMany = () => Promise.resolve([row]);
  const genericRepo = {
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
    count: () => Promise.resolve(0),
  };
  const ds = {
    getRepository: () => genericRepo,
    query: (sql: string) =>
      Promise.resolve(
        String(sql).includes('AS av') ? [{ av: 0, sv: 0, ac: 0, sc: 0 }] : [],
      ),
  };
  const cats = {
    findOne: () =>
      Promise.resolve({ id: CAT, slug: 'restaurants', isActive: true }),
    find: () =>
      Promise.resolve([{ id: CAT, slug: 'restaurants', isActive: true }]),
  };
  const vendors = {
    findOne: () => Promise.resolve(row),
    find: () => Promise.resolve([]),
    createQueryBuilder: () => qb,
  };
  const users = {
    findOne: (o: { where?: { id?: string } }) =>
      Promise.resolve(usersById[o?.where?.id ?? ''] ?? null),
    find: () => Promise.resolve([]),
  };
  const subs = {
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
  };
  const people = {
    subscriptionSummariesFor: () => Promise.resolve({}),
    subscriptionSummariesWithContextFor: () =>
      Promise.resolve({
        summaries: {},
        ctx: {
          owners: new Map([[OWNER, ownerRow]]),
          subsByVendor: new Map(),
          plansById: new Map(),
          catSlugs: new Map([[CAT, 'restaurants']]),
        },
      }),
  };
  const favorites = {
    isFavorite: () => Promise.resolve(false),
    favoriteIds: () =>
      Promise.resolve({ vendors: new Set(), products: new Set() }),
  };
  const args = [
    {},
    cats,
    vendors,
    {},
    users,
    {},
    {},
    subs,
    subs,
    {},
    ds,
    people,
    {},
    {},
    favorites,
    {},
  ];
  // positions: push,cats,vendors,products,users,notif,audit,subs,plans,resources,ds,people,uploads,favorites,stockWatch
  args[13] = favorites;
  const svc = new (
    CatalogService as unknown as new (...a: unknown[]) => CatalogService
  )(...args);
  return { svc, clauses, params };
}
const PRIVATE_KEYS = [
  'ownerId',
  'commissionPercent',
  'revenueModel',
  'depositAmount',
  'paymentMode',
  'activityFrozen',
  'frozenAt',
  'frozenById',
  'freezeReason',
  'manuallySuspended',
  'activationState',
  'trialEndsAt',
  'wrongfulRejectStrikes',
  'recruitedByEmployeeId',
  'enabledPaymentMethods',
  'isDemo',
  'subscriptionOwedAmount',
  'subscriptionTotalPaid',
];

describe('guest vendor read (dynamic synthetic)', () => {
  it('guest: no phone, no private fields, no payment values', async () => {
    const { svc } = makeCatalog(vendorRow());
    const out = (await svc.getVendor(VID, undefined)) as unknown as Record<
      string,
      unknown
    >;
    expect(out.phone).toBeNull();
    expect(out.phoneVisible).toBe(false);
    for (const k of PRIVATE_KEYS) expect(out).not.toHaveProperty(k);
    const json = JSON.stringify(out);
    for (const s of [
      SECRET_WALLET,
      'secret@instapay',
      '1234567890123',
      'SECRET_HOLDER',
      'SECRET_FREEZE_REASON',
      '01011112222',
      '01077776666',
      'owner@synthetic.test',
    ])
      expect(json).not.toContain(s);
    expect(out.paymentDetails).toEqual({});
  });
  it('publicVendor direct: guest phone null', () => {
    const out = publicVendor(
      vendorRow() as unknown as Parameters<typeof publicVendor>[0],
      false,
    ) as unknown as Record<string, unknown>;
    expect(out.phone).toBeNull();
    expect(JSON.stringify(out)).not.toContain(SECRET_WALLET);
  });
  it('signed-in stranger: business phone only, still no private/money', async () => {
    const { svc } = makeCatalog(vendorRow());
    const out = (await svc.getVendor(VID, {
      id: STRANGER,
      role: 'customer',
    })) as unknown as Record<string, unknown>;
    expect(out.phone).toBe('01011112222');
    for (const k of PRIVATE_KEYS) expect(out).not.toHaveProperty(k);
    expect(JSON.stringify(out)).not.toContain(SECRET_WALLET);
    expect(JSON.stringify(out)).not.toContain('01077776666');
  });
});

describe('frozen vendor public leak (dynamic synthetic)', () => {
  it('guest direct read of frozen vendor is 404', async () => {
    const { svc } = makeCatalog(vendorRow({ activityFrozen: true }));
    await expect(svc.getVendor(VID, undefined)).rejects.toMatchObject({
      status: 404,
    });
  });
  it('signed-in stranger direct read of frozen vendor is 404 (no phone)', async () => {
    const { svc } = makeCatalog(vendorRow({ activityFrozen: true }));
    await expect(
      svc.getVendor(VID, { id: STRANGER, role: 'customer' } as never),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('owner still reads own frozen vendor (read-only panel)', async () => {
    const { svc } = makeCatalog(vendorRow({ activityFrozen: true }));
    const out = (await svc.getVendor(VID, {
      id: OWNER,
      role: 'customer',
    } as never)) as unknown as Record<string, unknown>;
    expect(out.id).toBe(VID);
    expect(out.activityFrozen).toBe(true);
  });
  it('admin still reads frozen vendor', async () => {
    const { svc } = makeCatalog(vendorRow({ activityFrozen: true }));
    const out = (await svc.getVendor(VID, {
      id: ADMIN,
      role: 'admin',
    } as never)) as unknown as Record<string, unknown>;
    expect(out.id).toBe(VID);
  });
  it('guest list/search SQL excludes frozen vendors', async () => {
    const { svc, clauses } = makeCatalog(vendorRow());
    await svc.listVendors(
      undefined,
      undefined,
      undefined,
      false,
      'الإخلاص',
      undefined,
      undefined,
      undefined,
    );
    expect(clauses.join(' ')).toMatch(/activityFrozen/);
  });
  it('signed-in stranger list SQL excludes frozen vendors', async () => {
    const { svc, clauses } = makeCatalog(vendorRow());
    await svc.listVendors(
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      { id: STRANGER, role: 'customer' } as never,
    );
    expect(clauses.join(' ')).toMatch(/activityFrozen/);
  });
  it('own-scope list SQL does NOT exclude own frozen vendor', async () => {
    const { svc, clauses } = makeCatalog(vendorRow());
    await svc.listVendors(
      undefined,
      undefined,
      OWNER,
      false,
      undefined,
      undefined,
      undefined,
      { id: OWNER, role: 'customer' } as never,
    );
    expect(clauses.join(' ')).not.toMatch(/activityFrozen/);
  });
});

describe('catalog search oracles (dynamic synthetic)', () => {
  it('guest q clause: no business phone, no owner name/phone', async () => {
    const { svc, clauses } = makeCatalog(vendorRow());
    await svc.listVendors(
      undefined,
      undefined,
      undefined,
      false,
      '0101111',
      undefined,
      undefined,
      undefined,
    );
    const sql = clauses.join(' ');
    expect(sql).not.toContain('v.phone');
    expect(sql).not.toContain('u.phone');
    expect(sql).not.toContain('fullName');
  });
  it('signed-in stranger q clause: business phone+owner name, never owner account phone', async () => {
    const { svc, clauses } = makeCatalog(vendorRow());
    await svc.listVendors(
      undefined,
      undefined,
      undefined,
      false,
      '0107777',
      undefined,
      undefined,
      { id: STRANGER, role: 'customer' } as never,
    );
    const sql = clauses.join(' ');
    expect(sql).toContain('v.phone');
    expect(sql).not.toContain('u.phone');
  });
  it('guest list row carries no phone/private values', async () => {
    const { svc } = makeCatalog(vendorRow());
    const rows = (await svc.listVendors(
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
    )) as unknown as Array<Record<string, unknown>>;
    expect(rows[0].phone).toBeNull();
    const json = JSON.stringify(rows);
    for (const s of [
      SECRET_WALLET,
      '01011112222',
      '01077776666',
      'SECRET_FREEZE_REASON',
    ])
      expect(json).not.toContain(s);
    for (const k of PRIVATE_KEYS) expect(rows[0]).not.toHaveProperty(k);
  });
});

// ---- People: employee candidate search ----
const CANDIDATES = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    fullName: 'فاطمة إبراهيم على حسن',
    phone: '01022223333',
    role: 'customer',
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    fullName: 'فاطمه ابراهيم علي حسن',
    phone: '01033334444',
    role: 'customer',
  },
  {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    fullName: 'خالد سمير محمود رضوان',
    phone: '01044445555',
    role: 'customer',
  },
];
function makePeople() {
  const args: unknown[] = Array.from({ length: 32 }, () => ({
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
  }));
  args[11] = {
    findOne: (o: { where?: { id?: string; phone?: string } }) =>
      Promise.resolve(
        o?.where?.id === VID
          ? {
              id: VID,
              ownerId: OWNER,
              status: 'approved',
              activityFrozen: false,
            }
          : null,
      ),
  };
  args[13] = {
    findOne: (o: { where?: { id?: string; phone?: string } }) => {
      if (o?.where?.phone)
        return Promise.resolve(
          CANDIDATES.find((c) => c.phone === o.where.phone) ?? null,
        );
      if (o?.where?.id)
        return Promise.resolve(
          usersById[o.where.id] ??
            CANDIDATES.find((c) => c.id === o.where.id) ??
            null,
        );
      return Promise.resolve(null);
    },
  };
  args[27] = {
    getRepository: () => ({
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
    }),
    query: () => Promise.resolve([]),
  };
  return new (
    PeopleService as unknown as new (...a: unknown[]) => PeopleService
  )(...args);
}
const ACTOR = { id: OWNER, role: 'customer' } as never;
describe('employee candidate search name+phone (dynamic synthetic)', () => {
  it('name alone rejected, phone alone rejected, blank rejected', async () => {
    const svc = makePeople();
    await expect(
      svc.searchTeamCandidate(VID, ACTOR, 'فاطمة إبراهيم على حسن', undefined),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.searchTeamCandidate(VID, ACTOR, undefined, '01022223333'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.searchTeamCandidate(VID, ACTOR, '  ', '01022223333'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.searchTeamCandidate(VID, ACTOR, 'فاطمة', '  '),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('exact name + wrong phone = not found (name alone reveals nothing)', async () => {
    const svc = makePeople();
    await expect(
      svc.searchTeamCandidate(
        VID,
        ACTOR,
        'فاطمة إبراهيم على حسن',
        '01099990000',
      ),
    ).resolves.toEqual({ found: false, name: null });
  });
  it('different person name + target phone = not found', async () => {
    const svc = makePeople();
    await expect(
      svc.searchTeamCandidate(
        VID,
        ACTOR,
        'خالد سمير محمود رضوان',
        '01022223333',
      ),
    ).resolves.toEqual({ found: false, name: null });
  });
  it('normalized variants + exact phone = found, masked only, no id/phone', async () => {
    const svc = makePeople();
    const out = (await svc.searchTeamCandidate(
      VID,
      ACTOR,
      'فاطمه ابراهيم علي حسن',
      '01022223333',
    )) as { found: boolean; name: string };
    expect(out.found).toBe(true);
    expect(Object.keys(out).sort()).toEqual(['found', 'name']);
    expect(out.name).not.toContain('إبراهيم'); // masked beyond 2nd initial
    expect(JSON.stringify(out)).not.toContain('01022223333');
    expect(JSON.stringify(out)).not.toContain('aaaaaaaa');
  });
  it('+20 / 0020 forms of exact phone match, one digit off does not', async () => {
    const svc = makePeople();
    await expect(
      svc.searchTeamCandidate(
        VID,
        ACTOR,
        'فاطمة إبراهيم على حسن',
        '+20 102 222 3333',
      ),
    ).resolves.toMatchObject({ found: true });
    await expect(
      svc.searchTeamCandidate(
        VID,
        ACTOR,
        'فاطمة إبراهيم على حسن',
        '00201022223333',
      ),
    ).resolves.toMatchObject({ found: true });
    await expect(
      svc.searchTeamCandidate(
        VID,
        ACTOR,
        'فاطمة إبراهيم على حسن',
        '01022223334',
      ),
    ).resolves.toEqual({ found: false, name: null });
  });
  it('two people, same normalized name: phone decides which person, no mixing', async () => {
    const svc = makePeople();
    // Both normalize identically; each phone resolves only its owner.
    expect(normalizeArabicName(CANDIDATES[0].fullName)).toBe(
      normalizeArabicName(CANDIDATES[1].fullName),
    );
    const a = (await svc.searchTeamCandidate(
      VID,
      ACTOR,
      'فاطمه ابراهيم علي حسن',
      '01022223333',
    )) as { found: boolean; name: string };
    const b = (await svc.searchTeamCandidate(
      VID,
      ACTOR,
      'فاطمة إبراهيم على حسن',
      '01033334444',
    )) as { found: boolean; name: string };
    expect(a.found).toBe(true);
    expect(b.found).toBe(true);
    // masked names differ by registered spelling of first token
    expect(a.name.startsWith('فاطمة')).toBe(true);
    expect(b.name.startsWith('فاطمه')).toBe(true);
  });
  it('non-owner cannot search candidates at all', async () => {
    const svc = makePeople();
    await expect(
      svc.searchTeamCandidate(
        VID,
        { id: STRANGER, role: 'customer' } as never,
        'فاطمة إبراهيم على حسن',
        '01022223333',
      ),
    ).rejects.toBeTruthy();
  });
  it('arabic normalization does not equate distinct names below threshold', () => {
    expect(teamNameMatches('محمد أحمد علي حسن', 'محمد أحمد علي حسين')).toBe(
      true,
    ); // >=70% by design, phone still exact
    expect(teamNameMatches('سارة محمد علي', 'ساره خالد سمير')).toBe(false);
    expect(teamNameMatches('علي حسن', 'على حسن')).toBe(true); // ى/ي fold, phone exact guards identity
    expect(teamNameMatches('أحمد سمير', 'احمد سمير')).toBe(true);
  });
});
