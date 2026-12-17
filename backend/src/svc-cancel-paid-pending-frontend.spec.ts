// setSvcStatus vendor-cancel — EXECUTED harness over the real
// frontend code (extracted verbatim from frontend/index.html, not
// re-implemented): a server-backed service booking must cancel ON
// THE SERVER whatever its payment state is.
//
// Approved rules behind this: vendor/owner/authorized employee
// cancels with a reason; a refund is only ever of money actually
// confirmed paid (product rules REFUNDS 2026-12-08). A pending
// (unconfirmed) receipt proves no payment, so confirmed = 0 and the
// refund is 0 — but the cancel itself is allowed and must reach the
// server (the server even settles a receipt confirmed AFTER the
// cancel with a supplementary refund). The old gate `sv.paid &&
// sv.serverId` (paid === paymentStatus==='paid') kept the cancel
// local-only for unpaid / receipt_submitted+pending / partially_paid
// bookings: the server row stayed live, the slot stayed blocked, the
// booking resurrected on refresh, and a confirmed partial deposit's
// refund was silently lost. It also marked the row cancelled locally
// BEFORE the server answered, so a server refusal left a fake
// cancelled state, and claimed a refund request was pending admin
// approval even for a 0 / already-approved refund.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

/** Extract a top-level `function name(...)` verbatim (brace-matched,
 *  string/comment aware). */
function extractFn(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in index.html`);
  let i = HTML.indexOf('{', start);
  let depth = 0;
  let inStr: string | null = null;
  let inLine = false;
  let inBlock = false;
  for (; i < HTML.length; i++) {
    const c = HTML[i];
    const n = HTML[i + 1] ?? '';
    if (inLine) {
      if (c === '\n') inLine = false;
      continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '/' && n === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (c === '/' && n === '*') {
      inBlock = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      inStr = c;
      continue;
    }
    if (c === '{') depth++;
    if (c === '}') {
      depth--;
      if (depth === 0) return HTML.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} not brace-balanced`);
}

interface Refund {
  amount: number;
  rule: string;
  status: string;
  requestNumber: string | null;
  ruleLabelAr?: string;
}
interface CancelRes {
  id: string;
  status: string;
  refund: Refund;
}
interface SvBooking {
  id: string;
  serverId: string | null;
  no: string;
  title: string;
  status: string;
  paid: boolean;
  paymentStatus: string;
  receiptStatus: string | null;
  price: number;
  refund?: number;
  history: Array<{ st: string; note: string }>;
}
interface Harness {
  setSvcStatus: (id: string, st: string) => void;
  sv: SvBooking;
  calls: Array<{ path: string; body: { reason: string } }>;
  toasts: Array<{ msg: string; err?: boolean }>;
  denied: string[];
  logs: string[];
  resolveApi: (res: CancelRes) => void;
  rejectApi: (e: Error) => void;
}

