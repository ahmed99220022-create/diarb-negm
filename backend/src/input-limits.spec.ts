// R4-D462/D463/D464 (+ D502 @Min expansion) regression — API input
// limits. Pure unit level: shared guards, the Arabic validation
// translator, and DTO decorator caps via class-validator directly
// (the same metadata the global ValidationPipe enforces). No DB.
import { validate } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import {
  MAX_MONEY_EGP,
  MAX_OFFSET,
  assertMoneyCap,
  assertPasswordByteCap,
  assertRealDateStr,
  clampOffset,
  isRealDateStr,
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
    expect(() => assertMoneyCap(1e12, 'قيمة الكوبون')).toThrow(
      BadRequestException,
    );
    expect(() => assertMoneyCap(1e12, 'قيمة الكوبون')).toThrow(/قيمة الكوبون/);
    expect(() => assertMoneyCap(MAX_MONEY_EGP, 'قيمة الكوبون')).not.toThrow();
    expect(() => assertMoneyCap(0, 'قيمة الكوبون')).not.toThrow();
  });

  it('coupon fixed value DTO caps at the money ceiling', async () => {
    const dto = Object.assign(new CreateCouponDto(), {
      code: 'X1',
      type: 'fixed',
      value: 1e12,
    });
    expect(await constraintsOf(dto, 'value')).toContain('max');
  });

  it('settlement sales/refunds/net DTOs cap (overflow was a 500)', async () => {
    const dto = Object.assign(new CreateSettlementDto(), {
      vendorId: 'v',
      period: '2026-12',
      sales: 1e12,
      refundsAmt: 1e12,
      net: 1e12,
    });
    expect(await constraintsOf(dto, 'sales')).toContain('max');
    expect(await constraintsOf(dto, 'refundsAmt')).toContain('max');
    expect(await constraintsOf(dto, 'net')).toContain('max');
  });

  it('finance expense amount + service quote price DTOs cap', async () => {
    const exp = Object.assign(new CreateExpenseDto(), {
      date: '2026-12-01',
      label: 'x',
      amount: 1e12,
    });
    expect(await constraintsOf(exp, 'amount')).toContain('max');
    const quote = Object.assign(new CreateQuoteDto(), {
      productId: 'p',
      price: 1e12,
    });
    expect(await constraintsOf(quote, 'price')).toContain('max');
  });
});

