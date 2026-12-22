// Reviews / ratings (R35, D-23): the frontend used to keep reviews in
// browser localStorage only (submitReview did S.reviews.unshift +
// saveState, zero API calls) — no other user ever saw them, they
// vanished on another device / cleared storage, and the owner's
// canReview toggle could not affect what anyone else saw.
//
// Now reviews are server data: a Review row per (customer, vendor),
// POST /reviews + GET /reviews?vendorId=…. Both spec gates are
// enforced SERVER-side, never just in the browser:
//   1. completed transaction — a delivered order, or a paid + confirmed
//      (or completed) booking with this vendor (resource bookings count
//      through their bookable resource's vendorId);
//   2. owner control — User.canReview must be true (the owner flips it
//      from the admin panel; PATCH /admin/users/:id/can-review).
// One review per customer per vendor: a second submit UPDATES the row
// instead of duplicating it, and the vendor's ratingAvg / ratingCount
// are recomputed from the reviews table on every write.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ValidationPipe,
  HttpException,
} from '@nestjs/common';
import { prepareNotification } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, In, Not, DataSource } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsInt,
  Min,
  Max,
  MaxLength,
} from 'class-validator';
import {
  Review,
  User,
  Vendor,
  Order,
  Booking,
  BookableResource,
  AuditLog,
  Notification,
  Delivery,
  AppConfig,
  VendorTeamMember,
  Courier,
} from '../entities';
import { assertOwnerOptionEnabled } from '../owner-options';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import { JwtAuthGuard, OptionalJwtGuard, CurrentUser } from '../common';
import { isOrderReviewParty } from '../presenter-allowlist';
import { isPlatformOwnerIdentity } from '../platform-owner';
import { userToggleAllowed } from '../grant-duration';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  assertNotSelfDealing,
  teamMembershipActive,
} from '../rbac';
import { parsePagination } from '../pagination';
import {
  isOrderReviewComplete,
  isReviewPromptEligible,
} from '../review-prompt';
import { shouldSuppressFrozenNotification } from '../commission-freeze';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateReviewDto {
  /** تقييم تاجر (المسار الأصلي) — أو تقييم مندوب عن طلب «اطلب أي
   *  حاجة» مفتوح عبر orderId (بلا vendorId). واحد من الاتنين لازم
   *  يتبعت؛ الاتنين معًا مرفوض. */
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
  @IsOptional() @IsString() @MaxLength(128) orderId?: string;
  /** F32 delivery (restored) — automatic rating prompt: the delivered
   *  order the prompt was shown for, sent WITH vendorId. Distinct
   *  from orderId above, which since «اطلب أي حاجة» means a courier
   *  review for an open request. Validated per-order and stamped on
   *  the order (reviewSubmittedAt) so the prompt shows once. */
  @IsOptional() @IsString() @MaxLength(128) promptOrderId?: string;
  @IsInt() @Min(1) @Max(5) stars!: number;
  @IsOptional() @IsString() @MaxLength(1000) comment?: string;
}

/** Security8 P2-2: the PUBLIC shape (guest GET /reviews) carries no
 *  orderId/courierId — no display need, and the pair links a public
 *  review to one order + one courier for anyone harvesting the list.
 *  Only the review author's own create/edit response opts in. */