function harness(
  svOverrides: Partial<SvBooking>,
  opts: { can?: boolean } = {},
): Harness {
  const sv: SvBooking = {
    id: 'srvs-1',
    serverId: '11111111-1111-4111-8111-111111111111',
    no: 'BK-TEST-1',
    title: 'خدمة اختبار',
    status: 'confirmed',
    paid: true,
    paymentStatus: 'paid',
    receiptStatus: 'confirmed',
    price: 200,
    history: [],
    ...svOverrides,
  };
  const calls: Harness['calls'] = [];
  const toasts: Harness['toasts'] = [];
  const denied: string[] = [];
  const logs: string[] = [];
  let resolveApi!: (res: CancelRes) => void;
  let rejectApi!: (e: Error) => void;
  const apiPost = (p: string, body: { reason: string }) => {
    calls.push({ path: p, body });
    return new Promise<CancelRes>((res, rej) => {
      resolveApi = res;
      rejectApi = rej;
    });
  };
  // Mirror stub: applies the server status like w3MirrorBooking does.
  const w3MirrorBooking = (res: CancelRes | null) => {
    if (!res) return null;
    sv.status = res.status === 'completed' ? 'done' : res.status;
    return sv;
  };
  const sandbox: Record<string, unknown> = {
    S: { svcBookings: [sv] },
    teamCan: () => opts.can !== false,
    teamDeny: (what: string) => denied.push(what),
    toast: (msg: string, err?: boolean) => toasts.push({ msg, err }),
    pushHistory: (row: SvBooking, st: string, note: string) =>
      row.history.push({ st, note }),
    apiPost,
    w3MirrorBooking,
    notify: () => undefined,
    saveState: () => undefined,
    render: () => undefined,
    addLog: (m: string) => logs.push(m),
    w8ReloadWalletRefunds: () => undefined,
    egp: (n: number) => `${n} جنيه`,
  };
  vm.runInNewContext(
    `${extractFn('dnPayTotalOf')}\n${extractFn('dnReceiptPending')}\n${extractFn('dnReceiptRejected')}\n${extractFn('dnPaymentProof')}\n${extractFn('dnConfirmedPaidAmount')}\n${extractFn('dnHasConfirmedMoney')}\n${extractFn('dnIsFullyPaid')}\n${extractFn('w3CancelRefundMsg')}\n${extractFn('setSvcStatus')}`,
    sandbox,
  );
  const setSvcStatus = (
    sandbox as unknown as {
      setSvcStatus: (id: string, st: string) => void;
    }
  ).setSvcStatus;
  return {
    setSvcStatus,
    sv,
    calls,
    toasts,
    denied,
    logs,
    resolveApi: (r) => resolveApi(r),
    rejectApi: (e) => rejectApi(e),
  };
}

const tick = () =>
  new Promise<void>((r) => {
    setImmediate(r);
  });
const cancelRes = (refund: Refund): CancelRes => ({
  id: 'x',
  status: 'cancelled',
  refund,
});

