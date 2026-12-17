// تعديل الطلب بعد الإرسال (فكرة 7) — اختبارات وحدة لقواعد بوابة
// التعديل النقية (orderEditBlockReason / isOrderEditable): بلا DB،
// بلا HTTP — نفس القواعد التي تفرضها الخدمة وحقل canEdit.
import { orderEditBlockReason, isOrderEditable } from './commerce.module';

describe('orderEditBlockReason — تعديل الطلب قبل تأكيد التاجر', () => {
  // الطلب القابل للتعديل: COD بانتظار قبول التاجر.
  const codNew = { status: 'new', paymentStatus: 'pending_cod' };
  // طلب دفع مباشر بانتظار الدفع، بلا إيصال مرسَل.
  const directAwaiting = {
    status: 'awaiting_payment_confirmation',
    paymentStatus: 'awaiting_payment_confirmation',
  };

  it('COD جديد قابل للتعديل', () => {
    expect(orderEditBlockReason(codNew)).toBeNull();
  });
  it('طلب مباشر بانتظار الدفع (بلا إيصال) قابل للتعديل', () => {
    expect(orderEditBlockReason(directAwaiting)).toBeNull();
  });
  it('بعد تأكيد التاجر → 409 not_editable_status', () => {
    for (const status of [
      'confirmed',
      'preparing',
      'with_courier',
      'on_way',
      'delivered',
      'cancelled',
    ]) {
      const b = orderEditBlockReason({ status, paymentStatus: 'pending_cod' });
      expect(b).not.toBeNull();
      expect(b!.code).toBe('not_editable_status');
    }
  });
  it('طلب مدفوع (paid) → 409 already_paid', () => {
    const b = orderEditBlockReason({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'paid',
    });
    expect(b?.code).toBe('already_paid');
  });
  it('إيصال مؤكد (receiptStatus confirmed) → 409 already_paid', () => {
    const b = orderEditBlockReason({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'confirmed',
    });
    expect(b?.code).toBe('already_paid');
  });
  it('إيصال مرسَل بانتظار التأكيد → 409 receipt_submitted (قاعدة S4)', () => {
    const b = orderEditBlockReason({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      receiptStatus: 'pending',
    });
    expect(b?.code).toBe('receipt_submitted');
    expect(b!.message).toContain('S4');
  });
  it('receiptStatus pending وحده (بلا paymentStatus) → 409 receipt_submitted', () => {
    const b = orderEditBlockReason({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: 'pending',
    });
    expect(b?.code).toBe('receipt_submitted');
  });
  it('رصيد محفظة مطبَّق → 409 wallet_credit_applied', () => {
    const b = orderEditBlockReason({
      ...directAwaiting,
      walletCreditApplied: 50,
    });
    expect(b?.code).toBe('wallet_credit_applied');
  });
  it('رصيد محفظة صفر لا يمنع', () => {
    expect(
      orderEditBlockReason({ ...directAwaiting, walletCreditApplied: 0 }),
    ).toBeNull();
  });
});

describe('isOrderEditable — حقل canEdit في عرض الطلب', () => {
  it('طلب قابل للتعديل + أصناف → true', () => {
    expect(
      isOrderEditable({
        status: 'new',
        paymentStatus: 'pending_cod',
        items: [{ productId: 'x', quantity: 1 }],
      }),
    ).toBe(true);
  });
  it('طلب مؤكد → false', () => {
    expect(
      isOrderEditable({ status: 'confirmed', paymentStatus: 'pending_cod' }),
    ).toBe(false);
  });
  it('طلب مدفوع → false', () => {
    expect(
      isOrderEditable({
        status: 'awaiting_payment_confirmation',
        paymentStatus: 'paid',
      }),
    ).toBe(false);
  });
  it('طلب روشتة بلا أصناف (علاقة محمّلة فارغة) → false', () => {
    expect(
      isOrderEditable({
        status: 'awaiting_payment_confirmation',
        paymentStatus: 'awaiting_payment_confirmation',
        items: [],
      }),
    ).toBe(false);
  });
  it('أصناف غير محمّلة لا تحجب الزر (نقطة النهاية ترفض الروشتة بـ 400)', () => {
    expect(
      isOrderEditable({
        status: 'new',
        paymentStatus: 'pending_cod',
        items: undefined,
      }),
    ).toBe(true);
  });
});