export function presentReview(
  r: Review,
  customerName: string,
  opts?: { includeIds?: boolean },
) {
  return {
    id: r.id,
    vendorId: r.vendorId ?? null,
    stars: r.stars,
    comment: r.comment ?? null,
    customerName,
    // «اطلب أي حاجة» — تقييم المندوب: المندوب المقيَّم والطلب
    // (لصاحب التقييم فقط، لا في القائمة العامة).
    ...(opts?.includeIds
      ? { courierId: r.courierId ?? null, orderId: r.orderId ?? null }
      : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Scalar id text: strings pass, numbers stringify, objects never
 *  become '[object Object]' in a comparison or a push tag. */
function scalarIdText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}

/** Cairo wall-clock parts for the past-booking review gate:
 *  bookings store a Cairo date + HH:MM endTime, so eligibility
 *  compares wall-clock to wall-clock, never UTC instants. */
function cairoDateTimeParts(): { cairoToday: string; cairoNow: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const got: Record<string, string> = {};
  for (const x of parts) got[x.type] = x.value;
  const hour = got.hour === '24' ? '00' : got.hour;
  return {
    cairoToday: `${got.year}-${got.month}-${got.day}`,
    cairoNow: `${hour}:${got.minute}`,
  };
}

@Injectable()
export class ReviewsService {
  constructor(
    private push: PushService,
    @InjectRepository(Review) private reviews: Repository<Review>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** R64 (D1-1) — owner-only guard (F6): the DB role must be admin —
   *  a route permission alone is not the check. */
  /** F32 (notifs-matrix): reviews had NO notification at all — a
   *  vendor never learned a customer reviewed him. Same sender
   *  derivation + best-effort push as the other modules. */
  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    // تجميد النشاط (أحمد 2026-12-11): إشعارات النشاط تتكتم عن
    // التاجر المجمّد وفريقه — المستحقات والتجميد/فكه بس اللي توصل.
    if (await shouldSuppressFrozenNotification(this.ds, userId, type, data))
      return;
    const d: Record<string, unknown> = { ...data };
    if (d.senderName == null) {
      if (
        scalarIdText(d.customerId) !== '' &&
        scalarIdText(d.customerId) === String(userId) &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    // R4-D454 (train 22): stamp event identity on the prepared data so
    // an explicit row from this module also suppresses the work mirror.
    await stampNotificationEventKey(this.ds, type, _prep.data);
    await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        titleAr,
        bodyAr,
        data: _prep.data,
      }),
    );
    const oid = scalarIdText(data.orderId);
    const bid = scalarIdText(data.bookingId);
    const tag = oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined;
    try {
      await this.push.sendToUser(userId, {
        title: titleAr,
        body: bodyAr,
        url: _prep.url,
        tag,
      });
    } catch {
      // Best-effort only: the bell row above is the durable record.
    }
    // R4-D417: مرآة الشغل — الوحدة كانت بلا مرآة فإشعارات الموظف/
    // المندوب لا تصل تاجره/شركته.
    await dispatchWorkMirror(
      this.ds,
      this.notifications,
      (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
      userId,
      type,
      titleAr,
      bodyAr,
      _prep.data,
    );
  }

  /** R64 (D1-1) — owner-only hard delete of one review (no delete
   *  route existed; reviews only went as cascade side effects).
   *  Plain remove — reviews have no dependents. The vendor's rating
   *  is recomputed afterwards, so a deleted review stops counting
   *  at once. No status guard. */
  async deleteReview(id: string, admin: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('التقييم غير موجود');
    const r = await this.reviews.findOne({ where: { id } });
    if (!r) throw new NotFoundException('التقييم غير موجود');
    // Reviews-extra P1-4: deleting a PUBLIC review is platform-only
    // (owner / unscoped platform delegate holding reviews.delete).
    // The reviewed activity's owner/team can never delete its own
    // reviews — reviews.delete is no longer team-grantable, a scoped
    // holder is filtered out by assertOwnerOrGranted (platform-only
    // code), and the conflict check below also stops an unscoped
    // delegate who happens to own / work at the reviewed activity
    // (same rule as trust badges; platform owner exempt).
    await assertOwnerOrGranted(this.ds, admin, ['reviews.delete']);
    if (r.vendorId) {
      const vendor = await this.vendors.findOne({
        where: { id: r.vendorId },
      });
      const teamRow =
        vendor && vendor.ownerId !== admin.id
          ? await this.ds
              .getRepository(VendorTeamMember)
              .findOne({ where: { vendorId: r.vendorId, userId: admin.id } })
          : null;
      if (vendor?.ownerId === admin.id || teamMembershipActive(teamRow)) {
        await assertNotSelfDealing(this.ds, admin, admin.id);
      }
    } else if (r.courierId) {
      const courier = await this.ds
        .getRepository(Courier)
        .findOne({ where: { id: r.courierId } })
        .catch(() => null);
      if (courier?.userId === admin.id) {
        await assertNotSelfDealing(this.ds, admin, admin.id);
      }
    }
    const { vendorId, courierId, userId, stars } = r;
    // P2-3: serialize with concurrent submits/recomputes for this
    // vendor (advisory xact lock) so the aggregate can never be
    // left stale by a racing write. Fake-DS unit mocks without a
    // transaction keep the direct path.
    const doDelete = async () => {
      await this.reviews.remove(r);
      if (vendorId) await this.recomputeVendorRating(vendorId);
      // Subs-wallet adv5 P2-5: a deleted courier review must
      // stop counting in Courier.ratingAvg at once.
      if (courierId) await this.recomputeCourierRating(courierId);
    };
    if (vendorId && typeof this.ds.transaction === 'function') {
      await this.ds.transaction(async (tx) => {
        await tx.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`review-vendor:${vendorId}`],
        );
        const fresh = await tx.findOne(Review, { where: { id } });
        if (!fresh) throw new NotFoundException('التقييم غير موجود');
        await tx.remove(Review, fresh);
        await this.recomputeVendorRatingTx(tx, vendorId);
      });
    } else {
      await doDelete();
    }
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'review.deleted',
        resourceType: 'review',
        resourceId: id,
        resourceName: null,
        details: { vendorId, userId, stars },
      }),
    );
    return { deleted: true, reviewId: id, vendorId };
  }

  /** Completed-transaction gate (mirrors the frontend's hasCompletedWith,
   *  server-side): a delivered order, or a paid + confirmed/completed
   *  booking. Service bookings carry vendorId directly; resource
   *  bookings (field / table / doctor / hall / lesson) resolve the
   *  vendor through their bookable resource. */
  async hasCompletedTransaction(
    userId: string,
    vendorId: string,
  ): Promise<boolean> {
    // Subs-wallet adv5 P2-7: a delivered order later FULLY
    // refunded (paymentStatus='refunded') no longer counts as a
    // completed transaction — order, receive, full refund, then
    // review was a free fake-review mint. (Bookings already
    // require paymentStatus='paid', which excludes refunded.)
    const deliveredOrder = await this.orders.findOne({
      where: {
        userId,
        vendorId,
        status: 'delivered',
        paymentStatus: Not('refunded' as never),
      },
    });
    if (deliveredOrder) return true;
    const paidBooking = await this.bookings
      .createQueryBuilder('b')
      // NOTE: bookings.resourceId is varchar while resources.id is uuid —
      // the join must compare as text or Postgres fails with
      // "operator does not exist: uuid = character varying".
      .leftJoin(BookableResource, 'r', 'r.id::text = b."resourceId"::text')
      .where('b.userId = :userId', { userId })
      .andWhere('b.paymentStatus = :paid', { paid: 'paid' })
      // Reviews-extra P2-1: a paid+confirmed FUTURE booking has not
      // delivered any service yet — reviewing it (then cancelling
      // for a refund) was a free fake-review mint. The booking must
      // be completed, or confirmed with its Cairo date/endTime
      // already past (the sweep auto-completes those, but review
      // eligibility must not wait on the sweep).
      .andWhere(
        "(b.status = 'completed' OR (b.status = 'confirmed' AND (b.date < :cairoToday OR (b.date = :cairoToday AND b.\"endTime\" <= :cairoNow))))",
        cairoDateTimeParts(),
      )
      .andWhere('(b.vendorId = :vendorId OR r.vendorId = :vendorId)', {
        vendorId,
      })
      .select('b.id')
      .getOne();
    return !!paidBooking;
  }

  /** Recompute the vendor's displayed rating from the reviews table
   *  (the single source of truth — never a browser-computed average). */
  async recomputeVendorRating(vendorId: string) {
    // P2-3: one atomic UPDATE … FROM (aggregate) — the old
    // COUNT/AVG-then-UPDATE pair let two concurrent writes leave
    // the older aggregate standing. Callers that also write the
    // review row hold the per-vendor advisory lock (submit/delete),
    // so the aggregate always settles on the final table state.
    if (typeof this.ds.query === 'function') {
      const rows = await this.ds.query<
        Array<{ ratingCount: number; ratingAvg: string }>
      >(
        `UPDATE vendors v
            SET "ratingCount" = sub.c, "ratingAvg" = sub.a
           FROM (SELECT COUNT(*)::int AS c,
                        ROUND(COALESCE(AVG(stars), 0), 2) AS a
                   FROM reviews WHERE "vendorId" = $1::text) sub
          WHERE v.id = $1::uuid
          RETURNING v."ratingCount" AS "ratingCount",
                    v."ratingAvg" AS "ratingAvg"`,
        [vendorId],
      );
      if (rows?.length) {
        return {
          ratingAvg: Number(rows[0].ratingAvg) || 0,
          ratingCount: Number(rows[0].ratingCount) || 0,
        };
      }
      // Vendor row gone: fall through to the aggregate-only answer.
    }
    const row = await this.reviews
      .createQueryBuilder('r')
      .select('COUNT(*)', 'count')
      .addSelect('COALESCE(AVG(r.stars), 0)', 'avg')
      .where('r.vendorId = :vendorId', { vendorId })
      .getRawOne<{ count: string; avg: string }>();
    const count = Number(row?.count ?? 0);
    const avg = Math.round(Number(row?.avg ?? 0) * 100) / 100;
    await this.vendors.update(
      { id: vendorId },
      { ratingCount: count, ratingAvg: avg },
    );
    return { ratingAvg: avg, ratingCount: count };
  }

  /** Same atomic recompute on a transaction manager (the caller
   *  holds the per-vendor advisory lock inside that transaction). */
  private async recomputeVendorRatingTx(
    tx: {
      query: <T>(sql: string, params?: unknown[]) => Promise<T>;
    },
    vendorId: string,
  ) {
    const rows = await tx.query<
      Array<{ ratingCount: number; ratingAvg: string }>
    >(
      `UPDATE vendors v
          SET "ratingCount" = sub.c, "ratingAvg" = sub.a
         FROM (SELECT COUNT(*)::int AS c,
                      ROUND(COALESCE(AVG(stars), 0), 2) AS a
                 FROM reviews WHERE "vendorId" = $1::text) sub
        WHERE v.id = $1::uuid
        RETURNING v."ratingCount" AS "ratingCount",
                  v."ratingAvg" AS "ratingAvg"`,
      [vendorId],
    );
    return {
      ratingAvg: Number(rows?.[0]?.ratingAvg) || 0,
      ratingCount: Number(rows?.[0]?.ratingCount) || 0,
    };
  }

  /** Final-audit W5 (§10 item 3 / 4.17) — owner-triggered recompute of
   *  one vendor's displayed rating from the reviews table. The review
   *  flow itself recomputes on every write, but a stale aggregate can
   *  still sit in the row (the old seed wrote a 4.x average with zero
   *  reviews, e.g. a live fashion vendor at 4.6/0): with no reviews
   *  this writes 0/0, and the public read nulls the average for
   *  zero-review vendors. Owner-only (DB role admin, same guard as
   *  deleteReview — no route permission exists for this maintenance
   *  action) and audit-logged with before/after values. */
  async recomputeVendorRatingForOwner(admin: AuthedUser, vendorId: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    // P2-7: the grant is checked FOR THIS vendor — a scoped holder
    // of reviews.delete/admin.reports may no longer recompute any
    // other activity's rating by direct id.
    await assertOwnerOrGrantedForVendor(this.ds, admin, vendorId, [
      'reviews.delete',
      'admin.reports',
    ]);
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    const before = {
      ratingAvg: Number(vendor.ratingAvg) || 0,
      ratingCount: vendor.ratingCount || 0,
    };
    const rating = await this.recomputeVendorRating(vendorId);
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'rating.recomputed',
        resourceType: 'vendor',
        resourceId: vendorId,
        resourceName: vendor.nameAr ?? null,
        details: { before, after: rating },
      }),
    );
    return { vendorId, ...rating };
  }

  /** «اطلب أي حاجة» — تقييم المندوب بعد تسليم طلب مفتوح (إعادة
   *  استخدام تدفق التقييم الموجود: نفس بوابة canReview ونفس شكل
   *  الرد). الشروط: الطلب مفتوح + مسلَّم + ملك العميل، والمهمة لها
   *  مندوب مسند. تقييم واحد لكل طلب: التقييم التاني يحدّث نفس الصف
   *  (زي تقييم التاجر — تحديث مش تكرار). بلا إعادة حساب متوسط تاجر
   *  (مفيش تاجر هنا أصلًا). */
  /** Subs-wallet adv5 P2-5: Courier.ratingAvg recomputed from
   *  the reviews table on every courier-review write/delete
   *  (it was never recomputed — the displayed courier average
   *  was whatever seed/legacy value sat in the row). Courier
   *  has no ratingCount column; avg only, 0 when no reviews. */
  async recomputeCourierRating(courierId: string): Promise<number> {
    let avg = 0;
    try {
      const row = await this.reviews
        .createQueryBuilder('r')
        .select('COALESCE(AVG(r.stars), 0)', 'avg')
        .where('r.courierId = :courierId', { courierId })
        .getRawOne<{ avg: string }>();
      avg = Math.round(Number(row?.avg ?? 0) * 100) / 100;
    } catch {
      const rows = await this.reviews
        .find({ where: { courierId }, select: { stars: true } })
        .catch(() => [] as Review[]);
      avg = rows.length
        ? Math.round(
            (rows.reduce((a, x) => a + Number(x.stars), 0) / rows.length) * 100,
          ) / 100
        : 0;
    }
    await this.ds
      .getRepository(Courier)
      .update({ id: courierId }, { ratingAvg: avg })
      .catch(() => undefined);
    return avg;
  }

  private async submitCourierReview(
    user: User,
    orderId: string,
    stars: number,
    comment?: string,
  ) {
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const order = await this.orders.findOne({ where: { id: orderId } });
    if (
      !order ||
      !order.isOpenRequest ||
      order.userId !== user.id ||
      order.status !== 'delivered'
    ) {
      throw new ForbiddenException({
        code: 'NO_COMPLETED_TRANSACTION',
        message: 'التقييم محتاج طلب مفتوح بتاعك اتسلّم أصلًا',
      });
    }
    // Subs-wallet adv5 P2-5: deterministic pick — newest
    // delivery row for the order (deliveries.orderId is unique
    // today, but the read must not depend on that).
    const delivery = await this.deliveries.findOne({
      where: { orderId: order.id },
      order: { createdAt: 'DESC' },
    });
    if (!delivery?.courierId) {
      throw new ForbiddenException({
        code: 'NO_COMPLETED_TRANSACTION',
        message: 'التقييم محتاج طلب مفتوح بتاعك اتسلّم أصلًا',
      });
    }
    // P2-2: the courier himself (or the order's own vendor team —
    // open requests have none) never reviews his own delivery.
    const courierRow = await this.ds
      .getRepository(Courier)
      .findOne({ where: { id: delivery.courierId } })
      .catch(() => null);
    if (courierRow?.userId === user.id) {
      throw new ForbiddenException({
        code: 'SELF_REVIEW',
        message: 'ماينفعش تقيّم نفسك',
      });
    }
    const text = (comment ?? '').trim() || undefined;
    // P2-3: serialized upsert per order (advisory xact lock) +
    // the partial unique (userId, orderId) index as DB backstop —
    // two concurrent submits update one row, never duplicate/500.
    const upsert = async (
      find: () => Promise<Review | null>,
      save: (r: Review) => Promise<Review>,
      create: (x: Partial<Review>) => Review,
    ) => {
      const existing = await find();
      if (existing) {
        existing.stars = stars;
        existing.comment = text;
        existing.courierId = delivery.courierId;
        return { review: await save(existing), created: false };
      }
      return {
        review: await save(
          create({
            userId: user.id,
            vendorId: null,
            courierId: delivery.courierId,
            orderId: order.id,
            stars,
            comment: text,
          }),
        ),
        created: true,
      };
    };
    let review: Review;
    let created = false;
    if (typeof this.ds.transaction === 'function') {
      ({ review, created } = await this.ds.transaction(async (tx) => {
        await tx.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`review-order:${order.id}`],
        );
        return upsert(
          () =>
            tx.findOne(Review, {
              where: { userId: user.id, orderId: order.id },
            }),
          (r) => tx.save(Review, r),
          (x) => tx.create(Review, x),
        );
      }));
    } else {
      ({ review, created } = await upsert(
        () =>
          this.reviews.findOne({
            where: { userId: user.id, orderId: order.id },
          }),
        (r) => this.reviews.save(r),
        (x) => this.reviews.create(x),
      ));
    }
    const courierRatingAvg = await this.recomputeCourierRating(
      delivery.courierId,
    );
    // Subs-wallet adv5 P2-5: a NEW courier review notifies the
    // courier (edits stay silent, same rule as vendor reviews).
    if (created && courierRow?.userId) {
      await this.notify(
        courierRow.userId,
        'review',
        'تقييم جديد ليك كمندوب',
        `قيّمك «${user.fullName}» بـ ${stars} من 5 نجوم${text ? ` — «${text}»` : ''}`,
        {
          courierId: delivery.courierId,
          orderId: order.id,
          customerId: user.id,
          customerName: user.fullName,
          stars,
          reviewId: review.id,
          actorId: user.id,
        },
      ).catch(() => undefined);
    }
    return {
      created,
      review: presentReview(review, user.fullName, { includeIds: true }),
      courierId: delivery.courierId,
      courierRatingAvg,
      orderId: order.id,
    };
  }

  /** F32 delivery (restored) — automatic rating prompt state for one
   *  of the caller's orders: eligible only when the order is
   *  delivered, not yet reviewed from its prompt, and reviews are
   *  not disabled for the account. Another customer's order (or an
   *  open request, which rates the courier instead) is never
   *  eligible and leaks nothing beyond that. */
  async reviewPromptForOrder(userId: string, orderId: string) {
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const order = await this.orders.findOne({ where: { id: orderId } });
    if (
      !order ||
      order.userId !== userId ||
      order.isOpenRequest ||
      !order.vendorId
    ) {
      throw new NotFoundException('الطلب غير موجود');
    }
    const user = await this.users.findOne({ where: { id: userId } });
    const vendor = await this.vendors.findOne({
      where: { id: order.vendorId },
    });
    const existing = await this.reviews.findOne({
      where: { userId, vendorId: order.vendorId },
    });
    return {
      orderId: order.id,
      vendorId: order.vendorId,
      vendorName: vendor?.nameAr ?? null,
      eligible: isReviewPromptEligible(
        order,
        userToggleAllowed(user?.canReview, user?.canReviewExpiresAt),
      ),
      alreadyReviewedForOrder: !!order.reviewSubmittedAt,
      completed: isOrderReviewComplete(order),
      currentStars: existing?.stars ?? null,
    };
  }

  async listReviews(
    vendorId: string,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // Subs-wallet adv5 P2-6: a pending/rejected activity is not
    // public — its reviews must not leak by direct id. A
    // suspended (previously approved) activity keeps its public
    // review history readable.
    if (vendor.status === 'pending' || vendor.status === 'rejected')
      throw new NotFoundException('النشاط غير موجود');
    // P2-6: bounded public list (default 100, max 500) — the whole
    // reviews table never rides in one unauthenticated response.
    const { take, skip } = parsePagination(page, 100, 500);
    const rows = await this.reviews.find({
      where: { vendorId },
      order: { createdAt: 'DESC' },
      take,
      skip,
    });
    const names = new Map<string, string>();
    if (rows.length) {
      const users = await this.users.findBy({
        id: In(rows.map((r) => r.userId)),
      });
      users.forEach((u) => names.set(u.id, u.fullName));
    }
    return {
      vendorId,
      // Subs-wallet adv5 P2-6: never show a raw average with
      // zero reviews (stale seed 4.6/0 read as a real rating).
      ratingAvg:
        (vendor.ratingCount || 0) === 0 ? null : Number(vendor.ratingAvg) || 0,
      ratingCount: vendor.ratingCount || 0,
      reviews: rows.map((r) =>
        presentReview(r, names.get(r.userId) ?? 'مستخدم'),
      ),
    };
  }

  /** «اطلب أي حاجة» — قراءة تقييمات طلب مفتوح واحد: تقييم
   *  المندوب بعد التسليم. Stage6 residual note 3: party-only
   *  (order customer / rated courier / platform owner), NOT
   *  public like the vendor storefront list — the row names the
   *  customer in full next to one specific order, and a public
   *  200/404 was an existence oracle for open-request orders.
   *  Off-party/guest/unknown viewer gets the exact unknown-order
   *  404. The courier's public ratingAvg aggregate is unaffected. */
  async listOrderReviews(orderId: string, viewerId?: string | null) {
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const order = await this.orders.findOne({ where: { id: orderId } });
    if (!order || !order.isOpenRequest)
      throw new NotFoundException('الطلب غير موجود');
    const delivery = await this.deliveries.findOne({
      where: { orderId: order.id },
      order: { createdAt: 'DESC' },
    });
    const courierRow = delivery?.courierId
      ? await this.ds
          .getRepository(Courier)
          .findOne({ where: { id: delivery.courierId } })
          .catch(() => null)
      : null;
    const viewer = viewerId
      ? await this.users.findOne({ where: { id: viewerId } })
      : null;
    if (
      !isOrderReviewParty(
        viewerId,
        order.userId,
        courierRow?.userId,
        isPlatformOwnerIdentity(viewer),
      )
    )
      throw new NotFoundException('الطلب غير موجود');
    const rows = await this.reviews.find({
      where: { orderId },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    const names = new Map<string, string>();
    if (rows.length) {
      const users = await this.users.findBy({
        id: In(rows.map((r) => r.userId)),
      });
      users.forEach((u) => names.set(u.id, u.fullName));
    }
    return {
      orderId,
      reviews: rows.map((r) =>
        presentReview(r, names.get(r.userId) ?? 'مستخدم'),
      ),
    };
  }

  private limiter?: SharedLimiter;
  async submitReview(userId: string, dto: CreateReviewDto) {
    // Team Q: per-user review cap (create+edit; rating-spam guard).
    // Phase6: shared across replicas when SCALE_RATE_LIMIT_REDIS on.
    this.limiter ??= sharedLimiter();
    if (!(await this.limiter.reserve(`review:${userId}`, 30, 60 * 60 * 1000))) {
      throw new HttpException(
        'تقييمات كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
        429,
      );
    }
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw new ForbiddenException('المستخدم غير موجود');
    await assertOwnerOptionEnabled(
      this.ds.getRepository(AppConfig),
      'reviews_new',
    );
    if (!userToggleAllowed(user.canReview, user.canReviewExpiresAt)) {
      throw new ForbiddenException({
        code: 'REVIEWS_DISABLED',
        message: 'التقييمات موقوفة لحسابك من مالك المنصة',
      });
    }
    // «اطلب أي حاجة» — تقييم المندوب عن طلب مفتوح مسلَّم: vendorId
    // أو orderId، مش الاتنين. بوابة إتمام المعاملة هنا هي الطلب
    // المفتوح نفسه (مسلَّم + ملك العميل) — بلا تاجر أصلًا.
    // Subs-wallet adv5 P2-7: promptOrderId with orderId was
    // silently ignored — refuse the ambiguous combination.
    if (dto.orderId && dto.promptOrderId) {
      throw new BadRequestException(
        'ابعت معرّف الطلب أو طلب التقييم التلقائي، مش الاتنين',
      );
    }
    if (dto.orderId) {
      if (dto.vendorId) {
        throw new BadRequestException(
          'ابعت معرّف النشاط أو معرّف الطلب، مش الاتنين',
        );
      }
      return this.submitCourierReview(
        user,
        dto.orderId,
        dto.stars,
        dto.comment,
      );
    }
    if (!dto.vendorId) {
      throw new BadRequestException('معرّف النشاط أو معرّف الطلب إجباري');
    }
    // R55: a non-UUID vendorId must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // F32 delivery (restored) — prompt submit: the order must be the
    // caller's, for THIS vendor, delivered, and not already reviewed
    // from its prompt (one prompt per order; a later order prompts
    // again and updates the same Review row below).
    let promptOrder: Order | null = null;
    if (dto.promptOrderId) {
      if (!UUID_RE.test(dto.promptOrderId))
        throw new NotFoundException('الطلب غير موجود');
      promptOrder = await this.orders.findOne({
        where: { id: dto.promptOrderId },
      });
      if (
        !promptOrder ||
        promptOrder.userId !== userId ||
        promptOrder.vendorId !== dto.vendorId
      ) {
        throw new NotFoundException('الطلب غير موجود');
      }
      if (!isOrderReviewComplete(promptOrder)) {
        throw new BadRequestException({
          code: 'ORDER_NOT_DELIVERED',
          message: 'التقييم محتاج طلب اتسلّم أصلًا',
        });
      }
      if (promptOrder.reviewSubmittedAt) {
        throw new BadRequestException({
          code: 'ALREADY_REVIEWED_FOR_ORDER',
          message: 'الطلب ده اتقيّم أصلًا',
        });
      }
    }
    // P2-2: the activity's owner / active team members never review
    // their own activity (the self-order block only checked the
    // owner, so an employee could order, receive, and 5-star it).
    if (vendor.ownerId === userId) {
      throw new ForbiddenException({
        code: 'SELF_REVIEW',
        message: 'ماينفعش تقيّم نشاطك أنت',
      });
    }
    const teamRow = await this.ds
      .getRepository(VendorTeamMember)
      .findOne({ where: { vendorId: dto.vendorId, userId } })
      .catch(() => null);
    if (teamMembershipActive(teamRow)) {
      throw new ForbiddenException({
        code: 'SELF_REVIEW',
        message: 'ماينفعش تقيّم النشاط اللي بتشتغل فيه',
      });
    }
    if (!(await this.hasCompletedTransaction(userId, dto.vendorId))) {
      throw new ForbiddenException({
        code: 'NO_COMPLETED_TRANSACTION',
        message: 'التقييم محتاج معاملة مكتملة مع النشاط ده',
      });
    }
    const comment = (dto.comment ?? '').trim() || undefined;
    // P2-3: serialized upsert + recompute per vendor (advisory xact
    // lock) — concurrent first reviews update one row and settle
    // the aggregate on the final state, never a unique-index 500
    // or a stale average. The prompt stamp rides the same tx.
    const writeReview = async (
      find: () => Promise<Review | null>,
      save: (r: Review) => Promise<Review>,
      create: (x: Partial<Review>) => Review,
      stampPrompt: () => Promise<void>,
      recompute: () => Promise<{ ratingAvg: number; ratingCount: number }>,
    ) => {
      const existing = await find();
      let row: Review;
      let wasCreated = false;
      if (existing) {
        existing.stars = dto.stars;
        existing.comment = comment;
        row = await save(existing);
      } else {
        row = await save(
          create({
            userId,
            vendorId: dto.vendorId,
            stars: dto.stars,
            comment,
          }),
        );
        wasCreated = true;
      }
      if (promptOrder) await stampPrompt();
      const rating = await recompute();
      return { review: row, created: wasCreated, rating };
    };
    let review: Review;
    let created = false;
    let rating: { ratingAvg: number; ratingCount: number };
    if (typeof this.ds.transaction === 'function') {
      ({ review, created, rating } = await this.ds.transaction(async (tx) => {
        await tx.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`review-vendor:${dto.vendorId}`],
        );
        // Re-check the prompt stamp under the lock: a concurrent
        // prompt submit for the same order must not double-stamp.
        if (promptOrder) {
          const fresh = await tx.findOne(Order, {
            where: { id: promptOrder.id },
          });
          if (fresh?.reviewSubmittedAt) {
            throw new BadRequestException({
              code: 'ALREADY_REVIEWED_FOR_ORDER',
              message: 'الطلب ده اتقيّم أصلًا',
            });
          }
        }
        return writeReview(
          () =>
            tx.findOne(Review, {
              where: { userId, vendorId: dto.vendorId },
            }),
          (r) => tx.save(Review, r),
          (x) => tx.create(Review, x),
          async () => {
            await tx.update(
              Order,
              { id: promptOrder!.id },
              { reviewSubmittedAt: new Date() },
            );
          },
          () => this.recomputeVendorRatingTx(tx, dto.vendorId!),
        );
      }));
    } else {
      ({ review, created, rating } = await writeReview(
        () =>
          this.reviews.findOne({
            where: { userId, vendorId: dto.vendorId },
          }),
        (r) => this.reviews.save(r),
        (x) => this.reviews.create(x),
        async () => {
          promptOrder!.reviewSubmittedAt = new Date();
          await this.orders.save(promptOrder!);
        },
        () => this.recomputeVendorRating(dto.vendorId!),
      ));
    }
    // F32 (notifs-matrix): a NEW review is an event for the vendor —
    // tell him who rated him and how many stars (edits stay silent).
    if (created) {
      await this.notify(
        vendor.ownerId,
        'review',
        'تقييم جديد لنشاطك',
        `قيّم «${user.fullName}» نشاط «${vendor.nameAr}» بـ ${dto.stars} من 5 نجوم${comment ? ` — «${comment}»` : ''}`,
        {
          vendorId: dto.vendorId,
          merchantName: vendor.nameAr,
          customerId: userId,
          customerName: user.fullName,
          stars: dto.stars,
          reviewId: review.id,
          actorId: userId,
        },
      );
      await notifyVendorTeamWithPermShared(
        this.ds,
        (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
        vendor,
        ['vendors.view'],
        'review',
        'تقييم جديد لنشاطكم',
        `قيّم «${user.fullName}» نشاط «${vendor.nameAr}» بـ ${dto.stars} من 5 نجوم`,
        {
          vendorId: dto.vendorId,
          merchantName: vendor.nameAr,
          customerId: userId,
          stars: dto.stars,
          reviewId: review.id,
        },
        userId,
      );
    }
    return {
      created,
      review: presentReview(review, user.fullName, { includeIds: true }),
      reviewedOrderId: promptOrder ? promptOrder.id : null,
      ...rating,
    };
  }
}

