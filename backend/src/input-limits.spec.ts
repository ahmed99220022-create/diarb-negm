// R4-D462/D463/D464 (+ D502 @Min expansion) regression — API input
// limits. Pure unit level: shared guards, the Arabic validation
// translator, and DTO decorator caps via class-validator directly
// (the same metadata the global ValidationPipe enforces). No DB.
import { validate } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import {
  MAX_MONEY_EGP, MAX_OFFSET, assertMoneyCap, assertPasswordByteCap,
  assertRealDateStr, clampOffset, isRealDateStr,
} from './input-limits';
import { arabicValidationMessage } from './validation-ar';
import { RegisterDto, LoginDto, ChangePasswordDto } from './auth/auth.module';
import { CreateCouponDto } from './coupons/coupons.module';
import { CreateSettlementDto } from './settlements/settlements.module';
import { CreateExpenseDto } from './finance/finance.module';
import { AdPackagesDto } from './ops/ops.module';
import { CreateOrderDto } from './commerce/commerce.module';
import { CreateQuoteDto } from './service-requests/service-requests.module';

const constraintsOf = async (dto: object, prop: string): Promise<string[]> => {
  const errors = await validate(dto);
  const e = errors.find((x) => x.property === prop);
  return e ? Object.keys(e.constraints ?? {}) : [];
};

describe('R4-D462 numeric ceilings (decimal(10,2) overflow -> Arabic 400)', () => {
  it('assertMoneyCap rejects 1e12 and accepts the column ceiling', () => {
    expect(() => assertMoneyCap(1e12, 'قيمة الكوبون')).toThrow(BadRequestException);
    expect(() => assertMoneyCap(1e12, 'قيمة الكوبون')).toThrow(/قيمة الكوبون/);
    expect(() => assertMoneyCap(MAX_MONEY_EGP, 'قيمة الكوبون')).not.toThrow();
    expect(() => assertMoneyCap(0, 'قيمة الكوبون')).not.toThrow();
  });

  it('coupon fixed value DTO caps at the money ceiling', async () => {
    const dto = Object.assign(new CreateCouponDto(), { code: 'X1', type: 'fixed', value: 1e12 });
    expect(await constraintsOf(dto, 'value')).toContain('max');
  });

  it('settlement sales/refunds/net DTOs cap (overflow was a 500)', async () => {
    const dto = Object.assign(new CreateSettlementDto(), {
      vendorId: 'v', period: '2026-12', sales: 1e12, refundsAmt: 1e12, net: 1e12,
    });
    expect(await constraintsOf(dto, 'sales')).toContain('max');
    expect(await constraintsOf(dto, 'refundsAmt')).toContain('max');
    expect(await constraintsOf(dto, 'net')).toContain('max');
  });

  it('finance expense amount + service quote price DTOs cap', async () => {
    const exp = Object.assign(new CreateExpenseDto(), { date: '2026-12-01', label: 'x', amount: 1e12 });
    expect(await constraintsOf(exp, 'amount')).toContain('max');
    const quote = Object.assign(new CreateQuoteDto(), { productId: 'p', price: 1e12 });
    expect(await constraintsOf(quote, 'price')).toContain('max');
  });
});

