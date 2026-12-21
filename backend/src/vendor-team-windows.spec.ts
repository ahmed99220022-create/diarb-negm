// خيارات موظف النشاط بمدة (أحمد 2026-12-15): تفعيل/تعطيل كل خيار
// لموظفي التاجر الخاصين بنشاطه — دائمًا أو بمدة، والمنع يكسب.
// وحدة نقية: جدول حقيقة المساعدات المركزية في rbac + التحقق +
// الكتالوج حسب النشاط + حارس معماري ضد أي فحص مباشر برّه المساعدات.
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import {
  teamRowEffectiveActive,
  effectiveTeamPermissions,
  teamRowGrants,
  teamRowDenies,
  visibleTeamWindows,
  buildTeamPermissionWindow,
  buildTeamPermissionWindows,
  mergeTeamPermissionWindow,
  teamPermissionOptionsForActivity,
  TEAM_GRANTABLE_PERMISSIONS,
  invitationPermissionWindowsView,
  materializeInvitationPermissionWindows,
  teamPermissionLabelAr,
} from './rbac';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const H = 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
let seq = 0;
const win = (
  code: string | null,
  effect: 'allow' | 'deny',
  fromMs: number,
  toMs: number,
) => ({
  id: `w${++seq}`,
  code,
  effect,
  startsAt: iso(fromMs),
  endsAt: iso(toMs),
  createdBy: 'owner-1',
  createdAt: iso(NOW.getTime() - H),
});
const active = (code: string | null, effect: 'allow' | 'deny') =>
  win(code, effect, NOW.getTime() - H, NOW.getTime() + H);
const future = (code: string | null, effect: 'allow' | 'deny') =>
  win(code, effect, NOW.getTime() + H, NOW.getTime() + 2 * H);
const past = (code: string | null, effect: 'allow' | 'deny') =>
  win(code, effect, NOW.getTime() - 2 * H, NOW.getTime() - H);
const row = (over: Record<string, unknown> = {}) => ({
  status: 'active',
  permissions: ['orders.view', 'payments.view'],
  permissionWindows: [],
  ...over,
});

