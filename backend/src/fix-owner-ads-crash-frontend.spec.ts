// Owner panel «إدارة الإعلانات المدفوعة» crash + menu counter flicker.
//
// Crash root cause (reproduced against a throwaway stack with two paid
// pending ads + the 200 EGP / 30-day package): adminAds() called
// subRevenue() for its «إيرادات الاشتراكات» card, but no function of
// that name existed anywhere in frontend/index.html — every open of
// the tab threw ReferenceError and render() painted «ماقدرناش نعرض
// هذه الصفحة» (and «الرئيسية» kept re-rendering the same admin tab,
// so only a full reload escaped). Fix: define subRevenue() on the
// canonical finance source (GET /finance/report totals.subscription
// via wfinState('owner'), the same number adminFinance shows),
// returning null until the report lands so the card shows «…»,
// never a false zero; wfinRerender now repaints the adscamp tab.
//
// Counter flicker 2 ← 0 ← 2 across reloads: (a) boot race — the
// first ads sync (+1200 ms) can land before a slow bootFromApi
// finishes, filling S.adCampaignsAdmin and raising W4.adsSynced;
// buildServerState then replaces S with a shell whose admin list is
// empty, so the menu read a false «0 قيد المراجعة» until the next
// periodic sync. buildServerState now re-maps the surviving raw
// W4.ads into the new state. (b) w4SyncAds raised adsSynced BEFORE
// mapping and treated a non-array response as an empty list — a
// failed/garbled sync zeroed the counter the same way. The flag now
// rises only after a successful per-row mapping, and a non-array
// response keeps the current list. (c) logout cleared the admin
// list but not adsSynced (same class as the R56 ticket fix), so the
// next login on the same page read «0» until its first sync.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extractFn(name: string): string {
  const i = HTML.indexOf('function ' + name + '(');
  expect(i).toBeGreaterThan(-1);
  let depth = 0;
  for (let k = HTML.indexOf('{', i); k < HTML.length; k++) {
    if (HTML[k] === '{') depth++;
    else if (HTML[k] === '}') {
      depth--;
      if (!depth) return HTML.slice(i, k + 1);
    }
  }
  throw new Error('unbalanced ' + name);
}
function extractAssign(name: string): string {
  // First assignment is the base implementation; later ones are
  // wrappers (w11) appended separately below — taking the last
  // made __w11orig_adminAds point at the wrapper itself (recursion).
  const i = HTML.indexOf('\n' + name + ' = function(){');
  expect(i).toBeGreaterThan(-1);
  let depth = 0;
  for (let k = HTML.indexOf('{', i); k < HTML.length; k++) {
    if (HTML[k] === '{') depth++;
    else if (HTML[k] === '}') {
      depth--;
      if (!depth) return HTML.slice(i + 1, k + 1) + ';';
    }
  }
  throw new Error('unbalanced ' + name);
}

const PKG = [{ id: 'mo', name: 'شهري', days: 30, price: 200 }];
const RAW_ADS = [1, 2].map((n) => ({
  id: 'ad-' + n,
  vendorId: 'biz-1',
  package: 'monthly',
  titleAr: 'إعلان مدفوع ' + n,
  price: '200.00',
  paidAmount: '200.00',
  receiptNumber: 'RCPT-' + n,
  paymentMethod: 'instapay',
  paymentStatus: 'receipt_submitted',
  status: 'pending',
  kind: 'campaign',
  startsAt: '2026-12-10',
  endsAt: '2027-01-09',
  createdAt: '2026-12-10T07:00:00Z',
  impressions: 0,
  clicks: 0,
}));

