// Part-B items 4 + 7 — receipt-reject confirmation and the
// duplicate-photo message.
//
// Item 4 (live check 2026-12-09 04:36 +03): the owner «رفض الإيصال»
// button in «تحويلات بانتظار تأكيدي» (w8OwnerRejectReceipt) rejected
// immediately — a stray click rejected a real receipt on the spot.
// Fix: the reject now goes through the w6ConfirmDo dialog; nothing is
// posted until the owner confirms. (The vendor-side reason dialog
// w3AskRejectReason already asked; the ads reject dialog already
// asked; only this owner path was bare.)
//
// Item 7: a duplicate receipt photo (409 DUPLICATE_RECEIPT_PHOTO)
// was rejected server-side but the vendor-dues receipt submit
// (submitSubReceipt) folded EVERY 409 into the misleading «يوجد إيصال
// دفع بانتظار تأكيد المالك بالفعل» message. Fix: the photo (and
// number) duplicate now shows its own clear message — «هذه الصورة
// استُخدمت من قبل». The order/booking submit (w3SubmitReceipt)
// already mapped the same code to a clear message; the server code
// itself is pinned by receipt-antifraud.e2e-spec.ts S4.3.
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

const REJECT_SRC = slice(
  'function w8OwnerRejectReceipt(kind, serverId){',
  '/* R35 (F-LocalOnly, D-71)',
);

describe('Part-B item 4 — receipt rejection asks first', () => {
  it('source pin: w8OwnerRejectReceipt goes through w6ConfirmDo; the POST lives inside the confirm callback', () => {
    expect(REJECT_SRC).toContain('w6ConfirmDo(');
    expect(REJECT_SRC).toContain("apiPost(path + serverId + '/reject-receipt'");
    expect(REJECT_SRC).toContain('رفض الإيصال');
    // The POST must not fire at call time: it appears only after the
    // w6ConfirmDo( call that opens the dialog.
    expect(REJECT_SRC.indexOf('w6ConfirmDo(')).toBeLessThan(
      REJECT_SRC.indexOf("apiPost(path + serverId + '/reject-receipt'"),
    );
  });

  it('no POST before confirm; the POST fires only after the owner confirms', () => {
    let captured: (() => void) | null = null;
    let posted: string[] = [];
    const sandbox: Record<string, unknown> = {
      console,
      toast: () => undefined,
      // R4-D453: w8OwnerRejectReceipt now starts with guardCode(...);
      // the extracted function needs the helper defined (allow here).
      guardCode: () => false,
      w6ConfirmDo: (_t: string, _x: string, _b: string, fn: () => void) => {
        captured = fn;
      },
      apiPost: (p: string) => {
        posted.push(p);
        return Promise.resolve({});
      },
      w8LoadPendingReceipts: () => Promise.resolve({}),
      w8RefreshAndRender: () => undefined,
      render: () => undefined,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(REJECT_SRC, ctx);
    const fn = (
      ctx as unknown as {
        w8OwnerRejectReceipt: (kind: string, id: string) => void;
      }
    ).w8OwnerRejectReceipt;
    fn('booking', 'bk-123');
    expect(captured).toBeTruthy();
    expect(posted).toEqual([]);
    (captured as (() => void) | null)?.();
    expect(posted).toEqual(['/bookings/bk-123/reject-receipt']);
    posted = [];
    fn('order', 'ord-9');
    expect(posted).toEqual([]);
    (captured as (() => void) | null)?.();
    expect(posted).toEqual(['/orders/ord-9/reject-receipt']);
  });

  it('missing server id toasts and never opens a confirm dialog', () => {
    let captured: (() => void) | null = null;
    const sandbox: Record<string, unknown> = {
      console,
      toast: () => undefined,
      // R4-D453: w8OwnerRejectReceipt now starts with guardCode(...);
      // the extracted function needs the helper defined (allow here).
      guardCode: () => false,
      w6ConfirmDo: (_t: string, _x: string, _b: string, fn: () => void) => {
        captured = fn;
      },
      apiPost: () => Promise.resolve({}),
      w8LoadPendingReceipts: () => Promise.resolve({}),
      w8RefreshAndRender: () => undefined,
      render: () => undefined,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(REJECT_SRC, ctx);
    (
      ctx as unknown as {
        w8OwnerRejectReceipt: (kind: string, id: string) => void;
      }
    ).w8OwnerRejectReceipt('order', '');
    expect(captured).toBeNull();
  });

  it('guardCode deny blocks confirm and POST; code is per-kind (R4-D453)', () => {
    const seen: string[][] = [];
    let captured: (() => void) | null = null;
    const posted: string[] = [];
    const sandbox: Record<string, unknown> = {
      console,
      toast: () => undefined,
      guardCode: (code: string, label: string) => {
        seen.push([code, label]);
        return true;
      },
      w6ConfirmDo: (_t: string, _x: string, _b: string, fn: () => void) => {
        captured = fn;
      },
      apiPost: (p: string) => {
        posted.push(p);
        return Promise.resolve({});
      },
      w8LoadPendingReceipts: () => Promise.resolve({}),
      w8RefreshAndRender: () => undefined,
      render: () => undefined,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(REJECT_SRC, ctx);
    const reject = (
      ctx as unknown as {
        w8OwnerRejectReceipt: (kind: string, id: string) => void;
      }
    ).w8OwnerRejectReceipt;
    reject('order', 'ord-9');
    reject('booking', 'bk-123');
    expect(seen).toEqual([
      ['orders.confirm_payment', 'رفض إيصالات الدفع'],
      ['bookings.confirm_payment', 'رفض إيصالات الدفع'],
    ]);
    expect(captured).toBeNull();
    expect(posted).toEqual([]);
    // Guard must run before the confirm dialog opens.
    expect(REJECT_SRC.indexOf('guardCode(')).toBeLessThan(
      REJECT_SRC.indexOf('w6ConfirmDo('),
    );
  });
});

describe('Part-B item 7 — duplicate receipt photo gets its own message', () => {
  it('source pin: submitSubReceipt branches on DUPLICATE_RECEIPT_PHOTO before the generic 409 message', () => {
    const src = slice(
      'async function submitSubReceipt(){',
      'function runAfterPay(){',
    );
    const photoIdx = src.indexOf('DUPLICATE_RECEIPT_PHOTO');
    const genericIdx = src.indexOf(
      'يوجد إيصال دفع بانتظار تأكيد المالك بالفعل',
    );
    expect(photoIdx).toBeGreaterThan(-1);
    expect(genericIdx).toBeGreaterThan(-1);
    expect(photoIdx).toBeLessThan(genericIdx);
    expect(src).toContain('هذه الصورة استُخدمت من قبل');
    expect(src).toContain('DUPLICATE_RECEIPT_NUMBER');
  });

  it('source pin: the order/booking submit keeps its clear duplicate-photo message', () => {
    const src = slice(
      'function w3SubmitReceipt(serverId, kind){',
      'function w3ShowPayDetail(kind, localId){',
    );
    expect(src).toContain("e.data.error==='DUPLICATE_RECEIPT_PHOTO'");
    expect(src).toContain('صورة الإيصال دي مستخدمة قبل كده');
  });
});
