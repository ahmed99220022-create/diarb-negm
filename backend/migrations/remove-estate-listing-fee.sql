-- Backstop: remove the estate-listing-fee mechanism (Ahmed 2026-12-09
-- «شيلها من الكود»). The per-ad real-estate publishing fee is gone:
-- estate listings publish free under the vendor's subscription/
-- commission model. Removes the Ad column + its receipt columns and
-- the two AppConfig keys (the fee amount + the owner payee details
-- used ONLY by the removed payee route).
-- D-05 package fees (150/500) and the sponsored-campaign system are
-- untouched — their columns (price, paidAmount, receiptNumber,
-- paymentMethod, paymentStatus) stay.
ALTER TABLE ad_campaigns DROP COLUMN IF EXISTS "listingFee";
ALTER TABLE ad_campaigns DROP COLUMN IF EXISTS "receiptMethod";
ALTER TABLE ad_campaigns DROP COLUMN IF EXISTS "receiptAmount";
ALTER TABLE ad_campaigns DROP COLUMN IF EXISTS "receiptStatus";
ALTER TABLE ad_campaigns DROP COLUMN IF EXISTS "receiptSubmittedAt";
ALTER TABLE ad_campaigns DROP COLUMN IF EXISTS "receiptConfirmedAt";
DELETE FROM app_config WHERE key IN ('estate_listing_fee', 'owner_payee_details');
