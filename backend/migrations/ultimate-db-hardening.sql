-- ultimate-db-hardening.sql — FK + CHECK hardening, phase 2.
--
-- WHAT: 36 foreign keys (adv8 P2-6: was '23', stale) for the uuid-typed relationship columns
-- (class B in fk-classification.json) + domain CHECK constraints
-- (money >= 0, percent 0..100, lat/lng ranges, stars 1..5, ...).
-- Every constraint is added NOT VALID: existing rows are NOT scanned
-- (pre-existing orphans/violations cannot block or fail this file),
-- but every NEW write and every parent DELETE is enforced from the
-- moment it runs. Run validation/orphan-scan.sql, clean what it
-- reports, then VALIDATE CONSTRAINT each one (validation/
-- validate-constraints.sql) to make them fully trusted.
--
-- WHEN: only after synchronize is OFF in production. Verified
-- 2026-12-12 on throwaway PG: a synchronize boot DROPS FKs/CHECKs/
-- indexes that are not in entity metadata, so running this while
-- synchronize is on is harmless but futile — the next boot removes
-- them and schema_migrations would still say "applied". That is why
-- run-all.sh re-runs this file on EVERY invocation (convergent list)
-- instead of trusting the tracking table for it.
--
-- Idempotent + empty-DB safe: each constraint is added only when
-- both tables/columns exist and the constraint is absent.
-- Rollback: ultimate-db-hardening-rollback.sql (drops exactly these).
-- No new tables -> no RLS statement needed (AGENTS.md rule is for
-- new tables; rls.ts re-asserts RLS on entity tables at boot).

DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('couriers', 'companyId', 'delivery_companies', 'SET NULL', 'FK_dbh_couriers_companyId'),
      ('delivery_companies', 'vendorId', 'vendors', 'SET NULL', 'FK_dbh_delivery_companies_vendorId'),
      ('delivery_companies', 'ownerUserId', 'users', 'SET NULL', 'FK_dbh_delivery_companies_ownerUserId'),
      ('deliveries', 'courierId', 'couriers', 'SET NULL', 'FK_dbh_deliveries_courierId'),
      ('reviews', 'courierId', 'couriers', 'SET NULL', 'FK_dbh_reviews_courierId'),
      ('reviews', 'orderId', 'orders', 'SET NULL', 'FK_dbh_reviews_orderId'),
      ('platform_costs', 'categoryId', 'expense_categories', 'SET NULL', 'FK_dbh_platform_costs_categoryId'),
      ('recurring_orders', 'addressId', 'addresses', 'SET NULL', 'FK_dbh_recurring_orders_addressId'),
      ('recurring_expense_rules', 'categoryId', 'expense_categories', 'RESTRICT', 'FK_dbh_recurring_expense_rules_categoryId'),
      ('recurring_order_drafts', 'confirmedOrderId', 'orders', 'SET NULL', 'FK_dbh_recurring_order_drafts_confirmedOrderId'),
      ('recurring_expense_generations', 'ruleId', 'recurring_expense_rules', 'CASCADE', 'FK_dbh_recurring_expense_generations_ruleId'),
      ('recurring_expense_generations', 'costId', 'platform_costs', 'CASCADE', 'FK_dbh_recurring_expense_generations_costId'),
      ('recurring_reminder_alerts', 'ruleId', 'recurring_expense_rules', 'CASCADE', 'FK_dbh_recurring_reminder_alerts_ruleId'),
      ('recurring_reminder_alerts', 'categoryId', 'expense_categories', 'SET NULL', 'FK_dbh_recurring_reminder_alerts_categoryId'),
      ('budgets', 'categoryId', 'expense_categories', 'RESTRICT', 'FK_dbh_budgets_categoryId'),
      ('budget_alerts', 'categoryId', 'expense_categories', 'CASCADE', 'FK_dbh_budget_alerts_categoryId'),
      -- platform_backup_chunks.backupId deliberately NOT here
      -- (coverage P2-9): FK_platform_backup_chunks_backup
      -- (platform-backup.sql, recreated convergently below) is
      -- the single owner; the former FK_dbh_ twin is dropped by
      -- coverage-db-convergent.sql when the owner FK exists.
      -- Auth/session registries (class B in fk-classification.json;
      -- classified CASCADE/SET NULL there but no migration ever
      -- created these FKs, so deleting a user/session left live
      -- session, refresh and logout-nonce orphans — Task E audit
      -- 2026-12-14). Rotation inserts the successor token before
      -- stamping replacedById, so the self-FK cannot break refresh.
      ('auth_sessions', 'userId', 'users', 'CASCADE', 'FK_dbh_auth_sessions_userId'),
      ('auth_refresh_tokens', 'sessionId', 'auth_sessions', 'CASCADE', 'FK_dbh_auth_refresh_tokens_sessionId'),
      ('auth_refresh_tokens', 'userId', 'users', 'CASCADE', 'FK_dbh_auth_refresh_tokens_userId'),
      ('auth_refresh_tokens', 'replacedById', 'auth_refresh_tokens', 'SET NULL', 'FK_dbh_auth_refresh_tokens_replacedById'),
      ('logout_nonces', 'userId', 'users', 'CASCADE', 'FK_dbh_logout_nonces_userId'),
      ('settlement_lines', 'settlementId', 'settlements', 'CASCADE', 'FK_dbh_settlement_lines_settlementId'),
      ('logout_nonces', 'sessionId', 'auth_sessions', 'CASCADE', 'FK_dbh_logout_nonces_sessionId'),
      -- Auth-extra P1-1 phone claims (2026-12-21): claim dies with
      -- either party. Guarded by table existence below.
      ('phone_claims', 'claimantId', 'users', 'CASCADE', 'FK_dbh_phone_claims_claimantId'),
      ('phone_claims', 'holderId', 'users', 'CASCADE', 'FK_dbh_phone_claims_holderId'),
      -- Timed option toggles (2026-12-15): vendor/user-scope rows
      -- are meaningless once their vendor/user is gone.
      ('option_toggles', 'vendorId', 'vendors', 'CASCADE', 'FK_dbh_option_toggles_vendorId'),
      ('option_toggles', 'userId', 'users', 'CASCADE', 'FK_dbh_option_toggles_userId'),
      -- AI product-image variants (2026-12-15): a pending variant is
      -- meaningless once its vendor is gone; productId is nullable
      -- (pre-save add flow) so it SET NULLs instead.
      ('ai_product_image_variants', 'vendorId', 'vendors', 'CASCADE', 'FK_dbh_ai_product_image_variants_vendorId'),
      ('ai_product_image_variants', 'productId', 'products', 'SET NULL', 'FK_dbh_ai_product_image_variants_productId'),
      -- Card gateway OFF foundation (2026-12-16): payer history is
      -- RESTRICT; refund/dispute die with their session; webhook
      -- audit survives with SET NULL. Guarded by table/column
      -- existence, so pre-card DBs skip safely.
      ('card_gateway_checkout_sessions', 'userId', 'users', 'RESTRICT', 'FK_dbh_card_session_userId'),
      ('card_gateway_refunds', 'checkoutSessionId', 'card_gateway_checkout_sessions', 'CASCADE', 'FK_dbh_card_refund_session'),
      ('card_gateway_disputes', 'checkoutSessionId', 'card_gateway_checkout_sessions', 'CASCADE', 'FK_dbh_card_dispute_session'),
      ('card_gateway_webhook_events', 'checkoutSessionId', 'card_gateway_checkout_sessions', 'SET NULL', 'FK_dbh_card_webhook_session'),
      -- Semantic2 P2-1 (2026-12-21): spend_reversal -> exact
      -- wallet_spend entry (self-FK, RESTRICT: ledger history
      -- never vanishes). Column-exists guard below skips
      -- pre-semantic2 DBs; restore inserts with triggers
      -- disabled, so PK-order inserts cannot trip it.
      ('wallet_ledger', 'reversesEntryId', 'wallet_ledger', 'RESTRICT', 'FK_dbh_wallet_ledger_reversesEntryId'),
      -- Semantic2: orders.couponId (money-adv5) classified late;
      -- SET NULL so order history survives coupon deletion.
      ('orders', 'couponId', 'coupons', 'SET NULL', 'FK_dbh_orders_couponId')
    ) AS v(tbl, col, target, on_delete, conname)
  LOOP
    IF to_regclass('public.' || fk.tbl) IS NOT NULL
       AND to_regclass('public.' || fk.target) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = fk.tbl
                      AND column_name = fk.col)
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk.conname)
    THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) ON DELETE %s NOT VALID',
        fk.tbl, fk.conname, fk.col, fk.target, fk.on_delete);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  ck record;
