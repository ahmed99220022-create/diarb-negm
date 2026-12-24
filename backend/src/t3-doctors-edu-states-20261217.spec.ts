// T3 REVISE patterns 13-17 (2026-12-17): doctors saturated tile +
// booking transaction identity; education saturated colors; states
// empty/error/offline/success identity without duplicate notices;
// CUS-085/086 identity; CUS-088 wallet transactions buried under the
// full wallet (looked like a load failure).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}
const esc = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;');
const escU = (s: string | number | null | undefined) =>
  '<bdi data-no-i18n data-user-content>' + esc(s) + '</bdi>';
const egp = (n: unknown) => Number(n || 0).toFixed(2) + ' ج.م';

describe('13/14 calm section colors (indigo/neutral, no saturated tile)', () => {
  it('doctors + edu seed colors are muted, not teal/indigo saturated', () => {
    expect(HTML).toContain("id:'doctors'");
    expect(HTML).toMatch(/id:'doctors'[^}]*color:'#5f7290'/);
    expect(HTML).toMatch(/id:'edu'[^}]*color:'#6b639e'/);
    expect(HTML).not.toMatch(/id:'doctors'[^}]*color:'#0f766e'/);
    expect(HTML).not.toMatch(/id:'edu'[^}]*color:'#4338ca'/);
  });
  it('edu course cards use the calm edu indigo, not saturated blue', () => {
    const edu = slice('function eduExtraHTML()', 'function openEduBooking');
    expect(edu).toContain('--dn-accent:#6b639e');
    expect(edu).not.toContain('--dn-accent:#38618c');
  });
});

describe('13 doctors booking transaction identity', () => {
  const SRC = slice(
    'function dnDocBookingSummaryHTML()',
    'function doctorsExtraHTML()',
  );
  type DocState = {
    id: string | null;
    date?: string;
    time: number | null;
    reason?: string;
  };
  function ctxFor(DOC: DocState): { dnDocBookingSummaryHTML: () => string } {
    const ctx = vm.createContext({
      console,
      DOC,
      esc,
      escU,
      egp,
      doctorOf: (id: string) =>
        id === 'd1'
          ? {
              id: 'd1',
              name: 'د. أحمد — أطفال',
              spec: 'أطفال',
              fee: 150,
              biz: 'b1',
            }
          : null,
      bizOf: () => ({ name: 'عيادة د. أحمد' }),
      fmtHour: (h: number) => h + ':00',
      dnStepperHTML: (stages: string[], idx: number) =>
        '<ol>' +
        stages.map((s, i) => (i === idx ? '[' + s + ']' : s)).join('|') +
        '</ol>',
      document: { getElementById: () => null },
    });
    vm.runInContext(SRC, ctx);
    return ctx as unknown as { dnDocBookingSummaryHTML: () => string };
  }
  it('no slot chosen -> no transaction summary (plain directory)', () => {
    expect(ctxFor({ id: null, time: null }).dnDocBookingSummaryHTML()).toBe('');
  });
  it('slot chosen -> booking identity: doctor, day/slot, fee, steps', () => {
    const h = ctxFor({
      id: 'd1',
      date: '2026-12-20',
      time: 17,
      reason: 'new',
    }).dnDocBookingSummaryHTML();
    expect(h).toContain(
      'حجز موعد — <bdi data-no-i18n data-user-content>د. أحمد — أطفال</bdi>',
    );
    expect(h).toContain('2026-12-20');
    expect(h).toContain('17:00');
    expect(h).toContain('150.00');
    expect(h).toContain('[بيانات المريض]');
  });
  it('slot click scrolls to the booking form, not back to listing top', () => {
    expect(HTML).toContain('dnDocSlotPick(');
    expect(HTML).toContain('escJs(d.id)');
    expect(
      slice(
        'function dnDocSlotPick(id, date, from){',
        'function docPriceLineHTML(d){',
      ),
    ).toContain('dnScrollToDocBooking(id)');
    expect(
      slice('function doctorsExtraHTML()', 'function docSlotsHTMLFor'),
    ).toContain('dnDocBookingSummaryHTML() +');
  });
});

describe('15 states identity + no duplicate notices', () => {
  const SRC = slice('function dnStatePageHTML()', 'function dnShowSuccess');
  function stateHTML(
    state: string,
    extra: Record<string, unknown> = {},
  ): string {
    const ctx = vm.createContext({
      console,
      esc,
      escU,
      view: { page: 'state', state },
      icon: (n: string) => '<svg data-icon="' + n + '"></svg>',
      window: {},
      ...extra,
    });
    vm.runInContext(SRC, ctx);
    return (
      ctx as unknown as { dnStatePageHTML: () => string }
    ).dnStatePageHTML();
  }
  it.each([
    ['empty', 'مفيش حاجة هنا لسه', 'box'],
    ['error', 'حصلت مشكلة', 'info'],
    ['offline', 'مفيش اتصال دلوقتي', 'info'],
    ['success', 'تم بنجاح', 'check'],
  ])('%s page carries its own identity', (state, title, ic) => {
    const h = stateHTML(state);
    expect(h).toContain('data-state="' + state + '"');
    expect(h).toContain(title);
    expect(h).toContain('data-icon="' + ic + '"');
  });
  it('success uses green semantic only; others do not', () => {
    expect(stateHTML('success')).toContain('var(--ok-bg)');
    expect(stateHTML('empty')).not.toContain('var(--ok-bg)');
    expect(stateHTML('offline')).toContain('var(--warn-bg)');
    expect(stateHTML('error')).toContain('var(--danger-bg)');
  });
  it('offline/stale banners are suppressed on state pages (no duplicates)', () => {
    expect(HTML).toContain("view.state==='offline') show = false");
    expect(HTML).toContain("view.page==='state') return;");
  });
  it('splash loading shows the connecting message once, not twice', () => {
    const splash = slice('function splashBootUI', 'function bootFromApi');
    expect(splash).not.toContain(
      'box.innerHTML = \'<p class="splash-note" style="margin-top:0">جاري الاتصال بالمنصة…</p>\'',
    );
  });
  it('account extras render after orders content, never before it', () => {
    expect(HTML).toContain(
      'return mineHead() + renderMineOrders() + mineHeadExtras();',
    );
    const head = slice('function mineHead(){', 'function mineHeadExtras(){');
    expect(head).not.toContain('إشعارات التطبيق</b>');
    expect(head).not.toContain('sellRouteHTML()');
  });
});

