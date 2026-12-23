// إشعارات مزدوجة (فكرة 2 — توضيحات أحمد 2026-12-10): «أي إشعار
// ييجي لموظف/مندوب الشركة لازم ييجي للشركة (التاجر) بتاعته كمان —
// إشعارات الشغل تروح للمندوب التابع وللشركة معًا، من غير تكرار لنفس
// الشخص». الوحدة دي بتحسب مين أصحاب الأنشطة اللي يستحقوا نسخة من
// إشعار شغل رايح لموظف/مندوب تابع لهم؛ كل وحدة عندها notify()
// (commerce / people / ops) بتستدعيها بعد الإشعار الأصلي وتبعت
// النسخة بنفس النوع مع data.mirroredForUserId — والنسخة نفسها ما
// تتمسّخش تاني (لا حلقة)، ونفس الشخص ما ياخدش نسختين، ونفس حدث
// الشغل (مهمة/طلب) ما يوصلش الشركة مرتين لو عندها مندوبين كتير
// وصلهم نفس البث (الفحص عند المرسل بمفتاح الحدث).
//
// R4-D454 (G12b حالة 1): المرآة كانت تُحسب من هوية المستلم وحده،
// فإشعار «تم استلام طلبك» الموجّه للشخص بصفته عميلًا عند نشاط هو
// موظف فيه اتمسخ لصاحب النشاط فوق إشعاره الصريح «طلب جديد» عن
// الطلب نفسه (+2 لحدث واحد، وبنص مخاطب للعميل). الإصلاح جذري
// بثلاث طبقات، كلها هنا مركزيًا عشان كل الوحدات ترثها:
//  1) دور المستلم في الحدث: إشعار العميل/طالب الخدمة (customerId
//     هو المستلم، أو المستلم هو صاحب الطلب/الحجز/طلب الخدمة في
//     القاعدة) ليس إشعار شغل عند صاحب عمله — لا مرآة أصلًا، مهما
//     كان ترتيب إرسال الصريح والعميل في التدفق.
//  2) نطاق الفريق: مرآة موظف الفريق لصاحب النشاط المذكور في
//     vendorId فقط؛ إشعار بلا vendorId (مهمة منصة داخلية task أو
//     شغل منصة آخر) لا يُمسخ لأصحاب كل أنشطته. مهمة المنصة بلا
//     vendorId لا تُمسخ لأي صاحب نشاط/شركة (بقية G12b الثابتة).
//  3) هوية الحدث لا العنوان: كل صف إشعار شغل يُختم بـ
//     data.eventKey = كيان الحدث + مرحلته (حالة الكيان وقت
//     الإشعار)، فنسخ الحدث الواحد بعناوين مختلفة حسب الدور
//     («طلب جديد» للصاحب / «تم استلام طلبك» للعميل) تشترك في
//     الهوية نفسها، ومراحل الكيان المختلفة تختلف. المرآة تُكتم
//     إن كان الصاحب مستلمًا صريحًا (أو أخذ مرآة) لنفس الهوية.
import type { DataSource } from 'typeorm';
import {
  Booking,
  CompanyTask,
  Courier,
  Delivery,
  DeliveryCompany,
  Order,
  ServiceRequest,
  Vendor,
  VendorTeamInvitation,
  VendorTeamMember,
} from './entities';
import {
  teamRowEffectiveActive,
  teamMembershipActive,
  teamRowGrantsWithToggles,
} from './rbac';
import {
  cleanId,
  hasAcceptSnapshot,
  resolveCompanyTarget,
} from './delivery-snapshot';

/** Scalar id text: strings pass, numbers stringify, objects never
 *  become '[object Object]' in a comparison or an event key (same
 *  shape as commerce/catalog scalarIdText). */
function scalarIdText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}

/** أنواع إشعارات الشغل اللي تتمسّخ للشركة/التاجر. الإشعارات
 *  الشخصية (محفظة، استرداد كعميل، حساب) ما تروحش لصاحب الشغل. */
