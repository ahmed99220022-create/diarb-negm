-- Representative staging scale (local throwaway only): ~600 approved
-- vendors cloned from seed rows, 10 products + 20 paid orders each,
-- 2000 customers. Idempotent-ish: guarded by marker name prefix.
-- SAFETY (coverage-infra P1-3): refuses unless BOTH (a) the database
-- name looks like a throwaway (contains perf/staging/test/ci/scale/
-- throwaway) AND (b) the operator explicitly opted in for this
-- session:  psql ... -c "SET diarb.allow_scale_seed='I_UNDERSTAND'" -f scale-seed.sql
-- (or PGOPTIONS="-c diarb.allow_scale_seed=I_UNDERSTAND"). Also
-- refuses a database that already carries real-looking volume
-- (>500 non-marker paid orders or >10000 users). One transaction:
-- any failure rolls the whole fixture back.
BEGIN;
DO $$
BEGIN
  IF current_database() !~* '(perf|staging|test|ci|scale|throwaway)' THEN
    RAISE EXCEPTION 'scale-seed refused: database % does not look like a throwaway (perf/staging/test/ci/scale/throwaway)', current_database();
  END IF;
  IF coalesce(current_setting('diarb.allow_scale_seed', true), '') <> 'I_UNDERSTAND' THEN
    RAISE EXCEPTION 'scale-seed refused: set diarb.allow_scale_seed=I_UNDERSTAND for this session first (deliberate opt-in)';
  END IF;
  IF (SELECT count(*) FROM orders WHERE "paymentStatus"='paid' AND "orderNumber" NOT LIKE 'PERF-%') > 500 THEN
    RAISE EXCEPTION 'scale-seed refused: >500 non-marker paid orders — this looks like a real database';
  END IF;
  IF (SELECT count(*) FROM users) > 10000 THEN
    RAISE EXCEPTION 'scale-seed refused: >10000 users — this looks like a real database';
  END IF;
END $$;
INSERT INTO vendors ("ownerId","nameAr","categoryId",status,city,area,phone,"commissionPercent","revenueModel","createdAt","updatedAt")
SELECT v."ownerId", 'نشاط قياس '||g||'-'||v."nameAr", v."categoryId",'approved',v.city,v.area,v.phone,10,'commission',
       now() - (g||' days')::interval, now()
FROM vendors v CROSS JOIN generate_series(1,11) g
WHERE v.status='approved' AND v."nameAr" NOT LIKE 'نشاط قياس%'
  AND NOT EXISTS (SELECT 1 FROM vendors x WHERE x."nameAr" LIKE 'نشاط قياس%');

INSERT INTO products ("vendorId","categoryId","nameAr",price,stock,"createdAt","updatedAt")
SELECT v.id, v."categoryId", 'منتج قياس '||g, 50+g, 100, now(), now()
FROM vendors v CROSS JOIN generate_series(1,10) g
WHERE v."nameAr" LIKE 'نشاط قياس%'
  AND NOT EXISTS (SELECT 1 FROM products p WHERE p."nameAr" LIKE 'منتج قياس%');

INSERT INTO users ("fullName",phone,email,"passwordHash",role,status,"emailVerified","phoneVerified","createdAt","updatedAt")
SELECT 'عميل قياس '||g, '01099'||lpad(g::text,6,'0'), 'perf'||g||'@example.invalid','x-perf-no-login','customer','active',true,true,now(),now()
FROM generate_series(1,2000) g
WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.email LIKE 'perf%@example.invalid')
ON CONFLICT DO NOTHING;

INSERT INTO orders ("orderNumber","userId","vendorId",status,"paymentStatus","paymentMethod",subtotal,total,"createdAt","updatedAt")
SELECT 'PERF-'||v.id::text||'-'||g,
       (SELECT id::text FROM users WHERE email LIKE 'perf%@example.invalid' ORDER BY email OFFSET (g*37 % 2000) LIMIT 1),
       v.id,'delivered','paid','cash',200,200, now()-(g||' days')::interval, now()
FROM vendors v CROSS JOIN generate_series(1,20) g
WHERE v."nameAr" LIKE 'نشاط قياس%'
  AND NOT EXISTS (SELECT 1 FROM orders o WHERE o."orderNumber" LIKE 'PERF-%');

SELECT 'vendors',count(*) FROM vendors
UNION ALL SELECT 'products',count(*) FROM products
UNION ALL SELECT 'orders',count(*) FROM orders
UNION ALL SELECT 'users',count(*) FROM users;
COMMIT;
