# تجربة استعادة اصطناعية بشكل Aiven

محلية/اصطناعية فقط — لا اتصال بـAiven ولا إنتاج ولا أسرار، والنسخة الحية لم تُمس.
الهدف: إثبات أن نسخة `pg_dump -Fc` تُستعاد بـ`pg_restore` تحت قيود قريبة من
Aiven المجاني (PostgreSQL، ذاكرة صغيرة، `max_connections=15`،
`shared_buffers=128MB`) مع بقاء RLS والبيانات مطابقة بالـchecksum.

## التشغيل

```bash
# شجرة PG تحت /var/tmp بصلاحيات a+rX (nobody لا يعبر /home/hatch)
PG_BIN=/var/tmp/pg16-aiven/bin PORT=5599 \
  bash backend/tools/aiven-shaped-restore-trial.sh
```

السكريبت: initdb كـ`nobody` في `/var/tmp` بمنفذ خاص (أبدًا المشترك 5432)،
قاعدتا `src`/`dst`، جداول اصطناعية `users`/`orders` مع RLS،
100 مستخدم و500 طلب، dump ثم restore، ومطابقة count + md5 checksum + RLS.

## النتيجة 2026-12-15

`PASS aiven-shaped synthetic restore: users=100 orders=500 rls_tables=2 checksum_match=yes`

## حدود صريحة — NOT RUN

- اتصال حقيقي بـAiven أو استعادة بيانات حقيقية (يحتاج موافقة أحمد وبيانات اعتماد).
- سلسلة migrations الكاملة على القاعدة المستعادة (البيانات هنا اصطناعية مصغّرة).
- إصدار PG المحلي 16 مقابل Aiven 18.7 — التوافق الحقيقي يُثبت عند التجربة على Aiven نفسه.
- تفعيل النسخ الاحتياطي/offsite — قرار أحمد، ما زال OFF.