export const WORK_NOTIFICATION_TYPES = new Set([
  'delivery',
  'courier',
  'courier_company',
  'team',
  'order',
  'booking',
  'order_chat',
  'service_request',
  'task',
  // R4-D417: وحدات كانت بلا مرآة (jobs/reviews/reports) — أنواع شغلها
  // تتمسّخ لصاحب النشاط زي باقي الوحدات. payment/refund/viewing
  // تفضل برّه عمدًا: نسخ موظفيها صريحة بصلاحية في commerce، ومسخها
  // كان هيكرر نسخة الصاحب الصريحة أو يسرّب إشعار عميل لصاحب شغله.
  'job',
  'review',
  'ad',
]);

/** حقول هوية كيان الحدث بترتيب الأولوية: أول حقل موجود هو كيان
 *  الحدث (إشعار توصيل يحمل deliveryId+orderId كيانه التوصيلة). */
const EVENT_ENTITY_FIELDS = [
  'deliveryId',
  'orderId',
  'bookingId',
  'invitationId',
  'serviceRequestId',
  'requestId',
  'jobId',
  'applicationId',
  'reviewId',
  'adId',
  'viewingRequestId',
  'refundRequestId',
  'taskId',
  'courierId',
  'teamMemberId',
] as const;

export function eventEntityOf(
  data: Record<string, unknown>,
): { field: string; id: string } | null {
  for (const field of EVENT_ENTITY_FIELDS) {
    const v = data[field];
    const id = scalarIdText(v);
    if (id !== '') return { field, id };
  }
  return null;
}

/** مفتاح هوية الحدث النقي: كيان + مرحلة، بلا عنوان وبلا نوع —
 *  نفس الحدث بعناوين/أنواع مختلفة حسب دور المستلم مفتاحه واحد،
 *  ومرحلة تانية لنفس الكيان مفتاحها مختلف. المرحلة الصريحة في
 *  data (eventStage/status) أو الممرّرة تكسب؛ بلا مرحلة يبقى
 *  المفتاح على مستوى الكيان (احتياط فقط). */
export function mirrorEventKey(
  type: string,
  data: Record<string, unknown>,
  stage?: string | null,
): string | null {
  void type; // الهوية للحدث لا لنوع الإشعار ولا عنوانه
  if (typeof data.eventKey === 'string' && data.eventKey) return data.eventKey;
  const eventId = scalarIdText(data.eventId);
  if (eventId !== '') {
    return `event:${eventId}`;
  }
  const entity = eventEntityOf(data);
  if (!entity) return null;
  const st =
    stage ??
    (typeof data.eventStage === 'string' ? data.eventStage : null) ??
    (typeof data.status === 'string' ? data.status : null);
  return `${entity.field}:${entity.id}:${st ?? 'event'}`;
}

/** مرحلة الكيان الحالية من القاعدة (حالة + حالة دفع/إيصال حيث
 *  وجدت) — هي مميّز مرحلة الحدث وقت الإشعار. فشل القراءة يرجّع
 *  null فيبقى المفتاح على مستوى الكيان، ولا يكسر الإشعار. */
async function entityStage(
  ds: DataSource,
  field: string,
  id: string,
): Promise<string | null> {
  try {
    type StageRow = {
      status?: unknown;
      paymentStatus?: unknown;
      receiptStatus?: unknown;
    };
    let row: StageRow | null = null;
    switch (field) {
      case 'deliveryId':
        row = await ds.getRepository(Delivery).findOne({ where: { id } });
        break;
      case 'orderId':
        row = await ds.getRepository(Order).findOne({ where: { id } });
        break;
      case 'bookingId':
        row = await ds.getRepository(Booking).findOne({ where: { id } });
        break;
      case 'invitationId':
        row = await ds
          .getRepository(VendorTeamInvitation)
          .findOne({ where: { id } });
        break;
      case 'serviceRequestId':
      case 'requestId':
        row = await ds.getRepository(ServiceRequest).findOne({ where: { id } });
        break;
      case 'taskId':
        row = await ds.getRepository(CompanyTask).findOne({ where: { id } });
        break;
      case 'courierId':
        row = await ds.getRepository(Courier).findOne({ where: { id } });
        break;
      case 'teamMemberId':
        row = await ds
          .getRepository(VendorTeamMember)
          .findOne({ where: { id } });
        break;
      default:
        return null;
    }
    if (!row?.status) return null;
    return [row.status, row.paymentStatus, row.receiptStatus]
      .filter((x): x is string => typeof x === 'string' && x !== '')
      .join('/');
  } catch {
    return null;
  }
}

