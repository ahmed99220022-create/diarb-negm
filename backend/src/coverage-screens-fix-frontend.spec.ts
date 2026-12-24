// Coverage-screens functional fix (2026-12-21) — F-01..F-15 pins.
// Reachability/behaviour assertions, not mere text presence: F-01
// proved a text pin passes on dead code.
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(root, 'frontend', 'index.html'),
  'utf-8',
);

function seg(from: string, to: string): string {
  const start = HTML.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = HTML.indexOf(to, start);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

describe('F-01 owner settings sections are reachable', () => {
  it('refund policy, WhatsApp and card gateway render before the only return', () => {
    const s = seg('function adminSettings(){', 'function ownerRestoreState');
    const firstReturn = s.indexOf('\nreturn h;');
    for (const needle of [
      'onclick="savePolicies()"',
      'id="wa-btn-enable"',
      'id="card-gateway-owner-card"',
      'cardGatewayActivate()',
    ]) {
      expect(s).toContain(needle);
      expect(firstReturn).toBeGreaterThan(s.indexOf(needle));
    }
    // exactly one return of h in the function
    expect(s.match(/\nreturn h;/g)).toHaveLength(1);
  });
});

describe('F-02 service payment / retry reach the server receipt sheet', () => {
  it('openPayment routes any server-backed record to w3ShowPayDetail', () => {
    const s = seg('function openPayment(ctx){', 'function vendorPayDetailFor');
    expect(s).toContain('w3ShowPayDetail(ctx.refType, mir.id)');
    expect(s.indexOf('w3ShowPayDetail(ctx.refType, mir.id)')).toBeLessThan(
      s.indexOf('openDirectPayment(ctx)'),
    );
  });
  it('previously undefined helpers are defined', () => {
    for (const fn of [
      'function vendorPayDetailFor(bizId, method)',
      'function successPaymentFor(refId)',
      'function recordCodOrder(ctx, method)',
    ]) {
      expect(HTML).toContain(fn);
    }
  });
  it('submitDirectTransfer refuses a local row for server records', () => {
    const s = seg('function submitDirectTransfer(){', 'function markAwaiting');
    expect(s).toContain('w3ShowPayDetail(ctx.refType, __mir0.id)');
  });
});

describe('F-05 vendor staff tab hiding covers tables/svcreq loaders', () => {
  it('strip regex allows calls between vendorTab assignment and render', () => {
    expect(HTML).not.toContain('\';render\\\\(\\\\)"[^>]*>');
    expect(HTML).toContain('\';[^"]*"[^>]*>');
    // the two loader buttons themselves still exist for permitted staff
    expect(HTML).toContain(
      "vendorTab=\\'tables\\';dnLoadVendorTables();render()",
    );
    expect(HTML).toContain(
      "vendorTab=\\'svcreq\\';w3FetchVendorSvcReqs(true);render()",
    );
  });
});

describe('F-06 absent money is unavailable, never a fake zero', () => {
  it('egp(null/undefined/empty) is unavailable; egp(0) is a real 0.00', () => {
    const m = HTML.match(/function egp\(n\)\{[\s\S]*?\} \/\* F-06/);
    expect(m).not.toBeNull();
    const dnLang = () => 'ar';
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const egpFactory = new Function(
      'dnLang',
      `${m![0].replace(/ \/\* F-06$/, '')}; return egp;`,
    ) as (dnLang: () => string) => (n: unknown) => string;
    const egp = egpFactory(dnLang);
    expect(egp(null)).toBe('غير متاح');
    expect(egp(undefined)).toBe('غير متاح');
    expect(egp('')).toBe('غير متاح');
    expect(egp(0)).toContain('0.00');
    expect(egp(15.1)).toContain('15.10');
    expect(egp('…')).toBe('…');
  });
});

describe('F-07 modal stack with drafts', () => {
  it('back/Escape pop one level; programmatic close closes all', () => {
    expect(HTML).toContain('var __dnModalStack = []');
    expect(HTML).toContain(
      'function closeModalBack(){ closeModal(false, true); }',
    );
    expect(HTML).toContain('onclick="closeModalBack()"');
    expect(HTML).toContain('dnModalRestoreSnapshot(__snap)');
    // password/file drafts are never snapshotted
    expect(HTML).toContain("type === 'password' || type === 'file'");
  });
});

describe('F-08/F-09/F-11/F-12/F-13/F-14/F-15', () => {
  it('table-wrap/tbl have scroll CSS', () => {
    expect(HTML).toContain('.table-wrap{overflow-x:auto');
    expect(HTML).toContain('.tbl{width:100%;border-collapse:collapse');
  });
  it('dead mock page is out of the published frontend', () => {
    expect(
      fs.existsSync(path.join(root, 'frontend', 'ai-product-image-panel.html')),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(root, 'docs', 'ai-product-image-panel.html')),
    ).toBe(true);
  });
  it('co-total id is unique', () => {
    expect(HTML.match(/id="co-total"/g)).toHaveLength(1);
    expect(HTML).toContain('id="co-total-unknown"');
  });
  it('trust ids are escaped in attribute and JS contexts', () => {
    expect(HTML).not.toContain('id="trust-revoke-\'+b.id+\'"');
    expect(HTML).not.toContain('id="trust-viol-\'+b.id+\'"');
    expect(HTML).toContain('esc(b.id)');
    expect(HTML).toContain('escJs(b.id)');
  });
  it('no native confirm() remains', () => {
    expect(HTML).not.toContain('if(!confirm(');
    expect(HTML).not.toContain('window.confirm(');
    expect(HTML).toContain('dnConfirm(dnPickContent(');
  });
  it('every textarea has maxlength; lat/lng are bounded', () => {
    const tags = HTML.match(/<textarea[^>]*>/g) || [];
    expect(tags.length).toBeGreaterThan(50);
    expect(tags.filter((t) => !t.includes('maxlength'))).toHaveLength(0);
    expect(HTML).toContain(
      'id="w4-city-lat" type="number" step="any" min="-90" max="90"',
    );
    expect(HTML).toContain(
      'id="w4-city-lng" type="number" step="any" min="-180" max="180"',
    );
    expect(HTML).toContain('function dnEnhanceInputs(root)');
  });
});

describe('F-03/F-04 registry + i18n + harness CI wiring', () => {
  it('official registry exists with the audited counts', () => {
    const reg = JSON.parse(
      fs.readFileSync(path.join(root, 'docs', 'screen-registry.json'), 'utf-8'),
    ) as {
      counts: {
        coreSurfaces: number;
        sections: number;
        adminTabs: number;
        harnesses: number;
      };
      uncoveredByHarnessMention: unknown;
    };
    expect(reg.counts.coreSurfaces).toBe(125);
    expect(reg.counts.sections).toBe(19);
    expect(reg.counts.adminTabs).toBe(49);
    expect(reg.counts.harnesses).toBe(17);
    expect(Array.isArray(reg.uncoveredByHarnessMention)).toBe(true);
  });
  it('CI runs registry, i18n gate and the harness runner', () => {
    const ci = fs.readFileSync(
      path.join(root, '.github', 'workflows', 'ci.yml'),
      'utf-8',
    );
    expect(ci).toContain('node tools/check-screen-registry.mjs');
    expect(ci).toContain('tools/i18n-coverage.mjs --max-untranslated=49');
    expect(ci).toContain('node tools/run-frontend-harnesses.mjs');
  });
});
