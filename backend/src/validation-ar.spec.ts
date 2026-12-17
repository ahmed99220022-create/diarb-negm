// F32 api-contract (F1) — the global ValidationPipe speaks Arabic.
import { arabicValidationMessage } from './validation-ar';
import { ValidationError } from 'class-validator';

describe('validation-ar: arabicValidationMessage', () => {
  const err = (
    property: string,
    constraints: Record<string, string>,
  ): ValidationError => ({ property, constraints, children: [] });

  it('translates the register/login DTO failures to Arabic', () => {
    const msg = arabicValidationMessage([
      err('phone', { isString: 'phone must be a string' }),
      err('password', {
        isString: 'password must be a string',
        minLength: 'password must be longer than or equal to 6 characters',
      }),
      err('fullName', { isString: 'fullName must be a string' }),
    ]);
    expect(msg).toMatch(/[؀-ۿ]/);
    expect(msg).not.toMatch(/must be/);
    expect(msg).toContain('رقم الموبايل');
    expect(msg).toContain('كلمة المرور');
    expect(msg).toContain('6 أحرف');
    expect(msg).toContain('الاسم الكامل');
  });

  it('translates stars/coupon/category failures to Arabic', () => {
    expect(
      arabicValidationMessage([
        err('stars', { max: 'stars must not be greater than 5' }),
      ]),
    ).toBe('«التقييم» يجب أن يكون 5 أو أقل');
    expect(
      arabicValidationMessage([
        err('code', {
          maxLength: 'code must be shorter than or equal to 32 characters',
        }),
      ]),
    ).toBe('«الكود» طويل جدًا — الحد الأقصى 32 حرفًا');
    expect(
      arabicValidationMessage([
        err('gender', {
          isIn: 'gender must be one of the following values: male, female',
        }),
      ]),
    ).toBe('قيمة «النوع» غير صحيحة');
  });

  it('passes an already-Arabic custom message through unchanged', () => {
    const msg = arabicValidationMessage([
      err('paymentMethod', {
        isIn: 'طريقة الدفع غير متاحة — المتاح: cash_on_delivery, vodafone_cash فقط، ولا يوجد دفع بالبطاقة',
      }),
    ]);
    expect(msg).toContain('cash_on_delivery');
    expect(msg).toContain('طريقة الدفع غير متاحة');
  });

  it('flattens nested children with the leaf label', () => {
    const msg = arabicValidationMessage([
      {
        property: 'items',
        children: [
          {
            property: '0',
            children: [
              {
                property: 'quantity',
                constraints: { isNumber: 'quantity must be a number' },
                children: [],
              },
            ],
          },
        ],
      },
    ]);
    expect(msg).toBe('«الكمية» يجب أن يكون رقمًا');
  });

  it('R1 team7: missing price/description — one clear Arabic message, no spurious max/maxLength', () => {
    const withValue = (
      property: string,
      value: unknown,
      constraints: Record<string, string>,
    ): ValidationError => ({ property, value, constraints, children: [] });
    // Real class-validator output for a missing price: isNumber (custom
    // Arabic) + max both fail on undefined.
    expect(
      arabicValidationMessage([
        withValue('price', undefined, {
          isNumber:
            'سعر المنتج لازم يكون أكبر من صفر — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ.',
          max: 'price must not be greater than 99999999.99',
        }),
      ]),
    ).toBe(
      'سعر المنتج لازم يكون أكبر من صفر — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ.',
    );
    // Missing description: same custom text twice + maxLength.
    expect(
      arabicValidationMessage([
        withValue('description', undefined, {
          isString: 'وصف المنتج إجباري — اكتب وصفًا يظهر للعميل قبل الحفظ.',
          isNotEmpty: 'وصف المنتج إجباري — اكتب وصفًا يظهر للعميل قبل الحفظ.',
          maxLength:
            'description must be shorter than or equal to 2000 characters',
        }),
      ]),
    ).toBe('وصف المنتج إجباري — اكتب وصفًا يظهر للعميل قبل الحفظ.');
    // Wrong-typed price: max must not add its misleading message.
    expect(
      arabicValidationMessage([
        withValue('price', '50', {
          isNumber:
            'سعر المنتج لازم يكون أكبر من صفر — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ.',
          max: 'price must not be greater than 99999999.99',
        }),
      ]),
    ).not.toContain('99999999.99');
    // A genuinely-too-big price still names the cap.
    expect(
      arabicValidationMessage([
        withValue('price', 100000000, {
          max: 'price must not be greater than 99999999.99',
        }),
      ]),
    ).toContain('99999999.99');
  });

  it('falls back to a generic Arabic message for an empty list', () => {
    expect(arabicValidationMessage([])).toBe('البيانات المرسلة غير صحيحة');
  });
});