/** هوية الحدث الكاملة لهذا الإشعار (كيان + مرحلته الحالية).
 *  تُختم في data.eventKey عند كتابة كل صف إشعار شغل، ففحص
 *  «المستلم الصريح لنفس الحدث» يقارن هويات مختومة وقت الحدث،
 *  لا حالة الكيان المتغيرة لاحقًا ولا عناوين الأدوار. */
export async function notificationEventKey(
  ds: DataSource,
  type: string,
  data: Record<string, unknown>,
): Promise<string | null> {
  const direct = mirrorEventKey(type, data);
  if (!direct || !direct.endsWith(':event')) return direct;
  const entity = eventEntityOf(data);
  if (!entity) return direct;
  const stage = await entityStage(ds, entity.field, entity.id);
  return stage ? mirrorEventKey(type, data, stage) : direct;
}

/** ختم هوية الحدث على بيانات إشعار شغل قبل حفظ الصف. الأنواع غير
 *  الشغلية لا تُختم (لا مرآة لها ولا فحص صريح ضدها). أي فشل
 *  يُبتلع — الختم جهد إضافي لا يكسر الإشعار الأصلي. */
export async function stampNotificationEventKey(
  ds: DataSource,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  if (!WORK_NOTIFICATION_TYPES.has(type) || data.eventKey) return;
  try {
    const key = await notificationEventKey(ds, type, data);
    if (key) data.eventKey = key;
  } catch {
    /* بلا ختم: فحص المرآة يقع على احتياط الكيان الحديث */
  }
}

/** هل المستلم مخاطب بصفته عميل الحدث (صاحب الطلب/الحجز/طلب
 *  الخدمة)؟ عندها الإشعار شخصي لهذا الدور ولا يُمسخ لصاحب عمله
 *  حتى لو كان موظفًا/مندوبًا عنده (جذر R4-D454). */
async function recipientIsEventCustomer(
  ds: DataSource,
  userId: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  if (data.customerId != null && scalarIdText(data.customerId) === userId)
    return true;
  if (data.applicantId != null && scalarIdText(data.applicantId) === userId)
    return true;
  if (data.requesterId != null && scalarIdText(data.requesterId) === userId)
    return true;
  const scalarId = (v: unknown): string | null =>
    typeof v === 'string' && v !== ''
      ? v
      : typeof v === 'number' || typeof v === 'bigint'
        ? String(v)
        : null;
  const orderId = scalarId(data.orderId);
  if (orderId) {
    const row = await ds
      .getRepository(Order)
      .findOne({ where: { id: orderId } });
    if (row && String(row.userId) === userId) return true;
  }
  const bookingId = scalarId(data.bookingId);
  if (bookingId) {
    const row = await ds
      .getRepository(Booking)
      .findOne({ where: { id: bookingId } });
    if (row && String(row.userId) === userId) return true;
  }
  const requestId = scalarId(data.serviceRequestId ?? data.requestId);
  if (requestId) {
    const row = await ds
      .getRepository(ServiceRequest)
      .findOne({ where: { id: requestId } });
    if (row && String(row.userId) === userId) return true;
  }
  return false;
}