describe('16 CUS-085 full vs partial + CUS-086 receipt identity', () => {
  // Display audit 2026-12-17: dnPayPlanLineHTML reads the shared
  // dn* payment-truth helpers defined earlier in the page.
  const SRC =
    slice(
      'function dnPayTotalOf(ent, hint){',
      'function dnTrackModel(o, t, d){',
    ) + slice('function dnPayPlanLineHTML(e)', '/* سطر الدفع المناسب');
  type PlanInput = {
    kind: string;
    amount: number;
    ent: {
      total: number;
      deposit?: number;
      balanceDue?: number;
      balanceMethod?: string;
    };
  };
  function plan(e: PlanInput): string {
    const ctx = vm.createContext({
      console,
      egp,
      esc,
      escU,
      dnPick: (ar: string) => ar,
      dnPickContent: (ar: string) => ar,
    });
    vm.runInContext(SRC, ctx);
    return (
      ctx as unknown as { dnPayPlanLineHTML: (x: PlanInput) => string }
    ).dnPayPlanLineHTML(e);
  }
  it('partial: deposit now + balance later, with amounts', () => {
    const h = plan({
      kind: 'svc',
      amount: 10000,
      ent: {
        total: 10000,
        deposit: 2000,
        balanceDue: 8000,
        balanceMethod: 'cash_on_delivery',
      },
    });
    expect(h).toContain('دفع جزئي');
    expect(h).toContain('2000.00');
    expect(h).toContain('8000.00');
    expect(h).toContain('كاش عند الحضور');
  });
  it('full: one payment, stated as such', () => {
    const h = plan({ kind: 'order', amount: 500, ent: { total: 500 } });
    expect(h).toContain('دفع كامل');
    expect(h).toContain('500.00');
  });
  it('unified row states pay status once (no duplicated method/status line)', () => {
    const row = slice('function mineUnifiedHTML()', '</script>');
    expect(row).toContain('dnPayPlanLineHTML(e)');
    expect(row).not.toContain("+' — '+w3PayStatusLabel(e)+' — اتعمل:");
  });
  it('receipt modal is titled as payment + receipt with steps', () => {
    expect(HTML).toContain('الدفع وإرسال الإيصال — ');
    const detail = slice(
      'function w3PayDetailHTML(ent, title)',
      'function w3ReceiptFormHTML',
    );
    expect(detail).toContain('حوّل المبلغ');
    expect(detail).toContain('أرسل رقم/صورة الإيصال');
    expect(detail).toContain('تأكيد صاحب النشاط');
  });
});

describe('17 CUS-088 wallet transactions identity', () => {
  it('wallettx renders balance summary + transactions first', () => {
    const wallet = slice(
      'function renderWalletTab()',
      'function w8RefundOrderDetailHTML',
    );
    const txAt = wallet.indexOf("mineTab==='wallettx'");
    expect(txAt).toBeGreaterThan(-1);
    expect(wallet.slice(txAt)).toContain('dnWalletTxHTML(w)');
    // the full-wallet sections come after the wallettx branch
    expect(wallet.indexOf('رصيدك عند كل نشاط')).toBeGreaterThan(txAt);
  });
  it('shared tx renderer shows entries and an honest empty state', () => {
    const SRC = slice(
      'function dnWalletTxHTML(w)',
      'function renderWalletTab()',
    );
    type Wallet = {
      entries: Array<{
        amount: number;
        kind: string;
        vendorName: string;
        createdAt: string;
        note: string;
        requestNumber: string;
        balanceAfter: number;
      }>;
    };
    const ctx = vm.createContext({
      console,
      esc,
      escU,
      egp,
      w3FmtCairo: (d: string) => d,
    }) as unknown as { dnWalletTxHTML: (w: Wallet) => string };
    vm.runInContext(SRC, ctx);
    const withTx = ctx.dnWalletTxHTML({
      entries: [
        {
          amount: 120,
          kind: 'refund',
          vendorName: 'مطعم الشيف',
          createdAt: '2026-12-17',
          note: '',
          requestNumber: 'RF-1',
          balanceAfter: 120,
        },
      ],
    });
    expect(withTx).toContain('سجل حركات المحفظة');
    expect(withTx).toContain('1 حركة');
    expect(withTx).toContain('مطعم الشيف');
    expect(ctx.dnWalletTxHTML({ entries: [] })).toContain('مفيش حركات بعد');
  });
  it('wallet load failure still surfaces error + retry (not fake empty)', () => {
    const wallet = slice(
      'function renderWalletTab()',
      'function w8RefundOrderDetailHTML',
    );
    expect(wallet).toContain("dnLoadErrHTML('ماقدرناش نحمّل محفظتك");
    expect(wallet).toContain('جاري تحميل محفظتك من المنصة…');
  });
});
