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

function loadLabel(): (ent: any) => string {
  const a = HTML.indexOf('function w3PayStatusLabel(ent){');
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf('/* هل هذه المرآة حجز', a);
  expect(b).toBeGreaterThan(a);
  const ctx: any = vm.createContext({
    console,
    methodLabel: (m: string) => m,
  });
  const ha = HTML.indexOf('function dnPayTotalOf(ent, hint){');
  const hb = HTML.indexOf('function dnTrackModel(o, t, d){', ha);
  vm.runInContext(HTML.slice(ha, hb) + HTML.slice(a, b), ctx);
  return ctx.w3PayStatusLabel;
}

describe('P1 pending receipt never displays as confirmed', () => {
  const label = loadLabel();

  it('legacy paid + pending receipt reads awaiting confirmation, not مدفوع', () => {
    const s = label({ paymentStatus: 'paid', receiptStatus: 'pending' });
    expect(s).toContain('بانتظار تأكيد صاحب النشاط');
    expect(s).not.toBe('مدفوع');
  });

  it('receipt_submitted reads awaiting confirmation (was …)', () => {
    const s = label({ paymentStatus: 'receipt_submitted', receiptStatus: 'pending' });
    expect(s).toContain('بانتظار تأكيد صاحب النشاط');
    expect(s).not.toBe('…');
  });

  it('partially_paid + pending balance receipt: deposit confirmed, balance awaiting', () => {
    const s = label({ paymentStatus: 'partially_paid', receiptStatus: 'pending' });
    expect(s).toContain('العربون مؤكد');
    expect(s).toContain('بانتظار تأكيد صاحب النشاط');
  });

  it('partially_paid alone reads partial with balance due (was …)', () => {
    expect(label({ paymentStatus: 'partially_paid' })).toContain('مدفوع جزئيًا');
  });

  it('genuinely paid (confirmed receipt) reads مدفوع ومؤكد; legacy paid alone does not (R1)', () => {
    expect(label({ paymentStatus: 'paid', receiptStatus: 'confirmed' })).toContain('مدفوع ومؤكد');
    expect(label({ paymentStatus: 'paid' })).toContain('لسه مش مؤكد');
    expect(label({ paymentStatus: 'paid' })).not.toContain('مدفوع ومؤكد');
  });

  it('mirrors derive paid only when receipt is not pending', () => {
    expect(HTML).not.toContain("paid:o.paymentStatus==='paid'");
    expect(HTML).not.toContain("paid:(b.paymentStatus==='paid')");
    expect(HTML).not.toContain("var paid = b.paymentStatus==='paid';");
    // R1: mirrors derive paid from the one central proof rule.
    const guarded = HTML.match(/paid:dnIsFullyPaid\([ob]\)|var paid = dnIsFullyPaid\(b\);/g) || [];
    // order + rx + orphan booking + booking + service booking mirrors
    expect(guarded.length).toBeGreaterThanOrEqual(5);
  });

  it('pay-plan and tracking lines guard the paid branch on pending receipt', () => {
    // R1: pay-plan and tracking paid branches read the central rule.
    expect(HTML).toContain("} else if(dnIsFullyPaid(ent)){");
    expect(HTML).toContain("if(dnIsFullyPaid(o))");
  });
});
