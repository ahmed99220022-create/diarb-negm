-- ============================================================================
-- Fresh-schema convergence (blocker-drift, 2026-12-13) — NEW file, chained
-- last before the convergent hardening file. No applied migration edited.
--
-- Defect (deployment rehearsal, Phase 3): on a FRESH database the chain
-- itself creates 7 tables before synchronize ever runs (coupons,
-- commission_statements, vendor_team_invitations, recurring_orders,
-- recurring_order_drafts, platform_backups, platform_backup_chunks), and
-- their SQL shape drifted from entity metadata in 8 groups:
--   1. commission_statements."vendorId" uuid vs entity varchar;
--   2. recurring_orders "userId"/"vendorId" uuid vs varchar;
--   3. recurring_order_drafts "recurringOrderId"/"userId"/"vendorId"
--      uuid vs varchar;
--   4. commission unique CONSTRAINT uq_commission_statement_vendor_period
--      + index idx_commission_statements_vendor vs unnamed entity indexes;
--   5. vendor_team_invitations / recurring_* SQL index names vs unnamed
--      entity indexes;
--   6. platform_backups SQL index name + missing (kind, nightlyDateCairo)
--      lookup index vs unnamed entity indexes;
--   7. coupons_type_check CHECK unknown to the entity (synchronize would
--      DROP a stronger constraint);
--   8. PK constraint names / id defaults of the SQL-created tables.
-- And the chain created nothing else: a synchronize-off fresh deploy had
-- no schema at all (282 drift statements on an empty DB).
--
-- Fix, authoritative-schema side first (src/entities.ts): the SQL names
-- above are now the declared entity index/unique/check names, so
-- synchronize creates/keeps exactly these objects and the schema-drift
-- allowlist no longer hides them. This file then converges BOTH shapes:
--   A. SQL-created fresh tables: uuid id columns -> varchar (values
--      preserved via ::text), PK names + id defaults aligned.
--   B. Synchronize-created production-shaped tables: auto-named duplicate
--      indexes dropped once the named index exists, the commission
--      auto unique index converted to the named unique constraint
--      (USING INDEX, no rebuild), coupons_type_check added NOT VALID
--      then validated (left NOT VALID + WARNING only if violating rows
--      exist — it still enforces every new write; never weakened).
--   C. Baseline: every entity table/index/FK created IF NOT EXISTS, so
--      empty DB -> run-all.sh -> schema-drift.js exits 0 with no
--      synchronize boot. The baseline DDL below is generated verbatim
--      from TypeORM entity metadata (schema-builder log on an empty DB,
--      81 tables / 189 indexes / 5 FKs); regenerate it the same way if
--      entities change — the drift gate fails until it matches.
--   D. RLS enabled on every entity table in this same file (AGENTS.md
--      rule), plus the final-prod-gate deny posture re-asserted for
--      coupons/platform backup tables (they may be baseline-created
--      here, after that file already ran).
--
-- Idempotent + convergent: every section is guarded on table/column/
-- constraint existence and current type, so re-running (or running on
-- the production-shaped schema, where it is a near no-op) is safe.
-- Partial fixture schemas (verify-chain) skip what they lack instead
-- of failing. A pre-existing table missing entity COLUMNS is not
-- silently reshaped — that stays a loud schema-drift failure.
-- ============================================================================

-- A1. uuid -> varchar for the SQL-created id columns (entity type).
-- Indexes/unique constraints on these columns are rebuilt by Postgres
-- automatically; row values are preserved exactly as text.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('commission_statements', 'vendorId'),
      ('recurring_orders', 'userId'),
      ('recurring_orders', 'vendorId'),
      ('recurring_order_drafts', 'recurringOrderId'),
      ('recurring_order_drafts', 'userId'),
      ('recurring_order_drafts', 'vendorId')
    ) AS t(tbl, col)
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = r.tbl
                  AND column_name = r.col AND udt_name = 'uuid') THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I TYPE character varying USING %I::text',
                     r.tbl, r.col, r.col);
      RAISE NOTICE 'fresh-schema-convergence: %.% uuid -> varchar', r.tbl, r.col;
    END IF;
  END LOOP;
END $$;