export async function mirrorOwnersForWorkNotification(
  ds: DataSource,
  userId: string,
  type: string,
  data: Record<string, unknown>,
): Promise<string[]> {
  if (!WORK_NOTIFICATION_TYPES.has(type)) return [];
  if (data.mirroredForUserId) return []; // النسخة ما تتمسّخش
  // مهمة المنصة الداخلية (CompanyTask) بلا نشاط: شغل منصة لا يخص
  // تاجرًا/شركة توصيل، فلا مرآة لأصحاب أنشطة المسنَد إليه ولا
  // لشركته (بقية G12b). مهمة مستقبلية منسوبة لنشاط بـ vendorId
  // تظل قابلة للمسخ لصاحب ذلك النشاط وحده.
  if (type === 'task' && !data.vendorId) return [];
  const owners = new Set<string>();
  try {
    // دور العميل يكسب هوية الموظف/المندوب: لا مرآة لإشعار عميل.
    if (await recipientIsEventCustomer(ds, userId, data)) return [];
    // مندوب شركة: صاحب الشركة (التاجر) ياخد نسخة إشعارات شغله.
    // Notify-extra P1-4: this branch had NO scope — a courier who is
    // also a team employee elsewhere mirrored that vendor's
    // order/booking/review/job notifications (full text + data) to
    // his delivery-company owner. Mirror to the company ONLY for a
    // real delivery/company context, mirroring the team branch's
    // vendorId scoping:
    //  - explicit company id matching his company, or
    //  - data.courierId naming him (affiliation/review events), or
    //  - a delivery/courier-type event whose delivery row is his
    //    job or still unassigned (pool offer), never another
    //    courier's job, or
    //  - order_chat on an order whose delivery is assigned to him.
    const courier = await ds
      .getRepository(Courier)
      .findOne({ where: { userId } });
    if (courier) {
      // fix2: علامة قبول موحّدة (hasAcceptSnapshot) على صف المهمة
      // أو على data نفسه تحسم هدف المرآة: شركة القبول
      // cleanId(companyIdSnapshot) حصرًا — حر/اسم-بلا-id = بلا
      // مرآة، ولا fallback لشركته الحالية B مهما انتقل. بلا علامة
      // (قبل القبول/صف قديم) السلوك الحالي بنطاقه كما هو.
      const namedCourier = scalarIdText(data.courierId);
      const namedMe =
        namedCourier !== '' && namedCourier === String(courier.id);
      let snapTarget: string | null | undefined;
      if (hasAcceptSnapshot(data)) {
        snapTarget =
          namedCourier === '' || namedMe
            ? resolveCompanyTarget(data, null)
            : null;
      } else if (
        type === 'delivery' ||
        type === 'courier' ||
        type === 'courier_company'
      ) {
        const deliveryId = cleanId(data.deliveryId);
        if (deliveryId) {
          const delivery = await ds
            .getRepository(Delivery)
            .findOne({ where: { id: deliveryId } });
          if (delivery && hasAcceptSnapshot(delivery)) {
            // مرآة مهمة مقبولة لصاحبها وحده: المستلم هو مندوبها
            // (أو مسمّى في الإشعار)، لا مندوب آخر عند نفس الشركة.
            snapTarget =
              String(delivery.courierId ?? '') === String(courier.id) ||
              namedMe
                ? resolveCompanyTarget(delivery, null)
                : null;
          }
        }
      } else if (type === 'order_chat') {
        const orderId = scalarIdText(data.orderId);
        if (orderId) {
          const rows = await ds
            .getRepository(Delivery)
            .find({ where: { orderId } });
          const mine = rows.find(
            (d) => String(d.courierId ?? '') === String(courier.id),
          );
          if (mine && hasAcceptSnapshot(mine))
            snapTarget = resolveCompanyTarget(mine, null);
        }
      }
      if (snapTarget !== undefined) {
        if (snapTarget) {
          const company = await ds
            .getRepository(DeliveryCompany)
            .findOne({ where: { id: snapTarget } });
          if (company?.ownerUserId) owners.add(company.ownerUserId);
        }
      } else if (cleanId(courier.companyId)) {
        const companyId = cleanId(courier.companyId);
        const explicitCompany = cleanId(
          data.companyId ?? data.deliveryCompanyId,
        );
        let inScope = explicitCompany === companyId || namedMe;
        if (
          !inScope &&
          (type === 'delivery' ||
            type === 'courier' ||
            type === 'courier_company')
        ) {
          const deliveryId = cleanId(data.deliveryId);
          if (deliveryId) {
            const delivery = await ds
              .getRepository(Delivery)
              .findOne({ where: { id: deliveryId } });
            if (delivery) {
              inScope =
                cleanId(delivery.companyIdSnapshot) === companyId ||
                !delivery.courierId ||
                String(delivery.courierId) === String(courier.id);
            }
          } else if (namedCourier !== '') {
            inScope = namedMe;
          }
        }
        if (!inScope && type === 'order_chat') {
          const orderId = scalarIdText(data.orderId);
          if (orderId) {
            const rows = await ds
              .getRepository(Delivery)
              .find({ where: { orderId } });
            inScope = rows.some(
              (d) => String(d.courierId ?? '') === String(courier.id),
            );
          }
        }
        if (inScope) {
          const company = await ds
            .getRepository(DeliveryCompany)
            .findOne({ where: { id: companyId } });
          if (company?.ownerUserId) owners.add(company.ownerUserId);
        }
      }
    }
    // موظف فريق نشاط: صاحب النشاط المذكور في الإشعار وحده ياخد
    // نسخة شغل نشاطه. بلا vendorId لا نطاق نشاط للإشعار (شغل
    // منصة/عام) فلا مرآة لأصحاب كل أنشطته — كان هذا تسرب مهمة
    // المنصة وكل إشعار عام لأصحاب الأنشطة.
    if (data.vendorId) {
      const teamRows = (
        await ds.getRepository(VendorTeamMember).find({
          where: { userId },
        })
      ).filter((r) => teamRowEffectiveActive(r));
      const vendorIds = teamRows
        .filter((r) => teamMembershipActive(r))
        .map((r) => r.vendorId)
        .filter((id) => String(data.vendorId) === id);
      if (vendorIds.length) {
        const vendors = await ds.getRepository(Vendor).find({
          where: vendorIds.map((id) => ({ id })),
        });
        for (const v of vendors) owners.add(v.ownerId);
      }
    }
  } catch {
    return []; // النسخة جهد إضافي — فشلها ما يكسرش الإشعار الأصلي
  }
  owners.delete(userId); // من غير تكرار لنفس الشخص
  if (data.actorId) owners.delete(scalarIdText(data.actorId)); // الفاعل نفسه ما ياخدش نسخة من فعله
  return [...owners];
}