describe('R4-D463 text / array / offset / password caps', () => {
  it('register fullName caps (100k-char name was accepted)', async () => {
    const dto = Object.assign(new RegisterDto(), {
      phone: '01012345678', password: 'secret1', fullName: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(dto, 'fullName')).toContain('maxLength');
  });

  it('order items ArrayMaxSize (5000-item order was accepted)', async () => {
    const dto = Object.assign(new CreateOrderDto(), {
      vendorId: 'v',
      items: Array.from({ length: 201 }, () => ({ productId: 'p', quantity: 1 })),
    });
    expect(await constraintsOf(dto, 'items')).toContain('arrayMaxSize');
  });

  it('ad packages array caps', async () => {
    const dto = Object.assign(new AdPackagesDto(), {
      packages: Array.from({ length: 11 }, () => ({ id: 'mo', name: 'x', days: 30, price: 200 })),
    });
    expect(await constraintsOf(dto, 'packages')).toContain('arrayMaxSize');
  });

  it('clampOffset ceilings 1e30 and floors garbage to 0', () => {
    expect(clampOffset('1e30')).toBe(MAX_OFFSET);
    expect(clampOffset(1e30)).toBe(MAX_OFFSET);
    expect(clampOffset('-5')).toBe(0);
    expect(clampOffset('abc')).toBe(0);
    expect(clampOffset(undefined)).toBe(0);
    expect(clampOffset('40')).toBe(40);
  });

  it('password cap on SET/CHANGE only — login stays uncapped', async () => {
    const long = 'x'.repeat(100);
    const reg = Object.assign(new RegisterDto(), { phone: '01012345678', password: long, fullName: 'a b c d' });
    expect(await constraintsOf(reg, 'password')).toContain('maxLength');
    const chg = Object.assign(new ChangePasswordDto(), { currentPassword: long, newPassword: long });
    expect(await constraintsOf(chg, 'newPassword')).toContain('maxLength');
    // current-password verification and login must NOT cap: a legacy
    // >72 password still has to be able to sign in / be verified.
    expect(await constraintsOf(chg, 'currentPassword')).not.toContain('maxLength');
    const login = Object.assign(new LoginDto(), { phone: '01012345678', password: long });
    expect(await constraintsOf(login, 'password')).not.toContain('maxLength');
  });

  it('bcrypt byte cap counts BYTES (Arabic chars are 2 bytes)', () => {
    expect(() => assertPasswordByteCap('x'.repeat(72))).not.toThrow();
    expect(() => assertPasswordByteCap('x'.repeat(73))).toThrow(/72 بايت/);
    expect(() => assertPasswordByteCap('ا'.repeat(37))).toThrow(BadRequestException); // 74 bytes
    expect(() => assertPasswordByteCap('ا'.repeat(36))).not.toThrow(); // 72 bytes
  });
});

describe('R4-D464 impossible dates (no 500, no silent rollover)', () => {
  it('isRealDateStr rejects 2026-02-30 / 2026-13-01 / year 9999', () => {
    expect(isRealDateStr('2026-02-30')).toBe(false);
    expect(isRealDateStr('2026-13-01')).toBe(false);
    expect(isRealDateStr('9999-12-31')).toBe(false);
    expect(isRealDateStr('0000-01-01')).toBe(false);
    expect(isRealDateStr('2026-02-28')).toBe(true);
    expect(isRealDateStr('2028-02-29')).toBe(true); // leap year
    expect(isRealDateStr('2026-02-29')).toBe(false);
    expect(isRealDateStr('not-a-date')).toBe(false);
    expect(isRealDateStr(undefined)).toBe(false);
  });

  it('assertRealDateStr throws an Arabic 400 naming the field', () => {
    expect(() => assertRealDateStr('2026-02-30', 'تاريخ المصروف')).toThrow(BadRequestException);
    expect(() => assertRealDateStr('2026-02-30', 'تاريخ المصروف')).toThrow(/تاريخ المصروف/);
    expect(() => assertRealDateStr('2026-12-01', 'تاريخ المصروف')).not.toThrow();
  });
});

describe('D502 expansion: @Min/@Max Arabic numbers keep sign + fraction', () => {
  const err = (property: string, constraints: Record<string, string>) =>
    ({ property, constraints, children: [] }) as never;

  it('@Min(0.01) reads 0.01, not 0', () => {
    const msg = arabicValidationMessage([
      err('amount', { min: 'amount must not be less than 0.01' }),
    ]);
    expect(msg).toContain('0.01 أو أكثر');
  });

  it('@Min(-90) reads -90, not 90', () => {
    const msg = arabicValidationMessage([
      err('lat', { min: 'lat must not be less than -90' }),
    ]);
    expect(msg).toContain('-90 أو أكثر');
  });

  it('@Max money ceiling and arrayMaxSize name their limits', () => {
    expect(arabicValidationMessage([
      err('amount', { max: 'amount must not be greater than 99999999.99' }),
    ])).toContain('99999999.99 أو أقل');
    expect(arabicValidationMessage([
      err('items', { arrayMaxSize: 'items must contain no more than 200 elements' }),
    ])).toContain('200');
  });
});