type MappedAd = { id: string; status: string };
type AdsSandbox = {
  S: { adCampaignsAdmin: MappedAd[] };
  W4: { adsSynced: boolean };
  w4MapAd: (a: (typeof RAW_ADS)[number]) => MappedAd | null;
  subRevenue: () => number | null;
  adminAds: () => string;
  w9MenuCount: (n: number, synced: boolean) => string;
};
function makeSandbox(finData: unknown) {
  const parts = [
    'esc',
    // Stage4 union: adminAds now renders user content via escU
    // (depths) and handler args via escJs — both are defined next
    // to esc in the page, so the harness must extract the real
    // helpers too or it throws ReferenceError: escU is not defined.
    'escU',
    'escJs',
    'fmt',
    'egp',
    'catOf',
    'bizOf',
    'zoneName',
    'adZoneLabel',
    'dateISO',
    'w3FmtCairoDate',
    'adFreeFlags',
    'adPackages',
    'adPkgById',
    'adPkgName',
    'adStatusPill',
    'adCtr',
    'dnAdPayText',
    'adRevenue',
    'subRevenue',
    'icon',
    'dnDashKind',
    'dnDashNum',
    'dnDashFmt',
    'dnDashEgp',
    'dnDashSum',
    'dnDashMirror',
    'statCard',
    'w4UuidToLocal',
    'w4MapAd',
    'w9MenuCount',
  ].map(extractFn);
  const statusLine = HTML.split('\n').find((l) =>
    l.startsWith('var W4_AD_STATUS_LOCAL'),
  );
  expect(statusLine).toBeTruthy();
  parts.push(statusLine as string, extractAssign('adminAds'));
  const w11a = HTML.indexOf('var __w11orig_adminAds');
  const w11b = HTML.indexOf('/* ================= W14', w11a);
  parts.push(HTML.slice(w11a, w11b));
  const finState = { data: finData, loading: false, err: '' };
  const loads: string[] = [];
  const sandbox: Record<string, unknown> = {
    console,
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
    IC: { box: '', wallet: '', tag: '', chart: '', info: '' },
    slugToLocal: (s: string) => s,
    w4IsOwner: () => true,
    S: {
      cats: [],
      zones: [{ id: 'z-city', name: 'وسط البلد' }],
      businesses: [{ id: 'biz-1', name: 'نشاط تجريبي' }],
      settings: { adPackages: PKG },
      serverAdPackages: PKG,
      adCampaigns: [],
      adCampaignsAdmin: [],
      catByUuid: {},
      isOwner: true,
    },
    W4: {
      ads: RAW_ADS,
      adReport: {
        approvedCampaignsRevenue: 0,
        totalImpressions: 0,
        totalClicks: 0,
        revenuePaidTotal: 400,
        paidCampaignsEver: 2,
      },
      adsSynced: true,
    },
    wfinState: () => finState,
    wfinLoad: (v: string) => {
      loads.push(v);
      finState.loading = true;
      return Promise.resolve(null);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(parts.join('\n'), sandbox);
  const api = sandbox as unknown as AdsSandbox;
  api.S.adCampaignsAdmin = RAW_ADS.map((a) => api.w4MapAd(a)).filter(
    (a): a is MappedAd => Boolean(a),
  );
  return { sandbox: api, loads, finState };
}

describe('owner ads tab crash (subRevenue) + counter flicker', () => {
  it('subRevenue is defined and reads totals.subscription from the finance report', () => {
    const { sandbox } = makeSandbox({ totals: { subscription: 350 } });
    expect(typeof sandbox.subRevenue).toBe('function');
    expect(sandbox.subRevenue()).toBe(350);
  });

  it('adminAds renders with two pending paid ads and the 200/30 package readable', () => {
    const { sandbox } = makeSandbox({ totals: { subscription: 0 } });
    const h = sandbox.adminAds();
    expect(h).toContain('باقة الإعلانات');
    expect(h).toContain('value="200"');
    expect(h).toContain('value="30"');
    expect(h).toContain('شهري');
    expect(h).toContain('إعلان مدفوع 1');
    expect(h).toContain('إعلان مدفوع 2');
    expect(h).toContain('حملات قيد المراجعة');
    const pending = sandbox.S.adCampaignsAdmin.filter(
      (a) => a.status === 'pending',
    ).length;
    expect(sandbox.w9MenuCount(pending, sandbox.W4.adsSynced)).toBe('2');
  });

  it('before the finance report lands the card shows … (no false zero) and triggers one load', () => {
    const { sandbox, loads } = makeSandbox(null);
    const h = sandbox.adminAds();
    expect(h).toContain('إيرادات الاشتراكات');
    expect(loads).toEqual(['owner']);
    expect(sandbox.subRevenue()).toBeNull();
  });

  it('w4SyncAds: non-array response keeps list+flag; flag rises only after mapping', async () => {
    const src = extractFn('w4SyncAds');
    type SyncSandbox = {
      S: { adCampaignsAdmin: MappedAd[] };
      W4: { adsSynced: boolean };
      w4SyncAds: () => Promise<void>;
    };
    const mk = (adsResp: unknown): SyncSandbox => {
      const sandbox: Record<string, unknown> = {
        console,
        S: {
          adCampaignsAdmin: [{ id: 'keep', status: 'pending' }],
          adCampaigns: [],
          settings: {},
        },
        W4: {
          ads: [{ id: 'keep', status: 'pending' }],
          adsSynced: true,
          adReport: null,
        },
        w4IsAuthed: () => true,
        w4IsOwner: () => false,
        w4LogErr: () => undefined,
        w4MapAd: (a: MappedAd) => ({ id: a.id, status: a.status }),
        srvAdToPublic: (a: MappedAd) => a,
        apiGet: (p: string) =>
          Promise.resolve(
            p === '/ads' ? adsResp : p === '/ads/unified' ? { ads: [] } : [],
          ),
      };
      vm.createContext(sandbox);
      vm.runInContext(src, sandbox);
      return sandbox as unknown as SyncSandbox;
    };
    const bad = mk({ error: 'nope' });
    await bad.w4SyncAds();
    expect(bad.S.adCampaignsAdmin).toEqual([{ id: 'keep', status: 'pending' }]);
    expect(bad.W4.adsSynced).toBe(true);

    const fresh = mk(RAW_ADS);
    fresh.W4.adsSynced = false;
    fresh.S.adCampaignsAdmin = [];
    await fresh.w4SyncAds();
    expect(fresh.W4.adsSynced).toBe(true);
    expect(
      fresh.S.adCampaignsAdmin.filter((a) => a.status === 'pending'),
    ).toHaveLength(2);
  });

  it('source pins: boot re-maps W4.ads, logout resets adsSynced, rerender covers adscamp', () => {
    expect(HTML).toContain(
      'W4.adsSynced && Array.isArray(W4.ads) && typeof w4MapAd',
    );
    expect(HTML).toContain('W4.adsSynced = false;');
    expect(HTML).toContain("adminTab === 'adscamp'");
    // no call site may read egp(subRevenue()) directly (null -> false zero)
    expect(HTML).not.toContain('egp(subRevenue())');
  });

  it('all 45 frontend script blocks parse', () => {
    const blocks: string[] = [];
    let cur: string[] | null = null;
    for (const line of HTML.split('\n')) {
      const t = line.trim();
      if (t === '<script>') cur = [];
      else if (t.startsWith('<script>') && !t.endsWith('</script>'))
        cur = [t.slice(8)];
      else if (cur && t.endsWith('</script>')) {
        blocks.push([...cur, t.slice(0, -9)].join('\n'));
        cur = null;
      } else if (cur) cur.push(line);
      else if (t.startsWith('<script>') && t.endsWith('</script>'))
        blocks.push(t.slice(8, -9));
    }
    // 40 = 39 base + Excel import block (Phase A-1); a 41st '<script'
    // grep hit sits inside a comment, not a real block.
    expect(blocks).toHaveLength(45); // 44 + content-i18n block, ONE engine (merge 2026-12-15)
    for (const b of blocks) expect(() => new vm.Script(b)).not.toThrow();
  });
});
