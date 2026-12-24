// viewing.delete button UI (2026-12-15, local synthetic only).
//
// Gap: the owner-ops viewing row rendered «مسح» unconditionally and
// w45AskDeleteViewing guarded on viewing.manage, while the backend
// route+service require viewing.delete — a viewing.manage holder saw
// the button, confirmed, then got 403; a viewing.delete holder
// without viewing.manage was blocked in the UI; and the vendor/hall
// cards had no delete button at all, so a team member explicitly
// granted viewing.delete for his activity had no surface to use it.
//
// Fix: canViewingDelete(bizId) mirrors the backend (platform code via
// hasCode, scoped holder only on his vendor, explicit team grant on
// THIS activity; a plain activity owner does not pass server-side and
// does not see it). Button hidden — never disabled — on both the
// owner-ops row and the vendor cards; handler guards on the same
// predicate and keeps the w6ConfirmDo confirm. Backend audit already
// exists and is pinned below (viewing_request.deleted + notify).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const COMMERCE = fs.readFileSync(
  path.join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

const SRC =
  slice(
    'function canViewingDelete(bizId){',
    'function vendorViewingListHTML(b){',
  ) + slice('function w45AskDeleteViewing(id){', 'function w45EditDoctor(id){');

const BIZ = 'biz-1';
const OTHER = 'biz-2';
const VID = '11111111-1111-4111-8111-111111111111';