describe('team windows — legacy + truth table', () => {
  it('legacy [] unchanged: active grants base, inactive grants nothing', () => {
    expect(teamRowEffectiveActive(row(), NOW)).toBe(true);
    expect(effectiveTeamPermissions(row(), NOW)).toEqual([
      'orders.view',
      'payments.view',
    ]);
    expect(teamRowGrants(row(), 'orders.view', NOW)).toBe(true);
    expect(teamRowGrants(row(), 'products.create', NOW)).toBe(false);
    const off = row({ status: 'inactive' });
    expect(teamRowEffectiveActive(off, NOW)).toBe(false);
    expect(effectiveTeamPermissions(off, NOW)).toEqual([]);
    expect(teamRowGrants(off, 'orders.view', NOW)).toBe(false);
    expect(teamRowEffectiveActive(null, NOW)).toBe(false);
    expect(effectiveTeamPermissions(undefined, NOW)).toEqual([]);
  });

  it('temporary allow adds a permission, then expiry removes it', () => {
    const r = row({ permissionWindows: [active('products.create', 'allow')] });
    expect(teamRowGrants(r, 'products.create', NOW)).toBe(true);
    expect(effectiveTeamPermissions(r, NOW)).toContain('products.create');
    const expired = row({
      permissionWindows: [past('products.create', 'allow')],
    });
    expect(teamRowGrants(expired, 'products.create', NOW)).toBe(false);
    const notYet = row({
      permissionWindows: [future('products.create', 'allow')],
    });
    expect(teamRowGrants(notYet, 'products.create', NOW)).toBe(false);
  });

  it('temporary deny removes a base permission; deny wins over allow', () => {
    const denied = row({
      permissionWindows: [active('payments.view', 'deny')],
    });
    expect(teamRowGrants(denied, 'payments.view', NOW)).toBe(false);
    expect(effectiveTeamPermissions(denied, NOW)).toEqual(['orders.view']);
    // Stored overlap (should be rejected at write) still resolves deny-first.
    const both = row({
      permissionWindows: [
        active('orders.view', 'allow'),
        active('orders.view', 'deny'),
      ],
    });
    expect(teamRowGrants(both, 'orders.view', NOW)).toBe(false);
    expect(teamRowDenies(both, 'orders.view', NOW)).toBe(true);
  });

  it('whole-member windows: deny disables, allow re-enables an inactive member', () => {
    const disabled = row({ permissionWindows: [active(null, 'deny')] });
    expect(teamRowEffectiveActive(disabled, NOW)).toBe(false);
    expect(effectiveTeamPermissions(disabled, NOW)).toEqual([]);
    const enabled = row({
      status: 'inactive',
      permissionWindows: [active(null, 'allow')],
    });
    expect(teamRowEffectiveActive(enabled, NOW)).toBe(true);
    expect(teamRowGrants(enabled, 'orders.view', NOW)).toBe(true);
    // Member deny beats member allow and per-code allow.
    const both = row({
      status: 'inactive',
      permissionWindows: [
        active(null, 'allow'),
        active(null, 'deny'),
        active('orders.view', 'allow'),
      ],
    });
    expect(teamRowEffectiveActive(both, NOW)).toBe(false);
    expect(effectiveTeamPermissions(both, NOW)).toEqual([]);
    // Per-code allow alone never activates an inactive member.
    const codeOnly = row({
      status: 'inactive',
      permissionWindows: [active('orders.view', 'allow')],
    });
    expect(teamRowEffectiveActive(codeOnly, NOW)).toBe(false);
    expect(teamRowGrants(codeOnly, 'orders.view', NOW)).toBe(false);
  });

  it('boundaries are [startsAt, endsAt)', () => {
    const w = win('products.create', 'allow', NOW.getTime(), NOW.getTime() + H);
    const r = row({ permissionWindows: [w] });
    expect(teamRowGrants(r, 'products.create', NOW)).toBe(true);
    expect(
      teamRowGrants(r, 'products.create', new Date(NOW.getTime() + H)),
    ).toBe(false);
    expect(
      teamRowGrants(r, 'products.create', new Date(NOW.getTime() - 1)),
    ).toBe(false);
  });

  it('payments.view -> subscriptions.view alias respects both denies', () => {
    expect(teamRowGrants(row(), 'subscriptions.view', NOW)).toBe(true);
    const denyPay = row({
      permissionWindows: [active('payments.view', 'deny')],
    });
    expect(teamRowGrants(denyPay, 'subscriptions.view', NOW)).toBe(false);
    const denySub = row({
      permissions: ['payments.view', 'subscriptions.view'],
      permissionWindows: [active('subscriptions.view', 'deny')],
    });
    expect(teamRowGrants(denySub, 'subscriptions.view', NOW)).toBe(false);
    expect(teamRowGrants(denySub, 'payments.view', NOW)).toBe(true);
    const allowPay = row({
      permissions: [],
      permissionWindows: [active('payments.view', 'allow')],
    });
    expect(teamRowGrants(allowPay, 'subscriptions.view', NOW)).toBe(true);
  });

  it('own-activity codes grant (Ahmed 2026-12-15); platform / invented codes never grant, base or window', () => {
    const r = row({
      permissions: [
        'refunds.execute',
        'coupons.manage',
        'ads.manage',
        'admin.reports',
        'subscriptions.manage',
        'vendors.manage',
        '*',
        'orders.fly',
      ],
      permissionWindows: [
        active('refunds.execute', 'allow'),
        active('*', 'allow'),
        active('admin.reports', 'allow'),
      ],
    });
    expect(effectiveTeamPermissions(r, NOW).sort()).toEqual([
      'ads.manage',
      'coupons.manage',
      'refunds.execute',
    ]);
    expect(teamRowGrants(r, 'refunds.execute', NOW)).toBe(true);
    expect(teamRowGrants(r, 'coupons.manage', NOW)).toBe(true);
    expect(teamRowGrants(r, 'ads.manage', NOW)).toBe(true);
    expect(teamRowGrants(r, 'admin.reports', NOW)).toBe(false);
    expect(teamRowGrants(r, 'subscriptions.manage', NOW)).toBe(false);
    expect(teamRowGrants(r, 'vendors.manage', NOW)).toBe(false);
    expect(teamRowGrants(r, '*', NOW)).toBe(false);
  });
});

