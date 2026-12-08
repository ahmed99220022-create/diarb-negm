-- Round 3 — RLS على الجداول الجديدة (قاعدة 2026-12-09: كل جدول
-- جديد لازم يكون عليه RLS في الـ migration بتاعه).
-- الجداول الـ 16 اللي أضافتها فروع الجولة (رسائل الطلبات، شركات
-- التوصيل + مدفوعاتها/سجل أسعارها، عمولات الموظفين، العروض
-- الجزئية، فئات المصروفات، الطلبات الدورية + مسوداتها، قواعد
-- المصروفات المتكررة + توليداتها + تنبيهاتها، تنبيهات
-- المستحقات، الميزانيات + تنبيهاتها).
-- بلا سياسات وبلا FORCE — زي باقي الجداول: الخادم بيتصل كمالك
-- الجداول وبيتجاوز RLS، والـ REST العام مبيوصلش للجداول.
-- آمن عند إعادة التنفيذ، ويخرج 0 على قاعدة فاضية (IF EXISTS).
-- لازم يتنفذ بعد ما synchronize ينشئ الجداول (أول بوت بعد النشر)،
-- وبعدها يتأكد Security Advisor إنه 0 أخطاء.
ALTER TABLE IF EXISTS order_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS delivery_companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS delivery_company_rate_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS delivery_company_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS employee_commission_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS employee_commission_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS partial_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS recurring_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS recurring_expense_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS recurring_order_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS receivable_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS recurring_expense_generations ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS recurring_reminder_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS budget_alerts ENABLE ROW LEVEL SECURITY;
