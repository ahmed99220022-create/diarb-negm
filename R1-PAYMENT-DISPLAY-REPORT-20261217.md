# R1 — توحيد عرض الدفع منطقيًا (2026-12-17)

فرع التكامل: `fix/r1-payment-display-unified-20261217` من أحدث main وقت البدء
`8d66fc4` (main تقدّم عن 4085475 اللي البوابة الكاملة شغالة عليه عند فريق
تاني). لم يُدمج في main، ولم يُلمس إنتاج/بيانات حقيقية.

## القاعدة المركزية الواحدة

`dnPaymentProof(ent, hint)` في `frontend/index.html:4398` ومرآتها الحرفية
`paymentProof()` في `backend/src/payment-proof.ts`:

- **pending لا يثبت الدفع** (receiptStatus=pending أو receipt_submitted)،
  و**legacy `paymentStatus='paid'` وحده لا يثبت** (حالة `unproven`).
- المثبت كاملًا (`confirmed`) بس بتأكيد سيرفر: إيصال مؤكد
  (receiptStatus=confirmed أو receiptConfirmedAt) بلا باقي، أو مال مؤكد
  متتبع يغطي الإجمالي (paidAmount / paidOnline+paidCash / depositPaid —
  مسار الكاش المؤكد)، أو تغطية محفظة كاملة مع paid، أو إجمالي صفر
  صريح مع paid (غياب الإجمالي ≠ صفر).
- `partial`: partially_paid (الخادم لا يكتبها إلا بعد عربون مؤكد) أو مال
  متتبع جزئي أو إيصال مؤكد مع باقي أو محفظة جزئية — مع علَمَي
  pendingReceipt/rejectedReceipt لإيصال الباقي.
- `pending` / `rejected` / `unproven` / `unpaid` / `cash_due` /
  `refunded` / `unknown` كما هي، والمبلغ المؤكد صفر فيها (عدا محفظة جزئية).
- مرآة محلية تجريبية بلا paymentStatus وبلا serverId: `paid` المحلي يبقى
  (بيانات عرض محلية، لا صف خادم).

## جرد مواضع عرض «مدفوع»/حالة الدفع وشرطها بعد التوحيد

كلها تقرأ `dnPaymentProof`/`dnIsFullyPaid`/`dnHasConfirmedMoney`/
`dnConfirmedPaidAmount` أو علم `paid` المشتق منها في المرايا:

| الموضع | الملف:سطر | الشرط |
|---|---|---|
| dnPaymentProof + wrappers | frontend/index.html:4398 | القاعدة نفسها |
| dnPayLineHTML (سطر دفع العميل) | :4479 | dnIsFullyPaid / partially_paid |
| dnVendorPayText (نص التاجر) | :4536 | dnIsFullyPaid / partially_paid |
| dnTrackMoneyHTML (التتبع) | :4725 | dnIsFullyPaid / partially_paid / pending / rejected |
| عناوين إيصالات ملعب/طاولة/طبيب + قيمة الكشف | :6670, :6794, :16665 | dnIsFullyPaid أو حالة مؤكدة بلا pending/rejected/unproven |
| dnPayPlanLineHTML (خطة كامل/جزئي) | :7837 | dnIsFullyPaid / partially_paid |
| payStatusPill (صفوف عمليات دفع) | :12899 | حالة صف العملية كما أرسلها السيرفر (قائمة المدفوعات صارت مفلترة بالإثبات سيرفرًا) |
| dnPaymentStateHTML (مالك/ops/بحث/إيصالات) | :12919 | حالة dnPaymentProof مباشرة |
| paidBadge + payLineOrder/Booking/Table/Svc/Med/Rx | :13356–13374, :16597, :16684, :22680 | ent.paid المشتق من المرآة / dnPayLineHTML |
| dnAdPayText (إعلانات) | :19920 | paymentStatus=verified (توثيق مالك) — نظام إثبات مستقل، pending لا يقرأ مدفوعًا |
| commForOrder (تقدير عمولة معروض) | :25896 | dnHasConfirmedMoney أو refunded |
| w3PayStatusLabel | :32474 | partially/pending/rejected ثم dnIsFullyPaid لفرع paid |
| مرايا order/rx/orphan/booking/service | :32533, :32607, :32704, :32745, :32880 | paid = dnIsFullyPaid(serverRow) + حمل حقول الإثبات |
| w4SubStatusAr / اشتراكات | :36652 | subscriptionStanding من دفتر السيرفر (نظام مستقل) |
| mineUnifiedList (طلباتي) | :41361 | paid = dnIsFullyPaid(it) + حقول إثبات من my-orders |
| عدّادات: عربونات طاولات، مدفوع طبي، طلبات مدفوعة، checklist | بحث dnHasConfirmedMoney/dnIsFullyPaid | مثبت بس |
| presentOrder / presentBooking | backend commerce:3011, :12325 | حقل paymentProof في الاستجابة |
| GET /my-orders | backend ops:3248, :3294 | paymentProof + حقول إثبات (paidAmount/depositPaid/wallet/receiptConfirmedAt) |
| GET /payments/mine + مدفوعات التاجر | backend commerce:13464 | فلترة fullyPaid بس — legacy paid لا يظهر مدفوعًا |

