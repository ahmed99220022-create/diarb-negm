// Bank-account payment: bank name (Ahmed 2026-12-08) — frontend tests.
//
// The vendor writes THREE fields for a bank transfer: the BANK NAME +
// the account NUMBER + the account-HOLDER NAME. The number and the
// holder name were already mandatory (R63/D6 + S4b); the bank name was
// missing entirely — no field in the vendor form, no bankName in the
// backend PaymentDetails, and the customer payment screen showed the
// account number only, so the customer could not tell WHICH bank to
// transfer to. This spec pins the frontend half (vm harness, same
// pattern as fix-temppass-frontend.spec.ts): the R63 form renders a
// bank-name input, reads it into the save payload, and refuses a save
// without it; the customer pay-detail modal renders a bank row when
// the server returns bankName + bankAccountName (فكرة 3، أحمد
// 2026-12-10: the customer writes the first two holder names).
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

const R63_SRC = slice(
  'var R63_METHODS = [',
  'function r63PaySavedToast(f, onServer){',
);
const PAY_DETAIL_SRC = slice(
  'function w3PayDetailHTML(ent, title){',
  'function w3ReceiptFormHTML(ent){',
);

const esc = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function makeR63Ctx(
  toasts: string[],
  els: Record<
    string,
    {
      value: string;
      checked: boolean;
      disabled: boolean;
      style: { display: string };
    }
  >,
) {
  const sandbox: Record<string, unknown> = {
    console,
    esc,
    escJs: (s: string | number | null | undefined) =>
      String(s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    icon: () => '',
    toast: (m: string) => {
      toasts.push(String(m));
    },
    document: {
      getElementById: (id: string) => els[id] ?? null,
      // سياسة الدفع (vendor-payment-policy): r63ReadPayForm يقرأ
      // زر الراديو المختار بـ querySelector — لا قسم سياسة في هذا
      // الـ fixture فيرجع null (policy undefined).
      querySelector: () => null,
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(R63_SRC, ctx);
  return ctx as unknown as {
    r63PayFieldsHTML: (b: unknown, prefix: string) => string;
    r63ReadPayForm: (prefix: string) => {
      pd: Record<string, unknown>;
      enabled: string[];
      bankName: string;
    };
    r63ValidatePayForm: (f: unknown) => boolean;
    r63SyncPayInput: (prefix: string, code: string) => void;
  };
}

const BANK = 'EG001234567890123456789';
const BANK_NAME = 'البنك الأهلي المصري';
const HOLDER = 'محمد أحمد علي حسن';

describe('vendor payment form — bank-name field', () => {
  it('r63PayFieldsHTML renders one bank-name input, prefilled with the saved bank name', () => {
    const ctx = makeR63Ctx([], {});
    const biz = {
      paymentDetails: {
        bankAccount: BANK,
        bankName: BANK_NAME,
        bankAccountName: HOLDER,
      },
      enabledPaymentMethods: ['bank_transfer', 'cash_on_delivery'],
    };
    const html = ctx.r63PayFieldsHTML(biz, 'vpd');
    expect(html).toContain('id="vpd-bankname"');
    expect(html).toContain(BANK_NAME);
    expect(html).toContain(
      'placeholder="اسم البنك (مثال: البنك الأهلي المصري)"',
    );
    // Exactly one bank-name input: only the bank_transfer row has it.
    expect(html.split('-bankname').length - 1).toBe(1);
  });

  it('r63PayFieldsHTML with no saved bank name renders the input empty (not the holder name)', () => {
    const ctx = makeR63Ctx([], {});
    const biz = {
      paymentDetails: { bankAccount: BANK, bankAccountName: HOLDER },
      enabledPaymentMethods: ['bank_transfer', 'cash_on_delivery'],
    };
    const html = ctx.r63PayFieldsHTML(biz, 'vpd');
    expect(html).toContain('id="vpd-bankname"');
    expect(html).not.toContain(`value="${BANK_NAME}"`);
  });

  it('r63ReadPayForm carries the bank name into the save payload', () => {
    const els: Record<
      string,
      {
        value: string;
        checked: boolean;
        disabled: boolean;
        style: { display: string };
      }
    > = {};
    const el = (value = '', checked = false) => ({
      value,
      checked,
      disabled: false,
      style: { display: 'none' },
    });
    for (const code of [
      'vodafone_cash',
      'etisalat_cash',
      'orange_cash',
      'instapay',
      'bank_transfer',
      'cash_on_delivery',
    ]) {
      els[`vpd-en-${code}`] = el(
        '',
        code === 'bank_transfer' || code === 'cash_on_delivery',
      );
    }
    els['vpd-bank'] = el(BANK);
    els['vpd-name-bank'] = el(HOLDER);
    els['vpd-bankname'] = el(BANK_NAME);
    els['vpd-vodafone'] = el('');
    els['vpd-etisalat'] = el('');
    els['vpd-orange'] = el('');
    els['vpd-instapay'] = el('');
    els['vpd-name-vodafone'] = el('');
    els['vpd-name-etisalat'] = el('');
    els['vpd-name-orange'] = el('');
    els['vpd-name-instapay'] = el('');
    const ctx = makeR63Ctx([], els);
    const f = ctx.r63ReadPayForm('vpd');
    expect(f.pd.bankAccount).toBe(BANK);
    expect(f.pd.bankAccountName).toBe(HOLDER);
    expect(f.pd.bankName).toBe(BANK_NAME);
    expect(f.bankName).toBe(BANK_NAME);
    expect(f.enabled).toContain('bank_transfer');
  });

  it('r63SyncPayInput enables/disables the bank-name input with the bank checkbox', () => {
    const els: Record<
      string,
      {
        value: string;
        checked: boolean;
        disabled: boolean;
        style: { display: string };
      }
    > = {};
    const mk = (checked: boolean) => ({
      value: '',
      checked,
      disabled: false,
      style: { display: 'none' },
    });
    els['vpd-en-bank_transfer'] = mk(true);
    els['vpd-bank'] = mk(true);
    els['vpd-name-bank'] = mk(true);
    els['vpd-bankname'] = mk(true);
    els['vpd-hint-bank_transfer'] = mk(true);
    const ctx = makeR63Ctx([], els);
    ctx.r63SyncPayInput('vpd', 'bank_transfer');
    expect(els['vpd-bankname'].disabled).toBe(false);
    els['vpd-en-bank_transfer'].checked = false;
    ctx.r63SyncPayInput('vpd', 'bank_transfer');
    expect(els['vpd-bankname'].disabled).toBe(true);
  });
});

describe('vendor payment form — bank-name validation', () => {
  const form = (bankName: string) => ({
    enabled: ['bank_transfer', 'cash_on_delivery'],
    vals: { bank: BANK, vodafone: '', etisalat: '', orange: '', instapay: '' },
    names: {
      bank: HOLDER,
      vodafone: '',
      etisalat: '',
      orange: '',
      instapay: '',
    },
    bankName,
  });

  it('full triple (number + holder name + bank name) validates', () => {
    const toasts: string[] = [];
    const ctx = makeR63Ctx(toasts, {});
    expect(ctx.r63ValidatePayForm(form(BANK_NAME))).toBe(true);
    expect(toasts).toHaveLength(0);
  });

  it('missing bank name -> refused, toast names the bank', () => {
    const toasts: string[] = [];
    const ctx = makeR63Ctx(toasts, {});
    expect(ctx.r63ValidatePayForm(form(''))).toBe(false);
    expect(toasts.join(' ')).toContain('اسم البنك');
  });

  it('one-letter bank name -> refused', () => {
    const toasts: string[] = [];
    const ctx = makeR63Ctx(toasts, {});
    expect(ctx.r63ValidatePayForm(form('ب'))).toBe(false);
  });

  it('bank_transfer disabled -> no bank-name check', () => {
    const toasts: string[] = [];
    const ctx = makeR63Ctx(toasts, {});
    const f = form('');
    f.enabled = ['cash_on_delivery'];
    expect(ctx.r63ValidatePayForm(f)).toBe(true);
  });
});

describe('customer pay-detail modal — bank row', () => {
  it('source pin: renders bank + holder-name rows for bank_transfer (فكرة 3)', () => {
    expect(PAY_DETAIL_SRC).toContain('d.bankName');
    expect(PAY_DETAIL_SRC).toContain('<span>البنك</span>');
    expect(PAY_DETAIL_SRC).toContain("d.method === 'bank_transfer'");
    expect(PAY_DETAIL_SRC).toContain('d.bankAccountName');
    expect(PAY_DETAIL_SRC).toContain('<span>اسم صاحب الحساب</span>');
  });
});