describe('setSvcStatus vendor cancel (executed real frontend code)', () => {
  it('paid + receipt pending: cancel reaches the server, refund 0, local flips only after success', async () => {
    const h = harness({
      status: 'awaiting_payment_confirmation',
      paid: true,
      paymentStatus: 'paid',
      receiptStatus: 'pending',
    });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls).toEqual([
      {
        path: `/bookings/${h.sv.serverId}/cancel`,
        body: { reason: 'ألغى صاحب النشاط حجز الخدمة' },
      },
    ]);
    expect(h.sv.status).toBe('awaiting_payment_confirmation'); // not yet
    h.resolveApi(
      cancelRes({
        amount: 0,
        rule: 'not_paid',
        status: 'rejected',
        requestNumber: 'RF-1',
      }),
    );
    await tick();
    expect(h.sv.status).toBe('cancelled');
    expect(h.sv.refund).toBe(0);
    const msg = h.toasts.map((t) => t.msg).join(' | ');
    expect(msg).toContain('لا يوجد ما يُسترد');
    expect(msg).not.toContain('بانتظار اعتماد الإدارة');
  });

  it('receipt submitted + pending (paid=false): cancel still reaches the server', async () => {
    const h = harness({
      status: 'awaiting_payment_confirmation',
      paid: false,
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
    });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls.length).toBe(1);
    h.resolveApi(
      cancelRes({
        amount: 0,
        rule: 'not_paid',
        status: 'rejected',
        requestNumber: 'RF-2',
      }),
    );
    await tick();
    expect(h.sv.status).toBe('cancelled');
  });

  it('unpaid (pending_payment): cancel reaches the server, refund 0', async () => {
    const h = harness({
      status: 'pending_payment',
      paid: false,
      paymentStatus: 'unpaid',
      receiptStatus: null,
    });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls.length).toBe(1);
    h.resolveApi(
      cancelRes({
        amount: 0,
        rule: 'not_paid',
        status: 'not_paid',
        requestNumber: null,
      }),
    );
    await tick();
    expect(h.sv.status).toBe('cancelled');
    expect(h.toasts.map((t) => t.msg).join(' ')).toContain('لا يوجد ما يُسترد');
  });

  it('partially_paid (confirmed deposit): cancel reaches the server and the real refund is announced', async () => {
    const h = harness({
      status: 'confirmed',
      paid: false,
      paymentStatus: 'partially_paid',
      receiptStatus: 'confirmed',
    });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls.length).toBe(1);
    h.resolveApi(
      cancelRes({
        amount: 50,
        rule: 'full',
        status: 'approved',
        requestNumber: 'RF-3',
        ruleLabelAr: 'استرداد كامل',
      }),
    );
    await tick();
    expect(h.sv.status).toBe('cancelled');
    expect(h.sv.refund).toBe(50);
    expect(h.toasts.map((t) => t.msg).join(' ')).toContain('RF-3');
  });

  it('paid + confirmed: cancel reaches the server with the actual refund', async () => {
    const h = harness({});
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls.length).toBe(1);
    h.resolveApi(
      cancelRes({
        amount: 200,
        rule: 'full',
        status: 'approved',
        requestNumber: 'RF-4',
        ruleLabelAr: 'استرداد كامل',
      }),
    );
    await tick();
    expect(h.sv.status).toBe('cancelled');
    expect(h.sv.refund).toBe(200);
    const msg = h.toasts.map((t) => t.msg).join(' | ');
    expect(msg).toContain('200');
    expect(msg).not.toContain('بانتظار اعتماد الإدارة');
  });

  it('duplicate cancel: already-cancelled and in-flight second click never re-post', async () => {
    const done = harness({ status: 'cancelled' });
    done.setSvcStatus(done.sv.id, 'cancelled');
    expect(done.calls.length).toBe(0);
    expect(done.toasts[0].err).toBe(true);

    const h = harness({});
    h.setSvcStatus(h.sv.id, 'cancelled');
    h.setSvcStatus(h.sv.id, 'cancelled'); // double click while in flight
    expect(h.calls.length).toBe(1);
    h.resolveApi(
      cancelRes({
        amount: 0,
        rule: 'not_paid',
        status: 'not_paid',
        requestNumber: null,
      }),
    );
    await tick();
    h.setSvcStatus(h.sv.id, 'cancelled'); // after success: already cancelled
    expect(h.calls.length).toBe(1);
  });

  it('permission: without cancelBookings the cancel is denied and never posted', () => {
    const h = harness({}, { can: false });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.denied).toEqual(['إلغاء الحجوزات']);
    expect(h.calls.length).toBe(0);
    expect(h.sv.status).toBe('confirmed');
  });

  it('server refusal: local row stays live, error shown, retry possible', async () => {
    const h = harness({
      status: 'awaiting_payment_confirmation',
      paid: false,
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
    });
    h.setSvcStatus(h.sv.id, 'cancelled');
    h.rejectApi(new Error('النشاط مجمّد'));
    await tick();
    expect(h.sv.status).toBe('awaiting_payment_confirmation');
    expect(h.toasts[h.toasts.length - 1]).toEqual({
      msg: 'النشاط مجمّد',
      err: true,
    });
    h.setSvcStatus(h.sv.id, 'cancelled'); // retry is not blocked
    expect(h.calls.length).toBe(2);
    h.resolveApi(
      cancelRes({
        amount: 0,
        rule: 'not_paid',
        status: 'rejected',
        requestNumber: 'RF-5',
      }),
    );
    await tick();
    expect(h.sv.status).toBe('cancelled');
  });

  it('local-only paid booking: no API call, no fake refund-request claim', () => {
    const h = harness({ serverId: null });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls.length).toBe(0);
    expect(h.sv.status).toBe('cancelled');
    expect(h.logs.join(' ')).toContain('لا طلب استرداد من المنصة');
    expect(h.toasts.map((t) => t.msg).join(' ')).not.toContain(
      'اتعمل طلب استرداد',
    );
  });

  it('completed (done) booking: cancel refused locally, never posted', () => {
    const h = harness({ status: 'done' });
    h.setSvcStatus(h.sv.id, 'cancelled');
    expect(h.calls.length).toBe(0);
    expect(h.sv.status).toBe('done');
    expect(h.toasts[0].err).toBe(true);
  });
});
