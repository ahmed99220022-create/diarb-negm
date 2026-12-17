// P1 security/money (2026-12-17): a pending/unconfirmed receipt must
// NEVER display as paid/confirmed. Legacy rows can carry
// paymentStatus='paid' with receiptStatus='pending' (an unconfirmed
// transfer declaration — the server's bookingConfirmedPaidAmount
// treats that as zero confirmed money), and the frontend mirrors
// derived `paid` from paymentStatus alone, so those rows rendered
// «مدفوع» / «الدفع مكتمل». receipt_submitted / partially_paid also
// fell through w3PayStatusLabel to '…'. Display-only fix.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

interface PayEnt {
  paymentStatus?: string | null;
  receiptStatus?: string | null;
}
function loadLabel(): (ent: PayEnt) => string {
  const a = HTML.indexOf('function w3PayStatusLabel(ent){');
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf('/* هل هذه المرآة حجز', a);
  expect(b).toBeGreaterThan(a);
  const sandbox: Record<string, unknown> = {
    console,
    methodLabel: (m: string) => m,
  };
  const ctx = vm.createContext(sandbox);
  const ha = HTML.indexOf('function dnPayTotalOf(ent, hint){');
  const hb = HTML.indexOf('function dnTrackModel(o, t, d){', ha);
  vm.runInContext(HTML.slice(ha, hb) + HTML.slice(a, b), ctx);
  return (sandbox as unknown as { w3PayStatusLabel: (ent: PayEnt) => string })
    .w3PayStatusLabel;
}

describe('P1 pending receipt never displays as confirmed', () => {
  const label = loadLabel();

  it('legacy paid + pending receipt reads awaiting confirmation, not مدفوع', () => {
    const s = label({ paymentStatus: 'paid', receiptStatus: 'pending' });
    expect(s).toContain('بانتظار تأكيد صاحب النشاط');
    expect(s).not.toBe('مدفوع');
  });

  it('receipt_submitted reads awaiting confirmation (was …)', () => {
    const s = label({
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
    });
    expect(s).toContain('بانتظار تأكيد صاحب النشاط');
    expect(s).not.toBe('…');
  });

  it('partially_paid + pending balance receipt: deposit confirmed, balance awaiting', () => {
    const s = label({
      paymentStatus: 'partially_paid',
      receiptStatus: 'pending',
    });
    expect(s).toContain('العربون مؤكد');
    expect(s).toContain('بانتظار تأكيد صاحب النشاط');
  });

  it('partially_paid alone reads partial with balance due (was …)', () => {
    expect(label({ paymentStatus: 'partially_paid' })).toContain('مدفوع جزئيًا');
  });

  it('genuinely paid (confirmed receipt) reads مدفوع ومؤكد; legacy paid alone does not (R1)', () => {
    expect(
      label({ paymentStatus: 'paid', receiptStatus: 'confirmed' }),
    ).toContain('مدفوع ومؤكد');
    expect(label({ paymentStatus: 'paid' })).toContain('لسه مش مؤكد');
    expect(label({ paymentStatus: 'paid' })).not.toContain('مدفوع ومؤكد');
  });

  it('mirrors derive paid only when receipt is not pending', () => {
    expect(HTML).not.toContain("paid:o.paymentStatus==='paid'");
    expect(HTML).not.toContain("paid:(b.paymentStatus==='paid')");
    expect(HTML).not.toContain("var paid = b.paymentStatus==='paid';");
    // R1: mirrors derive paid from the one central proof rule.
    const guarded =
      HTML.match(
        /paid:dnIsFullyPaid\([ob]\)|var paid = dnIsFullyPaid\(b\);/g,
      ) || [];
    // order + rx + orphan booking + booking + service booking mirrors
    expect(guarded.length).toBeGreaterThanOrEqual(5);
  });

  it('pay-plan and tracking lines guard the paid branch on pending receipt', () => {
    // R1: pay-plan and tracking paid branches read the central rule.
    expect(HTML).toContain('} else if(dnIsFullyPaid(ent)){');
    expect(HTML).toContain('if(dnIsFullyPaid(o))');
  });
});

