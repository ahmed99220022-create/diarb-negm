# Diarb Negm API — عقد الواجهة (API Contract) للفريق الآخر

**Base URL (تطوير محلي):** `http://localhost:3000`
**CORS:** مفتوح للتطوير المحلي (`origin: *`). في الإنتاج يجب تقييده على دومينات التطبيق ولوحات الإدارة فقط.
**المصادقة:** كل الطلبات ما عدا `GET /health` و`GET /categories` و`GET /vendors` و`GET /vendors/:id/products` و`GET /resources` و`GET /products/:id` تحتاج هيدر:
`Authorization: Bearer <JWT>` — يُستلم من `POST /auth/login` أو `POST /auth/register` (صالح 30 يومًا).
**الأخطاء:** `{ "statusCode": 400|401|403|404|409, "message": "...", "error": "Bad Request|..." }`.
**الأرقام العشرية (الأسعار):** تُرجع قاعدة البيانات `decimal` كنص (مثل `"250.00"`) — حوّلها بـ `parseFloat` في الواجهة.
**التواريخ:** `YYYY-MM-DD`، والأوقات `HH:MM` (24 ساعة).

---

## 1. نموذج الصلاحيات (يطبَّق من الخادم — ليس من الواجهة فقط)

كل endpoint يتحقق من صلاحية المستخدم **قبل** تنفيذ العملية. الواجهة **تخفي** فقط ما لا يملكه الدور (عبر `GET /auth/permissions`)؛ الخادم هو الذي **يقرر**، فاستدعاء الـ API مباشرة دون واجهة لا يفتح شيئًا.

- **المرجع الواحد:** جدول `roles` في قاعدة البيانات. أحمد (Super Admin) يدير الأدوار من `POST/PATCH /admin/roles` ويسندها للموظفين من `POST /admin/users/:id/assign-role`؛ التغيير يسري فورًا على الخادم.
- **الأدوار ليست حصرية** (أحمد 2026-11-25 20:13): التاجر يستطيع الطلب كعميل من أنشطة أخرى — إنشاء الطلبات/الحجوزات مفتوح لأي مستخدم موثَّق.
- **الموظف المحدود:** مستخدم بدور `vendor` + `customRoleId` يشير لدور مخصص (مثل `vendor_receptionist`: رؤية الطلبات فقط) + `scopeVendorId` يقيّده بنشاط واحد. صلاحياته الفعلية = صلاحيات الدور المخصص فقط.
- **Admin = `*`** (كل الصلاحيات).

| الصلاحية | من يملكها افتراضيًا |
|---|---|
| `orders.create/view/cancel` | كل الأدوار (ضمن نطاقه: عميل يرى طلباته، تاجر يرى طلبات نشاطه) |
| `orders.confirm_payment`, `orders.update_status` | مالك النشاط + admin (الموظف المحدود: لا) |
| `bookings.create/view/cancel` | كل الأدوار (ضمن نطاقه) |
| `bookings.confirm_payment` | مالك النشاط + admin |
| `products.create/update/delete` | مالك النشاط + admin |
| `vendors.create` | أي مستخدم موثَّق (طلب انضمام) |
| `vendors.approve`, `vendors.update_own` | approve: admin فقط / update_own: مالك النشاط |
| `categories.manage` | admin فقط |
| `deliveries.view/accept/update_status` | accept/update: المندوب المعتمد / view: حسب الدور |
| `deliveries.assign` | مالك النشاط + admin |
| `couriers.approve/manage` | admin فقط |
| `subscriptions.view` | التاجر (اشتراكه) + admin |
| `subscriptions.manage` | admin فقط (تسجيل كاش / تمديد / تعطيل) |
| `admin.users/reports/config/roles/audit/delivery_fees` | admin فقط |
| `addresses.manage`, `notifications.view` | صاحب الحساب |

**فحوصات النطاق داخل الخدمة (إضافة للحارس):** التاجر لا يرى طلب/حجز نشاط آخر (403 `Not your order`)؛ بيانات دفع التاجر لا تظهر إلا لصاحب الطلب ومالك النشاط والـ admin؛ المندوب لا يحدّث إلا مهمته هو.

---

## 2. المصادقة والحسابات

| Endpoint | الصلاحية | Body / Response |
|---|---|---|
| `POST /auth/register` | عام | `{phone, password (≥6), fullName, role?: customer\|vendor\|courier, city?}` → `{id, phone, fullName, role, token}` |
| `POST /auth/login` | عام | `{phone, password}` → نفس الرد |
| `POST /auth/otp/request` | عام | `{phone}` → `{phone, purpose, devOnly: true, code, note}` — **مؤقت للتطوير فقط**: لا يوجد مزود SMS بعد، والكود يُرجع في الرد للاختبار. في الإنتاج يجب إرساله SMS وعدم إرجاعه أبدًا |
| `POST /auth/otp/verify` | عام | `{phone, code}` → `{phone, verified: true}` |
| `GET /auth/me` | موثَّق | `{id, phone, role}` |
| `GET /auth/permissions` | موثَّق | `{role, permissions: [...], scopeVendorId}` — **تستخدمها الواجهة لإخفاء الشاشات/الأزرار غير المسموحة** |

## 3. الأقسام والتجار والمنتجات

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /categories` | عام | الأقسام الـ18 مرتبة |
| `POST /categories` `PATCH /categories/:id` `DELETE /categories/:id` | `categories.manage` | `{nameAr, nameEn?, slug, icon?, sortOrder?}` |
| `POST /vendors` | `vendors.create` | `{nameAr, nameEn?, categoryId, city?, area?, lat?, lng?, paymentDetails?}` — الحالة الأولى `pending`؛ `lat`/`lng` اختياريان (إحداثيات حقيقية عند التسجيل؛ بلا Google Maps إطلاقًا — انظر §11.8) |
| `GET /vendors?categoryId=` | عام | **جولة 10 (W20-B3):** يعيد `paymentDetails` المخزّنة (نفس مخزن الخادم الذي تقرأ منه الطلبات/الحجوزات `vendorPaymentDetail`) + `paymentMethods: [...]` — بوابة الدفع المسبق في الواجهة تقرأ `paymentDetails` من كائن التاجر، فكان إخفاؤها يجعلها `[]` لكل تاجر. تاجر بلا أي تفاصيل مسجّلة وله هاتف مصري صحيح يحصل تلقائيًا على `{wallets:{vodafone: <هاتفه>}}` (نفس اشتقاق الـ seed؛ لا يُخترع رقم) |
| `GET /vendors/:id` | عام | يعيد `paymentDetails` أيضًا (جولة 10 — لم يعد مقصورًا على المالك والأدمن) |
| `GET /vendors/:id/payment-methods` | موثَّق | قائمة طرق الدفع المتاحة لذلك التاجر فقط |
| `PATCH /vendors/:id/payment-details` | `vendors.update_own` | `{paymentDetails: {bankAccount?, wallets?: {vodafone?, etisalat?, orange?}, instapay?}}` |
| `PATCH /vendors/:id/status` | `vendors.approve` | `{status: pending\|approved\|rejected\|suspended}` |
| `POST /vendors/:id/products` | `products.create` | `{nameAr, description?, categoryId, price, unit?, stock?, imageUrl?, isAvailable?}` |
| `GET /vendors/:id/products` | عام | |
| `GET /products/:id` | عام | |
| `PATCH /products/:id` | `products.update` | |
| `GET /products/compare?nameAr=...` | عام | مقارنة أسعار منتج واحد بين المحلات (مرتبة بالأرخص) |

## 4. العناوين

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /addresses` | `addresses.manage` | مرتبة: الافتراضي أولًا |
| `POST /addresses` | `addresses.manage` | `{label? (البيت/الشغل), governorate?, city?, area?, street, building?, floor?, apartment?, phone?, isDefault?}` — أول عنوان يصبح افتراضيًا تلقائيًا |
| `PATCH /addresses/:id` `DELETE /addresses/:id` | `addresses.manage` | صاحب العنوان **أو المالك (admin)** — جولة 10: كان الحذف لصاحب العنوان فقط فيرجع 404 للمالك |

## 5. الطلبات — الدفع المباشر للتاجر

**القاعدة:** أموال العميل تذهب **مباشرة للتاجر**، وليس للمنصة. العميل يحوّل من تطبيقه الخاص (محفظته/بنكه/إنستا باي) إلى بيانات التاجر، والتاجر يؤكد الاستلام من لوحته.

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `POST /orders` | `orders.create` | انظر الجدول أدناه |
| `GET /orders` | `orders.view` | العميل: طلباته / التاجر: طلبات نشاطه / admin: الكل |
| `GET /orders/mine` | `orders.view` | **جولة 10 (W20-B2):** طلبات المتصل نفسه — نفس سبب الإصلاح أعلاه (كان 500 دائمًا) |
| `GET /orders/:id` | `orders.view` | يعرض `vendorPaymentDetail` (طريقة واحدة فقط) لصاحب الطلب ومالك النشاط والـ admin |
| `POST /orders/:id/confirm-payment` | `orders.confirm_payment` | **التاجر يؤكد استلام التحويل** → `confirmed` + `paid` + تُنشأ مهمة توصيل في المجمّع فورًا (بلا مراجعة إدارية). يقبل body اختياريًا `{idempotencyKey}` (انظر §11.5) |
| `PATCH /orders/:id/status` | `orders.update_status` | `{status: preparing\|on_way\|...}` |
| `POST /orders/:id/cancel` | `orders.cancel` | قبل التسليم |

**`POST /orders` — body:**
```json
{ "vendorId": "uuid", "items": [{ "productId": "uuid", "quantity": 2 }],
  "addressId": "uuid?", "deliveryType": "delivery|pickup",
  "paymentMethod": "vodafone_cash|etisalat_cash|orange_cash|instapay|bank_transfer|cash_on_delivery",
  "place": "ديرب نجم", "notes": "?" }
```
**الرد:** الطلب + `vendorPaymentDetail: {method, label, value}` — **بيانات الطريقة المختارة فقط** (مثال: `vodafone_cash` تعيد رقم فودافون فقط، ولا تعيد رقم اتصالات ولا الحساب البنكي ولا إنستا باي). رسوم التوصيل تُحسب من جدول الرسوم الثابتة حسب `place` (أو `area` العنوان)، والافتراضي من الإعدادات `default_delivery_fee = 10`.
**حالات الطلب:** `awaiting_payment_confirmation` → `confirmed` → `preparing` → `on_way` → `delivered` | `cancelled`. الدفع عند الاستلام: الحالة الأولى `new` و`paymentStatus: pending_cod`.
**أي طريقة دفع خارج الأربع طرق الحقيقية** (نقدي، محفظة، إنستا باي، حساب بنكي — مثل البطاقات أو أي بوابة): تعيد `400 {error: "UNSUPPORTED_PAYMENT_METHOD"}` — لا توجد بوابة دفع ولا طريقة أخرى.

## 6. الموارد والحجوزات (ملعب/طاولة/طبيب/قاعة)

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /resources?vendorId=&type=` | عام | `type: field\|table\|doctor\|hall\|lesson` |
| `GET /resources/:id` | عام | يتضمن `workingHours` و`depositAmount` |
| `GET /resources/:id/availability?date=YYYY-MM-DD` | عام | `{workingHours, pricePerUnit, depositAmount, bookedStartTimes: [...]}` |
| `POST /resources/vendor/:vendorId` | `resources.create` | `{categoryId, type, nameAr, pricePerUnit, depositAmount?, depositRefundPolicy?, workingHours?: {from, to, slotMinutes}}` |
| `POST /bookings` | `bookings.create` | `{resourceId, date, startTime, hoursCount?, paymentMethod}` — **مدفوع مسبقًا فقط**: `cash_on_delivery`/`cash_on_site` مرفوضة (400)؛ الحجز المكرر لنفس المورد+التاريخ+الساعة مرفوض **409** (فحص داخل معاملة + قيد UNIQUE جزئي في قاعدة البيانات) |
| `GET /bookings` | `bookings.view` | حسب النطاق |
| `GET /bookings/mine` | `bookings.view` | **جولة 10 (W20-B2):** حجوزات المتصل نفسه — كانت النقطة غير موجودة أصلًا فيسقط الاستدعاء على `:id` بـ id=`mine` فينفجر تحويل uuid إلى 500 دائم. العميل: حجوزاته / التاجر: حجوزات أنشطته / admin: الكل |
| `POST /bookings/:id/confirm-payment` | `bookings.confirm_payment` | التاجر يؤكد الاستلام → `confirmed` |
| `POST /bookings/:id/cancel` | `bookings.cancel` | |

**حساب السعر:** ملعب: `pricePerUnit × hoursCount`؛ طبيب: `pricePerUnit` (كشف واحد، مدة `slotMinutes` من `workingHours`)؛ طاولة: `depositAmount` (الافتراضي 50 جنيهًا، قابل للتعديل من المورد). الحجز خارج ساعات العمل مرفوض (400).

## 7. المناديب ومهام التوصيل (مجمّع واحد لكل الأقسام)

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `POST /couriers/register` | موثَّق | `{vehicleType?, licenseNo?, coverageAreas?}` — الحالة الأولى `pending_approval` |
| `GET /couriers/me` | موثَّق | ملف المندوب الحالي |
| `PATCH /couriers/me/availability` | موثَّق | `{availability: available\|busy}` |
| `GET /couriers` | `couriers.manage` | admin |
| `PATCH /couriers/:id/approve` `PATCH /couriers/:id/reject` | `couriers.approve` | admin |
| `GET /deliveries/pool` | `deliveries.view` | مهام **كل الأقسام** بحالة `pending` (الأقدم أولًا) — المندوب المعتمد، **والمالك (admin) يرى المجمّع كاملًا (جولة 10 D-02 — كان 403 دائمًا للمالك)** |
| `GET /deliveries/available-couriers` | `deliveries.assign` | كل المناديب المتاحين ليختار التاجر واحدًا |
| `POST /deliveries/:id/assign` | `deliveries.assign` | `{courierId}` — التاجر يعرض المهمة على مندوب محدد |
| `POST /deliveries/:id/accept` | `deliveries.accept` | أول من يقبل يأخذها (قفل صف + منع مهمتين نشطتين معًا)؛ المندوب يصبح `busy` |
| `POST /deliveries/:id/reject` | `deliveries.accept` | تعود المهمة للمجمّع (`courierId` يُمسح) ليختار التاجر مندوبًا آخر |
| `PATCH /deliveries/:id/status` | `deliveries.update_status` | `{status: picked_up\|on_way\|delivered, proofImageUrl?}` — عند `delivered` يصبح الطلب `delivered` والمندوب `available` |
| `GET /deliveries/mine` | `deliveries.view` | مهام المندوب الحالي |

## 8. الاشتراكات (إيراد المنصة — اشتراك شهري فقط، بلا عمولة)

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /subscriptions/plans` | موثَّق | شرائح الاشتراك حسب القسم |
| `POST /subscriptions/plans` | `subscriptions.manage` | `{nameAr, categoryId?, priceMonthly, features?}` |
| `GET /subscriptions/vendor/:vendorId` | `subscriptions.view` | اشتراك التاجر الحالي |
| `GET /subscriptions/batch?vendorIds=id1,id2` | `subscriptions.view` | **جولة 10 (D-01):** عرض الاشتراكات دفعة واحدة لعدة تجار (حتى 100) — نفس شكل `GET /subscriptions/vendor/:vendorId` لكل تاجر. لوحة المالك كانت تستدعي النقطة المفردة 42 مرة متوازية فتُرفض اتصالاتها (المسبح 15) وتعيد 500؛ هذه النقطة تستبدل الحلقة كلها بمكالمة واحدة |
| `POST /subscriptions/vendor/:vendorId` | `subscriptions.manage` | `{planId}` — إنشاء اشتراك شهري |
| `GET /subscriptions/due/list` | `subscriptions.manage` | اشتراكات تنتهي خلال 7 أيام (للتذكير قبل التعطيل) |
| `POST /subscriptions/:id/mark-cash-paid` | `subscriptions.manage` | admin يسجّل دفعًا نقديًا (النقدي إحدى الطرق الأربع المعتمدة) |
| `POST /subscriptions/:id/record-payment` | `subscriptions.manage` | **R35 (D-1):** المالك يسجّل دفعة اشتراك استلمها بنفسه بأي طريقة من الأربع `{method}` — المبلغ دائمًا سعر الخطة (من الخادم، لا يُكتب)؛ الشهر الحالي مدفوع → **409** |
| `GET /subscriptions/owner-payment-details` | `subscriptions.view` | **R35 (D-1):** بيانات دفع المالك المسجلة (حساب بنكي + بنك + إنستاباي + محافظ فودافون/اتصالات/أورانج) — يراها أي تاجر ليدفع اشتراكه؛ `{..., configured}` فارغة حتى يسجّلها المالك من لوحته |
| `PATCH /subscriptions/owner-payment-details` | `subscriptions.manage` | **R35 (D-1):** `{bankAccount?, bankName?, instapay?, wallets?: {vodafone?, etisalat?, orange?}}` — القيم الفارغة تُحذف (لا تُخترع بيانات من الهاتف أبدًا) |
| `POST /subscriptions/vendor/:vendorId/submit-receipt` | `subscriptions.view` | **R35 (D-1):** التاجر يرسل إيصال دفع اشتراك `{method, amount, receiptNumber?}` — يُنشئ صفًا `pending` فقط، **لا دفتر ولا دفع قبل تأكيد المالك**؛ المبلغ يجب أن يساوي سعر الخطة؛ رقم الإيصال إلزامي إلا للنقدي؛ إيصال معلَّق موجود أو شهر مدفوع → **409** |
| `GET /subscriptions/receipts/pending` | `subscriptions.manage` | **R35 (D-1):** قائمة الإيصالات المعلَّقة مع اسم النشاط وصاحبه وهاتفه |
| `POST /subscriptions/receipts/:id/confirm` | `subscriptions.manage` | **R35 (D-1):** تأكيد المالك — **الكتابة الوحيدة للمال**: دفتر + اشتراك مدفوع + إعادة تفعيل؛ شهر مدفوع → **409** |
| `POST /subscriptions/receipts/:id/reject` | `subscriptions.manage` | **R35 (D-1):** `{reason?}` — رفض بلا حركة مال؛ يُبلَّغ التاجر ويمكنه إعادة الإرسال بإيصال صحيح |
| `GET /subscriptions/vendor/:vendorId/commission-owed` | `subscriptions.manage` | **R35 (C-D1):** العمولة المستحقة على التاجر `{commissionPercent, commissionAccrued, commissionPaid, commissionOwed}` — المتراكمة = Σ الطلبات غير الملغاة × النسبة، والمستحقة = المتراكمة − المدفوعة؛ نفس الصف الذي تقرؤه قوائم المشتركين/المستحقات |
| `POST /subscriptions/admin/due-sweep` | `subscriptions.manage` | **R35 (D-2):** `{vendorId?, force?}` — تشغيل يدوي لمسح الاستحقاق (تذكير يومي + تعطيل مؤقت بعد 7 أيام سماح)؛ المسح يعمل أيضًا عند كل قراءة مالك للمستحقات/المشتركين/قائمة الاستحقاق (بحد أقصى مرة/ساعة لكل عملية خادم) — لا مجدول تلقائي بعد (بلا اعتماد scheduler) |
| `POST /subscriptions/:id/extend-grace` | `subscriptions.manage` | `{days}` — تمديد فترة السماح |
| `POST /subscriptions/vendor/:vendorId/suspend` | `subscriptions.manage` | تعطيل مؤقت (وليس حذفًا) |

## 9. الإدارة والتقارير والإشعارات

| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /admin/roles` `POST /admin/roles` `PATCH /admin/roles/:id` `DELETE /admin/roles/:id` | `admin.roles` | `{name, permissions: [...], description?}` — **المرجع الواحد للصلاحيات** |
| `POST /admin/users/:id/assign-role` | `admin.roles` | `{customRoleId?, scopeVendorId?}` — إسناد/إلغاء دور موظف |
| `GET /admin/users` `PATCH /admin/users/:id/status` | `admin.users` | `{status: active\|blocked\|suspended}` — **جولة 10 (D-08):** `GET /admin/users` يشمل الحسابات المعلّقة (غير المفعّلة) افتراضيًا؛ كل صف يحمل `activationStatus: pending\|active` (`pending` = له إيميل ولم يكمل التفعيل)؛ والمرشحات `?status=` و`?pending=true\|false` |
| `GET/POST/PATCH/DELETE /admin/delivery-fees` | `admin.delivery_fees` | رسوم ثابتة حسب المكان `{placeName, placeType: village\|hamlet\|center, fee}` |
| `GET /admin/config` `POST /admin/config` | `admin.config` | إعدادات عامة `{key, value, description?}` — منها `default_delivery_fee` و`table_deposit` و`payment_methods` و`loyalty.visible=false`؛ **R35:** `global_commission_rate` `{percent}` (العمولة الافتراضية لأنشطة الشراء الأونلاين، 10%) و`owner_payment_details` (بيانات دفع المالك — تُقرأ فقط، تُدار من `PATCH /subscriptions/owner-payment-details`) |
| `GET /admin/audit-log` | `admin.audit` | قراءة فقط (لا تعديل ولا حذف) |
| `GET /admin/reports/bookings-counts` | `admin.reports` | `{total, bySection: {...}, byType: {...}, ordersTotal}` — **قاعدة عد واحدة**: `total` = مجموع الأقسام؛ الحجوزات الملغاة مستبعدة؛ `ordersTotal` = الطلبات غير الملغاة فقط (R28 X1: كان يعدّ الملغاة أيضًا فخالف إجمالي جدول التفاصيل `totals.orders`)؛ `byType` يفصل (field/table/doctor/...) حتى تطابق بطاقة لوحة المعلومات (ملاعب+طاولات) مع إجمالي التقرير من نفس الأرقام؛ **R35 (D-3):** `refunds` = المال **المسترد فعلًا** و`refundsOwed` = المال **ما زال مستحقًا** (متبقي دفتر المحفظة) — نفس التعريف في `revenueReport`، و`totals` تحمل الاثنين |
| `GET /notifications` `POST /notifications/:id/read` | `notifications.view` | إشعارات المستخدم الحالي (آخر 50) |

## 11. التوسعة الجديدة (برومبت الصديق — 2026-11-25)

### 11.1 الشارات الموثوقة
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /badges/vendors/:vendorId` | `badges.view` | الشارة + المستندات + المخالفات |
| `POST /badges/vendors/:vendorId/documents` | `vendors.update_own` | `{docType: national_id\|trade_license\|tax_card\|shop_photo\|other, fileUrl?}` — الحالة الأولى `pending` |
| `POST /badges/vendors/:vendorId/documents/:docId/review` | `badges.manage` | `{status: approved\|rejected, note?}` — `documentsComplete` تُحسب تلقائيًا (مستند واحد معتمد على الأقل ولا مستند معلّق) |
| `POST /badges/vendors/:vendorId/verify-phone` | `badges.manage` | توثيق الهاتف |
| `POST /badges/vendors/:vendorId/grant` | `badges.manage` | `{status: verified\|trusted\|premium_partner}` — الشروط: `verified` = مستندات مكتملة + هاتف موثق؛ `trusted` += بلا مخالفات + بلا شكاوى مفتوحة + ≥10 طلبات مكتملة؛ `premium_partner` += تقييم ≥4.5 + ≥50 طلبًا. **أي علامة دفع في الطلب (`subscriptionPaid`/`adPaid`/`paidForBadge`) تُرفض بـ `400 BADGE_NOT_FOR_PAYMENT` — الشارة لا تُشترى أبدًا** |
| `POST /badges/vendors/:vendorId/revoke` | `badges.manage` | `{reason?}` → `unverified` |
| `POST /badges/vendors/:vendorId/violations` | `badges.manage` | `{reason, severity?: minor\|major\|critical, ticketId?}` — مخالفة major/critical تسحب الشارة تلقائيًا |

### 11.2 تذاكر الدعم
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `POST /tickets` | `tickets.create` | `{type: order_issue\|booking_issue\|payment\|delivery\|account\|other, orderId?, bookingId?, subject, description?, priority?: low\|medium\|high\|urgent}` → `ticketNumber: TK-...`، الحالة الأولى `new` |
| `GET /tickets` | `tickets.view` | العميل: تذاكره / موظف الدعم والـ admin: الكل |
| `GET /tickets/:id` | `tickets.view` | الردود الظاهرة للعميل فقط — **الملاحظات الداخلية لا تظهر هنا أبدًا** |
| `GET /tickets/:id/internal-notes` `POST /tickets/:id/internal-notes` | `tickets.manage` | `{body}` — للموظفين فقط |
| `POST /tickets/:id/replies` | `tickets.view` | `{body, visibleToCustomer?}` — أول رد موظف يسجّل `firstResponseAt` |
| `POST /tickets/:id/assign` | `tickets.assign` | `{assigneeId}` |
| `PATCH /tickets/:id/status` | `tickets.view` | انتقالات مسموحة فقط (مثال: `new` → `under_review`/`in_progress`/`closed`؛ غيرها 400). `resolved` يسجّل `resolvedAt`، و`closed` يسجّل `closedAt` |
| `POST /tickets/:id/reopen` | `tickets.view` | من `resolved` دائمًا؛ ومن `closed` خلال 7 أيام فقط من الإغلاق |
| `GET /tickets/kpis` | `tickets.manage` | `{total, open, resolved, closed, avgFirstResponseMinutes, avgResolutionMinutes}` |

### 11.3 فريق التاجر والمهام الداخلية ومركز العمليات
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /vendors/:vendorId/team` `POST /vendors/:vendorId/team` | `vendor_team.manage` | إضافة عضو: `{userId, role?: manager\|cashier\|receptionist\|staff, permissions?: [...]}` — بحسابه الخاص (لا مشاركة كلمة مرور)؛ تكرار العضو → 409 |
| `PATCH /vendors/:vendorId/team/:memberId` `DELETE /vendors/:vendorId/team/:memberId` | `vendor_team.manage` | `{role?, permissions?, status?: active\|inactive}` |
| `POST /tasks` | `tasks.manage` | `{sourceType: complaint\|order\|booking\|ops_issue, sourceId?, titleAr, description?, assigneeId?, priority?, dueDate?}` |
| `GET /tasks` | موثَّق | موظف الدعم: الكل / غيره: مهامه المسندة فقط (وإلا 403) |
| `PATCH /tasks/:id` | موثَّق | المسؤول يحدّث الحالة/الأولوية/الموعد؛ إعادة الإسناد للموظفين فقط |
| `GET /ops/center` | `ops.view` | `{lateOrders (>60د), openIssues, courierStatus {total/approved/available/busy/pendingApproval/busyCouriers}, bookingsNeedingIntervention (بانتظار الدفع >24س)}` |

### 11.4 الإعلانات والرعاية
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `POST /ads` | `ads.create` | `{vendorId, package: weekly\|monthly, titleAr, imageUrl?, targetSectionId?, targetZone?, price, startsAt?, endsAt?}` — الحالة الأولى `pending` |
| `GET /ads` | `ads.view` | التاجر: إعلاناته / admin: الكل |
| `GET /ads/active?sectionId=&zone=` | عام | المعتمدة داخل نافذة التواريخ فقط، وكل عنصر موسوم `sponsored: true` |
| `POST /ads/:id/impression` `POST /ads/:id/click` | عام | عدّاد الظهور/النقر (+1) |
| `POST /ads/:id/review` | `ads.manage` | `{status: approved\|rejected\|stopped, note?}` |
| `GET /ads/report` | `ads.manage` | `{total, approved, pending, totalImpressions, totalClicks, revenueAds}` — إيراد الإعلانات منفصل عن الاشتراكات |

### 11.5 «طلباتي وحجوزاتي» الموحد + عدم تكرار الدفع + الاسترداد
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /my-orders` | `myorders.view` | طلبات + حجوزات المستخدم مرتبة زمنيًا؛ كل عنصر: `{kind: order\|booking, id, number, status, vendorName, amount, deliveryFee, paymentMethod, paymentStatus, createdAt, timeline: [{status, at, note}], cancel: {reason, at}\|null, refund: {amount, reason, at}\|null}` |
| `POST /orders/:id/confirm-payment` | `orders.confirm_payment` | يقبل الآن body اختياريًا `{idempotencyKey}` — إعادة نفس المفتاح تعيد نفس الطلب **دون إنشاء مهمة توصيل ثانية**؛ نفس المفتاح لطلب آخر → 409 |
| `POST /orders/:id/refund` | `refunds.execute` (admin فقط) | `{amount?, reason?, idempotencyKey?}` — يُسجَّل فقط عند التنفيذ الفعلي؛ إعادة المفتاح تعيد نفس الاسترداد |
| `POST /orders/:id/cancel` | `orders.cancel` | يقبل الآن `{reason?}` — يُحفظ في `cancelReason` + `cancelledAt` |

### 11.6 الأقسام والموظفون
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET/POST/PATCH/DELETE /admin/departments` | `departments.manage` | `{nameAr, description?}` — لا يُحذف قسم فيه موظفون (400)؛ تكرار الاسم → 409 |
| `GET /admin/employees` `POST /admin/employees` | `employees.manage` | `{userId, jobTitle, departmentId?, managerId?, hireDate?}` — سجل واحد لكل مستخدم (تكرار → 409)؛ القائمة تعيد اسم المستخدم والقسم |
| `GET /admin/employees/:id` `PATCH /admin/employees/:id` | `employees.manage` | `{jobTitle?, departmentId?, managerId?, hireDate?, accountStatus?: active\|suspended\|terminated}` — لا يجوز أن يكون الموظف مدير نفسه (400) |
| `POST /admin/employees/:id/reset-password` | `employees.manage` | `{newPassword (≥6)}` — إعادة تعيين آمنة (bcrypt) |
| `GET /admin/employees/:id/activity` | `employees.manage` | سجل نشاط الموظف (إنشاء/تحديث/إعادة كلمة مرور) |

### 11.7 الصلاحيات الجديدة (تُضاف لقائمة §1)
`badges.view/manage`, `tickets.create/view/manage/assign`, `vendor_team.manage`, `tasks.manage`, `ops.view`, `ads.create/view/manage`, `myorders.view`, `employees.manage`, `departments.manage`, `refunds.execute`. العميل/التاجر/المندوب يملكون افتراضيًا: `badges.view`, `tickets.create/view`, `ads.view`, `myorders.view` (+ التاجر: `vendor_team.manage`, `ads.create`). الباقي admin (أو دور مخصص يمنحه أحمد من لوحة الأدوار).
**الجولة 14 (B2 — الاستردادات والمحفظة):** `refunds.create`, `refunds.view`, `refunds.cash_proof`, `wallet.view` — العميل: الثلاثة الأولى + `wallet.view`؛ التاجر: `refunds.view` + `refunds.cash_proof` + `wallet.view`؛ المندوب: `wallet.view`؛ `refunds.execute` (اعتماد/رفض/اعتماد نقدي) admin فقط كما كان.

### 11.8 الخرائط والإحداثيات — قرار أحمد 2026-11-25 21:50 («مش هادخل بطاقات خالص»)
- **Google Maps مرفوض تمامًا: لا يوجد أي خانة مفتاح Google Maps ولا أي إعداد مفتاح خرائط في هذا الـ API أو الباك إند — ولن يُضاف.** لا ترسل أي مفتاح خرائط ولا تطلبه.
- **الجغرافيا PostGIS فقط** (بلا أي مفتاح خارجي) عند الحاجة لاستعلامات مكانية لاحقًا.
- **إحداثيات التاجر:** `POST /vendors` يقبل اختياريًا `lat`/`lng` (أرقام عشرية، nullable) — تُجمع عند تسجيل التجار الحقيقيين وتظهر في قراءة التاجر العامة. الواجهة ترسم الخريطة داخليًا من إحداثيات مركز المدينة فقط دون أي مكتبة خارجية.

## 12. ملاحظات لفريق الواجهة

- **أسماء الحقول:** تعذّر فحص مفاتيح `localStorage` في الواجهة الحالية من هنا (كود الـ Space مع فريق الواجهة، وليس في هذا المجلد) — لذا **لا يوجد تأكيد لتعارض أسماء**؛ العقد أعلاه هو المرجع، وأسماء الحقول الأساسية: `paymentDetails: {bankAccount, wallets: {vodafone, etisalat, orange}, instapay}` — انتبه: مفاتيح المحافظ هي `vodafone` / `etisalat` / `orange` (وليس `vodafoneCash` أو `vodafone_cash`)، وطريقة الدفع تُرسل كـ `paymentMethod: "vodafone_cash"` إلخ. `vendorPaymentDetail` (مفرد) في الطلب/الحجز مقابل `paymentDetails` (جمع) في ملف التاجر. حالات الطلب/الحجز بالإنجليزية كما في §5/§6 (وليس بالعربية).
- **النقاط والمكافآت (أحمد 2026-11-25 20:16): مخفية تمامًا** — لا توجد أي endpoints للولاء/النقاط في هذا الـ API، والإعداد `loyalty.visible=false` تحت تحكم المالك فقط.
- **الأصوات وصور القوائم وعنوان التطبيق («المنصة الخدمية - ديرب نجم»):** أمور واجهة فقط، لا علاقة لها بالـ API.
- **بيانات تجريبية:** حسابات الـ seed في `README.md` — غيّر كلمات المرور و`JWT_SECRET` قبل أي نشر.

## 13. التوصيل الكامل للواجهة (2026-11-27) — endpoints المضافة/المعدّلة

### 13.1 المصادقة بالإيميل + التفعيل (جديد)
| Method | Path | Auth | Body → Response |
|---|---|---|---|
| POST | `/auth/register-email` | public | `{fullName, email, password≥6}` → `{id, email, fullName, devOnly:true, code, note}` — **لا يُرجع token** قبل التفعيل. الكود 6 أرقام، 10 دقائق، يُرجع في الرد (dev فقط — لا مزود إيميل بعد، والتطبيق يعرضه على الشاشة موسومًا «تجريبي» كما كان) |
| POST | `/auth/verify-email` | public | `{email, code}` → `{id, phone, email, fullName, role, token, mustChangePassword}` — يفعّل الحساب |
| POST | `/auth/resend-code` | public | `{email}` → كود جديد (نفس شكل register-email) |
| POST | `/auth/login-email` | public | `{email, password}` → نفس شكل verify-email؛ **401 قبل التفعيل** |
| POST | `/auth/change-password` | JWT | `{currentPassword, newPassword≥6}` → `{changed:true}` — يقبل كلمة المرور المؤقتة كـ current، ويصفّر `mustChangePassword` |
| POST | `/auth/employee-login` | public | `{employeeId, password}` → `{..., token, mustChangePassword, employeeId, jobTitle}` — الدخول بالاسم من قائمة الموظفين |
| GET | `/auth/employees` | public | `[{id, fullName}]` — أسماء فقط لقائمة «دخول الموظف» (الحسابات النشطة) |
| GET | `/auth/me` | JWT | الآن `{id, phone, email, fullName, role, status, emailVerified, mustChangePassword}` |

- `POST /auth/login` (الهاتف) لم يتغير سلوكه، لكن رده الآن يشمل `email` و`mustChangePassword`.
- `User.phone` أصبح nullable (حسابات الإيميل فقط بلا هاتف)؛ `User.emailVerified` + `User.mustChangePassword` جديدان (افتراضي false).
- `OtpCode` أعيد استخدامه لأكواد الإيميل: `phone` nullable + `email` nullable + `purpose='activation'`.

### 13.2 التجّار: الشروط والعمولة + الإشعارات (جديد/معدّل)
| Method | Path | Auth/perm | Notes |
|---|---|---|---|
| GET | `/vendors?status=` | public | فلتر جديد بالحالة (`pending` لقائمة اعتماد المالك) |
| GET | `/vendors?ownerId=` | public | **جديد (المرحلة 2):** فلتر بمالك النشاط — «طلباتي» عند صاحب النشاط |
| GET | `/vendors/:id` | optional JWT | **إصلاح:** كان يتجاهل الطالب؛ الآن المالك والأدمن يحصلان على `paymentDetails` الكاملة، والضيف على أسماء الطرق فقط |
| DELETE | `/products/:id` | `products.delete` | **جديد (المرحلة 2):** حذف منتج — الخادم يتحقق أن الحاذف مالك نشاط المنتج (403 لغيره) |
| PATCH | `/vendors/:id/terms` | `subscriptions.manage` (admin) | **جديد — خطوة 2 من الاعتماد:** `{commissionPercent? (0–100), planId?, amountMonthly?}` — يضبط العمولة (مالك فقط حتى لو 0%)؛ `planId` يشترك التاجر في الباقة؛ `amountMonthly` يجد أو ينشئ باقة بذلك المبلغ الشهري ويشترك التاجر فيها. يعيد `{vendor, subscription, plan}` + سجل تدقيق `vendor.terms_set` + إشعار لصاحب النشاط |
| PATCH | `/vendors/:id/status` | `vendors.approve` | الآن يكتب سجل تدقيق `vendor.<status>` + **يشعر صاحب النشاط** |
| POST | `/vendors` | `vendors.create` | الآن **يشعر كل الأدمن** (طلب انضمام — `data.actionKind='vendor_approval'`) |

- `Vendor.commissionPercent` (decimal 5,2، افتراضي 0) + `Vendor.description` + `Vendor.hours` حقول جديدة.
- **المرحلة 2 (2026-11-27):** `Vendor.phone` (nullable) + `VendorDto.phone` (اختياري، بصيغة `01 + 9 أرقام` — غير المطابق يُرفض 400)؛ الـ seed يخزّن هاتف كل نشاط تجريبي فيه أيضًا (ويبقى في `paymentDetails.wallets.vodafone` كما كان). **الموافقة على التاجر ترقّي مالكه من `customer` إلى `vendor`** (في `setVendorStatus` عند `approved` — لا يمسّ أدمن ولا صاحب دور مخصص؛ سجل تدقيق `user.promoted_to_vendor`) فيحصل فورًا على `products.create/update/delete` + `vendors.update_own` لنشاطه هو فقط. **إصلاح أمني:** كانت `effectivePermissions()` تحلّ الدور من حمولة الـ JWT القديمة لا من قاعدة البيانات — فتاجر وُوفق عليه أثناء جلسة مفتوحة كان يبقى بصلاحيات زبون (403 على إضافة منتج) حتى يعيد الدخول؛ الآن الدور والدور المخصص والنطاق تُقرأ كلها من مستخدم قاعدة البيانات، والـ JWT يحدد الهوية فقط (اكتشفه الـ E2E).
- `Product.oldPrice` (nullable) جديد — السعر قبل الخصم (يُعرض مشطوبًا).
- `GET /products` (public، `?vendorId=`) جديد — كتالوج المنتجات الكامل لتمهيد الواجهة.

### 13.3 المناديب: إقرار GPS (جديد)
- `POST /couriers/register` يتطلب الآن `gpsAcknowledged: true` (غيابه/خطأه → 400). `Courier.gpsAcknowledged` + `gpsAckAt` جديدان. التسجيل **يشعر كل الأدمن** (`actionKind='courier_approval'`).

### 13.4 الإعلانات: الدفع عند الإنشاء (جديد)
- `POST /ads` يقبل اختياريًا `paidAmount` — عند تمريره يُسجَّل `paidAt=now` (الدفع أثناء الإنشاء، والإعلان يبقى مخفيًا حتى اعتماد المالك). `AdCampaign.paidAmount` + `paidAt` جديدان.
- `POST /ads` الآن يشعر الأدمن (`actionKind='ad_review'`)؛ `POST /ads/:id/review` يشعر صاحب النشاط بالنتيجة.

### 13.5 الموظفون: كلمات المرور المؤقتة (جديد)
| Method | Path | Notes |
|---|---|---|
| POST | `/admin/employees/with-user` | `employees.manage` — `{fullName, phone, email?, jobTitle, departmentId?, managerId?, hireDate?}` → ينشئ حساب المستخدم + سجل الموظف معًا، ويعيد `{employee, tempPassword}` — كلمة المرور `Diarb-Temp-####` تُعرض **مرة واحدة**، وتفرض التغيير عند أول دخول |
| POST | `/admin/employees/:id/temp-password` | `employees.manage` — يصدر مؤقتة جديدة (القديمة تتوقف) ويعيد `{tempPassword}` مرة واحدة |
| POST | `/admin/employees/:id/reset-password` | الآن يضبط أيضًا `mustChangePassword=true` |

### 13.6 إشعارات + تدقيق (جديد/معدّل)
- `GET /notifications/unread-count` (JWT) → `{unread}` — عدّاد جرس المالك.
- إشعارات جديدة: طلب انضمام تاجر، طلب انضمام مندوب، إعلان جديد، نتيجة مراجعة إعلان، اعتماد تاجر، تحديد شروط تاجر. `data.actionKind` يحدد زر الإجراء في الواجهة (`vendor_approval` / `courier_approval` / `ad_review` / `vendor_terms`).
- سجلات تدقيق جديدة: `vendor.approved/rejected/...`، `vendor.terms_set`، `order.payment_confirmed`، `booking.payment_confirmed`.

### 13.7 إصلاحات
- `POST /bookings/:id/confirm-payment`: كان عليه ديكوراتورا صلاحية متداخلان (الثاني يلغي الأول بصمت) — الآن ديكوراتور واحد `bookings.confirm_payment`. سلوك الـ 403 لغير المالك لم يتغير (يأتي من الخدمة).
- رسوم التوصيل في الـ seed أصبحت جدول أحمد الثابت: مدينة 15 / قرى قريبة 25 / قرى بعيدة 35 / عزبة 45 جنيه، والافتراضي 15. (كان 10/20/25 — فحصا الـ E2E الخاصان بالإجمالي حُدّثا: إجمالي الطلب 255 بدل 250، ورسوم my-orders 15 بدل 10.)

### 13.8 الـ seed الموسّع (تشغيل جديد)
- **الأمر:** `bash setup.sh` من مجلد الـ backend (يعيد بناء الخادم ويشغّله مع `SEED=true`)؛ الـ seed يعمل فقط عندما يكون جدول `users` فارغًا. لقاعدة جديدة: احذف قاعدة `diarbnegm` وأعد إنشاءها ثم شغّل `setup.sh`.
- **المحتوى الآن:** 18 قسمًا + **41 تاجرًا** (كتالوج التطبيق التجريبي الكامل BIZ_SEED — 37 نشاطًا — + 4 تجار الـ E2E الأربعة) + **25 منتجًا** (PROD_SEED الـ 22 + 3 منتجات الـ E2E) بصورهم + **9 موارد قابلة للحجز** (ملعب + 3 طاولات + 3 أطباء + قاعة بعر بون 3000) + المندوب والباقات والرسوم والإعدادات كما قبل.
- حساب المالك في الـ seed: الهاتف `01000000000` / كلمة المرور من متغير البيئة `OWNER_PASSWORD` (وفي التطوير المحلي فقط عند غيابه تُولَّد كلمة عشوائية تُطبع مرة في سجل الإقلاع `[seed]`؛ وخارج التطوير يرفض الـ seed الإقلاع) **و** الإيميل `ahmed99220022@gmail.com` (نفس كلمة المرور، مفعّل) — ويقبل الدخول أيضًا بالمعرف `admin`. غيّر كلمة المرور و`JWT_SECRET` قبل أي نشر.
- ترتيب الـ seed: أنشطة الكتالوج أولًا ثم تجار الـ E2E (ليبقى `GET /vendors` بترتيب الأحدث أولًا متوافقًا مع بحث الـ E2E بالاسم).

### 13.9 CORS
`origin: true` (يعكس أي origin) — يسمح بـ origin معاينة الـ Space وlocalhost للاختبار. يُقيَّد في الإنتاج لنطاق التطبيق.

### 13.10 المرحلة 3 — الطلبات / الحجوزات / التوصيل / رسوم الأماكن (2026-11-27)
**جديد:**
| Method | Path | Auth/perm | Notes |
|---|---|---|---|
| GET | `/delivery-fees` | public | **جديد:** رسوم التوصيل النشطة مرتبة بالرسوم — `{placeName, fee}` — للواجهة قبل الدخول (المدينة 15 / قرى قريبة 25 / قرى بعيدة 35 / عزبة 45) |
| GET | `/deliveries/vendor` | `deliveries.assign` | **جديد:** توصيلات طلبات صاحب النشاط نفسه (الأدمن يرى الكل) — مُثراة بـ `orderNumber`/`vendorName`/`total`/`courierName` |

**معدّل:**
- `GET /orders` الآن يضم `items` (سابقًا كان يرجع الطلب بلا أصناف).
- `GET /deliveries/pool` و`GET /deliveries/mine` و`GET /deliveries/available-couriers` و`GET /couriers` الآن **مُثراة**: التوصيلة تحمل `orderNumber`/`vendorName`/`vendorId`/`total`/`paymentMethod`/`courierName`، والمندوب المتاح يحمل `name`/`phone` من المستخدم.
- `PATCH /couriers/:id/approve` عند الاعتماد **يرقّي المستخدم من `customer` إلى `courier`** (فقط إن كان دوره `customer` وبلا دور مخصص — لا يمسّ أدمن/تاجر/موظف؛ سجل تدقيق `user.promoted_to_courier` + إشعار لمسؤول التوصيل «تم اعتماد حساب التوصيل»).
- `POST /orders/:id/confirm-payment` / `POST /bookings/:id/confirm-payment` يعيدان **201** (الافتراضي في Nest لـ POST) لا 200 — والواجهة تقبل الاثنين.
- `PATCH /orders/:id/status` إلى `confirmed`/`preparing` لطلب COD (`paymentStatus='pending_cod'`) بلا توصيلة **ينشئ التوصيلة** في الحوض تلقائيًا (مرة واحدة فقط).
- `GET /vendors/:id/payment-methods` **إصلاح:** كان يستدعي `getVendor()` بلا طالب فيرجع العرض العام بلا `paymentDetails`، فكانت الطرق المتاحة دائمًا `['cash_on_delivery']` فقط لكل تاجر — الآن يستخدم `getVendorRaw(id)` فيرجع طرق التاجر المسجلة فعلًا.

### 13.11 المرحلة 4 — متابعة أحمد 2026-11-27 (دخول المالك / كلمات المرور / بيانات الدفع / تعيين موظفين / دليل المالك)
**دخول المالك:**
- `POST /auth/login-email` يقبل الآن المعرف `admin` كاسم مستخدم بديل عن الإيميل — يحلّ إلى حساب المالك (الإيميل `ahmed99220022@gmail.com`، الدور `admin`). أي قيمة أخرى تُعامل كإيميل كما قبل. (حقل `email` في الـ DTO أصبح `@IsString()` بدل `@IsEmail()` لهذا السبب.)
- كلمة مرور المالك: تُقرأ من متغير البيئة `OWNER_PASSWORD` وتُحفظ bcrypt-hashed فقط؛ **لا تُخزَّن نصًا صريحًا في أي ملف**. عند غياب المتغير يرفض الـ seed الإقلاع خارج التطوير المحلي (وفي التطوير المحلي تُولَّد كلمة عشوائية تُطبع مرة في سجل الإقلاع `[seed]`). الـ seed يطبّق المتغير على حساب المالك الموجود عند كل إقلاع (upsert — بلا إعادة ضبط للقاعدة) عبر `applyOwnerPassword()` في `main.ts`. عند النشر يُضبط `OWNER_PASSWORD` كمتغير بيئة على المضيف.

**تغيير كلمة المرور للجميع:** `POST /auth/change-password` (موجود) — `{currentPassword, newPassword}` (الجديد 6 أحرف على الأقل)؛ يقبل الحالية المؤقتة أيضًا ويصفّي `mustChangePassword`. الواجهة مربوطة به من بطاقة «حسابي وصلاحياتي» (زر «تغيير الرقم السري») لكل الأدوار.

**بيانات دفع التاجر:** `PATCH /vendors/:id/payment-details` (موجود، `vendors.update_own`) — `{paymentDetails: {bankAccount?, wallets?: {vodafone?, etisalat?, orange?}, instapay?}}`؛ الخدمة ترفض 403 إن لم يكن التاجر ملكًا للمتصل. الواجهة (تبويب «بيانات الدفع الخاصة بي») تحفظ عبره وتقرأ القيم الحالية من `GET /vendors/:id` (المالك نفسه يرى التفاصيل الكاملة).

**تعيين موظفين من أي مستخدم مسجل:** `POST /admin/employees` (`employees.manage`) — `{userId, jobTitle, departmentId?, managerId?, hireDate?}` ينشئ سجل موظف لمستخدم موجود (409 إن كان له سجل)؛ ثم `POST /admin/users/:id/assign-role` (`admin.roles`) — `{customRoleId, scopeVendorId?}` يمنح الدور المخصص بصلاحياته الحبيبة؛ **إلغاء الدور: نفس الـ endpoint بـ `{customRoleId: null}`** — يُصفّي العمود صراحةً (إصلاح: كان `?? undefined` فيترك الدور القديم)، وسجل التدقيق يصبح `user.role_revoked` بدل `user.role_assigned`.

**دليل المالك + البحث (جديد):**
| Method | Path | Auth/perm | Notes |
|---|---|---|---|
| GET | `/admin/users/search?q=` | `admin.users` | بحث جزئي غير حساس لحالة الأحرف في الاسم أو الإيميل أو الهاتف (حد أدنى حرفان، 50 نتيجة) — يرجع صفوف المستخدمين الآمنة + `customRoleName`؛ رقم الهاتف يطابق أيضًا رقم التواصل التجاري للتاجر (`vendors.phone`) |
| GET | `/admin/users/:id/details` | `admin.users` | ملف كامل: `user` + `role` (الأساسي + الدور المخصص + صلاحياته + `scopeVendorId`) + `employee` (المسمى/القسم/الحالة) + `vendors[]` (الحالة + `commissionPercent` + طرق الدفع بالأسماء فقط + `subscription` الأحدث: الخطة/المبلغ الشهري/الحالة/التواريخ/`graceUntil`) + `courier` + `activity` (عدادات + آخر 10: طلبات/حجوزات/تذاكر/إعلانات) |
- `POST /deliveries/:id/reject` **إصلاح:** كان يضبط `d.courierId = undefined` فيتجاهل TypeORM الحفظ الصامت فيبقى الرفض بلا أثر (التوصيلة تظل مسندة) — الآن `= null`. (تطلب تغيير نوع العمود: `Delivery.courierId` أصبح `@Column({type:'uuid', nullable:true}) courierId?: string | null` — النوع الصريح `uuid` ضروري وإلا فشل الإقلاع بـ `DataTypeNotSupportedError`.)
- صياغة الإشعارات بلا كلمات الأدوار: «طلب انضمام مندوب جديد» → «طلب انضمام مسؤول توصيل جديد»، «التاجر أكد استلام دفعة الطلب» → «صاحب النشاط أكد استلام دفعة الطلب»؛ وأسماء الـ seed: «عميل تجريبي» → «مستخدم تجريبي»، «مندوب تجريبي» → «مسؤول توصيل تجريبي».
- **ملاحظة (خارج نطاق المرحلة 3، لم يُغيَّر):** النمط نفسه `= undefined` + `save()` موجود مسبقًا في `src/ops/ops.module.ts` (`v.revokedAt`/`v.revokeReason`، `t.resolvedAt`/`t.closedAt`) — يتجاهل الحفظ الصامت هناك أيضًا.

### 13.12 حزمة إصلاحات عيوب الاختبار الحي — 2026-11-28 (D2 / D3 / D-ADS / D-ADDR / D-AVAIL / D1 / D-GPS + minors)
طرق الدفع هي الأربع فقط في الاتجاهين (نقدي، محفظة، إنستا باي، حساب بنكي)؛ أي طريقة أخرى تعيد `400 {error: "UNSUPPORTED_PAYMENT_METHOD"}`. لا توجد بوابة دفع.

**D2 — الجلسة تحمل الربط الحقيقي:** `POST /auth/login` و`POST /auth/login-email` و`POST /auth/verify-email` و`POST /auth/employee-login` و`GET /auth/me` و`GET /auth/permissions` ترجع الآن — إضافةً إلى الحقول السابقة — `employee: {id, jobTitle, departmentId, accountStatus, hireDate} | null` (سجل الموظف المرتبط بالمستخدم، إن وُجد)، و`vendorId: string | null` (النشاط المعتمَد الأول للمالك)، و`vendorIds: string[]` (كل أنشطته)، و`courier: {id, status, availability} | null`. و`GET /auth/me` يرجع أيضًا `permissions: string[]` و`scopeVendorId`. التوكن (JWT) يحمل أيضًا `employeeId` و`vendorId`. **على الواجهة:** إخفاء كل تبويبات/أقسام المالك عن أي جلسة فيها `employee != null` وليس لها صلاحيات المالك؛ وتقييد لوحة التاجر بـ `vendorId` الواحد (لا مبدّل أنشطة عابر).

**D3 — إعادة التفعيل الكاملة:** `POST /subscriptions/:id/mark-cash-paid` يفعّل الآن الاشتراك **و** النشاط معًا (كان يترك `vendors.status='suspended'` فيبقى الطلب محظورًا). و`POST /subscriptions/vendor/:vendorId/reactivate` (`subscriptions.manage`) — جديد — يعيد التفعيل الكامل دفعة واحدة (نشاط + اشتراك + إلغاء السماح؛ وإن انتهت المدة يعيدها من اليوم + شهر) ويرجع `{vendor, subscription}`. و`POST /subscriptions/:id/extend-grace` يعيد تفعيل النشاط الموقوف أيضًا. و`PATCH /vendors/:id/status` إلى `approved` يصفّي تعليق الاشتراك أيضًا.

**D-ADS — الإعلانات المجانية تظهر:** `GET /ads/active` (عام) يخدم أي إعلان معتمَد داخل نافذة تواريخه بغض النظر عن الدفع — الموافقة هي البوابة الوحيدة؛ أُصلحت مقارنة التواريخ لتكون آمنة النوع (أعمدة `date` قد تصل ككائنات `Date`)، وأُضيف `isFree: boolean` لكل إعلان في الرد. **تنبيه للواجهة:** مزامنة `GET /ads` (الخاصة بلوحة الإدارة/التاجر — ترجع إعلانات المتصل فقط لغير المالك) كانت **تستبدل** قائمة الإعلانات العامة (`S.adCampaigns`) فتختفي إعلانات التجار الآخرين من الرئيسية والأقسام لكل مستخدم مسجَّل — لا تستبدل القائمة العامة بنتيجة `GET /ads`؛ ادمجها أو احتفظ بقائمتين منفصلتين.

**D-ADDR — العناوين محفوظة على الخادم:** `GET /addresses` و`POST /addresses` و`PATCH /addresses/:id` و`DELETE /addresses/:id` موجودة وتعمل (كل عنوان: `label` — البيت/العمل — + `isDefault` + `city`/`area`/`street`/`building`/`floor`/`apartment`/`phone`). **السبب الحي:** الواجهة كانت تنشئ العنوان على الخادم عند الدفع فقط ولا **تقرأ** `GET /addresses` أبدًا عند تسجيل الدخول — فتختفي العناوين بعد الخروج/الدخول. **على الواجهة:** اجلب `GET /addresses` بعد كل تسجيل دخول واعرضها في «عناويني» وفي الدفع؛ لا تعتمد على النسخة المحلية وحدها.

**D-AVAIL — حالة توفر واحدة:** التوفر الفعلي = لا توصيلة نشطة (`accepted`/`picked_up`/`on_way`) **و** العلم المخزَّن `available`. `GET /couriers` (قائمة الفريق) و`GET /deliveries/available-couriers` يرجعان الآن `availability` الفعالة + `hasActiveDelivery: boolean` (ويُشفى العلم القديم تلقائيًا — إلا إن كان إيقافًا يدويًا من المندوب نفسه). وكل مسار يُنهي توصيلة يحرّر المندوب: `PATCH /deliveries/:id/status` → `delivered`، و`PATCH /orders/:id/status` → `delivered`، و`POST /orders/:id/cancel` (يلغي التوصيلة أيضًا). التبديل اليدوي `PATCH /couriers/me/availability` يبقى محترمًا (لا يُشفى).

**D1 — مبلغ الاشتراك المعتمَد:** كل كائن تاجر يرجعه الـ API (`GET /vendors`, `GET /vendors/:id`, `POST /vendors`, `PATCH /vendors/:id/status`, `PATCH /vendors/:id/terms`, `PATCH /vendors/:id/payment-details`) يحمل الآن `subscriptionAmount: number | null` (سعر خطة أحدث اشتراك — المبلغ الذي اعتمده المالك، مثل 500 — أو `null` بلا اشتراك) + `commissionPercent` + `subscriptionStatus` + `subscriptionEndsAt` + `subscriptionPlanName`. و`GET /subscriptions/vendor/:vendorId` يرجع الاشتراك + `amountMonthly` + `planName`. **على الواجهة:** لا تستخدم قيم `tier` المكتوبة محليًا لكل قسم (مثل 350) كمبلغ اشتراك — اقرأ `subscriptionAmount` من كائن التاجر.

**D-GPS — موقع المندوب الحي:** `POST /couriers/me/location` (جديد، JWT المندوب نفسه) — الجسم `{lat: number (-90..90), lng: number (-180..180)}` — يرجع سجل المندوب مع `lat`/`lng`/`lastLocationAt`. و`GET /couriers` و`GET /deliveries/available-couriers` و`GET /couriers/me` ترجع `lat`/`lng`/`lastLocationAt` لكل مندوب. المصدر: geolocation API في المتصفح (مجاني، بلا مفتاح ولا بطاقة).

**Minors (خادم):**
- التدقيق: `GET /admin/audit-log` يرجع كل إدخال مع `actorName` (مخزَّن عند الكتابة، ويُحلّ عند القراءة للصفوف القديمة).
- إعادة تعيين كلمة مرور أي مستخدم: `POST /admin/users/:id/reset-password` (جديد، `admin.users`) — يرجع `{userId, fullName, tempPassword, mustChangePassword: true}` مرة واحدة؛ المستخدم يغيّرها عند الدخول التالي.
- النقد في الاتجاهين: طلبات العملاء تقبل `cash_on_delivery` / `cash_on_site` (التاجر يؤكد بالحالة)؛ و`POST /subscriptions/vendor/:vendorId/commission-cash-paid` (جديد، `subscriptions.manage`) — الجسم `{amount, method?}` (`cash` افتراضيًا؛ أو `wallet`/`instapay`/`bank_transfer`) — يسجّل دفعة عمولة من التاجر للمالك ويرجع `{vendorId, amount, method, paidAt, commissionPercent}`.
- مدة الحجز: `POST /bookings` يرجع الآن `durationMinutes` + `unitPrice` مع الحجز؛ و`GET /resources/:id/availability` يرجع `slotMinutes` (الطبيب: 30) + `dayPricePerUnit` + `nightPricePerUnit` + `nightFromHour` — **على الواجهة:** ارسم خانات بطول `slotMinutes` لا بطول الساعة (خانة «2–3 م» كانت تسمية ساعة بينما الحجز 30 دقيقة).
- سعر الملعب: المورد له الآن سعر نهاري `pricePerUnit` وسعر ليلي `nightPricePerUnit` من `nightFromHour` (افتراضي 18) — الـ seed: 150 نهارًا / 200 ليلًا (مطابق للمنتجين). و`PATCH /resources/:id` (جديد، `resources.create`) يحدّث السعر/الساعات/التفعيل — لتصحيح سعر حي بلا إعادة seed.
- **خارج نطاق الخادم (للواجهة):** D4 (مبدّل الأنشطة العابر — الخادم يرفض 403 أي كتابة في نشاط لا يملكه المتصل)، وD-SCOPE (نطاق «طلبك الجاري»/الإشعارات للمستخدم الحالي)، وD-TOTAL (عدم مضاعفة رسوم التوصيل في العرض).

**مؤكد سلوكه في المرحلة 3 (بلا تغيير كود):** `POST /orders` يحسب الرسوم من `place` (مطابقة تامة لاسم المكان وإلا الافتراضي 15)، يخصم المخزون (400 عند النقص)، ويرجع `vendorPaymentDetail` للطريقة المختارة فقط؛ `confirm-payment` غير قابل للتكرار بـ `idempotencyKey` (إعادة نفس المفتاح ترجع نفس الطلب بلا توصيلة ثانية؛ نفس المفتاح لطلب آخر → 409)؛ `POST /bookings` يرفض COD/cash_on_site (400) وأي طريقة دفع خارج الأربع طرق (400 `UNSUPPORTED_PAYMENT_METHOD`) وخارج ساعات العمل (400)، والحجز المزدوج → 409 (معاملة + فهرس فريد جزئي)؛ `GET /couriers/me` يرجع **200 بجسم فارغ (null)** عند غياب المندوب لا 404؛ `POST /deliveries/:id/assign` يضبط `courierId` ويبقي الحالة `pending` (عرضٌ على المندوب).

### 13.13 حزمة إصلاحات الجولة الثانية — 2026-11-28 (إعادة اختبار حي: D-ADS، خانات محجوزة، سعر الملعب، D-GPS، D2، نماذج، فتح الطلب، رأس اللوحة، كل الإعلانات، عدّاد المستخدمين، حذف المالك)

**R2 — الإعلان المجاني ليس «ممولًا»:** `GET /ads/active` يرجع الآن `sponsored: false` + `isFree: true` للإعلان المجاني (سعر الباقة 0 ولا دفعة مسجلة)، و`sponsored: true` للمدفوع (سعر الباقة > 0). **على الواجهة:** انقل `isFree`/`sponsored` من الرد في كل مسارات التحويل (إقلاع + `srvAdToPublic`)، واعرض المجاني بوسم «إعلان» بلا شارة «عدادات تجريبية»، والمدفوع بوسم «ممول»؛ ولا تضع عنوان «إعلانات ممولة» على مجموعة فيها إعلان مجاني.

**R1 — الإعلان المجاني في «الإعلانات المبوبة»:** السبب الحي: قسم المبوبة كان يعرض الإعلانات المعتمدة من القائمة المحلية `S.listings` فقط (لا تصل للضيف/المتصفحات الأخرى)، بينما إعلانات الخادم تظهر عبر `adsCatHTML` بوسم «ممول». **على الواجهة:** ادمج في `listingsExtraHTML` الإعلانات المعتمدة من الخادم (`S.adCampaigns` بالقسم المطابق) مع القائمة المحلية (بلا تكرار عبر `serverAdId`)، واعرضها للجميع بلا «(أنت)».

**R3 — الخانة المحجوزة تظهر محجوزة:** `GET /resources/:id/availability?date=` يرجع `bookedStartTimes` (حالات `confirmed` + `awaiting_payment_confirmation`) — موجود من الجولة الأولى. **على الواجهة:** شبكة الخانات (ملعب/طبيب/طاولة) يجب أن تجلب التوافر قبل الرسم وتعطّل الخانات المحجوزة («محجوزة بالفعل») بدل انتظار رفض التأكيد؛ وأبطل كاش التوافر فور إنشاء حجز.

**R4 — سعر الملعب:** محرك الأسعار صحيح أصلًا (`unitPriceFor`: نهاري `pricePerUnit`، ليلي `nightPricePerUnit` من `nightFromHour`؛ الـ seed: 150/200) — والصف الحي القديم مسطّح 200 لأنه زُرع قبل الإصلاح. **على الواجهة:** أضف تبويب مالك «أسعار موارد الحجز» في لوحة التحكم (مجموعة «الأنشطة والاشتراكات») يعرض كل مورد مع سعره النهاري/الليلي وبداية الليل ويحفظ عبر `PATCH /resources/:id` (`resources.create` — المالك فقط عمليًا)؛ وقدّر سعر التأكيد من رد التوافر (`dayPricePerUnit`/`nightPricePerUnit` حسب الساعة) لا من `pricePerUnit` المسطّح. **تصحيح بيانات حي مطلوب في إعادة الاختبار:** عدّل صف الملعب الحي إلى 150 نهارًا / 200 ليلًا من التبويب الجديد (لا تعديل مباشر في قاعدة البيانات).

**R7 — الموظف يفتح أي طلب/حجز:** `GET /orders/:id` يسمح الآن للموظف أثناء الخدمة (`employeeId` في الـ JWT) بقراءة أي طلب (الحارس ما زال يتطلب `orders.view`)؛ و`GET /bookings/:id` (جديد، `bookings.view`) بنفس القاعدة. **على الواجهة:** `w4OpsShowOrder`/`w4OpsShowBooking` يجلبان من الخادم عند غياب المرآة المحلية بدل رسالة «تعذّر العثور … في المرايا المحلية».

**R11 — حذف المالك النهائي (جديد):**
- `DELETE /vendors/:id` (`vendors.manage`) — يحذف النشاط وكل ما تحته في معاملة واحدة: منتجات، موارد + حجوزاتها، اشتراكات، إعلانات، فريق النشاط، تحققات/مخالفات، وطلباته (مع بنودها وسجل حالتها وتوصيلاتها وتأكيدات دفعها). حساب المستخدم يبقى؛ وإن كان دوره `vendor` بلا أنشطة أخرى يعود `customer`. يرجع `{deleted: true, vendorId, nameAr}` + سجل تدقيق + إشعار للمالك السابق.
- `DELETE /couriers/:id` (`couriers.manage`) — يحذف سجل المندوب؛ توصيلاته السابقة تفقد الربط (`courierId → null`) مع بقاء سجلها؛ حساب المستخدم يبقى (والدور يعود `customer` إن كان `courier` بلا سجل آخر).
- `DELETE /ads/:id` (`ads.manage`) — يحذف الحملة نهائيًا + سجل تدقيق.
- كلها 403 لغير المالك (يُتحقق في `test-e2e.py`).

**R13 — اختبار jest:** `test/app.e2e-spec.ts` القديم (Hello-World) استُبدل باختبار دخان HTTP ضد الـ API المحلي (`/health`، `/`، `/categories`، `/ads/active`، `/delivery-fees`) — لأن `@nestjs/typeorm` v11 ESM-only ولا يحمّله jest/ts-jest (CJS). يتطلب تشغيل الـ API المحلي أولًا (`bash run-local-e2e.sh`) مثل `test-e2e.py`. `npm run test:e2e` أخضر (5/5).

**ملاحظة على الاختبار المحلي:** `test-e2e.py` يستهلك مخزون منتجات الـ seed عبر التشغيلات المتكررة (مثل «وجبة فراخ مشوية» وصل 0 ففشل إنشاء طلب) — أُعيد المخزون إلى 100 يدويًا بـ SQL قبل التشغيل الأخضر؛ الفجوة في عدم إعادة ضبط المخزون بين التشغيلات، لا في التطبيق.

### 13.14 حزمة الجولة الثانية (ب) — 2026-11-28 (R18 «المشتركين» + إصلاح هشاشة اختبار التدقيق)

**R18 — سجل دفعات الاشتراك/العمولة + «المشتركين»:** كيان جديد `SubscriptionPayment` (جدول `subscription_payments`؛ يُنشأ تلقائيًا عبر `synchronize`): `vendorId`، `subscriptionId?`، `kind` (`subscription` | `commission`)، `amount`، `method` (الأربع طرق فقط)، `paidAt`، `periodStart`/`periodEnd` (شهر الدفعة للاشتراك؛ null للعمولة)، `source` (`live` | `backfill`). تُسجَّل كل دفعة لحظة تسجيلها: `POST /subscriptions/:id/mark-cash-paid` (المبلغ = سعر خطة الاشتراك) و`POST /subscriptions/vendor/:vendorId/commission-cash-paid` (المبلغ المسجَّل). **قبل هذا الجدول** كانت الدفعات سطر تدقيق فقط (`subscription.cash_paid` بلا مبلغ أصلًا؛ و`paidAt` في صف الاشتراك = آخر دفعة فقط) — فكان «إجمالي المدفوع طوال الاشتراك» و«أي الشهور دُفعت» غير قابلين للإجابة من قاعدة البيانات.
- **إعادة بناء التاريخ:** أول استدعاء لنقطة المشتركين يشغّل `backfillSubscriptionPayments()` (مرة واحدة — يحرسه وجود أي صف `source='backfill'`): من سطور التدقيق `subscription.cash_paid` (التاريخ + النشاط؛ المبلغ = سعر الخطة) و`commission.cash_paid` (المبلغ + الطريقة من التفاصيل)، ومن صفوف اشتراكات `paidAt` مضبوطة بلا سطر تدقيق (بيانات الـ seed)؛ إزالة تكرار لكل نشاط + نوع + يوم. **تعديل الجولة الرابعة (§13.16):** أُزيل حارس «مرة واحدة» — كان يمنع إعادة البناء للصفوف اللاحقة؛ الآن يعمل عند الإقلاع وعند كل استدعاء للمشتركين/المستحقات، وتُزال التكرارات مقابل كل الصفوف الموجودة.
- **النقطة الجديدة:** `GET /subscriptions/admin/subscribers?from=YYYY-MM-DD&to=YYYY-MM-DD&q=نص` (`subscriptions.manage`) — ترجع `{subscribers: [...], totals}`. لكل مشترك: النشاط + القسم + اسم/بريد/هاتف المالك، المبلغ الشهري الحالي + اسم الخطة، الحالة، بداية/نهاية الاشتراك الحالي، آخر دفعة وطريقتها، `pattern`/`patternLabel` (`continuous` «مستمر» / `stopped` «اشترك ثم توقف» / `intermittent` «متقطع — شهر وشهر» / `none` «لم يدفع أي اشتراك بعد»)، `paidMonths` (قائمة `YYYY-MM`)، `totalPaidLifetime` (كل دفعات الاشتراك)، `totalCommissionLifetime`، `totalPaidInRange`/`totalCommissionInRange` (ضمن `from`/`to`؛ كل الوقت بدونهما)، `owedMonths`/`owedAmount`، `paymentsInRange` + `commissionInRange` (تفاصيل كل دفعة). **قواعد معلنة:** النمط يُحسب من شهور الدفع من أول شهر اشتراك حتى الشهر الحالي؛ المستحَق = الشهور بلا دفعة في المدى نفسه × المبلغ الشهري الحالي (الإيقاف لا يلغي الدين — هو نتيجة عدم الدفع؛ الحذف وحده ينهيه)؛ `totalMonthly` = مجموع المبالغ الحالية للمشتركين ذوي اشتراك `active` أو `grace`. و`q` يطابق اسم النشاط أو المالك أو بريده أو اسم القسم. و`totals` = `{count, totalMonthly, totalPaidInRange, totalCommissionInRange, totalPaidLifetime, totalOwed}`.
- **إصلاح اختبار:** فحص «audit has user promotion row» كان هشًا — المستخدم المُعاد استخدامه رُقّي في تشغيل سابق فسقط سطره خارج نافذة آخر 200 سطر في سجل التدقيق؛ الفحص الآن يستخدم مستخدمًا جديدًا يُنشأ في التشغيل نفسه ويثبت أن اعتماد نشاطه يكتب سطر `user.promoted_to_vendor` في التدقيق.

### 13.15 حزمة إصلاحات الجولة الثالثة — 2026-11-28 (F1 سعر الحجز، F2 المشتركين، F3 الإشعارات، F6 حذف المالك، F7 الإلغاء، F12 التذاكر، F16 انتماء المندوب، F17 الموقع الحي)

**F1 — مصدر سعر واحد للحجز:** `POST /bookings` يحسب المبلغ دائمًا من المورد (`pricePerUnit` نهارًا / `nightPricePerUnit` من `nightFromHour`، افتراضي 18) حسب ساعة البدء، ويتجاهل أي سعر يرسله العميل (لا يوجد حقل سعر في `CreateBookingDto` أصلًا، والـ whitelist يحذفه إن أُرسل). **سبب العطل الحي:** تبويب «أسعار موارد الحجز» يرسل `dayPricePerUnit` (الاسم الذي يرجعه التوافر) بينما كان `PATCH /resources/:id` يحفظ `pricePerUnit` فقط — فكان حفظ 150 نهارًا لا يصل أبدًا ويبقى المورد على 200 المسطّح. الآن `dayPricePerUnit` مقبول كاسم بديل لـ `pricePerUnit` في الإنشاء والتحديث. وسعر الليل يُطبَّق الآن على أي مورد يحمل سعرًا ليليًا (لا الحقول فقط). و`GET /resources/:id/availability?date=` يرجع إضافةً `priceByHour` (خريطة `"00".."23"` → السعر) من نفس القيم، ليقدّر التبويب من الرد نفسه لا من مصدر ثانٍ (مثل سعر منتج). **تصحيح بيانات حي ما زال مطلوبًا:** صف الملعب الحي ما زال مسطّح 200 (زُرع قبل الإصلاح) — عدّله من تبويب الأسعار إلى 150/200 (الآن الحفظ يصل فعلًا).

**F2 — «المشتركين» حقيقة واحدة:**
- **سبب الخلاف 350 مقابل 500:** كل تغيير شروط (`PATCH /vendors/:id/terms` أو `POST /subscriptions/vendor/:id`) كان **ينشئ صف اشتراك جديدًا**، فصار للنشاط صفان بسعرين مختلفين (مثل خطة قديمة 350 + خطة جديدة 500) وكل عرض يختار «الأحدث حسب `createdAt`» — وقد يختار عرضان صفين مختلفين. الآن: **صف اشتراك حالي واحد لكل نشاط** — تغيير الشروط يحدّث الصف الحالي في مكانه (الخطة/الحالة/نهاية المدة) ويحافظ على `startsAt`. والمبلغ المعتمَد (`subscriptionAmount` في كائن النشاط، و`amountMonthly` في الاشتراك، و`amountMonthly` في تفاصيل المستخدم، و`amount` في المشتركين) يأتي كله من سعر خطة أحدث اشتراك — قيمة واحدة في كل العروض (يثبتها اختبار E2E عبر أربعة عروض).
- `startsAt` = **أول** تاريخ اشتراك (أقدم صف)، لا الأحدث؛ ولم يعد `reactivate` يصفّره إلى «اليوم» عند انتهاء المدة (كان يمحو تاريخ البدء الحقيقي). ولا يكون `null` أبدًا عند وجود اشتراك (احتياطي: أول دفعة، ثم `createdAt`).
- `status` أصبح **حالة الدفع المشتقة من السجل** (`paid`/`owed`/`grace`/`suspended`) بدل حالة صف الاشتراك (كان «نشط» يُقرأ «مدفوع» بلا دفعة)؛ وحالة الصف الخام انتقلت إلى `subscriptionStatus`. و`amount` و`category` و`payments` أسماء مطابقة للعقد (مع بقاء `amountMonthly`/`categoryName`/`paymentsInRange` للتوافق).
- إعادة البناء (backfill) تأخذ مبلغ دفعة ما قبل السجل من **سعر خطة صف الاشتراك الذي يشير إليه سطر التدقيق نفسه** (`resourceId` = معرّف الاشتراك)، لا من الخطة الحالية (كان يضخّم المدفوع التاريخي بسعر اليوم).
- النمط يعمل فعلًا: `intermittent` (دفع شهر، غياب شهر، دفع شهر) و`stopped` (دفع ثم توقف) — ثُبتا بمسبار تاريخي محلي (14/14)؛ و`owedMonths` يحسب كل الشهور بلا دفعة من أول شهر اشتراك حتى الشهر الحالي شاملًا.

**F3 — نطاق الإشعارات:** `GET /notifications` يرجع فقط إشعارات معرّف المستخدم الفعلي، وبيانات الإجراءات (`data.actionKind`) تظهر **للمالك فقط** — وتُحذف من الرد لغير المالك حتى لو كان الصف المخزّن يحملها. وإشعار الموافقة الخاص بالناشر نفسه لم يعد يُخزَّن بـ `actionKind` أصلًا (الموافقة/الرفض للمالك فقط). و**جديد: `POST /auth/impersonate`** (المالك فقط، `{employeeId}`) — يصدر توكن **لمستخدم الموظف نفسه**، فجلسة «تصرّف كموظف» ترى جرس الموظف فقط لا جرس المالك (العطل كان أن الواجهة تعيد استخدام توكن المالك لعرض «تصرّف كموظف» فيرجع إشعارات المالك الـ13 بأزرارها). لإنهاء التقمص تتخلص الواجهة من التوكن وتعود لتوكن المالك.

**F6 — حذف المالك النهائي (جديد):** `DELETE /orders/:id` (`orders.delete`) و`DELETE /bookings/:id` (`bookings.delete`) و`DELETE /admin/users/:id` (`admin.users`) — كلها 403 لغير المالك (الحارس + فحص الدور من قاعدة البيانات)، و400 عند محاولة حذف حساب المالك نفسه أو الحساب المتصل حاليًا. الطلب: بنوده + سجل حالته + توصيلته + تأكيدات دفعه تُحذف، والمخزون المحجوز يعود، والمندوب يُحرَّر إن كان بلا مهمة. الحجز: يُحذف الصف فتتحرر الخانة. المستخدم: عناوينه + سجل مندوبه (توصيلاته تُفك) + سجل موظفه ونشاطه + عضويات فرق + طلباته وحجوزاته + أنشطته (الحذف الكامل للنشاط) + تذاكره (وردودها وملاحظاتها) + إشعاراته + رموز OTP؛ والتذاكر/المهام المسندة إليه تُفك (المسند → null) لا تُحذف. **سجل التدقيق لا يُحذف أبدًا** — بل يُكتب فيه `order.deleted` / `booking.deleted` / `user.deleted`.

**F7 — الإلغاء:** لا يوجد مسار بطيء في الخادم — `POST /bookings/:id/cancel` ثلاث قراءات وحفظ واحد، بلا مؤقتات ولا حلقات (بحث في المصدر أكد ذلك)؛ وقياسه محليًا **0.00 ثانية**. تأخر 20–30 ثانية الملاحظ حيًا ليس من الخادم — يرجح أنه سلسلة التحديث بعد الإلغاء في الواجهة (مهمة الواجهة). وأُضيف قياس زمني للإلغاء في `test-e2e.py` (يجب أن يكون < 5 ثوانٍ).

**F12 — التذاكر:** `GET /tickets` و`GET /tickets/:id` يرجعان الآن `senderName` (اسم صاحب التذكرة الحقيقي من حسابه) و`senderEmail` و`bookingCode` (رقم الحجز `BK-...` لا UUID) و`orderNumber`، بجانب المعرّفات.

**F16 — انتماء المندوب:** حقل جديد `company` (نص، nullable؛ فارغ = حر) على المندوب. `POST /couriers/register` يقبل `company?` الاختياري. **جديد: `PATCH /couriers/:id`** (المالك فقط، `{company?: string | null}` — فارغ يمسحها → حر). كل ردود المندوب (`GET /couriers`، و`GET /couriers/me`، و`POST /couriers/me/location`، و`PATCH /couriers/me/availability`، و`GET /deliveries/available-couriers`) تحمل `company` + `affiliationLabel` المشتق («شركة X» أو «حر»). المندوبون يبقون على مستوى المنصة (مهام مجمّعة) — لا قوائم خاصة بشركة ولا نقاط قوائم.

**F17 — الموقع الحي:** `POST /couriers/me/location` (موجود) يقبل `{lat, lng}` ويخزّن `lastLocationAt`؛ و`GET /deliveries/available-couriers` **يرتّب الآن من الخادم**: الموقع الطازج (آخر 10 دقائق) أولًا، ثم أي موقع، ثم بلا موقع — مع `hasFreshLocation`/`hasLocation` في الرد. التحقق محليًا: مندوب بموقع طازج يسبق مندوبًا بلا موقع. **الدبوس الحي على الخريطة ما زال يحتاج جهازًا حقيقيًا** — متصفح السحابة يرفض تحديد الموقع مسبقًا، فلا يمكن إثباته هنا؛ لا يُدَّعى إثباته.

**اختبارات:** `python3 test-e2e.py` **321/321** (255 السابقة + 66 جديدة للجولة الثالثة)، يعاد تشغيله أخضر (ثلاث تشغيلات متتالية 321/321). و`npm run test:e2e` **5/5**. ومسبار تاريخي محلي للمشتركين (أنماط + backfill) **14/14**.

### 13.16 حزمة إصلاحات الجولة الرابعة — 2026-11-28 (G1 حقيقة اشتراك واحدة، G7 طلبات انضمام المناديب، G2 حذف التذاكر، G10 إيراد الإعلانات، F17 إعادة تحقق)

**G1 — حقيقة اشتراك واحدة (F2 + F10):**
- **السبب الجذري الحي (ثبت بـ GET عام):** الـ seed يوافق على 41 نشاطًا تجريبيًا ولا ينشئ **أي صف اشتراك** لأي منها (`GET /vendors` الحي: `subscriptionAmount: null` و`subscriptionStatus: null` للـ 41 كلها) — فلم يكن لدى نقطة المشتركين ما تشتق منه (بداية «—»، شهري 0، مدفوع 0)، بينما بيانات الواجهة المحلية (شرائح الفئات 600/500/400/350…) تقول «مدفوع». وسبب ثانٍ: حارس إعادة البناء في الجولة الثالثة («أي صف backfill موجود → تخطَّ للأبد») كان يشتعل بعد أول استدعاء يبني سجلات لنشاطات أخرى، ثم لا يعمل أبدًا بعدها — فلم تُبنَ سجلات النشاطات المزروعة ولا الصفوف اللاحقة.
- **الحل — دالة واحدة `PeopleService.subscriptionSummary(vendor)`:** تحسب لكل نشاط: المبلغ الشهري (سعر خطة صف الاشتراك)، الحالة المشتقة من السجل، النمط، بداية الاشتراك، المدفوع طوال الاشتراك، المستحَق (شهور/مبلغ). **كل العروض تقرأ هذه الدالة نفسها:** `GET /subscriptions/admin/subscribers`، ونقطة المستحقات الجديدة `GET /subscriptions/admin/dues`، و`GET /subscriptions/vendor/:vendorId` (حقول مشتقة جديدة: `standing` و`startsAt` و`pattern` و`totalPaidLifetime` و`owedMonths`/`owedAmount`)، و`GET /join-requests` (مبلغ الاشتراك)، وكائنات النشاط (`GET /vendors?withSubs=1` و`GET /vendors/:id` تحمل `subscriptionStanding` و`subscriptionStartsAt` و`subscriptionPattern` و`subscriptionTotalPaid` و`subscriptionOwedMonths`/`subscriptionOwedAmount` — القائمة العامة بلا `withSubs` تبقى خفيفة).
- **إنشاء شروط مفقودة `ensureSubscriptionTerms()`:** نشاط معتمَد بلا صف اشتراك يأخذ شروطه من **جدول شرائح الفئات نفسه الذي تستخدمه الواجهة** (رياضة 600، مطاعم 500، أطباء 400، موبايلات/صيدليات 350، أزياء/سوبرماركت/تعليم/نقل/محلات 300، عقارات 450، سيارات 400، وظائف 200، خدمات منزلية 250، مناسبات 500، مبوبة 100، حكومي/أخبار 0 — بلا اشتراك لأنهما قسمان إرشاديان)؛ `startsAt` = تاريخ إنشاء النشاط الحقيقي، والمدة تتدحرج بالشهور حتى تنتهي في المستقبل. **لا تُخترع أي دفعة:** السجل يحمل الدفعات الحقيقية فقط (سطور التدقيق + `paidAt` + التسجيل الحي)؛ نشاط بشروط بلا دفعات يظهر نمط «لم يدفع بعد» وحالة «مستحَق» حتى يسجّل المالك دفعة. تُشغَّل عند **إقلاع الخادم** (في `main.ts` بعد الـ seed، ولا تُسقط الإقلاع عند فشلها) **وكسولًا** عند كل استدعاء للمشتركين/المستحقات، وعند اعتماد نشاط (`PATCH /vendors/:id/status` → `approved`)؛ ومتكررة آمنة (تتخطى من لديه صفًا، والفئات صفرًا، وغير المعتمَدين). شروط يحددها المالك لاحقًا (`PATCH /vendors/:id/terms`) تحدّث الصف في مكانه ولا تُمس أبدًا.
- **إعادة البناء بلا حارس «مرة واحدة»:** أُزيل الحارس؛ الإزالة تتم لكل (نشاط + نوع + يوم) مقابل كل الصفوف الموجودة (حية + مُعاد بناؤها)، فإعادة التشغيل آمنة وتُدخل التاريخ الجديد فقط. مصادرها كما هي: سطور `subscription.cash_paid` (بمبلغ خطة الصف الذي يشير إليه السطر) و`commission.cash_paid`، وصفوف اشتراكات `paidAt` مضبوطة.
- **حالة `none` جديدة:** نشاط بلا صف اشتراك إطلاقًا (قسم بلا اشتراك، أو طلب انضمام لم يُعتمَد بعد) حالته الآن `'none'` («لا يوجد اشتراك») — **لا `'paid'` أبدًا**: قيمة `'paid'` القديمة هنا هي ما جعل البطاقة تقول «الحالة: مدفوع» بينما شارة النمط تقول «لم يدفع بعد». **على الواجهة:** أضف تسمية لـ `none` في خريطة حالات المشتركين، واقرأ تنبيه المستحقات من `GET /subscriptions/admin/dues` لا من بيانات محلية.
- **نقطة المستحقات الجديدة `GET /subscriptions/admin/dues`** (`subscriptions.manage`): `{totalOwed, overdueCount, overdue: [{vendorId, businessName, ownerName, amount, status, pattern, owedMonths, owedAmount, totalPaidLifetime, startsAt}], noSubscriptionCount, totalMonthly, totalPaidLifetime, totalPaidThisMonth, count, allSettled}` — من صفوف الملخص نفسها؛ `allSettled` صحيح فقط عند عدم وجود أي مستحَق ولا أي نشاط بلا شروط. **على الواجهة:** تنبيه المستحقات في لوحة التحكم يقرأ هذه النقطة.
- **ملاحظة صريحة عن البيانات الحية:** بعد النشر، سيظهر المشتركون المزروعون الـ 41 بمبالغ شهرية حقيقية (الشرائح) وبداية اشتراك حقيقية (تاريخ إنشاء النشاط) وحالة «مستحَق» — لأن **لم تُسجَّل أي دفعة لهم أبدًا**، فـ «المدفوع طوال الاشتراك: 0» هو الحقيقة لا عطلًا؛ والمالك يسجّل الدفعات النقدية بالمسار الموجود (`mark-cash-paid`) فيظهر النمط «مستمر» تباعًا. الأنماط الأربعة (مستمر/توقف/متقطع/لم يدفع) مثبتة محليًا ببيانات مزروعة على طراز بيانات الـ seed (اشتراكات بمبالغ 600/400/350/500 بلا صفوف سجل، وحالات مختلطة).

**G7 — طلبات انضمام المناديب لا تصل المالك (حاجب):**
- **السبب الجذري (ثبت من كود الواجهة):** نموذج «عايز توصّل طلبات؟» في صفحة الانضمام كان **محليًا فقط** — `submitJoinRequest('deliver')` يكتب في `localStorage` (`S.joinRequests`) ولا يرسل شيئًا للخادم؛ والتجاوز الذي يزامن «بيع» مع الخادم يتعامل مع `type==='sell'` فقط. وقائمة طلبات الانضمام لدى المالك تُبنى من `GET /vendors` فقط (بيع) — فطلب التوصيل لا يظهر فيها أبدًا، ولا في قسم التوصيل (الذي يقرأ `GET /couriers` — ولا صف مندوب يُنشأ أصلًا).
- **الحل (خادم):** **جديد: `POST /couriers/join-request`** (أي مستخدم موثَّق؛ الجسم `{vehicleType?, licenseNo?, coverageAreas?, company?, detail?, gpsAcknowledged}` — إقرار GPS إلزامي كما في التسجيل الكامل) — ينشئ سجل المندوب نفسه (`pending_approval` + إشعار جرس المالك بـ `actionKind: 'courier_approval'`) مع حفظ `detail` في حقل `note` جديد على المندوب، فيظهر الطلب في `GET /couriers` وقسم التوصيل و`GET /join-requests`، ويعتمده المالك بـ `PATCH /couriers/:id/approve` ثم يقبل المندوب المهام من المجمّع. **على الواجهة:** نموذج «عايز توصّل طلبات؟» يرسل إلى هذه النقطة (مع إقرار GPS) بدل الكتابة المحلية.
- **جديد: `GET /join-requests`** (المالك فقط، `vendors.approve`): `{requests: [...], pendingVendorCount, pendingCourierCount}` — طلبات بيع (كل النشاطات مع `subscriptionAmount` من الملخص الواحد — `null` قبل الاعتماد لأن الشروط تُحدَّد عند الاعتماد) وطلبات توصيل (مع `company`/`affiliationLabel`/`gpsAcknowledged`/`note`)، مرتبة بالأحدث.
- `GET /couriers?status=pending_approval` يعمل الآن (كان المتحكم يتجاهل `?status=`). وإعادة التسجيل بعد الرفض مسموحة: صف `rejected` يُعاد فتحه `pending_approval` بالبيانات الجديدة بدل 400 (صف معلّق/معتمَد/موقوف ما زال 400). مثبَت محليًا: تسجيل → ظهور في قائمتي المالك → اعتماد → قبول مهمة من المجمّع → تسليم.

**G2 — حذف التذاكر + تتالي حذف المستخدم:**
- **جديد (تثبيت العقد): `DELETE /tickets/:id`** (المالك فقط — إذن جديد `tickets.delete` في `ADMIN_PERMISSIONS` + فحص الدور من قاعدة البيانات في الخدمة، نفس نمط `DELETE /orders/:id` و`DELETE /bookings/:id`): يرجع `{deleted: true, ticketId, ticketNumber}`؛ يحذف التذكرة + ردودها + ملاحظاتها الداخلية؛ ويكتب `ticket.deleted` في سجل التدقيق؛ **سجل التدقيق لا يُحذف أبدًا**. 403 لغير المالك، 404 لغير الموجودة. (`DELETE /orders/:id` و`DELETE /bookings/:id` موجودان من الجولة الثالثة — تحقّق منهما دون تغيير.)
- **تتالي حذف المستخدم:** كان `deleteUser` يحذف سجل موظف واحد بـ `findOne` (وسجل مندوب واحد بنفس الطريقة) — فإن وُجد سجل ثانٍ لنفس المستخدم بقي يتيمًا. الآن يحذف **كل** صفوف الموظف للمستخدم + كل أنشطتها، و**كل** صفوف المندوب (مع فك توصيلات كل منها). ودفاعًا إضافيًا: `POST /admin/employees` يرفض 409 عند وجود سجل موظف للمستخدم أصلًا (الكيان بلا فهرس فريد في قاعدة البيانات على `userId`، فكان سجل ثانٍ ممكنًا عبر المسار البرمجي).

**G10 — إيراد الإعلانات من المدفوع الفعلي:** `GET /ads/report` كان يجمع `price` (سعر الباقة المعلن) للحملات المعتمدة — فحملة مدفوعة بسعر 0 (أو تغيّر سعر باقتها بعد الإنشاء) تظهر إيراد 0 رغم استلام المبلغ. الآن `revenueAds` = مجموع `paidAmount ?? price` للحملات التي ظهرت فعلًا (`approved` + `stopped` — مال الموقوفة مستلَم أيضًا)؛ وحقول جديدة: `revenuePaidTotal` (مجموع كل `paidAmount` بأي حالة) و`revenuePending` (مدفوع حملات قيد المراجعة) و`paidCampaigns` (عدد الحملات المدفوعة). **على الواجهة:** بطاقة «إيرادات الإعلانات» تقرأ `revenueAds` من التقرير (والاحتياطي المحلي كان يجمع حالات `active`/`stopped` فقط بينما حالات الخادم `approved` — فيرجع 0 دائمًا للإعلانات الخادمية).

**F17 — الموقع الحي (إعادة تحقق):** مسار الخادم كما في الجولة الثالثة (`POST /couriers/me/location` يخزّن `lat`/`lng`/`lastLocationAt`؛ و`GET /deliveries/available-couriers` يرتّب الطازج (آخر 10 دقائق) أولًا مع `hasFreshLocation`) — وأُضيف تحقق أن موقعًا **قديمًا** (11 دقيقة) يتراجع خلف الطازج. **الدبوس الحي على خريطة/جهاز حقيقي ما زال غير مثبَت** — لا يُدَّعى.

**إصلاح صغير — بادئة «شركة» المزدوجة:** اشتقاق `affiliationLabel` كان يضيف «شركة » دائمًا، فاسم «شركة النور» يصبح «شركة شركة النور». الآن تُنزَع بادئة «شركة» من الاسم قبل الاشتقاق (في `courierView` وفي قائمة المتاحين)؛ والقيمة المخزّنة لا تتغير. **على الواجهة:** النموذج الذي يضيف البادئة عند الكتابة يُصلَّح كذلك.

**اختبارات:** `python3 test-e2e.py` (الجولة الرابعة تضيف فحوص G1/G7/G2/G10/F17 — من 321 إلى العدد الجديد) و`npm run test:e2e` 5/5. فحص G1 يستخدم `psql` محليًا لتزوير التاريخ (بداية اشتراك قديمة + سطور تدقيق قديمة) كما فعل مسبار الجولة الثالثة — يعمل فقط مع قاعدة التطوير المحلية (`run-local-e2e.sh`).

### 13.17 حزمة إصلاحات الجولة الخامسة — 2026-11-28 (H6 ربط الاعتماد بالطالب [حاجب]، H1 حقيقة الاشتراك على كل سطح، H9 تعيين مستخدم مسجل كموظف، H7 وقت نهاية الحجز، G7/F17 إعادة تحقق)

**H6 — اعتماد طلب الانضمام لا يربط النشاط بالطالب (حاجب، سبب جذري):**
- **ما كان يحدث حيًا:** بعد اعتماد المالك، النشاط يظهر باسم مالك تجريبي لا الطالب؛ وصفحة الطالب/حسابه تظل «قيد مراجعة مالك المنصة» حتى بعد التحديث؛ ونموذج الإعلان الممول يرفضه («انضم كصاحب نشاط أولًا») فلا تُنشأ أي حملة مدفوعة؛ والنشاط المعتمَد يظهر «موقوف» ومفتاح التفعيل يعود «موقوف» عند كل عرض جديد.
- **السبب الجذري (ثبت من كود الواجهة + الخادم):** (1) الاعتماد كان خطوتين منفصلتين (`PATCH /vendors/:id/status` ثم `PATCH /vendors/:id/terms`) بلا أي ربط بالطالب — الخادم يثق في صف النشاط كما هو، فصفٌ أُنشئ تحت أي حساب آخر (جلسة قديمة/حساب تجريبي/صف خاطئ من القائمة) يبقى مملوكًا لذلك الحساب بعد الاعتماد، والطالب الحقيقي لا يملك أي نشاط معتمَد فيملأ `syncMyVendorState` فراغًا وتظل مرآة طلب الانضمام المحلية «قيد المراجعة» إلى الأبد. (2) مفتاح التفعيل في الواجهة (`toggleMerchant`/`ownerToggleBiz`) كان يقلب علمًا محليًا `b.active` فقط ولا يستدعي الخادم أصلًا — ولا توجد نقطة خادم له — فكل عرض جديد يعيد اشتقاقه من حالة الخادم. (3) لا توجد أي نقطة لإصلاح الملكية عند الاعتماد.
- **الحل (خادم):** **جديد: `POST /vendors/:id/approve`** (المالك فقط، إذن `vendors.approve`) — اعتماد ذري بخطوة واحدة: `{ownerId?, amountMonthly?, commissionPercent?, planId?}`. يرفض 404 للنشاط غير الموجود أو `ownerId` غير الموجود، و409 إن لم يكن الطلب `pending`. عند الاعتماد: `vendor.ownerId` = الطالب (أو `ownerId` الممرَّر — إصلاح الملكية)، `status='approved'`، `active=true`، الشروط تُطبَّق في مكانها (أو شروط الشريحة إن لم تُمرَّر)، والمالك الجديد يُرقَّى إلى `vendor` (والمالك السابق يُعاد `customer` إن كان هذا نشاطه الوحيد)، ويُكتب `vendor.owner_repointed` في التدقيق عند إعادة التوجيه. الرد: `{vendor (مخصَّب: ownerId, ownerName, active, subscriptionAmount, subscriptionStanding, ...), owner: {id, fullName, email, phone, role}, subscription, plan, approved: true}`. **جديد: `PATCH /vendors/:id/active`** (المالك فقط، `{active: boolean}`) — مفتاح التفعيل المستمر: `true` → `approved` (ويزيل أي إيقاف اشتراك — قاعدة D3)، `false` → `suspended` + صف الاشتراك الحالي `suspended` أيضًا. و`PATCH /vendors/:id/status` يقبل الآن `{status, ownerId?}` (إصلاح الملكية يعمل في المسار القديم أيضًا). **على الواجهة:** الاعتماد من نقطة `approve` الواحدة (مع `ownerId` من `GET /join-requests` — انظر أدناه)؛ ومفتاح التفعيل يستدعي `PATCH /vendors/:id/active` ويقرأ `active` من الرد؛ وصفحة الطالب/حسابه تقرأ `GET /auth/me` (`vendorId` + `role`) و`GET /vendors/:id` (`status`/`active`) لا مرآة طلب الانضمام المحلية — فبعد هذا الإصلاح الطالب المعتمَد يرى نشاطه ويستطيع إنشاء إعلان مدفوع (`POST /ads` يطابق `ownerId`).
- **حقول جديدة على كل كائن نشاط:** `active` (`true` بالضبط عندما `status==='approved'`) و`ownerName` (من جدول المستخدمين — لا اسم يُحل محليًا أبدًا). و`GET /join-requests` تحمل الآن `ownerId` + `userId` في صفوف البيع.
- **اختبارات H6 (محلية):** انضمام → اعتماد بخطوة واحدة → `ownerId` = الطالب، `active=true`، `role='vendor'` في `/auth/me`، وإنشاء إعلان مدفوع بـ `paidAmount=500` بالتوكن نفسه قبل الترقية؛ مفتاح التفعيل OFF يبقى OFF عند القراءة الجديدة ثم ON يبقى ON؛ اعتماد مكرر 409؛ إصلاح الملكية عبر المسار القديم (مالك سابق يبقى `customer`، والمالك الحقيقي يُرقَّى)؛ `ownerId` مجهول 404.

**H1 — بطاقات الأنشطة ولوحة التحكم ما زالتا تكذبان (الاشتراك):**
- **السبب الجذري (ثبت من كود الواجهة + الخادم):** (1) `GET /subscriptions/vendor/:vendorId` كان ينشر حالة صف الاشتراك الخام (`status: 'active'` = «الشروط مفعَّلة») عبر الانتشار `...raw`، والواجهة تترجم `'active'` → `'paid'` في `syncMyVendorState` — فكل نشاط معتمَد بشروط يُحسب «مدفوع» بلا دفعة. و(2) `S.subs` كانت تُبنى بحالة `'paid'` مكتوبة يدويًا في `upsertBizFromServer`، فبطاقة «إيرادات الاشتراكات» (`subRevenue()`) جمعت كل المبالغ الشهرية (13,250) وسمّتها «من أصحاب الأنشطة بحالة مدفوع» بينما المدفوع الفعلي 0. (نص §13.15 كان يقول إن `status` صار مشتقًا من السجل — الكود لم يكن يفعل ذلك؛ هذا الإصلاح يجعل الكود يطابق النص.)
- **الحل (خادم — في المصدر لا في الواجهة):** `subscriptionStatus` في **كل** سطح (`GET /vendors?withSubs=1` و`GET /vendors/:id` و`GET /subscriptions/vendor/:vendorId` و`GET /subscriptions/admin/subscribers` و`GET /subscriptions/admin/dues`) هو الآن **الحالة المشتقة من السجل** (`paid`/`owed`/`grace`/`suspended`/`none`) — نفس قيمة `status`/`standing` بالضبط؛ وحالة الصف الخام تعيش فقط في `subscriptionRowStatus` («الشروط مفعَّلة»، لا تعني «دفع» أبدًا). فنشاط بحالة `none`/`owed` لا يُبلَّغ «مدفوع» في أي نقطة. و`GET /subscriptions/vendor/:vendorId` يرجع الآن `status`/`standing`/`subscriptionStatus` = الحالة المشتقة، مع `subscriptionRowStatus` الخام. وكائن النشاط يحمل أيضًا `subscriptionPaidThisMonth` (من الملخص). و`GET /subscriptions/admin/dues` يرجع `totalPaidThisMonth` = **مجموع السجل الفعلي** لدفعات الاشتراك المستلَمة هذا الشهر (لا التقدير القديم: مبلغ شهري كامل لكل نشاط لديه دفعة هذا الشهر)، مع الاسم المستعار `subscriptionRevenueThisMonth` — القيمة الحية الآن 0 لأن الـ 13,250 **مستحَقة لا إيراد**. و`totals.totalPaidThisMonth` أُضيف إلى `GET /subscriptions/admin/subscribers`. **على الواجهة:** بطاقة «إيرادات الاشتراكات» تقرأ `subscriptionRevenueThisMonth` من `GET /subscriptions/admin/dues` (أو `totalPaidThisMonth`) وتسمّيها «مدفوع هذا الشهر» — ولا تجمع أبدًا مبالغ من `S.subs` بحالة محلية؛ وبطاقات الأنشطة تقرأ `subscriptionStanding`/`subscriptionStatus` من `GET /vendors?withSubs=1`.
- **اختبارات H1 (محلية):** `dues.totalOwed == subscribers.totals.totalOwed`؛ و`dues.totalPaidThisMonth ==` مجموع السجل على المشتركين؛ ولا مشترك بحالة `none`/`owed` يُبلَّغ `paid`؛ وكائنات النشاط (`?withSubs=1`) توافق المشتركين (الحالة/البداية/المستحَق/المدفوع طوال الاشتراك)؛ وعرض النشاط الواحد يرجع `status='owed'` مع `subscriptionRowStatus='active'` لنشاط بشروط بلا دفعات.

**H9 — «تعيين مستخدم مسجل كموظف» لا يفعل شيئًا:**
- **السبب الجذري (ثبت في الخادم):** `POST /admin/employees/with-user` كان يبحث عن الهاتف، فإن وجد حسابًا به يرفض **409 «Phone already registered»** ولا ينشئ أي صف موظف — فتعيين مستخدم موجود مستحيل من الخادم أصلًا، والواجهة (التي تبتلع الـ 409) لا تُظهر شيئًا. ولا يوجد حقل `userId` في الطلب.
- **الحل (خادم):** الطلب يقبل الآن `userId?` الاختياري. إن مُرِّر `userId` يُحمَّل المستخدم (404 إن غاب؛ و400 إن أُرسل هاتف لا يطابق هاتفه المسجَّل)؛ وإن وُجد حساب بالهاتف المُرسَل يُربَط به مباشرة. في الحالتين يُنشأ صف الموظف **لذلك المستخدم** (بلا حساب جديد، بلا كلمة مرور مؤقتة — `tempPassword: null`، `existingUser: true` — وكلمة مروره لا تُمس أبدًا). والتعيين الثاني لنفس المستخدم 409 برسالة واضحة «User already has an employee record» (نفس رسالة `POST /admin/employees`). والمسار الجديد (هاتف غير مسجَّل) بلا تغيير: حساب جديد + كلمة مرور مؤقتة تُعرض مرة واحدة. **على الواجهة:** نموذج «تعيين مستخدم مسجل» يرسل `userId` (أو هاتف المستخدم من الدليل) إلى النقطة نفسها؛ وعليه عرض رسالة الـ 409 بدل ابتلاعها.
- **اختبارات H9 (محلية):** تعيين مستخدم موجود عبر `userId` → الصف موجود و`tempPassword: null`؛ والتعيين الثاني 409؛ وتعيين مستخدم موجود عبر الهاتف فقط → يربط حسابه بلا حساب جديد ولا كلمة مؤقتة.

**H7 — وقت نهاية الحجز «NaN مساءً»:**
- **ما ثبت في الخادم:** البيانات المخزَّنة سليمة — `endTime` تُحسب بـ `addMinutes` عند الإنشاء وتُخزَّن `"HH:MM"` على الصف. **الناقص كان في العقد:** ردود `GET /bookings` و`GET /bookings/:id` كانت صفوفًا خامًا بلا `durationMinutes`/`slotMinutes` (الرد عند الإنشاء وحده يحمل `durationMinutes`)، ومرآة الواجهة تقرأ `b.slotMinutes || b.durationMinutes` فتأخذ 0/غير معرَّف في القوائم، وحساب وقت النهاية منها ينتج `NaN` الذي يصيّره `fmtHour` إلى «NaN مساءً».
- **الحل (خادم):** كل كائن حجز يرجعه الخادم — الإنشاء و`GET /bookings` و`GET /bookings/:id` و`POST /bookings/:id/cancel` — يحمل الآن: `endTime` (`"HH:MM"`)، و`durationMinutes` (طبيب = `slotMinutes`، غيره = `hoursCount × 60`)، و`slotMinutes` (طول الخانة القانوني للمورد)، و`startHour`/`endHour` (ساعات رقمية، مثل 16 / 17 — آمنة للجمع). مثال رد فعلي (اختبار محلي): حجز ملعب `{"date": "2027-02-17", "startTime": "22:00", "endTime": "23:00", "hoursCount": 1, "durationMinutes": 60, "slotMinutes": 60, "startHour": 22, "endHour": 23}`؛ وحجز طبيب `{"startTime": "11:00", "endTime": "12:00", "durationMinutes": 60, "slotMinutes": 60, "startHour": 11, "endHour": 12}` (جولة 10 D-DOC-1: خانة الطبيب ساعة كاملة — كانت 30 دقيقة). **على الواجهة:** اعرض `endTime`/`endHour` من الرد مباشرة — لا تحسب وقت النهاية من حقول قد تغيب.
- **اختبارات H7 (محلية):** الحقول الخمسة على الإنشاء وعلى `GET /:id` وعلى صف القائمة، للملعب (60 دقيقة) وللطبيب (30 دقيقة).

**G7/F17 — إعادة تحقق (مسار المندوب سليم):** `POST /couriers/join-request` → يظهر في `GET /join-requests` الموحَّدة → اعتماد المالك → `POST /couriers/me/location` → يظهر في `GET /deliveries/available-couriers` مع `hasFreshLocation=true` و`affiliationLabel='حر'` — مثبَت محليًا من جديد. **الدبوس الحي على خريطة/جهاز حقيقي ما زال غير مثبَت** — لا يُدَّعى (يحتاج جهازًا حقيقيًا؛ متصفح السحابة يرفض تحديد الموقع مسبقًا).

**اختبارات:** `python3 test-e2e.py` **416/416** (379 السابقة + 37 جديدة للجولة الخامسة؛ تشغيلتان متتاليتان خضراوان)، و`npm run test:e2e` **5/5**. `npm run build` ناجح.

**إضافة الجولة الخامسة (أ) — جدول الأدوار: `vendor_receptionist`:**
- **الحالة:** الصف موجود في الـ seed (بـ 7 صلاحيات قراءة فقط بالضبط: `orders.view`، `bookings.view`، `products.view`، `vendors.view`، `categories.view`، `notifications.view`، `deliveries.view` — «رؤية الطلبات والحجوزات فقط — بلا تأكيد دفع وبلا إيرادات»)، **لكن قاعدة البيانات الحية زُرعت قبل وجود هذا الكود في الـ seed**، والـ seed لا يعيد التشغيل أبدًا على قاعدة بها مستخدمون (`seed()` يعود فورًا إن وُجد أي مستخدم) — فجدول أدوار الخادم الحي بلا هذا الصف على الأرجح، وجدول الأدوار لا يستطيع عرض بطاقته من بيانات الخادم، وقائمة الإسناد المنسدلة تسقط على بديل مصنَّع بلا صلاحيات (0 صلاحية).
- **الحل (خادم):** `AdminService.ensureVendorReceptionistRole()` — ينشئ الصف **فقط عند غيابه بالاسم** (صف موجود — ربما عدّله المالك — لا يُمس أبدًا)، بنفس الصلاحيات السبع والوصف. يعمل عند **إقلاع الخادم** (في `main.ts`، بجانب إصلاح الاشتراكات، ولا يُسقط الإقلاع عند فشله) **وكسولًا عند كل قراءة `GET /admin/roles`** (فالنشر وحده يصلح قاعدة حية فاتها الـ seed). والثابت `AdminService.VENDOR_RECEPTIONIST_PERMISSIONS` هو المرجع الواحد للصلاحيات السبع (والـ seed يحمل القائمة نفسها حرفيًا). و`GET /admin/roles` يرجع الصف كأي دور آخر: `{id, name: 'vendor_receptionist', permissions: [...7], description}`. **على الواجهة:** جدول الأدوار وقائمة الإسناد يقرآن الصف من الخادم — لا حاجة للبديل المصنَّع بعد الآن (وإن بقي كاحتياط فلن يُستخدم لأن الصف موجود دائمًا). ملاحظة: إن حذف المالك الصف عمدًا من الجدول فالقراءة التالية تعيد إنشاءه — هذا دور نظام كالأدوار الأساسية، لا دور أنشأه المالك.
- **اختبارات:** `GET /admin/roles` يحمل الصف بالصلاحيات السبع بالضبط؛ وحذف الصف من قاعدة البيانات مباشرةً ثم إعادة القراءة يعيد إنشاءه بالصلاحيات نفسها (مثبَت محليًا).

**إضافة الجولة الخامسة (ب) — `totalPaidInPeriod` في المستحقات:**
- **الحالة:** نعم — تافه من السجل. `GET /subscriptions/admin/dues` يرجع الآن `totalPaidInPeriod` = مجموع دفعات الاشتراك المستلَمة فعليًا في **الشهر الحالي** (نفس قيمة `totalPaidThisMonth` و`subscriptionRevenueThisMonth` — ثلاثة أسماء لنفس القيمة، لأن «الفترة» في هذه النقطة هي الشهر الحالي؛ النقطة لا تأخذ `from`/`to`). بطاقة «إيرادات الاشتراكات» في لوحة التحكم تقرأ `totalPaidInPeriod` كمصدرها الوحيد لـ «المدفوع فعليًا هذا الشهر» — ولا تعود إلى إجماليات المشتركين. **على الواجهة:** اعرض `totalPaidInPeriod` (0 حيًا الآن — الـ 13,250 مستحَقة لا إيراد) ولا تعرض `totalOwed` كإيراد أبدًا.
- **اختبارات:** `dues.totalPaidInPeriod == dues.totalPaidThisMonth` (مثبَت محليًا).

### 13.18 حزمة إصلاحات الجولة السادسة — 2026-11-28 (I1 إضافة المالك + يتيم الاشتراك [حاجب]، I2 ديمومة مفتاح التفعيل، I3 وقت نهاية الحجز/أسعار الويدجت، I4 إنشاء التذاكر، I8 الأداء)

**I1(a) — «إضافة نشاط» من المالك كانت بيانات وهمية:**
- **السبب الجذري (ثبت في الخادم):** لم تكن هناك نقطة خادم لإضافة المالك نشاطًا لتاجر — `POST /vendors` موجود لكنه طلب انضمام (ينشئ صفًا `pending` مملوكًا للمتصل نفسه، بلا شروط اشتراك؛ واعتماد المالك وحده هو ما ينشئ الشروط). فإضافة المالك كانت تُنشئ النشاط محليًا (أو عبر `POST /vendors` كمالك، فيصبح النشاط `pending` مملوكًا لحساب المالك بلا شروط) وتعرض «مدفوع» من بيانات الشريحة المحلية — بلا صف اشتراك في الخادم إطلاقًا.
- **الحل (خادم):** **جديد: `POST /vendors/owner`** (المالك فقط — إذن `vendors.manage` + فحص الدور من قاعدة البيانات في الخدمة). الطلب: حقول `VendorDto` نفسها + **`ownerId` (مطلوب — التاجر الذي يُنشأ له النشاط)** + `amountMonthly?`/`commissionPercent?` (اختياريان — شروط يحددها المالك). يرفض 404 لمالك غير موجود أو قسم غير موجود، و403 لغير المالك، و400 لهاتف ليس موبايل مصري (`01` + 9 أرقام — نفس قاعدة `VendorDto`). عند النجاح: النشاط يُنشأ **`approved`** مملوكًا لـ `ownerId`، والتاجر يُرقَّى إلى `vendor` (إن كان `customer`)، والشروط تُنشأ فعلًا (المبلغ الممرَّر، أو شريحة القسم عند غيابه — رياضة 600، مطاعم 500...)، ويُكتب `vendor.owner_created` في التدقيق. الرد: النشاط المخصَّب نفسه (مع `subscriptionAmount` و`subscriptionStanding` و`subscriptionStartsAt` و`subscriptionOwedAmount` — **الحالة مشتقة من السجل: نشاط جديد بلا دفعات يقرأ `owed` لا `paid` أبدًا**). **على الواجهة:** نموذج «إضافة نشاط» يستدعي هذه النقطة بـ `ownerId` التاجر المختار من الدليل، ويقرأ الحالة والمبلغ من الرد — لا من بيانات الشريحة المحلية.
- **اختبارات I1(a) (محلية):** إنشاء مالك بمبلغ 500/عمولة 10% → `approved` + `active=true` + `ownerId` = التاجر + `subscriptionAmount=500` + `subscriptionStanding='owed'`؛ وترقية التاجر إلى `vendor` في `/auth/me`؛ وصف اشتراك حقيقي في `GET /subscriptions/vendor/:id` (`standing='owed'`، المدفوع طوال الاشتراك 0)؛ وإنشاء بلا شروط يطبّق شريحة القسم (رياضة 600)؛ و`ownerId` مجهول 404؛ وإنشاء من غير المالك 403.

**I1(b/c) — حذف النشاط يترك صفوفًا يتيمة (الاشتراك اليتيم الحي):**
- **ما ثبت في الخادم (بالقياس المباشر لا بالتخمين):** `DELETE /vendors/:id` كان يحذف صفوف `Subscription` فعلًا (من الجولة الثانية) **لكنه لم يحذف صفوف `SubscriptionPayment` أبدًا** — بعد حذف نشاط سُجِّل له دفع نقدي بقي **صف دفع يتيم واحد**، وتراكم 5 صفوف يتيمة في قاعدة التطوير من حذوفات سابقة. أما `DELETE /admin/users/:id` فكان يحذف الاثنين معًا — فالمساران اختلفا. وصفوف الدفع اليتيمة لا تؤثر في إجماليات المشتركين (تُقرأ لكل نشاط) لكنها بيانات يتيمة تلوث السجل. أما صف الاشتراك اليتيم الحي (المشتركون 42 / المستحَق 13,750 مقابل الأساس 41 / 13,250 — نشاط مطعم 500): فحذف `DELETE /vendors/:id` على الكود الحالي يحذف صف الاشتراك — فاليتيم الحي إما بقي من حذف نُفِّذ قبل أن يصل التتالي (أو حذف محلي لم يصل الخادم أصلًا)، وإما أن صف النشاط نفسه ما زال موجودًا حيًا؛ والشفاء عند الإقلاع أدناه يزيل صف الاشتراك اليتيم في كل الأحوال، وإن كان النشاط نفسه ما زال موجودًا فحذفه عبر النقطة (بالتتالي الكامل الآن) هو ما يعيد العد إلى 41.
- **الحل (خادم):** `deleteVendor` يحذف الآن **`SubscriptionPayment` + `Subscription`** داخل المعاملة نفسها (قبل حذف صف النشاط) — و`deleteUser` كان يفعل ذلك أصلًا، فالمساران متطابقان الآن. **وشفاء عند الإقلاع (جديد): `PeopleService.cleanupOrphanSubscriptions()`** — يحذف (بشكل خامل — 0 صف عند غياب اليتامى): صفوف اشتراك بلا نشاط مطابق، وصفوف دفع بلا نشاط مطابق، وصفوف دفع تشير لاشتراك محذوف (صفوف العمولة بـ `subscriptionId` فارغ لا تُمس أبدًا). يعمل عند **إقلاع الخادم** (في `main.ts`، ولا يُسقط الإقلاع عند فشله) **وكسولًا عند كل قراءة للمشتركين/المستحقات** — فالنشر وحده يزيل اليتيم الحي، وأي حذف مستقبلي لا يخلق يتامى جددًا. ملاحظة: أعمدة `subscriptions.vendorId` و`subscription_payments.vendorId/subscriptionId` من نوع `varchar` لا `uuid` في قاعدة البيانات (تعريف الكيان `@Column()` بلا نوع — قديم، لم يُمس)، فالشفاء يقارن عبر `id::text`؛ ولا يُغيَّر نوع العمود في هذه الجولة (تغيير نوع يتطلب هجرة يدوية على قاعدة حية).
- **اختبارات I1(b/c) (محلية):** نشاط بدفع مسجَّل → حذفه → 0 صف اشتراك و0 صف دفع له في قاعدة البيانات (فحص `psql` مباشر) + عدد المشتركين ينقص **بواحد بالضبط** (48→47)؛ وزرع صف اشتراك + صف دفع يتيمين مباشرةً في قاعدة البيانات → قراءة المشتركين تزيلهما (الشفاء الكسول).

**I2 — مفتاح التفعيل لا يثبت (السبب الجذري: إعادة التفعيل من الدفع):**
- **ما ثبت بالمسبار (ضد الكود الحالي):** المفتاح نفسه كان يُكتب ويُقرأ صحيحًا — OFF يبقى OFF عبر كل نقاط التحديث (`GET /vendors?withSubs=1`، المشتركين، المستحقات، طلبات الانضمام، `GET /vendors/:id`). **ما كان يقلبه:** أي مسار «إعادة تفعيل» بعد الدفع كان يعيد `vendors.status` إلى `'approved'` بلا قيد — `POST /subscriptions/:id/mark-cash-paid` (قاعدة D3: الدفع يعيد التفعيل بالكامل) و`POST /subscriptions/vendor/:id/reactivate` و`POST /subscriptions/:id/extend-grace`. فالمالك يطفئ النشاط بالمفتاح، ثم يسجِّل دفعة اشتراك (أو يمدد سماحًا) من تبويب المشتركين، فيعود النشاط «مفعَّلًا» — وهذا بالضبط تسلسل إعادة الفحص الحية H6 (اعتماد → إعلان مدفوع → مفتاح → عمليات اشتراك).
- **الحل (خادم):** **عمود جديد `vendors.manuallySuspended`** (من `synchronize` — `false` افتراضيًا لكل الصفوف الموجودة؛ لا هجرة يدوية): `true` فقط عندما يطفئ المالك النشاط بنفسه (مفتاح `PATCH /vendors/:id/active {active:false}` أو نقطة `PATCH /vendors/:id/status` بإيقاف). ومسارات الدفع الثلاثة (`markCashPaid`، `extendGrace`، `reactivateVendor`) **تسجِّل المال والسماح كالمعتاد لكنها لا تقلب حالة النشاط أبدًا عندما يكون العلم مرفوعًا** — والمالك يعيده بالمفتاح أو بالاعتماد. و`POST /subscriptions/vendor/:id/suspend` (إيقاف لعدم الدفع — ليس إطفاء مالك) **يمسح العلم** فيبقى الدفع قادرًا على إعادة التفعيل (قاعدة D3 سليمة). و`POST /subscriptions/vendor/:id/reactivate` يرجع الآن أيضًا `manuallySuspended` و`vendorStillSuspended` ليشرح للمتصل أن المفتاح ما زال مطفأً. وكائن النشاط يحمل الآن `manuallySuspended` (ليعرض اللوح سبب الإيقاف: إطفاء مالك مقابل إيقاف لعدم الدفع). **على الواجهة:** لا شيء يتغير في استدعاء المفتاح — `PATCH /vendors/:id/active` والقراءة الجديدة كما هما؛ وإن أظهرت اللوحة زر «إعادة تفعيل» لنشاط مطفأ بالمفتاح فعليها توجيهه للمفتاح نفسه (فـ `reactivate` لن يعيده بعد الآن).
- **اختبارات I2 (محلية):** إطفاء → دفع نقدي → ما زال `suspended`؛ → تمديد سماح → ما زال `suspended`؛ → `reactivate` → ما زال `suspended` مع العلمين؛ → تشغيل بالمفتاح → `approved` والعلم ممسوح؛ ثم: إيقاف إداري (لعدم الدفع) → دفع نقدي → يعود `approved` (قاعدة D3 سليمة).

**I3 — وقت نهاية الحجز وأسعار الويدجت (الخادم):**
- **ما ثبت في الخادم:** `GET /bookings` (القائمة) و`GET /bookings/:id` **كانا** يحملان `endTime`/`durationMinutes`/`slotMinutes`/`startHour`/`endHour` منذ الجولة الخامسة (مثبَت محليًا من جديد) — فالـ «—» في قائمة إعادة الفحص الحية لحجز `BK-MX05VHJJ-PLPC` لا تعني أن القائمة تنسى الحقل. وحقيقة مخزَّنة مهمة اكتُشفت أثناء الاختبار: عمود `bookings.endTime` **NOT NULL** في قاعدة البيانات (تعريف الكيان `@Column()` بلا `nullable`) — فصفًا بـ `endTime` فارغًا تمامًا **مستحيل** في المخطط الحالي؛ والـ «—» الحي مصدره الأرجح مرآة الواجهة المحلية للحجز (أو صف كُتب قبل وجود العمود) لا الخادم. ومع ذلك أُضيف الشفاء دفاعًا عن أي قيمة فارغة قد تصل (سلسلة فارغة من مسار قديم أو استيراد). وثلاثة مسارات أخرى كانت ترجع صفوف حجز خامًا بلا الحقول: `POST /bookings/:id/confirm-payment` و`GET /my-orders` و`GET /admin/users/:id/details` (بلا `endTime` أصلًا) و`GET /ops/center` (بلا `endTime`). أما الويدجت: `GET /resources/:id/availability` نفسها سريعة (استعلامان فقط — مثبَت محليًا: ~0.00 ث) **بلا حارس**، وكانت تستعلم بـ `date: undefined` عند غياب التاريخ (فيرجع `TypeORM` كل الحجوزات لكل التواريخ — قائمة محجوزات خاطئة بصمت). وأسعار الملعب في الرد صحيحة (نهاري 150 / ليلي 200 — لم تُمس).
- **الحل (خادم):** (1) **شفاء وقت النهاية عند القراءة:** `presentBooking` يشتق `endTime` من `startTime + durationMinutes` كلما كان المخزَّن فارغًا أو سلسلة فارغة (ولا يخترع مدة مختلفة أبدًا) — فيُصلَح أي صف قديم بلا إعادة كتابة. ونفس الشفاء في `GET /my-orders` و`GET /admin/users/:id/details` و`GET /ops/center` (الأخير يجمّع الموارد ليحسب مدة الطبيب 30 دقيقة صحيحًا). (2) `POST /bookings/:id/confirm-payment` يرجع الآن الشكل المخصَّب نفسه كالإنشاء والقوائم. (3) `GET /resources/:id/availability?date=` **يرفض 400 برسالة واضحة عند غياب التاريخ أو فساده** (`date query is required as YYYY-MM-DD`) بدل قائمة محجوزات خاطئة. (4) الرد يحمل الآن **`hasNightRate`** (هل سعر ليلي مهيَّأ أصلًا — `false` للطبيب/الطاولة بالتصميم: غياب السعر الليلي يعني «لا سعر ليلي» لا «فشل تحميل الأسعار»). والسبب الأرجح لبقاء «جارٍ تحميل السعر…» حيًا هو **بطء كل الجلبات (I8)** — طلب التوافر نفسه كان ينتظر في طابور بركة الاتصالات خلف استدعاء مشتركين يستغرق 25 ثانية؛ وبعد I8 يعود فورًا. **على الواجهة:** لا تحجب حجزًا نهاريًا على `nightPricePerUnit === null` — اقرأ `hasNightRate`؛ واعرض `endTime` من الرد مباشرة.
- **اختبارات I3 (محلية):** حجز ملعب 18:00 لساعتين ثم تصفير `endTime` إلى سلسلة فارغة في قاعدة البيانات مباشرةً → القائمة والقراءة المفردة و`my-orders` كلها تعيد `endTime='20:00'` + `durationMinutes=120`؛ و`confirm-payment` يرجع الحقول المخصَّبة؛ والتوافر يرجع نهاري 150 / ليلي 200 + `hasNightRate=true`، وبلا تاريخ 400، وبتاريخ فاسد 400، وللطبيب `hasNightRate=false` مع سعر الكشف 150.

**I4 — إنشاء التذاكر يفشل بصمت (سبب جذري مثبَت: 500 لا 400):**
- **ما ثبت بالمسبار (ضد الكود الحالي):** تذكرة تاجر عادية (`type='other'` + `subject` + `description`) كانت تنجح 201 — فالمسار الأساسي سليم. **والفشل:** (1) إرسال **رمز حجز `BK-...` في حقل `bookingId`** (نموذج مركز المساعدة يقول حرفيًا «مثال: ORD-899 أو BK-999»، والربط من `myOrders` لا يعمل إلا إن كان الرقم محمَّلًا هناك) كان يصل `Postgres` كمعامل `uuid` فيرفض الصياغة وينفجر الخادم بـ **500 Internal Server Error** — بلا تذكرة وبلا رسالة قابلة للفهم: وهذا بالضبط «يرسل ولا يحدث شيء». ونفس الشيء لأي `orderId`/`bookingId` ليس `UUID`. (2) النموذج يرسل `title` لا `subject` و`message` لا `description` وأنواعًا مرادفة (`general`، `technical`...) — والـ DTO القديم كان يرفضها بـ 400 جاف. (3) التاجر لا يستطيع فتح تذكرة عن **طلب/حجز لعميل في نشاطه هو** — الفحص القديم سمح فقط لصاحب الطلب نفسه أو المالك، فتذكرة التاجر عن طلب عميل كانت 403 صامتة.
- **الحل (خادم):** `POST /tickets` يطبِّع كل ما ترسله النماذج فعلًا: `title` ← الموضوع، و`message`/`details` ← الوصف، و`type` مرادفات (`order`→`order_issue`، `booking`→`booking_issue`، `general`/`support`/`technical`/`complaint`/`suggestion`/`inquiry`→`other`؛ وغياب `type` → `other`)، و`bookingCode`/`orderNumber` (أو رمز `BK-`/`ORD-` في حقلي المعرف) تُحلَّان إلى المعرفات عبر رقم التذكرة (`bookingNumber`/`orderNumber`)، ومعرف غير `UUID` ولا رمز يُرفض **400 برسالة واضحة** — لا 500 أبدًا. والمرجع يُفحص ملكيته: العميل صاحب الطلب/الحجز، أو المالك، أو **التاجر مالك النشاط** (عبر الطلب ← النشاط، أو الحجز ← المورد ← النشاط). وهوية المرسل دائمًا من `JWT` (`createdById`) لا من الطلب. **على الواجهة:** يمكن إرسال `bookingCode`/`orderNumber` مباشرةً كما يكتبها المستخدم (أو `bookingId`/`orderId` بالمعرف)؛ وعرض رسالة أي 4xx بدل ابتلاعها — فكل إدخال سيئ الآن له رسالة.
- **اختبارات I4 (محلية):** تذكرة تاجر بـ `type='general'` + `title`/`message` → 201 (`type='other'`، `ticketNumber` بـ `TK-`)؛ ونوع مجهول 400 برسالة؛ و`bookingId='BK-XXXX'` → **404** برسالة تحمل الرمز (لا 500)؛ ومعرف غير `UUID` → 400؛ وبلا موضوع → 400؛ ومالك الملعب يفتح تذكرة عن حجز في ملعبه برمز `BK-` → 201؛ والتذكرة تظهر في `GET /tickets` (عرض المالك).

**I8 — الأداء (السبب الجذري: N+1 عبر بركة Supabase):**
- **ما ثبت بالقياس (قبل الإصلاح — قاعدة محلية، 46 نشاطًا، عدّاد استعلامات `DB_LOGGING=true`):** كل قراءة ثقيلة كانت مئات الاستعلامات: `GET /vendors?withSubs=1` = **398 SELECT**، و`GET /subscriptions/admin/subscribers` = **363**، و`GET /subscriptions/admin/dues` = **363**، و`GET /join-requests` = **362**، وحتى `GET /vendors` بلا ملخصات = **133**. محليًا (Postgres على نفس الجهاز، ~0.7ms للاستعلام) كانت 0.25 ث / 0.20 ث / 0.11 ث / 0.09 ث — لكن كل استعلام حيًا رحلة ذهاب وعودة إلى بركة Supabase (~100ms) فيحوّل الـ 398 استعلامًا إلى ~40 ثانية: وهذا بالضبط الـ 20–50 ثانية الحية. والأسوأ: كل استدعاء للمشتركين كان يشغّل `ensureSubscriptionTerms` (مسح كامل لجدول الخطط **لكل نشاط**) + `backfillSubscriptionPayments` (بحثان لكل سطر تدقيق) فوق الـ N+1. وبركة الاتصالات الافتراضية (10) كانت تتشبع بطلبات المشتركين الطويلة فتتأخر حتى نقاط سريعة بذاتها (`availability` استعلامان فقط) في الطابور — فبدا «كل جلب بطيئًا» وعلقت أسعار الويدجت على «جارٍ تحميل السعر…».
- **الحل (خادم):** (1) **تجميع ملخصات الاشتراك:** `PeopleService.loadSubscriptionContext` يجمّع لكل قائمة نشاطات: المالكين + الأقسام + كل الاشتراكات + كل الخطط + كل الدفعات — **5 استعلامات متوازية لأي عدد نشاطات** — و`buildSubscriptionSummary` (نفس الحساب حرفيًا، بلا أي استعلام) يبني كل صف؛ و`subscriptionSummary` (المفرد) و`subscriptionSummariesBatch` (القوائم) و`listSubscribers` و`duesSummary` و`subscriptionSummariesFor` و`listJoinRequests` كلها تمر عبره — **حقيقة واحدة لا نسختين**. (2) **تجميع الشروط:** `ensureSubscriptionTerms` يقرأ النشاطات والاشتراكات والأقسام والخطط مرة واحدة (4 استعلامات) بدل ~4N. (3) **تجميع الـ backfill:** خرائط الاشتراكات/الخطط محمَّلة مرة واحدة بدل بحثين لكل سطر تدقيق. (4) **تجميع كائنات النشاط:** `enrichVendors` يجمّع الاشتراكات والخطط والمالكين مرة واحدة للقائمة كلها (كان 3 استعلامات لكل نشاط). (5) **فهارس جديدة** (عبر `@Index` — ينشئها `synchronize` عند الإقلاع الحي والمحلي؛ مثبَتة محليًا في `pg_indexes`): `subscriptions.vendorId`، و`subscription_payments.vendorId/subscriptionId/paidAt`، و`vendors.ownerId/categoryId`، و`orders.vendorId/userId`، و`products.vendorId`، و`bookable_resources.vendorId`، و`bookings.userId`، و`couriers.userId`، و`deliveries.courierId`، و`notifications.userId`، و`audit_log.action`، و`support_tickets.createdById`، و`ticket_replies/ticket_internal_notes.ticketId`، و`vendor_team_members.userId`، و`ad_campaigns.vendorId`، و`employee_activity.employeeId`، و`addresses.userId`. (6) **بركة أكبر:** `extra: {max: 20}` (كان الافتراضي 10) — ضمن حدود بركة الجلسات. (7) **مفتاح تشخيص:** `DB_LOGGING=true` يسجِّل كل استعلام SQL (مغلق افتراضيًا؛ لا يُشغَّل حيًا أبدًا).
- **القياس (بعد الإصلاح — نفس قاعدة التطوير المحلية، 46 نشاطًا):**
  | النقطة | قبل (SELECT) | بعد (SELECT) | قبل (زمن) | بعد (زمن) |
  |---|---|---|---|---|
  | `GET /vendors?withSubs=1` | 398 | **10** | 0.25 ث | **0.02 ث** |
  | `GET /subscriptions/admin/subscribers` | 363 | **20** | 0.20 ث | **0.02 ث** |
  | `GET /subscriptions/admin/dues` | 363 | **20** | 0.11 ث | **0.02 ث** |
  | `GET /join-requests` | 362 | **14** | 0.09 ث | **0.02 ث** |
  | `GET /vendors` | 133 | **4** | 0.02 ث | **0.01 ث** |
  | `GET /resources/:id/availability` | 2 | 2 | 0.00 ث | 0.00 ث |
  | `GET /categories` | 1 | 1 | 0.00 ث | 0.00 ث |
  | `GET /tickets` | 6 | 6 | 0.01 ث | 0.01 ث |
  (المشتركون/المستحقات بعد الإصلاح: 20 استعلامًا — منها قراءات الشفاء الكسول؛ وأول قراءة بعد حذوفات أزالت 3 صفوف يتيمة متبقية عبر `DELETE` في الشفاء نفسه.) بحساب ~100ms لرحلة Supabase، الـ 398 استعلامًا (~40 ث) تصبح 10 (~1 ث). **التحقق الحي بعد النشر (2026-11-28 ~19:10 +03، `curl` مباشر):** الصحة 0.65 ث؛ `GET /vendors?withSubs=1` **1.35–1.89 ث** (كانت ~25 ث حيًا) مع 41 نشاطًا وحقل `manuallySuspended` الجديد ظاهر في الرد؛ `GET /categories` 0.76 ث؛ وتوافر الملعب بتاريخ 1.27 ث (نهاري 150 / ليلي 200 / `hasNightRate=true`)؛ والتوافر بلا تاريخ يرجع الآن 400 بدل 500 (النشر الجديد مثبَت حيًا). عدد المشتركين الحي بعد الشفاء لم يُتحقق منه من هذه الجلسة (يحتاج توثيق المالك) — يُتحقق منه في إعادة الفحص الحية.
- **اختبارات:** `python3 test-e2e.py` **473/473** (420 الأساس + 53 جديدة للجولة السادسة)، و`npm run test:e2e` **5/5**، و`npm run build` ناجح. فحص I8 الزمني لكل نقطة ثقيلة (< 5 ثوانٍ محليًا — الفعلي 0.02 ث) + اتفاق صف المشتركين المجمَّع مع العرض المفرد (المستحَق/الحالة/المدفوع طوال الاشتراك).

### 13.19 حزمة إصلاحات الجولة السابعة — 2026-11-28 (N5 اعتماد الاشتراك، N7 إيراد الإعلانات، N8 دفع الحجز، N2 حالة الاشتراك بعد إعادة التفعيل، N1 تسرّب الحالة الخام)

**N5 — مبلغ الاشتراك في اعتماد الانضمام كان يُتجاهل (سبب جذري مثبَت):**
- **ما ثبت:** نموذج الاعتماد في الواجهة يرسل دائمًا **الاثنين معًا**: `amountMonthly` (المبلغ الذي كتبه المالك، مثلًا 500) **و** `planId` (خطة شريحة الفئة من `w4PlanForCategory` — للملاعب 600). و`setVendorTerms` كان يفضّل `planId` على `amountMonthly` (`if (dto.planId) ... else if (dto.amountMonthly)`) فيُطبَّق 600 صامتًا. وسبب ثانٍ: `approveVendorJoin` كان يرجع كائن النشاط **المخصَّب قبل تطبيق الشروط** (من `setVendorStatus`)، فحتى لو طُبِّقت الشروط صحيحًا بدا الرد 600 — والواجهة تعكس `res.vendor` مباشرة في بطاقة النشاط وصفحة التاجر.
- **الحل (خادم):** (1) في `setVendorTerms` **المبلغ الصريح يفوز دائمًا**: عند وجود `amountMonthly` يُستخدم (يُبحث عن خطة بذلك السعر أو تُنشأ)، و`planId` يُستخدم فقط عند غيابه؛ والتحقق: عدد محدود `>= 0` (الصفر قرار مالك مشروع — «صفر مسموح» — والسالب/`NaN` → 400). (2) `approveVendorJoin` **يعيد قراءة النشاط بعد الشروط** فيرجع الرد القيمة المعتمدة فعلًا. **على الواجهة:** لا تغيير في الاستدعاء — `POST /vendors/:id/approve {ownerId, amountMonthly, commissionPercent, planId}` كما هو؛ اقرأ `subscriptionAmount`/`commissionPercent`/`subscriptionStanding` من الرد (أو من `GET /vendors/:id`).
- **اختبارات N5 (محلية):** اعتماد ملعب بـ `amountMonthly=500 + planId=600` → الرد والقراءة المفردة وعرض الاشتراك الواحد وصف المشتركين كلها 500 + عمولة 10% + حالة `owed`؛ و`amountMonthly=-5` → 400؛ و`PATCH /vendors/:id/terms` بنفس المزيج → 500.

**N7 — إيراد الإعلانات بعد حذف حملة مدفوعة (قرار محاسبي + حقلان):**
- **ما ثبت:** لم يكن هناك دفتر مدفوعات للإعلانات إطلاقًا — `revenuePaidTotal` كان يُحسب من صفوف `ad_campaigns` نفسها، والحذف **صلب** (`DELETE /ads/:id` يزيل الصف)، فحذف الحملة كان يمحو الإيراد معها. والقرار: **الاحتفاظ بالمال المدفوع فعلًا مقصود محاسبيًا** (حذف الحملة ليس استردادًا)، لكن بطاقة «مجموع الحملات المعتمدة» يجب أن تقرأ **0** مع 0 حملات.
- **الحل (خادم):** **جدول جديد `ad_payments`** (من `synchronize`): سطر واحد لكل حملة مدفوعة يُكتب عند الإنشاء (`paidAmount > 0` — الدفع يتم عند إنشاء الإعلان)، ويبقى بعد حذف الحملة. و`GET /ads/report` يرجع الآن حقيقتين منفصلتين:
  - **الدفتر (يبقى بعد الحذف):** `revenuePaidTotal` = مجموع دفتر `ad_payments` (المال المستلم فعلًا)، و`paidCampaignsEver` = عدد صفوف الدفتر.
  - **الحي (0 مع 0 حملات):** `approvedCampaignsRevenue` = مجموع `paidAmount ?? price` للحملات **المعتمدة** فقط، و`livePaidCampaigns` = عدد الحملات الحية (معتمدة + موقوفة) ذات `paidAmount > 0`، و`revenueAds` = مجموع الحملات الحية (معتمدة + موقوفة) كما كان، و`paidCampaigns` = نفس عدّ الحملات الحية المدفوعة (للتوافق الخلفي). و`revenuePending` كما كان (مدفوعات حملات قيد المراجعة). **ملء رجعي:** عند أول استدعاء للتقرير تُنشأ صفوف دفتر للحملات المدفوعة التي سبقت الدفتر (مكررة حسب `adId` — آمنة الإعادة).
  - **على الواجهة:** بطاقة «إجمالي إيراد الإعلانات المدفوع» تقرأ `revenuePaidTotal` (تبقى 150 بعد حذف حملة بـ 150)؛ وبطاقة «مجموع الحملات المعتمدة» تقرأ **`approvedCampaignsRevenue`** (0 مع 0 حملات)؛ وبطاقة «الحملات المدفوعة» تقرأ `paidCampaigns` (حية) أو `paidCampaignsEver` (إجمالي المدفوعات) حسب المعنى المقصود.
- **اختبارات N7 (محلية):** إنشاء حملة مدفوعة 150 + اعتماد → التقرير: الدفتر +150 والحي المعتمد +150؛ حذف الحملة → التقرير: الدفتر ما زال +150 (`paidCampaignsEver` +1) بينما `approvedCampaignsRevenue` و`livePaidCampaigns` و`revenueAds` و`paidCampaigns` عادت للأساس.
  > **عُكس هذا القرار في الجولة التاسعة — انظر §13.21:** حذف الحملة يعكس قيدها الآن، والدفتر 300 / 2 الحي صُحّح إلى 150 / 1 بالملء `healAdLedger()`؛ واختبار N7 أعلاه حُدّث ليتوقع عودة الدفتر للأساس بعد الحذف.

**N8 — إيصال الحجز يقول «غير مدفوع» رغم أن الحجز مدفوع مسبقًا (قاعدة العمل):**
- **ما ثبت:** الحجوزات مدفوعة مسبقًا فقط ولا بوابة دفع — العميل يحوّل المبلغ بنفسه لبيانات التاجر (محفظة/بنك/إنستاباي) الظاهرة بعد الحجز، والتاجر يؤكد الاستلام عبر `POST /bookings/:id/confirm-payment`. لكن **العميل لم يكن يملك أي خطوة يسجّل بها التحويل**: فبعد نافذة التأكيد (التي تقول «مدفوع مسبقًا فقط — لا يوجد دفع عند الاستلام») بقي `paymentStatus='awaiting_payment_confirmation'` حتى يؤكد التاجر، فقرأ الإيصال «غير مدفوع — ادفع من حجوزاتي» (والإيصال نفسه كان يكتب «حالة الحجز: مؤكد» ثابتًا رغم أن الحالة انتظار تأكيد).
- **الحل (خادم):** **نقطة جديدة `POST /bookings/:id/mark-paid`** (تصريح `bookings.create` — يحمله كل عميل يستطيع إنشاء حجز — + فحص ملكية في الخدمة: صاحب الحجز أو المالك فقط): العميل يعلن إتمام التحويل المباشر («أكدت التحويل») → `paymentStatus='paid'` (المال **أُرسل**) وتبقى `status='awaiting_payment_confirmation'` حتى يؤكد التاجر الاستلام عبر `confirm-payment` (فيصبح `confirmed` ويبقى `paid`). والنقطة آمنة الإعادة (استدعاء ثانٍ يرجع الحجز كما هو)، وترفض حجزًا ملغيًا أو مؤكدًا بـ 400، وتكتب تدقيقًا (`booking.payment_marked_paid`) وتُشعر التاجر («أكّد العميل تحويل مبلغ الحجز — راجع استلام الدفع»). **قاعدة العمل (مدفوع مسبقًا عند التأكيد):** الإيصال يقرأ `paymentStatus` — فبعد هذه الخطوة يقرأ «مدفوع» ويتفق مع النافذة. **على الواجهة:** شاشة بيانات الدفع (`w3PayDetailHTML`) تحتاج زر «أكدت التحويل» يستدعي هذه النقطة بعد التحويل الفعلي (بدل زر «تم — أغلق النافذة» وحده)؛ ولا يُسمَّى الحجز «مؤكدًا» قبل `confirm-payment` من التاجر. ملاحظة تصميم: لم يُجعَل الإنشاء نفسه `paid` — فذلك «مدفوع» مختلق لحجز لم يُدفع بعد، وهو بالضبط ما حاربته الجولات السابقة.
- **اختبارات N8 (محلية):** إنشاء حجز ملعب بفودافون كاش → `awaiting`؛ وغريب لا يستطيع `mark-paid` (403)؛ وصاحب الحجز `mark-paid` → `paymentStatus='paid'` والحالة ما زالت انتظار تأكيد؛ واستدعاء ثانٍ 200 + `paid`؛ وقراءة الإيصال `GET /bookings/:id` → `paid`؛ وتأكيد التاجر → `confirmed` + `paid`.

**N2 — سطر تفصيل الاشتراك يبقى «موقوف» بعد إعادة التفعيل (سبب جذري مثبَت جزئيًا):**
- **ما ثبت:** مسارا إعادة التفعيل في الخادم **يمسحان صف الاشتراك صحيحًا** (المفتاح `PATCH /vendors/:id/active {active:true}` عبر `setVendorStatus('approved')` يحوّل `suspended/past_due/grace` → `active`؛ و`POST /subscriptions/vendor/:id/reactivate` يفعل الشيء نفسه) — ومثبَت محليًا بالاختبار أن `GET /subscriptions/vendor/:id` و`GET /vendors?withSubs=1` وصف المشتركين كلها تقرأ `owed` بعد إعادة التفعيل. **لكن** سطر التفصيل في **تفاصيل المستخدم** (`GET /admin/users/:id/details` — نافذة تفاصيل العضو التي تعرض «حالة الاشتراك» لكل نشاط يملكه) كان يرجع **حالة الصف الخام مباشرة** (`sub.status`) — قيمة مخزَّنة قديمة لا تُشتق من الدفتر — فهي السطح الوحيد الذي يستطيع عرض حالة قديمة بعد إعادة التفعيل.
- **الحل (خادم):** `userDetails` يقرأ الآن حالة الاشتراك من **الحقيقة الواحدة** (`PeopleService.subscriptionSummariesFor`): فـ `vendors[].subscription.status` و`standing` و`subscriptionStatus` كلها = الحالة المشتقة من الدفتر (`paid/owed/grace/suspended/none`)، والحالة الخام للصف تبقى فقط في `subscriptionRowStatus` (معناها «الشروط مفعَّلة» لا «دفع»). **على الواجهة:** سطر «حالة الاشتراك» في تفاصيل العضو يقرأ `subscription.status` (أو `standing`) كما هو — لا حاجة لتغيير الاسم؛ وإن وُجد سطر آخر يقرأ حالة خامًا من أي مصدر فهو خطأ واجهة لا خادم (لم يعد أي رد خادم يقدّم الخام كحالة).
- **اختبارات N2 (محلية):** إطفاء بالمفتاح → التفاصيل `suspended` (الدفتر والصف متفقان)؛ وتشغيل بالمفتاح → العرض المفرد `owed` + التفاصيل `owed` مع `subscriptionRowStatus='active'` + `?withSubs=1` متفق؛ وإيقاف لعدم دفع → `reactivate` → التفاصيل `owed` مع الصف `active`.

**N1 — تدقيق: لا حالة خام تُقرأ كحالة اشتراك في أي رد:**
- **ما ثبت:** ثلاثة تسريبات: (1) قائمة `GET /vendors` **الخفيفة** (بلا `?withSubs=1`) كانت تضع حالة الصف الخام (`'active'`) في `subscriptionStatus` — فكان النشاط نفسه يُقرأ «مدفوع» من القائمة العادية و«متأخر» من `?withSubs=1`، وهذا بالضبط تذبذب بطاقة قائمة الأنشطة حيًا (مدفوع/متأخر). (2) تفاصيل المستخدم (انظر N2). (3) `GET /subscriptions/due/list` يرجع صفوفًا خامًا — لكنه يصفّي `active/grace` فقط فلا يعرض `suspended` أبدًا، وتسميته «نشط» لا «مدفوع» — تُرك كما هو.
- **الحل (خادم):** (1) `listVendors` **تحمّل الملخصات المجمَّعة دائمًا** (معامل `?withSubs` ما زال مقبولًا للتوافق لكنه لم يعد يبوّب الحالة — التكلفة ~6 استعلامات إضافية للقائمة كلها بعد تجميع الجولة السادسة I8) فكل كائن نشاط يحمل الحالة المشتقة من الدفتر؛ و(2) احتياطي `enrichVendor` عند غياب الملخص أصبح `null` («مجهول») لا الحالة الخام أبدًا؛ و(3) تفاصيل المستخدم (N2). والمشتركون والمستحقات وطلبات الانضمام وعرض الاشتراك الواحد كانت تقرأ الملخص المشتق أصلًا — مثبَتة بالتدقيق.
- **اختبارات N1 (محلية):** القائمة العادية `GET /vendors` لا تحمل `subscriptionStatus='active'` لأي نشاط، وقيمها كلها من (`paid/owed/grace/suspended/none`/null)؛ والقائمة العادية و`?withSubs=1` متفقتان لنفس النشاط (حالة `owed` ومبلغ 500).

### 13.20 حزمة إصلاحات الجولة الثامنة — 2026-11-28 (الوظائف، البحث عن دواء، صدق التقييمات، عربون القاعة، بيانات الأطباء، منتجات المحلات/السيارات/الكورسات/الخدمات، حجز بمنتج، سجل المدفوعات، D5)

**مبدأ عام (يخص كل بنود هذه الجولة):** الـ seed يعمل فقط عندما تكون الجداول فارغة، فكل إصلاح لبيانات حية أدناه له مساران متطابقان من مصدر واحد (`src/round8-seed-data.ts`): مسار الـ seed لقاعدة جديدة، و**ملء إقلاعي (boot heal) آمن الإعادة** يعمل عند كل إقلاع ولا يطبَّق إلا عندما تكون القيمة القديمة ما زالت موجودة — ولا يُحذف أي صف حي أبدًا. الملء يسجَّل في سجل الإقلاع (`[round8-catalog]`, `[round8-jobs]`).

**1 — الوظائف (جديد — جداول `jobs` + `job_applications` + `seeker_profiles`):**
- `GET /jobs` (عام): `?specialization=` تطابق تام، و`?q=` بحث نصي في العنوان/الشركة/الوصف. مثال:
  `[{"id":"…","title":"محاسب مالي","companyName":"شركة النخبة للتوظيف","vendorId":"…","location":"ديرب نجم","type":null,"salaryText":"6000 جنيه","description":"محاسب خبرة سنتين…","specialization":"محاسبة","createdAt":"…"}]`
- `POST /jobs` (تصريح `jobs.create` — تاجر لنشاطه أو المالك): `{vendorId, title, companyName?, location?, type?, salaryText?, description?, specialization?}` — و`companyName` افتراضيًا اسم النشاط. 404 لنشاط غير موجود، 403 لنشاط لا يملكه التاجر.
- `POST /jobs/:id/apply` (تصريح `jobs.apply` — أي مستخدم مسجَّل): `{name, phone, notes?}` → 201؛ وتقديم ثانٍ من نفس المستخدم → **409** (فهرس فريد `(jobId, userId)` + فحص مسبق).
- `GET /jobs/applications/mine` (تصريح `jobs.apply`): طلباتي مع عنوان الوظيفة واسم الشركة.
- `GET /jobs/applications` (موثَّق — المالك: الكل، التاجر: طلبات وظائف أنشطته فقط) و`DELETE /jobs/applications/:id` (موثَّق — المتقدم نفسه يسحب طلبه، أو المالك يحذف أي صف) و`DELETE /jobs/seekers/:id` (موثَّق — الباحث نفسه أو المالك) — **جولة 10**: لم تكن هناك نقاط حذف أصلًا (404 `Cannot DELETE`) فكانت الصفوف اليتيمة بلا إزالة؛ وحذف الحساب (`DELETE /admin/users/:id`) يحذف الآن طلبات الوظائف وملفات الباحثين مع الحساب.
- `GET /jobs/seekers` (عام، `?specialization=` اختياري) و`POST /jobs/seekers` (تصريح `seekers.create`): `{name, title?, specialization?, experience?, phone?, area?, note?}` — **جولة 10 (J-1/J-7):** الواجهة ترسل `{name, specialization, area, phone, note}` بلا `title` إطلاقًا فكان الإنشاء 400 دائمًا؛ `title` اختياري الآن ويُشتق من التخصص (`باحث عن عمل — <التخصص>`)، و`area` + `note` تُخزَّنان وتُرجعان (الرد يحمل `note` و`notes` معًا).
- **البذرة:** الوظائف الأربع من `JOBS_SEED` في الواجهة منقولة كما هي — بما فيها ربط التاجر كما في المصفوفة (`job2` لمطعم دار الضيافة `b-food1`، و`job4` لمركز التفوق `b-edu1`)؛ فاسم صاحب العمل (`companyName`) هو مصدر الحقيقة، والربط يتبع المصفوفة حرفيًا. الملء يضيفها فقط عندما يكون جدول `jobs` فارغًا.
- **اختبارات (محلية):** الوظائف الأربع موجودة عامًا بلا رمز، والشكل/الشركة/الراتب/التخصص مطابقة للمصفوفة؛ والتصفية بالتخصص والبحث النصي؛ ونشر تاجر لوظيفة (الشركة افتراضيًا اسم نشاطه) و403 للعميل؛ والتقديم 201 ثم 409 مكررًا؛ و`applications/mine`؛ و404 لوظيفة غير موجودة؛ وإنشاء باحث وظهوره في القائمة العامة والتصفية.

**2 — البحث عن دواء (جديد):**
- `GET /drugs?q=` (عام): يبحث في **منتجات الصيدليات فقط** (نشاطات فئة `pharmacies`) بالاسم/الوصف؛ و`q` الفارغة ترجع منتجات الصيدليات (حد 50). مثال:
  `[{"id":"…","name":"باراسيتامول 500 (24 قرص)","price":35,"oldPrice":null,"pharmacyName":"صيدلية الشفاء","vendorId":"…","inStock":true}]`
  و`inStock = stock > 0 AND isAvailable` — والدواء غير المتوفر يظهر أيضًا بـ `inStock:false` (ليطلب العميل بديلًا بدل غياب صامت).
- **البذرة:** الأدوية الثمانية من `MEDS` في الواجهة كمنتجات حقيقية، كل دواء لصيدلية **واحدة** كما في المصفوفة (`md1/md2/md4/md6/md8` للشفاء، `md3/md5/md7` للحياة)؛ وغير المتوفر (`md2`, `md5`) بمخزون 0 و`isAvailable:false`. الملء يضيف الغائب منها بالمطابقة (الاسم + النشاط).
- **اختبارات (محلية):** باراسيتامول من الشفاء بـ 35 ومتوفر؛ وأموكسيسيلين غير متوفر لكنه ظاهر؛ و`q` الفارغة ≥ 8 وكلها بصيدلية؛ و«فيتامين» يجد الدواء في الصيدليتين.

**3 — صدق التقييمات:**
- **ما ثبت:** الـ seed يكتب `ratingAvg` بقيم 4.x مع `ratingCount = 0` — متوسط بلا مراجعات، تناقض ذاتي.
- **الحل (خادم):** كل مسلسِل نشاط (`enrichVendor` — القائمة والعرض المفرد والإنشاء والاعتماد) يرجع الآن **`ratingAvg: null` عندما يكون `ratingCount === 0`** (وإلا الرقم كما هو)؛ و`ratingCount` يبقى 0 — لا تُختلق أعداد مراجعات. وكذلك `avgRating` في التحقق من الشارة (`VendorVerification.avgRating` — العمود أصبح nullable، و`refreshCompletedOrders` يضعه `null` بلا مراجعات)؛ وشارة `premium_partner` ما زالت تشترط `avgRating >= 4.5` (فـ `null` تُعامل 0 فلا يتأهل نشاط بلا مراجعات). والرد الخام الوحيد المتبقي (`reactivate` في `PeopleService`) يُنسَّخ بنفس القاعدة. وتقييم المندوب (`courier.ratingAvg`) لم يُمس — فهو كيان آخر بلا عدّاد مراجعات أصلًا.
- **اختبارات (محلية):** كل نشاط في `GET /vendors` بـ `ratingAvg null` مع `ratingCount 0`؛ والعرض المفرد كذلك؛ وتحقق الشارة `avgRating null`.

**4 — عربون القاعة مقابل الإجمالي:**
- **ما ثبت:** مورد القاعة `pricePerUnit=3000` **و** `depositAmount=3000` — العربون = الإجمالي، ويناقض «يُخصم من إجمالي الحجز».
- **القرار:** **الإجمالي يصبح 10000، والعربون يبقى 3000 (30%)**. والـ seed والملء يطبّقان ذلك (الملء فقط عندما ما زال الصف 3000/3000)، ونص `depositRefundPolicy` أصبح: «عربون حجز القاعة 3000 جنيه من إجمالي 10000 جنيه — يُخصم من إجمالي الحجز؛ يُسترد كاملًا عند الإلغاء قبل 7 أيام، ويُسترد 50% عند الإلغاء قبل 3 أيام، ولا يُسترد عند الإلغاء بعد ذلك.»
- **اختبارات (محلية):** مورد `hall`: `pricePerUnit=10000` و`depositAmount=3000` والنص يذكر 10000.

**5 — بيانات الأطباء:**
- **ما ثبت:** `b-doc1` (عيادة د. أحمد سامي) و`b-doc2` (مركز النور الطبي) كانا بـ 150 جنيه / 09:00–17:00 رغم أن ساعات النشاط المعلنة مختلفة؛ ونشاط عيادة الأطفال بلا وصف/ساعات إطلاقًا.
- **الحل (خادم):** `b-doc1`: رسم **200** + ساعات **17:00–22:00** (ساعات النشاط «5 مساءً — 10 مساءً»)؛ و`b-doc2`: رسم **150** + ساعات **09:00–23:00** (ساعات النشاط «9 صباحًا — 11 مساءً»)؛ و**عيادة الأطفال (د. أحمد — أطفال) تبقى 150 / 09:00–17:00** — والاختبار يأخذ `resources[0]` حسب النوع ويفترض هذه القيم، فأُضيف ترتيب حتمي `createdAt ASC` لـ `GET /resources` ليبقى أول مورد طبيب هو عيادة الأطفال (المُنشأة أولًا). ونشاط عيادة الأطفال مُلئ وصفه وساعاته («عيادة أطفال — كشف ومتابعة للأطفال وحديثي الولادة.» / «9 صباحًا — 5 مساءً»)؛ والهاتف تُرك فارغًا — لا مصدر له ولا يُختلق. والملء يطبّق نفس القيم حيًا محميًا باسم النشاط. (أن رسم 0 كان يظهر في الواجهة فلأنها لم تكن تقرأ مورد الخادم أصلًا — إصلاحها على فريق الواجهة.)
- **اختبارات (محلية):** موارد الأطباء الثلاثة بالرسم/الساعات الصحيحة، وعيادة الأطفال دون تغيير، وأنشطة الأطباء تحمل الوصف والساعات.

**6 — منتجات المحلات (جديد — كان النشاطان بلا منتجات):**
- `b-shp2` (العطور الملكية) — 5 عطور: «عود ملكي شرقي (30 مل)» 450، «مسك أبيض نقي» 180، «عطر فرنسي «ليالي باريس» (100 مل)» 650 (قديم 750)، «عطر عود وعنبر (50 مل)» 520، «مسك الطهارة (12 مل)» 120.
- `b-shp1` (مول ديرب التجاري) — 5 سلع/هدايا: «طقم هدايا (عطر + شمعة)» 350، «شنطة يد جلد طبيعي» 480، «ساعة يد كلاسيكية» 750 (قديم 900)، «لعبة أطفال تعليمية» 220، «طقم أكواب زجاج (6 قطع)» 160.
- **اختبارات (محلية):** كل نشاط ≥ 5 منتجات بالأسماء والأسعار المختارة.

**7 — منتجات المركبات/الكورسات/الخدمات (نقل مصفوفات الواجهة المحلية إلى منتجات خادم حقيقية — الأسعار منسوخة حرفيًا):**
- **المركبات** (`VEHICLES`): `vh1` إلنترا 2019 بـ 720000، `vh2` أوبترا 2025 بـ 890000، `vh3` هوندا 150 بـ 68000، `vh5` سيراتو 2016 بـ 560000 — كلها لـ `b-car1`؛ و`vh4` بطارية 70 أمبير بـ 3200 لـ `b-car2` كما في المصفوفة (مخزون 1 للمركبات، 8 للبطارية).
- **صيانة السيارات** (`MAINT_PRICES` → `b-car2`): «صيانة سيارات — ميكانيكا (كشف مبدئي)» 150، «كهرباء سيارات (كشف مبدئي)» 120، «غسيل وتلميع» 80، «إطارات وبطاريات» 100.
- **الكورسات** (`TEACHERS`): الاسم = المادة + المدرس، والسعر = سعر الكورس، والوصف يحمل المدرس/المادة/المرحلة/النوع + الوصف الأصلي: «رياضيات — أ. محمد الشريف» 100، «لغة إنجليزية — أ. سارة نبيل» 80، «فيزياء — مجموعة الفيزياء — مركز التفوق» 120، «لغات — دورة محادثة اللغة الإنجليزية» 600، «تدريب مهني — دورة صيانة الموبايلات» 800 — كلها لـ `b-edu1`؛ و«تأسيس أطفال — حضانة براعم المستقبل — يوم تعريفي» 50 لـ `b-edu2` كما في المصفوفة.
- **الخدمات المنزلية** (`SVC_PROVIDERS` — 21 مقدّمًا): بالتقسيم حسب نوع الخدمة بين نشاطي الخدمات المنزلية: سباكة/كهرباء/نجارة/صيانة أجهزة (9) → `b-hsv1` (أبو يوسف — كهرباء وصيانة)؛ ودهانات/تكييف/تنظيف/مكافحة حشرات/نقل أثاث/حدائق (12) → `b-hsv2` (شركة اللمسة)؛ والاسم = اسم المقدّم، والسعر = سعره، والوصف يحمل نوع الخدمة والوصول والتقييم.
- **المجموع:** 54 منتجًا جديدًا (8 أدوية + 10 محلات + 5 مركبات + 4 صيانة + 6 كورسات + 21 خدمة منزلية) — كلها في `src/round8-seed-data.ts`، والملء يضيف الغائب بالمطابقة (الاسم + النشاط).
- **اختبارات (محلية):** كل مجموعة بالأسماء والأسعار الدقيقة والنشاط الصحيح.

**8 — الحجز بمنتج اختياري:**
- `POST /bookings` يقبل الآن `productId` اختياريًا: يجب أن ينتمي المنتج لنشاط المورد (وإلا 400)؛ وعند وجوده **السعر/العربون من المنتج**: `unitPrice = سعر المنتج`، و`totalPrice = unitPrice × الساعات` (والطبيب ×1) — وحجوزات الطاولات تحتفظ بقاعدة العربون (الإجمالي = العربون) حتى مع منتج. والحجز يخزّن `productId` ويُرجع `productId` + `productName` في الإنشاء والقائمة والعرض المفرد و`mark-paid` و`confirm-payment` و`cancel` (عبر `presentBookingLoaded` — فالقراءات المفردة كانت تفقد اسم المنتج).
- **اختبارات (محلية):** حجز ملعب ليلي بمنتج «ساعة» 150 لساعتين → الإجمالي 300 لا 400 (سعر الليل)؛ ومنتج نشاط آخر → 400؛ والقراءة المفردة تحمل `productId` + `productName`.

**9 — سجل المدفوعات (D3/N8):**
- **ما ثبت:** `POST /bookings/:id/mark-paid` كان يضع `paymentStatus='paid'` فقط — بلا وقت دفع ولا لقطة طريقة؛ وتبويب «مدفوعاتي» للعميل لم يكن له مصدر خادم.
- **الحل (خادم):** عمودان جديدان (`synchronize`): `Booking.paidAt` و`Order.paidAt` (وقت تأكيد الدفع)؛ و`mark-paid` يختم `paidAt` الآن (والطريقة محفوظة أصلًا في `paymentMethod` المختار عند الحجز)، و`confirm-payment` (الحجز والطلب) يختمه إن لم يكن مختومًا. ونقطة جديدة **`GET /payments/mine`** (تصريح `bookings.view` — يحمله كل عميل — + نطاق صارم بـ `userId` الخاص بالمتصل): عمليات دفع العميل من **حجوزاته المدفوعة** (`paymentStatus='paid'`) + **طلباته المدفوعة**، مرتبة من الأحدث: مثال:
  `[{"kind":"booking","id":"…","code":"BK-…","title":"ملعب النجوم الخماسي","amount":200,"method":"vodafone_cash","vendorId":"…","vendorName":"ملعب النجوم الخماسي","date":"2026-11-28T…","paidAt":"2026-11-28T…"}, {"kind":"order","id":"…","code":"DN-…","title":"طلب DN-…","amount":255,"method":"vodafone_cash","vendorId":"…","vendorName":"مطعم الشيف — ديرب نجم","date":"…","paidAt":"…"}]`
  والتاريخ هو `paidAt` (والاحتياطي `updatedAt` للصفوف المدفوعة قبل الجولة الثامنة)؛ والمستردة (`refunded`) مستبعدة.
- **اختبارات (محلية):** إنشاء حجز → `mark-paid` → `paymentStatus='paid'` مع `paidAt` ولقطة الطريقة؛ و`/payments/mine` يظهر عملية الحجز (المبلغ/الطريقة/الرمز/التاريخ) والطلب المدفوع السابق؛ والنطاق: متصل آخر لا يرى عملية غيره.

**10 — D5 — تحقق من الانقطاعات المتقطعة 500 (جانب الخادم):**
- **ما فُحص في الكود:** (1) تجمّع الاتصالات: `max: 20` منذ الجولة السادسة، لكن **بلا أي مهلة** — فاتصال متعثر مع موزّع Supabase كان يمكن أن يحبس طلبًا (وخانة تجمّع) **إلى الأبد**، وNest بلا مهلة طلب افتراضية — وهذا يطابق ظهور «تعذّر الاتصال بالخادم» المتقطع عند تكدّس الخانات. (2) لا مرشح استثناءات عام — فأي 500 كان يُسجَّل عبر مسجّل Nest الافتراضي فقط بلا مسار/طريقة الطلب، ولا شيء يُسجَّل إطلاقًا عند رفض غير معالَج. (3) الاستعلامات غير المحدودة: كل قوائم القراءة الثقيلة محددة (`take` 10/50/200 — الإشعارات 50، والتدقيق 200، والتفاصيل 10) أو جداول صغيرة (41 نشاطًا)؛ وقوائم المالك للطلبات/الحجوزات بلا `take` لكنها جداول تجريبية صغيرة — لم يُعثر على استعلام غير محدود يفسّر العطل. (4) `synchronize: true` عند الإقلاع ومسارات الإقلاع البطيئة (الملءات) كلها داخل `try/catch` ولا تُفشل الإقلاع.
- **الحل (خادم):** (1) ضبط التجمّع: `connectionTimeoutMillis: 5000` (فشل سحب الاتصال بعد 5 ثوانٍ بدل الانتظار الأبدي)، و`statement_timeout: 30000` (قتل أي استعلام يتجاوز 30 ثانية — ولا استعلام مشروع هنا يصل إليها بعد تجميع الجولة السادسة)، و`idleTimeoutMillis: 30000` (تدوير الاتصالات الخاملة فلا يبقى مقبس موزّع ميت). (2) **مرشح استثناءات عام جديد** (`src/http-exception-filter.ts`): يسجّل كل 5xx مع الطريقة + المسار + التتبع الكامل (`[http-500]`) ويمرّر الرد كما هو دون تغيير شكل أجسام `HttpException`. (3) معالجا `unhandledRejection` و`uncaughtException` يسجّلان السبب بالتتبع بدل إعادة تشغيل صامتة.
- **ما لم يُثبَت:** لا يمكن قراءة سجلات Railway من هذه الآلة الافتراضية — فإن كان العطل من جهة المنصة (إعادة تشغيل/بداية باردة) فلن يظهر في الكود؛ والمرشح الجديد هو ما يجعل العطل القادم قابلًا للتتبع في سجلات Railway. وفريق الواجهة يضيف إعادة المحاولة/التراجع من جانبه.
- **اختبارات D5 (محلية):** خطأ 404 ما زال جسم JSON صحيحًا (`statusCode`) بعد المرشح؛ ودفعة 10 قراءات متتالية لقائمة النشاطات كلها 200 (التجمّع لا يتعثر).

**11 — تحقق (محلي):** `npm run build` ناجح؛ و`test-e2e.py` **552/552** على قاعدة جديدة (508 + 44 فحصًا جديدًا)؛ واختبار الدخان Jest **5/5**. والإعادة الثانية على نفس القاعدة: 550/552 — والفاشلان الوحيدان هما فحصا I3 (الجولة السادسة) المعروفان مسبقًا: فالعميل المشترك يُرقَّى إلى تاجر في منتصف المجموعة (سطر ~475) فيفشل افتراض «عميل عادي» في الإعادة؛ وهما ينجحان على قاعدة جديدة، ولم تُمسّا في هذه الجولة (وفحص R8 للقراءة المفردة يستخدم عميلًا جديدًا لكل تشغيل لنفس السبب). **سعر الملعب النهاري 150 / الليلي 200 لم يُمس**؛ وخط الأساس الحي (10 حسابات، 41 نشاطًا، 41 اشتراكًا / 13250 جنيهًا مستحقًا، ملعب النجوم 600 مستحق نشط) لم يتغير.

**12 — حجوزات الخدمات (جديد — عقد ناقص وجده فريق الواجهة):**
- **ما ثبت:** `createSvcBooking` في الواجهة كان **محليًا فقط** — لا نقطة خادم إطلاقًا لحجوزات الخدمات (المنزلية، الكورسات، صيانة السيارات، خدمات المناسبات)، وكانت التأكيدات تمر عبر تذكرة للتاجر كحل مؤقت.
- **الحل (خادم):** نقطة جديدة **`POST /bookings/service`** (تصريح `bookings.create` — يحمله كل عميل) تعيد استخدام كيان `Booking` نفسه: `{vendorId, productId, date, timeSlot, paymentMethod, notes?}` — و`productId` **إلزامي** (السعر منه — فحجز خدمة بلا خدمة مسعّرة بلا معنى) ويجب أن ينتمي للنشاط (وإلا 400)؛ و`timeSlot` إما `morning` (= 09:00) أو `afternoon` (= 15:00) أو `evening` (= 19:00) أو وقت `HH:MM` مباشرةً (وإلا 400)؛ و`date` بصيغة `YYYY-MM-DD`؛ والدفع مسبق فقط (رفض `cash_on_delivery`/`cash_on_site` بـ 400)؛ والنشاط الموقوف → 400. والصف: `resourceId: null` (عمود `bookings.resourceId` أصبح nullable — والفهرس الفريد الجزئي يعامل `NULL` كقيم مميزة فلا تعارض كاذب)، و`vendorId` على الصف مباشرة، و`totalPrice = سعر المنتج`، ومدة ساعة واحدة (`startTime + 60 دقيقة`)، و`status`/`paymentStatus` = `awaiting_payment_confirmation`. ونفس التدفق المدفوع مسبقًا يطبَّق دون تغيير: العميل يعلن التحويل عبر `POST /bookings/:id/mark-paid` (يختم `paidAt`)، والتاجر يؤكد الاستلام عبر `POST /bookings/:id/confirm-payment` (يصبح `confirmed` + `paid`). والرد:
  `{"id":"…","bookingNumber":"BK-…","userId":"…","resourceId":null,"vendorId":"…","vendorName":"أبو يوسف — كهرباء وصيانة","productId":"…","productName":"محمود السباك","date":"2027-01-10","startTime":"09:00","endTime":"10:00","hoursCount":1,"totalPrice":200,"depositPaid":0,"status":"awaiting_payment_confirmation","paymentMethod":"vodafone_cash","paymentStatus":"awaiting_payment_confirmation","paidAt":null,"unitPrice":200,"timeSlot":"morning","durationMinutes":60,"slotMinutes":60,"startHour":9,"endHour":10,"notes":"تسريب في الحمام."}`
  والظهور: في `GET /bookings` للعميل (حسب `userId`) وللتاجر (حسب `vendorId` على الصف — فحجوزات الخدمات بلا مورد)، وفي `GET /my-orders` (بـ `resourceType: 'service'` + `productName`)، وفي `GET /payments/mine` بعد `mark-paid`. وكل مسارات القراءة/الإلغاء/التأكيد (`getBooking`، `markBookingPaid`، `confirmBookingPayment`، `cancelBooking`، `presentBookings`، `listMyPayments`، `/my-orders`، وتقارير المالك، وحذف النشاط — الذي يحذف حجوزات الخدمات حسب `vendorId`) أصبحت تتحمل `resourceId` فارغًا (7 أخطاء أنواع أُصلحت في `admin`/`ops`/`commerce`). وموعد الاستوديو يبقى تذكرة (بلا نقطة مسعّرة)؛ والقاعة لها موردها المسعّر أصلًا.
- **اختبارات (محلية):** إنشاء حجز خدمة «محمود السباك» 200 صباحًا (09:00–10:00، انتظار تأكيد، `resourceId null`)؛ و400 بلا `productId`، و400 بمنتج نشاط آخر، و400 بـ `timeSlot` سيئ، و400 للدفع عند الاستلام، و404 لنشاط غير موجود؛ و`timeSlot` بصيغة `HH:MM` (16:30–17:30)؛ و`mark-paid` → `paid` + `paidAt`؛ وتأكيد التاجر (المالك) → `confirmed` + `paid`؛ والظهور في حجوزات العميل وحجوزات التاجر و`/my-orders` (باسم النشاط ونوع `service`) و`/payments/mine`. والمجموعة الكاملة بعد هذه الإضافة: **567/567** على قاعدة جديدة (552 + 15 فحصًا جديدًا)، و565/567 في الإعادة الثانية (فاشلا I3 المعروفان مسبقًا فقط).

### 13.21 حزمة إصلاحات الجولة التاسعة (المركّزة) — 2026-11-28 (N7 عكس قيد الإعلانات + الملء، D1 توقيتات الحذف، اسم العميل في الحجوزات)

**1 — N7: حذف حملة إعلانية مدفوعة يعكس قيدها (عكس قرار الجولة السابعة):**
- **ما ثبت:** قرار الجولة السابعة قال إن حذف الحملة «ليس استردادًا» فبقي قيد `ad_payments` بعد الحذف؛ وإعادة الاختبار الحية للجولة الثامنة وجدت الدفتر 300 / 2 (صفّا 150) بسبب حملتي اختبار حُذفتا، والصحيح 150 / 1.
- **القرار الجديد:** **حذف الحملة يعكس دفعها** — صفوف `ad_payments` توجد فقط ما دامت الحملة موجودة. `DELETE /ads/:id` يحذف الآن صفوف الدفتر الخاصة بالحملة معها ويسجّل تدقيقًا `ad.ledger_reversed` (مع `vendorId` و`titleAr` والمبلغ وعدد الصفوف) إضافةً إلى `ad.deleted`؛ والرد يحمل `ledgerReversed` و`reversedAmount`. وبالتالي `revenuePaidTotal` و`paidCampaignsEver` في `GET /ads/report` ينخفضان بعد الحذف. والملء الخلفي في `adReport()` يمسّ فقط الحملات الموجودة، فلا يمكن أن يُحيي صفًا معكوسًا (صف الحملة زال).
- **الملء لمرة واحدة `healAdLedger()`:** يعمل عند الإقلاع (في `main.ts`، يسجَّل `[ad-ledger-heal]`) **وكسولًا** في أعلى `GET /ads/report` (نفس نمط `cleanupOrphanSubscriptions` على قراءات المشتركين): يقرأ كل صفوف `ad_payments` مرتبةً بـ `paidAt` ثم `createdAt` تصاعديًا، ويحذف كل صف يتيم (حملته زالت) **إلا الأقدم منها** — وهو إيصال سلسلة H6 الحقيقي من الجولة السادسة (150 جنيهًا) فيبقى؛ فيصبح الدفتر الحي 150 / 1. **آمن الإعادة**: بعد أول تشغيل لا يبقى إلا يتيم واحد فلا يحذف شيئًا بعدها؛ وصف بلا `adId` لا يُمسّ (لا يمكن نسبته لحملة). والفشل فيه لا يُفشل الإقلاع أبدًا.
- **اختبارات (محلية):** إنشاء إعلان مدفوع 150 ← اعتماد ← الدفتر +150/+1 ← حذف ← الدفتر يعود لخط الأساس (والرد يقرّ بالعكس 1 / 150)؛ وإدخال يتيمين مباشرة في القاعدة (111 بتاريخ لاحق بيوم، 222 بيومين) ← قراءة التقرير تفعّل الملء ← يبقى الأقدم فقط ويعود الدفتر لخط الأساس. **سعر الملعب النهاري 150 / الليلي 200 لم يُمس.**

**2 — D1: توقيتات الحذف (جانب الخادم):**
- **ما فُحص:** إعادة الاختبار الحية رأت الحذف يستغرق 6–9 ثوانٍ قبل أن تعكسه الواجهة. نقاط الحذف نفسها خفيفة: `DELETE /bookings/:id` حذف صف واحد + تدقيق؛ و`DELETE /vendors/:id` معاملة واحدة بحذف جماعي حسب `vendorId` (موارد/حجوزات/طلبات/منتجات/اشتراكات/حملات)؛ و`DELETE /admin/users/:id` معاملة واحدة بسلسلة مماثلة — ولا استعلام N+1 فيها (الحلقات فقط فوق طلبات/نشاطات المستخدم نفسه، وهي صغيرة) ولا حذف ثقيل بلا فهارس (الأعمدة المُصفّاة — `vendorId` و`userId` و`resourceId` — مفهرسة).
- **القياس المحلي (E2E):** توقيتات HTTP حقيقية لكل نقطة (تُطبع بالمللي ثانية في مخرجات المجموعة)؛ والحدّ 1 ثانية. **النتيجة: الخادم سريع — `DELETE /vendors/:id` ‏9ms، و`DELETE /bookings/:id` ‏5ms، و`DELETE /admin/users/:id` ‏7ms** (على قاعدة جديدة؛ وتشغيل سابق: 7/4/6ms). فتأخر 6–9 ثوانٍ في إعادة الاختبار الحية **ليس من الخادم** — الإصلاح من الواجهة فقط (إعادة جلب/تفاؤل بعد الحذف)، ولا إصلاح خادم هنا.

**3 — اسم العميل في الحجوزات:**
- **ما ثبت:** صفوف الحجوزات في عرض المالك/التاجر كانت تظهر «صاحب الحجز» لأن المسلسِل `presentBooking` لم يكن يرجع اسمًا — فالكيان يحمل `userId` فقط.
- **الحل (خادم):** كل قراءات الحجوزات ترجع الآن **`customerName`** (اسم المستخدم الحقيقي من سجل المستخدم): `GET /bookings` (القائمة — تحميل جماعي بأسماء العملاء في استعلام واحد، بلا N+1) و`GET /bookings/:id` (القراءة المفردة) و`GET /my-orders` (صفوف الحجوزات). وردّ الإنشاء (`POST /bookings` و`POST /bookings/service`) يحمل `customerName: null` — فالمُنشئ هو العميل نفسه، والقراءات هي ما تحمله.
- **اختبارات (محلية):** حجز خدمة لعميل جديد «زبون اختبار R9» يظهر اسمه في قائمة حجوزات التاجر وفي القراءة المفردة وفي `/my-orders`.

**4 — تأكيدان بلا عمل خادم:**
- **(أ) سلة الضيف:** **لا توجد سلة خادم إطلاقًا** — لا كيان سلة ولا نقطة `/cart` في `src` (وفحص سلبي: `GET /cart` ← 404)؛ فالسلة محلية فقط، وإصلاح سقوط العنصر عند الضيف من الواجهة فقط.
- **(ب) طلب فحص الاستوديو:** `GET /tickets` يرجع لغير الموظفين تذاكرهم هم فقط (`createdById = المستخدم`)، فالتذكرة التي ينشئها العميل تظهر له فورًا — والواجهة تعرض التذكرة المنشأة من هذا الرد. واختبار محلي: إنشاء تذكرة «طلب فحص استوديو» كعميل ثم ظهورها في `GET /tickets` الخاص به.

**5 — تحقق (محلي):** `npm run build` ناجح؛ و`test-e2e.py` **591/591** على قاعدة جديدة (573 + 18 فحصًا جديدًا)؛ واختبار الدخان Jest **5/5**. وخط الأساس الحي (10 حسابات، 41 نشاطًا، 41 اشتراكًا / 13250 جنيهًا مستحقًا، ملعب النجوم 600 مستحق نشط) لم يتغير — عدا دفتر الإعلانات الذي يصحَّح إلى 150 / 1 عند أول إقلاع بعد النشر (الملء الإقلاعي؛ والتحقق الحي في إعادة الاختبار بالمتصفح السحابي، فالتحقق بـ POST حي مستحيل من هذه الآلة — وكيل الخروج يعلّق طلبات الجسم).

### 13.22 حزمة إصلاحات الجولة العاشرة — 2026-11-29 (W20-B2 /mine، J-1 الباحثون، D-DOC-1 ساعة الطبيب، D-01 تجميع الاشتراكات + المسبح، D-02 مجمّع التوصيل للمالك، سباق الإيميل المكرر، D-08 المعلّقون، W20-B3 بيانات الدفع، حذف طلبات/باحثي الوظائف)

**1 — W20-B2: `GET /bookings/mine` و`GET /orders/mine` كانتا 500 دائمًا:** لم تكن النقطتان موجودتين أصلًا — كان الاستدعاء يسقط على `:id` بـ id=`mine` فيرفض Postgres تحويل uuid ويرجع 500 لكل عميل. الآن نقطتان ثابتتان قبل `:id` ترجعان صفوف المتصل نفسه **كعميل** (نطاق `userId` لكل الأدوار — لا نطاق التاجر)؛ وأي id غير uuid على `:id` يرجع 404 لا 500. وتصحيح مرتبط (اكتُشف عند إعادة تشغيل الـ E2E على نفس قاعدة البيانات مرتين): الأدوار ليست حصرية — تاجر هو أيضًا عميل، لكن فرع التاجر في `GET /bookings` و`GET /orders` كان يعيد فقط صفوف أنشطته فيعيد `[]` لتاجر بلا أنشطة معتمدة حتى مع حجوزاته/طلباته الخاصة (عميل الـ seed يترقّى إلى تاجر باختبار الانضمام فتختفي قوائمه في التشغيل الثاني)؛ الآن فرع التاجر يضم حجوزات/طلبات العميل نفسه أيضًا، و`GET /bookings/:id` يسمح لصاحب الحجز بأي دور (كما كان `GET /orders/:id`).

**2 — J-1/J-7: إنشاء باحث كان 400 دائمًا:** الواجهة ترسل `{name, specialization, area, phone, note}` بلا `title`، والـ DTO كان يشترط `title` ويحجب `area`/`note`. الآن `title` اختياري ويُشتق من التخصص، و`area` + `note` تُخزَّنان وتُرجعان (الرد يحمل `note` و`notes`).

**3 — D-DOC-1: حجز الطبيب يسجّل 60 دقيقة:** خانة الطبيب ساعة كاملة (الواجهة تحجز 21:00–22:00) لكن الـ seed كتب `slotMinutes: 30` فكان الحجز يخزّن `durationMinutes: 30` و`endTime` = البداية + 30. الـ seed الآن 60 وملء إقلاعي يصحّح الصفوف الحية ذات 30 إلى 60. حسابات المدة نفسها لم تتغيّر (طبيب = `slotMinutes`).

**4 — D-01: تجميع الاشتراكات + سقف المسبح:** لوحة المالك كانت تستدعي `GET /subscriptions/vendor/:id` مرة لكل تاجر متوازيًا (42)؛ مسبح pg كان 20 بينما سقف وضع الجلسة في Supavisor (المجاني) 15 عميلًا — فتُرفض الاتصالات 16–20 وتعيد 500 (مقاس حيًا: 20 متوازية ← 15×200 + 5×500). الإصلاحان: (أ) نقطة مجمّعة جديدة `GET /subscriptions/batch?vendorIds=id1,id2` (حتى 100) بنفس شكل العرض المفرد — تستبدل الحلقة كلها بمكالمة واحدة على اتصال واحد؛ (ب) `max` للمسبح 20 ← 10 (أقل من سقف 15 بأمان). و`GET /vendors?withSubs=1` يحمل الملخصات نفسها أصلًا. وملاحظة: `GET /subscriptions/vendor/:vendorId` كان بلا `PermissionsGuard` (أي مستخدم موثَّق يقرأ حالة أي تاجر) — أُضيف الحارس.

**5 — D-02: `GET /deliveries/pool` كان 403 للمالك دائمًا:** كان يشترط سجل مندوب معتمد، والمالك ليس مندوبًا. الآن المالك يرى المجمّع المعلق كاملًا؛ مسار المندوب كما هو.

**6 — سباق الإيميل المكرر:** تسجيلان متوازيان بنفس الإيميل كانا ينجحان معًا (201+201) لغياب قيد فريد على `users.email` — فحص-ثم-إدخال لا يوقف سباقًا. الآن فهرس فريد على `email` + التقاط 23505 ← 400 `Email already registered` (ونفس النمط لـ `register` بالهاتف). وملء إقلاعي (قبل تشغيل الـ ORM) يصفّر إيميلات الصفوف المكررة القديمة حتى لا يفشل إنشاء الفهرس عند النشر.

**7 — D-08: الحسابات المعلّقة في `GET /admin/users`:** النقطة لم تكن تستبعدها أصلًا (مثبَت حيًا)، لكن اللوحة لم تكن تميّزها. الآن كل صف يحمل `activationStatus: pending|active` (`pending` = له إيميل ولم يكمل التفعيل)، مع مرشحي `?status=` و`?pending=true|false` — والافتراضي: الكل، المعلّقون مشمولون، فيُحذف المعلّق من اللوحة عبر `DELETE /admin/users/:id` الموجود.

**8 — W20-B3: بيانات دفع التاجر في ردود `/vendors`:** القائمة كانت تجرّد `paymentDetails` فتقرأ `vendorDirectMethods()` في الواجهة `{}` وتُغلق بوابة الدفع المسبق. الآن `GET /vendors` و`GET /vendors/:id` يعيدان `paymentDetails` المخزّنة + `paymentMethods`؛ وتاجر بلا أي تفاصيل وله هاتف مصري صحيح يحصل على `{wallets:{vodafone: <هاتفه>}}` (اشتقاق الـ seed نفسه — عند الإنشاء وفي ملء إقلاعي؛ لا يُخترع رقم، وبلا هاتف تبقى التفاصيل فارغة). طلبات الصيدلية تصل أصلًا عبر `POST /orders` الموجود `{vendorId, items:[{productId, quantity}], addressId?, deliveryType?, paymentMethod, place?, notes?}` → يرجع الطلب برقم مولَّد من الخادم `DN-…` (لا `RX-NaN` — الرقم من الخادم لا من الواجهة) و`vendorPaymentDetail` لطريقة واحدة فقط. ولا مسار `GET /deliveries` إطلاقًا (404 `Cannot GET /deliveries` — على الواجهة إزالة الاستدعاء؛ البديل للمالك/التاجر `GET /deliveries/vendor`).

**9 — حذف طلبات وباحثي الوظائف + سلسلة حذف الحساب:** `DELETE /jobs/applications/:id` (المتقدم يسحب / المالك يحذف) و`DELETE /jobs/seekers/:id` (الباحث / المالك) و`GET /jobs/applications` (المالك: الكل؛ التاجر: طلبات وظائف أنشطته) — لم تكن موجودة (404) فبقيت صفوف يتيمة بلا إزالة؛ و`DELETE /admin/users/:id` يحذف الآن `JobApplication` + `SeekerProfile` مع الحساب. و`DELETE /addresses/:id` يقبله الآن المالك أيضًا (كان صاحب العنوان فقط).

**10 — D-06 (W20-M4) — معلَّق (لم يُنفَّذ في هذه الجولة):** إزالة كود التفعيل من رد `POST /auth/register-email` ستكسر التسجيل كاملًا — لا مزود إيميل بعد، والعرض على الشاشة هو مسار التفعيل الوحيد. يبقى `code` في الرد حتى يتوفر إرسال إيميل حقيقي (قرار لأحمد لاحقًا). الخطر المتبقي: أي شخص يسجّل أي إيميل ويفعّله دون الوصول إلى صندوقه.

**11 — تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ و`test-e2e.py` **614/614** على قاعدة بيانات محلية جديدة (2026-11-29 — كل فحوصات الجولة العاشرة خضراء: race الإيميل 201+400، حجز الطبيب 60 دقيقة، /mine 200، الباحث 201 مع area/note، المعلّق ظاهر وقابل للحذف، حذف الطلب/الباحث للمتقدم والمالك، /deliveries/pool للمالك 200، /subscriptions/batch يطابق العرض المفرد، طلب الصيدلية `DN-…` مع `vendorPaymentDetail`، حذف العنوان للمالك)؛ واختبار الدخان Jest **5/5**. ملاحظة: تشغيل الـ E2E مرتين على نفس قاعدة البيانات كان يفشل 4 فحوصات قبل تصحيح فرع التاجر (البند 1) لأن عميل الـ seed يترقّى إلى تاجر؛ بعد التصحيح تُعاد القوائم صحيحة.

### 13.23 حزمة إصلاحات الجولة الحادية عشرة — 2026-11-29 (GET /public-settings العامة + تأكيد سلسلة حذف الحجوزات)

**1 — `GET /public-settings` (جديدة، عامة بلا توكن — بالتصميم):**
- **السبب:** الواجهة تحتاج قراءة ظهور قسم الأخبار عند كل إقلاع، قبل أي تسجيل دخول — فلا يمكن أن تكون خلف مصادقة. النقطة تقرأ صف `AppConfig` بالمفتاح `news_visible` (القيمة `{visible: boolean}`) وتعيد `{ "newsVisible": boolean }` فقط؛ والمفتاح الغائب يعني `false`.
- **لماذا هي آمنة وهي عامة:** الرد حدّ أدنى متعمَّد — قيمة منطقية واحدة فقط. لا تُعرض أي مفاتيح إعدادات أخرى ولا أي بيانات دفع أو إعدادات مالك من خلال هذه النقطة؛ فلا شيء من `app_config` يتسرّب عبرها. الكتابة تبقى للمالك فقط عبر `POST /admin/config` الموجودة (`admin.config`).
- **التنفيذ:** متحكم `PublicSettingsController` بلا أي حارس في `src/ops/ops.module.ts` (وحدة العمليات؛ متحكمات الإدارة محمية على مستوى الصنف فلا تصلح لهذه النقطة).

**2 — تأكيدان بلا تغيير كود (سلسلة الحذف كانت صحيحة أصلًا):**
- **(أ)** `DELETE /admin/users/:id` يحذف حجوزات الخدمة مع الحساب (سلسلة `Booking` حسب `userId` داخل المعاملة) — والحجوزات «اليتيمة» BK-MX1IIXM9-2B3N وBK-MX1IMI24-D49K في إعادة فحص الجولة العاشرة غير موجودة على الخادم أصلًا (أزالتها السلسلة عند حذف حساب الاختبار)؛ وعدّاد اللوحة 2 كان حالة واجهة محلية قديمة لا مشكلة خادم.
- **(ب)** `DELETE /bookings/:id` الموجودة غير مقيّدة بالنوع (kind-agnostic) وتعمل لحجز الخدمة أيضًا (مالك فقط، `bookings.delete`).

**3 — تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ و`test-e2e.py` **620/620**؛ واختبار الدخان Jest **10/10** (6 + 4 جديدة: (أ) قراءة عامة بلا توكن ← `{newsVisible:false}` افتراضيًا، (ب) المالك يضبط `news_visible` إلى true ثم false وتتبعه القراءة العامة، (ج) إنشاء مستخدم + حجز خدمة ثم حذف المستخدم ← الحجز يختفي من `GET /bookings` للمالك، (د) حذف حجز خدمة عبر `DELETE /bookings/:id` ← 200 ثم 404 عند القراءة). سعر الملعب النهاري 150 / الليلي 200 لم يُمس؛ وD-06 (كود التفعيل في رد التسجيل) ما زال معلَّقًا كما في الجولة العاشرة.

### 13.24 حزمة إصلاحات الجولة الثانية عشرة — 2026-11-29 (FLAG 8: «محمود السباك» غائب من قسم الخدمات المنزلية)

**العلة:** السبّاك المزروع «محمود السباك» (تاجر «أبو يوسف — كهرباء وصيانة») كان مخزَّنًا `kind='product'` لأن صف البذرة في `round8-seed-data.ts` لم يحمل `kind` أصلًا، ومرشِّح الواجهة للخدمات يعتمد على `kind` فقط منذ الجولة العاشرة — فلم يظهر في قائمة أنشطة قسم الخدمات المنزلية. والفحص وجد أن العلة تشمل كل مزوّدي الخدمات المنزلية المزروعين الـ 21 (9 لدى b-hsv1 و12 لدى b-hsv2)، لا السبّاك وحده؛ أما خدمات صيانة السيارات الأربع فكانت `kind='service'` منذ الجولة العاشرة، والكورسات الستة بقيت `kind='product'` عمدًا (تُعرض في قسم التعليم كمنتجات قابلة للحجز، ولم يُبلَّغ عن علة هناك).

**الإصلاح (بلا نقطة جديدة):**
- **البذرة:** `HOME_SERVICE_PRODUCTS_R8` في `src/round8-seed-data.ts` — كل الصفوف الـ 21 الآن `kind: 'service'` (منها «محمود السباك»، 200 جنيه، بلا أي تغيير في السعر أو الوصف).
- **الشفاء عند الإقلاع:** نفس نمط الجولة العاشرة حرفيًا — حلقة `healRound8Catalog` في `src/catalog/catalog.module.ts` (تعمل عند الإقلاع عبر `main.ts`) ترفع أي صف موجود في قاعدة البيانات الحية إلى `'service'` متى كان `p.kind === 'service'` في البذرة؛ والبذرة وحدها تعمل على قاعدة فارغة، فالشفاء هو ما يصلح الصف الحي. متساوق (idempotent) ومقيَّد بقائمة البذرة فقط — لا تخمين من الاسم وقت التشغيل.
- **اختبارات انحدار:** وصف «Round 12» جديد في `test/app.e2e-spec.ts` (أ: السبّاك `kind='service'` وسعره 200؛ ب: كل الـ 21 مزوّد خدمة منزلية `kind='service'` بواقع 9+12؛ ج: إجمالي منتجات `kind='service'` هو 25 = 21 منزلية + 4 صيانة سيارات) + 3 فحوصات مطابقة في `test-e2e.py` (R12). وثُبت الشفاء محليًا بإرجاع صفَّين حيَّين إلى `'product'` يدويًا ثم إعادة الإقلاع: سجّل الإقلاع `productsKindFixed: 2` وعاد الصفّان إلى `'service'`.

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ و`test-e2e.py` **623/623** (620 السابقة + 3 جديدة R12)؛ واختبار الدخان Jest **13/13** (10 السابقة + 3 جديدة). سعر الملعب النهاري 150 / الليلي 200 لم يُمس؛ وD-06 ما زال معلَّقًا.

### 13.25 حزمة إصلاحات الجولة الرابعة عشرة — B2: المحفظة استردادات فقط + محرك قواعد الاسترداد (ملاحظات 4–7، 15، 18)

**1 — لا يوجد شحن رصيد — لا في الخادم ولا في أي مكان:**
- **ثبت بالفحص:** لا توجد أي نقطة شحن رصيد في الخادم أصلًا (لا endpoint ولا عمود ولا كود يزيد رصيدًا بلا فلوس)، ولم تُضف واحدة. زر «شحن الرصيد» كان واجهة محلية فقط (`walletTopup()` في `frontend/index.html` — `S.wallet.real += 100` بلا أي استدعاء خادم)؛ إزالة الزر وتوصيل تبويب «محفظتي» بالنقاط الجديدة أدناه من عمل فريق الواجهة.
- **القاعدة المُنفَّذة خادمًا:** رصيد المحفظة يتغير فقط عندما تتحرك فلوس حقيقية: استرداد معتمد (+)؛ صرف في طلب تالٍ من نفس النشاط (−)؛ استرداد نقدي معتمد من الإدارة (−). لا يوجد عمود رصيد مخزَّن — الرصيد دائمًا **مشتق** (مجموع صفوف دفتر `wallet_ledger` لكل مستخدم + نشاط).

**2 — المحفظة لكل نشاط + الدفتر (جديد — جدولان `refund_requests` + `wallet_ledger`):**
- `GET /wallet/mine` (`wallet.view`): `{userId, totalBalance, perVendor: [{vendorId, vendorName, balance}], entries: [{...ledger, vendorName, requestNumber}], pendingRequests: [...]}` — الرصيد **لكل نشاط على حدة**: رصيد مسترد من النشاط (أ) يُصرف فقط في طلب تالٍ من (أ) أو يدفعه (أ) نقدًا — صرفه عند (ب) مستحيل بالبناء (فالمنصة لا تحتفظ بأموال العملاء أصلًا، والدفع مباشر للنشاط).
- `POST /wallet/topup` و`POST /wallet/spend` **غير موجودتين** (404) — الصرف يتم تلقائيًا عند إنشاء الطلب (أدناه)، لا بنقطة مستقلة.

**3 — طلب الاسترداد + الاعتماد (جديد):**
| Endpoint | الصلاحية | ملاحظات |
|---|---|---|
| `GET /refunds/policy` | `refunds.view` | سياسة الاسترداد المنشورة + `noTopUp: true` — الصياغة المصححة: «الطلب الذي يرفضه **صاحب النشاط**» (ملاحظة 8) |
| `GET /refunds/mine` | `refunds.view` | طلبات العميل نفسه (كل الحالات) |
| `GET /refunds?status=&vendorId=` | `refunds.view` | المالك: الكل؛ التاجر: طلبات أنشطته فقط |
| `GET /refunds/:id` | `refunds.view` | العميل صاحب الطلب / التاجر صاحب النشاط / المالك |
| `POST /refunds` | `refunds.create` | `{orderId?, bookingId?, reason?, defective?}` — واحد فقط من الاثنين؛ طلب مكرر حي → 409؛ طلب ملغي مدفوع بلا طلب (حالة ملاحظة 18 الحية DN-MX22B4JM-BM0R) يُنشأ هنا؛ طلب نشط مدفوع يُلغى أولًا بنفس المحرك |
| `POST /refunds/:id/approve` | `refunds.execute` | اعتماد الإدارة **إلزامي** (قرار ملاحظة 6) — الاعتماد يضيف الرصيد للمحفظة فورًا؛ إعادة الاعتماد تعيد نفس الطلب بلا رصيد ثانٍ؛ **R35 (D-5):** الاعتماد داخل معاملة بتحديث مشروط بالحالة (`pending` فقط) — اعتمادان متزامنان لا يضاعفان الرصيد |
| `POST /refunds/:id/reject` | `refunds.execute` | `{reason?}` — رفض مع سبب يراه العميل |
| `POST /refunds/:id/cash-proof` | `refunds.cash_proof` | `{proofImageUrl, proofNote?}` — النشاط يرفق صورة (العميل يستلم النقد أو إيصال الدفع)؛ يتطلب طلبًا معتمدًا؛ **R35 (D-4):** `proofImageUrl` إلزامي غير فارغ (الخادم يرفض الفارغ)؛ العمود `text` (يقبل data URL) |
| `POST /refunds/:id/cash-hold` | `refunds.cash_proof` | **R35 (D-04 / item 6):** التاجر يحجز مبلغ استرداد معتمد للدفع النقدي — يمنع صرفه في طلب لاحق حتى يُرفق الإثبات أو يُلغى الحجز؛ مكرر → نفس الصف (بلا خطأ) |
| `POST /refunds/:id/cash-hold/release` | `refunds.cash_proof` | **R35 (D-04 / item 6):** إلغاء الحجز — يعود رصيد الاسترداد قابلًا للصرف في الطلبات |
| `POST /refunds/:id/approve-cash` | `refunds.execute` | اعتماد الإدارة للإثبات النقدي — الخصم النقدي يُصفّر الرصيد؛ **بلا خصم مزدوج**: الاسترداد يُخصم مرة واحدة فقط (صرف في طلب تالٍ **أو** دفع نقدي)؛ **R35 (D-5):** داخل معاملة بتحديث مشروط بالحالة (`cash_pending_admin` فقط) |
- حالة الطلب: `pending → approved → (settled_wallet | cash_pending_admin → settled_cash)` أو `pending → rejected`. الطلب بمبلغ 0 (مثل إلغاء قبل أقل من 24 ساعة) يُنشأ `rejected` وسبب الرفض هو نص القاعدة نفسه — فالنتيجة **ظاهرة** بدل أن تختفي.

**4 — الخصم التلقائي من تسوية النشاط (ملاحظة 5):**
- `GET /refunds/settlement/:vendorId` (`refunds.view` — المالك أو صاحب النشاط): `{pendingRefundDeductions: {count, total, items: [...]}, walletBalancesOwed: [{userId, customerName, balance}], totals: {approvedTotal, settledCashTotal, settledWalletTotal}, noteAr}` — كل استرداد معتمد يظهر خصمًا معلَّقًا حتى يُسوَّى مرة واحدة (صرف أو نقدي).
- صفوف المشتركين (`GET /subscriptions/admin/subscribers` و`GET /subscriptions/vendor/:id` و`GET /subscriptions/batch`) تحمل الآن `pendingRefundDeductions` (المبلغ المتبقي) + `pendingRefundDeductionCount` — **خط التزام منفصل**: اشتراك النشاط المستحق للمالك (`owedAmount`) **لا يُخفَّض أبدًا** باستردادات العملاء (الاسترداد دين النشاط تجاه العميل، لا تجاه المالك).

**5 — محرك قواعد الاسترداد (`src/refund-rules.ts` — دوال نقية، بلا اعتماديات؛ اختبارات وحدة `src/refund-rules.spec.ts`):**
| الحالة | القاعدة |
|---|---|
| حجوزات عامة (دكتور/طاولة/قاعة/خدمة) | إلغاء قبل أكثر من 24 ساعة = كامل؛ 24 ساعة أو أقل = لا شيء (قرار ملاحظة 7 — «لا استرداد اقل من 24 ساعة») |
| الملاعب فقط | قبل أكثر من 48 ساعة = 100%؛ 24–48 ساعة = 50%؛ 24 ساعة أو أقل = 0 (ملاحظة 15). الحدود صارمة: 48 ساعة بالضبط = 50%، و24 ساعة بالضبط = 0 |
| طلب منتجات قبل الشحن | كامل (المبلغ المدفوع أونلاين + رسوم التوصيل **إن كانت مدفوعة أونلاين**) |
| طلب منتجات بعد الشحن/الاستلام | لا استرداد؛ إلا المنتج المعيوب → **استبدال** (مبلغ 0، لا فلوس تتحرك) |
| رفض صاحب النشاط لطلب مدفوع | كامل شامل رسوم التوصيل (إن دُفعت أونلاين)، بعد مراجعة الإدارة واعتماد الطلب |
| لم يُدفع شيء | لا شيء (`not_paid`) |
- **رسوم التوصيل والجولة 14 (ملاحظة 31):** منذ هذه الجولة الرسوم **كاش عند الاستلام** وليست داخل المبلغ المدفوع أونلاين — فلا يوجد ما يُسترد منها في الطلبات الجديدة. الطلبات القديمة (الإجمالي يشمل الرسوم، مثل طلب ملاحظة 18: 327 = 312 + 15) تُسترد رسومها كاملة لأنها دُفعت فعلًا؛ المحرك يميز الحالتين من الصف نفسه (`total > subtotal`).
- حدود الوقت تُحسب من ساعة الخادم مقابل تاريخ + وقت بدء الحجز (المواعيد مخزنة بلا منطقة زمنية، كما في بقية الحجوزات).

**6 — نقاط معدَّلة (كلها تحمل `refund` في الرد):**
| Endpoint | التغيير |
|---|---|
| `POST /orders` | `{useWalletCredit?: boolean}` (افتراضي true) — رصيد الاسترداد مع هذا النشاط يُخصم تلقائيًا من فاتورة العميل التالية منه (حتى المبلغ المدفوع أونلاين)؛ الرد يحمل `walletCreditApplied` + `amountDueOnline = total − walletCreditApplied`؛ الرسوم الكاش لا يغطيها الرصيد أبدًا. **إلغاء طلب غير مدفوع كان قد استخدم رصيدًا يعيد الرصيد كاملًا** (صف `spend_reversal` في الدفتر، والطلب المُسوَّى يعود `approved`) — فالرصيد لا يضيع على سلة مهجورة. أما الطلب المدفوع فلا عكس فيه: طلب الاسترداد يغطي كامل قيمة الطلب (المدفوع أونلاين + الرصيد المستهلك) |
| `POST /orders/:id/cancel` | يحسب الاسترداد بالمحرك **قبل** قلب الحالة، ويُنشئ طلب استرداد لأي طلب مدفوع (إلغاء طلب مدفوع بلا طلب استرداد صار مستحيلًا — ملاحظة 18)؛ الرد `{...order, refund: {amount, rule, ruleLabelAr, deliveryFeeIncluded, refundRequestId, requestNumber, status, request}}` |
| `POST /orders/:id/reject` (جديدة) | `orders.update_status` — النشاط يرفض طلبًا مدفوعًا؛ نفس آلية الإلغاء بقاعدة `vendor_refused_full` |
| `POST /orders/:id/refund` | إضافة لما كان: الاعتماد المباشر يوافق طلبًا معلَّقًا موجودًا بدل تكراره، ويضيف الرصيد للمحفظة، ويُشعر العميل؛ إعادة المفتاح كما كانت |
| `POST /bookings/:id/cancel` | نفس آلية الطلبات (محرك + طلب استرداد + `refund` في الرد) |
| `POST /bookings/:id/refund` (جديدة) | `refunds.execute` — الاعتماد المباشر لحجز مدفوع (لم يكن له نظير) |
| `GET /orders/:id`, `GET /orders`, `GET /orders/mine` | الردود تحمل الآن `walletCreditApplied` + `amountDueOnline` |
- **لم يُمس:** نص `depositRefundPolicy` المزروع للقاعات (7 أيام/50% 3 أيام) ما زال كما هو في الـ seed — القاعدة الخادم الفعلية للحجوزات هي 24 ساعة أعلاه؛ توحيد النص مع فريق الواجهة/السياسات.

**7 — تحقق:**
- `npm run build` ناجح؛ وحدة المحرك Jest **22/22** (`src/refund-rules.spec.ts` — كل قاعدة + الحدود + صياغة «صاحب النشاط»)؛
- اختبار الدخان Jest **+5 جديدة** (دخان الجولة 14 B2 في `test/app.e2e-spec.ts`: السياسة، غياب الشحن، إلغاء طلب مدفوع → اعتماد → رصيد، الصرف التلقائي، حجز ملعب >48 ساعة → 100%)؛
- `test-e2e.py` **+51 فحصًا** (قسم R14-B2 في النهاية: السياسة، غياب نقاط الشحن/الصرف، إلغاء مدفوع → طلب → اعتماد → رصيد → تسوية → مشتركين، ازدواجية الطلب 409، ازدواجية الاعتماد، صرف تلقائي كامل، مسار نقدي كامل بإثبات + اعتماد (ومرة ثانية متساوقة)، إثبات على طلب معلَّق → 400، رفض نشاط → كامل، إلغاء غير مدفوع → `not_paid`، **إلغاء طلب غير مدفوع استخدم رصيدًا يعيد الرصيد (عكس الصرف) ويعيد الطلب `approved`**، معيوب بعد الاستلام → استبدال بلا فلوس، ملعب >48 ساعة → 100%، ملعب 24–48 ساعة → 50%، حجز عام <24 ساعة → 0 + طلب على الملغي، تحقق مدخلات `POST /refunds`).
- **ملاحظة عن خط الأساس:** شجرة العمل مشتركة مع عمال الجولة 14 الآخرين (تغييراتهم غير المُلزَمة ما زالت فيها) — فحصا `order total == 255` القديم و`payments amount == 255` في `test-e2e.py` يتعارضان مع تغييرهم هم (ملاحظة 31: الإجمالي صار أونلاين فقط 240) ويفشلان قبل أي شغل B2؛ نتائج الجولة الكاملة تُقرأ مع أخذ ذلك في الحسبان (انظر تقرير B2). **تشغيل الجولة الكاملة يتطلب قاعدة محلية جديدة** (`DROP + CREATE diarbnegm` ثم `SEED=true`): التشغيل المتكرر على نفس القاعدة يستنزف مخزون المنتج المزروع (وجبة فراخ مشوية وصلت 0) فيفشل إنشاء الطلبات تباعًا؛ وقسم B2 في `test-e2e.py` يستخدم عميلًا جديدًا يُنشأ في بداية القسم لأن العميل المزروع (01000000003) يُرقَّى إلى تاجر في منتصف الجولة نفسها (اعتماد طلب الانضمام، ~سطر 472) فتُسحب منه صلاحية `refunds.create`.

### 13.26 حزمة إصلاحات الجولة الرابعة عشرة (B1) — 2026-11-29 (مسار الدفع بالإيصال، الملاحظات 1 + 21 + 31)

**القاعدة (أحمد، ملاحظات 1 + 21):** الدفع يتم خارج التطبيق (العميل يحوّل بنفسه من محفظته/بنكه/إنستا باي إلى بيانات التاجر المسجّلة)، ثم يرسل العميل **رقم الإيصال**؛ التاجر يرى «العميل (الاسم + الرقم) طلب الأوردر ده بقيمة كذا ودفع بإيصال رقم كذا من خلال إنستاباي أو محفظة» ويؤكد الاستلام فيبدأ التجهيز/التوصيل. زرّا «أكدت التحويل» / «أكدت الحجز» أُزيلا من الواجهة — مسار الإيصال هو مسار تأكيد الدفع الوحيد للعميل. طرق الدفع الأربع هي نفسها في الاتجاهين (عميل ← تاجر، وتاجر ← المالك): نقدًا + محفظة (فودافون/اتصالات/أورانج كاش) + إنستاباي + حساب بنكي؛ لا بوابة دفع ولا بطاقات إطلاقًا.

**نقاط جديدة (كلها في `src/commerce/commerce.module.ts` ما لم يُذكر):**

| Endpoint | الصلاحية | Body / السلوك |
|---|---|---|
| `POST /orders/:id/receipt` | `orders.create` (العميل صاحب الطلب فقط) | `{method, receiptNumber, amount}` → `paymentStatus='receipt_submitted'` + `receiptStatus='pending'`؛ إشعار لصاحب النشاط يحمل الاسم + الرقم + القيمة + رقم الإيصال + الطريقة. شروط: الطلب `awaiting_payment_confirmation`؛ الطريقة مباشرة (ليست نقدًا) وتطابق طريقة الطلب؛ المبلغ = المستحَق أونلاين (`total` − أي رصيد محفظة مطبَّق) — رسوم التوصيل كاش عند الاستلام وليست جزءًا منه أبدًا. إيصال واحد قيد الانتظار لكل طلب (الثاني 409)؛ بعد الرفض يجوز إرسال إيصال مصحَّح. أخطاء: طلب ملغي/مدفوع 400، نقدًا عند الاستلام 400، طريقة مخالفة 400، مبلغ مخالف 400، غير صاحب الطلب 403 |
| `POST /orders/:id/confirm-receipt` | `orders.confirm_payment` (صاحب النشاط / المالك) | يؤكد استلام الدفع → `confirmed` + `paid` + `receiptStatus='confirmed'` + `paidAt` + مهمة توصيل في المجمّع فورًا (بلا مراجعة إدارية) + إشعار للعميل. بلا إيصال قيد انتظار 400؛ إعادة الاستدعاء بعد التأكيد تعيد الطلب كما هو (idempotent) |
| `POST /orders/:id/reject-receipt` | `orders.confirm_payment` | `{reason?}` → `receiptStatus='rejected'` + `paymentStatus` يعود `awaiting_payment_confirmation` (ليعيد العميل إرسال إيصال صحيح) + إشعار للعميل بالسبب |
| `POST /bookings/:id/receipt` | `bookings.create` (صاحب الحجز فقط) | نفس قواعد الطلبات؛ الحجوزات مدفوعة مقدمًا فقط، فالمبلغ يجب أن يساوي `totalPrice` بالضبط |
| `POST /bookings/:id/confirm-receipt` | `bookings.confirm_payment` | يؤكد الاستلام → `confirmed` + `paid` + `receiptStatus='confirmed'` + `paidAt` + إشعار للعميل. بلا إيصال قيد انتظار 400؛ إعادة الاستدعاء idempotent |
| `POST /bookings/:id/reject-receipt` | `bookings.confirm_payment` | `{reason?}` → `receiptStatus='rejected'` + `paymentStatus` يعود `awaiting_payment_confirmation` |
| `GET /payments/pending-receipts` | `orders.confirm_payment` **و** `bookings.confirm_payment` معًا (صاحب النشاط يحمل الاثنتين؛ العميل 403) | إيصالات قيد الانتظار لأنشطة المتصل (الكل للمالك)، الأقدم أولًا؛ كل صف: `{id, kind, orderId, bookingId, orderNumber, bookingNumber, vendorId, vendorName, customerId, customerName, customerPhone, method, receiptNumber, amount, status, submittedAt}` |
| `GET /vendors/:id/payment-methods` | موثَّق | **موسَّعة (جولة 14):** كانت تعيد أسماء الطرق فقط؛ الآن تعيد التفاصيل الكاملة المسجّلة: `{vendorId, vendorName, paymentMethods, paymentDetails, details: [{method, label, value}]}` — رقم كل محفظة (فودافون/اتصالات/أورانج) + إنستاباي + الحساب البنكي. النقد عند الاستلام بلا قيمة فلا يظهر في `details` |
| `GET /vendors/:id/payment-details` | موثَّق | **جديدة:** اسم صريح لشاشة بيانات الدفع — نفس حمولة `payment-methods` الموسَّعة |

**حقول جديدة على الطلب والحجز (كل قراءة تحملها):** `receiptNumber` / `receiptMethod` / `receiptAmount` / `receiptStatus` (`pending` | `confirmed` | `rejected` | null) / `receiptSubmittedAt` / `receiptConfirmedAt` — لقطة على الصف نفسه (السجل الكامل في جدول `payment_receipts` الجديد: `kind` + `orderId`/`bookingId` + `userId` + `vendorId` + `method` + `receiptNumber` + `amount` + `status` + `rejectReason` + `confirmedBy`/`confirmedAt`). و`paymentStatus` جديدة: `'receipt_submitted'` (بين إرسال الإيصال وتأكيد التاجر؛ لا تُحسب «مدفوعة» في `GET /payments/mine` إلا بعد التأكيد). وحقول العرض على الطلب: `customerName` / `customerPhone` (في `GET /orders` و`GET /orders/:id` و`GET /orders/mine` — تحميل جماعي واحد، بلا N+1)، وعلى الحجز `customerPhone` + `onlinePayableTotal` + `cashOnDeliveryFee: 0` (الحجوزات مدفوعة مقدمًا بلا توصيل). و`GET /payments/mine` و`GET /my-orders` تحملان الآن `receiptNumber` / `receiptMethod` / `receiptStatus` لكل صف.

**نقاط قديمة (بلا كسر — الإبقاء متعمَّد لتوافق E2E والاستدعاءات القديمة):**
- `POST /orders/:id/confirm-payment` و`POST /bookings/:id/confirm-payment` تعملان كما قبل (من `awaiting_payment_confirmation`)، وتؤكدان أيضًا أي إيصال قيد انتظار على الصف نفسه؛ الواجهة لا تستدعيهما مباشرة بعد الآن (المسار الرسمي هو `confirm-receipt`).
- `POST /bookings/:id/mark-paid` («أكدت التحويل»): **LEGACY** — يبقى يعمل (يضع `paymentStatus='paid'` ويؤكد إيصالًا قيد انتظار إن وُجد) حتى لا ينكسر أي استدعاء قديم، لكن الواجهة لا تعرضه ولا تستخدمه؛ مسار الإيصال هو الوحيد.
- `PATCH /vendors/:id/payment-details` (في `src/catalog/catalog.module.ts`): يقبل كامل `paymentDetails` كما قبل، مع تطبيع عند الكتابة (تقليم القيم + إسقاط الفارغ) فلا يُحسب فراغٌ طريقةً مسجّلة. الافتراضي المشتق من الهاتف (فودافون كاش = هاتف النشاط) يملأ فقط تاجرًا لم يسجّل أي تفاصيل — التاجر الذي سجّل تفاصيله تُعرض كل طرقه كما سجّلها.

**الدفع متعدد التجار (ملاحظة 31):** لا يوجد طلب واحد يجمع التجار — كل تاجر له طلب (leg) مستقل بطريقته وإيصاله (`deliveryGroupId` واحد يربط أرجل الشيك الواحد). الدفع لكل تاجر لوحده إلى حسابه؛ كل leg يمر بمسار الإيصال مستقلًا. **رسوم التوصيل كاش عند الاستلام في كل الأقسام:** لا تدخل في `total` إطلاقًا؛ تظهر منفصلة `cashOnDeliveryFee` + رسالة `cashOnDeliveryMessageAr` («ادفع للمندوب كذا جنيه عند الاستلام»).

**تحقق (محلي، قاعدة بيانات جديدة — 2026-11-29، التشغيل الرابع بعد إصلاحات الجولة):** `npm run build` ناجح (0 أخطاء). Jest: **24/24** (13 الأساس + 6 من R14-B1 + 5 من R14-B2 للمحفظة/المبالغ المستردة). `test-e2e.py`: **678 ناجحًا من 683**؛ فحوص R14-B1 الـ 21 كلها ناجحة (تفاصيل الدفع الكاملة + الاسم المستعار، مسار الإيصال الكامل للطلب، الحراس 400/403/409، الرفض وإعادة الإرسال، إيصال الحجز بتأكيد مالك الملعب 01000000006، الأرجل متعددة التجار)، وF6 (حذف الطلب الصلب) وإجمالي الطلب الجديد (240 أونلاين + 15 كاش) و`/payments/mine` ناجحة. الـ 5 الفاشلة المتبقية ليست من هذا النطاق: كلها لحجوزات الأطباء بسبب قاعدة «الاسم الرباعي للمريض» الجديدة من عامل الأطباء (الجولة 14) التي تكسر اختبارات قديمة لا ترسل `patientName` — وتشمل `R10 /bookings/mine` كنتيجة مباشرة لها. وينتهي التشغيل بخطأ `ValueError` في قسم المبالغ المستردة (B2) عند السطر 2673 (`_r14b_wallet()`) فلا تُنفَّذ آخر فحوصه — أيضًا خارج هذا النطاق.
### 13.27 حزمة إصلاحات الجولة الرابعة عشرة (أطباء) — 2026-11-29 (ملاحظات أحمد 19/20/37: سعر الكشف والمواعيد والإعادة)

**القاعدة (من الملاحظات):** كل دكتور يحدّد عند التسجيل: سعر الكشف، ومواعيد عمله بالأيام والساعات، وأيام إجازته (فلا يحجز أحد فيها)، وسعر كل إعادة لوحدها وعدد الإعادات — فالإعادة الأولى قد تكون مجانية والثانية مجانية أو بفلوس، وكل دكتور يختلف عن الآخر في العدد وقيمة الكشف وقيمة كل إعادة. والمريض هو الذي يختار عند الحجز «كشف جديد» أو «إعادة»، ويدفع الإعادة أونلاين مثل الكشف؛ ولو استنفد إعاداته يقول له السيستم «الإعادات خلصت ولازم كشف جديد». والسيستم يعرف المريض من **اسمه الرباعي** (تصحيح أحمد 20:51 — الرباعي يلغي الثلاثي الذي سبقه).

**نموذج البيانات (`src/entities.ts`):**
- `BookableResource` (ملف الطبيب — المورد من نوع `doctor`): أربعة أعمدة جديدة — `workingDays` (jsonb: أرقام أيام الأسبوع 0=الأحد … 6=السبت التي يعمل فيها الطبيب؛ `null` = كل الأيام)، `daysOff` (jsonb: تواريخ `YYYY-MM-DD` للإجازة)، `followUpCount` (int: عدد الإعادات المسموحة لكل مريض بعد كل كشف؛ `null` = الافتراضي 2)، `followUpPrices` (jsonb: سعر كل إعادة بالجنيه `[الأولى، الثانية، …]`؛ `null` = الافتراضي `[0, 50]`). سعر الكشف نفسه هو `pricePerUnit` الموجود أصلًا، وساعات العمل هي `workingHours` الموجودة أصلًا (`from`/`to`/`slotMinutes`).
- `Booking`: ثلاثة أعمدة جديدة — `visitReason` (`'new'` | `'followup'`؛ `null` في حجوزات غير الأطباء وفي صفوف ما قبل الجولة 14 — وتُعامَل صفوف الأطباء القديمة ذات `null` ككشوفات جديدة عند عدّ الإعادات)، `patientName` (الاسم الرباعي كما أُدخل عند الحجز، مطبَّع: تقليم + مسافة واحدة بين الأجزاء)، `followUpOrdinal` (ترتيب هذه الإعادة 1-based؛ `null` للكشف الجديد). تظهر الثلاثة في كل قراءة حجز (`presentBooking` ينشر الصف كاملًا — الإنشاء و`GET /bookings/:id` و`GET /bookings`).

**النقاط (بلا نقطة جديدة — كلها توسيع لنقاط موجودة):**
- `POST /resources/vendor/:vendorId` و`PATCH /resources/:id` (الطبيب صاحب المورد أو المالك؛ إذن `resources.create`): يقبلان الآن `workingDays` و`daysOff` و`followUpCount` و`followUpPrices` (إلى جانب `pricePerUnit`/`workingHours` الموجودين). التحقق (`validateDoctorSettings`): أيام الأسبوع أعداد صحيحة 0–6 بلا تكرار؛ الإجازات تواريخ `YYYY-MM-DD` صالحة مرتبة بلا تكرار؛ العدد صحيح 0–10؛ الأسعار أرقام ≥ 0 (0 = إعادة مجانية). مصفوفة الأسعار تُحشَى بصفر / تُقطَع لتطابق العدد، فلكل ترتيب مسموح سعر واحد بالضبط. **حقول الأطباء على مورد غير طبيب مرفوضة 400** (بيانات ميتة)؛ وتصحيح `followUpPrices` وحده لا يقلّص العدد المخزَّن (يُحشَى/يُقطَع على أساس العدد المخزَّن). أي قيمة غير صالحة 400 برسالة عربية واضحة.
- `GET /resources/:id` و`GET /resources?type=doctor`: يعيدان الأعمدة الجديدة كما هي (القارئ يرى إعدادات الطبيب الحقيقية).
- `GET /resources/:id/availability?date=YYYY-MM-DD`: إضافة `doctorSettings` (للموارد الطبية فقط؛ `null` لغيرها) = `{consultationPrice, workingDays, daysOff, followUpCount, followUpPrices}` مع تطبيق الافتراضيات عند القراءة، و`dayOff` (هل التاريخ المستعلَم إجازة) و`workingDay` (هل التاريخ يوم عمل) — ليعرض ويدجت الحجز الأسعار والأيام دون استدعاء ثانٍ.
- `POST /bookings` (حجز طبيب): يقبل `visitReason` (`'new'` | `'followup'`؛ قيمة أخرى 400 من أنبوب التحقق) و`patientName`. القواعد بالترتيب: (1) التاريخ إجازة → **400 `reason: 'doctor_day_off'`**؛ (2) التاريخ خارج أيام العمل → **400 `reason: 'doctor_not_working_day'`**؛ (3) الاسم الرباعي: يُؤخذ `patientName` المرسَل أو `fullName` الحساب، ويجب أن يكون 4 أجزاء على الأقل وإلا **400 `reason: 'patient_name_four_parts_required'`** برسالة «حجز الطبيب يتطلب الاسم الرباعي للمريض (أربعة أجزاء على الأقل)». (4) `visitReason` الافتراضي `'new'`. التسعير: الكشف الجديد بسعر الكشف (`pricePerUnit` — أو سعر المنتج إن أُرفق `productId` كما قبل)؛ الإعادة بسعر ترتيبها (`followUpPrices[ordinal-1]`، و0 عند غياب السعر لذلك الترتيب) — وتُدفع الإعادة أونلاين مقدمًا مثل الكشف تمامًا (نفس `paymentMethod` ونفس حالة `awaiting_payment_confirmation`). (5) **حدّ الإعادات يُفحَص داخل المعاملة** (فلا يتسلل حجزا إعادة متزامنان تحت الحد): تُعدّ إعادات هذا الاسم عند هذا الطبيب منذ آخر «كشف جديد» له (كشف جديد يعيد العدّاد إلى صفر؛ وبلا كشف سابق تُعدّ كل إعاداته؛ والملغاة لا تُعدّ أبدًا). عند الاستنفاد → **409 `reason: 'followups_exhausted'`** مع `followUpsUsed` و`followUpsAllowed` والرسالة «الإعادات خلصت ولازم كشف جديد». كل أسباب الرفض الأربعة **machine-readable**: الحقل `reason` في جسم الخطأ نفسه (مرشِّح الاستثناءات العام يمرّر أجسام `HttpException` الكائنية كما هي) لتعرضها الواجهة حرفيًا. حجوزات غير الأطباء لم تُمس (لا `visitReason` ولا `patientName` ولا عدّ).

**قرارات موثَّقة:**
- **الاسم الرباعي يُفرَض عند حجز الطبيب، لا عند التسجيل:** حسابات قائمة (منها حساب اختبار أحمد «ششش ششش» — جزءان) وأسماء مسارات التسجيل الحالية (مثل «مستخدم بريدي») ليست رباعية؛ فرض الرباعي عند التسجيل كان سيكسرها. الحجز يلتقط `patientName` صراحةً ويتحقق منه، ويستخدم `fullName` الحساب تلقائيًا عندما يكون هو نفسه رباعيًا.
- **الافتراضيات للأطباء الموجودين (رسوم 150/200/150):** إعادتان لكل كشف؛ الأولى مجانية (0) والثانية 50 جنيهًا. تُطبَّق في الذاكرة عند كل قراءة/تسعير (`doctorSettingsOf`)، وتُكتب في البذرة (العيادات الثلاث المزروعة) وتُشفى في الصفوف الحية (أدناه) — فلا ينكسر أي حجز طبيب قائم.
- **نص «التجهيز والتوصيل» (ملاحظة 21):** لا توجد هذه العبارة في أي سلسلة خادم — هي نص واجهة فقط في `frontend/index.html` (الأسطر 4951 و14103 و14254: «فيبدأ التجهيز والتوصيل»)، فيلزمها عامل الواجهة؛ لم يُمسَّ الخادم هنا. وبقيت نقطة `POST /bookings/:id/mark-paid` («أكدت الحجز») كما هي عمدًا: إزالتها مشروطة في الملاحظة 21 بمسار الإيصال (ملاحظة 1 — عامل آخر)، وهي اليوم الإشارة الوحيدة لتحويل خارج التطبيق.

**الشفاء عند الإقلاع (`healDoctorFollowUpDefaults` في `src/catalog/catalog.module.ts`، يُستدعى من `main.ts` — كتلة `[round14-heals]`):** نمط الجولتين 10/12 حرفيًا — يملأ `followUpCount`/`followUpPrices` الـ `null` فقط بقيم 2 / `[0, 50]`، ولا يمسّ أبدًا قيمة حدّدها الطبيب (حتى 0). متساوق (idempotent)؛ وفشله لا يُسقط الإقلاع (القراءة/التسعير يطبّقان الافتراضي في الذاكرة).

**اختبارات انحدار:** كتلة «Round 14» جديدة في `test-e2e.py` (27 فحصًا: افتراضيات الطبيب المزروع؛ إنشاء ملف طبيب `workingDays` بلا جمعة + إجازة سبت + إعادتان [0، 60]؛ قراءة الإعدادات ذهابًا وإيابًا؛ `availability` تعرض `doctorSettings` و`dayOff`/`workingDay`؛ رفض 400 للإجازة ويوم غير العمل والاسم الثنائي و`visitReason` غير الصالح؛ كشف جديد 150؛ إعادة أولى 0 (ترتيب 1) وثانية 60 (ترتيب 2)؛ ثالثة 409 `followups_exhausted` بالنص الحرفي؛ كشف جديد يعيد العدّاد؛ مريض آخر يبدأ من ترتيب 1؛ قراءة الحجز تحمل الحقول الثلاثة؛ 403 لعميل يصحّح موردًا؛ 400 لحقول أطباء على مورد ملعب ولأربع قيم غير صالحة؛ وتثبيت `PATCH` (عدد 1 + [25]) ثم إعادة أولى 25 وثانية 409) + 5 فحوصات في `test/app.e2e-spec.ts` (افتراضيات المزروع؛ `availability` تعرض الإعدادات؛ 400 للاسم الثنائي؛ 400 لـ `visitReason` غير الصالح؛ 400 لحقول أطباء على مورد ملعب — كلها بلا إنشاء صفوف). وحُدّثت مكالمات حجز الطبيب الأربع الموجودة في `test-e2e.py` لتمرّر `patientName` رباعيًا (كان حساب العميل «مستخدم» — جزء واحد — فيرفضها التحقق الجديد).

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ و`test-e2e.py` **650/650** (623 السابقة + 27 جديدة R14)؛ واختبار الدخان Jest **18/18** (13 السابقة + 5 جديدة). سعر الملعب النهاري 150 / الليلي 200 لم يُمس؛ وD-06 ما زال معلَّقًا. وثُبت الشفاء يدويًا بإفراغ عمودي الإعادات لصف حي (مركز النور الطبي) ثم الإقلاع: سجّل الإقلاع `doctorFollowUpsFixed: 1` وعاد الصف إلى 2 / `[0, 50]`؛ كما ثُبت أن القراءة تطبّق الافتراضي في الذاكرة حتى قبل الشفاء (الصف `null` يعرض `doctorSettings` ‏2 / `[0, 50]`).
### 13.28 حزمة إصلاحات الجولة الرابعة عشرة (B4) — 2026-11-29 (القاعات والأفراح + دمج الإعلانات: ملاحظات 22، 23، 25، 26، 12، 36)

**1 — أسعار القاعات (ملاحظة 22): صاحب النشاط هو الذي يحدد أسعاره (مش الإدارة).**
- **الكيان الجديد `hall_pricing` (صف واحد لكل قاعة، `resourceId` فريد):** `dayPrice` (حفلة نهار) / `nightPrice` (فرح ليل) + أسعار موسمية لكل فصل (`winter/spring/summer/autumn` × نهار/ليل — القيمة الفارغة تعني «سعر الأساس») + `thursdayPremiumPercent` (افتراضي 20%).
- **الفصول (مصر):** شتاء ديسمبر–فبراير، ربيع مارس–مايو، صيف يونيو–أغسطس، خريف سبتمبر–نوفمبر. **الخميس أغلى من أي يوم آخر، كل أسبوع** — العلاوة تُطبَّق تلقائيًا في كل تسعير، وقيمة العلاوة يجب أن تبقى > 0 (وإلا 400)؛ الافتراضي 20% يضمن القاعدة حتى لو لم يحددها المالك.
- **النهار/الليل** ينقسمان على `nightFromHour` الخاص بالمورد (افتراضي 18:00) — نفس الساعة التي يحاسب بها `createBooking` الليلي.
- **النقاط:** `GET /resources/:id/hall-pricing` (قراءة عامة — تعيد المصفوفة المدمجة مع أسعار المورد نفسه كأساس قبل أن يضبط المالك مصفوفته، `customized: false`)؛ `PATCH /resources/:id/hall-pricing` (المالك صاحب القاعة أو المالك العام فقط — `hall-pricing.manage` + فحص ملكية على مستوى الخدمة؛ التاجر الآخر 403)؛ `GET /resources/:id/hall-price?date=YYYY-MM-DD&timeOfDay=day|night` أو `&startTime=HH:MM` (تسعير عام بلا توكن: العميل يختار الوقت والسيستم يعطيه السعر — يعيد `season`/`seasonAr`/`dayOfWeek`/`dayNameAr`/`isThursday`/`basePrice`/`thursdayPremiumPercent`/`price`/`depositAmount`/`customized`؛ بلا تاريخ أو بلا وقت ← 400).
- **سعر واحد للحجز:** `POST /bookings` للقاعة يقرأ المصفوفة (نفس دالة `hallPriceFor` التي يقرأها التسعير) فيحاسب بنفس السعر المقتبس؛ و`GET /resources/:id/availability` يبني `priceByHour` من المصفوفة للقاعات التي لها مصفوفة. بلا مصفوفة يبقى سلوك الأسعار القديم (سعر المورد النهاري/الليلي) دون تغيير.

**2 — ساعات المعاينة (ملاحظة 23): صاحب النشاط يحددها.**
- **الكيان الجديد `viewing_hours` (صف واحد لكل نشاط، `vendorId` فريد):** `fromTime`/`toTime` (HH:MM)، `slotMinutes` (افتراضي 60، بين 15 و240)، `days` (أرقام أيام الأسبوع بنمط JS: 0 = الأحد … 6 = السبت)، `notes` اختياري.
- **النقاط:** `GET /vendors/:vendorId/viewing-hours` (قراءة عامة — قبل الضبط تعيد `set: false` مع القيم الافتراضية)؛ `PATCH /vendors/:vendorId/viewing-hours` (صاحب النشاط أو المالك العام — `viewing.manage` + فحص ملكية؛ غير المالك 403).

**3 — طلب المعاينة: لا حجز مزدوج (ملاحظة 25).**
- **الكيان الجديد `viewing_requests`:** `requestNumber` (`VW-…`)، `userId`، `vendorId`، `resourceId` (اختياري — المكان المُعايَن)، `date`، `startTime`/`endTime` (النهاية = البداية + طول الشريحة)، `status` (`pending`/`confirmed`/`cancelled`/`rejected`)، `notes`.
- **منع الازدواج على مستوى الخادم (نفس نمط الحجوزات):** فحص داخل معاملة + فهرس فريد جزئي على `(vendorId, date, startTime)` للحالتين `pending`/`confirmed` فقط — الطلب الثاني على نفس الموعد ← **409** (والانتهاك على مستوى قاعدة البيانات يُترجم 409 أيضًا). الملغي/المرفوض لا يحجب الموعد أبدًا. وإن كانت ساعات المعاينة مضبوطة، يُرفض الطلب خارج أيامها أو خارج نطاقها (400).
- **النقاط:** `POST /viewing-requests` (`viewing.create`)؛ `GET /viewing-requests/mine` (طلباتي)؛ `GET /viewing-requests/vendor/:vendorId` (صاحب النشاط + اسم العميل)؛ `GET /viewing-requests/:id` (صاحب الطلب أو صاحب النشاط أو المالك)؛ `PATCH /viewing-requests/:id/status` (`viewing.view`): المالك/صاحب النشاط `pending → confirmed/rejected/cancelled` و`confirmed → cancelled`، والعميل يلغي طلبه فقط. كل تأكيد/رفض/إلغاء يبلَّغ به العميل بإشعار.

**4 — طلبات المعاينة في «طلباتي» (ملاحظة 26) — وليست تحت الشكاوى/المساعدة.**
- `GET /my-orders` يضم الآن طلبات المعاينة للعميل بجانب الطلبات والحجوزات (`kind: 'viewing'`، الرقم `VW-…`، اسم النشاط والمكان والتاريخ والموعد والحالة)؛ و`GET /viewing-requests/mine` نقطة مخصصة لنفس القائمة. **تدفق تذاكر الدعم لم يُمس إطلاقًا** — طلب المعاينة نوع مستقل ولا ينشئ تذكرة ولا يظهر في `GET /tickets`.

**5 + 6 — دمج الإعلانات + حقل «النوع» (ملاحظة 36): قسمان صارا قسمًا واحدًا.**
- **قسم واحد server-side:** «إعلانات أهالي ديرب» + «سوق أهالي ديرب» يُخدمان من مصدر واحد — جدول `ad_campaigns` نفسه بلا أي تغيير في البيانات (لا فقدان لأي إعلان قديم؛ العمودان الجديدان `adType`/`area` يقبلان null فتبقى كل السجلات القديمة مقروءة). `GET /ads/unified` (عامة) تعيد `{section:'unified', sectionNameAr:'إعلانات أهالي ديرب', mergedFrom:[…], count, ads}` — الواجهة تعرض قسمًا واحدًا من هذه النقطة (أو من `GET /ads/active` بنفس المرشحات) بدل قسمين.
- **«النوع»:** الثابت `AD_TYPES` في `entities.ts` — **26 نوعًا عامًا** (`بيع`، `شراء`، `إيجار`، `خدمة`، `عرض عمل`، `مطلوب موظف`، `مفقودات`، `موجودات`، `مناسبة`، `سيارات ومركبات`، `موبايلات`، `أثاث مستعمل`، `أجهزة كهربائية`، `إلكترونيات`، `ملابس`، `عقارات`، `أراضي`، `محلات`، `حيوانات`، `مستلزمات أطفال`، `أدوات منزلية`، `كتب وتعليم`، `رياضة`، `صحة`، `إعلان عام`، `أخرى`) بحيث يستطيع أي إعلان اختيار عنوان نوع مناسب. `GET /ads/types` (عامة) تعيد القائمة؛ و`POST /ads` يقبل `adType` اختياريًا ويرفض أي نوع خارج القائمة (400). `GET /ads/active?type=…` يرشِّح بالنوع (النوع هو ما يميز إعلان السوق «بيع/شراء/…» عن الإعلان العام داخل القائمة الموحدة).
- **الصلاحيات الجديدة (تُضاف لقائمة §1):** `hall-pricing.view` (كل الأدوار)، `hall-pricing.manage` (صاحب النشاط)، `viewing.create`/`viewing.view` (كل الأدوار)، `viewing.manage` (صاحب النشاط). تُقرأ من `BASE_ROLE_PERMISSIONS` وتُدمج مع صفوف جدول `roles`، فتسري فورًا دون تعديل الأدوار المخزنة.

**7 — المنطقة المستهدفة (ملاحظة 12): «الكل» أولًا، ثم كل قرية وكل مدينة.**
- `GET /ads/areas` (عامة) تعيد `{areas: ['الكل', 'ديرب نجم', 'صفط زريق', 'بهنيا', 'المناحريت', 'طحا المرج', 'العصايد', 'كفر الجنيدي'], city, villages}`. **القائمة مشتقة من الإعداد الموجود أصلًا في النظام، وليست قائمة جديدة مكتوبة يدويًا:** أسماء مناطق رسوم التوصيل (`delivery_fees` — أسماء مناطق `CITY_CONFIG`: المدينة / القرى القريبة / القرى البعيدة) تُفكَّك إلى أسماء مفردة (الدالة `parseZonePlaceNames` في `ops.module.ts`: ما بين القوسين يُقسَّم على «—»، و«صفط زريق والقرى القريبة» ← صفط زريق، و«داخل مدينة ديرب نجم» ← المدينة؛ والتسمية العامة «عزبة / تجمع سكني بعيد» لا تنتج اسمًا لأنها نوع مكان لا اسم قرية)، ثم تُضاف أسماء الأماكن المفردة التي سجّلها أصحاب الأنشطة أنفسهم في `Vendor.area` (يُستبعد كل ما فيه شارع/مول/طريق/سوق/برج/حي/«يغطي»/«أونلاين» أو اسم حي — فتظهر «كفر الجنيدي» من بيانات الحضانة المزروعة). إن تغيّرت المناطق أو سجّل تاجر منطقة جديدة، تتبعها القائمة دون تغيير كود.
- `POST /ads` يقبل `area` اختياريًا ويرفض أي قيمة خارج القائمة (400)؛ و`GET /ads/active?area=…` يرشِّح بها (الإعلان بلا منطقة أو بمنطقة «الكل» يطابق أي مرشح).

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ و`test-e2e.py` **667/667** (623 السابقة + 44 جديدة R14)؛ واختبار الدخان Jest **18/18** (13 السابقة + 5 جديدة). سعر الملعب النهاري 150 / الليلي 200 لم يُمس؛ وD-06 ما زال معلَّقًا.

**اختبارات انحدار (جديدة):** `test-e2e.py` قسم R14 (44 فحصًا: مصفوفة القاعة والتسعيرات الموسمية/الخميس/النهار-الليل + 403 لغير المالك + رفض علاوة 0 + شحن الحجز بسعر المصفوفة + ساعات المعاينة + طلب المعاينة 400 خارج الساعات و409 للازدواج و201 بعد الإلغاء + الظهور في «طلباتي» وعدم الظهور في التذاكر + الأنواع 26 والمناطق «الكل» أولًا والقسم الموحد والمرشحات و400 للنوع/المنطقة المجهولين وبقاء الإعلان القديم مقروءًا) + وصف Jest «Round 14» (5 فحوصات: الأنواع/المناطق/الموحد عامة، وتسعير الخميس، وقراءة ساعات المعاينة — مكتوبة لتكون مستقلة عن الترتيب فتنجح سواء جرى `test-e2e.py` قبلها على نفس القاعدة أم لا).
### 13.29 حزمة إصلاحات الجولة الرابعة عشرة — 2026-11-29 (التوصيل + طلبات متعددة التجار — ملاحظات 10/27/31)

**تغيير كاسر واحد يجب أن تعرفه الواجهة أولًا — رسوم التوصيل لم تعد داخل الإجمالي:** `total` في الطلب هو الآن **فلوس التاجر فقط** (ما يدفعه العميل أونلاين)؛ رسوم التوصيل **نقدًا للمندوب عند الاستلام** في كل الأقسام (قرار أحمد 2026-11-29 21:50)، ولا تظهر في أي إجمالي أونلاين. كل رد طلب يحمل: `deliveryFee` (رسوم المشوار)، و`cashOnDeliveryFee` (النقد المستحق للمندوب — 0 للاستلام من المحل، و0 لطلب لاحق في مجموعة قريبة)، و`onlinePayableTotal` (= `total`، للوضوح)، و`cashOnDeliveryMessageAr` («ادفع للمندوب 15 جنيه عند الاستلام» أو `null`). و`GET /my-orders` و`GET /payments/mine` يحملان الحقول نفسها. **على الواجهة:** لا تجمع رسوم التوصيل على `total` أبدًا (كان D-TOTAL يضاعفها)؛ اعرض `cashOnDeliveryMessageAr` حرفيًا عند الدفع وفي «طلباتي»؛ و`GET /payments/mine` أصبح `amount` = فلوس التاجر المدفوعة أونلاين فقط.

**1 — توكتوك (ملاحظة 10):** وسائل التوصيل الآن خمس: `motorcycle` (موتوسيكل) / `bicycle` (دراجة) / `car` (سيارة) / `on_foot` (على الأقدام) / `tuk_tuk` (توكتوك). `GET /couriers/vehicle-types` (موثَّق) يرجع القائمة `[{value, labelAr}]`. `POST /couriers/register` و`POST /couriers/join-request` يقبلان `tuk_tuk` (والاسم «توكتوك» مرادف له)؛ أي وسيلة أخرى → 400 برسالة تسرد المسموح. كل ردود المندوب تحمل `vehicleTypeLabelAr`.

**2 — منطقة التغطية (ملاحظة 10):** المندوب نفسه يكتب أسماء القرى/العزب/المدن التي يكون فيها دائمًا — قائمة حرة `coverageAreas: string[]` (حتى 50 اسمًا، تُنظَّف: تقليم + حذف الفارغ + إزالة التكرار). تُرسل في التسجيل/طلب الانضمام، وتُقرأ من `GET /couriers/me` و`GET /couriers`، وتُحدَّث من **جديد: `PATCH /couriers/me`** (المندوب نفسه فقط — `{vehicleType?, coverageAreas?, company?}`) أو من المالك عبر `PATCH /couriers/:id` (يقبل الآن الحقول الثلاثة نفسها).

**3 — أسعار التوصيل لكل قرية (ملاحظة 10):** جدول `delivery_fees` هو جدول الأسعار لكل قرية — `GET /delivery-fees` (عام) يسرده كله. ترتيب التحصيل لمكان ما: (أ) صف مطابق تمامًا لاسم القرية (سعر القرية الخاص)؛ (ب) اسم المكان داخل صف مجموعة شرائح (مثل «بهنيا» داخل «القرى البعيدة (بهنيا — …)») — الشرائح الثابتة: مدينة 15 / قرى قريبة 25 / قرى بعيدة 35 / عزبة 45؛ (ج) الافتراضي `default_delivery_fee` (15، سعر المدينة). البذرة تضيف الآن صفًا لكل قرية مسماة في المجموعات (بهنيا/المناحريت/طحا المرج/العصايد 35، صفط زريق 25). و`POST /admin/delivery-fees` أصبح **upsert بالاسم**: إعادة إرسال نفس اسم المكان تحدّث سعره بدل الانفجار على الفهرس الفريد (يقبل أيضًا `isActive?` اختياريًا).

**4 — تسعير طلب متعدد التجار قبل الدفع (ملاحظة 27):** **جديد: `POST /delivery-fees/quote`** (موثَّق، `orders.create`) — الجسم `{vendorIds: string[] (1–20), place?, addressId?}`. الرد: `{place, customerFee, customerFeeSource, legs: [{vendorId, vendorName, area, lat, lng, fee, feeSource}], singleTrip, courierCount, nearThresholdKm: 1, maxDistanceKm, totalFee, cashOnDelivery: true, messageAr}`. القاعدة: التجار **قريبون** (أقل من 1 كم بين كل زوجين بإحداثياتهم المسجلة، أو نفس اسم المنطقة عند غياب الإحداثيات) = مشوار واحد: مندوب واحد، رسوم واحدة = رسوم منطقة العميل. التجار **بعيدون** = مشوار لكل تاجر: رسوم كل مشوار من منطقة ذلك التاجر نفسه (جدول القرى/الشرائح)، والإجمالي مجموع المشاوير. غياب الإحداثيات والمنطقة معًا لا يُحسب «قريبًا» أبدًا (يُحسب بعيدًا — المندوب يُحاسَب على المشاوير التي يركبها فعلًا). أخطاء: تاجر مجهول 404، وقائمة فارغة/أكثر من 20 → 400. **على الواجهة:** استدعِها عند الدفع واعرض التفصيل (رسوم كل تاجر + الإجمالي) قبل أن يدفع العميل.

**5 — مندوب واحد للطلب القريب + مجموعة الطلبات (ملاحظتا 27/31):** `POST /orders` يقبل اختياريًا `deliveryGroupId` (معرّف UUID واحد لكل عملية دفع متعددة التجار). عند تأكيد الدفع (أو قبول طلب COD): طلبات المجموعة القريبة **تنضم لمهمة توصيل واحدة** (`Delivery.groupOrderIds` تحمل كل الطلبات، و`isMultiMerchant: true`، و`groupOrderNumbers`/`groupVendorNames` في كل ردود التوصيل) — مهمة واحدة في المجمّع يقبلها مندوب واحد، وتسليمها يسلّم كل الطلبات معًا؛ والطلبات البعيدة تبقى مهمة لكل تاجر. رسوم المجموعة القريبة تُحمل على الطلب الأول فقط (الطلبات اللاحقة `cashOnDeliveryFee = 0`)؛ ورسوم المجموعة البعيدة تُعاد تسعيرها عند التأكيد برسوم منطقة كل تاجر (فالطلب الأول الذي أُنشئ برسوم منطقة العميل يُصحَّح إلى رسوم منطقته). إلغاء طلب يفصله عن المهمة المشتركة (مع إعادة التثبيت إن كان هو المثبّت)؛ وإن كان هو حامل الرسوم الوحيدة انتقلت الرسوم للطلب التالي؛ وإلغاء آخر عضو يلغي المهمة ويحرّر المندوب. وحذف المالك لطلب يفصله بالطريقة نفسها دون حذف مهمة الأعضاء الباقين. وأي تاجر في المجموعة يستطيع إسناد المهمة المشتركة لمندوب (`POST /deliveries/:id/assign`).

**اختبارات:** `test-e2e.py` قسم R14 جديد (36 فحصًا): تسجيل توكتوك + رفض وسيلة مجهولة + قائمة المركبات + تحديث/قراءة منطقة التغطية؛ إنشاء صف قرية + upsert + صفوف البذرة لكل قرية؛ رسوم طلب لكل قرية (28) + بهنيا (35) + احتياطي الشريحة (35) + الافتراضي (15)؛ تسعير قريب (مشوار واحد/مندوب واحد/15) وبعيد (15+35=50) + 404/400؛ مجموعة قريبة = مهمة واحدة بمندوب توكتوك واحد وتسليم جماعي + رسوم الطلب الثاني 0؛ مجموعة بعيدة = مهمتان (15+35)؛ إلغاء المثبّت ينقل الرسوم ويُبقي المهمة؛ COD والاستلام من المحل؛ وصف «طلباتي» يحمل الرسوم النقدية والرسالة. وفحص الانحدار القديم «إجمالي الطلب 255» حُدّث للمعنى الجديد (240 فلوس تاجر + 15 نقدًا). واختبار وحدة Jest جديد `src/delivery-math.spec.ts` (10/10): هافرساين والحد 1 كم والاحتياطي بالمنطقة.
### 13.30 حزمة إصلاحات الجولة الرابعة عشرة (B6) — إدارة المالك (ملاحظات أحمد 39–49) — 2026-11-30

**السياق:** ملاحظات أحمد من تجربته الحية (2026-11-29): إشعارات تفتح صفحات فارغة، اعتماد طلب يعود «قيد الانتظار»، قبول طلب يقول «الفيندور غير موجود»، لا زر لتعديل قيمة باقة الاشتراك، لا فلاتر في التقارير، موظف جديد يختفي، والمالك يستطيع حذف نفسه. كل البنود أدناه خلفية (backend)؛ الواجهة (B6 frontend spec) تقرأها كما هو موثق هنا.

**1 — تفاصيل التذكرة والإشعار باسم المُرسل (ملاحظة 39):**
- `GET /tickets/:id` كان يفتح صفحة فارغة عند المالك لأن الإشعار لم يحمل أي بيانات عن التذكرة. الآن: `createTicket` في `src/ops/ops.module.ts` يرسل إشعار المالك بالنص `تذكرة جديدة من «<اسم المرسل>»: «<الموضوع>» — راجعها ورد عليها`، وبياناته `{ ticketId, actionKind: 'ticket_review', senderName, subject }`. والتفاصيل نفسها (`GET /tickets/:id`) تعيد `senderName` + `senderEmail` + `bookingCode` + `orderNumber` (موجودة منذ F12) — فالصفحة لا تفتح فارغة أبدًا.
- `GET /join-requests` يضيف الآن `vendorId` (صفوف التاجر) و`courierId` (صفوف المندوب) الصريحين — نفس الـ id الذي تأخذه نقطة الاعتماد — فلا يعتمد الاعتماد على نسخة محلية قديمة.

**2 — الاعتماد يثبت + «الفيندور غير موجود» (ملاحظة 39):**
- **إعادة الفحص قبل الإصلاح:** لم نجد أي مسار يفقد الاعتماد — `POST /vendors/:id/approve` يكتب `status='approved'` في قاعدة البيانات مباشرة، وإعادة القراءة تعيده `approved` (مثبت بفحص E2E). ما كان يحدث هو: إشعار انضمام قديم يشير إلى تاجر حُذف — فالنقر عليه يفتح صفحة فارغة، والواجهة تترجمها «الفيندور غير موجود». الإصلاح هو إزالة الإشعارات اليتيمة (البند 6)، لا تغيير مسار الاعتماد.
- `POST /vendors/:id/approve` لتاجر غير موجود → **404** `Vendor not found` (رسالة واضحة، لا خطأ عارٍ)؛ ولتاجر معتمد أصلًا → **409** `Vendor join request is already approved`.

**3 — تعديل باقة الاشتراك (ملاحظة 40):** `PATCH /subscriptions/plans/:id` (جديدة، `subscriptions.manage`، مالك فقط) — جسم جزئي `{ nameAr?, categoryId?, priceMonthly?, features? }`؛ سعر سالب أو غير رقمي → **400**؛ خطة غير موجودة → **404**؛ وتُسجَّل في التدقيق `plan.price_updated` مع `priceMonthlyBefore/After` واسم الخطة. **أثر السعر فوري:** كل ملخصات الاشتراك تشتق `amountMonthly` حيًا من `priceMonthly` (`buildSubscriptionSummary`)، فتعديل الباقة يعيد تسعير كل اشتراك عليها فورًا بلا لمس كل تاجر.

**4 — فلاتر التقارير (ملاحظتا 41 + 46):** `GET /admin/reports/bookings-counts?category=&vendorId=&ownerId=&from=&to=` — الحقول القديمة (`total`, `bySection`, `byType`, `ordersTotal`) بلا تغيير (حقيقة المنصة كلها، غير مفلترة بفئة/تاجر/تاريخ)؛ `ordersTotal` يستبعد الملغاة منذ R28 (X1) ليتطابق مع `totals.orders`، ويضاف `rows` + `totals` + `filters`:
- الصف: `{ vendorId, vendorName, ownerName, category, categoryName, bookings, orders, revenue, commissions, refunds, refundsOwed }` — صف واحد لكل (تاجر، نشاط).
- الأبعاد مستقلة: التاجر صاحب نشاطين يظهر صفَّين (نفس `vendorName`/`ownerName`، `categoryName` مختلف) — لأن كل نشاط صف تاجر مستقل. `vendorId` يقبل id صف التاجر **أو** id المستخدم المالك (فيطابق نشاطَيه معًا)؛ و`ownerId` نفس الفلتر بـ id المستخدم.
- التاريخ `from`/`to` (YYYY-MM-DD، شامل الطرفين): يطبَّق على **تاريخ الحجز** للحجوزات وعلى **تاريخ الإنشاء** للطلبات. الحجوزات/الطلبات الملغاة مستثناة من الصفوف.
- `revenue` = مجاميع الحجوزات + الطلبات غير الملغاة؛ `commissions` = مبلغ الطلب × نسبة عمولة التاجر؛ `refunds` = المبالغ المستردة فعلًا (`refundAmount`)؛ **R35 (D-3):** `refundsOwed` = المال ما زال مستحقًا على استردادات معتمدة/بانتظار الإدارة (متبقي دفتر المحفظة) — نفس التعريف في `GET /admin/reports/revenue` (صفوف `byVendor` تحمل `refunds` + `refundsOwed` + `netDue = revenue − refundsOwed`، و`totals` = مجموع الصفوف بالضبط)؛ بطاقات `acc` في تقرير الإيراد تبقى مدفوعة فقط.
- بلا فلتر تاريخ: التاجر المطابق يظهر ولو بصفر نشاط (صف صفري لكل نشاط) — ففلتر «تاجر بنشاطين» يعيد صفَّين لا صفرًا. **مع** فلتر تاريخ: الصفوف من النشاط الفعلي داخل المدة فقط (صف صفري لتاجر بلا نشاط في المدة مضلِّل).

**5 — الموظف يبقى ويُبحث (ملاحظتا 44 + 47):**
- **إعادة فحص:** إنشاء الموظف كان يحفظ الصف فعلًا (سلسلة H9)؛ ما كان يختفي هو *العثور عليه* — لا بحث. الآن: `GET /admin/employees?q=&from=&to=` — `q` يطابق اسم الموظف أو هاتفه أو مسماه الوظيفي؛ و`from`/`to` (YYYY-MM-DD شامل) يطابقان تاريخ التعيين `hireDate` (الصف بلا `hireDate` لا يطابق فلتر تاريخ).
- `PATCH /admin/employees/:id` يرفض **403** إنهاء (`accountStatus: 'terminated'`) موظف مرتبط بحساب المالك (`role='admin'`) — «The platform owner cannot be terminated».

**6 — الإشعارات اليتيمة (ملاحظة 39):**
- `POST /notifications/cleanup-orphans` (جديدة، `notifications.view` + فحص دور المالك داخل الخدمة) — تحذف كل إشعار يشير إلى تاجر/تذكرة غير موجودَين، وتعيد `{ deleted, deletedVendors, deletedTickets }`. و`GET /notifications` للمالك يكنس اليتامى كسولًا قبل إرجاع القائمة — فالجرس لا يعرض أبدًا إشعارًا بلا هدف.
- الحذف نفسه ينظّف: `DELETE /vendors/:id` يحذف داخل المعاملة كل إشعار `data.vendorId = id`؛ و`DELETE /tickets/:id` يحذف إشعارات `data.ticketId = id`؛ و`DELETE /admin/users/:id` يحذف إشعارات التاجر/التذاكر المحذوفة مع الحساب. ووجدنا مصدر يتامى: `deleteVendor` كان يرسل للمالك إشعار «تم حذف نشاطك» حاملًا `data.vendorId` للتاجر المحذوف نفسه — صار يحمل `{ vendorName }` بدلًا منه.
- `DELETE /admin/users/:id` (ملاحظة 45): حذف حساب المالك نفسه أو الحساب المسجَّل به صار **403** (كان 400) — فعل ممنوع، لا طلب خاطئ. والفحص F6 في `test-e2e.py` حُدِّث إلى 403.

**7 — بحث التاجر (ملاحظة 47):** `GET /vendors?q=&from=&to=` — `q` يطابق اسم النشاط أو هاتف النشاط أو اسم/هاتف المالك؛ و`from`/`to` يطابقان تاريخ إنشاء النشاط.

**8 — اسم المورد في التدقيق (ملاحظة 49):** عمود جديد `AuditLog.resourceName` (يُنشأ بـ `synchronize`)؛ يُخزَّن وقت الكتابة حيث يعرف المتصل الاسم (تعديل الخطة، حذف المستخدم/التاجر)؛ و`GET /admin/audit-log` يحلّه لقراءة الصفوف القديمة من `details.nameAr/titleAr/vendorName/userName/name` ثم من بحث مجمَّع بالتاجر/المستخدم حسب `resourceId` — فكل صف تدقيق يظهر «اسم المشترك + عنوان» لا كودًا عاريًا.

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ و`test-e2e.py` **677/677** (623 السابقة + 54 جديدة B6، على قاعدة بيانات محلية جديدة، 2026-11-30)؛ واختبار الدخان Jest **19/19** (13 السابقة + 6 جديدة B6). سعر الملعب النهاري 150 / الليلي 200 لم يُمس؛ وD-06 ما زال معلَّقًا. ملاحظة: صف موظف مرتبط بحساب المالك يُنشأ في فحص B6 ولا توجد نقطة لحذفه — يبقى في قاعدة اختبار الجولة فقط، ولا يؤثر على أي فحص آخر.

### 13.31 تواريخ التطبيق بتوقيت القاهرة (إصلاح دمج الجولة 14) — 2026-11-30

**السبب:** بعد دمج B6 ظهرت 5 فحوصات فاشلة (F2 مرتين، R18، D-ADS، B6 بحث التاجر بالتاريخ) — كلها تقارن «اليوم» بتاريخ مخزَّن. السبب الجذري: الخادم كان يشتق التواريخ بـ `toISOString()` (UTC) بينما المستخدم والاختبار في توقيت محلي (+03/+02)؛ السجل الذي يُنشأ 01:30 بتوقيت القاهرة هو 22:30 UTC في اليوم السابق، فيقرأ «أمس» ثلاث ساعات كل ليلة. الفحوصات الخضراء السابقة مرت لأنها جرت قبل منتصف الليل.

**الإصلاح:**
- `main.ts`: `process.env.TZ = 'Africa/Cairo'` قبل الإقلاع (يعمل على أي مضيف، بما فيه Railway الذي يعمل افتراضيًا UTC).
- `src/common.ts`: `dayStr()` (مشتق محلي `getFullYear/getMonth/getDate` — لا `toISOString`) + `dayStart()/dayEnd()` (حدود اليوم محليًا).
- كل مواقع الاشتقاق السابقة تحوّلت إليها: `people.module.ts` (startsAt/endsAt في إنشاء الشروط، `toDayStr`، حدود from/to في `listSubscribers`، `monthBounds`، مفتاح منع تكرار الـ backfill، `listDue`، إعادة التفعيل، `graceUntil`)، `catalog.module.ts` (فلتر تاريخ إنشاء التاجر، إنشاء/تحديث شروط الاشتراك)، `ops.module.ts` (نافذة تاريخ الإعلانات النشطة `activeAds`).
- `test-e2e.py`: كل `date.today()` صارت `_cairo_today()` (Africa/Cairo عبر `zoneinfo`) — نفس «اليوم» الذي يستخدمه الخادم.

**تحقق:** أُعيد تشغيل المجموعة الكاملة بعد الإصلاح (انظر سجل الجولة 14).

### 13.32 آخر موقع للمندوب `timestamptz` (إصلاح دمج الجولة 14) — 2026-11-30

عمود `Courier.lastLocationAt` كان `timestamp` بلا منطقة زمنية؛ فحص F17 («موقع قديم يرتَّب بعد موقع حديث») فشل بعد تثبيت توقيت القاهرة: قيمة كتبها الاختبار من قاعدة البيانات بتوقيت +03 قُرئت من عملية بتوقيت القاهرة (+02) فانزاحت ساعة إلى الأمام وبدا الموقع القديم حديثًا. العمود الآن `timestamptz` — اللحظة محفوظة بلا غموض أيًا كان الكاتب/القارئ. (باقي أعمدة اللحظات في المخطط ما زالت `timestamp` بلا منطقة — تكتبها الواجهة فقط فتدور باتساق؛ تحويلها كلها إلى `timestamptz` متروك لاحقًا.)

### 13.33 كل أعمدة اللحظات `timestamptz` + نشاط الإعلانات المدمج الواحد (إصلاح الجولة 15 — R-17/R-18) — 2026-11-30

**R-17 — السبب الجذري للانزياح ~ساعتين (مثبت بتجربة، لا بتخمين):**
التطبيق يثبّت `TZ=Africa/Cairo` بينما Postgres يعمل `Etc/UTC`. تجربة على قاعدة
محلية (لحظة حقيقية `03:03:34Z`، عملية Node بتوقيت القاهرة، جلسة Postgres
بتوقيت UTC) أثبتت أن مساري الكتابة يتصرفان differently:
- `createdAt`/`updatedAt` تكتبها Postgres نفسها عبر `now()` (القيمة الافتراضية
  لـ `@CreateDateColumn`/`@UpdateDateColumn` في TypeORM) — جدار UTC صحيح
  مخزَّن، لكن node-postgres يقرأ جدار `timestamp` بلا منطقة كوقت محلي لعملية
  القاهرة، فتُقرأ اللحظة **−2h** (وهذا بالضبط ما رآه الاختبار: طلب أُنشئ
  `02:07 UTC` يظهر `00:07`، ويُحتسب ضمن يوم 11-29 بدل 11-30).
- `paidAt` ونحوها تكتب من JS بـ `new Date()` — يبدو صحيحًا «بالصدفة» فقط:
  pg يرسل جدار القاهرة `+02:00`، وPostgres يتجاهل الإزاحة عند الإدخال في
  `timestamp` بلا منطقة فيخزّن جدار القاهرة حرفيًا، ثم القراءة الخاطئة نفسها
  تطرح الساعتين من جديد فيلغي الخطان بعضهما. أي تغيير في منطقة الجلسة كان
  سيكسره.
- `timestamptz` يقرأ اللحظة نفسها بدقة من كلا المسارين مهما كانت منطقة
  الجلسة/العملية.

**R-17 — الإصلاح:**
- `src/entities.ts`: كل أعمدة اللحظات صارت `timestamptz` — 42
  `@CreateDateColumn` + 28 `@UpdateDateColumn` + 12 عمود `timestamp`
  صريح (`receiptSubmittedAt`/`receiptConfirmedAt`/`paidAt` في الطلبات
  والحجوزات، `paidAt` في `SubscriptionPayment`/`AdPayment`/الإعلانات،
  `confirmedAt`، `reviewedAt`/`settledAt`) + 13 عمود `@Column()` تاريخ
  عارٍ (`expiresAt`/`usedAt`، `cancelledAt`/`refundedAt`، `gpsAckAt`،
  `deliveredAt`، `paidAt` في الاشتراكات، `grantedAt`/`revokedAt`/
  `reviewedAt`، `firstResponseAt`/`resolvedAt`/`closedAt`) + العمود
  الموجود `Courier.lastLocationAt` — المجموع **96** عمودًا. أيام التقويم
  بقيت `type: 'date'` (نص) لأنها ليست لحظات. حارس Jest جديد
  `src/timestamptz.spec.ts` يبني بيانات TypeORM الوصفية بلا اتصال بقاعدة
  بيانات ويفشل البناء لحظة إضافة عمود لحظة ساذج جديد.
- `src/admin/admin.module.ts`: فلتر التاريخ في `bookingsCounts` كان يشتق
  اليوم بـ `new Date(o.createdAt).toISOString()` (UTC) — صار `dayStr()`
  (يوم القاهرة). حتى مع لحظة صحيحة، `toISOString()` كان سيضع طلب الساعة
  01:00 بتوقيت القاهرة (23:00 UTC في اليوم السابق) في اليوم الخطأ.
- `src/main.ts`: `convertLegacyTimestamps()` — يحوّل الأعمدة الساذجة
  الموجودة مسبقًا قبل أن يبدأ TypeORM (نفس نمط `dedupeDuplicateEmails`،
  قبل `synchronize`)، بجملة `USING` الصحيحة لكل مسار كتابة:
  `created_at`/`updated_at` ← `AT TIME ZONE 'UTC'` (جدران UTC من `now()`)،
  وكل عمود لحظة آخر ← `AT TIME ZONE 'Africa/Cairo'` (جدران القاهرة من
  `new Date()`). مكرر بأمان (لا يجد شيئًا بعد التحويل)، والفشل في عمود
  واحد يُسجَّل ولا يوقف الإقلاع.

**تحذير التحويل لقاعدة Railway/Supabase الحية (مهم):** `synchronize: true`
وحده كان سيحوّل بـ `ALTER COLUMN TYPE timestamptz` العادي الذي يقرأ
الجدار بمنطقة الجلسة (UTC) — صحيح لأعمدة `createdAt`/`updatedAt`، لكنه
كان سيزيح كل قيم `paidAt`/الإيصالات/التأكيدات التاريخية **+2h** (جدران
قاهرة تُقرأ كـ UTC). التحويل الصحيح هو `convertLegacyTimestamps()` أعلاه
ويجب أن يعمل قبل أول إقلاع بعد النشر؛ القيم المالية والإجماليات لا تتأثر
بأي حال (التواريخ عرضية فقط). قاعدة بيانات جديدة لا تتأثر إطلاقًا.

**R-18 — نشاط إعلانات واحد مدمج (حكم الأب: «قسم واحد بس»):**
- `src/seed.ts`: البذرة تزرع الآن نشاطًا واحدًا فقط في قسم الإعلانات
  المبوبة: `b-cls1` = «الإعلانات المبوبة» (بدل
  «سوق ديرب المستعمل» + «إعلانات أهالي ديرب»). عدد التجار المزروعين
  41 ← 40.
- `healMergedAdsActivity()` (في `seed.ts`، تُستدعى عند الإقلاع في
  `main.ts` بعد البذرة مباشرة وقبل تهيئة شروط الاشتراك، وتستدعى بكسل
  في أعلى `GET /vendors`): تدمج أي صفين قديمين بالاسمين القديمين
  بالضبط في النشاط الواحد — منتجاتهما وإعلاناتهما ومواردهما وحجوزاتهما
  وطلباتهما وفرقهما وتحققاتهما تُعاد الإشارة بها إلى النشاط المدمج،
  وشروط اشتراك الصف المُزال وسجل مدفوعاته يُحذفان معه (لا تُعاد
  الإشارة بهما حتى لا يحمل النشاط المدمج دفتري اشتراك)، وإشعاراته
  تُمسح. إن لم يوجد نشاط مدمج أصلًا يُنشَأ واحد (بمالك حساب المالك).
  مكررة بأمان؛ لا تمس أي نشاط تاجر حقيقي باسم آخر.
- `GET /ads/unified` يعيد الآن `sectionNameAr: 'الإعلانات المبوبة'`.
- ملاحظة: نص «إزاي القسم ده بيشتغل؟» غير موجود في الباكند أصلًا (صفر
  نتيجة بحث في `src/` و`test-e2e.py` و`API.md`) — هو نص واجهة أمامية
  فقط، خارج نطاق عامل الباكند هذا.

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛
`npx tsc --noEmit` نظيف؛ فحوصات E2E جديدة في `test-e2e.py` (R15):
طلب يُنشأ في لحظة معروفة فيُقرأ `createdAt` نفسه (±10 ثوانٍ)، وعداد
تقرير يوم القاهرة يزيد بمقدار الطلب نفسه بالضبط، و`paidAt` بعد تأكيد
الدفع يُقرأ نفس اللحظة؛ البذرة الجديدة تعطي نشاط إعلانات واحدًا
بالاسم المدمج، وصفان قديمان يُنشآن عبر API فيندمجان في الواحد عند
أول قراءة للقائمة.
### 13.34 حزمة إصلاحات الجولة الخامسة عشرة (R-06 + R-30) — المدفوعات: الطلبات المغطاة بالمحفظة بالكامل + إلزام الإيصال عند تأكيد الدفع — 2026-11-30

#### R-06 — طلب مغطى بالمحفظة بالكامل لم يعد يعلق في `awaiting_payment_confirmation`

- **السبب الجذري (ثبت في اختبار R14 للمحفظة، عيب D1، 3/3):** عندما يغطي رصيد الاسترداد كامل مبلغ الطلب (`amountDueOnline = 0`) لا يوجد تحويل أونلاين أصلًا، فلا إيصال يمكن للعميل تقديمه — لكن الطلب كان يبقى في `awaiting_payment_confirmation` إلى الأبد: إيصال بمبلغ 0 كان مرفوضًا (`amount must be a number > 0`)، وإيصال بمبلغ 1 مرفوض بعدم المساواة، وتأكيد الإيصال مرفوض لعدم وجود إيصال معلّق. الخصم من المحفظة نفسه كان يتم صحيحًا عند الإنشاء، فالمال كان يُدفع والطلب لا يتحرك.
- **الحل (خادم):**
  - **تأكيد تلقائي عند الإنشاء:** طلب دفع مباشر (غير COD وغير روشتة) يصبح `amountDueOnline == 0` بعد تطبيق رصيد المحفظة يُؤكَّد فورًا عند إنشائه — نفس آثار تأكيد الإيصال (`status=confirmed` + `paymentStatus=paid` + `paidAt` + سجل حالة + قيد تدقيق `order.payment_confirmed` مع `autoConfirmed: true, reason: 'wallet_full_coverage'` + مهمة توصيل في المجمع + إشعار للعميل «رصيد الاسترداد غطّى المبلغ كاملًا»). لا تحويل ولا إيصال يُنتظران لأنه لا مبلغ يُحوَّل أصلًا — المبلغ هو دين استرداد على التاجر نفسه يُسوَّى بالخصم.
  - **إيصال بمبلغ 0 (مسار استرداد للطلبات القديمة):** `POST /orders/:id/receipt` يقبل الآن `amount: 0` عندما يكون المستحق الأونلاين 0 بالضبط — فطلب أُنشئ قبل هذا الإصلاح وعلق يمكن للعميل إنقاذه بإرسال إيصال صفري ثم تأكيد التاجر له عبر `confirm-receipt`. التحقق من المساواة الدقيقة مع المستحق ما زال هو البوابة الحقيقية: إيصال 0 على طلب مستحقه أكبر من 0 ما زال 400، وإيصال بمبلغ خاطئ على طلب صفري ما زال 400.
  - **على الواجهة:** لا تغيير مطلوب — الطلب المغطى بالكامل يعود من `POST /orders` نفسه بحالة `confirmed/paid` ومهمة توصيل في المجمع؛ لا زر إيصال يُعرض له (المستحق 0).

#### R-30 — تأكيد الدفع من التاجر يتطلب إيصالًا معلّقًا (لا تأكيد بلا دليل)

- **السبب الجذري (ثبت في اختبار R14 للمدفوعات، §7):** التاجر كان يستطيع تأكيد الدفع مباشرة بلا أي إيصال عبر `POST /orders/:id/confirm-payment` (وعبر `POST /bookings/:id/confirm-payment` للحجوزات) — وفي الاختبار أكّد زر «تأكيد استلام الدفع» طلبين قديمين بلا إيصال فصارا `confirmed/paid`. والمسار الثاني كان أسوأ: `POST /bookings/:id/mark-paid` كان يضع `paymentStatus='paid'` ويرمي رقم الإيصال الذي كتبه العميل بصمت (الحجز `BK-MX2NPL49-5TO9` صار «مدفوعًا» و`receiptNumber=null`).
- **الحل (خادم):**
  - `POST /orders/:id/confirm-payment` و`POST /bookings/:id/confirm-payment`: بعد فحص الملكية والحالة، يُرفض التأكيد بـ **400** إن لم يكن هناك إيصال معلّق (`receiptStatus !== 'pending'`) — برسالة صريحة «No pending receipt … submit a payment receipt first (POST /orders/:id/receipt)». التأكيد مع إيصال معلّق يعمل كما قبل (ويؤكد الإيصال نفسه)؛ فالمساران الآن اسمان لنفس الفعل: تأكيد الإيصال المقدَّم. فحص مفتاح عدم التكرار (idempotency) ما زال أولًا، فإعادة إرسال تأكيد ناجح بنفس المفتاح تعيد الطلب نفسه بلا آثار جانبية.
  - `POST /bookings/:id/mark-paid` موصول بمسار الإيصال (B1-B1 من مواصفة R14): الاستدعاء يجب أن يحمل `{receiptNumber, amount?}` — بلا رقم إيصال يُرفض بـ **400**؛ وبرقم إيصال يُحفظ الرقم إيصالًا **معلّقًا** على الحجز (`receiptStatus='pending'` + صف في جدول الإيصالات + `receiptNumber/receiptMethod/receiptAmount`) بينما يبقى `paymentStatus='paid'` والحجز بانتظار تأكيد التاجر. مبلغ مختلف عن إجمالي الحجز يُرفض بـ 400. الإيصال المعلّق الموجود أصلًا لا يُكرَّر ولا يُؤكَّد ذاتيًا — التاجر هو من يؤكده أو يرفضه.
  - `POST /orders/:id/confirm-receipt` و`POST /bookings/:id/confirm-receipt` ومسارا الرفض: البوابة الآن هي الإيصال المعلّق وحده (أُزيل شرط `paymentStatus == 'receipt_submitted'`) — فإيصال حجز أُعلن دفعه عبر `mark-paid` (مدفوع + معلّق) يقبله التاجر أو يرفضه من مسار الإيصال أيضًا، والرفض يعيد `paymentStatus` إلى `awaiting_payment_confirmation`. وإعادة استدعاء تأكيد إيصال مؤكد تعيد الصف كما هو، مع شفاء حالة قديمة (إيصال مؤكد وحجز ما زال بانتظار التأكيد — من مسار `mark-paid` القديم) بقلب الحالة إلى `confirmed`.
  - **على الواجهة:** زر «تأكيد استلام الدفع» في لوحة التاجر يجب أن ينادي `confirm-receipt` (لا `confirm-payment`) وأن يظهر رقم الطلب/الحجز على الزر — استدعاؤه المباشر بلا إيصال الآن 400. و`mark-paid` للحجوزات يجب أن يرسل `{receiptNumber}` الذي كتبه العميل؛ أما الطلبات فلا يوجد لها `mark-paid` أصلًا (404) — المسار الصحيح `POST /orders/:id/receipt`.
- **ما لم يتغير:** مسار الإيصال نفسه (`submit → confirm/reject`) بلا تغيير؛ فحوصات 403 (مندوب/عميل/موظف لا يؤكد) تسبق بوابة الإيصال فما زالت 403؛ طلبات COD لا تصل إلى التأكيد أصلًا (حالتها `new` لا `awaiting_payment_confirmation`)؛ وطلبات الروشتة (Rx) بلا طريقة دفع بعد فلا إيصال لها ولا تأكيد — مسار تسعير الروشتة نفسه غير موجود بعد في الخادم (عيب مستقل، خارج هذه الجولة).
- **ملاحظة للمراجعة:** `PATCH /orders/:id/status` ما زال يسمح للتاجر بقلب حالة الطلب مباشرة (بما فيها `confirmed`) دون لمس `paymentStatus` ودون إنشاء مهمة توصيل — ليس مسار تأكيد دفع، لكنه تجاوز إداري يستحق قرارًا مستقلًا (تقييده أو إبقاؤه أداة مالك).

#### التحقق

- `npm run build` ناجح؛ `npm test` (وحدات) + `npm run test:e2e` (دخان jest) أخضر؛ `python3 test-e2e.py` أخضر كاملًا بعد ترحيل كل استدعاءات `confirm-payment`/`mark-paid` القديمة في المجموعة إلى مسار الإيصال (مساعدا `pay_order`/`pay_booking` في أعلى الملف) + 31 فحصًا جديدًا R15 (تأكيد تلقائي للطلب الصفري + مهمة في المجمع، إيصال صفري للطلب العالق قبل الإصلاح، رفض التأكيد بلا إيصال للطلبات والحجوزات، `mark-paid` بلا رقم → 400 ومع رقم → إيصال معلّق محفوظ، رفض الإيصال وإعادة إرساله للحجز).
### 13.35 إصلاحات الجولة الخامسة عشرة — إعادات الأطباء: التهجئة المزدوجة `followUpCount` / `followupCount` + `GET /resources/:id/followups` (R-07) — 2026-11-30

**السبب:** الواجهة تقرأ وتكتب `followupCount` / `followupPrices` (u صغيرة) في كل مكان (24/23 ظهورًا في التصدير، وصفر ظهور لـ `followUpCount`)، بينما الخادم كان يستخدم `followUpCount` / `followUpPrices` فقط. النتيجة: كل طبيب يُقرأ بإعادات 0 / [] (بطاقات «لا إعادات»، وسطر السعر «الإعادات المتاحة بعد هذا الكشف: 0»، وجدول إعادات الطبيب «من 0»، وتبويب أسعار المالك «0»)، وكل حفظ من لوحة الطبيب أو لوحة المالك يُسقط حقول الإعادات بصمت (لأن `validateDoctorSettings` كان يقرأ المفاتيح الكبيرة فقط، وأنبوب التحقق ذا القائمة البيضاء في `POST /resources/vendor/:vendorId` كان يحذف المفاتيح الصغيرة غير المعلنة قبل أن يراها الخادم أصلًا)، و`GET /resources/:id/followups` لم يكن موجودًا (404) فلم يعمل مسار «الخادم يفوز» في الواجهة أبدًا. منطق الخادم نفسه (التسعير حسب الترتيب، والحد، و409 «الإعادات خلصت») كان صحيحًا طوال الوقت — العطل كان في العقد فقط.

**العقد الجديد — تهجئة مزدوجة في كل الاتجاهين:**
- **الكتابة تقبل الاثنتين:** `POST /resources/vendor/:vendorId` و`PATCH /resources/:id` يقبلان `followUpCount`/`followUpPrices` **و** `followupCount`/`followupPrices`. عند إرسال الاثنتين معًا تفوز التهجئة الكبيرة (موثَّق هنا؛ الصغيرة تُتجاهل حينها، ولا تُخزَّن أبدًا). القيم غير الصالحة بأي تهجئة → **400** برسالة واضحة، لا إسقاط صامت: عدد غير صحيح / خارج 0–10، سعر سالب / غير رقمي، عدد غير رقمي («abc»). وتُقبل أيضًا الأشكال التي ترسلها النماذج فعلًا: عدد كسلسلة رقمية (`"5"`)، وسعر واحد كرقم، وأسعار كسلسلة مفصولة بفواصل (`"30,80"` — شكل تبويب أسعار المالك). `null` يعيد إلى الافتراضي. وحقول الأطباء (بأي تهجئة) على مورد غير طبيب → **400** كما قبل.
- **القراءة تعيد الاثنتين بقيم متطابقة:** `GET /resources` و`GET /resources/:id` وردّا الإنشاء والتحديث، و`doctorSettings` داخل `GET /resources/:id/availability` — كلها تحمل `followUpCount` = `followupCount` و`followUpPrices` = `followupPrices`. ولموارد الأطباء تُطبَّق الافتراضيات عند القراءة (2 / `[0, 50]`) فلا يرى القارئ `null` أبدًا؛ ولغير الأطباء القيمتان `null` و`doctorSettings: null`. وردّ الحفظ نفسه يحمل الحقول (الدالة `presentResource`) فيستطيع اللوحان تأكيد الحفظ من الرد بدل إعادة القراءة.
- **لا تغيير في التخزين:** العمودان في قاعدة البيانات هما `followUpCount` / `followUpPrices` كما هما؛ التهجئة الصغيرة ترجمة عند الحدود فقط. التسعير والعدّ والحدّ (الجولة 14) لم تُمس.

**نقطة جديدة — `GET /resources/:id/followups` (قراءة عامة، بلا توكن — مثل `availability`):**
- بلا `patientName`: تعيد إعدادات الطبيب `{resourceId, resourceName, vendorId, consultationPrice, workingDays, daysOff, followUpCount, followupCount, followUpPrices, followupPrices, followUps: [{ordinal, price, used}], patient: null}`.
- مع `?patientName=<الاسم الرباعي>`: تضيف `patient: {patientName, followUpsUsed, followUpsAllowed, followUpsRemaining, nextFollowUpOrdinal, nextFollowUpPrice, exhausted, messageAr}` — نفس عدّ `followUpState` المستخدم في الحجز (منذ آخر «كشف جديد» لذلك الاسم عند هذا الطبيب؛ الملغاة لا تُعدّ)، فالواجهة تعرض الحالة الحية دون حساب محلي. عند الاستنفاد: `nextFollowUpOrdinal: null` و`nextFollowUpPrice: null` و`messageAr: 'الإعادات خلصت ولازم كشف جديد'`.
- مورد غير موجود → **404**؛ مورد غير طبيب → **400** (`Follow-ups apply to doctor resources only`).

**ملاحظة للواجهة:** أي تهجئة تعمل الآن — لا حاجة لتغيير عاجل في الواجهة؛ لكن إن وحّدت الواجهة على تهجئة واحدة فالتهجئة الكبيرة (`followUpCount`) هي المخزَّنة. و`GET /resources/:id/followups?patientName=…` هي النقطة المخصصة لحالة المريض (بدل الاعتماد على مرآة محلية).

**اختبارات انحدار:** `test-e2e.py` قسم R15 (19 فحصًا: إنشاء بحقول صغيرة فقط عبر أنبوب القائمة البيضاء + ردّ بالتهجئتين؛ قراءة `GET /resources/:id` بالتهجئتين؛ `GET /followups` بلا مريض و`?patientName=` لمريض جديد (0/3، التالي ترتيب 1 مجاني)؛ 400 لمورد غير طبيب؛ `PATCH` صغير + أسعار `"30,80"` → 2 / `[30, 80]` بالتهجئتين؛ 400 لثلاث قيم غير صالحة صغيرة/كبيرة؛ 400 لحقول صغيرة على ملعب؛ ثم دورة كاملة على الملف المُصحَّح: كشف جديد 150 → الإعادات 0/2 والتالي 1 بـ 30 → إعادة أولى 30 → 1/2 والتالي 2 بـ 80 → إعادة ثانية 80 → 2/2 مستنفد مع رسالة «الإعادات خلصت» → إعادة ثالثة 409 `followups_exhausted` → كشف جديد يعيد العدّاد 0/2) + 5 فحوصات في `test/app.e2e-spec.ts` (التهجئتان متطابقتان في القراءتين؛ `followups` تعكس المورد؛ مريض جديد 0/المسموح؛ `doctorSettings` في `availability` بالتهجئتين؛ 400 لمورد غير طبيب — كلها للقراءة فقط).

**تحقق (محلي، قاعدة بيانات جديدة — 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ Jest وحدات **32/32**؛ اختبار الدخان Jest **45/45** (منها 5 جديدة R15)؛ `test-e2e.py` **875/875** (856 السابقة + 19 جديدة R15، صفر فاشل). سعر الملعب النهاري 150 / الليلي 200 لم يُمس؛ وD-06 ما زال معلَّقًا.
### 13.36 حزمة إصلاحات الجولة الخامسة عشرة (R15 — القاعات + نقاط النهاية + الحمولات المُثراة: R-24، R-38، B-01، B-03) — 2026-11-30

**R-24 — سعر عرض القاعة = سعر حجزها (بلا مصفوفة):** كان مسار الحجز يستخدم السعر الثابت `unitPriceFor()` (نهاري/ليلي فقط) عندما لا يملك مالك القاعة مصفوفة أسعار، بينما مسار العرض يطبّق علاوة الخميس 20% — فالخميس الليلي يُعرض 12000 ويُحاسَب 10000 (D5 في `r14-test-hal.md`). الإصلاح: `hallFallbackPricing(r)` في `commerce.module.ts` — مصفوفة بديلة من أسعار المورد نفسه (نهاري = `pricePerUnit`، ليلي = `nightPricePerUnit` أو النهاري إن لم يُحدَّد، بلا أسعار موسمية، علاوة خميس 20%) — وتمرّ بها الآن المسارات الثلاثة كلها عبر `hallPriceFor()`: `GET /resources/:id/hall-price`، و`priceByHour` في `GET /resources/:id/availability`، و`createBooking` (بلا منتج مرفق؛ حجز بمنتج مرفق يبقى بسعر المنتج كالسابق). القاعة ذات المصفوفة لم تُمس. العربون 3000 يُرجَع في العرض (`depositAmount`) كما كان؛ الإجمالي نفسه لا يتضمن العربون إضافةً (يُخصم منه).

**R-38 — نقاط النهاية:**
- `GET /viewing-requests/vendor/:vendorId`: معرّف غير UUID (مثل `b-food1` القديم المضمّن في التصدير، يُستدعى كل جلسة) كان يصل Postgres كتحويل uuid ويفجّر 500 — الآن 404 `Vendor not found` قبل أي استعلام.
- `GET /couriers/me/location` (جديد، شريك القراءة لـ `POST /couriers/me/location`): يرجع `{courierId, lat, lng, lastLocationAt, hasLocation}`؛ وحالة فارغة موثّقة (`hasLocation: false` وقيم null) لمن لم يبلّغ موقعًا قط أو بلا ملف مندوب — لا 404 أبدًا.
- `POST /delivery-fees/calculate` (جديد، BD-4): نفس عرض `/delivery-fees/quote` لـ `{vendorIds, place}`، مضافًا إليه `reason` لكل ساق (`single-trip`/`separate-leg`) وجدول الرسوم النشط `fees` (مكان/نوع/رسوم) فلا تحتاج الواجهة جدولًا محليًا. نفس الصلاحية (`orders.create`).
- تحصين إضافي من نفس العائلة: `POST /delivery-fees/quote` ومعرّف تاجر غير UUID يرجعان 404 بدل 500.

**B-01 — `GET /ops/center` مُثرى:** كل صف يحمل الأسماء محلولة خادميًا (نفس نمط إصلاح B6 لـ `resourceName`): الطلبات المتأخرة `customerName` + `merchantName` (+ `customerId`/`vendorId`)؛ التذاكر المفتوحة `customerName` (+ `customerId`)؛ الحجوزات المتقادمة `customerName` + `merchantName` + `activityName` (اسم المورد)؛ والمندوبون المشغولون `courierName`. لا تغيير في العدّادات أو الشكل القديم — حقول مضافة فقط.

**B-03 — الإشعارات تسمّي الشخص (الجسم + `data`):** نفس نمط إصلاح B6 للتذاكر (`senderName`)، مطبَّق على الأنواع الخمسة + الاسترداد والمعاينة: `customerName` (+ `customerId`) و`merchantName` (+ `vendorId`) في `data` وفي نص `bodyAr`:
- `order` (للمالك): «طلب جديد من «الاسم» …»؛ `payment` (للعميل): «صاحب النشاط «الاسم» أكد/رفض…»؛ `booking` (للطرفين): تأكيد الحجز باسم النشاط، وتأكيد التحويل باسم العميل؛ `delivery` (للمندوب): باسم العميل والنشاط؛ `ad` (للمالك): باسم مقدّم الإعلان والنشاط، و(للمالك المُعلن) باسم النشاط عند المراجعة؛ `refund` و`viewing` بنفس النمط. الإيصالات كانت تسمّي العميل في الجسم فقط — الآن في `data` أيضًا.

**على الواجهة:** اقرأ السعر من `hall-price`/`availability.priceByHour` فقط — هو نفس سعر الحجز الآن؛ استخدم `POST /delivery-fees/calculate` بدل الجدول المحلي؛ اقرأ موقع المندوب من `GET /couriers/me/location` واعرض «لا موقع بعد» عند `hasLocation: false`؛ اعرض `customerName`/`merchantName` من الإشعارات و`GET /ops/center` مباشرةً بلا بحث مرآة.

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ `npm test` (وحدات) **32/32**؛ `npm run test:e2e` (دخان Jest) **40/40**؛ `test-e2e.py` **901/901** (856 السابقة + 45 جديدة R15: 14 قاعة بلا مصفوفة — عرض=حجز في الفصول الأربعة + الخميس + `priceByHour`؛ 9 نقاط نهاية R-38؛ 5 إشعارات B-03؛ 4 مركز عمليات B-01؛ والباقي تجهيزات التدفق).
### 13.37 حزمة إصلاحات الجولة الخامسة عشرة (R15-ADMIN) — أدوار الموظفين + قسم النشر عند الاعتماد + ربط الاشتراك بالقسم (R-10 + R-31) — 2026-11-30

**R-10 — إسناد دور الموظف كان يرجع 500 بصمت (D-ROL-3):** نموذج الموظف في الواجهة يرسل الدور بالاسم (`role-content` / `role-accountant` / `role-support` — قيم `emp-f-role`)، ولم تكن تلك الأسماء موجودة أصلًا في جدول `roles`، وكان `assignRole` يبحث عن القيمة كمفتاح `id` (uuid) فيفشل Postgres بـ `invalid input syntax for type uuid` → 500، ويبقى `customRoleId` هو `null` فتدخل كل الموظفين بصلاحيات الزبون الافتراضية نفسها بينما تعرض الواجهة نجاحًا.
- **الأدوار الآن موجودة:** ثلاثة أدوار قياسية بأسماء مطابقة تمامًا لما ترسله الواجهة، مزروعة في `seed.ts` وتُشفى عند القراءة (`AdminService.ensureStaffRoles()`، تُستدعى من `GET /admin/roles` — نفس نمط `vendor_receptionist` — فقاعدة زُرعت قبل هذه الجولة لا تفقدها أبدًا؛ وصف موجود لا يُمس أبدًا ولو عدّله المالك). مجموعات الصلاحيات متمايزة عمدًا ولا يحمل أيٌّ منها صلاحيات المالك: لا `*`، لا `admin.*`، لا `subscriptions.manage`، لا `refunds.execute`، لا `vendors.approve` / `couriers.approve`، لا `employees.manage`، لا `categories.manage`، لا تأكيد دفع (`orders.confirm_payment` / `bookings.confirm_payment`)، لا كتابة منتجات:
  - `role-content` «مدير محتوى»: `orders.view, bookings.view, products.view, vendors.view, categories.view, ads.view, ads.manage, badges.view, tickets.view, notifications.view, myorders.view, deliveries.view, addresses.manage, hall-pricing.view, viewing.view`.
  - `role-accountant` «محاسب»: `orders.view, bookings.view, products.view, vendors.view, subscriptions.view, refunds.view, admin.reports, wallet.view, notifications.view, myorders.view, deliveries.view, addresses.manage, hall-pricing.view, viewing.view`.
  - `role-support` «موظف دعم فني»: `tickets.view, tickets.manage, tickets.assign, tasks.manage, ops.view, orders.view, bookings.view, vendors.view, products.view, notifications.view, myorders.view, deliveries.view, addresses.manage, badges.view`.
- **`POST /admin/users/:id/assign-role` (`admin.roles`)** يحلّ المعرّف الآن بالـ UUID **أو** بالاسم؛ قيمة لا تطابق أيًّا منهما تعيد `404 Role not found` نظيفة لا 500 أبدًا؛ ويُخزَّن UUID الدور المحلول في `customRoleId` (فـ `effectivePermissions()` — التي تقرأ بالـ id — تعيد صلاحيات الدور من أول دخول تالٍ، إذ إن الـ JWT يحدد الهوية فقط والدور يُقرأ دائمًا من قاعدة البيانات)؛ والرد يعيد أيضًا `customRoleName`. إلغاء الإسناد بـ `{customRoleId: null}` يصفّي العمود كما كان. `scopeVendorId` غير الموجود يعيد `404 Scope vendor not found`. و`effectivePermissions()` في `rbac.ts` صارت تحتمل صفًا قديمًا يحمل اسم دور بدل UUID (بحث بالاسم عند فشل البحث بالـ id) كدفاع إضافي. **على الواجهة:** لا تغيير في الاستدعاء — نفس الحمولة `{customRoleId: 'role-content'}` التي كانت تفشل تعمل الآن؛ و`GET /admin/roles` يعيد الأدوار الثلاثة بمعرفات UUID لمن يفضّل الإسناد بالمعرف.

**R-31a — اختيار المالك لقسم النشر عند الاعتماد كان يُتجاهل:** كان `VendorApproveDto` و`VendorTermsDto` بلا حقل `categoryId`، فكان `ValidationPipe` (`whitelist: true`) يجرّد اختيار المالك بصمت ويبقى التاجر في القسم الذي طلبه (مطعم في «الملاعب والرياضة»).
- `POST /vendors/:id/approve` (`vendors.approve`) و`PATCH /vendors/:id/terms` (`subscriptions.manage`) و`PATCH /vendors/:id/status` (`vendors.approve`) تقبل الآن اختياريًا `categoryId`؛ قسم غير موجود يعيد `404 Category not found` لا إبقاء صامتًا على القديم؛ ويُسجَّل الانتقال في التدقيق (`vendor.category_changed` مع `fromCategoryId`/`toCategoryId`).
- **الترتيب مهم:** في مسار الاعتماد يُطبَّق القسم **قبل** قلب الحالة، لأن `setVendorStatus` يبني شروط G1 التلقائية من قسم التاجر — فلو طُبّق بعده لبقيت الشروط والباقة مربوطتين بالقسم المطلوب لا المختار. وفي `setVendorTerms` يُطبَّق القسم قبل حلّ الباقة للسبب نفسه؛ وإن انتقل القسم وحده بلا شروط جديدة يُعاد ربط الاشتراك الحالي بباقة القسم الجديد بنفس السعر (انظر R-31b).

**R-31b — الاشتراك كان يُربط بأي باقة بنفس السعر (J2):** كان `setVendorTerms` يبحث `findOne({ priceMonthly: amount })` بلا فلتر قسم، فعندما تتساوى باقتا قسمين في السعر (الموبايلات 350 والصيدليات 350) فازت أيّهما أعادتها قاعدة البيانات أولًا — صيدلية مربوطة بـ «باقة الموبايلات والإلكترونيات»، وتعديل سعر باقة الصيدليات لا يحرّك مبلغها أبدًا.
- **`PeopleService.planForCategoryAmount(categoryId, amount)`** (الحلّال الواحد، يستخدمه `setVendorTerms` الآن): (1) باقة نشطة بنفس السعر و`categoryId` = قسم التاجر؛ (2) أو `features.category` = slug القسم (هكذا يخزّن الـ seed و`tierPlanFor` القسم — عمود `categoryId` فارغ في تلك الصفوف)؛ (3) وإلا تُنشأ باقة مقيّدة بهذا القسم (نفس السعر، `categoryId` + `features.category` معًا) — ولا تُعاد **أبدًا** باقة قسم آخر كاحتياطي، لأن تلك الإعادة هي العيب نفسه.
- **`POST /subscriptions/admin/heal-plan-bindings` (`subscriptions.manage`) — جديد:** يصحح الربوط الخاطئة الموجودة: لكل اشتراك حالٍ (الأحدث لكل تاجر) تُشتق فئة باقته (عبر `categoryId` أو `features.category`) وتُقارن بقسم التاجر؛ والمختلفة — أو بلا فئة أصلًا (صفوف مبالغ مخصصة قديمة مثل «باقة 350 جنيه») — تُعاد إلى باقة قسم التاجر بنفس السعر (تُوجد أو تُنشأ)، ويُعبَّأ `categoryId` للباقات التي تحمل الفئة في `features` فقط. الرد `{checked, corrected, plansBackfilled, corrections: [{vendorId, vendorName, subscriptionId, fromPlanId, fromPlanName, toPlanId, toPlanName, amountMonthly}]}`؛ العملية مكررة بأمان (التشغيل الثاني يصحح 0)؛ وسجل تدقيق واحد `subscription.plan_bindings_healed` يلخّص التشغيل. الاشتراكات القديمة (غير الأحدث) لا تُمس — التاريخ يبقى كما كان.

**تحقق (محلي، قاعدة بيانات جديدة):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ و`test-e2e.py` **885/885** (856 السابقة + 29 جديدة R15، على قاعدة بيانات محلية جديدة، 2026-11-30)؛ واختبار الدخان Jest كما قبل. فحوص R15 الجديدة: إسناد بالاسم (نفس استدعاء D-ROL-3 الفاشل) 200 وتخزين UUID + التفاصيل تحمل الدور + دخول جديد يحمل صلاحيات الدور + المحاسب بصلاحيات مختلفة + الإسناد بالـ UUID + اسم مجهول/قيمة عشوائية 404 لا 500 + الإلغاء يعيد صلاحيات الزبون؛ اعتماد أحادي بقسم مختار + مسار الخطوتين بقسم مختار + قسم مجهول 404؛ صيدلية 350 مربوطة بباقة الصيدليات وموبايلات 350 مربوطة بباقة الموبايلات + تعديل سعر باقة الصيدليات 350→380 يحرّك الصيدلية وحدها ثم يُستعاد + إفساد الربط عمدًا ثم شفاؤه (تصحيح 1، والتشغيل الثاني 0) + الشفاء للمالك فقط (403 للزبون).
### 13.38 الجولة الخامسة عشرة — تقارير المالك: فلتر النشاط بالـ slug ‏(R-16)‏ + تصدير CSV من نفس التجميع ‏(R-22)‏ — 2026-11-30

**السياق:** من الحكم النهائي لاختبار الجولة 14 (RESULTS-LIVE-2026-11-28.md ‏«TEST PHASE — FINAL VERDICT: NO-GO»‏): فلتر النشاط في التقارير كان يعيد صفر صفوف دائمًا (R-16: الواجهة ترسل slug والخادم يقارنه بـ UUID)، وتصدير CSV كان يناقض التقرير الظاهر على الشاشة (R-22: حجوزات 38 مقابل 41 — القاعات مسقَطة — وإيراد كل تاجر 0، والعدادات تشمل الملغاة، و«اليوم» عدد ثالث مختلف). كل البنود أدناه خلفية (backend)؛ الواجهة تقرأها كما هو موثق هنا.

**R-16 — فلتر النشاط يقبل الـ slug (وكذلك الـ UUID):** `GET /admin/reports/bookings-counts?category=` كان يقارن القيمة مباشرة بـ `categoryId` (UUID) في حلقات الحجوزات/الطلبات وفي صفوف الصفر — فلا slug يساوي UUID أبدًا. الآن: القيمة تُحلّ أولًا إلى UUID عبر `AdminService.resolveCategoryId` (في `src/admin/admin.module.ts`) ثم تُقارن الـ UUIDات:
- الـ UUID نفسه (عقد B6 كما كان)؛
- الـ slug القانوني (`sports`، `pharmacies`، `restaurants`، …)؛
- الاسم العربي (`الملاعب والرياضة`)؛
- صيغة المفرد/الجمع (`pharmacy` ←→ `pharmacies`، مع زوج `y` ←→ `ies` — فـ `pharmacy` تصير `pharmacies` لا `pharmacys`)؛
- المفاتيح المحلية للواجهة التي يمررها `localToSlug()` دون تغيير (`food` ← المطاعم، `grocery` ← السوبر ماركت، `gov` ← الحكومية، `classified` ← المبوبة).
- قيمة لا تُحلّ إلى أي قسم تطابق **لا شيء** (صفوف فارغة + إجماليات صفرية) — ولا تتدهور بصمت إلى «بلا فلتر» فتعيد المنصة كلها. (الخلل الأولي في هذا الإصلاح كان يعامل `null` كـ «بلا فلتر» فأعاد كل الصفوف؛ الفحص `R15 R-16 unknown category` يثبّت السلوك الصحيح.)
- الرد يضيف `filters.categoryId` (الـ UUID المحلول أو `null`) بجانب `filters.category` (القيمة كما أُرسلت)؛ باقي الحقول (`total`، `bySection`، `byType`، `ordersTotal`، `rows`، `totals`) بلا تغيير.

**R-22 — تصدير CSV من نفس التجميع الذي تراه الشاشة:** التصدير القديم كان يُبنى في الواجهة من تجميع مختلف (4 أنواع حجوزات فقط — بلا قاعات — وإيراد من «المدفوعات الناجحة» وهي صفر، وطلبات ملغاة محسوبة، و«اليوم» محسوب بطريقة ثالثة). النقطة الجديدة `GET /admin/reports/bookings-counts.csv` (نفس صلاحية `admin.reports`، ونفس مرشحات `category`/`vendorId`/`ownerId`/`from`/`to` — ومنها حلّ الـ slug أعلاه) تسلسل **نفس** `rows` + `totals` التي يعيدها `GET /admin/reports/bookings-counts` لنفس الاستعلام (عبر `AdminService.bookingsCountsCsv` الذي يستدعي `bookingsCounts()` نفسها)، فتتطابق أرقام CSV مع أرقام الشاشة بالبناء — لا بالصدفة:
- كل أنواع الحجوزات محسوبة، ومنها القاعات (صف نشاط «المناسبات والأفراح» بإيراد سعر القاعة)؛
- `الإيرادات (ج.م)` = مجاميع الحجوزات + الطلبات غير الملغاة — إيراد حقيقي لكل تاجر، لا صفر؛
- الحجوزات/الطلبات الملغاة مستثناة في كل مكان (صفوفًا وإجماليات)؛
- كتلة ملخص واحدة في أعلى الملف تحمل **عدد «اليوم» الوحيد**: `حجوزات اليوم` / `طلبات اليوم` / `إيرادات اليوم (ج.م)` من نفس التجميع بمرشح `from=to=اليوم` بتوقيت `Africa/Cairo` (عبر `dayStr()` من `src/common.ts`) — فلا عدد «يوم» ثانٍ ولا ثالث.
- الصيغة: `Content-Type: text/csv; charset=utf-8` + `Content-Disposition: attachment; filename="diarb-negm-report.csv"` + BOM ‏(UTF-8)‏ لفتح العربية في Excel؛ الأعمدة `التاجر، النشاط، الحجوزات، الطلبات، الإيرادات (ج.م)، العمولات (ج.م)، المستردات (ج.م)` مطابقة لجدول التفاصيل على الشاشة، وصف أخير `الإجمالي` = `totals`. خلايا فيها فاصلة/سطر/علامة تنصيص تُهرَّب بقواعد CSV القياسية. **على الواجهة:** زر «تصدير التقرير كملف CSV» ينزّل هذه النقطة بدل بناء CSV محليًا.
- ملاحظة النطاق: نسبة التاريخ للطلبات ما زالت تستخدم `toISOString()` في `bookingsCounts` (عيب R-17 — إسناد عامل آخر في الجولة 15)؛ الـ CSV يرث سلوك JSON حرفيًا، فتطابق CSV مع الشاشة مضمون أيًا كان ذلك السلوك.

**تحقق (محلي، قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **32/32**؛ دخان Jest (`npm run test:e2e`) **40/40**؛ و`test-e2e.py` **887/887** (كانت 856/856 قبل الجولة + **31 فحصًا جديدًا R15** كلها خضراء، منها: الـ slug يساوي الـ UUID لنفس الصفوف/الإجماليات، والمفرد `pharmacy` والاسم العربي والمفتاح المحلي `food` تحلّ إلى نفس الصفوف، والقيمة المجهولة تعيد صفرًا لا المنصة كلها، وطلب/حجز ملغى لا يحرّك الإجماليات، وحجز قاعة (7,000) يُحتسب بإيراده، وصف CSV الإجمالي وكل صف تاجر يساوي JSON لنفس الاستعلام، و«اليوم» في CSV يساوي JSON بمرشح اليوم، والزبون يُمنع من تنزيل CSV ‏(403)‏. (تنبيه تشغيلي: أثناء التحقق استُبدلت آلة VM فاختفت PostgreSQL؛ أُعيد تثبيتها بـ `bash setup.sh`، وعمليات `apt` متزامنة من عاملين شقيقين تطلبت إعادة المحاولة بعد زوال قفل dpkg.)

### 13.39 الجولة الخامسة عشرة — متابعة (B15-2 + B15-6 + BD-NEW-1 + R-26 + BD-V1 + B-R12 + إغلاق ثغرة PATCH-status) — 2026-11-30

سبعة بنود لم يملكها أي عامل في الجولة 15، كلها خلفية (backend)؛ الواجهة تقرأها كما هو موثق هنا. كل فحوصات E2E الجديدة في `test-e2e.py` تحت بادئة `F15`.

**B15-2 — المنح والإلغاء (ADMIN spec P10-2، الخيار (a)):** `POST /admin/users/:id/grant` و`POST /admin/users/:id/revoke` — مالك فقط (صلاحية `admin.users` **و** دور قاعدة البيانات `admin`)، وسجل تدقيق (`user.granted` / `user.grant_revoked`). الجسم `{kind: 'sell'|'deliver', categoryIds?: string[], categoryId?: string}` (المفرد مرادف لعنصر واحد). **ليس نظام صلاحيات موازيًا:** المنح *هو* الاعتماد نفسه، فتتغير الصلاحيات الفعلية فورًا (يُتحقق عبر `GET /auth/permissions`):

- `sell`: لكل قسم — يُعتمد نشاط المستخدم القائم في ذلك القسم، أو يُنشأ له نشاط معتمد (بشروط حقيقية، باسم المستخدم، وهاتفه، مدينة «ديرب نجم») إن لم يكن له نشاط؛ الاعتماد يرقّي الزبون إلى تاجر. قسم مجهول ← 404؛ بلا أقسام ← 400 «اختر قسم النشر أولًا»؛ منح المالك نفسه ← 400. المنح مكررًا آمن (idempotent) — لا ينشئ نشاطًا ثانيًا.
- `deliver`: يُعتمد سجل المندوب للمستخدم، أو يُنشأ له سجل (`vehicleType` فارغ يُضبط لاحقًا من ملف المندوب، و`gpsAcknowledged: true` لأن المنح نفسه يُثبت قاعدة «الموقع يعمل طوال الوقت») ثم يُعتمد؛ الاعتماد يرقّي الزبون إلى مندوب.
- الإلغاء يعلّق النشاط/النشاطات أو سجل المندوب، ويُرجع الدور إلى `customer` حين لا يبقى اعتماد؛ بلا أقسام يلغي الكل. الدور `custom-role` (موظف) لا يُمسّ أبدًا.
- مثال: `POST /admin/users/{id}/grant {"kind":"sell","categoryIds":["<restaurants-uuid>"]}` → `{userId, kind:"sell", categoryIds:[...], vendorIds:["<vendor-uuid>"], role:"vendor"}` — وبعدها `GET /auth/permissions` لذلك المستخدم يحوي `products.create`.

**B15-6 — كتابة الأدوار:** `POST /admin/roles` و`PATCH /admin/roles/:id` و`DELETE /admin/roles/:id` — مالك فقط (دور قاعدة البيانات)، وسجل تدقيق (`role.created` / `role.updated` / `role.deleted`). الصلاحيات تُقبل **بأيٍّ من الشكلين**: مصفوفة أكواد (`["orders.view","orders.create"]`) **أو** خريطة محرر الواجهة `{domain:{r,w,a,d,m}}`، والتحويل (في `src/role-permissions.ts`، بلا اعتماديات حتى تستطيع وحدة Jest استيراده): `r` ← `<domain>.view`، `w` ← `<domain>.create` + `<domain>.update`، `a` ← `<domain>.approve`، `d` ← `<domain>.delete`، `m` ← `<domain>.manage`؛ ومفتاح مجال هو نفسه كود كامل بلا لاحقة (مثل `admin.users`، `tickets.assign`) يُترجم تكتكة `r` إلى ذلك الكود حرفيًا وتُتجاهل تكتكاته الأخرى. كود فارغ ← 400 (لا يُسقط بصمت). **الأدوار حية لا لقطة:** التعيين يقرأ صف الدور عند كل طلب (`effectivePermissions`)، فتعديل الدور ينتقل فورًا إلى كل من يحمله. اسم مكرر ← 409 (لا 500)؛ دور مجهول ← 404؛ حذف دور مُسنَد لأي مستخدم ← 409 مع رسالة تفيد بإلغاء الإسناد أولًا عبر `POST /admin/users/:id/assign-role {customRoleId: null}`؛ اسم فارغ ← 400. كل قائمة/رد دور يحمل `permissionsMap` (عرض للتحويل) بجانب مصفوفة `permissions` (الحقيقة التي يفرضها الحارس). مثال: `POST /admin/roles {"name":"مشرف طلبات","permissions":{"orders":{"r":1,"w":1,"a":0,"d":0}}}` → `{id, name:"مشرف طلبات", permissions:["orders.view","orders.create","orders.update"], permissionsMap:{orders:{r:1,w:1,a:0,d:0}}}`.

**BD-NEW-1 — طلبات الخدمات (DELIVERY spec §4):** وحدة جديدة `src/service-requests/`، الكيان `ServiceRequest` (أعمدة اللحظات `timestamptz` ككل المشروع):

- `POST /service-requests` — `{type, area, date: "YYYY-MM-DD" (يوم بتوقيت القاهرة), timeHour: 0–23, description?}`؛ النوع واحد من عشرة أنواع الواجهة (`سباكة، كهرباء، نجارة، دهانات، تكييف، صيانة أجهزة، تنظيف، مكافحة حشرات، نقل أثاث، حدائق`) — نوع مجهول أو `timeHour` خارج النطاق ← 400؛ بلا توكن ← 401. الرد يحمل `no` (`SR-…`) و`customerName` و`offers`.
- العروض تُطابَق **بنوع الخدمة (R-29)** لا باسم التاجر: منتجات بيع الخدمات المُسعَّرة (`kind='service'`) لتجار معتمدين في قسم الخدمات المنزلية يكون اسمها أو وصفها حاويًا نص النوع، الأرخص أولًا؛ الشكل `{name, price, vendorId, vendorName, productId}`. بذرة الجولة 8 توفرها بالفعل (مثلًا «أبو يوسف — كهرباء وصيانة» 220 و«م. سامح — كهربائي معتمد» 180 لطلب كهرباء) — فلا بذرة إضافية.
- `GET /service-requests/mine` — طلبات المتصل (الأحدث أولًا، فلا تبقى في `localStorage` وحدها)؛ `GET /service-requests` — مالك فقط، الافتراضي `?status=open` (قائمة عمل) و`?status=all` للكل؛ `GET /service-requests/vendor` — فقط طلبات الأنواع التي يقدّمها تاجر معتمد للمتصل، والمالك يرى الكل.
- `PATCH /service-requests/:id` — `{status, bookingId?}`؛ الانتقالات: `open` ← `accepted`/`assigned`/`confirmed`/`cancelled`، `accepted` ← `assigned`/`confirmed`/`done`/`cancelled`، `assigned` ← `confirmed`/`done`/`cancelled`، `confirmed` ← `done`/`cancelled`، و`done`/`cancelled` نهائيتان؛ انتقال غير قانوني ← 400؛ المالك يحرّك أي انتقال قانوني؛ الزبون يلغي أو يؤكد طلبه هو فقط (التأكيد يخزّن `bookingId` العرض المختار)؛ التاجر المطابق يقبل/يُسند فقط، وإلا ← 403. (طلبات انضمام المندوبين تبقى على `POST /couriers/join-request` القائم — B15-2 يمنحها بالاعتماد.)
- مثال: `POST /service-requests {"type":"كهرباء","area":"ديرب نجم","date":"2027-01-19","timeHour":14,"description":"عطل كهرباء"}` → `{id, no:"SR-…", status:"open", offers:[{name:"م. سامح — كهربائي معتمد", price:180, vendorName:"…"}, …]}`.

**R-26 — عمود `Product.sizes`:** `sizes?: string[] | null` (jsonb) في `Product`؛ يُعاد تلقائيًا في كل قراءة منتج؛ يُضبط في الإنشاء/التحديث (مالك/تاجر) عبر `ProductDto.sizes` — مصفوفة أو نص مفصول بفواصل («XL، XXL» تُطبَّع إلى `["XL","XXL"]`، تُشذَّب وتُفرَّغ المكررات والفراغات)؛ فارغ/معدوم ← `null`؛ في التحديث يُستبدل فقط حين يأتي المفتاح (حذفه يترك المخزَّن). البذرة: فستان سهرة `["38","40","42","44","46"]` وعباية خليجية `["52","54","56","58","60"]`. مثال: `PATCH /products/{id} {"sizes":["XL","XXL"]}` → `{…, sizes:["XL","XXL"]}`.

**BD-V1 — المعاينات المحجوزة (DOCTORS-HALLS spec §3):** `GET /vendors/:vendorId/viewing-booked?date=YYYY-MM-DD` — عام (بلا توكن)، يرد `{vendorId, vendorName, date, bookedStartTimes: ["HH:MM", …]}` — أوقات بداية طلبات المعاينة لذلك التاجر+اليوم بحالة `pending` أو `confirmed` (نفس قاعدة حارس الـ 409 في الإنشاء)؛ الملغى/المرفوض يحرّر الخانة. تاجر مجهول أو معرّف غير UUID ← 404 (لا 500)؛ بلا تاريخ أو بتاريخ غير صالح ← 400. مثال: `GET /vendors/{hall}/viewing-booked?date=2027-01-14` → `{bookedStartTimes:["12:00"]}` بعد حجز تلك الخانة، و`[]` ليوم حر.

**B-R12 — الرسم على طلب الربط فقط:** في مجموعة توصيل (`deliveryGroupId`) يُخزَّن رسم التوصيل على **الطلب الأول (anchor)** وحده؛ المنضم لاحقًا يُخزَّن صفرًا في الحقلين معًا (`deliveryFee` و`cashOnDeliveryFee`) حين يكون كل التجار قريبين (إحداثيات أو نفس المنطقة) — فإن كانوا بعيدين يبقى رسم كل رجل كما كان. التثبيت ثلاثي: عند الإنشاء، وعند الانضمام إلى مهمة قائمة (كان يصفّر `cashOnDeliveryFee` وحده)، وعند إلغاء طلب يحمل الرسم **قبل** وجود مهمة — ينتقل الرسم كاملًا إلى أبكر أخٍ متبقٍ غير ملغى (حين توجد مهمة كانت `detachFromGroupDelivery` تنقله أصلًا). التحويل بعيدًا عند التأكيد ما زال يُسعَّر رجلًا برجل عبر `repriceGroupLegs`. مثال: مجموعة قريبة مطعم+صيدلية — الطلب 1 `deliveryFee: 15`، الطلب 2 `deliveryFee: 0`، ومجموع المخزَّن 15 لا 30؛ بعد إلغاء الطلب 1 يصبح الطلب 2 `deliveryFee: 15`.

**إغلاق ثغرة PATCH-status (من عامل المدفوعات):** `PATCH /orders/:id/status` كان يقلب طلبًا غير مدفوع إلى `confirmed` مباشرة متجاوزًا بوابة الإيصال R-30. الآن: `confirmed` حين `paymentStatus` هو `awaiting_payment_confirmation` أو `receipt_submitted` ← 400 «لا يمكن تأكيد الطلب قبل تأكيد استلام الدفع — أرسل الإيصال أولًا»، **إلا** المالك (دور قاعدة البيانات، لا ادعاء JWT) مع `force: true` صريحًا — فيمضي ويسجَّل `order.confirmed_forced` في التدقيق، ويبقى `paymentStatus` كما هو. قوة تاجر تُتجاهل. طلبات الدفع عند الاستلام (`pending_cod`) والمدفوعة أصلًا لا تتأثر (تأكيد COD يبقى قانونيًا، و`preparing` ← `with_courier` ← `delivered` تعمل كما قبل). مثال: `PATCH /orders/{id}/status {"status":"confirmed"}` كتاجر على طلب غير مدفوع ← 400 ويبقى `awaiting_payment_confirmation`؛ وكمالك مع `{"status":"confirmed","force":true}` ← 200.

**تحقق (محلي، قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ وحدة Jest **40/40** (33 أساس + 7 جديدة لتحويل خريطة الصلاحيات)؛ دخان Jest (`npm run test:e2e`) **45/45**؛ و`test-e2e.py` **1114/1114** (1024 أساس + **90 فحصًا جديدًا F15** كلها خضراء، منها: المنح يغيّر الصلاحيات الفعلية قبل/بعد والإلغاء يعيدها، والدور المُعدَّل ينتقل إلى حامله وحذف دور مُسنَد ← 409، وعروض طلب الكهرباء كهرباء فقط (2) وعروض التنظيف تنظيف فقط (2)، وانتقالات الحالات غير القانونية ← 400، ومقاسات العباية 52–60 من البذرة وتحديث المقاسات من نص بفاصلة عربية، وقائمة المعاينات المحجوزة تظهر 12:00 وتفرغ بعد الإلغاء، ومجموعة قريبة تخزّن الرسم 15 مرة واحدة وينتقل إلى التالي عند إلغاء الربط، وقلب تاجر لطلب غير مدفوع إلى `confirmed` ← 400 بينما قوة المالك تمرّ، وطلب مدفوع يكمل `preparing` ← `with_courier` ← `delivered`، وتأكيد COD بلا إيصال كما قبل. سكربت التحقق `~/workspace/diarb-negm-test/r15-followup-verify.sh` (السجلات `/tmp/r15-followup-jest-unit.log` و`/tmp/r15-followup-jest.log` و`/tmp/r15-followup-e2e.log`). ملاحظة: فحص R14 واحد قديم («cash fee 15 each» عند الإنشاء) حُدِّث إلى العقد الجديد B-R12 (الربط 15 والمنضم 0) لأن البند 6 يلغي صراحةً السلوك القديم؛ وفحص F15 واحد صُحّح («orders.create» صلاحية زبون أساسية، والمميِّز بعد إلغاء الإسناد هو `orders.update`)؛ و`normalizeSizes` صارت تقسم أيضًا على الفاصلة العربية (،).

### 13.40 الجولة السادسة عشرة — أرقام الإيصالات فريدة عالميًا (F3) + قراءة الإيصال (W-DOC) — 2026-11-30

**السبب:** أثبتت إعادة اختبار الجولة 15 (W-PAY، `r15-retest-pay.md`، F3) أن رقم الإيصال `R15BU-RCPT-7103` قُبل لحجزين مختلفين (`BK-MX2TT1DD-XIK0` و`BK-MX2TW4BS-OJLC`) — كان الفحص الوحيد «إيصال معلّق واحد لكل سجل»، فلا شيء يمنع الرقم نفسه على سجل آخر. وأثبتت W-DOC أن العميل لا يرى رقم إيصال معلّق في صف «طلباتي» ولا في السجل الزمني (يظهر فقط بعد تأكيد التاجر)، وأن المالك لا يرى الأرقام في أي تبويب واجهة (API فقط).

**القاعدة الجديدة — رقم إيصال واحد = دفعة واحدة (في `src/commerce/commerce.module.ts`):**
- `POST /orders/:id/receipt` و`POST /bookings/:id/receipt` و`POST /bookings/:id/mark-paid` (المسار القديم الذي يسجّل رقم الإيصال) ترفض الآن رقمًا سبق تقديمه لسجل آخر — طلب أو حجز — وهو ما زال حيًا (`status` في جدول `payment_receipts` هو `pending` أو `confirmed`)، بـ **409 `{error: "DUPLICATE_RECEIPT_NUMBER", message: "Receipt number … was already submitted for another order/booking — each transfer receipt number can be used only once"}`**. الرقم المرفوض (`rejected`) لا يحجب — فقد ثبت أنه ليس دفعة، فيستطيع سجله الصحيح إثباته بإرسال جديد.
- **إعادة الإرسال لنفس السجل + نفس الرقم وهو معلّق = نجاح مكرر آمن (idempotent):** يعيد الإيصال المعلق نفسه (200/201، بلا صف إيصال ثانٍ وبلا إشعار ثانٍ) — فالعميل الذي يعيد فتح شاشة الدفع أو ينقر مرتين لا يُرفض. أما رقم **مختلف** على نفس السجل وهو معلّق فيبقى **409** كما كان (قاعدة R14، بلا تغيير).
- **بلا قيد فريد في قاعدة البيانات (مقصود):** قاعدة البيانات الحية ما زالت تحمل زوج R15 المكرر نفسه (`R15BU-RCPT-7103` معلّق مرتين)، و`synchronize` في TypeORM سيفشل في بناء قيد فريد فوقه — خطر إقلاع عند النشر. الإنفاذ الآن على مستوى الخدمة؛ وبعد تنظيف الزوج الحي يُضاف قيد فريد جزئي `ON payment_receipts(receiptNumber) WHERE status IN ('pending','confirmed')` كحاجز أخير ضد السباق المتزامن. الفحص المحلي قبل الإصلاح: قاعدة الاختبار المحلية بلا أي إيصالات سابقة (0 صفوف في `payment_receipts`، و0 أرقام على الطلبات/الحجوزات) — لا مكررات سابقة هناك.
- **قراءة الإيصال (W-DOC) — بلا تغيير في الكود:** التحقق أثبت أن الـ API كان يعيد الحقول أصلًا — `GET /orders/mine` و`GET /bookings/mine` (عبر `presentOrder`/`presentBooking` اللذين ينشران الصف كاملًا) و`GET /my-orders` (حقول صريحة) تحمل `receiptNumber` + `receiptMethod` + `receiptStatus` (+ `receiptAmount`) لكل من الطلب والحجز، معلّقًا كان أو مؤكدًا؛ و`GET /payments/mine` يحملها للمدفوعات المؤكدة (وهي قائمة المدفوعات فقط، فالمعلّق لا يظهر فيها بالتعريف — اقرأ المعلّق من `/orders/mine` أو `/bookings/mine` أو `/my-orders`). فجوة W-DOC الظاهرة للعميل هي إذن **عرض واجهة** (الحقول تصل ولا تُعرض)، لا عقد API — على الواجهة: اعرض `receiptNumber` + `receiptStatus` في صف «طلباتي» والسجل الزمني حالما يكون `receiptStatus == 'pending'`.
- **ما لم يتغير:** فحص المبلغ الدقيق والطريقة المطابقة قبل فحص التكرار؛ تأكيد/رفض الإيصال كما كان؛ رقم إيصال على طلب ملغى يبقى محجوزًا (إلغاء الطلب لا يحرّر رقمه — التحويل نفسه قد يكون تم، والرفض/الحذف هو ما يحرّره).

**تحقق (محلي، قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **40/40**؛ دخان Jest (`npm run test:e2e`) **45/45**؛ و`test-e2e.py` **1131/1131** (1114 الأساس + **17 فحصًا جديدًا R16** كلها خضراء، صفر فاشل): مكرر عبر حجزين → 409 `DUPLICATE_RECEIPT_NUMBER`، ومكرر عبر طلب+حجز → 409، و`mark-paid` برقم سجل آخر → 409، وإعادة إرسال نفس الرقم لنفس السجل وهو معلّق → نجاح مكرر بلا صف ثانٍ، ورقم مختلف على نفس السجل وهو معلّق → 409 (قاعدة R14)، ورقم إيصال مؤكد ما زال 409 لسجل آخر، وقراءة الرقم+الحالة المعلّقة في `/orders/mine` و`/bookings/mine` و`/my-orders`، والمؤكدة في `/payments/mine`. سكربت التحقق `~/workspace/diarb-negm-test/r14-b6-verify.sh` (مكيَّف لمسار worktree المعزول؛ السجلات `/tmp/r16rcpt-jest-unit.log` و`/tmp/r16rcpt-jest.log` و`/tmp/r16rcpt-e2e.log`).
### 13.41 الجولة السادسة عشرة — رسوم التوصيل: قاعدة القرب موحَّدة بين الخادم والواجهة (R-12 — المخزَّن يساوي المعروض) — 2026-11-30

**العيب:** زوج مطعم الشيف («وسط البلد») + سوبر ماركت الخير («وسط البلد — شارع النصر»): الواجهة تعرض «مشوار واحد» ورسم 15 وإجمالي 182، بينما الخادم كان يخزّن 15+15=30 على الطلبين اللذين يشاركان `deliveryGroupId` واحدًا (العرض `singleTrip=false`، الرجلان 15+15). السبب عدم تطابق قاعدة القرب لا التخزين: قاعدة الخادم (مسافة < 1 كم، وإلا مساواة نص المنطقة حرفيًا) كانت تعدّ الزوج بعيدًا، وقاعدة مناطق الواجهة تعدّه قريبًا. تثبيت B-R12 (الرسم على طلب الربط وحده) كان يعمل حين يقول الخادم نفسه `singleTrip=true` (زوج مطعم+صيدلية: الربط 15 + المنضم 0).

**القاعدة الموحَّدة (`src/delivery-math.ts` — الخادم مصدر الحقيقة للمال):** `merchantsAreNear` — الإحداثيات تفوز حين يملكها التاجران معًا (مسافة هافرساين < 1 كم، والحدّ مختبَر وحدويًا)؛ وإلا يُحكم باسم المنطقة المسجلة **كما تحكم الواجهة**: الاسم يُسقَط على منطقة توصيل بمطابقة كلمة مفتاحية جزئية (`AREA_ZONE_KEYWORDS`، منسوخة حرفيًا من `MAP_ZONE_KEYWORDS` في الواجهة — `z-city: وسط البلد، ديرب نجم، شارع النصر، شارع الجمهورية`؛ `z-near: صفط زريق`؛ `z-far: بهنيا، المناحريت، طحا المرج، العصايد`؛ `z-hamlet: عزبة، عزبه`)، والتاجران في المنطقة نفسها قريبان. وإن لم يطابق الاسم أي منطقة، يُقارَن الاسم الأساسي المطبَّع (`normalizeArea`: الجزء قبل لاحقة « — …» / « - …» / «، …»، مثلًا «وسط البلد — شارع النصر» ← «وسط البلد»)؛ بلا إحداثيات ولا منطقة = بعيد أبدًا. بهذا يتفق الخادم مع الواجهة على كل زوج تطابق كلماتُه المفتاحية منطقتين، وعلى الزوج المُبلَّغ عنه تحديدًا. **تنبيه للواجهة:** الواجهة اليوم تستدعي `POST /delivery-fees/quote` عند إتمام الشراء، لا `POST /delivery-fees/calculate` — والاثنان يشتركان في `quoteDeliveryFees` نفسه، فالإصلاح يصل إلى كليهما؛ والعقد أن الواجهة تعرض ردّ الخادم، لا حسابها المحلي للمناطق، حين يصلها.

**التخزين يساوي العرض من الإنشاء (`src/commerce/commerce.module.ts`):** `createOrder` كان يصحّح رسم الربط البعيد عند التأكيد فقط (`repriceGroupLegs` في `createDeliveryForOrder`)، فالربط البعيد الذي أُنشئ أولًا خزّن رسم منطقة العميل لا رسمه هو (مثلًا ربط بهنيا أُنشئ أولًا لعميل في المدينة خزّن 15 بدل 35 — المخزَّن 15+15 مقابل عرض 50). الآن يستدعي `createOrder` نفسه `repriceGroupLegs` بعد الإنشاء حين ينضم الطلب إلى مجموعة قائمة: المجموعة القريبة تُعيد مبكرًا (الربط 15 + المنضم 0)، والمجموعة البعيدة تُصحَّح كل أرجلها إلى رسوم مناطقها فورًا — فمجموع المخزَّن يساوي `totalFee` في العرض في كلتا الحالتين، قبل أي تأكيد. إلغاء الربط ما زال ينقل الرسم كاملًا إلى أبكر أخٍ متبقٍ (B-R12).

**أمثلة:** `POST /delivery-fees/quote {"vendorIds":[<الشيف>,<الخير>],"place":"ديرب نجم"}` → `{singleTrip:true, courierCount:1, totalFee:15}`؛ والطلبان في المجموعة يخزّنان `deliveryFee: 15` و`0` (و`cashOnDeliveryFee` مثلهما). زوج بعيد (بهنيا + وسط البلد) → `{singleTrip:false, totalFee:50}` والطلبان يخزّنان `35` و`15` حتى حين أُنشئ البعيد أولًا.

**تحقق (محلي، قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **47/47** (40 الأساس + 7 جديدة لقاعدة القرب الموحَّدة)؛ دخان Jest (`npm run test:e2e`) **45/45**؛ و`test-e2e.py` **1121/1121** (1114 الأساس + **7 فحوصات جديدة F16** كلها خضراء، منها: عرض الزوج القريب `singleTrip=true` بإجمالي 15 على `/quote` وعلى `/calculate`، والطلبان يخزّنان 15+0 ومجموعهما على إعادة القراءة يساوي إجمالي العرض، والزوج البعيد بإجمالي 50 والربط البعيد أُعيد تسعيره إلى 35 عند الإنشاء).
### 13.42 الجولة السادسة عشرة — التسمية والإشعارات (R-33: صف مهمة المندوب + إشعارات الانضمام والمالك) — 2026-11-30

من إعادة اختبار الجولة 15 (RE-TEST ROUND 15): صف مهمة المندوب بلا اسم عميل، وإشعارات انضمام المندوب بلا اسم مقدّم، وطلبٌ + 3 حجوزات لم تُنشئ أي إشعار مالك. كل البنود أدناه خلفية؛ الواجهة تقرأها كما هو موثق هنا.

**1 — `GET /deliveries/pool` (وكل قوائم التوصيل) تحمل اسم العميل:** كان `enrichDelivery` في `commerce.module.ts` لا يحمّل مستخدم الطلب أبدًا، فلم يكن في الحمولة أي حقل عميل وكان صف المهمة يعرض البديل العام «صاحب الطلب». الآن كل توصيلة تحمل `customerName` (الاسم الكامل لمستخدم الطلب) + `customerId` (مطابق لـ `order.userId`). ينطبق على كل القوائم التي تمرّ بـ `enrichDelivery`: `GET /deliveries/pool` (مندوب/مالك)، و`GET /deliveries/mine` (مهام المندوب نفسه)، و`GET /deliveries/vendor` (قائمة التاجر/المالك). بلا تغيير في باقي الحقول. **على الواجهة:** اعرض `customerName` مباشرةً في صف المهمة؛ لا حاجة لبحث المرآة.

**2 — إشعار انضمام المندوب يسمّي مقدّم الطلب:** كان إشعار `POST /couriers/register` و`POST /couriers/join-request` يحمل `data` = `{courierId, actionKind}` فقط والجسم بلا اسم، فكان الجرس يعرض التسمية العامة «مسؤول توصيل» كأنها الشخص. الآن (نمط B-03): الجسم «طلب انضمام مسؤول توصيل جديد من «الاسم» — راجع طلبه وفعّل حسابه»، و`data` = `{courierId, actionKind: 'courier_approval', customerId, customerName, userId}` — الاسم الكامل لمقدّم الطلب ومعرّفه. **على الواجهة:** اعرض `customerName` من `data` كسطر الشخص في الجرس.

**3 — المالك يُشعَر بالطلب/الحجز/الإيصال/التوصيل (كان صفرًا):** مسح خطافات الإشعارات أظهر: إنشاء الطلب كان يُشعر صاحب النشاط فقط؛ إنشاء الحجز (مورد أو خدمة) لم يُشعر أحدًا أبدًا؛ تقديم إيصال الدفع (طلب/حجز) وإعلان الدفع عبر `mark-paid` كان يُشعر صاحب النشاط فقط؛ إنشاء مهمة التوصيل لم يُشعر أحدًا. الآن كل حدث يُشعر **كل الأدمن النشطين** أيضًا (نفس الإشعار المسمّى — الاسم في الجسم وفي `data`، نمط B-03)، دون تكرار لمن هو صاحب نشاط ومالك في آنٍ واحد:
- `POST /orders` → إشعار `order` للمالك: «طلب جديد من «الاسم» DN-… بقيمة … جنيه — النشاط: «…»» مع `orderId`/`customerId`/`customerName`/`merchantName`/`vendorId`.
- `POST /bookings` و`POST /bookings/service` → إشعار `booking` لصاحب النشاط **وللمالك** (جديد كليًا): «حجز جديد من «الاسم» BK-… — المورد بتاريخ … الساعة … بقيمة … جنيه» مع `bookingId`/`customerId`/`customerName`/`merchantName`/`vendorId`.
- `POST /orders/:id/receipt` و`POST /bookings/:id/receipt` و`POST /bookings/:id/mark-paid` → إشعار `payment` «إيصال دفع جديد» للمالك مع `receiptNumber` و`amount` في `data` إضافةً إلى حقول العميل والنشاط.
- إنشاء مهمة توصيل جديدة (عند تأكيد الدفع — الانضمام لمهمة قائمة لا يُشعر) → إشعار `delivery` «مهمة توصيل جديدة» للمالك مع `deliveryId`/`orderId`/`customerId`/`customerName`/`merchantName`/`vendorId`.
- إنشاء الإعلان كان يُشعر المالك أصلًا (§13.36 B-03) — بلا تغيير؛ وإشعارات الاسترداد كانت تحمل `customerName` في `data` أصلًا — بلا تغيير (فُحص عدم التراجع في الـ E2E).

**تحقق (محلي، قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **40/40**؛ دخان Jest (`npm run test:e2e`) **45/45**؛ و`test-e2e.py` **1133/1133** (1114 الأساس على `r16-merge` + **19 فحصًا جديدًا R16** كلها خضراء، منها: مهمة الحوض تحمل `customerName`/`customerId` المطابقين لعميل الطلب، وقائمة التاجر تحمل الاسم نفسه، وإشعار المالك للطلب والحجز والإيصال والمهمة يحمل اسم العميل في الجسم وفي `data`، وإشعارا انضمام المندوب (تسجيل + طلب انضمام) يحملان الاسم ومعرّف المستخدم، وإشعار الاسترداد ما زال يحمل `customerName`).
### 13.43 الجولة السادسة عشرة — بذرة الأقسام الافتراضية (D-ROL-6) + وصف نشاط الإعلانات المدمج (R-18 seed) + تشديد إيقاف الحساب (grants suspend) — 2026-11-30

**D-ROL-6 — بذرة الأقسام الافتراضية:** كانت البذرة الطازجة تزرع **صفر** أقسام شركة، فكان زر «حفظ سجل الموظف» معطَّلًا (القائمة فارغة و`saveEmployeeForm` يشترط قسمًا) ولا يستطيع المالك إنشاء أي موظف قبل أن ينشئ قسمًا يدويًا (أعاد اختبار الجولة 15 إثباته على بذرة طازجة، E6). الآن `seedDefaultDepartments(ds)` في `src/seed.ts` تزرع الأقسام الثلاثة التي أنشأها عامل إعادة الاختبار يدويًا — «المحتوى»، «المحاسبة»، «الدعم» — **فقط حين يكون جدول `departments` فارغًا تمامًا** (لا تكرار عند إعادة الإقلاع أبدًا، ولا إضافة إلى جدول يديره المالك أصلًا ولو نقص فيه اسم من الثلاثة). تُستدعى في نهاية `seed()` (قاعدة جديدة) وفي إقلاع `main.ts` مباشرة بعد البذرة (قاعدة زُرعت قبل هذه الجولة تحصل عليها في إقلاعها التالي) — نفس نمط إصلاحات البذرة/الشفاء القائمة، والفشل فيها لا يوقف الإقلاع أبدًا. نقاط النهاية نفسها بلا تغيير (`GET /admin/departments` تعيد الثلاثة؛ `POST /admin/departments` للإضافة اليدوية كما كان).

**R-18 seed — وصف نشاط الإعلانات المدمج:** كان وصف التاجر المدمج «الإعلانات المبوبة» ما زال يحمل صياغة الاسم القديم («الإعلانات المبوبة لأهالي ديرب نجم…»). الآن ثابت واحد مشترك `MERGED_ADS_DESCRIPTION` = «الإعلانات المبوبة في ديرب نجم: بيع وشراء الأثاث والأجهزة المستعملة، إعلانات محلية، خدمات، مفقودات، ومنتجات منزلية.» تستخدمه الأماكن الثلاثة (صف البذرة `b-cls1`، ومسارا الإنشاء وإعادة التسمية في `healMergedAdsActivity`) فلا تنحرف أبدًا. الثابت `LEGACY_ADS_ACTIVITY_NAMES` وتعليقات الدمج بقيت كما هي — ليست بيانات بذرة بل مطابِق الشفاء الذي يدمج الصفوف القديمة. وصفا البذرة الآخران الحاملان «أهالي» لم يوجدا أصلًا: البحث الكامل في البذرة (`seed.ts` + `round8-seed-data.ts`) عن «إعلانات أهالي ديرب» / «سوق أهالي ديرب» / «سوق ديرب المستعمل» لا يعيد أي لفظة بيانات أخرى. ملاحظتان خارج نطاق البذرة (لم تُمسّا): حقل `mergedFrom` في ردّ `GET /ads/unified` ما زال يعيد الاسميْن القديمين كبيانات مصدر تاريخية، وتذييل الواجهة واحتياطي `CATS` نصا واجهة أمامية.

**Grants suspend — النقطة موجودة وكانت بلا حراسة (R15 re-test N49):** وُجدت `PATCH /admin/users/:id/status` أصلًا (من الجولة 3) لكنها كانت تمريرًا بلا تحقق: تقبل **أي** سلسلة حالة (مثل `'banned'`) في العمود مباشرة، وتسمح للمالك بإيقاف نفسه (فيُقفل خارج حسابه — الدخول يرفض كل غير `active`)، وتعتمد على حارس الصلاحيات وحده للمالكية. والواجهة لم تكن تناديها أصلًا: `ownerToggleCustomer` (التصدير v91، سطر 11779) يقلب مرآة `S.customers` المحلية التي تحمل المالك وحده في جلسة طازجة، فيفشل إيقاف أي مستخدم خادمي («تعذّر العثور على هذا الحساب»). التشديد (في `AdminService.setUserStatus`، بلا تغيير في مسار النقطة):
- مالك فقط — فحص دور قاعدة البيانات `assertOwner` (نفس نمط المنح/الإلغاء)؛
- الجسم `{status: 'suspended' | 'active'}` حصرًا — أي قيمة أخرى ← **400**؛
- **403** لاستهداف حساب المالك (`role === 'admin'`) أو الحساب الموقَّع دخوله نفسه (نفس رسائل `deleteUser`)؛ مستخدم مجهول ← **404**؛
- مسجَّلة في التدقيق (`user.suspended` / `user.active` مع `resourceName` = الاسم الكامل و`details: {from, to}`)؛ والرد `{id, fullName, phone, status, previousStatus}`.
- أثر الإيقاف: الدخول مرفوض أصلًا من `auth` («Account is suspended» ← 401)؛ وإعادة التفعيل تعيده فورًا.

**العقد الكامل للواجهة — `PATCH /admin/users/:id/status`:**
- الطلب: `PATCH /admin/users/{userId}/status` + توكن المالك، الجسم `{status: "suspended"}` أو `{status: "active"}`.
- النجاح (200): `{id, fullName, phone, status: "suspended" | "active", previousStatus}`.
- الأخطاء: بلا توكن ← 401؛ غير مالك ← 403؛ استهداف المالك/النفس ← 403؛ قيمة حالة أخرى ← 400؛ مستخدم مجهول ← 404.
- **على الواجهة:** `ownerToggleCustomer` يجب أن ينادي هذه النقطة بدل قلب المرآة المحلية (ويبحث المستخدم في `W4.users` لا في `S.customers`)، ويعيد قراءة `GET /admin/users` بعد النجاح؛ رسالة «تعذّر العثور على هذا الحساب» لا تظهر بعدها لمستخدم يعرضه التبويب نفسه.

**تحقق (قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **47/47**؛ دخان Jest (`npm run test:e2e`) **45/45**؛ و`test-e2e.py` **1171/1171** (1114 الأساس + **57 فحصًا جديدًا R16** كلها خضراء، منها **14 فحصًا B16-D**: البذرة الطازجة تحمل الأقسام الثلاثة، وإنشاء موظف بقسم مزروع دون إنشاء يدوي، ووصف نشاط الإعلانات المدمج بلا اسم قديم، والمالك يوقف مستخدمًا خادميًا فقط (تنقلب الحالة + الدخول 401 + قيد تدقيق `user.suspended`)، و403 للمالك/النفس وللزبون، و400 لقيمة مجهولة، و404 لمستخدم مجهول، وإعادة التفعيل تعيد الدخول). شُغِّلت المجموعة كاملة مرتين على قاعدة جديدة: مرة على شجرة العمل المشتركة (مع عمل R16 الشقيق الجاري فيها) ومرة على شجرة هذا الفرع وحده — والأرقام أعلاه من تشغيل الفرع.

### 13.44 الجولة السابعة عشرة — حذف المالك للمستخدمين والباقات (user-delete + plan-delete) — 2026-11-30

**السبب:** إعادة فحص الجولة 16 الحيّة وجدت لوحة المالك بلا أي طريقة لحذف مستخدم أو باقة: الصف الشارد «باقة الملاعب والرياضة — 601 ج.م» (أنشأه اختبار إعادة الفحص نفسه بتحرير 600←601 ثم إعادتها) وحسابات الاختبار r14-r1-417887@recheck.test (3 طلبات ملغاة) وr16-cust1@recheck.test وr16-courier1@recheck.test (موقوفان) لا يمكن إزالتها. قاعدة أحمد الدائمة: المالك يستطيع حذف أو تعديل أي شيء من لوحته.

**ما كان موجودًا وما كان ناقصًا:** `DELETE /admin/users/:id` كان موجودًا (الجولة 3، F6) مع `AdminService.deleteUser`، لكن بثلاث ثغرات: (1) بلا `assertOwner` — يعتمد على حارس الصلاحيات وحده، فأي دور مخصَّص يحمل `admin.users` كان يستطيع الحذف (نفس ثغرة `setUserStatus` التي شُدِّدت في الجولة 16)؛ (2) يحذف نشاطًا تجاريًا مع طلبات حيّة لزبائن آخرين بصمت — يدمّر بيانات أناس آخرين؛ (3) التسلسل يفتقد صفوفًا تحمل `userId`/`vendorId` (دفتر المحفظة، طلبات الاسترداد، إيصالات الدفع، طلبات المعاينة/الخدمة، وظائف النشاط + طلباتها، مدفوعات الإعلانات، أسعار القاعات، ساعات المعاينة، حجوزات الخدمة بلا مورد). و`DELETE /subscriptions/plans/:id` لم يكن موجودًا أصلًا (المسار `GET/POST/PATCH /subscriptions/plans` موجود؛ الواجهة تناديه).

**`DELETE /admin/users/:id` — العقد:**
- مالك فقط — `assertOwner` (دور قاعدة البيانات) أولًا؛ مستخدم مجهول ← **404**؛ استهداف حساب المالك (`role === 'admin'`) أو الحساب الموقَّع دخوله ← **403** (نفس رسائل `setUserStatus`)؛
- **409** حين يملك المستخدم نشاطًا عليه طلبات حيّة من زبائن آخرين (أي حالة عدا `cancelled`/`delivered`) أو طلبات استرداد غير محسومة من زبائن آخرين (`pending`/`approved`/`cash_pending_admin`) — الرسالة تسمّي النشاط والعدد («… has N live order(s) from other customers — cancel or complete those orders first»)؛ الفحص داخل المعاملة قبل أي حذف، فالحذف المرفوض لا يغيّر شيئًا؛
- النجاح (200): `{deleted: true, userId, fullName, email, counts}` — `counts` عدد الصفوف المتسلسلة لكل جدول (orders/orderItems/bookings/addresses/tickets/notifications/vendors/products/subscriptions/subscriptionPayments/ads/couriers/employees/jobApplications/seekerProfiles/walletLedger/refundRequests/paymentReceipts/viewingRequests/serviceRequests/jobs/adPayments/hallPricing/viewingHours/otpCodes/deliveriesUnlinked/…)؛ الحقول القديمة `deleted/userId/fullName` باقية للتوافق؛
- مسجَّلة في التدقيق (`user.deleted` مع `resourceName` = الاسم الكامل و`details: {fullName, email, role, counts}`).
- **على الواجهة:** زر حذف في دليل الأعضاء/بطاقة المستخدم مع نافذة تأكيد تعرض ملخص المستخدم + عدد الصفوف المتسلسلة، ورسالة 409 كما هي؛ إعادة قراءة `GET /admin/users` بعد النجاح.

**دلالات الحذف (القرار المُوثَّق):** يُحذف المستخدم مع كل بياناته هو؛ وبيانات زبون آخر لا تُحذف معه أبدًا — الطلب الحي أو الاسترداد غير المحسوم لزبون آخر على أحد أنشطته يمنع الحذف (409). السجل المكتمل المرتبط بنشاط يُحذف (طلبات مسلَّمة/ملغاة، استردادات محسومة/مرفوضة، حجوزات سابقة) يذهب مع النشاط، لأن النشاط نفسه يزول ولا يمكن إبقاء صفوفه يتيمة (نفس قاعدة `DELETE /vendors/:id`، الجولة 2 R11). طلبات المستخدم نفسه الملغاة (حالة إعادة الفحص الحيّة) لا تمنع الحذف. التسلسل الكامل في معاملة واحدة: طلباته (مع إعادة المخزون) وحجوزاته وعناوينه ودفتر محفظته وطلبات استرداده وإيصالاته وطلبات معاينته وخدماته وطلبات وظائفه وملف باحثه وتذاكره (مع الردود والملاحظات) وإشعاراته ورموز OTP؛ سجل المندوب (تسليماته تُفك — `courierId → null`، السجل يبقى)؛ سجل الموظف + نشاطه؛ عضويات الفريق؛ أنشطته بالتسلسل الكامل (منتجات، موارد + حجوزاتها — بما فيها حجوزات الخدمة بلا مورد عبر `vendorId` — اشتراكات + دفتر المدفوعات، إعلانات + مدفوعاتها، وظائف + طلباتها، تحققات، دفتر محفظة النشاط، استرداداته، إيصالاته، ساعات المعاينة وأسعار القاعات)؛ التذاكر/المهام المسندة إليه تُفك (assignee → null) لا تُحذف؛ إشعارات تشير إلى نشاط/تذكرة/طلب/حجز محذوف تُحذف حتى لا تفتح صفحة فارغة؛ سجل التدقيق لا يُحذف أبدًا؛ مهام أنشأها المستخدم تبقى مع `createdById` يتيم — قائمة المهام تعرض صفوفًا خامًا ولا تحلّ اسم المنشئ، فلا قائمة تنكسر، وحذفها كان سيزيل عمل مسنَد إليه آخر.

**`DELETE /subscriptions/plans/:id` — العقد:**
- المسار نفسه الذي تستخدمه اللوحة للباقات (`/subscriptions/plans` — GET/POST/PATCH موجودة)؛ مالك فقط — `assertOwner` في `PeopleService` (الحارس الموجود F6/F16) + حارس المسار `subscriptions.manage` كمسارات الباقات الشقيقة؛
- باقة مجهولة ← **404**؛ أي اشتراك — نشط أو تاريخي — يشير إلى الباقة ← **409** («… is used by N subscription(s) — move or remove those subscriptions first»)؛ `planId` لا يشير إليه إلا جدول `subscriptions`، فعدّ الاشتراكات هو الفحص الكامل؛
- النجاح (200): `{deleted: true, planId, nameAr, priceMonthly}` — حذف صلب (لا حالة `isActive=false`) فيختفي الصف من قائمة اللوحة تمامًا؛ وهذا ما يزيل صف 601 الشارد (لا مشترك يستخدمه)؛
- مسجَّلة في التدقيق (`plan.deleted` مع `resourceName` = اسم الباقة و`details: {nameAr, priceMonthly, categoryId}`).
- **على الواجهة:** زر حذف في تبويب الباقات/الاشتراكات مع نافذة تأكيد؛ رسالة 409 تشرح نقل المشتركين إلى باقة أخرى أولًا؛ إعادة قراءة `GET /subscriptions/plans` بعد النجاح.

**تحقق (قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **47/47**؛ دخان Jest (`npm run test:e2e`) **45/45** على قاعدة جديدة؛ و`test-e2e.py` **1227/1227** (منها **59 فحصًا جديدًا R17** كلها خضراء: حذف مستخدم عادي + موقوف + صاحب طلب ملغي مدفوع + دفتر محفظة، 409 للطلب الحي وللاسترداد غير المحسوم من زبون آخر، 403 للزبون ولحذف النفس، 404 لمجهول، حذف باقة بلا مشتركين + 409 لباقة بمشترك + 403/404 + قيدا التدقيق `user.deleted`/`plan.deleted`). ملاحظتان عن التشغيل: (1) أعاد تشغيل الجهاز (VM) أثناء التحقق فأزال PostgreSQL المثبت عبر apt — أعيد تثبيته عبر `bash setup.sh` (قفل apt كان بيد عملية إعادة ضبط النظام بعد الإقلاع، لا بيد عامل آخر؛ ولم تُحذف عملية النظام)؛ (2) تشغيل المجموعة كاملة مرتين على نفس قاعدة البيانات دون إعادة تعيين يفشل باستهلاك مخزون «وجبة فراخ مشوية» (0) وحالة مندوبين عالقة — التحقق النهائي لكل مجموعة كان على قاعدة جديدة (إسقاط/إعادة إنشاء + بذرة).

### 13.45 الجولة الثامنة عشرة — إشعارات الانضمام، مدفوعات النشاط، إيقاف المندوب، ترقيم الجرس، إيرادات المالك، قائمة التوصيل — 2026-11-30

**السبب:** إعادة فحص حيّة بعد الجولة 17 وجدت 8 فجوات خلفية: إشعار طلب الانضمام بلا اسم مقدِّم؛ تبويب «مدفوعات نشاطي» يقرأ مرآة محلية لا تُزامَن أبدًا؛ زر «إيقاف» المندوب بلا مسار خلفي؛ الجرس يقف عند 50 صفًا؛ منتجات تُنشأ على نشاط موقوف؛ تقارير إيرادات المالك تقرأ المرايا المحلية؛ زر إتاحة المندوب للمالك بلا مسار؛ وتبويب توصيل المالك بلا مصدر خادم.

**B-01 — إثراء إشعار `vendor_approval`:** `createVendor` (catalog) يجلب اسم مقدِّم الطلب ويضعه مقصوصًا في `data` (`customerName` + `userId` + `ownerId`) وفي `bodyAr` («طلب انضمام جديد من ‹الاسم› — نشاط ‹اسم النشاط› بانتظار الاعتماد»)، على نمط مسار المندوب R-33. عقد `POST /vendors` بلا تغيير؛ الإشعارات القديمة بلا `customerName` تُحلّ عبر الواجهة (P18-5).

**B-02 — `GET /payments/vendor?vendorId=`:** طلبات + حجوزات مدفوعة (`paymentStatus='paid'`) للنشاط الواحد، الأحدث أولًا، بنفس شكل صفوف `listMyPayments` (مبلغ الطلب = الإجمالي أونلاين بلا رسوم التوصيل؛ مبلغ الحجز = `totalPrice`) **زائد `customerName`** (اسم المشتري، `null` إن زال حسابه). حجوزات الموارد (بلا `vendorId`) تُضمّ عبر موارد النشاط. الصلاحية `bookings.view` نفسها كـ `/payments/mine`؛ المالك يقرأ أي نشاط، والنشاط لغير مالكه ← **403** (ومن لا يملك نشاطًا أصلًا ← 403)، مجهول ← **404**، بلا `vendorId` ← **400**، بلا صفوف مدفوعة ← `[]`. `/payments/mine` بلا تغيير (بلا `customerName`) — الباني `paymentRows` مشترك.

**B-03 — `PATCH /couriers/:id/suspend` + `/unsuspend`:** حارس `couriers.approve` نفسه كاعتماد/رفض. الإيقاف ← **200** + تدقيق `courier.suspended` + إشعار للمندوب «تم إيقاف حساب التوصيل مؤقتًا»؛ **409** إن كان موقوفًا أصلًا أو لم يُعتمَد قط (`pending_approval`/`rejected`). الاستئناف ← **200** + تدقيق `courier.approved`؛ **409** إن لم يكن موقوفًا. التصحيح الحاسم داخل `setCourierStatus`: إشعار الاعتماد وترقية الدور يُرسَلان فقط عند الانتقال من `pending_approval`/`rejected` — لا من `suspended` — فالاستئناف لا يعيد إرسال «تم اعتماد حساب التوصيل». الإيقاف لا يخفّض الدور؛ الحالة وحدها تحجب (`availableCouriers` يستبعد غير المعتمَد، `updateLocation` يرفض 403). **فحص مسار القبول (موثَّق):** `accept` يشترط `status='approved'` أصلًا (403 لغيره) — لا تغيير لزم، ومغطى بفحص E2E (مندوب موقوف يحاول قبول مهمة معلَّقة ← 403).

**B-04 — ترقيم `GET /notifications`:** `?limit=` (افتراضي 50، يُقصَّر إلى [1، 100]؛ غير رقمي ← 50) و`?before=` (ISO-8601؛ صفوف `createdAt < before`، الأحدث أولًا). الرد يبقى مصفوفة عادية؛ الواجهة تستدل على «صفحات أكثر» من `length === limit`. `before` تالفة ← **400**. النطاق والصلاحية بلا تغيير.

**B-05 — منتجات النشاط الموقوف (OBS-2):** `createProduct` و`updateProduct` يرفضان **400 `Vendor is suspended`** (نفس رسالة مسار الطلبات) بعد فحص الملكية. الحذف مسموح عمدًا (إزالة مخزون من نشاط موقوف آمنة وتساعد التنظيف).

**B-06 — `GET /admin/reports/revenue`:** حارس `admin.reports`؛ نفس مرشحات `bookings-counts` (`?from=&to=&vendorId=&category=` + `?ownerId=`). الرد `{today, week, all}` وكل نافذة `{revenue, orders, bookings}`. الإيراد = طلبات مدفوعة (`total`) + حجوزات مدفوعة (`totalPrice`) فقط — الملغاة والمستردة مستبعدة. النوافذ بلحظة الدفع (`paidAt`، وإلا `createdAt`): اليوم = يوم القاهرة الحالي (`dayStr`، Africa/Cairo)، الأسبوع = الآن − 7 أيام، الكل = كل شيء؛ مع `from`/`to` تُقصَّر النوافذ إلى النطاق (`all` = النطاق).

**B-07 — `PATCH /couriers/:id/availability`:** حارس `couriers.manage`؛ الجسم `{availability: 'available'|'busy'}` — قيمة أخرى ← **400**، مجهول ← **404**، بلا صلاحية ← **403**. الخدمة `setAvailabilityByCourierId` (بحث برقم المندوب لا برقم المستخدم) تطبق نفس دلالات المسار الذاتي (`availability` + `availabilitySource='manual'`، لا شفاء تلقائي) وتدقّق `courier.availability_changed`. المسار الذاتي `PATCH /couriers/me/availability` بلا تغيير.

**B-08 — `GET /deliveries` (قائمة المالك):** حارس `deliveries.view` + فحص دور قاعدة البيانات (مالك فقط، غير المالك ← **403**). نفس شكل صفوف `/deliveries/vendor` (مُثراة: رقم الطلب، النشاط، المندوب/اسمه أو `null`، الحالة، الرسوم، العناوين)، الأحدث أولًا. مرشحات اختيارية `?status=` و`?vendorId=` (نشاط الطلب المرساة) و`?courierId=`. **فحص المنفِّذ (موثَّق):** `GET /ops/center` لا يغطي هذا التبويب — يعيد طلبات متأخرة (>ساعة، مؤكدة/قيد تحضير/في الطريق) وقضايا مفتوحة وعدّادات مناديب وحجوزات راكدة، ولا يحمل أي صف توصيل (لا مهام معلَّقة/بلا مندوب، لا رسوم، لا رابط مندوب) — فالمسار ضروري، والواجهة تقرؤه (P18-19) لا `W4.ops`. و`GET /deliveries/available-couriers` موجود أصلًا ويخدم المالك أيضًا (مصدر قائمة الإسناد في P18-19).

**لم يُبنَ (مؤجَّل/يحتاج قرارًا — مسجَّل لا منسيّ):** نظام مراجعة المنتجات قبل الظهور (القاعدة الدائمة تقول بالمراجعة، لكن التدفق الحي ينشر فورًا بلا حالة مراجعة خلفية — يحتاج قرار أحمد؛ لا تصميم ولا بناء هنا)؛ نظام قسائم خلفي (ميزة جديدة — مؤجَّل؛ الواجهة تخفي واجهة القسيمة في وضع الخادم بدلًا منه، P18-22).

**تحقق (قاعدة بيانات جديدة، 2026-11-30):** `npm run build` ناجح؛ `npx tsc --noEmit` نظيف؛ وحدة Jest **47/47**؛ دخان Jest (`npm run test:e2e`) **50/50** (45 سابقة + 5 جديدة R18)؛ و`test-e2e.py` **1300/1300** بلا أي فشل (منها **97 فحصًا جديدًا R18** كلها خضراء: B-01 ‏4، B-02 ‏11، B-03 ‏17، B-04 ‏8، B-05 ‏8، B-06 ‏7، B-07 ‏8، B-08 ‏11، بما فيها فحص مسار القبول للمندوب الموقوف ← 403). ملاحظات عن التشغيل: (1) أعاد تشغيل الجهاز (VM) أثناء التحقق فأزال خادم PostgreSQL المثبت عبر apt مع دوره وقاعدة بياناته — أعيد إنشاؤهما (الدور + قاعدة البيانات) وكُتب إنشاؤهما في `r18-verify.sh` حتى لا يعتمد التحقق على تشغيل إعداد سابق؛ (2) `apt-get update` كان عالقًا على `http://archive.ubuntu.com` عبر وكيل الخروج (0 بايت في 13 دقيقة) ويفشل مصافحة TLS عبر `https` داخل apt بينما `curl` يعمل — الحل: المرآة `http://ubuntu.mirror.constant.com` (35.9 MB في 35 ثانية)، ومثبَّتة في `setup.sh`؛ (3) عدد الفحوصات الكلي يختلف قليلًا بين التشغيلات (1300 هنا مقابل 1227 في الجولة 17) لأن بعض الفحوصات السابقة تعمل داخل حلقات على بيانات البذرة/التواريخ العشوائية — الإشارة الحاسمة هي **0 فشل**، وكل فحوصات R18 الـ 97 عملت ونجحت. (التسمية «R18» في المجموعة كانت مستخدمة أصلًا لفحوصات دفتر المشتركين القديمة — فحوصات هذه الجولة موسومة `R18 B-0x`.)

### 13.46 الجولة الخامسة والثلاثون — زوج الإيصالات المكرر R15: فهرس فريد جزئي + تنظيف + كاشف إقلاع — 2026-12-02

**السبب:** قاعدة البيانات الحية ما زالت تحمل زوج الإيصال المكرر `R15BU-RCPT-7103` معلَّقًا مرتين (حجزان مختلفان لطبيبين، إعادة اختبار الجولة 15). فحص الجولة 16 (`assertReceiptNumberFree`) يمنع التكرار المتتابع فقط لأنه فحص-ثم-إدخال بلا معاملة ولا قفل: دفعة متوازية من إرسالين لنفس الرقم على حجزين مختلفين تُعيد التكرار في **9 من 12 جولة** على نسخة محلية مزروعة من `main`. والخطر المالي حقيقي لا نظري: كلا الحجزين يُؤكَّدان إلى `confirmed + paid` على رقم إيصال واحد (مُثبت محليًا).

**الإصلاح (3 طبقات، كلها في هذه الجولة):**
- **(1) الفهرس — الضمان في قاعدة البيانات:** `PaymentReceipt` يحمل الآن `@Index('IDX_payment_receipts_live_receipt_number', ['receiptNumber'], { unique: true, where: '"status" IN (\'pending\',\'confirmed\')' })` — نفس نمط حارس الحجز المزدوج وحارس طلبات المعاينة في `entities.ts`. الصف `rejected` يخرج من الفهرس (رقمه ثبت بطلانه كدفع، فيحق لصاحبه إثباته بإرسال جديد — نفس قاعدة فحص الخدمة).
- **(2) عقد واجهة برمجية نظيف للسباق:** `saveReceiptRow` الجديد في `CommerceService` يلتقط رفض الفهرس `23505` عند الإدخال ويحوّله إلى نفس `409 DUPLICATE_RECEIPT_NUMBER` الذي يعيده فحص الخدمة، وحجز/طلب الخاسر يبقى بلا مساس (الإدخال رمى قبل أي كتابة مرآة). بلا هذا التحويل يظهر الرفض كـ `500` عارية. مطبَّق على مسارات الإنشاء الثلاثة: `POST /orders/:id/receipt` و`POST /bookings/:id/receipt` و`POST /bookings/:id/mark-paid`.
- **(3) كاشف إقلاع يفشل بسرعة:** `assertNoDuplicateLiveReceipts` في `main.ts` يعمل قبل `NestFactory.create` (قبل `synchronize`) ويفحص أرقام الإيصالات الحية المكررة؛ إن وجدها يسجّل الأرقام ويخرج `exit(1)` بدل خطأ `synchronize` غامض. لا يغيّر أي شيء أبدًا (الإيصالات دليل مالي — التكرار قرار بشري)؛ وغياب الجدول على قاعدة جديدة يُسجَّل ويُتجاوز كسابقيه.

**التنظيف (ملف ترحيل، لا كود إقلاع):** `backend/migrations/r35-receipt-partial-unique-index.sql` + دفتر التشغيل `backend/migrations/RUNBOOK-r35-receipt-cleanup.md`. **ترتيب النشر: التنظيف أولًا ثم الكود** — الفهرس لا يُبنى فوق زوج مكرر، والكاشف يمنع إقلاع الكود الجديد إن نُسي التنظيف. قاعدة الحارس: لكل رقم مكرر، الحارس هو الصف `confirmed` الوحيد إن وُجد، وإلا الأقدم إنشاءً؛ وكل خاسر حي يُرفَض مع سبب يذكر الحارس — مطابقةً تمامًا لما يفعله رفض البائع نفسه (`rejectBookingReceipt` / `rejectOrderReceipt`: صف الإيصال ← `rejected`، مرآة الحجز/الطلب ← `receiptStatus='rejected'` + `paymentStatus='awaiting_payment_confirmation'`، صف تدقيق). مجموعة فيها صفا `confirmed` تُجهض المعاملة كلها بلا أي تغيير (تحويل واحد مؤكَّد مرتين = قرار مال، لا إصلاح بيانات). النسخ الاحتياطي للصفوف المتأثرة فقط، وإعادة التشغيل آمنة.

**تحقق (2026-12-02):** `npm run build` ناجح؛ وحدة Jest **47/47**؛ دخان Jest (`npm run test:e2e`) **50/50**؛ و`test-e2e.py` **1656/1657** بلا أي فشل آخر (1634 سابقة + **23 فحصًا جديدًا R35** كلها خضراء: 6 جولات دفعة متوازية × 3 (إنشاء الحجزين + إرسال واحد 201 وآخر 409 + القائمة المعلقة مرة واحدة) = 18، + الخاسر بلا مساس + رفض البائع + إعادة استخدام الرقم المرفوض + المعلَّق مرة واحدة بعد إعادة الاستخدام + حجز ثالث ← 409). الفشل الوحيد هو فحص توقيت قديم لحذف ثقيل (W2: 9.89 ثانية مقابل عتبة 5 ثوانٍ؛ الحذف نفسه أعاد 200 بعدّادات دقيقة) — لا علاقة له بهذه الجولة: جهاز W2 بلا أي صف إيصال (فالفهرس الجديد لا يعمل فيه أصلًا)، والفحص جرى قبل أي مسار R35، ومقارنة مستقلة تحت نفس حمل الخلية قاست الحذف نفسه بـ **5.54 ثانية على هذا الفرع مقابل 9.19 ثانية على `main`** — الفرع أسرع، والتباين حملُ خلية لا انحدار.
