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
import { Repository, In, DataSource } from 'typeorm';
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
} from '../entities';
import { assertOwnerOptionEnabled } from '../owner-options';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import { JwtAuthGuard, CurrentUser } from '../common';
import { userToggleAllowed } from '../grant-duration';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
} from '../rbac';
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

function presentReview(r: Review, customerName: string) {
  return {
    id: r.id,
    vendorId: r.vendorId ?? null,
    stars: r.stars,
    comment: r.comment ?? null,
    customerName,
    // «اطلب أي حاجة» — تقييم المندوب: المندوب المقيَّم والطلب.
    courierId: r.courierId ?? null,
    orderId: r.orderId ?? null,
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

  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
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
    // Own-activity delegation: explicit reviews.delete team grant at
    // THIS review's vendor passes; a courier review (vendor-less)
    // or another activity = 403. Owner / platform delegate unchanged.
    await assertOwnerOrGrantedForVendor(this.ds, admin, r.vendorId ?? null, [
      'reviews.delete',
    ]);
    const { vendorId, userId, stars } = r;
    await this.reviews.remove(r);
    // «اطلب أي حاجة»: تقييم مندوب بلا تاجر — مفيش متوسط تاجر يُعاد حسابه.
    if (vendorId) await this.recomputeVendorRating(vendorId);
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
    const deliveredOrder = await this.orders.findOne({
      where: { userId, vendorId, status: 'delivered' },
    });
    if (deliveredOrder) return true;
    const paidBooking = await this.bookings
      .createQueryBuilder('b')
      // NOTE: bookings.resourceId is varchar while resources.id is uuid —
      // the join must compare as text or Postgres fails with
      // "operator does not exist: uuid = character varying".
      .leftJoin(BookableResource, 'r', 'r.id::text = b.resourceId')
      .where('b.userId = :userId', { userId })
      .andWhere('b.paymentStatus = :paid', { paid: 'paid' })
      .andWhere('b.status IN (:...st)', { st: ['confirmed', 'completed'] })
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
    await this.assertOwner(admin, 'reviews.delete', 'admin.reports');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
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
    const delivery = await this.deliveries.findOne({
      where: { orderId: order.id },
    });
    if (!delivery?.courierId) {
      throw new ForbiddenException({
        code: 'NO_COMPLETED_TRANSACTION',
        message: 'التقييم محتاج طلب مفتوح بتاعك اتسلّم أصلًا',
      });
    }
    const text = (comment ?? '').trim() || undefined;
    const existing = await this.reviews.findOne({
      where: { userId: user.id, orderId: order.id },
    });
    let review: Review;
    let created = false;
    if (existing) {
      existing.stars = stars;
      existing.comment = text;
      review = await this.reviews.save(existing);
    } else {
      review = await this.reviews.save(
        this.reviews.create({
          userId: user.id,
          vendorId: null,
          courierId: delivery.courierId,
          orderId: order.id,
          stars,
          comment: text,
        }),
      );
      created = true;
    }
    return {
      created,
      review: presentReview(review, user.fullName),
      courierId: delivery.courierId,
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

  async listReviews(vendorId: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    const rows = await this.reviews.find({
      where: { vendorId },
      order: { createdAt: 'DESC' },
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
      ratingAvg: Number(vendor.ratingAvg) || 0,
      ratingCount: vendor.ratingCount || 0,
      reviews: rows.map((r) =>
        presentReview(r, names.get(r.userId) ?? 'مستخدم'),
      ),
    };
  }

  /** «اطلب أي حاجة» — قراءة تقييمات طلب مفتوح واحد (عامة، بلا
   *  توكن — زي قائمة تقييمات التاجر): تقييم المندوب بعد التسليم. */
  async listOrderReviews(orderId: string) {
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const order = await this.orders.findOne({ where: { id: orderId } });
    if (!order || !order.isOpenRequest)
      throw new NotFoundException('الطلب غير موجود');
    const rows = await this.reviews.find({
      where: { orderId },
      order: { createdAt: 'DESC' },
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
    // لا تقييم النفس (P1-6): صاحب النشاط لا يقيّم نشاطه حتى لو
    // عنده معاملة مكتملة قديمة معه.
    if (vendor.ownerId === userId) {
      throw new ForbiddenException({
        code: 'SELF_REVIEW',
        message: 'ماينفعش تقيّم نشاطك بنفسك',
      });
    }
    if (!(await this.hasCompletedTransaction(userId, dto.vendorId))) {
      throw new ForbiddenException({
        code: 'NO_COMPLETED_TRANSACTION',
        message: 'التقييم محتاج معاملة مكتملة مع النشاط ده',
      });
    }
    const comment = (dto.comment ?? '').trim() || undefined;
    const existing = await this.reviews.findOne({
      where: { userId, vendorId: dto.vendorId },
    });
    let review: Review;
    let created = false;
    if (existing) {
      existing.stars = dto.stars;
      existing.comment = comment;
      review = await this.reviews.save(existing);
    } else {
      review = await this.reviews.save(
        this.reviews.create({
          userId,
          vendorId: dto.vendorId,
          stars: dto.stars,
          comment,
        }),
      );
      created = true;
    }
    if (promptOrder) {
      promptOrder.reviewSubmittedAt = new Date();
      await this.orders.save(promptOrder);
    }
    const rating = await this.recomputeVendorRating(dto.vendorId);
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
      review: presentReview(review, user.fullName),
      reviewedOrderId: promptOrder ? promptOrder.id : null,
      ...rating,
    };
  }
}

@Controller('reviews')
export class ReviewsController {
  constructor(private svc: ReviewsService) {}

  /** Public read — guests see the same reviews as everyone else.
   *  400 without vendorId/orderId, 404 for an unknown vendor/order.
   *  ?orderId= يقرأ تقييم المندوب عن طلب «اطلب أي حاجة» مفتوح. */
  @Get()
  list(
    @Query('vendorId') vendorId?: string,
    @Query('orderId') orderId?: string,
  ) {
    if (orderId && typeof orderId === 'string')
      return this.svc.listOrderReviews(orderId);
    if (!vendorId || typeof vendorId !== 'string')
      throw new BadRequestException('حدّد النشاط في الطلب الأول');
    return this.svc.listReviews(vendorId);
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