export type NotifyFn = (
  userId: string,
  type: string,
  titleAr: string,
  bodyAr: string,
  data: Record<string, unknown>,
) => Promise<void>;

/** صفوف قديمة/وحدات بلا ختم eventKey: تُعدّ مستلمًا صريحًا لنفس
 *  الحدث فقط إن حملت كيان الحدث نفسه ووصلت في دفعة الحدث نفسها
 *  (نافذة قصيرة)، فلا تكتم مرآة مرحلة لاحقة لنفس الكيان. */
const UNSTAMPED_EXPLICIT_WINDOW_MS = 10 * 60 * 1000;

function ownerAlreadyHasEvent(
  rows: Array<{ data: unknown; createdAt?: unknown }>,
  key: string | null,
  data: Record<string, unknown>,
): boolean {
  if (!key) return false;
  const entity = eventEntityOf(data);
  const now = Date.now();
  return rows.some((n) => {
    const d = (n.data ?? {}) as Record<string, unknown>;
    if (d.eventKey === key || d.mirrorEventKey === key) return true;
    if (d.eventKey || d.mirrorEventKey || !entity) return false;
    if (scalarIdText(d[entity.field]) !== entity.id) return false;
    const at =
      n.createdAt instanceof Date ||
      typeof n.createdAt === 'string' ||
      typeof n.createdAt === 'number'
        ? new Date(n.createdAt).getTime()
        : NaN;
    return Number.isFinite(at) && now - at <= UNSTAMPED_EXPLICIT_WINDOW_MS;
  });
}

/** إرسال نسخة المرآة المشترك لكل الوحدات: يحسب الأصحاب المستحقين
 *  (بدور المستلم ونطاق النشاط أعلاه)، ويكتم النسخة عن صاحب أخذ
 *  إشعارًا صريحًا أو مرآة لنفس هوية الحدث — بلا اعتبار للعنوان
 *  أو النوع — فلا ازدواج لحدث واحد عند نفس الشخص، وتبقى مرآة
 *  الشغل المشروعة لمن لم يُشعَر صراحة. أي فشل يُبتلع عند المستدعي. */