describe('team windows — malformed stored data fails closed', () => {
  it('garbage shapes never grant', () => {
    for (const permissionWindows of [
      'yes',
      42,
      {},
      [null],
      ['x'],
      [[]],
      [{ code: 'products.create', effect: 'allow' }],
      [
        {
          code: 'products.create',
          effect: 'maybe',
          startsAt: iso(0),
          endsAt: iso(NOW.getTime() + H),
          id: 'a',
          createdBy: 'o',
          createdAt: iso(0),
        },
      ],
      [
        {
          code: 7,
          effect: 'allow',
          startsAt: iso(0),
          endsAt: iso(NOW.getTime() + H),
          id: 'a',
          createdBy: 'o',
          createdAt: iso(0),
        },
      ],
      [
        {
          code: 'products.create',
          effect: 'allow',
          startsAt: 'junk',
          endsAt: iso(NOW.getTime() + H),
          id: 'a',
          createdBy: 'o',
          createdAt: iso(0),
        },
      ],
      // allow without identity fields is ignored
      [
        {
          code: 'products.create',
          effect: 'allow',
          startsAt: iso(NOW.getTime() - H),
          endsAt: iso(NOW.getTime() + H),
        },
      ],
      // inverted window ignored
      [win('products.create', 'allow', NOW.getTime() + H, NOW.getTime() - H)],
    ]) {
      const r = row({ permissions: [], permissionWindows });
      expect(teamRowGrants(r, 'products.create', NOW)).toBe(false);
      expect(visibleTeamWindows(r, NOW)).toEqual([]);
    }
    expect(teamRowEffectiveActive(row({ status: 'garbage' }), NOW)).toBe(false);
    expect(
      effectiveTeamPermissions(row({ permissions: 'orders.view' }), NOW),
    ).toEqual([]);
  });

  it('a deny with valid dates/code applies even if identity fields are missing', () => {
    const r = row({
      permissionWindows: [
        {
          code: 'payments.view',
          effect: 'deny',
          startsAt: iso(NOW.getTime() - H),
          endsAt: iso(NOW.getTime() + H),
        },
      ],
    });
    expect(teamRowGrants(r, 'payments.view', NOW)).toBe(false);
  });

  it('visible windows are well-formed, unexpired, sorted', () => {
    const r = row({
      permissionWindows: [
        future('orders.view', 'deny'),
        active('payments.view', 'deny'),
        past('orders.view', 'allow'),
      ],
    });
    const vis = visibleTeamWindows(r, NOW);
    expect(vis.map((w) => w.code)).toEqual(['payments.view', 'orders.view']);
  });
});

