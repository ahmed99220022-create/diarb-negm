-- الطلب الدوري المتكرر — «اشتراك الطلب الأسبوعي» (شريحة 6، فرع feat-bf-recurring-order).
-- Backstop لنشر DB_SYNCHRONIZE=false: نفس جدولَي entities.ts
-- (RecurringOrder / RecurringOrderDraft) — يُنفذ مرة واحدة، آمن عند إعادة التنفيذ.
-- قاعدة الفلوس: لا خصم تلقائي أبدًا — المسودة ليست طلبًا ولا دفعًا،
-- والتأكيد الصريح في كل مرة هو وحده ما ينشئ الطلب (عبر createOrder).
CREATE TABLE IF NOT EXISTS recurring_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" uuid NOT NULL,
  "vendorId" uuid NOT NULL,
  name varchar NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  "dayOfWeek" integer NOT NULL,
  "timeOfDay" varchar NOT NULL,
  "addressId" uuid,
  "deliveryType" varchar NOT NULL DEFAULT 'delivery',
  "paymentMethod" varchar,
  status varchar NOT NULL DEFAULT 'active',
  "nextRunAt" timestamptz NOT NULL,
  "lastDraftAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_userId" ON recurring_orders ("userId");
CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_vendorId" ON recurring_orders ("vendorId");
CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_status" ON recurring_orders (status);
CREATE INDEX IF NOT EXISTS "IDX_recurring_orders_nextRunAt" ON recurring_orders ("nextRunAt");

CREATE TABLE IF NOT EXISTS recurring_order_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "recurringOrderId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  "vendorId" uuid NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  subtotal decimal(10,2) NOT NULL DEFAULT 0,
  "deliveryFee" decimal(10,2) NOT NULL DEFAULT 0,
  total decimal(10,2) NOT NULL DEFAULT 0,
  status varchar NOT NULL DEFAULT 'pending',
  "scheduledFor" timestamptz NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "confirmedOrderId" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_order" ON recurring_order_drafts ("recurringOrderId");
CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_user" ON recurring_order_drafts ("userId");
CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_status" ON recurring_order_drafts (status);
CREATE INDEX IF NOT EXISTS "IDX_recurring_drafts_expires" ON recurring_order_drafts ("expiresAt");

-- قاعدة 2026-12-09: RLS على الجدولين (بلا سياسات، بلا FORCE).
ALTER TABLE IF EXISTS recurring_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS recurring_order_drafts ENABLE ROW LEVEL SECURITY;
