// Adv8-frontend fix (2026-12-22) on stage4 262b790d:
// P1-1 integration recount (security7 + screens in one candidate),
// P2-1 zero-permission admin skeleton/search, P2-2 aria runtime +
// duplicate asst-voice-note id, P2-3 CSP documented exception.
import * as fs from 'fs';
import * as path from 'path';
import { runInNewContext } from 'vm';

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

describe('P1-1 stage4 candidate carries both sibling fixes', () => {
  it('screens counts and security7 CSP narrowing coexist', () => {
    expect(HTML.match(/egp\([^)]*\|\|\s*0\)/g)).toBeNull();
    expect(HTML.match(/catch\s*\(\s*\w+\s*\)\s*\{\s*\}/g)).toBeNull();
    expect(HTML.match(/function renderAdmin\(\)\{/g)).toHaveLength(1);
    expect((HTML.match(/dnCatchLog\(/g) || []).length).toBeGreaterThan(2000);
    const csp = seg('http-equiv="Content-Security-Policy"', 'name="referrer"');
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("media-src 'self' data: blob:");
    expect(csp).not.toContain('media-src https:');
    expect(csp).not.toContain('font-src data:');
  });
});

describe('P2-1 zero-permission employee sees no admin skeleton/search', () => {
  function visible(perms: string[], s: object, actingAs: unknown) {
    const domains = seg(
      'var ADMIN_TAB_DOMAINS =',
      'function w18HasReportsPerm',
    );
    const fn = seg('function adminTabVisible(tab){', 'function vendorVis');
    const ctx: Record<string, unknown> = {
      S: s,
      actingAs,
      EMP_SESSION: false,
      dnCatchLog: () => undefined,
      canNow: () => false,
      hasCode: (c: string) => perms.includes('*') || perms.includes(c),
      hasAnyCode: (codes: string[]) =>
        codes.some((c) => perms.includes('*') || perms.includes(c)),
      wHostCanView: () => false,
      wBackupCanView: () => false,
    };
    return runInNewContext(
      domains + '\n' + fn + '\n;adminTabVisible;',
      ctx,
    ) as (tab: string) => boolean;
  }

  it('dash is hidden with zero codes, shown with one real section', () => {
    const zero = visible([], { isOwner: false, meEmployee: {} }, null);
    expect(zero('dash')).toBe(false);
    expect(zero('tasks')).toBe(false);
    const one = visible(
      ['tasks.manage'],
      { isOwner: false, meEmployee: {} },
      null,
    );
    expect(one('tasks')).toBe(true);
    expect(one('dash')).toBe(true);
    const auditOnly = visible(
      ['admin.audit'],
      { isOwner: false, meEmployee: {} },
      null,
    );
    expect(auditOnly('log')).toBe(true);
    expect(auditOnly('dash')).toBe(true);
  });

  it('real owner keeps dash; owner acting as zero-perm employee does not', () => {
    expect(visible([], { isOwner: true }, null)('dash')).toBe(true);
    expect(visible([], { isOwner: true }, 'emp-1')('dash')).toBe(false);
  });

  it('renderAdmin returns the no-sections message before any search', () => {
    const render = seg('function renderAdmin(){', 'function wHostHasSrvPerm');
    expect(render).not.toContain("adminTab = 'dash';\n  /* D-12");
    expect(render).toContain('if(!adminOpts){');
    expect(render).not.toContain('S.meEmployee && !adminOpts');
    expect(render.indexOf('if(!adminOpts){')).toBeLessThan(
      render.indexOf('id="panel-search"'),
    );
    expect(render).toContain('__visibleTabs.indexOf(adminTab) === -1');
  });

  it('dash cards and session log are code-gated, not actingAs-gated', () => {
    const dash = seg('function adminDash(){', 'function adminCats(){');
    expect(dash).toContain("hasCode('orders.view')");
    expect(dash).toContain("hasCode('bookings.view')");
    expect(dash).toContain("hasCode('admin.audit')");
    expect(dash).not.toContain('if(actingAs===null)');
    expect(dash).toContain('dashOrdersHidden || !_dashOrders');
    expect(dash).toContain('dashBookingsHidden || !_dashBookings');
  });
});

describe('P2-2 aria runtime and duplicate voice-note id', () => {
  it('exactly one literal asst-voice-note and asst-mic id definition', () => {
    expect(HTML.match(/id="asst-voice-note"/g)).toHaveLength(1);
    expect(HTML.match(/id="asst-mic"/g)).toHaveLength(1);
  });

  it('voice note renders one live region in every branch', () => {
    const fn = seg('function asstVoiceNoteHtml(){', 'function asstVoiceUi');
    for (const voice of [
      { listening: true, supported: true, note: '', noteErr: false },
      { listening: false, supported: false, note: '', noteErr: false },
      { listening: false, supported: true, note: 'x<y', noteErr: true },
      { listening: false, supported: true, note: '', noteErr: false },
    ]) {
      const html = runInNewContext(fn + '\n;asstVoiceNoteHtml();', {
        ASST_VOICE: voice,
        asstEn: () => false,
        escU: (x: string) => x.replace(/</g, '&lt;'),
      }) as string;
      expect(html.match(/id="asst-voice-note"/g)).toHaveLength(1);
      expect(html).toContain('role="status" aria-live="polite"');
      expect(html).not.toContain('x<y');
    }
  });

  it('enhancer runs synchronously on render/modal, microtask observer', () => {
    const observer = seg('function dnEnhanceInputs(root){', 'dnSetBtnBusy');
    expect(observer).toContain("matches('input,select,textarea,[id]')");
    expect(observer).toContain('queueMicrotask');
    expect(observer).toContain('DOMContentLoaded');
    const modal = seg('function openModal(html, opts){', 'MOBILE-RTL-A11Y');
    expect(modal).toContain('dnEnhanceInputs(mz0)');
    expect(modal.indexOf('dnEnhanceInputs(mz0)')).toBeLessThan(
      modal.indexOf('bk.focus()'),
    );
    expect(HTML).toContain('dnEnhanceInputs(__dnApp || document)');
  });
});

describe('P2-3 CSP residual is an open exception, never claimed closed', () => {
  it('exception register exists and residual is honestly still present', () => {
    const doc = fs.readFileSync(
      path.join(root, 'docs', 'csp-exception-adv8-2026-12-22.md'),
      'utf-8',
    );
    expect(doc).toContain('NOT CLOSED');
    expect(doc).toContain('اعتماد المالك');
    expect(doc).toContain('never as fixed');
    // If a future change removes these, this pin must be updated
    // together with the exception register and owner approval.
    expect(HTML).toContain("script-src 'self' 'unsafe-inline'");
    expect(HTML).toContain("img-src 'self' https: data:;");
    const headers = fs.readFileSync(
      path.join(root, 'frontend', '_headers'),
      'utf-8',
    );
    expect(headers).toContain("script-src 'self' 'unsafe-inline'");
    expect(headers).toContain('documented, not');
  });
});