describe('team windows — write validation', () => {
  const opts = { createdBy: 'owner-1', id: 'new-id', now: NOW };
  it('builds a server-stamped window; startsAt defaults to now', () => {
    const w = buildTeamPermissionWindow(
      { code: 'payments.view', effect: 'deny', endsAt: iso(NOW.getTime() + H) },
      opts,
    );
    expect(w).toMatchObject({
      id: 'new-id',
      code: 'payments.view',
      effect: 'deny',
      startsAt: NOW.toISOString(),
      createdBy: 'owner-1',
      createdAt: NOW.toISOString(),
    });
    const member = buildTeamPermissionWindow(
      {
        code: null,
        effect: 'allow',
        startsAt: iso(NOW.getTime()),
        endsAt: iso(NOW.getTime() + H),
      },
      opts,
    );
    expect(member.code).toBeNull();
  });

  it('rejects identity/unknown fields, bad codes, bad dates, inverted and >366d', () => {
    const base = {
      code: 'orders.view',
      effect: 'allow',
      endsAt: iso(NOW.getTime() + H),
    };
    for (const bad of [
      { ...base, id: 'mine' },
      { ...base, createdBy: 'me' },
      { ...base, userId: 'x' },
      { ...base, vendorId: 'x' },
      { ...base, extra: 1 },
      { ...base, code: 'admin.reports' },
      { ...base, code: 'admin.config' },
      { ...base, code: 'subscriptions.manage' },
      { ...base, code: 'vendors.manage' },
      { ...base, code: 5 },
      { ...base, effect: 'maybe' },
      { ...base, endsAt: undefined },
      { ...base, endsAt: 'tomorrow' },
      { ...base, endsAt: '2026-12-16' }, // no time/timezone
      { ...base, startsAt: iso(NOW.getTime() + 2 * H) },
      { ...base, endsAt: iso(NOW.getTime() + 367 * 24 * H) },
      null,
      [],
      'x',
    ]) {
      expect(() => buildTeamPermissionWindow(bad, opts)).toThrow(
        /[\u0600-\u06FF]/,
      );
    }
    // exactly 366 days is allowed
    expect(
      buildTeamPermissionWindow(
        { ...base, endsAt: iso(NOW.getTime() + 366 * 24 * H) },
        opts,
      ).effect,
    ).toBe('allow');
    // own-activity codes are valid window codes (Ahmed 2026-12-15)
    for (const code of [
      'refunds.execute',
      'coupons.manage',
      'ads.manage',
      'ads.delete',
    ]) {
      expect(buildTeamPermissionWindow({ ...base, code }, opts).code).toBe(
        code,
      );
    }
  });

  it('merge rejects same-code overlap (incl. whole member), prunes expired, caps at 50', () => {
    const existing = row({
      permissionWindows: [
        active('orders.view', 'deny'),
        past('payments.view', 'deny'),
      ],
    });
    const clash = buildTeamPermissionWindow(
      { code: 'orders.view', effect: 'allow', endsAt: iso(NOW.getTime() + H) },
      opts,
    );
    expect(() => mergeTeamPermissionWindow(existing, clash, NOW)).toThrow(
      /بتتقاطع/,
    );
    const okWin = buildTeamPermissionWindow(
      {
        code: 'payments.view',
        effect: 'allow',
        endsAt: iso(NOW.getTime() + H),
      },
      opts,
    );
    const merged = mergeTeamPermissionWindow(existing, okWin, NOW);
    // expired payments deny pruned, active orders deny kept, new appended
    expect(merged).toHaveLength(2);
    expect(merged[1].id).toBe('new-id');
    const memberClash = row({ permissionWindows: [active(null, 'deny')] });
    expect(() =>
      mergeTeamPermissionWindow(
        memberClash,
        buildTeamPermissionWindow(
          { code: null, effect: 'allow', endsAt: iso(NOW.getTime() + H) },
          opts,
        ),
        NOW,
      ),
    ).toThrow(/بتتقاطع/);
    const many = row({
      permissionWindows: Array.from({ length: 50 }, (_, i) =>
        win(
          'orders.view',
          'allow',
          NOW.getTime() + (i + 1) * H,
          NOW.getTime() + (i + 1) * H + 1000,
        ),
      ),
    });
    expect(() => mergeTeamPermissionWindow(many, okWin, NOW)).toThrow(/50/);
  });

  it('invitation window list validates as a set and drops expired', () => {
    let n = 0;
    const built = buildTeamPermissionWindows(
      [
        {
          code: 'payments.view',
          effect: 'allow',
          endsAt: iso(NOW.getTime() + H),
        },
        {
          code: null,
          effect: 'deny',
          startsAt: iso(NOW.getTime() - 2 * H),
          endsAt: iso(NOW.getTime() - H),
        },
      ],
      { createdBy: 'owner-1', newId: () => `id-${++n}`, now: NOW },
    );
    expect(built).toHaveLength(1);
    expect(built[0].id).toBe('id-1');
    expect(() =>
      buildTeamPermissionWindows(
        [
          {
            code: 'orders.view',
            effect: 'allow',
            endsAt: iso(NOW.getTime() + H),
          },
          {
            code: 'orders.view',
            effect: 'deny',
            endsAt: iso(NOW.getTime() + H),
          },
        ],
        { createdBy: 'o', newId: () => 'x', now: NOW },
      ),
    ).toThrow(/بتتقاطع/);
    expect(
      buildTeamPermissionWindows(undefined, {
        createdBy: 'o',
        newId: () => 'x',
        now: NOW,
      }),
    ).toEqual([]);
    expect(() =>
      buildTeamPermissionWindows('x', {
        createdBy: 'o',
        newId: () => 'x',
        now: NOW,
      }),
    ).toThrow();
  });
});