باقي استعمالات `.paid` في الواجهة: علم مرآة مشتق من القاعدة، أو بيانات
محلية تجريبية (seed)، أو مجاميع مالية من السيرفر (r.paid/pl.paid).

## تعارض/تداخل P1 و display-audit

- **P1** `7997f74` (من 4085475): حارس `receiptStatus!=='pending'` على
  المرايا وpay-plan والتتبع وw3PayStatusLabel.
- **display-labels** `a5618ad` و**display-money** `783926e` و
  **display-orders** `9d55deb` (كلها من 8d66fc4): labels/money/orders.
- **مكرر**: P1 وorders عدّلا نفس المرايا وw3PayStatusLabel وpay-plan
  والتتبع (11 hunk تعارض، حُسمت لنسخة orders الأوسع)؛ labels وmoney
  تعارضا في listingStatusPill (حُسم باتحاد: منطق money + «—» للمجهول).
- **متعارض في القاعدة**: الكل كان يقبل legacy paid+none (وP1/labels
  قبلا paid+rejected جزئيًا) كمدفوع؛ R1 شدّدها لـunproven وحدّث
  التأكيدات المثبتة في سويتاتهم.
- **ناقص كان**: لا قاعدة مركزية واحدة (orders عنده helpers لكن تقبل
  paid وحده)، عناوين الإيصالات وعدّادات وcommForOrder وmineUnifiedList
  وdnPaymentStateHTML تقرأ paymentStatus وحده، واستجابات السيرفر بلا
  حقل إثبات وقائمة المدفوعات تعدّ legacy paid مدفوعًا. كلها وُحّدت هنا.
- كسور دمج سابقة أُصلحت في الاستخراجات: labels/orderActions و
  money/refundBtnHTML كانا يفشلان بعد دمج orders (dnReceiptPending /
  dnEnrichFromMirror غير معرّفة في الاستخراج).

## حدود صريحة

- حسابات الفلوس سيرفرًا لم تتغير: `bookingConfirmedPaidAmount` ما زال
  يحسب legacy paid بلا إيصال معلّق بإجماليه للاسترداد/العمولة — العرض
  الآن أشدّ من حساب المال، وتوحيد الحساب قرار مال منفصل لم يُلمس هنا.
- payStatusPill وSTATUS_AR خرائط نصية لحالة صف/حالة عامة؛ إثباتها يأتي
  من فلترة السيرفر لقائمة المدفوعات، لا من الخريطة.
- اشتراكات/إعلانات لها أنظمة إثبات سيرفر مستقلة (standing/verified)
  وpending فيها لا يقرأ مدفوعًا أصلًا (display-money).

## اختبار

`backend/src/r1-payment-display-unified.spec.ts`: مصفوفة 20 تركيبة
(legacy paid × pending/confirmed/rejected/none، جزئي × الأربع، متتبع
كامل/جزئي، محفظة كاملة/جزئية، صفر، cod، refunded، مؤكد مع باقي) على
تنفيذَي الباك إند والواجهة معًا + 6 سطوح عرض لكل تركيبة + حراس بنيوية.
النتائج في رسالة التسليم.
