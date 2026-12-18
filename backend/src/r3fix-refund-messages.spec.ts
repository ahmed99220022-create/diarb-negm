// R3-D305 — refund/receipt money rejections are Arabic.
// The over-cap refund rejection was English («Refund amount must be
// > 0 and <= remaining refundable total»); the adjacent refund and
// receipt paths carried the same defect. These pins keep the swept
// English strings out and the Arabic cap messages (naming the
// remaining refundable amount) in. Behaviour over HTTP is covered
// by test/r3fix-ui-product.e2e-spec.ts (D305 case).
// Generic NotFound strings were outside this money sweep; they
// were arabised later by R4-D502 (see r4fix-arabic-rejections.spec.ts).
import { readFileSync } from 'fs';
import { join } from 'path';

const src = readFileSync(
  join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf8',
);

describe('R3-D305 Arabic refund/receipt rejections', () => {
  it('over-cap refund messages are Arabic and name the remaining amount', () => {
    expect(src).toContain(
      'مبلغ الاسترداد لازم يكون أكبر من صفر وما يزيدش عن الباقي القابل للاسترداد (${remaining} جنيه)',
    );
    expect(src).toContain(
      'الباقي القابل للاسترداد من المحصّل فعلًا (${remaining} جنيه)',
    );
  });

  it('swept English money rejections are gone', () => {
    const english = [
      'Refund amount must be',
      'only paid orders can be refunded',
      'only paid bookings can be refunded',
      'Receipt amount must equal',
      'Receipt method must match',
      'Deposit receipt amount must equal',
      'Balance receipt amount must equal',
      'Cash on delivery has no receipt',
      'A receipt is already waiting for vendor confirmation',
      'No pending receipt for this',
      'not awaiting payment confirmation',
      'Only the vendor can confirm receipt',
      'Only the vendor can reject a receipt',
      'Only the vendor can confirm cash payment',
      'A refund request already exists',
      'Delivered orders can only be refunded',
      'Cash proof is pending',
      'proofImageUrl is required',
      'has no money amount to pay',
      'Nothing left to pay out',
      'Nothing left to settle',
      'A dispute is already open for this refund',
      'Cannot delete this refund request',
      'Idempotency key already used for another',
      'Not your refund request',
      'submit your transfer receipt number',
    ];
    for (const s of english) expect(src).not.toContain(s);
  });
});