describe('team permission catalogue by activity', () => {
  const codes = (slug: string | null, kind?: string | null) =>
    teamPermissionOptionsForActivity(slug, kind).map((o) => o.code);
  it('restaurant gets orders/products/delivery/money, not courier-accept or hall pricing', () => {
    const c = codes('restaurants');
    for (const code of [
      'orders.view',
      'orders.confirm_payment',
      'products.create',
      'deliveries.assign',
      'payments.view',
      'refunds.cash_proof',
    ]) {
      expect(c).toContain(code);
    }
    expect(c).not.toContain('deliveries.accept');
    expect(c).not.toContain('hall-pricing.manage');
    expect(c).not.toContain('bookings.view');
    // Own-activity delegation (2026-12-15) is in the catalogue;
    // platform codes never are.
    for (const code of [
      'coupons.manage',
      'refunds.execute',
      'ads.manage',
      'ads.delete',
    ]) {
      expect(c).toContain(code);
    }
    for (const code of [
      'admin.config',
      'subscriptions.manage',
      'vendors.manage',
    ]) {
      expect(c).not.toContain(code);
    }
  });
  it('transport gets courier codes; cars rental gets bookings, used cars do not', () => {
    expect(codes('transport')).toContain('deliveries.accept');
    expect(codes('cars', 'rental')).toContain('bookings.confirm_payment');
    expect(codes('cars', 'used')).not.toContain('bookings.view');
    expect(codes('cars', 'used')).toContain('products.create');
    expect(codes('cars', null)).not.toContain('orders.view');
  });
  it('unknown section is a safe superset; every option is grantable with Arabic label/group', () => {
    const opts = teamPermissionOptionsForActivity('no-such-section');
    expect(opts.length).toBeGreaterThan(30);
    for (const o of teamPermissionOptionsForActivity('restaurants')) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(o.code)).toBe(true);
      expect(o.labelAr).toMatch(/[\u0600-\u06FF]/);
      expect(o.groupAr).toMatch(/[\u0600-\u06FF]/);
    }
    const money = teamPermissionOptionsForActivity('restaurants')
      .filter((o) => o.moneySensitive)
      .map((o) => o.code);
    expect(money).toEqual(
      expect.arrayContaining([
        'payments.view',
        'subscriptions.view',
        'refunds.cash_proof',
        'orders.confirm_payment',
      ]),
    );
  });
});