BEGIN
  FOR ck IN
    SELECT * FROM (VALUES
      ('products', 'price', '"price" >= 0', 'CK_dbh_products_price'),
      ('products', 'stock', '"stock" >= 0', 'CK_dbh_products_stock'),
      ('products', 'sortOrder', '"sortOrder" >= 0', 'CK_dbh_products_sortOrder'),
      ('products', 'serviceDurationMinutes', '"serviceDurationMinutes" >= 0', 'CK_dbh_products_serviceDurationMinutes'),
      ('products', 'depositAmount', '"depositAmount" >= 0', 'CK_dbh_products_depositAmount'),
      ('orders', 'couponValue', '"couponValue" >= 0', 'CK_dbh_orders_couponValue'),
      ('bookable_resources', 'seats', '"seats" >= 0', 'CK_dbh_bookable_resources_seats'),
      ('bookable_resources', 'maxBookingHours', '"maxBookingHours" >= 0', 'CK_dbh_bookable_resources_maxBookingHours'),
      ('bookings', 'guests', '"guests" >= 0', 'CK_dbh_bookings_guests'),
      ('bookings', 'durationMinutes', '"durationMinutes" >= 0', 'CK_dbh_bookings_durationMinutes'),
      ('bookings', 'walletCreditApplied', '"walletCreditApplied" >= 0', 'CK_dbh_bookings_walletCreditApplied'),
      ('coupons', 'maxUses', '"maxUses" >= 0', 'CK_dbh_coupons_maxUses'),
      ('coupons', 'maxUsesPerUser', '"maxUsesPerUser" >= 0', 'CK_dbh_coupons_maxUsesPerUser'),
      ('coupons', 'minSubtotal', '"minSubtotal" >= 0', 'CK_dbh_coupons_minSubtotal'),
      ('booking_waitlist', 'durationMinutes', '"durationMinutes" >= 0', 'CK_dbh_booking_waitlist_durationMinutes'),
      ('card_gateway_checkout_sessions', 'amountMinor', '"amountMinor" > 0', 'CK_dbh_card_session_amount'),
      ('card_gateway_checkout_sessions', 'refundedMinor', '"refundedMinor" >= 0', 'CK_dbh_card_session_refunded'),
      ('card_gateway_checkout_sessions', 'disputedMinor', '"disputedMinor" >= 0', 'CK_dbh_card_session_disputed'),
      ('card_gateway_refunds', 'amountMinor', '"amountMinor" > 0', 'CK_dbh_card_refund_amount'),
      ('card_gateway_disputes', 'amountMinor', '"amountMinor" > 0', 'CK_dbh_card_dispute_amount'),
      ('products', 'oldPrice', '"oldPrice" >= 0', 'CK_dbh_products_oldPrice'),
      ('order_items', 'priceSnapshot', '"priceSnapshot" >= 0', 'CK_dbh_order_items_priceSnapshot'),
      ('order_items', 'total', '"total" >= 0', 'CK_dbh_order_items_total'),
      ('order_items', 'quantity', '"quantity" > 0', 'CK_dbh_order_items_quantity'),
      ('orders', 'subtotal', '"subtotal" >= 0', 'CK_dbh_orders_subtotal'),
      ('orders', 'discount', '"discount" >= 0', 'CK_dbh_orders_discount'),
      ('orders', 'deliveryFee', '"deliveryFee" >= 0', 'CK_dbh_orders_deliveryFee'),
      ('orders', 'total', '"total" >= 0', 'CK_dbh_orders_total'),
      ('orders', 'walletCreditApplied', '"walletCreditApplied" >= 0', 'CK_dbh_orders_walletCreditApplied'),
      -- Semantic2: numeric columns added in stage3 without CHECK
      -- coverage (db-constraints spec): coupon floor, address
      -- coordinates, scheduler fencing token (monotonic, >= 0).
      ('orders', 'couponMinSubtotal', '"couponMinSubtotal" >= 0', 'CK_dbh_orders_couponMinSubtotal'),
      ('addresses', 'lat', '"lat" BETWEEN -90 AND 90', 'CK_dbh_addresses_lat'),
      ('addresses', 'lng', '"lng" BETWEEN -180 AND 180', 'CK_dbh_addresses_lng'),
      ('scheduler_fencing_tokens', 'token', '"token" >= 0', 'CK_dbh_scheduler_fencing_token'),
      -- Design216 ease (553ba92): server-computed split-payment
      -- snapshot + per-unit extras total; amounts due / extras can
      -- never be negative (legacy rows default 0). Columns added by
      -- design216-ease-order-extras-policy.sql, chained BEFORE this
      -- convergent file in run-all.sh; NOT VALID + column-exists
      -- guard keep re-runs and pre-column DBs safe. No new table,
      -- so no RLS statement (orders/order_items already RLS-on).
      ('orders', 'amountDueNow', '"amountDueNow" >= 0', 'CK_dbh_orders_amountDueNow'),
      ('orders', 'balanceDue', '"balanceDue" >= 0', 'CK_dbh_orders_balanceDue'),
      ('order_items', 'extrasTotal', '"extrasTotal" >= 0', 'CK_dbh_order_items_extrasTotal'),
      ('bookings', 'totalPrice', '"totalPrice" >= 0', 'CK_dbh_bookings_totalPrice'),
      ('bookings', 'depositPaid', '"depositPaid" >= 0', 'CK_dbh_bookings_depositPaid'),
      ('bookings', 'paidAmount', '"paidAmount" >= 0', 'CK_dbh_bookings_paidAmount'),
      ('bookings', 'paidOnlineAmount', '"paidOnlineAmount" >= 0', 'CK_dbh_bookings_paidOnlineAmount'),
      ('bookings', 'paidCashAmount', '"paidCashAmount" >= 0', 'CK_dbh_bookings_paidCashAmount'),
      ('reviews', 'stars', '"stars" BETWEEN 1 AND 5', 'CK_dbh_reviews_stars'),
      ('vendors', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_vendors_commissionPercent'),
      ('vendors', 'lat', '"lat" BETWEEN -90 AND 90', 'CK_dbh_vendors_lat'),
      ('vendors', 'lng', '"lng" BETWEEN -180 AND 180', 'CK_dbh_vendors_lng'),
      ('vendors', 'ratingAvg', '"ratingAvg" BETWEEN 0 AND 5', 'CK_dbh_vendors_ratingAvg'),
      ('couriers', 'lat', '"lat" BETWEEN -90 AND 90', 'CK_dbh_couriers_lat'),
      ('couriers', 'lng', '"lng" BETWEEN -180 AND 180', 'CK_dbh_couriers_lng'),
      ('couriers', 'ratingAvg', '"ratingAvg" BETWEEN 0 AND 5', 'CK_dbh_couriers_ratingAvg'),
      ('delivery_fees', 'fee', '"fee" >= 0', 'CK_dbh_delivery_fees_fee'),
      ('delivery_fee_matrix', 'fee', '"fee" >= 0', 'CK_dbh_delivery_fee_matrix_fee'),
      ('deliveries', 'fee', '"fee" >= 0', 'CK_dbh_deliveries_fee'),
      ('deliveries', 'deliveryCodeAttempts', '"deliveryCodeAttempts" >= 0', 'CK_dbh_deliveries_deliveryCodeAttempts'),
      ('subscription_plans', 'priceMonthly', '"priceMonthly" >= 0', 'CK_dbh_subscription_plans_priceMonthly'),
      ('subscription_payments', 'amount', '"amount" >= 0', 'CK_dbh_subscription_payments_amount'),
      ('subscription_payment_receipts', 'amount', '"amount" >= 0', 'CK_dbh_subscription_payment_receipts_amount'),
      ('payment_receipts', 'amount', '"amount" >= 0', 'CK_dbh_payment_receipts_amount'),
      ('commission_statements', 'amount', '"amount" >= 0', 'CK_dbh_commission_statements_amount'),
      ('commission_statements', 'paidAmount', '"paidAmount" >= 0', 'CK_dbh_commission_statements_paidAmount'),
      ('settlements', 'sales', '"sales" >= 0', 'CK_dbh_settlements_sales'),
      ('settlements', 'commissionAmt', '"commissionAmt" >= 0', 'CK_dbh_settlements_commissionAmt'),
      ('settlements', 'calcVersion', '"calcVersion" >= 1', 'CK_dbh_settlements_calcVersion'),
      ('settlements', 'refundsAmt', '"refundsAmt" >= 0', 'CK_dbh_settlements_refundsAmt'),
      ('coupons', 'value', '"value" >= 0', 'CK_dbh_coupons_value'),
      ('ad_campaigns', 'price', '"price" >= 0', 'CK_dbh_ad_campaigns_price'),
      ('ad_payments', 'amount', '"amount" >= 0', 'CK_dbh_ad_payments_amount'),
      ('refund_requests', 'amount', '"amount" >= 0', 'CK_dbh_refund_requests_amount'),
      ('bookable_resources', 'pricePerUnit', '"pricePerUnit" >= 0', 'CK_dbh_bookable_resources_pricePerUnit'),
      ('bookable_resources', 'depositAmount', '"depositAmount" >= 0', 'CK_dbh_bookable_resources_depositAmount'),
      ('hall_pricing', 'dayPrice', '"dayPrice" >= 0', 'CK_dbh_hall_pricing_dayPrice'),
      ('hall_pricing', 'nightPrice', '"nightPrice" >= 0', 'CK_dbh_hall_pricing_nightPrice'),
      ('employee_commission_rates', 'ratePercent', '"ratePercent" BETWEEN 0 AND 100', 'CK_dbh_employee_commission_rates_ratePercent'),
      ('platform_costs', 'amount', '"amount" >= 0', 'CK_dbh_platform_costs_amount'),
      ('budgets', 'amount', '"amount" >= 0', 'CK_dbh_budgets_amount'),
      ('delivery_companies', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_delivery_companies_commissionPercent'),
      ('delivery_companies', 'subscriptionAmountMonthly', '"subscriptionAmountMonthly" >= 0', 'CK_dbh_delivery_companies_subscriptionAmountMonthly'),
      ('recurring_orders', 'dayOfWeek', '"dayOfWeek" BETWEEN 0 AND 6', 'CK_dbh_recurring_orders_dayOfWeek'),
      ('recurring_expense_rules', 'dayOfMonth', '"dayOfMonth" BETWEEN 1 AND 31', 'CK_dbh_recurring_expense_rules_dayOfMonth'),
      ('recurring_expense_rules', 'amount', '"amount" >= 0', 'CK_dbh_recurring_expense_rules_amount'),
      ('service_requests', 'timeHour', '"timeHour" BETWEEN 0 AND 23', 'CK_dbh_service_requests_timeHour'),
      ('viewing_hours', 'slotMinutes', '"slotMinutes" > 0', 'CK_dbh_viewing_hours_slotMinutes'),
      ('service_request_quotes', 'price', '"price" >= 0', 'CK_dbh_service_request_quotes_price'),
      ('partial_offers', 'proposedRefund', '"proposedRefund" >= 0', 'CK_dbh_partial_offers_proposedRefund'),
      -- Phase2 track C: money/percent columns the first hardening
      -- pass missed (decimal columns with no CHECK anywhere — a
      -- negative receipt/refund/ad-paid amount was storable by any
      -- writer that skipped the service guards). Signed-by-design
      -- columns stay unchecked: wallet_ledger.amount (+credit/
      -- -debit), settlements.net. budget_alerts.usedPercent can
      -- legitimately exceed 100, so it is >= 0 only.
      ('vendors', 'depositAmount', '"depositAmount" >= 0', 'CK_dbh_vendors_depositAmount'),
      ('orders', 'purchaseAmount', '"purchaseAmount" >= 0', 'CK_dbh_orders_purchaseAmount'),
      ('orders', 'deliveryLat', '"deliveryLat" BETWEEN -90 AND 90', 'CK_dbh_orders_deliveryLat'),
      ('orders', 'deliveryLng', '"deliveryLng" BETWEEN -180 AND 180', 'CK_dbh_orders_deliveryLng'),
      ('orders', 'commissionRateSnapshot', '"commissionRateSnapshot" BETWEEN 0 AND 100', 'CK_dbh_orders_commissionRateSnapshot'),
      ('orders', 'cashOnDeliveryFee', '"cashOnDeliveryFee" >= 0', 'CK_dbh_orders_cashOnDeliveryFee'),
      ('orders', 'receiptAmount', '"receiptAmount" >= 0', 'CK_dbh_orders_receiptAmount'),
      ('orders', 'refundAmount', '"refundAmount" >= 0', 'CK_dbh_orders_refundAmount'),
      ('bookable_resources', 'nightPricePerUnit', '"nightPricePerUnit" >= 0', 'CK_dbh_bookable_resources_nightPricePerUnit'),
      ('bookings', 'commissionRateSnapshot', '"commissionRateSnapshot" BETWEEN 0 AND 100', 'CK_dbh_bookings_commissionRateSnapshot'),
      ('bookings', 'vendorDepositAmount', '"vendorDepositAmount" >= 0', 'CK_dbh_bookings_vendorDepositAmount'),
      ('bookings', 'receiptAmount', '"receiptAmount" >= 0', 'CK_dbh_bookings_receiptAmount'),
      ('delivery_company_rate_history', 'subscriptionAmountMonthly', '"subscriptionAmountMonthly" >= 0', 'CK_dbh_delivery_company_rate_history_subscriptionAmountMonthly'),
      ('delivery_company_rate_history', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_delivery_company_rate_history_commissionPercent'),
      ('delivery_company_payments', 'amount', '"amount" >= 0', 'CK_dbh_delivery_company_payments_amount'),
      ('plan_price_history', 'priceMonthly', '"priceMonthly" >= 0', 'CK_dbh_plan_price_history_priceMonthly'),
      ('vendor_terms_history', 'amountMonthly', '"amountMonthly" >= 0', 'CK_dbh_vendor_terms_history_amountMonthly'),
      ('vendor_terms_history', 'commissionPercent', '"commissionPercent" BETWEEN 0 AND 100', 'CK_dbh_vendor_terms_history_commissionPercent'),
      ('vendor_verifications', 'avgRating', '"avgRating" BETWEEN 0 AND 5', 'CK_dbh_vendor_verifications_avgRating'),
      ('ad_campaigns', 'itemPrice', '"itemPrice" >= 0', 'CK_dbh_ad_campaigns_itemPrice'),
      ('ad_campaigns', 'paidAmount', '"paidAmount" >= 0', 'CK_dbh_ad_campaigns_paidAmount'),
      ('payment_confirmations', 'amount', '"amount" >= 0', 'CK_dbh_payment_confirmations_amount'),
      ('hall_pricing', 'winterDayPrice', '"winterDayPrice" >= 0', 'CK_dbh_hall_pricing_winterDayPrice'),
      ('hall_pricing', 'winterNightPrice', '"winterNightPrice" >= 0', 'CK_dbh_hall_pricing_winterNightPrice'),
      ('hall_pricing', 'springDayPrice', '"springDayPrice" >= 0', 'CK_dbh_hall_pricing_springDayPrice'),
      ('hall_pricing', 'springNightPrice', '"springNightPrice" >= 0', 'CK_dbh_hall_pricing_springNightPrice'),
      ('hall_pricing', 'summerDayPrice', '"summerDayPrice" >= 0', 'CK_dbh_hall_pricing_summerDayPrice'),
      ('hall_pricing', 'summerNightPrice', '"summerNightPrice" >= 0', 'CK_dbh_hall_pricing_summerNightPrice'),
      ('hall_pricing', 'autumnDayPrice', '"autumnDayPrice" >= 0', 'CK_dbh_hall_pricing_autumnDayPrice'),
      ('hall_pricing', 'autumnNightPrice', '"autumnNightPrice" >= 0', 'CK_dbh_hall_pricing_autumnNightPrice'),
      ('hall_pricing', 'thursdayPremiumPercent', '"thursdayPremiumPercent" >= 0', 'CK_dbh_hall_pricing_thursdayPremiumPercent'),
      ('refund_requests', 'originalTotal', '"originalTotal" >= 0', 'CK_dbh_refund_requests_originalTotal'),
      ('wallet_ledger', 'balanceAfter', '"balanceAfter" >= 0', 'CK_dbh_wallet_ledger_balanceAfter'),
      ('recurring_order_drafts', 'subtotal', '"subtotal" >= 0', 'CK_dbh_recurring_order_drafts_subtotal'),
      ('recurring_order_drafts', 'deliveryFee', '"deliveryFee" >= 0', 'CK_dbh_recurring_order_drafts_deliveryFee'),
      ('recurring_order_drafts', 'total', '"total" >= 0', 'CK_dbh_recurring_order_drafts_total'),
      ('receivable_alerts', 'amount', '"amount" >= 0', 'CK_dbh_receivable_alerts_amount'),
      ('recurring_reminder_alerts', 'amount', '"amount" >= 0', 'CK_dbh_recurring_reminder_alerts_amount'),
      ('budget_alerts', 'usedPercent', '"usedPercent" >= 0', 'CK_dbh_budget_alerts_usedPercent'),
      ('budget_alerts', 'planned', '"planned" >= 0', 'CK_dbh_budget_alerts_planned'),
      ('budget_alerts', 'actual', '"actual" >= 0', 'CK_dbh_budget_alerts_actual'),
      -- Cross-column invariants the services already maintain:
      -- a commission statement can never be paid past its amount.
      ('commission_statements', 'paidAmount', '"paidAmount" <= "amount"', 'CK_dbh_commission_statements_paid_le_amount'),
      -- Task E audit 2026-12-14: every remaining numeric entity
      -- column that is a count/duration/size/version gets a domain
      -- CHECK, so the only unchecked numeric columns are the two
      -- signed-by-design ones (wallet_ledger.amount,
      -- settlements.net). Guarded by
      -- src/db-constraints-coverage.spec.ts.
      ('vendors', 'trialDays', '"trialDays" >= 0', 'CK_dbh_vendors_trialDays'),
      ('vendors', 'prepMinutes', '"prepMinutes" >= 0', 'CK_dbh_vendors_prepMinutes'),
      ('vendors', 'pickupWindowMinutes', '"pickupWindowMinutes" >= 0', 'CK_dbh_vendors_pickupWindowMinutes'),
      ('bookable_resources', 'maxBookingsPerHalfHour', '"maxBookingsPerHalfHour" >= 0', 'CK_dbh_bookable_resources_maxBookingsPerHalfHour'),
      ('bookable_resources', 'maxBookingsPerHour', '"maxBookingsPerHour" >= 0', 'CK_dbh_bookable_resources_maxBookingsPerHour'),
      ('bookable_resources', 'nightFromHour', '"nightFromHour" BETWEEN 0 AND 23', 'CK_dbh_bookable_resources_nightFromHour'),
      ('bookable_resources', 'followUpCount', '"followUpCount" >= 0', 'CK_dbh_bookable_resources_followUpCount'),
      ('bookings', 'followUpOrdinal', '"followUpOrdinal" >= 0', 'CK_dbh_bookings_followUpOrdinal'),
      ('deliveries', 'prepMinutes', '"prepMinutes" >= 0', 'CK_dbh_deliveries_prepMinutes'),
      ('deliveries', 'pickupWindowMinutes', '"pickupWindowMinutes" >= 0', 'CK_dbh_deliveries_pickupWindowMinutes'),
      ('delivery_fees', 'etaMin', '"etaMin" >= 0', 'CK_dbh_delivery_fees_etaMin'),
      ('ad_campaigns', 'sizeSqm', '"sizeSqm" >= 0', 'CK_dbh_ad_campaigns_sizeSqm'),
      ('platform_backups', 'sizeBytes', '"sizeBytes" >= 0', 'CK_dbh_platform_backups_sizeBytes'),
      ('platform_backups', 'formatVersion', '"formatVersion" >= 0', 'CK_dbh_platform_backups_formatVersion'),
      ('platform_backups', 'tablesCount', '"tablesCount" >= 0', 'CK_dbh_platform_backups_tablesCount'),
      ('platform_backups', 'rowsTotal', '"rowsTotal" >= 0', 'CK_dbh_platform_backups_rowsTotal'),
      ('platform_backups', 'attemptNo', '"attemptNo" >= 0', 'CK_dbh_platform_backups_attemptNo'),
      ('platform_backup_chunks', 'seq', '"seq" >= 0', 'CK_dbh_platform_backup_chunks_seq'),
      ('auth_refresh_tokens', 'generation', '"generation" >= 0', 'CK_dbh_auth_refresh_tokens_generation'),
      ('auth_refresh_tokens', 'graceRedemptions', '"graceRedemptions" >= 0', 'CK_dbh_auth_refresh_tokens_graceRedemptions'),
      ('logout_nonces', 'tokenVersion', '"tokenVersion" >= 0', 'CK_dbh_logout_nonces_tokenVersion'),
      ('auth_sessions', 'tokenVersion', '"tokenVersion" >= 0', 'CK_dbh_auth_sessions_tokenVersion'),
      ('auth_lockout_counters', 'count', '"count" >= 0', 'CK_dbh_auth_lockout_counters_count'),
      -- points_ledger_entries.points stays signed (earn +,
      -- redeem/reverse/expire -) under its own <> 0 CHECK in
      -- points-ledger.sql + entity @Check, so no CK_dbh row.
      -- (amountDueNow/balanceDue/extrasTotal CK rows are above,
      -- beside the other orders money checks; merge dedupe.)
      ('auth_lockout_counters', 'windowMs', '"windowMs" > 0', 'CK_dbh_auth_lockout_counters_windowMs'),
      -- Audit hash chain (2026-12-19): trigger-assigned seq is
      -- always positive; legacy pre-chain rows keep seq NULL
      -- (CHECK passes on NULL). Column arrives with
      -- audit-hash-chain.sql, so this row is column-guarded and
      -- lands on the next convergent run if seq is not there yet.
      ('audit_log', 'seq', '"seq" > 0', 'CK_dbh_audit_log_seq'),
      -- Adv6-backup P1-4: stage2 + pre-stage numeric columns that
      -- shipped without a domain CHECK (negative deposit/guests/
      -- duration/stock could enter via any writer skipping DTOs).
      -- NOT VALID + column guard as everywhere here; convergent
      -- file, so this change needs the checksum token at deploy.
      ('products', 'stock', '"stock" >= 0', 'CK_dbh_products_stock'),
      ('products', 'sortOrder', '"sortOrder" >= 0', 'CK_dbh_products_sortOrder'),
      ('products', 'serviceDurationMinutes', '"serviceDurationMinutes" > 0', 'CK_dbh_products_serviceDuration'),
      ('products', 'depositAmount', '"depositAmount" >= 0', 'CK_dbh_products_depositAmount'),
      ('orders', 'couponValue', '"couponValue" >= 0', 'CK_dbh_orders_couponValue'),
      ('bookable_resources', 'seats', '"seats" >= 0', 'CK_dbh_resources_seats'),
      ('bookable_resources', 'maxBookingHours', '"maxBookingHours" >= 0', 'CK_dbh_resources_maxBookingHours'),
      ('bookings', 'guests', '"guests" >= 0', 'CK_dbh_bookings_guests'),
      ('bookings', 'durationMinutes', '"durationMinutes" > 0', 'CK_dbh_bookings_durationMinutes'),
      ('bookings', 'walletCreditApplied', '"walletCreditApplied" >= 0', 'CK_dbh_bookings_walletCredit'),
      ('coupons', 'maxUses', '"maxUses" >= 0', 'CK_dbh_coupons_maxUses'),
      ('coupons', 'maxUsesPerUser', '"maxUsesPerUser" >= 0', 'CK_dbh_coupons_maxUsesPerUser'),
      ('coupons', 'minSubtotal', '"minSubtotal" >= 0', 'CK_dbh_coupons_minSubtotal'),
      ('booking_waitlist', 'durationMinutes', '"durationMinutes" > 0', 'CK_dbh_waitlist_duration')
    ) AS v(tbl, col, expr, conname)
  LOOP
    IF to_regclass('public.' || ck.tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = ck.tbl
                      AND column_name = ck.col)
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ck.conname)
    THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID',
                     ck.tbl, ck.conname, ck.expr);
    END IF;
  END LOOP;
END $$;

-- Convergent recreation of the platform-backup chunk FK (release
-- audit 2026-12-13). FK_platform_backup_chunks_backup is owned by
-- platform-backup.sql / BackupService.ensureSchema and is NOT in
-- entity metadata (PlatformBackupChunk has no relation), so a
-- synchronize boot drops it — and platform-backup.sql is a
-- run-once chain file, so run-all.sh would skip it and never
-- recreate the FK. This file is the convergent list entry, so the
-- recreation lives here: absent + tables present -> re-add
-- ON DELETE CASCADE, validated when no orphan chunks exist,
-- NOT VALID (still enforcing new writes; validation/
-- validate-constraints.sql picks it up) when orphans would
-- otherwise block the whole migration run. This is the ONLY FK
-- on the column (coverage P2-9 removed the FK_dbh_ twin from
-- the list above; coverage-db-convergent.sql drops it where it
-- already exists). Rollback file does not
-- drop this constraint (it predates hardening).
DO $$
BEGIN
  IF to_regclass('public.platform_backup_chunks') IS NOT NULL
     AND to_regclass('public.platform_backups') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conname = 'FK_platform_backup_chunks_backup')
  THEN
    IF EXISTS (SELECT 1 FROM public.platform_backup_chunks c
                WHERE NOT EXISTS (SELECT 1 FROM public.platform_backups b
                                   WHERE b."id" = c."backupId"))
    THEN
      ALTER TABLE public.platform_backup_chunks
        ADD CONSTRAINT "FK_platform_backup_chunks_backup"
        FOREIGN KEY ("backupId") REFERENCES public.platform_backups ("id")
        ON DELETE CASCADE NOT VALID;
      RAISE NOTICE 'FK_platform_backup_chunks_backup recreated NOT VALID (orphan chunks present)';
    ELSE
      ALTER TABLE public.platform_backup_chunks
        ADD CONSTRAINT "FK_platform_backup_chunks_backup"
        FOREIGN KEY ("backupId") REFERENCES public.platform_backups ("id")
        ON DELETE CASCADE;
    END IF;
  END IF;
END $$;