// P0-1 (2026-12-17): openPayment said «تم الدفع بالفعل» for a legacy
// paid+pending row (server: zero confirmed), because the duplicate-pay
// guard read mir.paid/paymentStatus with no receiptStatus guard and ran
// BEFORE the awaiting check. Executable test: the real openPayment /
// payLineOrder / payRxNow code is extracted and run in a vm with stubs —
// no text matching for the behaviour itself.
function sliceFn(start: string, end: string): string {
  const a = HTML.indexOf(start);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(end, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

interface MirrorEnt extends PayEnt {
  serverId: string;
  paid: boolean;
}
function runOpenPayment(mir: MirrorEnt, awaiting = false) {
  const calls = {
    toasts: [] as string[],
    modals: [] as string[],
    direct: 0,
    sub: 0,
  };
  const sandbox: Record<string, unknown> = {
    console,
    w3FindMirror: () => mir,
    toast: (m: string) => calls.toasts.push(m),
    openModal: (h: string) => calls.modals.push(h),
    awaitingPaymentFor: () => awaiting,
    openDirectPayment: () => {
      calls.direct++;
    },
    openSubPayment: () => {
      calls.sub++;
    },
    icon: () => '',
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    sliceFn(
      'function dnPayTotalOf(ent, hint){',
      'function dnTrackModel(o, t, d){',
    ) +
      sliceFn(
        'function openPayment(ctx){',
        '\nfunction openDirectPayment(ctx){',
      ),
    ctx,
  );
  (sandbox as unknown as { openPayment: (c: unknown) => void }).openPayment({
    refType: 'order',
    refIds: ['o1'],
    amount: 100,
    label: 'طلب',
    biz: 'b1',
    mine: true,
    customer: 'أنت',
  });
  return calls;
}

describe('P0-1 openPayment: pending receipt is awaiting, never already-paid', () => {
  it('legacy paid=true + paymentStatus=paid + receiptStatus=pending => awaiting message, no already-paid, no duplicate payment opened', () => {
    const c = runOpenPayment({
      serverId: 's1',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: 'pending',
    });
    expect(c.toasts.join(' ')).toContain('بانتظار تأكيد');
    expect(c.toasts.join(' ')).not.toContain('تم دفع');
    expect(c.modals).toHaveLength(0);
    expect(c.direct).toBe(0);
  });

  it('paymentStatus=paid + receiptStatus=pending (paid flag false) => awaiting, no duplicate payment', () => {
    const c = runOpenPayment({
      serverId: 's1',
      paid: false,
      paymentStatus: 'paid',
      receiptStatus: 'pending',
    });
    expect(c.toasts.join(' ')).toContain('بانتظار تأكيد صاحب النشاط');
    expect(c.modals.join(' ')).not.toContain('تم الدفع بالفعل');
    expect(c.direct).toBe(0);
  });

  it('partially_paid + pending balance receipt => awaiting, no duplicate payment', () => {
    const c = runOpenPayment({
      serverId: 's1',
      paid: false,
      paymentStatus: 'partially_paid',
      receiptStatus: 'pending',
    });
    expect(c.toasts.join(' ')).toContain('بانتظار تأكيد صاحب النشاط');
    expect(c.direct).toBe(0);
  });

  it('confirmed paid (receiptStatus=confirmed) => duplicate payment blocked as already paid', () => {
    const c = runOpenPayment({
      serverId: 's1',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: 'confirmed',
    });
    expect(c.toasts.join(' ')).toContain('تم دفع هذا الطلب بالفعل');
    expect(c.modals.join(' ')).toContain('تم الدفع بالفعل');
    expect(c.direct).toBe(0);
  });

  it('legacy paid with no receipt is unproven (R1), never already-paid', () => {
    const c = runOpenPayment({
      serverId: 's1',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: null,
    });
    expect(c.modals.join(' ')).not.toContain('تم الدفع بالفعل');
    expect(c.direct).toBe(1);
  });

  it('unpaid => payment opens, no toast/modal', () => {
    const c = runOpenPayment({
      serverId: 's1',
      paid: false,
      paymentStatus: 'pending_payment',
      receiptStatus: null,
    });
    expect(c.direct).toBe(1);
    expect(c.toasts).toHaveLength(0);
    expect(c.modals).toHaveLength(0);
  });

  it('unpaid but a transfer already awaiting (awaitingPaymentFor) => awaiting message, no duplicate payment', () => {
    const c = runOpenPayment(
      {
        serverId: 's1',
        paid: false,
        paymentStatus: 'receipt_submitted',
        receiptStatus: null,
      },
      true,
    );
    expect(c.toasts.join(' ')).toContain('بانتظار تأكيد صاحب النشاط');
    expect(c.direct).toBe(0);
  });

  it('payLineOrder: paid+pending renders awaiting (no paid badge, no pay button); confirmed renders badge', () => {
    const sandbox: Record<string, unknown> = {
      console,
      paidBadge: () => '<PAID-BADGE>',
      refundBtnHTML: () => '',
      egp: (n: number) => String(n),
    };
    const vmCtx = vm.createContext(sandbox);
    vm.runInContext(
      sliceFn(
        'function dnPayTotalOf(ent, hint){',
        'function dnTrackModel(o, t, d){',
      ) +
        sliceFn('function payLineOrder(o){', '\nfunction payLineBooking(bk){'),
      vmCtx,
    );
    const ctx = sandbox as unknown as {
      payLineOrder: (o: unknown) => string;
    };
    const pending = ctx.payLineOrder({
      id: 'o1',
      total: 100,
      fee: 0,
      payMethod: 'instapay',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: 'pending',
      status: 'confirmed',
    });
    expect(pending).toContain('بانتظار تأكيد صاحب النشاط');
    expect(pending).not.toContain('<PAID-BADGE>');
    expect(pending).not.toContain('payOrderNow');
    const confirmed = ctx.payLineOrder({
      id: 'o1',
      total: 100,
      fee: 0,
      payMethod: 'instapay',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: 'confirmed',
      status: 'confirmed',
    });
    expect(confirmed).toContain('pill-paid');
  });

  it('payRxNow: paid+pending => awaiting toast, never already-paid', () => {
    const toasts: string[] = [];
    const sandbox: Record<string, unknown> = {
      console,
      S: {
        rxOrders: [
          {
            id: 'r1',
            paid: true,
            paymentStatus: 'paid',
            receiptStatus: 'pending',
            price: 50,
          },
        ],
      },
      toast: (m: string) => toasts.push(m),
    };
    const vmCtx = vm.createContext(sandbox);
    vm.runInContext(
      sliceFn(
        'function dnPayTotalOf(ent, hint){',
        'function dnTrackModel(o, t, d){',
      ) + sliceFn('function payRxNow(id){', '\nfunction payLineRx(r){'),
      vmCtx,
    );
    (sandbox as unknown as { payRxNow: (id: string) => void }).payRxNow('r1');
    expect(toasts.join(' ')).toContain('بانتظار تأكيد الصيدلي');
    expect(toasts.join(' ')).not.toContain('مدفوع بالفعل');
  });

  // Audit (2026-12-17): every other frontend site that inferred paid
  // from paymentStatus/`.paid` on a receipt-bearing entity now carries
  // the receiptStatus!=='pending' guard (payLine*, vendor labels,
  // cancel/refund estimates, commission, mineUnifiedList, checklist,
  // counts, stock/task gates, booking-created paid checks, cancel
  // dialog). Remaining unguarded `.paid` lines are only: seed/migration
  // assignments (paid= / paid===undefined defaults, mark/reset
  // paid=false, ad-campaign paid=true — no receipt), numeric server
  // aggregates (Number(x.paid)/egp(x.paid)/x.paid||0 report sums), and
  // two branches already preceded by a pending-receipt return
  // (w3PayStatusLabel, w3MirrorRxOrder status mapping).
  it('audit: no unguarded paid inference remains outside the documented classes', () => {
    const bad: string[] = [];
    HTML.split('\n').forEach((line, i) => {
      const infers =
        /\.paid(?![\w])/.test(line) ||
        /paymentStatus\s*[!=]==?\s*'paid'/.test(line) ||
        /\bps\s*[!=]==?\s*'paid'/.test(line);
      if (!infers || line.includes('receiptStatus')) return;
      const documented =
        /\.paid\s*=[^=]/.test(line) ||
        /\.paid===undefined/.test(line) ||
        /Number\([^)]*\.paid/.test(line) ||
        /(egp|Egp|_e)\([^)]*\.paid/.test(line) ||
        /\.paid\s*\|\|\s*0/.test(line) ||
        /, [a-z]+\.paid,/.test(line) ||
        /= norm\.paid/.test(line) ||
        /totals\.paid/.test(line) ||
        line.trim() === "if(ps==='paid') return 'مدفوع';" ||
        line.trim() === "else if(o.paymentStatus==='paid') st = 'confirmed';" ||
        /dnIsFullyPaid|dnPaymentProof|pendingReceipt|rejectedReceipt/.test(
          line,
        ) ||
        /ps==='paid'\) return out\('unproven'/.test(line) ||
        /!ent\.serverId\) return out\('confirmed'/.test(line) ||
        /^\s*(\/\/|\*)/.test(line) ||
        /شرط sv\.paid/.test(line) ||
        /\b(?:[obrk]|bk)\.paid\b/.test(line); // mirror paid derives from dnIsFullyPaid (R1)
      if (!documented) bad.push(`${i + 1}: ${line.trim().slice(0, 160)}`);
    });
    expect(bad).toEqual([]);
  });
});
