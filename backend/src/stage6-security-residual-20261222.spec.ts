// Stage6 security-audit residual notes (2026-12-22): presenters must
// be safe-by-default for guest/unknown viewers, confirmEmpty must not
// be promised by a dead message, soft-label money <100 must not leak
// exact amounts to the lock screen, and editedBy must name the real
// actor (a second admin is 'admin', never 'owner').
import * as fs from 'fs';
import * as path from 'path';
import {
  normalizePresenterViewer,
  isOrderPartyViewer,
  isBookingPartyViewer,
} from './presenter-allowlist';
import { maskPrivateForPush } from './push/private-mask';
import { editedByLabel } from './platform-owner';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('presenter viewer gating (note 1)', () => {
  it('unknown/guest viewers normalise to guest (fail closed)', () => {
    expect(normalizePresenterViewer('guest')).toBe('guest');
    expect(normalizePresenterViewer('nonsense')).toBe('guest');
    expect(normalizePresenterViewer(undefined)).toBe('guest');
    expect(normalizePresenterViewer(null)).toBe('guest');
    expect(normalizePresenterViewer('customer')).toBe('customer');
    expect(normalizePresenterViewer('courier')).toBe('courier');
  });
  it('order party = customer/vendor/owner/courier only', () => {
    for (const v of ['customer', 'vendor', 'owner', 'courier'] as const)
      expect(isOrderPartyViewer(v)).toBe(true);
    expect(isOrderPartyViewer('guest')).toBe(false);
  });
  it('booking party = customer/vendor/owner only (no courier/guest)', () => {
    for (const v of ['customer', 'vendor', 'owner'] as const)
      expect(isBookingPartyViewer(v)).toBe(true);
    expect(isBookingPartyViewer('courier')).toBe(false);
    expect(isBookingPartyViewer('guest')).toBe(false);
  });
  it('presentOrder/presentBooking early-return minimal shape off-party', () => {
    const src = read('commerce/commerce.module.ts');
    expect(src).toContain('isOrderPartyViewer(viewer)');
    expect(src).toContain('isBookingPartyViewer(viewer)');
    // The minimal guest shapes carry no phone/payment/address fields.
    const orderGuest = src.slice(
      src.indexOf('isOrderPartyViewer(viewer)'),
      src.indexOf('isOrderPartyViewer(viewer)') + 400,
    );
    expect(orderGuest).not.toContain('customerPhone');
    expect(orderGuest).not.toContain('payDetailsSnapshot');
    expect(orderGuest).not.toContain('deliveryAddress');
  });
});

describe('confirmEmpty dead promise removed (note 2)', () => {
  it('no confirmEmpty accepted/promised anywhere in the tier path', () => {
    expect(read('body-dtos.ts')).not.toContain('confirmEmpty');
    expect(read('people/people.module.ts')).not.toContain('confirmEmpty');
    expect(read('http-exception-filter.ts')).not.toContain('confirmEmpty');
  });
  it('actual empty-tiers message has an EN translation', () => {
    expect(read('http-exception-filter.ts')).toContain(
      'قائمة الشرائح فاضية — ماينفعش تمسح كل الشرائح بطلب فاضي',
    );
  });
});

describe('soft-label mask <100 (note 3)', () => {
  it('bare soft-label money amounts under 100 are masked', () => {
    for (const t of ['paid 50', 'remaining 75', 'due 30', 'spent 99']) {
      const out = maskPrivateForPush(t);
      expect(out).not.toMatch(/\d/);
      expect(out).toContain('مبلغ مخفي');
    }
  });
  it('count/year readings stay (over-mask guards preserved)', () => {
    expect(maskPrivateForPush('paid 2')).toContain('2');
    expect(maskPrivateForPush('remaining 3 items')).toContain('3');
    expect(maskPrivateForPush('actual 2026')).toContain('2026');
    expect(maskPrivateForPush('المتبقي 3 منتجات')).toContain('3');
  });
  it('Arabic financial label + big amount + count noun still masks', () => {
    const out = maskPrivateForPush('المبلغ 5000 قطعة');
    expect(out).not.toContain('5000');
  });
});

describe('editedBy reflects the real actor (note 4)', () => {
  const prev = process.env.PLATFORM_OWNER_EMAIL;
  afterAll(() => {
    if (prev === undefined) delete process.env.PLATFORM_OWNER_EMAIL;
    else process.env.PLATFORM_OWNER_EMAIL = prev;
  });
  it('platform owner identity -> owner; second admin -> admin', () => {
    delete process.env.PLATFORM_OWNER_EMAIL;
    expect(
      editedByLabel(
        { role: 'admin', email: 'ahmed99220022@gmail.com' },
        'vendor',
      ),
    ).toBe('owner');
    expect(
      editedByLabel({ role: 'admin', email: 'second@example.com' }, 'vendor'),
    ).toBe('admin');
    expect(
      editedByLabel({ role: 'customer', email: 'v@example.com' }, 'vendor'),
    ).toBe('vendor');
    expect(editedByLabel(null, 'applicant')).toBe('applicant');
  });
  it("no audit site stamps a bare admin as 'owner'", () => {
    for (const rel of [
      'catalog/catalog.module.ts',
      'commerce/commerce.module.ts',
      'jobs/jobs.module.ts',
    ]) {
      const src = read(rel);
      expect(src).not.toMatch(/editedBy:[^\n]*\? 'owner'/);
      expect(src).not.toMatch(/editedBy:[^\n]*isAdmin/);
    }
  });
});

describe('OCR/WASM CSP documented, not activated (note 5)', () => {
  it('exception doc records wasm-unsafe-eval need as OPEN', () => {
    const doc = fs.readFileSync(
      path.join(__dirname, '..', '..', 'docs', 'security-csp-exception.md'),
      'utf8',
    );
    expect(doc).toContain('wasm-unsafe-eval');
    expect(doc).toContain('مفتوح');
  });
  it('no wasm-unsafe-eval added to either CSP copy', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    const headers = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', '_headers'),
      'utf8',
    );
    const cspOf = (s: string) =>
      (s.match(/Content-Security-Policy[^"\n]*/g) ?? []).join(' ');
    expect(cspOf(html)).not.toContain('wasm-unsafe-eval');
    expect(cspOf(headers)).not.toContain('wasm-unsafe-eval');
  });
});