export async function dispatchWorkMirror(
  ds: DataSource,
  notifications: {
    find: (
      opts: unknown,
    ) => Promise<Array<{ data: unknown; createdAt?: unknown }>>;
  },
  notify: NotifyFn,
  userId: string,
  type: string,
  titleAr: string,
  bodyAr: string,
  data: Record<string, unknown>,
): Promise<void> {
  const owners = await mirrorOwnersForWorkNotification(ds, userId, type, data);
  if (!owners.length) return;
  const key = await notificationEventKey(ds, type, data);
  for (const ownerId of owners) {
    const sendMirror = async () => {
      if (key) {
        // Coverage-mail P2-7: targeted event-key lookup (the old
        // last-500 scan missed owners with >500 newer rows).
        let already = false;
        const q = (
          ds as unknown as {
            query?: (sql: string, params: unknown[]) => Promise<unknown[]>;
          }
        ).query;
        if (typeof q === 'function') {
          try {
            const rows: unknown[] = await q.call(
              ds,
              `SELECT 1 FROM notifications
                WHERE "userId" = $1
                  AND (data->>'eventKey' = $2 OR data->>'mirrorEventKey' = $2)
                LIMIT 1`,
              [ownerId, key],
            );
            already = rows.length > 0;
          } catch {
            /* fall through to the scan below */
          }
        }
        if (!already) {
          const seen = await notifications.find({
            where: { userId: ownerId },
            order: { createdAt: 'DESC' },
            take: 500,
          });
          already = ownerAlreadyHasEvent(seen, key, data);
        }
        if (already) return;
      }
      await notify(
        ownerId,
        type,
        titleAr,
        `${bodyAr} (نسخة لصاحب النشاط — إشعار شغل موظف/مندوب تابع لك)`,
        {
          ...data,
          eventKey: key,
          mirroredForUserId: userId,
          mirrorEventKey: key,
        },
      );
    };
    // Coverage-mail P2-7: check-then-send under a per-owner+event
    // advisory xact lock, so two concurrent couriers cannot both
    // mirror the same event (duplicate bell/push/WhatsApp).
    const txDs = ds as unknown as {
      transaction?: (
        fn: (mgr: {
          query: (sql: string, params: unknown[]) => Promise<unknown>;
        }) => Promise<void>,
      ) => Promise<void>;
      query?: unknown;
    };
    if (key && typeof txDs.transaction === 'function') {
      await txDs.transaction(async (mgr) => {
        await mgr.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`mirror:${ownerId}:${key}`],
        );
        await sendMirror();
      });
    } else {
      await sendMirror();
    }
  }
}

/** R4-D412/D417 — نسخة حدث شغل لموظفي النشاط أصحاب الصلاحية،
 *  باستبعاد صاحب النشاط والفاعل، وبلا مرآة راجعة للصاحب
 *  (actorId=الصاحب يمنع المسخ؛ الفاعل الحقيقي في realActorId).
 *  نفس عقد notifyVendorTeamWithPerm في commerce، مشترك للوحدات
 *  اللي ما عندهاش نسختها. */
export async function notifyVendorTeamWithPermShared(
  ds: DataSource,
  notify: NotifyFn,
  vendor: { id: string; ownerId: string; nameAr: string },
  perm: string | string[],
  type: string,
  titleAr: string,
  bodyAr: string,
  data: Record<string, unknown>,
  excludeUserId?: string,
): Promise<void> {
  try {
    const perms = Array.isArray(perm) ? perm : [perm];
    const rows = await ds.getRepository(VendorTeamMember).find({
      where: { vendorId: vendor.id },
    });
    for (const row of rows) {
      if (row.userId === vendor.ownerId) continue;
      if (!teamMembershipActive(row)) continue;
      if (excludeUserId && row.userId === excludeUserId) continue;
      let granted = false;
      for (const x of perms) {
        if (await teamRowGrantsWithToggles(ds, row, x)) {
          granted = true;
          break;
        }
      }
      if (!granted) continue;
      await notify(row.userId, type, titleAr, bodyAr, {
        ...data,
        vendorId: vendor.id,
        merchantName: vendor.nameAr,
        actorId: vendor.ownerId,
        realActorId: excludeUserId ?? null,
      });
    }
  } catch {
    /* إشعار الموظف جهد إضافي — فشله ما يكسرش الحدث */
  }
}