describe('architecture: no direct team-row decisions outside rbac helpers', () => {
  const srcDir = join(__dirname);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.ts') && !name.endsWith('.spec.ts'))
        files.push(p);
    }
  };
  walk(srcDir);
  const rel = (p: string) => p.slice(srcDir.length + 1);

  it('no VendorTeamMember query filters by status active (windows decide)', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (rel(f) === 'rbac.ts') continue;
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(
        /VendorTeamMember\)\.(?:find|findOne)\(\{[\s\S]{0,160}?\}\)/g,
      )) {
        if (/status:\s*'active'/.test(m[0]))
          offenders.push(`${rel(f)}: ${m[0].slice(0, 80)}`);
      }
      // repository-alias form: this.team.findOne({ where: { ..., status: 'active' } })
      for (const m of text.matchAll(
        /\.team\.(?:find|findOne)\(\{[^}]*status:\s*'active'/g,
      )) {
        offenders.push(`${rel(f)}: ${m[0].slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no direct team row permissions.includes outside rbac', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (rel(f) === 'rbac.ts') continue;
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(
        /\b(?:row|teamRow|team|member)\??\.permissions\.includes/g,
      )) {
        offenders.push(`${rel(f)}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('files touching VendorTeamMember are the justified set; decision files use helpers', () => {
    // Justified non-decision uses: admin/reset delete rows, seed
    // re-points vendorId on merge, catalog deletes on vendor delete,
    // entities declares the table. Everything else must decide via
    // the rbac helpers.
    const decisionFiles = [
      'rbac.ts',
      'auth/auth.module.ts',
      'catalog/catalog.module.ts',
      'commerce/commerce.module.ts',
      'finance/finance.module.ts',
      'ops/ops.module.ts',
      'people/people.module.ts',
      'company-notify.ts',
      'commission-freeze.ts',
      'option-toggle-store.ts',
      'jobs/jobs.module.ts',
      // reviews-extra P1-4/P2-2: own-activity review conflict +
      // self-review checks decide via teamMembershipActive.
      'reviews/reviews.module.ts',
      'uploads/uploads.module.ts',
    ];
    const nonDecision = [
      'entities.ts',
      'admin/admin.module.ts',
      'reset/reset.module.ts',
      'seed.ts',
      // comment-only mentions (grant-duration expiry column doc,
      // workflow status-engine lifecycle doc) — no queries/decisions.
      'grant-duration.ts',
      'workflow/status-engine.ts',
    ];
    const touching = files
      .filter((f) => readFileSync(f, 'utf8').includes('VendorTeamMember'))
      .map(rel)
      .sort();
    expect(touching).toEqual([...decisionFiles, ...nonDecision].sort());
    for (const f of decisionFiles) {
      if (f === 'rbac.ts') continue;
      const text = readFileSync(join(srcDir, f), 'utf8');
      expect(text).toMatch(
        // teamMembershipActive هو helper rbac نفسه (يفوّض
        // teamRowEffectiveActive + انتهاء المنح) — commission-freeze
        // يقرر به عضوية الفريق وقت التجميد
        /teamRowGrants|teamRowEffectiveActive|effectiveTeamPermissions|teamMembershipActive/,
      );
    }
  });

  it('migration is chained before the RLS tail and entities declare jsonb windows', () => {
    const runAll = readFileSync(
      join(srcDir, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    const idx = (name: string) => runAll.indexOf(name);
    expect(idx('vendor-team-permission-windows.sql')).toBeGreaterThan(
      idx('fix-d-session-revocation.sql'),
    );
    expect(idx('vendor-team-permission-windows.sql')).toBeLessThan(
      idx('rls-deny-all-tables.sql'),
    );
    expect(idx('rls-deny-all-tables.sql')).toBeLessThan(
      idx('rls-default-privileges.sql'),
    );
    const sql = readFileSync(
      join(srcDir, '..', 'migrations', 'vendor-team-permission-windows.sql'),
      'utf8',
    );
    expect(sql).toMatch(
      /vendor_team_members[\s\S]*permissionWindows" jsonb NOT NULL DEFAULT '\[\]'/,
    );
    expect(sql).toMatch(
      /vendor_team_invitations[\s\S]*permissionWindows" jsonb NOT NULL DEFAULT '\[\]'/,
    );
    expect(sql.match(/ENABLE ROW LEVEL SECURITY/g)).toHaveLength(2);
    expect(sql).not.toMatch(/CREATE TABLE/i);
    const entities = readFileSync(join(srcDir, 'entities.ts'), 'utf8');
    expect(
      entities.match(/permissionWindows!: TeamPermissionWindow\[\]/g),
    ).toHaveLength(2);
  });

  it('window + catalogue routes exist on the team controller', () => {
    const ops = readFileSync(join(srcDir, 'ops', 'ops.module.ts'), 'utf8');
    expect(ops).toContain("@Get('permission-options')");
    expect(ops).toContain("@Post(':memberId/windows')");
    expect(ops).toContain("@Delete(':memberId/windows/:windowId')");
  });
});

describe('team windows — invitation duration from accept (contract audit §5)', () => {
  const invitedAt = NOW.getTime() - 48 * H; // دعوة من يومين
  const invRow = (windows: unknown[]) => ({
    status: 'pending',
    permissions: [],
    permissionWindows: windows,
    createdAt: new Date(invitedAt),
  });
  it('a 1-hour invite window accepted 2 days later runs a full hour from accept', () => {
    const w = win('payments.view', 'allow', invitedAt, invitedAt + H);
    // ظاهرة للمدعو قبل القبول رغم إن نهايتها المخزنة عدّت
    expect(invitationPermissionWindowsView(invRow([w]), NOW)).toHaveLength(1);
    expect(visibleTeamWindows(invRow([w]), NOW)).toHaveLength(0);
    const out = materializeInvitationPermissionWindows(invRow([w]), NOW);
    expect(out).toHaveLength(1);
    expect(out[0].startsAt).toBe(iso(NOW.getTime()));
    expect(out[0].endsAt).toBe(iso(NOW.getTime() + H));
    expect(
      teamRowGrants(row({ permissionWindows: out }), 'payments.view', NOW),
    ).toBe(true);
  });
  it('future-dated invite windows keep absolute timing; expired future ones drop', () => {
    const fut = win(
      'orders.view',
      'deny',
      NOW.getTime() + H,
      NOW.getTime() + 2 * H,
    );
    const out = materializeInvitationPermissionWindows(invRow([fut]), NOW);
    expect(out[0].startsAt).toBe(iso(NOW.getTime() + H));
    expect(out[0].endsAt).toBe(iso(NOW.getTime() + 2 * H));
    const dead = win(
      'orders.view',
      'deny',
      invitedAt + 24 * H,
      invitedAt + 25 * H,
    );
    // بداية مستقبلية عن الدعوة ونهاية عدّت قبل القبول = مطلقة منتهية
    expect(materializeInvitationPermissionWindows(invRow([dead]), NOW)).toEqual(
      [],
    );
    expect(invitationPermissionWindowsView(invRow([dead]), NOW)).toEqual([]);
  });
  it('whole-member deny duration materializes and Arabic labels name the option', () => {
    const w = win(null, 'deny', invitedAt, invitedAt + 7 * 24 * H);
    const out = materializeInvitationPermissionWindows(invRow([w]), NOW);
    expect(teamRowEffectiveActive(row({ permissionWindows: out }), NOW)).toBe(
      false,
    );
    expect(teamPermissionLabelAr(null)).toContain('كلها');
    expect(teamPermissionLabelAr('payments.view')).toContain('مدفوعات');
    expect(teamPermissionLabelAr('wallet.view')).toContain('محفظة');
    // كتالوج المطعم: كل كود فيه قابل للمنح فعلًا، والمحفظة موجودة،
    // وrefunds.create (صلاحية عميل) مش معروضة كخيار موظف
    const rest = teamPermissionOptionsForActivity('restaurants');
    expect(rest.every((o) => TEAM_GRANTABLE_PERMISSIONS.has(o.code))).toBe(
      true,
    );
    expect(rest.map((o) => o.code)).toContain('wallet.view');
    expect(rest.map((o) => o.code)).not.toContain('refunds.create');
  });
  it('concurrency writers lock the team row in a transaction (contract audit §10)', () => {
    const ops = readFileSync(join(__dirname, 'ops', 'ops.module.ts'), 'utf8');
    const people = readFileSync(
      join(__dirname, 'people', 'people.module.ts'),
      'utf8',
    );
    const segment = (text: string, from: string, to: string) =>
      text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));
    const upd = segment(
      ops,
      'async updateTeamMember',
      'async removeTeamMember',
    );
    expect(upd).toContain("lock: { mode: 'pessimistic_write' }");
    expect(upd).toContain('this.ds.transaction');
    expect(upd).not.toContain('this.team.save');
    const courier = segment(
      people,
      'async setCompanyCourierPermissions',
      'async removeCompanyCourier',
    );
    expect(courier).toContain("lock: { mode: 'pessimistic_write' }");
    expect(courier).toContain('effectiveStatus');
    expect(courier).not.toContain('this.team.save');
    // accept resyncs the invitee stream (§6)
    const respond = segment(
      people,
      'async respondInvitation',
      'async inviteCompanyCourier',
    );
    expect(respond).toContain("closeUser(user.id, 'permissions-changed')");
    expect(respond).toContain('materializeInvitationPermissionWindows(inv)');
  });
});