@Controller('reviews')
export class ReviewsController {
  constructor(private svc: ReviewsService) {}

  /** Vendor reviews are a public storefront read; ?orderId= (the
   *  courier review of one open-request order) is party-only —
   *  OptionalJwtGuard resolves the viewer when a token rides
   *  along, guests/strangers get the unknown-order 404.
   *  400 without vendorId/orderId, 404 for an unknown vendor/order. */
  @UseGuards(OptionalJwtGuard)
  @Get()
  list(
    @CurrentUser() u?: AuthedUser,
    @Query('vendorId') vendorId?: string,
    @Query('orderId') orderId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    if (orderId && typeof orderId === 'string')
      return this.svc.listOrderReviews(orderId, u?.id ?? null);
    if (!vendorId || typeof vendorId !== 'string')
      throw new BadRequestException('حدّد النشاط في الطلب الأول');
    return this.svc.listReviews(vendorId, { limit, offset, page });
  }

  /** F32 delivery (restored) — automatic rating prompt state for a
   *  delivered order (customer-only; see reviewPromptForOrder). */
  @UseGuards(JwtAuthGuard)
  @Get('prompt')
  prompt(@Query('orderId') orderId: string, @CurrentUser() u: AuthedUser) {
    if (!orderId || typeof orderId !== 'string')
      throw new BadRequestException('حدّد الطلب في الطلب الأول');
    return this.svc.reviewPromptForOrder(u.id, orderId);
  }

  /** One review per customer per vendor (update, not duplicate).
   *  200 on create and on update (the body carries `created`). */
  @UseGuards(JwtAuthGuard)
  @Post()
  @HttpCode(200)
  submit(
    @Body(new ValidationPipe({ whitelist: true, transform: true }))
    dto: CreateReviewDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.submitReview(u.id, dto);
  }

  /** R64 (D1-1) — owner-only hard delete of one review. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('reviews.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteReview(id, u);
  }

  /** Final-audit W5 (§10 item 3) — owner-only recompute of one
   *  vendor's displayed rating from the reviews table (fixes a stale
   *  aggregate such as 4.6 with 0 reviews). 200 like the submit route
   *  (Nest's POST default is 201). */
  @UseGuards(JwtAuthGuard)
  @Post(':vendorId/recompute')
  @HttpCode(200)
  recompute(@Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser) {
    return this.svc.recomputeVendorRatingForOwner(u, vendorId);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      Review,
      User,
      Vendor,
      Order,
      Booking,
      BookableResource,
      AuditLog,
      Notification,
      Delivery,
    ]),
  ],
  controllers: [ReviewsController],
  providers: [ReviewsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