-- C1. Baseline tables (entity metadata verbatim, IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS "users" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "phone" character varying, "passwordHash" character varying NOT NULL, "fullName" character varying NOT NULL, "gender" character varying, "role" character varying NOT NULL DEFAULT 'customer', "status" character varying NOT NULL DEFAULT 'active', "canReview" boolean NOT NULL DEFAULT true, "emailVerified" boolean NOT NULL DEFAULT false, "phoneVerified" boolean NOT NULL DEFAULT false, "activationMethod" character varying, "mustChangePassword" boolean NOT NULL DEFAULT false, "tokenVersion" integer NOT NULL DEFAULT '0', "canAds" boolean NOT NULL DEFAULT true, "receiptFraudStrikes" integer NOT NULL DEFAULT '0', "onlinePayLocked" boolean NOT NULL DEFAULT false, "onlinePayLockedAt" TIMESTAMP WITH TIME ZONE, "onlinePayLockReason" character varying, "customRoleId" character varying, "scopeVendorId" character varying, "email" character varying, "city" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a3ffb1c0c8416b9fc6f907b7433" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "otp_codes" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "phone" character varying, "email" character varying, "codeHash" character varying NOT NULL, "purpose" character varying NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "attempts" integer NOT NULL DEFAULT '0', "usedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9d0487965ac1837d57fec4d6a26" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "categories" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "nameAr" character varying NOT NULL, "nameEn" character varying, "slug" character varying NOT NULL, "icon" character varying, "parentId" character varying, "sortOrder" integer NOT NULL DEFAULT '0', "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_24dbc6126a28ff948da33e97d3b" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "vendors" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ownerId" uuid NOT NULL, "nameAr" character varying NOT NULL, "nameEn" character varying, "categoryId" character varying NOT NULL, "description" character varying, "imageUrl" character varying, "hours" character varying, "workingDays" jsonb, "workingHours" jsonb, "closedFrom" character varying, "closedUntil" character varying, "closedReason" character varying, "city" character varying, "area" character varying, "phone" character varying, "status" character varying NOT NULL DEFAULT 'pending', "manuallySuspended" boolean NOT NULL DEFAULT false, "activityFrozen" boolean NOT NULL DEFAULT false, "frozenAt" TIMESTAMP WITH TIME ZONE, "frozenById" character varying, "freezeReason" character varying, "firstListingAllowed" boolean NOT NULL DEFAULT false, "activationState" character varying NOT NULL DEFAULT 'active', "trialEndsAt" date, "trialDays" integer, "pendingTerms" jsonb, "termsAgreedAt" TIMESTAMP WITH TIME ZONE, "prepMinutes" integer NOT NULL DEFAULT '30', "pickupWindowMinutes" integer NOT NULL DEFAULT '30', "commissionPercent" numeric(5,2) NOT NULL DEFAULT '0', "commissionExplicit" boolean NOT NULL DEFAULT false, "revenueModel" character varying NOT NULL DEFAULT 'subscription', "carsKind" character varying, "lat" numeric(10,7), "lng" numeric(10,7), "paymentDetails" jsonb NOT NULL DEFAULT '{}', "enabledPaymentMethods" jsonb, "wrongfulRejectStrikes" integer NOT NULL DEFAULT '0', "recruitedByEmployeeId" character varying, "paymentMode" character varying, "depositAmount" numeric(10,2), "ratingAvg" numeric(10,2) NOT NULL DEFAULT '0', "ratingCount" integer NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9c956c9797edfae5c6ddacc4e6e" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "products" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" uuid NOT NULL, "categoryId" character varying NOT NULL, "nameAr" character varying NOT NULL, "description" character varying, "price" numeric(10,2) NOT NULL, "oldPrice" numeric(10,2), "imageUrl" character varying, "unit" character varying NOT NULL DEFAULT 'piece', "stock" integer NOT NULL DEFAULT '0', "quantityType" character varying NOT NULL DEFAULT 'limited', "isAvailable" boolean NOT NULL DEFAULT true, "lastStockoutAt" TIMESTAMP WITH TIME ZONE, "sizes" jsonb, "kind" character varying NOT NULL DEFAULT 'product', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_0806c755e0aca124e67c0cf6d7d" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "addresses" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "label" character varying NOT NULL DEFAULT 'البيت', "governorate" character varying, "city" character varying, "area" character varying, "street" character varying NOT NULL, "building" character varying, "floor" character varying, "apartment" character varying, "phone" character varying, "isDefault" boolean NOT NULL DEFAULT false, "zoneId" character varying, "placeName" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_745d8f43d3af10ab8247465e450" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "orders" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderNumber" character varying NOT NULL, "userId" character varying NOT NULL, "vendorId" character varying, "addressId" character varying, "isOpenRequest" boolean NOT NULL DEFAULT false, "openRequestText" text, "shopName" character varying, "purchaseAmount" numeric(10,2), "purchaseReceiptPhotoUrl" text, "purchasedAt" TIMESTAMP WITH TIME ZONE, "deliveryPhone" character varying, "deliveryLat" numeric(10,7), "deliveryLng" numeric(10,7), "status" character varying NOT NULL DEFAULT 'awaiting_payment_confirmation', "deliveryType" character varying NOT NULL DEFAULT 'delivery', "paymentMethod" character varying, "paymentStatus" character varying NOT NULL DEFAULT 'awaiting_payment_confirmation', "vendorPaymentDetail" jsonb, "payDetailsSnapshot" jsonb, "commissionRateSnapshot" numeric(5,2), "commissionAccruesSnapshot" boolean, "subtotal" numeric(10,2) NOT NULL DEFAULT '0', "discount" numeric(10,2) NOT NULL DEFAULT '0', "couponCode" character varying, "deliveryFee" numeric(10,2) NOT NULL DEFAULT '0', "cashOnDeliveryFee" numeric(10,2) NOT NULL DEFAULT '0', "deliveryGroupId" character varying, "idempotencyKey" character varying, "idempotencyFingerprint" character varying(64), "total" numeric(10,2) NOT NULL DEFAULT '0', "notes" character varying, "rxImageDataUrl" text, "place" character varying, "cancelReason" character varying, "cancelledAt" TIMESTAMP WITH TIME ZONE, "cancelledBy" uuid, "stockRestored" boolean NOT NULL DEFAULT false, "receiptNumber" character varying, "receiptPhotoUrl" text, "receiptMethod" character varying, "receiptAmount" numeric(10,2), "receiptStatus" character varying, "receiptSubmittedAt" TIMESTAMP WITH TIME ZONE, "receiptConfirmedAt" TIMESTAMP WITH TIME ZONE, "paidAt" TIMESTAMP WITH TIME ZONE, "staleRemindedAt" TIMESTAMP WITH TIME ZONE, "reviewSubmittedAt" TIMESTAMP WITH TIME ZONE, "staleReminderCount" integer NOT NULL DEFAULT '0', "refundAmount" numeric(10,2), "refundReason" character varying, "refundedAt" TIMESTAMP WITH TIME ZONE, "walletCreditApplied" numeric(10,2) NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_710e2d4957aa5878dfe94e4ac2f" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "order_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderId" uuid NOT NULL, "productId" character varying NOT NULL, "nameSnapshot" character varying NOT NULL, "priceSnapshot" numeric(10,2) NOT NULL, "quantity" integer NOT NULL, "total" numeric(10,2) NOT NULL, "size" character varying, "quantityType" character varying NOT NULL DEFAULT 'limited', CONSTRAINT "PK_005269d8574e6fac0493715c308" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "order_status_history" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderId" uuid NOT NULL, "status" character varying NOT NULL, "changedBy" character varying, "note" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e6c66d853f155531985fc4f6ec8" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "order_messages" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderId" character varying NOT NULL, "senderId" character varying NOT NULL, "senderRole" character varying NOT NULL, "body" text NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_25d8eb6fb6e1ccb6b33e034ee28" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "bookable_resources" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "categoryId" character varying NOT NULL, "type" character varying NOT NULL, "subtype" character varying, "maxBookingsPerHalfHour" integer, "maxBookingsPerHour" integer, "nameAr" character varying NOT NULL, "pricePerUnit" numeric(10,2) NOT NULL, "nightPricePerUnit" numeric(10,2), "nightFromHour" integer, "depositAmount" numeric(10,2) NOT NULL DEFAULT '0', "disabledSlots" jsonb, "depositRefundPolicy" character varying, "workingHours" jsonb, "workingDays" jsonb, "daysOff" jsonb, "followUpCount" integer, "followUpPrices" jsonb, "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_43cc3b44446eb413d51a49f6c82" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "bookings" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "bookingNumber" character varying NOT NULL, "userId" character varying NOT NULL, "resourceId" character varying, "resourceType" character varying, "vendorId" character varying, "notes" character varying, "productId" character varying, "date" date NOT NULL, "startTime" character varying NOT NULL, "endTime" character varying NOT NULL, "hoursCount" integer NOT NULL DEFAULT '1', "totalPrice" numeric(10,2) NOT NULL, "depositPaid" numeric(10,2) NOT NULL DEFAULT '0', "paidAmount" numeric(10,2) NOT NULL DEFAULT '0', "paymentMode" character varying, "balanceMethod" character varying, "commissionRateSnapshot" numeric(5,2), "commissionAccruesSnapshot" boolean, "vendorDepositAmount" numeric(10,2), "balancePaidMethod" character varying, "balancePaidAt" TIMESTAMP WITH TIME ZONE, "paidOnlineAmount" numeric(10,2) NOT NULL DEFAULT '0', "paidCashAmount" numeric(10,2) NOT NULL DEFAULT '0', "status" character varying NOT NULL DEFAULT 'awaiting_payment_confirmation', "paymentMethod" character varying NOT NULL, "paymentStatus" character varying NOT NULL DEFAULT 'awaiting_payment_confirmation', "visitReason" character varying, "patientName" character varying, "followUpOrdinal" integer, "paidAt" TIMESTAMP WITH TIME ZONE, "receiptNumber" character varying, "receiptPhotoUrl" text, "receiptMethod" character varying, "receiptAmount" numeric(10,2), "receiptStatus" character varying, "receiptSubmittedAt" TIMESTAMP WITH TIME ZONE, "receiptConfirmedAt" TIMESTAMP WITH TIME ZONE, "vendorPaymentDetail" jsonb, "payDetailsSnapshot" jsonb, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_bee6805982cc1e248e94ce94957" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "couriers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "company" character varying, "companyId" uuid, "affiliationSource" character varying, "note" character varying, "vehicleType" character varying, "licenseNo" character varying, "coverageAreas" jsonb NOT NULL DEFAULT '[]', "status" character varying NOT NULL DEFAULT 'pending_approval', "availability" character varying NOT NULL DEFAULT 'available', "availabilitySource" character varying, "gpsAcknowledged" boolean NOT NULL DEFAULT false, "gpsAckAt" TIMESTAMP WITH TIME ZONE, "lat" numeric(10,7), "lng" numeric(10,7), "lastLocationAt" TIMESTAMP WITH TIME ZONE, "ratingAvg" numeric(10,2) NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_141c3ed6f70beb9ddf4ab4a0e86" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "delivery_companies" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" uuid, "ownerUserId" uuid, "name" character varying NOT NULL, "phone" character varying, "email" character varying, "address" character varying, "revenueModel" character varying, "subscriptionAmountMonthly" numeric(10,2) NOT NULL DEFAULT '0', "commissionPercent" numeric(5,2) NOT NULL DEFAULT '0', "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_8b66862009cc50f120645c7cb15" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "delivery_company_rate_history" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "companyId" character varying NOT NULL, "revenueModel" character varying, "subscriptionAmountMonthly" numeric(10,2) NOT NULL DEFAULT '0', "commissionPercent" numeric(5,2) NOT NULL DEFAULT '0', "validFrom" TIMESTAMP WITH TIME ZONE NOT NULL, "validTo" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_f1162add9206050f2e2e446e644" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "delivery_company_payments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "companyId" character varying NOT NULL, "kind" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "method" character varying, "paidAt" TIMESTAMP WITH TIME ZONE NOT NULL, "periodStart" date, "periodEnd" date, "source" character varying NOT NULL DEFAULT 'live', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a11905b908d886ea55c9bfbb073" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "deliveries" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderId" character varying NOT NULL, "groupOrderIds" jsonb NOT NULL DEFAULT '[]', "declinedCourierIds" jsonb NOT NULL DEFAULT '[]', "courierId" uuid, "status" character varying NOT NULL DEFAULT 'pending', "fee" numeric(10,2) NOT NULL DEFAULT '0', "pickupAddress" character varying, "deliveryAddress" character varying, "deliveryPhone" character varying, "proofImageUrl" text, "deliveredAt" TIMESTAMP WITH TIME ZONE, "readyAt" TIMESTAMP WITH TIME ZONE, "prepMinutes" integer, "pickupWindowMinutes" integer, "deliveryCode" character varying, "deliveryCodeIssuedAt" TIMESTAMP WITH TIME ZONE, "deliveryCodeExpiresAt" TIMESTAMP WITH TIME ZONE, "deliveryCodeAttempts" integer NOT NULL DEFAULT '0', "deliveryCodeUsedAt" TIMESTAMP WITH TIME ZONE, "deliveryCodeLockedAt" TIMESTAMP WITH TIME ZONE, "handoverRequestedAt" TIMESTAMP WITH TIME ZONE, "courierNearbyNotifiedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a6ef225c5c5f0974e503bfb731f" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "subscription_plans" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "nameAr" character varying NOT NULL, "categoryId" character varying, "priceMonthly" numeric(10,2) NOT NULL, "features" jsonb NOT NULL DEFAULT '{}', "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9ab8fe6918451ab3d0a4fb6bb0c" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "subscriptions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "planId" character varying NOT NULL, "startsAt" date NOT NULL, "endsAt" date NOT NULL, "status" character varying NOT NULL DEFAULT 'active', "paymentMethod" character varying, "paidAt" TIMESTAMP WITH TIME ZONE, "graceUntil" date, "lastReminderAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a87248d73155605cf782be9ee5e" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "subscription_payments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "subscriptionId" character varying, "kind" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "method" character varying, "paidAt" TIMESTAMP WITH TIME ZONE NOT NULL, "periodStart" date, "periodEnd" date, "source" character varying NOT NULL DEFAULT 'live', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_1b7a76365fd477de59cba0ab957" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "plan_price_history" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "planId" character varying NOT NULL, "priceMonthly" numeric(10,2) NOT NULL, "validFrom" TIMESTAMP WITH TIME ZONE NOT NULL, "validTo" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_8939ca3ccd0413517ecd2afe7d1" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "vendor_terms_history" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "kind" character varying NOT NULL DEFAULT 'terms', "revenueModel" character varying, "amountMonthly" numeric(10,2) NOT NULL DEFAULT '0', "commissionPercent" numeric(5,2) NOT NULL DEFAULT '0', "validFrom" TIMESTAMP WITH TIME ZONE NOT NULL, "validTo" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_643de370a2ea3376754ed2b9bae" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "subscription_payment_receipts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "subscriptionId" character varying, "kind" character varying NOT NULL DEFAULT 'subscription', "amount" numeric(10,2) NOT NULL, "method" character varying NOT NULL, "receiptNumber" character varying, "receiptNumberNorm" character varying, "receiptPhotoUrl" character varying, "receiptPhotoHash" character varying(64), "receiptPhotoUnfetchable" boolean NOT NULL DEFAULT false, "status" character varying NOT NULL DEFAULT 'pending', "submittedBy" character varying NOT NULL, "rejectReason" character varying, "confirmedBy" character varying, "confirmedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_1d904c01762252a4c1f271fe90b" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "delivery_fees" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "placeName" character varying NOT NULL, "placeType" character varying NOT NULL, "zoneId" character varying, "fee" numeric(10,2) NOT NULL, "isActive" boolean NOT NULL DEFAULT true, "etaMin" integer, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_736fa0ed72064a12309a2e731ac" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "delivery_fee_matrix" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "originZoneId" character varying NOT NULL, "destinationZoneId" character varying NOT NULL, "fee" numeric(10,2) NOT NULL, "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_03924f5820b62fa9b903e3434e9" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "notifications" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "type" character varying NOT NULL, "titleAr" character varying NOT NULL, "bodyAr" character varying NOT NULL, "data" jsonb NOT NULL DEFAULT '{}', "isRead" boolean NOT NULL DEFAULT false, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_6a72c3c0f683f6462415e653c3a" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "push_subscriptions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "endpoint" text NOT NULL, "p256dh" text NOT NULL, "auth" text NOT NULL, "userAgent" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_757fc8f00c34f66832668dc2e53" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "favorites" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "targetType" character varying NOT NULL, "targetId" character varying NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_890818d27523748dd36a4d1bdc8" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "stock_watchers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "productId" character varying NOT NULL, "lastNotifiedStockoutAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_cc83680ed19d89b9e2c175a0f73" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "roles" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying NOT NULL, "permissions" jsonb NOT NULL DEFAULT '[]', "description" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_c1433d71a4838793a49dcad46ab" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "audit_log" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "actorId" character varying, "actorName" character varying, "actorRole" character varying, "action" character varying NOT NULL, "resourceType" character varying NOT NULL, "resourceId" character varying, "resourceName" character varying, "details" jsonb NOT NULL DEFAULT '{}', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_07fefa57f7f5ab8fc3f52b3ed0b" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "app_config" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "key" character varying NOT NULL, "value" jsonb NOT NULL, "description" character varying, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ccdbb6f00e8113d8953476a507b" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "reviews" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "vendorId" character varying, "courierId" uuid, "orderId" uuid, "stars" integer NOT NULL, "comment" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_231ae565c273ee700b283f15c1d" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "vendor_verifications" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "status" character varying NOT NULL DEFAULT 'unverified', "documentsComplete" boolean NOT NULL DEFAULT false, "phoneVerified" boolean NOT NULL DEFAULT false, "completedOrders" integer NOT NULL DEFAULT '0', "avgRating" numeric(3,2), "openComplaints" integer NOT NULL DEFAULT '0', "violationsCount" integer NOT NULL DEFAULT '0', "grantedBy" character varying, "grantedAt" TIMESTAMP WITH TIME ZONE, "revokedAt" TIMESTAMP WITH TIME ZONE, "revokeReason" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_fa84e2dd27e4605801b54b04fb0" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "verification_documents" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "docType" character varying NOT NULL, "fileUrl" character varying, "status" character varying NOT NULL DEFAULT 'pending', "reviewedBy" character varying, "reviewedAt" TIMESTAMP WITH TIME ZONE, "reviewNote" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b4dc59d87f87ce5a1bb1d3fe0bf" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "vendor_violations" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "reason" character varying NOT NULL, "severity" character varying NOT NULL DEFAULT 'minor', "reportedBy" character varying, "ticketId" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_2d4c3e1812e02cb85cfb9dbbc7e" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "support_tickets" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ticketNumber" character varying NOT NULL, "createdById" character varying NOT NULL, "type" character varying NOT NULL, "category" character varying, "orderId" character varying, "bookingId" character varying, "subject" character varying NOT NULL, "description" character varying, "priority" character varying NOT NULL DEFAULT 'medium', "status" character varying NOT NULL DEFAULT 'new', "assigneeId" character varying, "firstResponseAt" TIMESTAMP WITH TIME ZONE, "resolvedAt" TIMESTAMP WITH TIME ZONE, "closedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_942e8d8f5df86100471d2324643" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "ticket_replies" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ticketId" character varying NOT NULL, "authorId" character varying NOT NULL, "body" character varying NOT NULL, "visibleToCustomer" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_6ab133db0068322c649e89fc019" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "ticket_internal_notes" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ticketId" character varying NOT NULL, "authorId" character varying NOT NULL, "body" character varying NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_19c35a1327148f17553a6ddf2d1" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "vendor_team_members" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "userId" character varying NOT NULL, "role" character varying NOT NULL DEFAULT 'staff', "permissions" jsonb NOT NULL DEFAULT '[]', "status" character varying NOT NULL DEFAULT 'active', "addedBy" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_f6b6801ce00945b2666f4a7fc3b" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "vendor_team_invitations" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "inviteeUserId" character varying NOT NULL, "invitedBy" character varying NOT NULL, "role" character varying NOT NULL DEFAULT 'staff', "permissions" jsonb NOT NULL DEFAULT '[]', "status" character varying NOT NULL DEFAULT 'pending', "respondedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_346421c35f030007fc04f4d5c8e" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "company_tasks" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "sourceType" character varying NOT NULL, "sourceId" character varying, "titleAr" character varying NOT NULL, "description" character varying, "assigneeId" character varying, "priority" character varying NOT NULL DEFAULT 'medium', "dueDate" date, "status" character varying NOT NULL DEFAULT 'open', "createdById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_db06ec3d9ebc02be7f7c24a831b" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "user_reports" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "no" character varying NOT NULL, "kind" character varying NOT NULL, "targetId" character varying NOT NULL, "targetLabel" character varying, "reason" text NOT NULL, "reporterId" character varying NOT NULL, "reporterName" character varying NOT NULL, "status" character varying NOT NULL DEFAULT 'new', "actionTaken" character varying, "actionBy" character varying, "actionNote" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d727f04c93f97a3d445a647d234" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "news_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "title" character varying NOT NULL, "body" text NOT NULL, "source" character varying NOT NULL, "cat" character varying, "publishedBy" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_4b3130d2448c08413a7687d946c" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "ad_campaigns" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "package" character varying NOT NULL, "titleAr" character varying NOT NULL, "imageUrl" character varying, "targetSectionId" character varying, "targetZone" character varying, "adType" character varying, "area" character varying, "price" numeric(10,2) NOT NULL, "kind" character varying NOT NULL DEFAULT 'campaign', "itemPrice" numeric(12,2), "description" text, "contactPhone" character varying, "sizeSqm" integer, "features" text, "createdById" character varying, "receiptNumber" character varying, "paymentMethod" character varying, "paymentStatus" character varying NOT NULL DEFAULT 'unpaid', "idempotencyKey" character varying, "status" character varying NOT NULL DEFAULT 'pending', "paidAmount" numeric(10,2), "paidAt" TIMESTAMP WITH TIME ZONE, "startsAt" date, "endsAt" date, "impressions" integer NOT NULL DEFAULT '0', "clicks" integer NOT NULL DEFAULT '0', "reviewedBy" character varying, "reviewNote" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_7877713eb87f782dd190eed85a7" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "ad_payments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "adId" character varying, "vendorId" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "paidAt" TIMESTAMP WITH TIME ZONE NOT NULL, "source" character varying NOT NULL DEFAULT 'live', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_4e61d3bb0a8e72fcfea748d2b59" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "departments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "nameAr" character varying NOT NULL, "description" character varying, "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_839517a681a86bb84cbcc6a1e9d" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "employees" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "jobTitle" character varying NOT NULL, "departmentId" character varying, "managerId" character varying, "hireDate" date, "accountStatus" character varying NOT NULL DEFAULT 'active', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b9535a98350d5b26e7eb0c26af4" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "employee_activity" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "employeeId" character varying NOT NULL, "action" character varying NOT NULL, "details" jsonb NOT NULL DEFAULT '{}', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ea71d2f1250de6c866b838b596d" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "employee_commission_rates" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "employeeId" character varying NOT NULL, "ratePercent" numeric(5,2) NOT NULL, "effectiveFrom" TIMESTAMP WITH TIME ZONE NOT NULL, "createdById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_93d79c1233fa56f0e8481738d51" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "employee_commission_payments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "employeeId" character varying NOT NULL, "fromDate" date NOT NULL, "toDate" date NOT NULL, "paidAt" TIMESTAMP WITH TIME ZONE NOT NULL, "paidById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9121320e94e6b5f0ac7a8a347bf" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "payment_confirmations" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "kind" character varying NOT NULL, "orderId" character varying NOT NULL, "idempotencyKey" character varying NOT NULL, "actorId" character varying, "amount" numeric(10,2), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_87b95fdf66791e2af2a8df96822" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "jobs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "title" character varying NOT NULL, "companyName" character varying NOT NULL, "location" character varying, "type" character varying, "salaryText" character varying, "description" character varying, "specialization" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_cf0a6c42b72fcc7f7c237def345" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "coupons" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "code" character varying NOT NULL, "type" character varying NOT NULL, "value" numeric(10,2) NOT NULL, "description" character varying, "active" boolean NOT NULL DEFAULT true, "vendorId" character varying, "expiresAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "coupons_type_check" CHECK ("type" IN ('pct', 'fixed')), CONSTRAINT "PK_d7ea8864a0150183770f3e9a8cb" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "job_applications" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "jobId" character varying NOT NULL, "userId" character varying NOT NULL, "name" character varying NOT NULL, "phone" character varying NOT NULL, "notes" character varying, "status" character varying NOT NULL DEFAULT 'review', "cvFileName" character varying, "cvData" text, "summary" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_c56a5e86707d0f0df18fa111280" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "seeker_profiles" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "name" character varying NOT NULL, "title" character varying NOT NULL, "specialization" character varying, "experience" character varying, "phone" character varying, "notes" character varying, "area" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_868cf8b566dce7fd31f1dcebb0f" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "payment_receipts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "kind" character varying NOT NULL, "orderId" character varying, "bookingId" character varying, "adId" character varying, "userId" character varying NOT NULL, "vendorId" character varying NOT NULL, "method" character varying NOT NULL, "receiptNumber" character varying, "receiptNumberNorm" character varying, "receiptPhotoUrl" text, "receiptPhotoHash" character varying(64), "crossMethodDuplicate" boolean NOT NULL DEFAULT false, "payeeMismatch" boolean NOT NULL DEFAULT false, "payeeMismatchDetail" character varying, "receiptPhotoUnfetchable" boolean NOT NULL DEFAULT false, "senderMismatch" boolean NOT NULL DEFAULT false, "senderMismatchDetail" character varying, "escalationNotifiedAt" TIMESTAMP WITH TIME ZONE, "amount" numeric(10,2) NOT NULL, "status" character varying NOT NULL DEFAULT 'pending', "rejectReason" character varying, "confirmedBy" character varying, "confirmedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_42242bb7e01c7d075b35bd13fe0" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "payment_reference_claims" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "method" character varying NOT NULL, "receiptNumberNorm" character varying NOT NULL, "ownerId" character varying NOT NULL, "kind" character varying NOT NULL, "recordId" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e9fe019d56edf13de9e91ea1125" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "hall_pricing" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "resourceId" character varying NOT NULL, "dayPrice" numeric(10,2) NOT NULL, "nightPrice" numeric(10,2) NOT NULL, "winterDayPrice" numeric(10,2), "winterNightPrice" numeric(10,2), "springDayPrice" numeric(10,2), "springNightPrice" numeric(10,2), "summerDayPrice" numeric(10,2), "summerNightPrice" numeric(10,2), "autumnDayPrice" numeric(10,2), "autumnNightPrice" numeric(10,2), "thursdayPremiumPercent" numeric(5,2) NOT NULL DEFAULT '20', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_98bd05bf38adc23a6a85f229c47" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "refund_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "requestNumber" character varying NOT NULL, "userId" character varying NOT NULL, "vendorId" character varying NOT NULL, "vendorName" character varying, "kind" character varying NOT NULL, "orderId" character varying, "bookingId" character varying, "orderNumber" character varying, "bookingNumber" character varying, "amount" numeric(10,2) NOT NULL DEFAULT '0', "deliveryFeeIncluded" boolean NOT NULL DEFAULT false, "originalMethod" character varying, "originalReference" character varying, "rule" character varying NOT NULL, "ruleLabelAr" character varying, "reason" character varying, "status" character varying NOT NULL DEFAULT 'pending', "cashHold" boolean NOT NULL DEFAULT false, "proofImageUrl" text, "proofNote" character varying, "receiptNumber" character varying, "payoutMethod" character varying, "proofImageSha" character varying, "proofSubmittedAt" TIMESTAMP WITH TIME ZONE, "disputeTicketId" character varying, "disputeReason" character varying, "partialOfferId" character varying, "originalTotal" numeric(10,2), "reviewedBy" character varying, "reviewedAt" TIMESTAMP WITH TIME ZONE, "rejectReason" character varying, "settledAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_00c88ecd40a63abe92a3dc69897" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "viewing_hours" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "fromTime" character varying NOT NULL, "toTime" character varying NOT NULL, "slotMinutes" integer NOT NULL DEFAULT '60', "days" jsonb NOT NULL DEFAULT '[0,1,2,3,4,5,6]', "notes" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_0334376447375baafb53330fdf1" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "viewing_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "requestNumber" character varying NOT NULL, "userId" character varying NOT NULL, "vendorId" character varying NOT NULL, "resourceId" character varying, "date" date NOT NULL, "startTime" character varying NOT NULL, "endTime" character varying NOT NULL, "status" character varying NOT NULL DEFAULT 'pending', "notes" character varying, "purpose" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d5ed0ce7b3647d16556ecb9fd7f" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "service_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "requestNumber" character varying NOT NULL, "userId" character varying NOT NULL, "type" character varying NOT NULL, "area" character varying NOT NULL, "date" date NOT NULL, "timeHour" integer NOT NULL, "description" character varying, "pickup" character varying, "destination" character varying, "vendorId" character varying, "status" character varying NOT NULL DEFAULT 'open', "bookingId" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ee60bcd826b7e130bfbd97daf66" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "service_request_quotes" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "requestId" character varying NOT NULL, "vendorId" character varying NOT NULL, "productId" character varying NOT NULL, "price" numeric(10,2) NOT NULL, "note" character varying, "status" character varying NOT NULL DEFAULT 'open', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_319b10327206d8e1ccdb3d3d52d" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "partial_offers" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderId" character varying NOT NULL, "vendorId" character varying NOT NULL, "userId" character varying NOT NULL, "items" jsonb NOT NULL, "proposedRefund" numeric(10,2) NOT NULL, "status" character varying NOT NULL DEFAULT 'pending', "note" character varying, "decidedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_808b5abb8857236a5f88b9f4862" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "wallet_ledger" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "vendorId" character varying NOT NULL, "vendorName" character varying, "refundRequestId" character varying, "requestNumber" character varying, "orderId" character varying, "kind" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "balanceAfter" numeric(10,2) NOT NULL, "note" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d925214b1961738af45cc6959af" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "banners" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "title" character varying NOT NULL, "text" text NOT NULL, "color" character varying NOT NULL DEFAULT '#11603f', "active" boolean NOT NULL DEFAULT true, "sortOrder" integer NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e9b186b959296fcb940790d31c3" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "commission_statements" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "period" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "paidAmount" numeric(10,2) NOT NULL DEFAULT '0', "status" character varying NOT NULL DEFAULT 'pending', "escalatedAt" TIMESTAMP WITH TIME ZONE, "lastRemindedOn" character varying(10), "extendedUntil" character varying(10), "extendedById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "uq_commission_statement_vendor_period" UNIQUE ("vendorId", "period"), CONSTRAINT "PK_a13cdb260d1d99f86a712b49bef" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "settlements" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" character varying NOT NULL, "period" character varying NOT NULL, "sales" numeric(12,2) NOT NULL DEFAULT '0', "refundsAmt" numeric(12,2) NOT NULL DEFAULT '0', "net" numeric(12,2) NOT NULL DEFAULT '0', "status" character varying NOT NULL DEFAULT 'review', "createdBy" character varying, "paidDate" character varying, "paidBy" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_5f523ce152b84e818bff9467aab" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "platform_costs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "date" date NOT NULL, "label" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "categoryId" uuid, "receiptUrl" character varying, "createdById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_6ccfc78aeeb6b7b74b7fedffa0d" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "expense_categories" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying NOT NULL, "isDefault" boolean NOT NULL DEFAULT false, "createdById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_6bdb3db95dd955d3c701e935426" UNIQUE ("name"), CONSTRAINT "PK_d0ef31e189d9523461215b62775" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "recurring_orders" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" character varying NOT NULL, "vendorId" character varying NOT NULL, "name" character varying NOT NULL, "items" jsonb NOT NULL DEFAULT '[]', "dayOfWeek" integer NOT NULL, "timeOfDay" character varying NOT NULL, "addressId" uuid, "deliveryType" character varying NOT NULL DEFAULT 'delivery', "paymentMethod" character varying, "status" character varying NOT NULL DEFAULT 'active', "nextRunAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lastDraftAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_c82de106cca324d5434c8031454" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "recurring_expense_rules" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "categoryId" uuid NOT NULL, "label" character varying NOT NULL, "amount" numeric(10,2) NOT NULL, "dayOfMonth" integer NOT NULL, "isActive" boolean NOT NULL DEFAULT true, "createdById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ab9a0a6752024f77f8363d9ab8e" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "recurring_order_drafts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "recurringOrderId" character varying NOT NULL, "userId" character varying NOT NULL, "vendorId" character varying NOT NULL, "items" jsonb NOT NULL DEFAULT '[]', "subtotal" numeric(10,2) NOT NULL DEFAULT '0', "deliveryFee" numeric(10,2) NOT NULL DEFAULT '0', "total" numeric(10,2) NOT NULL DEFAULT '0', "status" character varying NOT NULL DEFAULT 'pending', "scheduledFor" TIMESTAMP WITH TIME ZONE NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "confirmedOrderId" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_871bdcde8380f3c64145e0d9f44" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "receivable_alerts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "receivableId" character varying NOT NULL, "level" character varying(10) NOT NULL, "kind" character varying(30) NOT NULL, "amount" numeric(12,2) NOT NULL, "dueDate" character varying(10), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_c05933122b3ccae18acaf6332d9" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "recurring_expense_generations" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ruleId" uuid NOT NULL, "month" character varying(7) NOT NULL, "costId" uuid NOT NULL, "generatedById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_4e1c2e87dfb23f80c30c6813353" UNIQUE ("ruleId", "month"), CONSTRAINT "PK_7a608175abf7eb04289a7e29cf8" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "recurring_reminder_alerts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ruleId" uuid NOT NULL, "level" character varying(10) NOT NULL, "dueMonth" character varying(7) NOT NULL, "categoryId" uuid, "label" character varying, "amount" numeric(12,2) NOT NULL, "dueDate" character varying(10), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_3ea7a82c1092cbf264a633f4968" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "budgets" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "categoryId" uuid NOT NULL, "month" character varying(7) NOT NULL, "amount" numeric(12,2) NOT NULL, "setById" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_9c8a51748f82387644b773da482" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "budget_alerts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "categoryId" uuid NOT NULL, "month" character varying(7) NOT NULL, "level" character varying(10) NOT NULL, "usedPercent" numeric(6,2), "planned" numeric(12,2) NOT NULL, "actual" numeric(12,2) NOT NULL, "isRead" boolean NOT NULL DEFAULT false, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d8d537f43c8f669b9768235b9a6" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "platform_backups" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "kind" character varying(10) NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'running', "nightlyDateCairo" date, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "finishedAt" TIMESTAMP WITH TIME ZONE, "createdBy" uuid, "fileName" character varying NOT NULL, "sizeBytes" bigint NOT NULL DEFAULT '0', "sha256" character varying(64), "formatVersion" integer NOT NULL DEFAULT '1', "appCommit" character varying NOT NULL, "tablesCount" integer NOT NULL DEFAULT '0', "rowsTotal" bigint NOT NULL DEFAULT '0', "manifest" jsonb, "error" character varying, "attemptNo" integer NOT NULL DEFAULT '1', "heartbeatAt" TIMESTAMP WITH TIME ZONE, "leaseToken" uuid, CONSTRAINT "PK_747ced859614d30b273da9c0653" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS "platform_backup_chunks" ("backupId" uuid NOT NULL, "seq" integer NOT NULL, "data" bytea NOT NULL, CONSTRAINT "PK_928b4faace3ea7a1fe89614f538" PRIMARY KEY ("backupId", "seq"));

-- C2. Baseline indexes, column-guarded: on a partial schema an index
-- whose columns do not exist yet is skipped (drift gate stays loud),
-- never an error that aborts the chain.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_users_scope_vendor" ON "users"  ("scopeVendorId") ', 'users', ARRAY['scopeVendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch2_users_custom_role" ON "users"  ("customRoleId") ', 'users', ARRAY['customRoleId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_97672ac88f789774dd47f7c8be" ON "users"  ("email") ', 'users', ARRAY['email']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_a000cca60bcf04454e72769949" ON "users"  ("phone") ', 'users', ARRAY['phone']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_otp_email_purpose_created" ON "otp_codes"  ("email", "purpose", "createdAt") ', 'otp_codes', ARRAY['email','purpose','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_otp_phone_purpose_created" ON "otp_codes"  ("phone", "purpose", "createdAt") ', 'otp_codes', ARRAY['phone','purpose','createdAt']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_420d9f679d41281f282f5bc7d0" ON "categories"  ("slug") ', 'categories', ARRAY['slug']),
      ('CREATE INDEX IF NOT EXISTS "IDX_uperf_vendors_cat_status_created" ON "vendors"  ("categoryId", "status", "createdAt") ', 'vendors', ARRAY['categoryId','status','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_uperf_vendors_status_created" ON "vendors"  ("status", "createdAt") ', 'vendors', ARRAY['status','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_7486b81eca8501f67dd662cc1b" ON "vendors"  ("categoryId") ', 'vendors', ARRAY['categoryId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_7935eb16e7e5ca257ceaccfa7e" ON "vendors"  ("ownerId") ', 'vendors', ARRAY['ownerId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_uperf_products_vendor_created" ON "products"  ("vendorId", "createdAt") ', 'products', ARRAY['vendorId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_uperf_products_created" ON "products"  ("createdAt") ', 'products', ARRAY['createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_products_category_available" ON "products"  ("categoryId", "isAvailable") ', 'products', ARRAY['categoryId','isAvailable']),
      ('CREATE INDEX IF NOT EXISTS "IDX_6b00af9e9c38a1673f594de74f" ON "products"  ("vendorId") ', 'products', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_95c93a584de49f0b0e13f75363" ON "addresses"  ("userId") ', 'addresses', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_orders_vendor_created" ON "orders"  ("vendorId", "createdAt") ', 'orders', ARRAY['vendorId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_orders_payment_status" ON "orders"  ("paymentStatus") ', 'orders', ARRAY['paymentStatus']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_orders_status" ON "orders"  ("status") ', 'orders', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_orders_created_at" ON "orders"  ("createdAt") ', 'orders', ARRAY['createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_151b79a83ba240b0cb31b2302d" ON "orders"  ("userId") ', 'orders', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_4fc5a9360e2b4e795f02344ae7" ON "orders"  ("vendorId") ', 'orders', ARRAY['vendorId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_orders_user_idempotency" ON "orders"  ("userId", "idempotencyKey") ', 'orders', ARRAY['userId','idempotencyKey']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_59b0c3b34ea0fa5562342f2414" ON "orders"  ("orderNumber") ', 'orders', ARRAY['orderNumber']),
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_order_items_product" ON "order_items"  ("productId") ', 'order_items', ARRAY['productId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_order_items_order" ON "order_items"  ("orderId") ', 'order_items', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_order_history_order_created" ON "order_status_history"  ("orderId", "createdAt") ', 'order_status_history', ARRAY['orderId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_462702ceff4e2c9de0f735a2f8" ON "order_messages"  ("orderId", "createdAt") ', 'order_messages', ARRAY['orderId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_084a3f77f5d1ac018557463f1d" ON "bookable_resources"  ("vendorId") ', 'bookable_resources', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch2_bookings_product" ON "bookings"  ("productId") ', 'bookings', ARRAY['productId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch2_bookings_resource" ON "bookings"  ("resourceId") ', 'bookings', ARRAY['resourceId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_bookings_vendor_created" ON "bookings"  ("vendorId", "createdAt") ', 'bookings', ARRAY['vendorId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_bookings_status" ON "bookings"  ("status") ', 'bookings', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_bookings_created_at" ON "bookings"  ("createdAt") ', 'bookings', ARRAY['createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_bookings_vendor" ON "bookings"  ("vendorId") ', 'bookings', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_38a69a58a323647f2e75eb994d" ON "bookings"  ("userId") ', 'bookings', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_bookings_field_double_booking" ON "bookings"  ("resourceId", "date", "startTime") WHERE "status" IN (''confirmed'',''awaiting_payment_confirmation'') AND "resourceType" = ''field''', 'bookings', ARRAY['resourceId','date','startTime','status','resourceType']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_48163ec11e5033b4011653e27c" ON "bookings"  ("bookingNumber") ', 'bookings', ARRAY['bookingNumber']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_couriers_status_availability" ON "couriers"  ("status", "availability") ', 'couriers', ARRAY['status','availability']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_couriers_company" ON "couriers"  ("companyId") ', 'couriers', ARRAY['companyId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_3b2f2653c69a586006e793bd0a" ON "couriers"  ("userId") ', 'couriers', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_delivery_companies_vendorId" ON "delivery_companies"  ("vendorId") ', 'delivery_companies', ARRAY['vendorId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_7ee2dc24b3cf0f2fdca30d645b" ON "delivery_companies"  ("name") ', 'delivery_companies', ARRAY['name']),
      ('CREATE INDEX IF NOT EXISTS "IDX_eda1445508dc7b722b52fd6bae" ON "delivery_company_rate_history"  ("validFrom") ', 'delivery_company_rate_history', ARRAY['validFrom']),
      ('CREATE INDEX IF NOT EXISTS "IDX_ce41dee247db93658f1eebf42b" ON "delivery_company_rate_history"  ("companyId") ', 'delivery_company_rate_history', ARRAY['companyId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_28d9873e9c3a1e2df401f969d5" ON "delivery_company_payments"  ("paidAt") ', 'delivery_company_payments', ARRAY['paidAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_76dc1cb6050f059482dfac4bee" ON "delivery_company_payments"  ("companyId") ', 'delivery_company_payments', ARRAY['companyId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_deliveries_status_created" ON "deliveries"  ("status", "createdAt") ', 'deliveries', ARRAY['status','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_deliveries_courier_created" ON "deliveries"  ("courierId", "createdAt") ', 'deliveries', ARRAY['courierId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_631c8b5cf63c0bb7667bf2bead" ON "deliveries"  ("courierId") ', 'deliveries', ARRAY['courierId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_f7433e3639e213f901e22cf864" ON "deliveries"  ("orderId") ', 'deliveries', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch2_subscriptions_plan" ON "subscriptions"  ("planId") ', 'subscriptions', ARRAY['planId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_subscriptions_status_ends" ON "subscriptions"  ("status", "endsAt") ', 'subscriptions', ARRAY['status','endsAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_8fe687f96deb8c073b5708bb45" ON "subscriptions"  ("vendorId") ', 'subscriptions', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_d302194cca1ea4c687b5432148" ON "subscription_payments"  ("paidAt") ', 'subscription_payments', ARRAY['paidAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_b71c34361d0308a49ceed66d63" ON "subscription_payments"  ("subscriptionId") ', 'subscription_payments', ARRAY['subscriptionId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_3a7e3575e5d448b2329eada9db" ON "subscription_payments"  ("vendorId") ', 'subscription_payments', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_95a6f0a76345b42a01c37cb148" ON "plan_price_history"  ("validFrom") ', 'plan_price_history', ARRAY['validFrom']),
      ('CREATE INDEX IF NOT EXISTS "IDX_3fcad464af45f7db044ff16cb7" ON "plan_price_history"  ("planId") ', 'plan_price_history', ARRAY['planId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_29b1ab05107787d8d4c7425923" ON "vendor_terms_history"  ("validFrom") ', 'vendor_terms_history', ARRAY['validFrom']),
      ('CREATE INDEX IF NOT EXISTS "IDX_e35b97a780f50851d2504ff365" ON "vendor_terms_history"  ("vendorId") ', 'vendor_terms_history', ARRAY['vendorId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_sub_receipts_live_method_ref" ON "subscription_payment_receipts"  ("method", "receiptNumberNorm") WHERE "status" IN (''pending'',''confirmed'') AND "receiptNumberNorm" IS NOT NULL', 'subscription_payment_receipts', ARRAY['method','receiptNumberNorm','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_bbd0ee6409920270e30e6c4b0e" ON "subscription_payment_receipts"  ("status") ', 'subscription_payment_receipts', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_6d3b246d142bbe177521dba283" ON "subscription_payment_receipts"  ("subscriptionId") ', 'subscription_payment_receipts', ARRAY['subscriptionId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_d300f9f6d9d93b3452fa35d1ba" ON "subscription_payment_receipts"  ("vendorId") ', 'subscription_payment_receipts', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch2_delivery_fees_zone" ON "delivery_fees"  ("zoneId") ', 'delivery_fees', ARRAY['zoneId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_0e879bee7a6e219052cc482fbf" ON "delivery_fees"  ("placeName") ', 'delivery_fees', ARRAY['placeName']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_bbdb2b7ca0d578156eb65aebe3" ON "delivery_fee_matrix"  ("originZoneId", "destinationZoneId") ', 'delivery_fee_matrix', ARRAY['originZoneId','destinationZoneId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_notifications_user_read_created" ON "notifications"  ("userId", "isRead", "createdAt") ', 'notifications', ARRAY['userId','isRead','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_692a909ee0fa9383e7859f9b40" ON "notifications"  ("userId") ', 'notifications', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_0008bdfd174e533a3f98bf9af1" ON "push_subscriptions"  ("endpoint") ', 'push_subscriptions', ARRAY['endpoint']),
      ('CREATE INDEX IF NOT EXISTS "IDX_4cc061875e9eecc311a94b3e43" ON "push_subscriptions"  ("userId") ', 'push_subscriptions', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_favorites_target" ON "favorites"  ("targetType", "targetId") ', 'favorites', ARRAY['targetType','targetId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_e747534006c6e3c2f09939da60" ON "favorites"  ("userId") ', 'favorites', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_0fee0d2ed431ff97cf4253b388" ON "favorites"  ("userId", "targetType", "targetId") ', 'favorites', ARRAY['userId','targetType','targetId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_3f95f6972f53fc1854eb6af0db" ON "stock_watchers"  ("productId") ', 'stock_watchers', ARRAY['productId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_6fcb93b4c8e6bdd09604b91ba5" ON "stock_watchers"  ("userId", "productId") ', 'stock_watchers', ARRAY['userId','productId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_648e3f5447f725579d7d4ffdfb" ON "roles"  ("name") ', 'roles', ARRAY['name']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_audit_resource" ON "audit_log"  ("resourceType", "resourceId") ', 'audit_log', ARRAY['resourceType','resourceId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_audit_actor_created" ON "audit_log"  ("actorId", "createdAt") ', 'audit_log', ARRAY['actorId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_audit_log_created_at" ON "audit_log"  ("createdAt") ', 'audit_log', ARRAY['createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_951e6339a77994dfbad976b35c" ON "audit_log"  ("action") ', 'audit_log', ARRAY['action']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_e53f3c7882ebd6e79931e0fa95" ON "app_config"  ("key") ', 'app_config', ARRAY['key']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_7af3510a3699a07d4c2c528b84" ON "reviews"  ("userId", "vendorId") ', 'reviews', ARRAY['userId','vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_reviews_order" ON "reviews"  ("orderId") ', 'reviews', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_reviews_courier" ON "reviews"  ("courierId") ', 'reviews', ARRAY['courierId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_12a0f887b44bb8a6107c02dbb0" ON "reviews"  ("vendorId") ', 'reviews', ARRAY['vendorId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_7fe6c87c3862f9f6ce49fe2cde" ON "vendor_verifications"  ("vendorId") ', 'vendor_verifications', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_verif_docs_vendor" ON "verification_documents"  ("vendorId") ', 'verification_documents', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_vendor_violations_vendor_created" ON "vendor_violations"  ("vendorId", "createdAt") ', 'vendor_violations', ARRAY['vendorId','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_tickets_booking" ON "support_tickets"  ("bookingId") ', 'support_tickets', ARRAY['bookingId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_tickets_order" ON "support_tickets"  ("orderId") ', 'support_tickets', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_tickets_assignee_status" ON "support_tickets"  ("assigneeId", "status") ', 'support_tickets', ARRAY['assigneeId','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_tickets_status_created" ON "support_tickets"  ("status", "createdAt") ', 'support_tickets', ARRAY['status','createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_ea7348121f2348f83567bcb069" ON "support_tickets"  ("createdById") ', 'support_tickets', ARRAY['createdById']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_6e4c71fa5e96520463e92aa02d" ON "support_tickets"  ("ticketNumber") ', 'support_tickets', ARRAY['ticketNumber']),
      ('CREATE INDEX IF NOT EXISTS "IDX_6983c82029e4e2097d6cd5d5bf" ON "ticket_replies"  ("ticketId") ', 'ticket_replies', ARRAY['ticketId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_8083e32086d74c965dd0f96288" ON "ticket_internal_notes"  ("ticketId") ', 'ticket_internal_notes', ARRAY['ticketId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_397d37213b6e13396afa324a5c" ON "vendor_team_members"  ("userId") ', 'vendor_team_members', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_5af1f8f6e8619aeef17290c4ab" ON "vendor_team_members"  ("vendorId", "userId") ', 'vendor_team_members', ARRAY['vendorId','userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_vendor_team_invitations_invitee_status" ON "vendor_team_invitations"  ("inviteeUserId", "status") ', 'vendor_team_invitations', ARRAY['inviteeUserId','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_vendor_team_invitations_vendor_invitee_status" ON "vendor_team_invitations"  ("vendorId", "inviteeUserId", "status") ', 'vendor_team_invitations', ARRAY['vendorId','inviteeUserId','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_company_tasks_status_due" ON "company_tasks"  ("status", "dueDate") ', 'company_tasks', ARRAY['status','dueDate']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_company_tasks_assignee_status" ON "company_tasks"  ("assigneeId", "status") ', 'company_tasks', ARRAY['assigneeId','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_cb19eb4cc7d6130508bc87adfb" ON "user_reports"  ("createdAt") ', 'user_reports', ARRAY['createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_8125df8c258a7c3eec04880324" ON "user_reports"  ("status") ', 'user_reports', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_daad3a1c53b7f39c2b38137ad1" ON "news_items"  ("createdAt") ', 'news_items', ARRAY['createdAt']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_72c2b34f3d1ff08451a7b177a7" ON "ad_campaigns"  ("idempotencyKey") ', 'ad_campaigns', ARRAY['idempotencyKey']),
      ('CREATE INDEX IF NOT EXISTS "IDX_d1290f618a0c2f70e6f8c19394" ON "ad_campaigns"  ("vendorId") ', 'ad_campaigns', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_ad_payments_paid_at" ON "ad_payments"  ("paidAt") ', 'ad_payments', ARRAY['paidAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_d9267da3f5440f3b203a00fabd" ON "ad_payments"  ("vendorId") ', 'ad_payments', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_bc8068f03ed084c494f074f3e6" ON "ad_payments"  ("adId") ', 'ad_payments', ARRAY['adId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_578c47011bf3bc8f5944f1637c" ON "departments"  ("nameAr") ', 'departments', ARRAY['nameAr']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_employees_manager" ON "employees"  ("managerId") ', 'employees', ARRAY['managerId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_employees_department" ON "employees"  ("departmentId") ', 'employees', ARRAY['departmentId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_737991e10350d9626f592894ce" ON "employees"  ("userId") ', 'employees', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_505e04c476ef50c39cd799605c" ON "employee_activity"  ("employeeId") ', 'employee_activity', ARRAY['employeeId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_3f047657ba64d79543e6b6b107" ON "employee_commission_rates"  ("employeeId") ', 'employee_commission_rates', ARRAY['employeeId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_7e8d072690f6ecaebb0acbb184" ON "employee_commission_payments"  ("employeeId") ', 'employee_commission_payments', ARRAY['employeeId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch2_payment_confirmations_order" ON "payment_confirmations"  ("orderId") ', 'payment_confirmations', ARRAY['orderId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_bba607f2420a8ede9a95788f63" ON "payment_confirmations"  ("kind", "idempotencyKey") ', 'payment_confirmations', ARRAY['kind','idempotencyKey']),
      ('CREATE INDEX IF NOT EXISTS "IDX_898d2e20ec2d92d7eda95bebf6" ON "jobs"  ("specialization") ', 'jobs', ARRAY['specialization']),
      ('CREATE INDEX IF NOT EXISTS "IDX_e93723a5b8e30f09a7cc21b6f8" ON "jobs"  ("vendorId") ', 'jobs', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_coupons_vendorId" ON "coupons"  ("vendorId") ', 'coupons', ARRAY['vendorId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_coupons_code_unique" ON "coupons"  ("code") ', 'coupons', ARRAY['code']),
      ('CREATE INDEX IF NOT EXISTS "IDX_f5d132e5bfd7d396afb6458e71" ON "job_applications"  ("userId") ', 'job_applications', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_01cc283c93f98c34d2a450e172" ON "job_applications"  ("jobId", "userId") ', 'job_applications', ARRAY['jobId','userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_seeker_user" ON "seeker_profiles"  ("userId") ', 'seeker_profiles', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_1e4771f032272d909f27871590" ON "seeker_profiles"  ("specialization") ', 'seeker_profiles', ARRAY['specialization']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_receipts_confirmed_at" ON "payment_receipts"  ("confirmedAt") ', 'payment_receipts', ARRAY['confirmedAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_receipts_booking" ON "payment_receipts"  ("bookingId") ', 'payment_receipts', ARRAY['bookingId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_perf_receipts_order" ON "payment_receipts"  ("orderId") ', 'payment_receipts', ARRAY['orderId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_photo_hash" ON "payment_receipts"  ("receiptPhotoHash") WHERE "status" IN (''pending'',''confirmed'') AND "receiptPhotoHash" IS NOT NULL', 'payment_receipts', ARRAY['receiptPhotoHash','status']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_receipts_live_method_ref" ON "payment_receipts"  ("method", "receiptNumberNorm") WHERE "status" IN (''pending'',''confirmed'') AND "receiptNumberNorm" IS NOT NULL', 'payment_receipts', ARRAY['method','receiptNumberNorm','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_793a0266cfa62e062168499f69" ON "payment_receipts"  ("status") ', 'payment_receipts', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_09447ed8b8a95a9b4d45f4d812" ON "payment_receipts"  ("userId") ', 'payment_receipts', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_9859e54fd1054a41a5f7c9dd76" ON "payment_receipts"  ("vendorId") ', 'payment_receipts', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_d4be59ff990617b2e1d4ddc2ae" ON "payment_reference_claims"  ("ownerId") ', 'payment_reference_claims', ARRAY['ownerId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_payment_reference_claims_method_norm" ON "payment_reference_claims"  ("method", "receiptNumberNorm") ', 'payment_reference_claims', ARRAY['method','receiptNumberNorm']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_746f9705d90a3862a2df1a8822" ON "hall_pricing"  ("resourceId") ', 'hall_pricing', ARRAY['resourceId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_c00ef94536f65f30e7f00ebd8a" ON "refund_requests"  ("bookingId") ', 'refund_requests', ARRAY['bookingId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_218ce7add0d52d2abf16e813a8" ON "refund_requests"  ("orderId") ', 'refund_requests', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_d230e5f0bf833679b68a8ffe13" ON "refund_requests"  ("status") ', 'refund_requests', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_6040a2f14c059e83401b30db03" ON "refund_requests"  ("vendorId") ', 'refund_requests', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_56dc6f92a8fdedaf0d951e20a5" ON "refund_requests"  ("userId") ', 'refund_requests', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_a9da3657ce3779cf805d1e523d" ON "viewing_hours"  ("vendorId") ', 'viewing_hours', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_7f87ea74408f19b1efde5b0d58" ON "viewing_requests"  ("vendorId") ', 'viewing_requests', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_c524d157433605bf0aa1a71cfe" ON "viewing_requests"  ("userId") ', 'viewing_requests', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_241d1d65b7b318ce1a535bd9f7" ON "viewing_requests"  ("vendorId", "date", "startTime") WHERE "status" IN (''pending'',''confirmed'')', 'viewing_requests', ARRAY['vendorId','date','startTime','status']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_77b2f1f6e1312e0186fd72942f" ON "viewing_requests"  ("requestNumber") ', 'viewing_requests', ARRAY['requestNumber']),
      ('CREATE INDEX IF NOT EXISTS "IDX_80d4e9cce72ad92b06085b69b5" ON "service_requests"  ("status") ', 'service_requests', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_f76134d25117b7a39c681b090d" ON "service_requests"  ("type") ', 'service_requests', ARRAY['type']),
      ('CREATE INDEX IF NOT EXISTS "IDX_993eaa2875a66ebafedf054688" ON "service_requests"  ("userId") ', 'service_requests', ARRAY['userId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_7c1208ab46c2a7733ee474ede8" ON "service_requests"  ("requestNumber") ', 'service_requests', ARRAY['requestNumber']),
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_service_requests_vendor" ON "service_requests"  ("vendorId") ', 'service_requests', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_29f703619c1faa462eb9941974" ON "service_request_quotes"  ("requestId", "vendorId", "status") ', 'service_request_quotes', ARRAY['requestId','vendorId','status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_20c49c16f6b3d5ac97f9d0fe2d" ON "service_request_quotes"  ("vendorId") ', 'service_request_quotes', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_93c184c88f0b73f7990e919d3b" ON "service_request_quotes"  ("requestId") ', 'service_request_quotes', ARRAY['requestId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_536cfe4bad96fabf2366dbfc17" ON "partial_offers"  ("status") ', 'partial_offers', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_704fe602e41d4356f7ea51e3fb" ON "partial_offers"  ("vendorId") ', 'partial_offers', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_4185f3683c16491c8e9eda1adb" ON "partial_offers"  ("orderId") ', 'partial_offers', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_75d800c5223bbea81955509e7d" ON "wallet_ledger"  ("orderId") ', 'wallet_ledger', ARRAY['orderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_43362e723d76d8a16d8d46fc62" ON "wallet_ledger"  ("refundRequestId") ', 'wallet_ledger', ARRAY['refundRequestId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_c4263ef3090a1ce63673ea11db" ON "wallet_ledger"  ("vendorId") ', 'wallet_ledger', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_84b421051e1bbd7f4263542b9f" ON "wallet_ledger"  ("userId") ', 'wallet_ledger', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "idx_commission_statements_vendor" ON "commission_statements"  ("vendorId") ', 'commission_statements', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_settlements_created" ON "settlements"  ("createdAt") ', 'settlements', ARRAY['createdAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_arch_settlements_vendor_period" ON "settlements"  ("vendorId", "period") ', 'settlements', ARRAY['vendorId','period']),
      ('CREATE INDEX IF NOT EXISTS "IDX_9cbd89d4b8f4eb3b5d382702e6" ON "platform_costs"  ("date") ', 'platform_costs', ARRAY['date']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_nextRunAt" ON "recurring_orders"  ("nextRunAt") ', 'recurring_orders', ARRAY['nextRunAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_status" ON "recurring_orders"  ("status") ', 'recurring_orders', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_vendorId" ON "recurring_orders"  ("vendorId") ', 'recurring_orders', ARRAY['vendorId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_userId" ON "recurring_orders"  ("userId") ', 'recurring_orders', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_87916201201cfd7323316cb44b" ON "recurring_expense_rules"  ("isActive") ', 'recurring_expense_rules', ARRAY['isActive']),
      ('CREATE INDEX IF NOT EXISTS "IDX_1dc08cb01e1cdaa8961851a54e" ON "recurring_expense_rules"  ("categoryId") ', 'recurring_expense_rules', ARRAY['categoryId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_expires" ON "recurring_order_drafts"  ("expiresAt") ', 'recurring_order_drafts', ARRAY['expiresAt']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_status" ON "recurring_order_drafts"  ("status") ', 'recurring_order_drafts', ARRAY['status']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_user" ON "recurring_order_drafts"  ("userId") ', 'recurring_order_drafts', ARRAY['userId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_order" ON "recurring_order_drafts"  ("recurringOrderId") ', 'recurring_order_drafts', ARRAY['recurringOrderId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_drafts_vendor" ON "recurring_order_drafts"  ("vendorId") ', 'recurring_order_drafts', ARRAY['vendorId']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_36ef3e32825d3b942f42cd9094" ON "receivable_alerts"  ("receivableId", "level") ', 'receivable_alerts', ARRAY['receivableId','level']),
      ('CREATE INDEX IF NOT EXISTS "IDX_dbh_generations_cost" ON "recurring_expense_generations"  ("costId") ', 'recurring_expense_generations', ARRAY['costId']),
      ('CREATE INDEX IF NOT EXISTS "IDX_6a2a624d19d5c2e07f67939954" ON "recurring_reminder_alerts"  ("dueMonth") ', 'recurring_reminder_alerts', ARRAY['dueMonth']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_2aa7e5650cc218f2158cd50cf9" ON "recurring_reminder_alerts"  ("ruleId", "level", "dueMonth") ', 'recurring_reminder_alerts', ARRAY['ruleId','level','dueMonth']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_f9af92010598b9771356b16fd9" ON "budgets"  ("categoryId", "month") ', 'budgets', ARRAY['categoryId','month']),
      ('CREATE INDEX IF NOT EXISTS "IDX_428f3979573645db935283aca9" ON "budget_alerts"  ("month") ', 'budget_alerts', ARRAY['month']),
      ('CREATE UNIQUE INDEX IF NOT EXISTS "IDX_7eaeedff967386f7047d5387ea" ON "budget_alerts"  ("categoryId", "month", "level") ', 'budget_alerts', ARRAY['categoryId','month','level']),
      ('CREATE INDEX IF NOT EXISTS "IDX_platform_backups_kind_nightly" ON "platform_backups"  ("kind", "nightlyDateCairo") ', 'platform_backups', ARRAY['kind','nightlyDateCairo']),
      ('CREATE INDEX IF NOT EXISTS "IDX_platform_backups_status_created" ON "platform_backups"  ("status", "createdAt") ', 'platform_backups', ARRAY['status','createdAt'])
    ) AS t(ddl, tbl, cols)
  LOOP
    IF (SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = r.tbl
           AND column_name = ANY (r.cols)) = array_length(r.cols, 1) THEN
      EXECUTE r.ddl;
    END IF;
  END LOOP;
END $$;

-- B1. Drop synchronize-era auto-named duplicates of the now-named
-- indexes (production-shaped tables only; on fresh tables the auto
-- names never existed). Guarded: the named replacement must exist.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('IDX_52e5bad5bf9e823a9a5d0592db', 'idx_commission_statements_vendor'),
      ('IDX_797bcd8424aa8212a8d8fbc928', 'IDX_vendor_team_invitations_invitee_status'),
      ('IDX_4c056626757da1a0fa4f030c71', 'IDX_vendor_team_invitations_vendor_invitee_status'),
      ('IDX_435bb282177f885a1b35ffb345', 'IDX_recurring_orders_nextRunAt'),
      ('IDX_df6209705fb0f96b90d3653825', 'IDX_recurring_orders_status'),
      ('IDX_db24550d9c0cb1585c95cd87f4', 'IDX_recurring_orders_vendorId'),
      ('IDX_2d316b8079f2012b7a2c337b2a', 'IDX_recurring_orders_userId'),
      ('IDX_3c20160187cd51c5f02db9cf33', 'IDX_recurring_drafts_expires'),
      ('IDX_9929436c9ad39267a2bc9dedbe', 'IDX_recurring_drafts_status'),
      ('IDX_41f93a2b8c14b39051f86bf3f2', 'IDX_recurring_drafts_user'),
      ('IDX_8b069e9c96d13c279803d512ee', 'IDX_recurring_drafts_order'),
      ('IDX_06a45b35c4128269a2c025b1f4', 'IDX_platform_backups_status_created'),
      ('IDX_a36a93b8d4c14573dbcd48b154', 'IDX_platform_backups_kind_nightly'),
      ('IDX_57b4a5ebc79d481e334743e980', 'IDX_bookings_field_double_booking'),
      ('IDX_4735c8dbeb58f57f2331a2011e', 'IDX_bookings_field_double_booking'),
      ('IDX_609ef1ddb65e9e1f55d2001cb2', 'IDX_delivery_companies_vendorId')
    ) AS t(auto_idx, named_idx)
  LOOP
    IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = r.named_idx)
       AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = r.auto_idx) THEN
      EXECUTE format('DROP INDEX public.%I', r.auto_idx);
      RAISE NOTICE 'fresh-schema-convergence: dropped auto duplicate % (named % kept)', r.auto_idx, r.named_idx;
    END IF;
  END LOOP;
END $$;

-- B2. Commission unique: named CONSTRAINT is authoritative. Convert
-- the synchronize-era auto unique index in place (USING INDEX) when
-- present; create the constraint when neither exists (duplicate rows
-- then fail loudly — resolve by hand, re-run); drop the auto index
-- when both somehow exist.
DO $$
BEGIN
  IF to_regclass('public.commission_statements') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema='public' AND table_name='commission_statements'
                       AND column_name IN ('vendorId','period')
                     HAVING count(*) = 2) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conname = 'uq_commission_statement_vendor_period'
                AND conrelid = 'public.commission_statements'::regclass) THEN
    DROP INDEX IF EXISTS public."IDX_a45ae839050b7f6762ee78e009";
  ELSIF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public'
                  AND indexname = 'IDX_a45ae839050b7f6762ee78e009') THEN
    ALTER TABLE public.commission_statements
      ADD CONSTRAINT uq_commission_statement_vendor_period
      UNIQUE USING INDEX "IDX_a45ae839050b7f6762ee78e009";
  ELSE
    ALTER TABLE public.commission_statements
      ADD CONSTRAINT uq_commission_statement_vendor_period UNIQUE ("vendorId", period);
  END IF;
END $$;

-- B3. coupons_type_check is authoritative (declared on the entity):
-- add it where synchronize never created it, then validate. Violating
-- legacy rows leave it NOT VALID with a WARNING (new writes are still
-- enforced) instead of aborting the chain or weakening the check.
DO $$
BEGIN
  IF to_regclass('public.coupons') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema='public' AND table_name='coupons'
                       AND column_name = 'type') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'coupons_type_check'
                    AND conrelid = 'public.coupons'::regclass) THEN
    ALTER TABLE public.coupons
      ADD CONSTRAINT coupons_type_check CHECK ("type" IN ('pct', 'fixed')) NOT VALID;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conname = 'coupons_type_check'
                AND conrelid = 'public.coupons'::regclass
                AND NOT convalidated) THEN
    BEGIN
      ALTER TABLE public.coupons VALIDATE CONSTRAINT coupons_type_check;
    EXCEPTION WHEN check_violation THEN
      RAISE WARNING 'coupons_type_check left NOT VALID: existing coupons rows violate type IN (pct, fixed); fix them and VALIDATE manually';
    END;
  END IF;
END $$;

-- A2. PK constraint names + id defaults of the SQL-created tables,
-- aligned to entity metadata (drift does not compare these, but
-- "constraint/index naming" convergence should be exact, not close).
DO $$
DECLARE r record; cur text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('coupons', 'PK_d7ea8864a0150183770f3e9a8cb'),
      ('commission_statements', 'PK_a13cdb260d1d99f86a712b49bef'),
      ('vendor_team_invitations', 'PK_346421c35f030007fc04f4d5c8e'),
      ('recurring_orders', 'PK_c82de106cca324d5434c8031454'),
      ('recurring_order_drafts', 'PK_871bdcde8380f3c64145e0d9f44'),
      ('platform_backups', 'PK_747ced859614d30b273da9c0653'),
      ('platform_backup_chunks', 'PK_928b4faace3ea7a1fe89614f538')
    ) AS t(tbl, pk)
  LOOP
    SELECT conname INTO cur FROM pg_constraint
     WHERE conrelid = to_regclass('public.' || r.tbl) AND contype = 'p';
    IF cur IS NOT NULL AND cur <> r.pk
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = r.pk) THEN
      EXECUTE format('ALTER TABLE public.%I RENAME CONSTRAINT %I TO %I', r.tbl, cur, r.pk);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name=r.tbl AND column_name='id') THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN id SET DEFAULT uuid_generate_v4()', r.tbl);
    END IF;
  END LOOP;
  -- Numeric defaults: SQL files wrote DEFAULT 0, entity metadata
  -- DEFAULT '0' — semantically equal, aligned anyway for exactness.
  FOR r IN
    SELECT * FROM (VALUES
      ('commission_statements', 'paidAmount'),
      ('recurring_order_drafts', 'subtotal'),
      ('recurring_order_drafts', 'deliveryFee'),
      ('recurring_order_drafts', 'total'),
      ('platform_backups', 'sizeBytes'),
      ('platform_backups', 'rowsTotal')
    ) AS t(tbl, col)
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name=r.tbl AND column_name=r.col) THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I SET DEFAULT %L', r.tbl, r.col, '0');
    END IF;
  END LOOP;
END $$;

-- C3. Baseline FKs (the 5 relation FKs in entity metadata), guarded
-- on constraint absence + both columns existing with matching types
-- (partial fixture schemas skip instead of erroring on type mismatch).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('ALTER TABLE "vendors" ADD CONSTRAINT "FK_7935eb16e7e5ca257ceaccfa7e3" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION', 'vendors', 'ownerId', 'users', 'id', 'FK_7935eb16e7e5ca257ceaccfa7e3'),
      ('ALTER TABLE "products" ADD CONSTRAINT "FK_6b00af9e9c38a1673f594de74f4" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE NO ACTION ON UPDATE NO ACTION', 'products', 'vendorId', 'vendors', 'id', 'FK_6b00af9e9c38a1673f594de74f4'),
      ('ALTER TABLE "addresses" ADD CONSTRAINT "FK_95c93a584de49f0b0e13f753630" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION', 'addresses', 'userId', 'users', 'id', 'FK_95c93a584de49f0b0e13f753630'),
      ('ALTER TABLE "order_items" ADD CONSTRAINT "FK_f1d359a55923bb45b057fbdab0d" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE NO ACTION ON UPDATE NO ACTION', 'order_items', 'orderId', 'orders', 'id', 'FK_f1d359a55923bb45b057fbdab0d'),
      ('ALTER TABLE "order_status_history" ADD CONSTRAINT "FK_689db3835e5550e68d26ca32676" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE NO ACTION ON UPDATE NO ACTION', 'order_status_history', 'orderId', 'orders', 'id', 'FK_689db3835e5550e68d26ca32676')
    ) AS t(ddl, tbl, col, rtbl, rcol, con)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = r.con)
       AND EXISTS (SELECT 1 FROM information_schema.columns a
                    JOIN information_schema.columns b
                      ON b.table_schema='public' AND b.table_name=r.rtbl AND b.column_name=r.rcol
                    WHERE a.table_schema='public' AND a.table_name=r.tbl
                      AND a.column_name=r.col AND a.udt_name = b.udt_name) THEN
      EXECUTE r.ddl;
    END IF;
  END LOOP;
END $$;

-- E. SQL-owned guards whose files ran BEFORE the baseline tables
-- existed on a fresh DB (guarded no-ops there): the two conditional
-- unique indexes (entity stays non-unique on purpose so synchronize
-- can never fail boot over legacy duplicates — same conditional
-- logic as r3fix-settlement-unique.sql / ultimate-db-courier-unique.sql:
-- duplicates warn and skip, never delete) and the quantity-type
-- checks from phasea-product-quantity-type.sql.
DO $$
DECLARE dup_groups int; r record;
BEGIN
  IF to_regclass('public.settlements') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema='public' AND table_name='settlements'
                    AND column_name IN ('vendorId','period') HAVING count(*) = 2)
     AND NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public'
                       AND indexname='UQ_settlements_vendor_period') THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT 1 FROM public.settlements GROUP BY "vendorId", period HAVING count(*) > 1) d;
    IF dup_groups > 0 THEN
      RAISE WARNING 'fresh-schema-convergence: % duplicate vendor+period settlement group(s) — UQ_settlements_vendor_period NOT created, no rows deleted', dup_groups;
    ELSE
      CREATE UNIQUE INDEX "UQ_settlements_vendor_period" ON public.settlements ("vendorId", period);
    END IF;
  END IF;
  IF to_regclass('public.couriers') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema='public' AND table_name='couriers'
                    AND column_name='userId')
     AND NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public'
                       AND indexname='UQ_couriers_user_id') THEN
    SELECT count(*) INTO dup_groups FROM (
      SELECT 1 FROM public.couriers GROUP BY "userId" HAVING count(*) > 1) d;
    IF dup_groups > 0 THEN
      RAISE WARNING 'fresh-schema-convergence: % duplicate userId courier group(s) — UQ_couriers_user_id NOT created, no rows deleted', dup_groups;
    ELSE
      CREATE UNIQUE INDEX "UQ_couriers_user_id" ON public.couriers ("userId");
    END IF;
  END IF;
  FOR r IN
    SELECT * FROM (VALUES
      ('products', 'products_quantity_type_check'),
      ('order_items', 'order_items_quantity_type_check')
    ) AS t(tbl, con)
  LOOP
    IF to_regclass('public.' || r.tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema='public' AND table_name=r.tbl
                      AND column_name='quantityType')
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = r.con
                         AND conrelid = to_regclass('public.' || r.tbl)) THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK ("quantityType" IN (''limited'', ''open'')) NOT VALID', r.tbl, r.con);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = r.con
                 AND conrelid = to_regclass('public.' || r.tbl)
                 AND NOT convalidated) THEN
      BEGIN
        EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', r.tbl, r.con);
      EXCEPTION WHEN check_violation THEN
        RAISE WARNING '% left NOT VALID: existing rows violate quantityType domain; fix and VALIDATE manually', r.con;
      END;
    END IF;
  END LOOP;
END $$;

-- D. RLS on every entity table (same file as creation, AGENTS.md),
-- no FORCE, no policies — plus the explicit deny posture for the
-- sensitive tables, re-asserted in case this file baseline-created
-- them after final-prod-gate-rls.sql already ran.
DO $$
DECLARE t text; roles text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
'users','otp_codes','categories','vendors','products','addresses','orders','order_items','order_status_history','order_messages','bookable_resources','bookings','couriers','delivery_companies','delivery_company_rate_history','delivery_company_payments','deliveries','subscription_plans','subscriptions','subscription_payments','plan_price_history','vendor_terms_history','subscription_payment_receipts','delivery_fees','delivery_fee_matrix','notifications','push_subscriptions','favorites','stock_watchers','roles','audit_log','app_config','reviews','vendor_verifications','verification_documents','vendor_violations','support_tickets','ticket_replies','ticket_internal_notes','vendor_team_members','vendor_team_invitations','company_tasks','user_reports','news_items','ad_campaigns','ad_payments','departments','employees','employee_activity','employee_commission_rates','employee_commission_payments','payment_confirmations','jobs','coupons','job_applications','seeker_profiles','payment_receipts','payment_reference_claims','hall_pricing','refund_requests','viewing_hours','viewing_requests','service_requests','service_request_quotes','partial_offers','wallet_ledger','banners','commission_statements','settlements','platform_costs','expense_categories','recurring_orders','recurring_expense_rules','recurring_order_drafts','receivable_alerts','recurring_expense_generations','recurring_reminder_alerts','budgets','budget_alerts','platform_backups','platform_backup_chunks'
]
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
  SELECT string_agg(quote_ident(rolname), ', ') INTO roles
    FROM pg_roles WHERE rolname IN ('anon', 'authenticated');
  FOREACH t IN ARRAY ARRAY['coupons', 'platform_backups', 'platform_backup_chunks']
  LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    IF roles IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', t, roles);
      EXECUTE format('DROP POLICY IF EXISTS deny_anon_authenticated ON public.%I', t);
      EXECUTE format('CREATE POLICY deny_anon_authenticated ON public.%I FOR ALL TO %s USING (false) WITH CHECK (false)', t, roles);
    END IF;
  END LOOP;
END $$;