interface ViewingRow {
  serverId?: string | null;
  biz?: string;
  no?: string;
  number?: string;
  id?: string;
  status?: string;
  customer?: string;
  [key: string]: unknown;
}
interface ConfirmSpec {
  run: () => void;
  [key: string]: unknown;
}
interface ViewingCtx {
  canViewingDelete: (bizId: string) => boolean;
  vendorViewingCardsHTML: (rows: ViewingRow[]) => string;
  w45AskDeleteViewing: (id: string) => void;
}
interface ViewingSandbox {
  S: { scopeVendorId: string | null; viewingRequests: ViewingRow[] };
  window: { __w45: { viewing: ViewingRow[] } };
  [key: string]: unknown;
}
function makeCtx(opts: {
  codes?: string[];
  scopeVendorId?: string | null;
  memberships?: Record<string, { codes: string[]; status?: string }>;
  mirror?: ViewingRow[];
  ops?: ViewingRow[];
  apiDeleteImpl?: () => Promise<unknown>;
}) {
  const calls: {
    deny: string[];
    confirm: { title: string; spec: ConfirmSpec } | null;
    deleted: string[];
    toasts: string[];
  } = { deny: [], confirm: null, deleted: [], toasts: [] };
  const sandbox: ViewingSandbox = {
    console,
    S: {
      scopeVendorId: opts.scopeVendorId ?? null,
      viewingRequests: opts.mirror ?? [],
    },
    window: { __w45: { viewing: opts.ops ?? [] } },
    esc: (s: string | number | null | undefined) => String(s ?? ''),
    escU: (s: string | number | null | undefined) =>
      '<bdi data-no-i18n data-user-content>' + String(s ?? '') + '</bdi>',
    escJs: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    bizOf: (id: string) => ({ id, name: 'قاعة الاختبار' }),
    hasCode: (c: string) => (opts.codes ?? []).includes(c),
    teamMembershipFor: (bizId: string) => {
      const m = (opts.memberships ?? {})[bizId];
      return m ? { vendorId: bizId, ...m } : null;
    },
    teamEffectiveStatus: (m: { status?: string }) => m.status ?? 'active',
    teamEffectiveCodes: (m: { codes?: string[] }) => m.codes ?? [],
    denyPerm: (label: string) => calls.deny.push(label),
    toast: (m: string) => calls.toasts.push(m),
    toastSticky: (m: string) => calls.toasts.push(m),
    render: () => undefined,
    closeModal: () => undefined,
    w9Tombstone: () => undefined,
    w9Untombstone: () => undefined,
    w9DeleteRefusalMsg: () => 'refused',
    w6ResolveDelRecord: (_kind: string, id: string) => {
      const ops = sandbox.window.__w45.viewing;
      const vw = ops.find((x) => x.id === id);
      if (vw) return { name: String(vw.number || vw.id) };
      const vm2 = sandbox.S.viewingRequests.find((x) => x.serverId === id);
      return vm2 ? { name: String(vm2.no || vm2.serverId) } : null;
    },
    w6ConfirmDo: (
      title: string,
      _html: string,
      _btn: string,
      spec: ConfirmSpec,
    ) => {
      calls.confirm = { title, spec };
    },
    apiDelete: (url: string) => {
      calls.deleted.push(url);
      return (
        opts.apiDeleteImpl ?? (() => Promise.resolve({ deleted: true }))
      )();
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SRC, ctx);
  return {
    ctx: sandbox as unknown as ViewingCtx,
    calls,
    sandbox,
  };
}

const card = (over: Partial<ViewingRow> = {}): ViewingRow => ({
  serverId: VID,
  biz: BIZ,
  customer: 'عميل',
  no: 'VW-1',
  date: '2026-12-20',
  startTime: '10:00',
  status: 'confirmed',
  time: '2026-12-15',
  ...over,
});

describe('canViewingDelete mirrors viewing.delete backend', () => {
  it('platform holder passes; viewing.manage alone does not', () => {
    expect(
      makeCtx({ codes: ['viewing.delete'] }).ctx.canViewingDelete(BIZ),
    ).toBe(true);
    expect(
      makeCtx({
        codes: ['viewing.manage', 'viewing.view'],
      }).ctx.canViewingDelete(BIZ),
    ).toBe(false);
    expect(makeCtx({ codes: [] }).ctx.canViewingDelete(BIZ)).toBe(false);
  });
  it('scoped holder only on his own vendor', () => {
    const o = { codes: ['viewing.delete'], scopeVendorId: BIZ };
    expect(makeCtx(o).ctx.canViewingDelete(BIZ)).toBe(true);
    expect(makeCtx(o).ctx.canViewingDelete(OTHER)).toBe(false);
  });
  it('explicit team grant on THIS activity only, active only', () => {
    const grant = { memberships: { [BIZ]: { codes: ['viewing.delete'] } } };
    expect(makeCtx(grant).ctx.canViewingDelete(BIZ)).toBe(true);
    expect(makeCtx(grant).ctx.canViewingDelete(OTHER)).toBe(false);
    const inactive = {
      memberships: {
        [BIZ]: { codes: ['viewing.delete'], status: 'suspended' },
      },
    };
    expect(makeCtx(inactive).ctx.canViewingDelete(BIZ)).toBe(false);
    const noGrant = { memberships: { [BIZ]: { codes: ['viewing.view'] } } };
    expect(makeCtx(noGrant).ctx.canViewingDelete(BIZ)).toBe(false);
  });
});

describe('vendor viewing cards: button hidden, not disabled', () => {
  it('shown with the code, absent without it, never disabled', () => {
    const withCode = makeCtx({
      codes: ['viewing.delete'],
    }).ctx.vendorViewingCardsHTML([card()]);
    expect(withCode).toContain(`w45AskDeleteViewing('${VID}')`);
    expect(withCode).not.toMatch(
      /w45AskDeleteViewing\('[^']*'\)"[^>]*disabled/,
    );
    const without = makeCtx({
      codes: ['viewing.manage'],
    }).ctx.vendorViewingCardsHTML([card()]);
    expect(without).not.toContain('w45AskDeleteViewing');
  });
  it('team grant shows it; legacy / serverless rows never do', () => {
    const team = makeCtx({
      memberships: { [BIZ]: { codes: ['viewing.delete'] } },
    }).ctx;
    expect(team.vendorViewingCardsHTML([card()])).toContain(
      'w45AskDeleteViewing',
    );
    const owner = makeCtx({ codes: ['viewing.delete'] }).ctx;
    expect(
      owner.vendorViewingCardsHTML([card({ legacy: true })]),
    ).not.toContain('w45AskDeleteViewing');
    expect(
      owner.vendorViewingCardsHTML([card({ serverId: null })]),
    ).not.toContain('w45AskDeleteViewing');
  });
  it('owner-ops row button is gated by the same predicate (source pin)', () => {
    expect(HTML).toContain(
      'canViewingDelete(v.vendorId || v.biz) ? \'<button class="btn btn-danger btn-sm" onclick="w45AskDeleteViewing(',
    );
    expect(HTML).not.toContain(
      "guardCode('viewing.manage','مسح طلبات المعاينة')",
    );
  });
});

describe('w45AskDeleteViewing: guard + confirm + delete', () => {
  it('without viewing.delete: denied, no confirm, no DELETE', () => {
    const { ctx, calls } = makeCtx({
      codes: ['viewing.manage'],
      mirror: [{ serverId: VID, biz: BIZ, no: 'VW-1', status: 'pending' }],
    });
    ctx.w45AskDeleteViewing(VID);
    expect(calls.deny).toEqual(['مسح طلبات المعاينة']);
    expect(calls.confirm).toBeNull();
    expect(calls.deleted).toEqual([]);
  });
  it('team-granted member: confirm first, then DELETE + mirror removal', async () => {
    const { ctx, calls, sandbox } = makeCtx({
      memberships: { [BIZ]: { codes: ['viewing.delete'] } },
      mirror: [
        {
          serverId: VID,
          biz: BIZ,
          no: 'VW-1',
          status: 'pending',
          customer: 'عميل',
        },
      ],
    });
    ctx.w45AskDeleteViewing(VID);
    expect(calls.confirm?.title).toBe('مسح طلب المعاينة نهائي');
    expect(calls.deleted).toEqual([]); // nothing before confirm
    calls.confirm?.spec.run();
    expect(calls.deleted).toEqual([`/viewing-requests/${VID}`]);
    expect(sandbox.S.viewingRequests).toEqual([]);
    await Promise.resolve();
  });
  it('server refusal restores the mirror row', async () => {
    const { ctx, calls, sandbox } = makeCtx({
      codes: ['viewing.delete'],
      mirror: [{ serverId: VID, biz: BIZ, no: 'VW-1', status: 'pending' }],
      apiDeleteImpl: () => Promise.reject(new Error('403')),
    });
    ctx.w45AskDeleteViewing(VID);
    calls.confirm?.spec.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(sandbox.S.viewingRequests).toHaveLength(1);
  });
});

describe('backend audit exists (verify, not rebuild)', () => {
  it('route + service require viewing.delete, audit + notify on delete', () => {
    expect(COMMERCE).toContain("@RequirePermissions('viewing.delete')");
    expect(COMMERCE).toMatch(
      /assertOwnerOrGrantedForVendor\(this\.ds, user, vr\?\.vendorId \?\? null, \[\s*'viewing\.delete',?\s*\]\)/,
    );
    const svc = COMMERCE.slice(COMMERCE.indexOf('async deleteViewingRequest'));
    const body = svc.slice(0, svc.indexOf('async deleteResource'));
    expect(body).toContain("action: 'viewing_request.deleted'");
    expect(body).toMatch(/this\.audit\.save\(\s*this\.audit\.create\(\{/);
    expect(body).toMatch(/await this\.notify\(\s*vr\.userId/);
    expect(body).toContain('await this.viewingRequests.remove(vr)');
  });
});
