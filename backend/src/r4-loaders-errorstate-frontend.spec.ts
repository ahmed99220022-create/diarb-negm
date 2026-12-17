// R4-D456/D459 — static pins for the frontend loader error states and
// the global error handler. The single-file frontend cannot be exercised
// by the HTTP suites, so the tri-state contract (loading / error with
// retry / empty-or-data, never an endless spinner, never failure shown
// as empty, never a render-triggered refetch loop) is pinned here by
// source inspection, following the house frontend-spec pattern.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function sliceFrom(marker: string, len: number): string {
  const i = HTML.indexOf(marker);
  expect(i).toBeGreaterThan(-1);
  return HTML.slice(i, i + len);
}

describe('R4-D456 — seven loaders pin a failure state (no stuck spinner)', () => {
  it.each([
    ['wallet', 'W4.walletErr = true'],
    ['my refunds', 'W4.refundsMineErr = true'],
    ['admin refunds', 'W4.refundsSrvErr = true'],
    ['vendor refunds', 'W4.vendorRefundsErr = true'],
    ['vendor settlement', 'W4.settlementErrByVendor[vendorId] = true'],
    ['my payments/receipts', 'W8_MY_PAYMENTS_ERR = true'],
    ['coupons', 'W9_COUPONS_ERR = true'],
  ])(
    '%s loader records failure instead of returning a bare fallback',
    (_n, pin) => {
      expect(HTML).toContain(pin);
    },
  );

  it.each([
    ['wallet', 'W4.walletErr = false'],
    ['my refunds', 'W4.refundsMineErr = false'],
    ['admin refunds', 'W4.refundsSrvErr = false'],
    ['vendor refunds', 'W4.vendorRefundsErr = false'],
    ['my payments/receipts', 'W8_MY_PAYMENTS_ERR = false'],
    ['coupons', 'W9_COUPONS_ERR = false'],
  ])('%s loader clears the failure flag on success', (_n, pin) => {
    expect(HTML).toContain(pin);
  });

  it('render triggers do not refetch while a failure is pinned (no loop)', () => {
    expect(HTML).toContain('!W4.walletSrv && !W4.walletErr');
    expect(HTML).toContain('!W4.refundsMine && !W4.refundsMineErr');
    expect(HTML).toContain('!W8_MY_PAYMENTS && !W8_MY_PAYMENTS_ERR');
    expect(HTML).toContain('!W4.refundsSrv && !W4.refundsSrvErr');
    expect(HTML).toContain('!W4.pendingReceipts && !W4.pendingReceiptsErr');
    expect(HTML).toContain('!W9_COUPONS && !W9_COUPONS_ERR');
    expect(HTML).toContain('!W9_COUPONS && W9_COUPONS_ERR');
  });

  it('concurrent renders share one in-flight fetch per loader', () => {
    expect(HTML).toContain('function dnOnceLoad(key, factory)');
    for (const key of [
      "'wallet'",
      "'myrefunds'",
      "'mypayments'",
      "'pendingreceipts'",
      "'svcreqs'",
    ]) {
      expect(HTML).toContain(`dnOnceLoad(${key},`);
    }
    expect(HTML).toContain("dnOnceLoad('vendorrefunds:'+vendorId,");
    expect(HTML).toContain("dnOnceLoad('settlement:'+vendorId,");
    expect(HTML).toContain("dnOnceLoad(admin ? 'coupons-admin' : 'coupons',");
  });

  it('each screen renders an Arabic error with a retry button', () => {
    for (const key of [
      'wallet',
      'myrefunds',
      'mypayments',
      'adminrefunds',
      'vendorrefunds',
      'settlement',
      'pendingreceipts',
      'coupons-admin',
      'coupons',
      'svcreqs',
    ]) {
      expect(HTML).toContain(`dnLoadErrHTML(`);
      expect(HTML).toContain(`'${key}'`);
    }
    expect(sliceFrom('function dnLoadErrHTML', 500)).toContain(
      'إعادة المحاولة',
    );
    expect(sliceFrom('function dnRetryLoad', 200)).toContain(
      'function dnRetryLoad(key, arg)',
    );
  });

  it('stale data stays visible with a stale note when a refresh fails', () => {
    expect(HTML).toContain('function dnStaleNoteHTML(retryKey, retryArg)');
    expect(sliceFrom('function dnStaleNoteHTML', 600)).toContain(
      'المعروض قدامك ممكن يكون قديم',
    );
    expect(HTML).toContain("if(W4.walletErr) h += dnStaleNoteHTML('wallet');");
    expect(HTML).toContain("dnStaleNoteHTML('pendingreceipts')");
    expect(HTML).toContain("dnStaleNoteHTML('svcreqs')");
  });
});

describe('R4-D456 — failure is never shown as empty (financial screens)', () => {
  it('pending transfers: failure is an error, not «لا توجد تحويلات»', () => {
    expect(HTML).toContain('W4.pendingReceiptsErr = true');
    // The old F10 pin that fabricated an empty list on failure is gone.
    expect(HTML).not.toContain(
      'W4.pendingReceipts = W4.pendingReceipts || [];',
    );
    expect(HTML).toContain('ممكن يكون فيه تحويل مدفوع مستني تأكيدك');
  });

  it('incoming service requests: failure is an error, not «لا طلبات واردة»', () => {
    expect(HTML).toContain('W8_VENDOR_SVC_REQS_ERR = true');
    expect(HTML).not.toContain(
      '.catch(function(){ W8_VENDOR_SVC_REQS = []; });',
    );
    expect(HTML).toContain('ممكن يكون فيه طلبات جديدة مستنياك');
    // The unconditional panel-head call is throttled / failure-pinned;
    // explicit user actions force a refetch.
    expect(HTML).toContain('function w3FetchVendorSvcReqs(force)');
    expect(HTML).toContain('if(!force && W8_VENDOR_SVC_REQS_ERR)');
    expect(HTML).toContain('w3FetchVendorSvcReqs(true)');
  });
});

describe('R4-D459 — global error handler + stale indicator on 5xx refresh', () => {
  it('registers onerror + unhandledrejection once, throttled, Arabic', () => {
    expect(HTML).toContain("window.addEventListener('error', function(ev){");
    expect(HTML).toContain(
      "window.addEventListener('unhandledrejection', function(ev){",
    );
    expect(HTML).toContain('window.__dnGlobalErrHandler');
    expect(HTML).toContain('now - window.__dnGlobalErrAt < 30000');
    expect(HTML).toContain('حصل خطأ غير متوقع في الصفحة');
    expect(HTML).toContain('ResizeObserver loop');
  });

  it('a final 5xx GET failure after a prior success shows the stale banner', () => {
    expect(HTML).toContain('window.__dnApiHadSuccess = true');
    expect(HTML).toContain(
      "e.status >= 500 && (method || 'GET') === 'GET' && window.__dnApiHadSuccess",
    );
    expect(HTML).toContain('function dnShowStaleBanner()');
    expect(HTML).toContain('function dnHideStaleBanner()');
    expect(HTML).toContain("b.id = 'dnStaleBanner'");
    // Any later success hides it again.
    expect(sliceFrom('window.__dnApiHadSuccess = true', 200)).toContain(
      'dnHideStaleBanner()',
    );
  });

  it('F6: apiAttempt no longer shadows caller opts on retry', () => {
    expect(HTML).toContain(
      "var fetchOpts = {method: method || 'GET', headers: headers, credentials: 'include'};",
    );
    expect(HTML).toContain('fetch(API_BASE + path, fetchOpts)');
    expect(HTML).not.toContain('var opts = {method: method');
  });
});
