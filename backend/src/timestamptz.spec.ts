// Fix round 15, R-17 — timestamptz guard.
//
// Every column that stores an INSTANT must be `timestamptz` (see the
// TIMESTAMP RULE in entities.ts): with TZ=Africa/Cairo pinned in the
// app and Postgres running Etc/UTC, a naive `timestamp` written by
// `now()` reads back −2h, which mis-attributes orders to the previous
// Cairo day in reports. Calendar days stay `type: 'date'` (string).
//
// This spec builds the TypeORM metadata WITHOUT a database connection
// (DataSource.buildMetadatas), so it runs in the plain unit suite and
// fails the build the moment anyone adds a naive instant column again.
import { DataSource } from 'typeorm';
import { ALL_ENTITIES } from './entities';

describe('R-17 timestamptz rule (fix round 15)', () => {
  it('no instant column is a naive timestamp', async () => {
    const ds = new DataSource({ type: 'postgres', entities: ALL_ENTITIES, synchronize: false });
    // buildMetadatas is protected on the type: reach it through a cast.
    // It needs no connection — it only resolves the decorator metadata
    // against the Postgres driver.
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    const naive: string[] = [];
    const wrongAudit: string[] = [];
    let timestamptz = 0;
    for (const meta of ds.entityMetadatas) {
      for (const col of meta.columns) {
        if (col.type === 'timestamp') naive.push(`${meta.name}.${col.propertyName}`);
        if (col.type === 'timestamptz') timestamptz += 1;
        if ((col.isCreateDate || col.isUpdateDate) && col.type !== 'timestamptz') {
          wrongAudit.push(`${meta.name}.${col.propertyName} is ${col.type}`);
        }
        // Instant-valued columns end in "At" (paidAt, confirmedAt, …).
        // Calendar days (type 'date': startsAt/endsAt/hireDate/…) are
        // strings, not instants, and are excluded by the type check.
        if (col.propertyName.endsWith('At') && col.type !== 'date' && col.type !== 'timestamptz') {
          wrongAudit.push(`${meta.name}.${col.propertyName} is ${col.type}`);
        }
      }
    }
    expect(naive).toEqual([]);
    expect(wrongAudit).toEqual([]);
    // 42 @CreateDateColumn + 28 @UpdateDateColumn + 12 explicit
    // `timestamp` columns + 13 bare @Column() Date columns + the
    // pre-existing Courier.lastLocationAt = 96, + 2 for the R15
    // follow-up ServiceRequest.createdAt/updatedAt = 98, + 4 for the
    // R35 F-LocalOnly Banner + Settlement createdAt/updatedAt = 102,
    // + 2 for the R35 Review.createdAt/updatedAt = 104, + 3 for the
    // R35 PlanPriceHistory (validFrom, validTo, createdAt) = 107, + 2
    // for the R35 (D-01) estate listing-fee receipt instants
    // AdCampaign.receiptSubmittedAt/receiptConfirmedAt = 109, + 2 for
    // the R35 news NewsItem.createdAt/updatedAt = 111, + 2 for the
    // R35 reports Report.createdAt/updatedAt (D-75) = 113, + 2 for
    // the R35 ServiceRequestQuote.createdAt/updatedAt = 115, + 3 for
    // the R35 (D-1) SubscriptionPaymentReceipt.createdAt/updatedAt/
    // confirmedAt + 1 for the R35 (D-2) Subscription.lastReminderAt
    // = 119, + 2 for the R55 PushSubscription.createdAt/updatedAt
    // = 121, + 1 for the role-audit fix round PlatformCost.createdAt
    // = 122. If this number moves, an instant column was added or
    // removed — update the count here deliberately, never by
    // weakening the rule above.
    // + 3 for the fix-round-2 Coupon.createdAt/updatedAt/expiresAt
    // (D7) = 125, + 2 for S4: User.onlinePayLockedAt +
    // PaymentReceipt.escalationNotifiedAt = 127, + 4 for the
    // employee-referral-commission feature (Ahmed 2026-12-08 19:01):
    // EmployeeCommissionRate.effectiveFrom/createdAt +
    // EmployeeCommissionPayment.paidAt/createdAt = 131, + 7 for
    // courier-affiliation billing (2026-12-08): DeliveryCompany
    // createdAt/updatedAt (2) + DeliveryCompanyRateHistory
    // validFrom/validTo/createdAt (3) + DeliveryCompanyPayment
    // paidAt/createdAt (2) = 138, + 6 for the courier job-card
    // (أحمد 2026-12-08): Delivery.readyAt +
    // deliveryCodeIssuedAt/deliveryCodeExpiresAt/deliveryCodeUsedAt/
    // deliveryCodeLockedAt + handoverRequestedAt = 144, + 1 for
    // the courier-nearby once-only flag
    // Delivery.courierNearbyNotifiedAt (فكرة 8) = 145, + 1 for the
    // order-chat OrderMessage.createdAt = 146, + 1 for
    // ExpenseCategory.createdAt (مصروفات الشركة 2026-12-08) = 147, + 1
    // for Booking.balancePaidAt (سياسة دفع التاجر 2026-12-08) = 148, + 4
    // for the refund loop (2026-12-08): RefundRequest.proofSubmittedAt +
    // PartialOffer.createdAt/updatedAt/decidedAt = 152, + 2 for
    // ReceivableAlert.createdAt/updatedAt (شريحة المستحقات) = 154, + 2 for
    // Budget.createdAt/updatedAt (الميزانية التخطيطية) = 156, + 5 for
    // recurring expenses: RecurringExpenseRule.createdAt/updatedAt (2) +
    // RecurringExpenseGeneration.createdAt (1) +
    // RecurringReminderAlert.createdAt/updatedAt (2) = 161, + 2 for
    // BudgetAlert.createdAt/updatedAt (تنبيهات الميزانية) = 163, + 8
    // for the recurring ORDER subscription (feat-bf-recurring-order,
    // Round 3): RecurringOrder.nextRunAt/lastDraftAt/createdAt/
    // updatedAt (4) + RecurringOrderDraft.scheduledFor/expiresAt/
    // createdAt/updatedAt (4) = 171, + 1 for Order.purchasedAt
    // («اطلب أي حاجة», Round 3) = 172, − 2 for the removed
    // estate-listing-fee receipt columns (Ad.receiptSubmittedAt/
    // Ad.receiptConfirmedAt — fee removed 2026-12-09 per Ahmed
    // «شيلها من الكود») = 170, + 3 for the monthly commission
    // statement (CommissionStatement.createdAt/updatedAt/escalatedAt
    // — كشف العمولة الشهري، أحمد 2026-12-09) = 173.
    expect(timestamptz).toBe(173);




    await ds.destroy().catch(() => undefined);
  });
});
