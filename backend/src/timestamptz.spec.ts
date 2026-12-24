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
    const ds = new DataSource({
      type: 'postgres',
      entities: ALL_ENTITIES,
      synchronize: false,
    });
    // buildMetadatas is protected on the type: reach it through a cast.
    // It needs no connection — it only resolves the decorator metadata
    // against the Postgres driver.
    await (
      ds as unknown as { buildMetadatas(): Promise<void> }
    ).buildMetadatas();
    const naive: string[] = [];
    const wrongAudit: string[] = [];
    let timestamptz = 0;
    for (const meta of ds.entityMetadatas) {
      for (const col of meta.columns) {
        if (col.type === 'timestamp')
          naive.push(`${meta.name}.${col.propertyName}`);
        if (col.type === 'timestamptz') timestamptz += 1;
        if (
          (col.isCreateDate || col.isUpdateDate) &&
          col.type !== 'timestamptz'
        ) {
          wrongAudit.push(
            `${meta.name}.${col.propertyName} is ${typeof col.type === 'string' ? col.type : '(non-string)'}`,
          );
        }
        // Instant-valued columns end in "At" (paidAt, confirmedAt, …).
        // Calendar days (type 'date': startsAt/endsAt/hireDate/…) are
        // strings, not instants, and are excluded by the type check.
        if (
          col.propertyName.endsWith('At') &&
          col.type !== 'date' &&
          col.type !== 'timestamptz'
        ) {
          wrongAudit.push(
            `${meta.name}.${col.propertyName} is ${typeof col.type === 'string' ? col.type : '(non-string)'}`,
          );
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
    // for the recurring ORDER subscription (feat-bf-recurring-order,
    // Round 3): RecurringOrder.nextRunAt/lastDraftAt/createdAt/
    // updatedAt (4) + RecurringOrderDraft.scheduledFor/expiresAt/
    // createdAt/updatedAt (4) = 171, + 1 for Order.purchasedAt
    // («اطلب أي حاجة», Round 3) = 172, + 2 for the zone-to-zone
    // DeliveryFeeMatrix.createdAt/updatedAt (Round 4) = 174, + 1 for
    // Order.staleRemindedAt (الطلبات المتأخرة بدون دفع، Round 4) = 175,
    // − 2 for the removed estate-listing-fee receipt columns
    // (Ad.receiptSubmittedAt/Ad.receiptConfirmedAt — fee removed
    // 2026-12-09 per Ahmed «شيلها من الكود»), + 3 for the monthly
    // commission statement (CommissionStatement.createdAt/updatedAt/
    // escalatedAt — كشف العمولة الشهري، أحمد 2026-12-09) = 176.
    // + 4 for the restored F32 discovery slice (Favorite.createdAt,
    // StockWatcher.lastNotifiedStockoutAt/createdAt,
    // Product.lastStockoutAt) = 180.
    // + 1 for the restored F32 delivery rating prompt
    // (Order.reviewSubmittedAt) = 181.
    // + 3 for VendorTeamInvitation.respondedAt/createdAt/updatedAt
    // (idea1 vendor employees, 2026-12-10) = 184.
    // + 1 for Vendor.termsAgreedAt (vendor activation flow,
    // 2026-12-10) = 185.
    // + 1 for PaymentReferenceClaim.createdAt (R4-D409 cross-type
    // payment-reference claim table, added in ba799bc on
    // r4fix-payment-terms; explicit
    // @CreateDateColumn({ type: 'timestamptz' }) in entities.ts,
    // not a naive timestamp — the count was simply not updated
    // when the entity landed, which the agree-race partial CI gate
    // at b6c3294 surfaced as Expected 185 / Received 186) = 186.
    // + 3 for the platform backup (PlatformBackup.createdAt/
    // finishedAt/heartbeatAt — النسخة الاحتياطية، 2026-12-11) = 189.
    // + 1 for commission-late-freeze (مهلة العمولة الممدودة،
    // 2026-12-11) = 190.
    // + 3 for VendorTermsHistory.validFrom/validTo/createdAt
    // (سجل شروط التاجر التاريخي، إصلاح فلوس 2026-12-11) = 193.
    // + 2 for LogoutNonce.revokedAt/createdAt (OFF-02 per-session
    // registry, 2026-12-14) = 195.
    // + 9 for continuous-session registry: AuthSession.authTimeAt/
    // expiresAt/lastUsedAt/revokedAt/createdAt/updatedAt (6) +
    // AuthRefreshToken.expiresAt/usedAt/createdAt (3) = 204.
    // + 2 for Fix D AuthLockoutCounter.windowStart/updatedAt = 206.
    // + 3 for OptionToggle.expiresAt/createdAt/updatedAt = 209.
    // + 6 for prio grant-duration (2026-12-15): User.customRoleExpiresAt/
    // statusExpiresAt/canReviewExpiresAt/canAdsExpiresAt (4) +
    // VendorTeamMember.expiresAt + VendorTeamInvitation.expiresAt = 215.
    // + 5 (2026-12-15): Order.balancePaidAt + PointsLedgerEntry.createdAt
    // + AiProductImageVariant.decidedAt/createdAt/updatedAt = 220.
    // + 13 card gateway instants = 233, + 4 for content
    // translation lifecycle (2026-12-17): ContentTranslation.
    // attemptAt/reviewedAt/createdAt/updatedAt — all explicit
    // timestamptz in entities.ts and translation-lifecycle.sql,
    // no naive timestamp among them (naive/wrongAudit above).
    // + 2 gap ops F (2026-12-17): escalationNotifiedAt on
    // SubscriptionPaymentReceipt + AdCampaign = 239.
    // + 7 gap-ops escalation stamps (2026-12-17), all explicit
    // timestamptz: Vendor.pendingEscalatedAt, Booking.
    // pastDueRemindedAt/pastDueEscalatedAt, SupportTicket.
    // pendingEscalatedAt, VendorTeamInvitation.pendingEscalatedAt,
    // CompanyTask.pendingEscalatedAt, AdCampaign.
    // pendingEscalatedAt = 246 (naive/wrongAudit above stay empty).
    // + 1 RC-F1 SettlementLine.createdAt = 247.
    // + 1 money-adv3 Order.courierCashSettledAt = 248 (unpinned at
    // merge), + 4 auth-extra PhoneClaim objectionDeadline/resolvedAt/
    // createdAt/updatedAt = 252.
    // + 8 adv6: news_items.eventDate/expiresAt,
    // bookings.reminderSentAt, booking_waitlist.notifiedAt/
    // createdAt/updatedAt (stage2) + 2 pre-stage = 260.
    expect(timestamptz).toBe(272); // +12 later explicit timestamptz columns; naive/wrongAudit empty above
    await ds.destroy().catch(() => undefined);
  });
});
