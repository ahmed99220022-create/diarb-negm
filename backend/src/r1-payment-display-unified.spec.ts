// R1 (2026-12-17) — unified payment-display proof rule.
// One matrix, run against BOTH implementations (backend paymentProof
// and frontend dnPaymentProof) and every display surface extracted
// from frontend/index.html: pending never proves payment, legacy
// paymentStatus='paid' alone never proves payment; only a server
// confirmation (confirmed receipt / tracked confirmed money /
// server partially_paid / full wallet coverage / zero total) does.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import {
  paymentProof,
  type PaymentProof,
  type PaymentProofInput,
} from './payment-proof';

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
const esc = (s: string | number | null | undefined) => String(s ?? '');
const egp = (n: unknown) => `${Number(n) || 0} ج.م`;
type SurfaceFn = (...args: unknown[]) => string;
interface R1Ctx {
  dnConfirmedPaidAmount: (ent: PaymentProofInput) => number;
  dnIsFullyPaid: (ent: PaymentProofInput) => boolean;
  dnPayLineHTML: SurfaceFn;
  dnPayPlanLineHTML: SurfaceFn;
  dnPaymentProof: (ent: PaymentProofInput) => PaymentProof;
  dnPaymentStateHTML: SurfaceFn;
  dnTrackMoneyHTML: SurfaceFn;
  dnVendorPayText: SurfaceFn;
  w3PayStatusLabel: SurfaceFn;
}
const sandbox: Record<string, unknown> = {
  console,
  esc,
  egp,
  ltr: esc,
  safeUrl: () => false,
  safeHref: esc,
  methodLabel: () => 'إنستا باي',
  dnPick: (ar: string) => ar,
  dnPickContent: (ar: string) => ar,
  dnEnrichFromMirror: (e: unknown) => e,
};
const ctx = vm.createContext(sandbox);
vm.runInContext(
  slice(
    'function dnPayTotalOf(ent, hint){',
    'function dnTrackModel(o, t, d){',
  ) +
    slice(
      'function dnTrackMoneyHTML(o, d, pickup){',
      'function dnTrackTimelineHTML(o, t, d, opts){',
    ) +
    slice('function dnPayPlanLineHTML(e){', 'function mineRefundLine(e){') +
    slice(
      'function dnPaymentStateHTML(ent){',
      'function notify(to, text, biz, userId){',
    ) +
    slice('function w3PayStatusLabel(ent){', '/* هل هذه المرآة حجز'),
  ctx,
);
const front = sandbox as unknown as R1Ctx;

type Case = {
  name: string;
  ent: PaymentProofInput;
  state: string;
  confirmed: number;
};
const T = 1000;
const cases: Case[] = [
  // legacy paid × receipt states — the core R1 matrix
  {
    name: 'legacy paid + pending',
    ent: { paymentStatus: 'paid', receiptStatus: 'pending', total: T },
    state: 'pending',
    confirmed: 0,
  },
  {
    name: 'legacy paid + rejected',
    ent: { paymentStatus: 'paid', receiptStatus: 'rejected', total: T },
    state: 'rejected',
    confirmed: 0,
  },
  {
    name: 'legacy paid + none',
    ent: { paymentStatus: 'paid', receiptStatus: null, total: T },
    state: 'unproven',
    confirmed: 0,
  },
  {
    name: 'paid + confirmed receipt',
    ent: { paymentStatus: 'paid', receiptStatus: 'confirmed', total: T },
    state: 'confirmed',
    confirmed: T,
  },
  {
    name: 'paid + receiptConfirmedAt stamp',
    ent: {
      paymentStatus: 'paid',
      receiptStatus: null,
      receiptConfirmedAt: '2026-12-17T00:00:00Z',
      total: T,
    },
    state: 'confirmed',
    confirmed: T,
  },
  // partial × receipt states (server partially_paid = confirmed deposit)
  {
    name: 'partial + pending balance',
    ent: {
      paymentStatus: 'partially_paid',
      receiptStatus: 'pending',
      total: T,
      balanceDue: 600,
    },
    state: 'partial',
    confirmed: 400,
  },
  {
    name: 'partial + rejected balance',
    ent: {
      paymentStatus: 'partially_paid',
      receiptStatus: 'rejected',
      total: T,
      balanceDue: 600,
    },
    state: 'partial',
    confirmed: 400,
  },
  {
    name: 'partial + confirmed deposit',
    ent: {
      paymentStatus: 'partially_paid',
      receiptStatus: 'confirmed',
      total: T,
      balanceDue: 600,
    },
    state: 'partial',
    confirmed: 400,
  },
  {
    name: 'partial + none tracked',
    ent: {
      paymentStatus: 'partially_paid',
      receiptStatus: null,
      total: T,
      paidAmount: 400,
      balanceDue: 600,
    },
    state: 'partial',
    confirmed: 400,
  },
  // tracked confirmed money (cash confirm / split)
  {
    name: 'cash tracked full, no receipt',
    ent: {
      paymentStatus: 'paid',
      receiptStatus: null,
      total: T,
      paidAmount: T,
      paidCashAmount: T,
    },
    state: 'confirmed',
    confirmed: T,
  },
  {
    name: 'tracked partial, no ps partial',
    ent: {
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: null,
      total: T,
      paidAmount: 250,
    },
    state: 'partial',
    confirmed: 250,
  },
  {
    name: 'tracked full + pending receipt blocks full',
    ent: {
      paymentStatus: 'paid',
      receiptStatus: 'pending',
      total: T,
      paidAmount: T,
    },
    state: 'partial',
    confirmed: T,
  },
  // wallet credit
  {
    name: 'wallet full coverage',
    ent: {
      paymentStatus: 'paid',
      receiptStatus: null,
      total: T,
      walletCreditApplied: T,
    },
    state: 'confirmed',
    confirmed: T,
  },
  {
    name: 'wallet partial, awaiting transfer',
    ent: {
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: null,
      total: T,
      walletCreditApplied: 300,
    },
    state: 'partial',
    confirmed: 300,
  },
  // zero total / other states
  {
    name: 'zero total paid',
    ent: { paymentStatus: 'paid', receiptStatus: null, total: 0 },
    state: 'confirmed',
    confirmed: 0,
  },
  {
    name: 'receipt submitted',
    ent: {
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
      total: T,
    },
    state: 'pending',
    confirmed: 0,
  },
  {
    name: 'awaiting, nothing sent',
    ent: {
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: null,
      total: T,
    },
    state: 'unpaid',
    confirmed: 0,
  },
  {
    name: 'pending cod',
    ent: { paymentStatus: 'pending_cod', receiptStatus: null, total: T },
    state: 'cash_due',
    confirmed: 0,
  },
  {
    name: 'refunded',
    ent: {
      paymentStatus: 'refunded',
      receiptStatus: 'confirmed',
      total: T,
      paidAmount: T,
    },
    state: 'refunded',
    confirmed: T,
  },
  {
    name: 'confirmed receipt but balance due',
    ent: {
      paymentStatus: 'paid',
      receiptStatus: 'confirmed',
      total: T,
      balanceDue: 600,
    },
    state: 'partial',
    confirmed: 400,
  },
];

