-- Money-adversarial-4 P2-5/P2-4: refund/subscription idempotency
-- markers live in audit_log.details (marker / receiptId /
-- vendorId / sessionId). Targeted lookups replaced the full
-- refund_applied scans; these expression indexes keep them
-- targeted at scale. Indexes only — no new table, audit_log RLS
-- already enabled (deny-all sweep in run-all covers it).
CREATE INDEX IF NOT EXISTS audit_log_action_marker_idx
  ON public.audit_log (action, ((details ->> 'marker')));
CREATE INDEX IF NOT EXISTS audit_log_action_receipt_idx
  ON public.audit_log (action, ((details ->> 'receiptId')));
CREATE INDEX IF NOT EXISTS audit_log_action_vendor_idx
  ON public.audit_log (action, ((details ->> 'vendorId')));
CREATE INDEX IF NOT EXISTS audit_log_action_session_idx
  ON public.audit_log (action, ((details ->> 'sessionId')));