describe('R4-D463 text / array / offset / password caps', () => {
  it('register fullName caps (100k-char name was accepted)', async () => {
    const dto = Object.assign(new RegisterDto(), {
      phone: '01012345678',
      password: 'secret1',
      fullName: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(dto, 'fullName')).toContain('maxLength');
  });

  it('order items ArrayMaxSize (5000-item order was accepted)', async () => {
    const dto = Object.assign(new CreateOrderDto(), {
      vendorId: 'v',
      items: Array.from({ length: 201 }, () => ({
        productId: 'p',
        quantity: 1,
      })),
    });
    expect(await constraintsOf(dto, 'items')).toContain('arrayMaxSize');
  });

  it('ad packages array caps', async () => {
    const dto = Object.assign(new AdPackagesDto(), {
      packages: Array.from({ length: 11 }, () => ({
        id: 'mo',
        name: 'x',
        days: 30,
        price: 200,
      })),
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
    const reg = Object.assign(new RegisterDto(), {
      phone: '01012345678',
      password: long,
      fullName: 'a b c d',
    });
    expect(await constraintsOf(reg, 'password')).toContain('maxLength');
    const chg = Object.assign(new ChangePasswordDto(), {
      currentPassword: long,
      newPassword: long,
    });
    expect(await constraintsOf(chg, 'newPassword')).toContain('maxLength');
    // current-password verification and login must NOT cap: a legacy
    // >72 password still has to be able to sign in / be verified.
    expect(await constraintsOf(chg, 'currentPassword')).not.toContain(
      'maxLength',
    );
    const login = Object.assign(new LoginDto(), {
      phone: '01012345678',
      password: long,
    });
    expect(await constraintsOf(login, 'password')).not.toContain('maxLength');
  });

  it('bcrypt byte cap counts BYTES (Arabic chars are 2 bytes)', () => {
    expect(() => assertPasswordByteCap('x'.repeat(72))).not.toThrow();
    expect(() => assertPasswordByteCap('x'.repeat(73))).toThrow(/72 بايت/);
    expect(() => assertPasswordByteCap('ا'.repeat(37))).toThrow(
      BadRequestException,
    ); // 74 bytes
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
    expect(() => assertRealDateStr('2026-02-30', 'تاريخ المصروف')).toThrow(
      BadRequestException,
    );
    expect(() => assertRealDateStr('2026-02-30', 'تاريخ المصروف')).toThrow(
      /تاريخ المصروف/,
    );
    expect(() =>
      assertRealDateStr('2026-12-01', 'تاريخ المصروف'),
    ).not.toThrow();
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
    expect(
      arabicValidationMessage([
        err('amount', { max: 'amount must not be greater than 99999999.99' }),
      ]),
    ).toContain('99999999.99 أو أقل');
    expect(
      arabicValidationMessage([
        err('items', {
          arrayMaxSize: 'items must contain no more than 200 elements',
        }),
      ]),
    ).toContain('200');
  });
});

describe('R4-D460+D462 train 19: PATCH update DTOs carry Min + caps together', () => {
  // The 11 real update DTOs from massassign were written from pre-cap
  // create DTOs; banners/catalog merged clean, so without the semantic
  // caps added at train step 19 a PATCH fee/price of 1e12 (or a
  // 100k-char name) would sail past the pipe into a decimal(10,2)
  // overflow 500. Every case below must fail validation, and the
  // negative cases must keep their Arabic @Min message (Min + cap).
  it('delivery-fee PATCH: fee 1e12 caps, fee -1 keeps Arabic Min, name 100k caps', async () => {
    const { UpdateDeliveryFeeDto } = await import('./admin/admin.module.js');
    const big = Object.assign(new UpdateDeliveryFeeDto(), {
      fee: 1e12,
      etaMin: 1e9,
    });
    expect(await constraintsOf(big, 'fee')).toContain('max');
    expect(await constraintsOf(big, 'etaMin')).toContain('max');
    const neg = Object.assign(new UpdateDeliveryFeeDto(), { fee: -1 });
    const errs = await validate(neg);
    const feeErr = errs.find((x) => x.property === 'fee');
    expect(Object.keys(feeErr?.constraints ?? {})).toContain('min');
    expect(Object.values(feeErr?.constraints ?? {}).join(' ')).toMatch(
      /رسم التوصيل/,
    );
    const name = Object.assign(new UpdateDeliveryFeeDto(), {
      placeName: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(name, 'placeName')).toContain('maxLength');
  });

  it('resource PATCH: prices 1e12 cap, name 100k caps, arrays cap', async () => {
    const { UpdateResourceDto } = await import('./commerce/commerce.module.js');
    const dto = Object.assign(new UpdateResourceDto(), {
      pricePerUnit: 1e12,
      dayPricePerUnit: 1e12,
      nightPricePerUnit: 1e12,
      depositAmount: 1e12,
      nightFromHour: 99,
      nameAr: 'ا'.repeat(100000),
      workingDays: [0, 1, 2, 3, 4, 5, 6, 0],
      followUpCount: 101,
      followUpPrices: Array.from({ length: 101 }, () => 1),
    });
    for (const p of [
      'pricePerUnit',
      'dayPricePerUnit',
      'nightPricePerUnit',
      'depositAmount',
      'nightFromHour',
      'followUpCount',
    ]) {
      expect(await constraintsOf(dto, p)).toContain('max');
    }
    expect(await constraintsOf(dto, 'nameAr')).toContain('maxLength');
    expect(await constraintsOf(dto, 'workingDays')).toContain('arrayMaxSize');
    expect(await constraintsOf(dto, 'followUpPrices')).toContain(
      'arrayMaxSize',
    );
    const neg = Object.assign(new UpdateResourceDto(), { pricePerUnit: -5 });
    expect(await constraintsOf(neg, 'pricePerUnit')).toContain('min');
  });

  it('banner/category/product/plan PATCH DTOs cap like create', async () => {
    const { UpdateBannerDto } = await import('./banners/banners.module.js');
    const banner = Object.assign(new UpdateBannerDto(), {
      title: 'ا'.repeat(100000),
      sortOrder: 1e12,
    });
    expect(await constraintsOf(banner, 'title')).toContain('maxLength');
    expect(await constraintsOf(banner, 'sortOrder')).toContain('max');
    const { UpdateCategoryDto, UpdateProductDto } =
      await import('./catalog/catalog.module.js');
    const cat = Object.assign(new UpdateCategoryDto(), {
      nameAr: 'ا'.repeat(100000),
      sortOrder: 1e12,
    });
    expect(await constraintsOf(cat, 'nameAr')).toContain('maxLength');
    expect(await constraintsOf(cat, 'sortOrder')).toContain('max');
    const prod = Object.assign(new UpdateProductDto(), {
      price: 1e12,
      oldPrice: 1e12,
      categoryId: 'x'.repeat(1000),
    });
    expect(await constraintsOf(prod, 'price')).toContain('max');
    expect(await constraintsOf(prod, 'oldPrice')).toContain('max');
    expect(await constraintsOf(prod, 'categoryId')).toContain('maxLength');
    const { UpdatePlanDto } = await import('./people/people.module.js');
    const plan = Object.assign(new UpdatePlanDto(), {
      priceMonthly: 1e12,
      nameAr: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(plan, 'priceMonthly')).toContain('max');
    expect(await constraintsOf(plan, 'nameAr')).toContain('maxLength');
    const negPlan = Object.assign(new UpdatePlanDto(), { priceMonthly: -1 });
    expect(await constraintsOf(negPlan, 'priceMonthly')).toContain('min');
  });

  it('ops PATCH DTOs cap like create (role/task/department/employee)', async () => {
    const {
      UpdateTeamMemberDto,
      UpdateTaskDto,
      UpdateDepartmentDto,
      UpdateEmployeeDto,
    } = await import('./ops/ops.module.js');
    const team = Object.assign(new UpdateTeamMemberDto(), {
      role: 'ا'.repeat(100000),
      permissions: Array.from({ length: 201 }, () => 'x'),
    });
    expect(await constraintsOf(team, 'role')).toContain('maxLength');
    expect(await constraintsOf(team, 'permissions')).toContain('arrayMaxSize');
    const task = Object.assign(new UpdateTaskDto(), {
      titleAr: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(task, 'titleAr')).toContain('maxLength');
    const dept = Object.assign(new UpdateDepartmentDto(), {
      nameAr: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(dept, 'nameAr')).toContain('maxLength');
    const emp = Object.assign(new UpdateEmployeeDto(), {
      jobTitle: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(emp, 'jobTitle')).toContain('maxLength');
    const { UpdateRoleDto } = await import('./admin/admin.module.js');
    const role = Object.assign(new UpdateRoleDto(), {
      name: 'ا'.repeat(100000),
    });
    expect(await constraintsOf(role, 'name')).toContain('maxLength');
  });
});
