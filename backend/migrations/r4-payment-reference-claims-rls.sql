-- R4-D409: RLS for the new payment_reference_claims table (cross-type
-- payment-reference claims — see src/payment-reference.ts).
-- ENABLE ROW LEVEL SECURITY, no policies, no FORCE — the same posture
-- as r4-delivery-fee-matrix-rls.sql. Record/backstop only: the backend
-- enforces RLS itself at boot for every entity table (src/rls.ts),
-- because nothing runs the migration chain in the deploy path. The
-- table itself is created by TypeORM synchronize on first boot; run
-- this AFTER that boot on a synchronize-off deploy (IF EXISTS is a
-- silent no-op before that).
ALTER TABLE IF EXISTS payment_reference_claims ENABLE ROW LEVEL SECURITY;
