// شات الطلب — اختبارات وحدة للمنطق النقي (بلا قاعدة بيانات ولا خادم):
// طول النص وتحققّه، كشف أرقام التليفونات، حالة الطلب النشط/المنتهي،
// وفحص صلاحية الأطراف (عميل الطلب، المندوب المكلَّف، المالك قارئًا،
// ومنع أي طرف آخر — ومنه التاجر).
import {
  ORDER_CHAT_MAX_BODY_LEN,
  isOrderChatActive,
  containsPhoneNumber,
  validateChatBody,
  resolveChatAccess,
} from './order-chat';

describe('order chat — pure rules', () => {
  it('يقبل نصًا عاديًا ويقصّ المسافات حوله', () => {
    const r = validateChatBody('  أنا عند البوابة الخضرا  ');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toBe('أنا عند البوابة الخضرا');
  });

  it('يرفض النص الفارغ وغير النص', () => {
    expect(validateChatBody('   ').ok).toBe(false);
    expect(validateChatBody('').ok).toBe(false);
    expect(validateChatBody(undefined).ok).toBe(false);
    expect(validateChatBody(123).ok).toBe(false);
    expect(validateChatBody(null).ok).toBe(false);
  });

  it(`يرفض رسالة أطول من ${ORDER_CHAT_MAX_BODY_LEN} حرف ويقبل الحد نفسه`, () => {
    const over = validateChatBody('أ'.repeat(ORDER_CHAT_MAX_BODY_LEN + 1));
    expect(over.ok).toBe(false);
    const exact = validateChatBody('أ'.repeat(ORDER_CHAT_MAX_BODY_LEN));
    expect(exact.ok).toBe(true);
  });

  it('يكشف رقم موبايل مصري متصلًا أو مفصولًا بمسافات/شرطات', () => {
    expect(containsPhoneNumber('كلمني 01012345678')).toBe(true);
    expect(containsPhoneNumber('رقمي 0100 123 4567')).toBe(true);
    expect(containsPhoneNumber('0100-123-4567 ده رقمي')).toBe(true);
    expect(containsPhoneNumber('01555555555')).toBe(true);
    expect(containsPhoneNumber('أنا عند البوابة، الدور التالت')).toBe(false);
    // رقم طلب أو سعر — أرقام قصيرة ليست تليفونًا.
    expect(containsPhoneNumber('الطلب رقم 12345 وسعره 250 جنيه')).toBe(false);
  });

  it('يرفض رسالة فيها رقم تليفون', () => {
    const r = validateChatBody('كلمني على 01012345678');
    expect(r.ok).toBe(false);
  });

  it('الطلب نشط لكل الحالات إلا التسليم والإلغاء', () => {
    for (const s of [
      'awaiting_payment_confirmation',
      'new',
      'confirmed',
      'preparing',
      'with_courier',
      'on_way',
    ]) {
      expect(isOrderChatActive(s)).toBe(true);
    }
    expect(isOrderChatActive('delivered')).toBe(false);
    expect(isOrderChatActive('cancelled')).toBe(false);
  });

  it('الصلاحية: عميل الطلب والمندوب المكلَّف والمالك فقط', () => {
    const base = { orderUserId: 'cust-1', assignedCourierUserId: 'cour-1' };
    expect(
      resolveChatAccess({ ...base, userId: 'cust-1', userRole: 'customer' }),
    ).toEqual({ allowed: true, role: 'customer' });
    expect(
      resolveChatAccess({ ...base, userId: 'cour-1', userRole: 'courier' }),
    ).toEqual({ allowed: true, role: 'courier' });
    expect(
      resolveChatAccess({ ...base, userId: 'admin-1', userRole: 'admin' }),
    ).toEqual({ allowed: true, role: 'owner' });
    // عميل آخر، مندوب آخر، تاجر الطلب نفسه — كلهم ممنوعون.
    expect(
      resolveChatAccess({ ...base, userId: 'cust-2', userRole: 'customer' }),
    ).toEqual({ allowed: false });
    expect(
      resolveChatAccess({ ...base, userId: 'cour-2', userRole: 'courier' }),
    ).toEqual({ allowed: false });
    expect(
      resolveChatAccess({ ...base, userId: 'vendor-1', userRole: 'vendor' }),
    ).toEqual({ allowed: false });
  });

  it('بلا مندوب مكلَّف: لا يمرّ أحد بدور مندوب', () => {
    const r = resolveChatAccess({
      orderUserId: 'cust-1',
      assignedCourierUserId: null,
      userId: 'cour-1',
      userRole: 'courier',
    });
    expect(r).toEqual({ allowed: false });
  });
});