describe('R1 central proof rule — backend and frontend agree on every combination', () => {
  it.each(cases)('$name -> $state', ({ ent, state, confirmed }) => {
    const back = paymentProof(ent);
    const frontProof = front.dnPaymentProof(ent);
    for (const p of [back, frontProof]) {
      expect(p.state).toBe(state);
      expect(p.confirmedAmount).toBe(confirmed);
      expect(p.fullyPaid).toBe(state === 'confirmed');
      expect(p.partiallyPaid).toBe(state === 'partial');
    }
    expect(front.dnIsFullyPaid(ent)).toBe(state === 'confirmed');
    expect(front.dnConfirmedPaidAmount(ent)).toBe(confirmed);
  });
});

describe('R1 every display surface follows the rule', () => {
  it.each(cases)('$name surfaces', ({ ent, state }) => {
    const surfaces: string[] = [
      front.dnPaymentStateHTML(ent),
      front.w3PayStatusLabel(ent),
      front.dnPayLineHTML(ent, T, null, 'الطلب', 'عند الاستلام'),
      front.dnVendorPayText(ent, T),
      front.dnTrackMoneyHTML(
        { ...ent, items: undefined, total: T },
        null,
        false,
      ),
      front.dnPayPlanLineHTML({
        ent: {
          ...ent,
          total: T,
          balanceDue: ent.balanceDue ?? (state === 'partial' ? 600 : 0),
        },
        kind: 'order',
        total: T,
      }),
    ];
    for (const h of surfaces) {
      if (state !== 'confirmed') {
        expect(h).not.toContain('دفع مؤكد');
        expect(h).not.toContain('مدفوع ومؤكد');
        expect(h).not.toContain('الدفع مكتمل');
        expect(h).not.toContain('pill-paid');
        expect(h).not.toContain('مدفوعة ومؤكدة');
      }
      if (
        state === 'pending' ||
        state === 'rejected' ||
        state === 'unproven' ||
        state === 'unpaid'
      ) {
        expect(h).not.toContain('مدفوع جزئيًا');
        expect(h).not.toContain('العربون مؤكد');
      }
    }
    if (state === 'confirmed') {
      expect(surfaces[0]).toContain('دفع مؤكد');
      expect(surfaces[1]).toContain('مدفوع ومؤكد');
    }
    if (state === 'partial') expect(surfaces[0]).toContain('مدفوع جزئيًا');
  });
});

describe('R1 wiring — one rule, no independent paid derivations left', () => {
  it('mirrors and unified list derive paid from dnIsFullyPaid only', () => {
    expect(HTML).not.toMatch(/paid:\(o\.paymentStatus==='paid'/);
    expect(HTML).not.toMatch(/paid:\(b\.paymentStatus==='paid'/);
    expect(HTML).not.toMatch(/var paid = \(?it\.paymentStatus === 'paid'/);
    expect(
      (HTML.match(/paid:dnIsFullyPaid\([ob]\)/g) || []).length,
    ).toBeGreaterThanOrEqual(3);
  });
  it('server responses carry paymentProof (presenters + my-orders + payments list filter)', () => {
    const commerce = fs.readFileSync(
      path.join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf-8',
    );
    const ops = fs.readFileSync(
      path.join(__dirname, 'ops', 'ops.module.ts'),
      'utf-8',
    );
    expect(
      (commerce.match(/paymentProof: paymentProof\(/g) || []).length,
    ).toBeGreaterThanOrEqual(2);
    expect(commerce).toContain('paymentProof(b as never).fullyPaid');
    expect(commerce).toContain('paymentProof(o as never).fullyPaid');
    expect(
      (ops.match(/paymentProof: paymentProof\(/g) || []).length,
    ).toBeGreaterThanOrEqual(2);
  });
});
