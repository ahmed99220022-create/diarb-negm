// Part-B item 3 (frontend) — the sender-mismatch warning is visible
// in the vendor pending row (badge) and in the receipt details
// (notice), and the order/booking mirrors carry the flags from the
// server payload.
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

const BADGES_SRC = slice(
  'function w3ReceiptRowBadges(r){',
  '/* S4b — زر «فتح نزاع»',
);

describe('Part-B item 3 — sender warning renders in the vendor row', () => {
  it('w3ReceiptRowBadges shows a sender-mismatch pill with the read sender name', () => {
    const sandbox: Record<string, unknown> = {
      console,
      esc: (s: unknown) =>
        typeof s === 'string' || typeof s === 'number' ? String(s) : '',
      w3FmtCairo: (s: string) => s,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(BADGES_SRC, ctx);
    const badges = (
      ctx as { w3ReceiptRowBadges: (r: Record<string, unknown>) => string }
    ).w3ReceiptRowBadges;
    const h = badges({
      senderMismatch: true,
      senderMismatchDetail: 'خالد سعيد',
      receiptDeadlineAt: '2026-12-09T02:29:00.000Z',
    });
    expect(h).toContain('اسم المرسل مختلف');
    expect(h).toContain('خالد سعيد');
    expect(badges({ senderMismatch: false })).not.toContain('اسم المرسل مختلف');
    expect(badges({})).not.toContain('اسم المرسل مختلف');
  });

  it('source pins: mirrors carry the flags; the receipt detail dialog shows the warning', () => {
    expect(HTML).toContain(
      'senderMismatch:!!o.senderMismatch, senderMismatchDetail:(o.senderMismatchDetail||null)',
    );
    expect(HTML).toContain(
      'senderMismatch:!!b.senderMismatch, senderMismatchDetail:(b.senderMismatchDetail||null)',
    );
    expect(HTML).toContain(
      'payeeMismatch:!!o.payeeMismatch, payeeMismatchDetail:(o.payeeMismatchDetail||null)',
    );
    expect(HTML).toContain(
      'payeeMismatch:!!b.payeeMismatch, payeeMismatchDetail:(b.payeeMismatchDetail||null)',
    );
    expect(HTML).toContain('اسم المرسل في الإيصال مختلف عن اسم حساب العميل');
    expect(HTML).toContain(
      'اسم/رقم المستلم في الإيصال مختلف عن بيانات الدفع المسجلة عند التاجر',
    );
  });
});
