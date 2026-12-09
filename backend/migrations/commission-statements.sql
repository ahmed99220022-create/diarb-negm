-- كشف العمولة الشهري (أحمد 2026-12-09 — توضيح ثانٍ + مصفوفة الدفع):
-- جدول commission_statements — كشف واحد لكل تاجر عن كل شهر محاسبي
-- (unique على vendorId + period)، يُنشأ آخر كل شهر للعمولة المستحقة.
-- RLS مفعّل في نفس الهجرة (قاعدة 2026-12-09: كل جدول جديد يفعّل
-- RLS في هجرته الخاصة) — بلا سياسات (الخلفية تتصل كمالك الجدول).
CREATE TABLE IF NOT EXISTS commission_statements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "vendorId" uuid NOT NULL,
  period varchar NOT NULL,
  amount numeric(10,2) NOT NULL,
  "paidAmount" numeric(10,2) NOT NULL DEFAULT 0,
  status varchar NOT NULL DEFAULT 'pending',
  "escalatedAt" timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_commission_statement_vendor_period UNIQUE ("vendorId", period)
);
CREATE INDEX IF NOT EXISTS idx_commission_statements_vendor ON commission_statements ("vendorId");
ALTER TABLE commission_statements ENABLE ROW LEVEL SECURITY;
