// Reports / moderation (R35, D-75): user reports (بلاغات) about an ad
// or about a vendor's content, plus the owner's review actions.
// Before R35 no backend reports endpoint existed at all — the frontend
// kept reports in S.reports (local only), so a report filed on one
// device never reached the owner, and owner actions (ban / disable /
// dismiss) never touched the server. Now:
//   POST /reports            any signed-in user (kind 'ad' | 'content')
//   GET  /reports            user_reports.view (NOT admin.reports:
//                            financial-report readers must not moderate)
//   POST /reports/:id/action user_reports.manage: ban | disable | dismiss
// Effects are server-side: 'ban' sets the ad 'banned' (and, with
// banOwner, all of the advertiser's other ads); 'disable' suspends
// the vendor (same as PATCH /vendors/:id/active {active:false});
// 'dismiss' only closes the report. Every action is audit-logged
// and the owner is notified when a report is filed.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ValidationPipe,
  HttpException,
} from '@nestjs/common';
import { prepareNotification, reportActionAr } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import {
  IsString,
  IsIn,
  IsOptional,
  IsBoolean,
  MaxLength,
} from 'class-validator';
import {
  Report,
  AdCampaign,
  Vendor,
  User,
  Notification,
  AuditLog,
  Subscription,
  AdPayment,
  Category,
} from '../entities';
import {
  applyAdReview,
  applyAdReviewInTx,
  isMergedAdsVendor,
} from '../ad-review-tx';
import type {
  EntityManager,
  EntityTarget,
  ObjectLiteral,
} from 'typeorm';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import { JwtAuthGuard, CurrentUser, cairoDayStr } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  isManagerOf,
  assertNotSelfDealing,
} from '../rbac';
import { shouldSuppressFrozenNotification } from '../commission-freeze';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Scalar text: strings/numbers/booleans stringify, objects never
 *  become '[object Object]' (quality batch 12). */
function scalarText(v: unknown): string {
  return typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'boolean' ||
    typeof v === 'bigint'
    ? String(v)
    : '';
}

export class CreateReportDto {
  @IsIn(['ad', 'content']) kind!: 'ad' | 'content';
  @IsString() @MaxLength(128) targetId!: string;
  @IsOptional() @IsString() @MaxLength(255) targetLabel?: string;
  @IsString() @MaxLength(2000) reason!: string;
}

export class ActionReportDto {
  @IsIn(['ban', 'disable', 'dismiss']) action!: 'ban' | 'disable' | 'dismiss';
  @IsOptional() @IsBoolean() banOwner?: boolean;
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
}

function presentReport(r: Report) {
  return {
    id: r.id,
    no: r.no,
    kind: r.kind,
    targetId: r.targetId,
    targetLabel: r.targetLabel ?? null,
    reason: r.reason,
    reporterId: r.reporterId,
    reporterName: r.reporterName,
    by: r.reporterName,
    status: r.status,
    actionTaken: r.actionTaken ?? null,
    actionBy: r.actionBy ?? null,
    actionNote: r.actionNote ?? null,
    // R4-D426: تاريخ عرض البلاغ بيوم القاهرة لا UTC.
    time: r.createdAt ? cairoDayStr(new Date(r.createdAt)) : null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

@Injectable()
export class ReportsService {
  constructor(
    private push: PushService,
    @InjectRepository(Report) private reports: Repository<Report>,
    @InjectRepository(AdCampaign) private ads: Repository<AdCampaign>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectDataSource() private ds: DataSource,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
  ) {}

  private async notifyAdmins(
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    for (const a of admins) {
      await this.notify(a.id, type, titleAr, bodyAr, data);
    }
  }

  /** F32 (notifs-matrix): single-user notification with the same
   *  sender derivation + best-effort push as the other modules'
   *  notify(). Reports had only notifyAdmins, so the reporter could
   *  never be told the outcome of his own report. */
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
        d.customerId != null &&
        scalarText(d.customerId) === userId &&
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
    // F32 (notifs-matrix) — every bell row ALSO gets a best-effort web
    // push (commerce had this since R60; the other modules only wrote
    // the in-app row). Failure isolation is MANDATORY: a push failure —
    // including unconfigured VAPID (sendToUser throws 503) — must NEVER
    // fail the transition that called notify. Swallow everything.
    const oid = scalarText(data.orderId);
    const bid = scalarText(data.bookingId);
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

  private limiter?: SharedLimiter;
  async createReport(user: AuthedUser, dto: CreateReportDto) {
    const reason = (dto.reason ?? '').trim();
    if (!reason) throw new BadRequestException('السبب إجباري');
    const targetId = (dto.targetId ?? '').trim();
    if (!targetId) throw new BadRequestException('حدّد الهدف الأول');
    // adv5 admin P2-2: targetLabel came from the reporter and was
    // stored/shown/notified verbatim — a report about vendor A
    // could be labelled vendor B. The label is always the record's.
    let label: string | null = null;
    const targetOwnerIds: string[] = [];
    if (dto.kind === 'ad') {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          targetId,
        )
      ) {
        throw new BadRequestException('معرّف الإعلان غير صحيح');
      }
      const ad = await this.ads.findOne({ where: { id: targetId } });
      if (!ad) throw new NotFoundException('الإعلان غير موجود');
      label = ad.titleAr;
      if (ad.createdById) targetOwnerIds.push(ad.createdById);
      const adVendor = ad.vendorId
        ? await this.vendors.findOne({ where: { id: ad.vendorId } })
        : null;
      // The merged classifieds activity is platform-owned; its
      // owner reporting a resident ad is moderation, not self-report.
      // adv8 P2-6: merged = name AND classifieds category (the rule
      // everywhere else) — a same-named vendor in another section is
      // a real advertiser and may not report his own ad.
      if (
        adVendor &&
        !(
          typeof this.ds?.getRepository === 'function' &&
          (await isMergedAdsVendor(
            {
              getRepository: (e: EntityTarget<ObjectLiteral>) =>
                this.ds.getRepository(e),
            } as never,
            adVendor,
          ))
        )
      )
        targetOwnerIds.push(adVendor.ownerId);
    } else {
      // R55: a non-UUID targetId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(targetId))
        throw new NotFoundException('النشاط غير موجود');
      const v = await this.vendors.findOne({ where: { id: targetId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      label = v.nameAr;
      targetOwnerIds.push(v.ownerId);
    }
    // adv7 P2-5: no reporting your own ad/activity, and no second
    // open report on the same target from the same user (the open
    // one is returned idempotently, no fresh admin notification).
    if (targetOwnerIds.includes(user.id)) {
      throw new BadRequestException('ماينفعش تبلّغ عن إعلانك أو نشاطك أنت');
    }
    const openDup = await this.reports.findOne({
      where: {
        reporterId: user.id,
        kind: dto.kind,
        targetId,
        status: 'new',
      },
    });
    if (openDup) return { ...presentReport(openDup), deduped: true };
    // Team Q: per-user report cap (owner-notification spam guard),
    // reserved only for a valid, non-duplicate report so junk and
    // repeats never consume the quota. Phase6: shared limiter.
    this.limiter ??= sharedLimiter();
    if (
      !(await this.limiter.reserve(`report:${user.id}`, 10, 60 * 60 * 1000))
    ) {
      throw new HttpException(
        'بلاغات كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
        429,
      );
    }
    const reporter = await this.users.findOne({ where: { id: user.id } });
    // adv5 P2-2: RP-(101+count) duplicated under concurrency and
    // after deletions. Mint under an advisory lock from the max
    // existing number; UQ_reports_no is the DB backstop.
    const mint = async (): Promise<{ report: Report; deduped: boolean }> => {
      const run = async (
        repo: Repository<Report>,
        query?: (sql: string, params?: unknown[]) => Promise<unknown>,
      ): Promise<Report> => {
        let next = 101;
        if (query) {
          const rows = (await query(
            `SELECT COALESCE(MAX(NULLIF(regexp_replace(no, '\\D', '', 'g'), '')::bigint), 100) AS mx FROM user_reports`,
          )) as { mx: string | number }[];
          next = Math.max(101, Number(rows?.[0]?.mx ?? 100) + 1);
        } else {
          const all = await repo.find({ select: { no: true } });
          for (const x of all) {
            const n = parseInt(String(x.no).replace(/\D/g, ''), 10);
            if (Number.isFinite(n) && n >= next) next = n + 1;
          }
        }
        return repo.save(
          repo.create({
            no: 'RP-' + next,
            kind: dto.kind,
            targetId,
            targetLabel: label,
            reason,
            reporterId: user.id,
            reporterName: reporter?.fullName ?? 'مستخدم',
            status: 'new',
          }),
        );
      };
      if (typeof this.ds?.transaction === 'function') {
        return this.ds.transaction(async (tx) => {
          // adv8 P2-6: the open-duplicate check is re-run INSIDE
          // the transaction under a per-(reporter,kind,target)
          // advisory lock — two concurrent submits used to both
          // pass the pre-check and create two open reports + two
          // admin notifications. UQ_reports_open_dup is the DB
          // backstop. Lock order: dup lock, then number lock.
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `user-report-open:${user.id}:${dto.kind}:${targetId}`,
          ]);
          const racedDup = await tx.getRepository(Report).findOne({
            where: {
              reporterId: user.id,
              kind: dto.kind,
              targetId,
              status: 'new',
            },
          });
          if (racedDup) return { report: racedDup, deduped: true };
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            'user-report-number',
          ]);
          const report = await run(tx.getRepository(Report), (sql, params) =>
            tx.query(sql, params),
          );
          return { report, deduped: false };
        });
      }
      return { report: await run(this.reports), deduped: false };
    };
    const { report: r, deduped: mintDeduped } = await mint();
    if (mintDeduped) return { ...presentReport(r), deduped: true };
    await this.notifyAdmins(
      'report',
      'بلاغ جديد بانتظار مراجعتك',
      `بلاغ عن «${label}» — ${reason}`,
      {
        reportId: r.id,
        kind: r.kind,
        targetId,
        no: r.no,
        customerId: user.id,
        customerName: reporter?.fullName ?? null,
      },
    );
    return presentReport(r);
  }

  async listReports(
    status?: string,
    page?: { limit?: string | number; offset?: string | number },
  ) {
    // adv7 P2-5: an unknown status filter used to fall through to
    // NO filter (the whole list) — a typo read as "everything".
    if (status && !['new', 'actioned', 'dismissed'].includes(status)) {
      throw new BadRequestException(
        'حالة البلاغ لازم تكون: جديد أو تم اتخاذ إجراء أو مرفوض',
      );
    }
    const where = status ? { status: status as Report['status'] } : {};
    // adv5 P2-2: unbounded list (reporterId + reason for every
    // report ever). Paged, default 100 / cap 500 like other lists.
    const limitRaw = parseInt(String(page?.limit ?? ''), 10);
    const offsetRaw = parseInt(String(page?.offset ?? ''), 10);
    const take = Number.isFinite(limitRaw)
      ? Math.min(500, Math.max(1, limitRaw))
      : 100;
    const skip = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
    const rows = await this.reports.find({
      where,
      order: { createdAt: 'DESC' },
      take,
      skip,
    });
    return rows.map(presentReport);
  }

  async actionReport(id: string, user: AuthedUser, dto: ActionReportDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('التقرير غير موجود');
    const r = await this.reports.findOne({ where: { id } });
    if (!r) throw new NotFoundException('التقرير غير موجود');
    if (r.status !== 'new') throw new ConflictException('البلاغ ده اتحسم أصلًا');
    const note = (dto.note ?? '').trim() || undefined;
    let affected: Record<string, unknown> = {};
    // حماية التسلسل/تضارب المصالح: حامل user_reports.manage لا
    // يحسم بلاغًا على نشاطه هو ولا على نشاط مديره (صاحب النشاط
    // الذي هو عضو فريقه / سلسلة مديريه) — الحظر/التعطيل سلطة
    // على صاحب النشاط نفسه.
    // Task C: dismiss is a decision too — the conflict check covers
    // every action, and the reporter may not decide his own report.
    await assertNotSelfDealing(this.ds, user, r.reporterId);
    {
      // adv8 P1-3: the ad's CREATOR may not decide a report on his
      // own ad (dismiss included) — a resident ad sits under the
      // platform-owned merged activity, so the vendor-owner check
      // below never saw him. Same rule reviewAd applies.
      const targetAd =
        r.kind === 'ad'
          ? await this.ads.findOne({ where: { id: r.targetId } })
          : null;
      if (targetAd)
        await assertNotSelfDealing(this.ds, user, targetAd.createdById);
      const targetVendorId =
        r.kind === 'content' ? r.targetId : targetAd?.vendorId;
      const targetVendor = targetVendorId
        ? await this.vendors.findOne({ where: { id: targetVendorId } })
        : null;
      if (targetVendor && targetVendor.ownerId === user.id) {
        throw new ForbiddenException('ماينفعش تحسم بلاغًا على نشاطك أنت');
      }
      if (
        targetVendor &&
        (await isManagerOf(this.ds, user.id, targetVendor.ownerId))
      ) {
        throw new ForbiddenException(
          'ممنوع تحسم بلاغًا على نشاط مديرك — حماية التسلسل',
        );
      }
    }
    if (dto.action === 'ban' && r.kind !== 'ad')
      throw new BadRequestException('الحظر لبلاغات الإعلانات بس');
    if (dto.action === 'disable' && r.kind !== 'content')
      throw new BadRequestException('التعطيل لبلاغات المحتوى بس');
    // adv7 P1-1/P2-5: target existence is proven BEFORE the claim,
    // and claim + effect + audit commit in ONE transaction — a
    // deleted target or a failed effect can no longer leave the
    // report 'actioned' with no effect and re-decision 409ing.
    // Ban goes through the shared ad-review core, so the ledger
    // row is reversed and paymentStatus leaves 'verified' exactly
    // like reviewAd(banned) — finance report and ledger agree.
    if (dto.action === 'ban') {
      const preAd = await this.ads.findOne({ where: { id: r.targetId } });
      if (!preAd) throw new NotFoundException('الإعلان غير موجود');
    }
    if (dto.action === 'disable') {
      const preVendor = await this.vendors.findOne({
        where: { id: r.targetId },
      });
      if (!preVendor) throw new NotFoundException('النشاط غير موجود');
    }
    const decidedStatus = dto.action === 'dismiss' ? 'dismissed' : 'actioned';
    type NotifyJob = () => Promise<void>;
    const notifyJobs: NotifyJob[] = [];
    const applyDecision = async (
      mgr: Pick<EntityManager, 'getRepository'> | null,
    ): Promise<void> => {
      const reportsRepo = mgr ? mgr.getRepository(Report) : this.reports;
      const adsRepo = mgr ? mgr.getRepository(AdCampaign) : this.ads;
      const vendorsRepo = mgr ? mgr.getRepository(Vendor) : this.vendors;
      const subsRepo = mgr ? mgr.getRepository(Subscription) : this.subs;
      const auditRepo = mgr ? mgr.getRepository(AuditLog) : this.audit;
      // adv5 P2-2: atomic claim new -> decided; the loser 409s.
      const claim = await reportsRepo.update(
        { id: r.id, status: 'new' },
        {
          status: decidedStatus,
          actionTaken: dto.action,
          actionBy: user.id,
          actionNote: note ?? null,
        },
      );
      if (!claim.affected) throw new ConflictException('البلاغ ده اتحسم أصلًا');
      if (dto.action === 'dismiss') {
        r.status = 'dismissed';
        r.actionTaken = 'dismiss';
      } else if (dto.action === 'ban') {
        const applied = mgr
          ? await applyAdReviewInTx(mgr, {
              adId: r.targetId,
              status: 'banned',
              reviewerId: user.id,
              note: note ?? 'banned after a user report',
              siblingNote: note ?? 'banned with the advertiser',
              banOwner: !!dto.banOwner,
            })
          : await applyAdReview(
              null,
              {
                ads: this.ads,
                adPayments: this.ds.getRepository(AdPayment),
                vendors: this.vendors,
                categories: this.ds.getRepository(Category),
                audit: this.ds.getRepository(AuditLog),
              },
              {
                adId: r.targetId,
                status: 'banned',
                reviewerId: user.id,
                note: note ?? 'banned after a user report',
                siblingNote: note ?? 'banned with the advertiser',
                banOwner: !!dto.banOwner,
              },
            );
        const ad = applied.ad;
        affected = {
          bannedAdIds: [ad.id, ...applied.bannedSiblingIds],
          banOwnerSkippedNoIdentity: applied.banOwnerSkippedNoIdentity,
        };
        r.status = 'actioned';
        r.actionTaken = 'ban';
        const v = await vendorsRepo.findOne({ where: { id: ad.vendorId } });
        if (v) {
          notifyJobs.push(async () => {
            await this.notify(
              v.ownerId,
              'ad',
              'تم حظر إعلانك',
              `إعلان «${ad.titleAr}» حُظر بعد مراجعة بلاغ — ${note ?? 'راجعه المالك'}`,
              {
                adId: ad.id,
                merchantName: v.nameAr,
                vendorId: ad.vendorId,
                senderName: 'مالك المنصة',
                actorId: user.id,
              },
            );
            await notifyVendorTeamWithPermShared(
              this.ds,
              (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
              v,
              ['ads.view'],
              'ad',
              'اتحظر إعلان لنشاطكم',
              `إعلان «${ad.titleAr}» حُظر بعد مراجعة بلاغ`,
              {
                adId: ad.id,
                merchantName: v.nameAr,
                vendorId: ad.vendorId,
                senderName: 'مالك المنصة',
              },
              user.id,
            );
          });
        }
        void adsRepo;
      } else {
        // 'disable': same as PATCH /vendors/:id/active {active:false}.
        const v = await vendorsRepo.findOne({ where: { id: r.targetId } });
        if (!v) throw new NotFoundException('النشاط غير موجود');
        v.status = 'suspended';
        v.manuallySuspended = true;
        await vendorsRepo.save(v);
        const sub = await subsRepo.findOne({
          where: { vendorId: v.id },
          order: { createdAt: 'DESC' },
        });
        if (sub && ['active', 'grace'].includes(sub.status)) {
          sub.status = 'suspended';
          await subsRepo.save(sub);
        }
        affected = { disabledVendorId: v.id };
        r.status = 'actioned';
        r.actionTaken = 'disable';
        notifyJobs.push(async () => {
          await this.notify(
            v.ownerId,
            'vendor',
            'تم تعطيل نشاطك',
            `نشاط «${v.nameAr}» اتعطّل بعد مراجعة بلاغ${note ? ` — ${note}` : ''} — تواصل مع مالك المنصة`,
            {
              vendorId: v.id,
              merchantName: v.nameAr,
              senderName: 'مالك المنصة',
              actorId: user.id,
            },
          );
          await notifyVendorTeamWithPermShared(
            this.ds,
            (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
            v,
            ['vendors.update_own'],
            'vendor',
            'تم تعطيل نشاطكم',
            `نشاط «${v.nameAr}» اتعطّل بعد مراجعة بلاغ`,
            {
              vendorId: v.id,
              merchantName: v.nameAr,
              senderName: 'مالك المنصة',
            },
            user.id,
          );
        });
      }
      r.actionBy = user.id;
      r.actionNote = note ?? null;
      await auditRepo.save(
        auditRepo.create({
          actorId: user.id,
          action: `report.${dto.action}`,
          resourceType: 'report',
          resourceId: id,
          resourceName: r.targetLabel ?? r.no,
          details: {
            kind: r.kind,
            targetId: r.targetId,
            banOwner: !!dto.banOwner,
            ...affected,
          },
        }),
      );
    };
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction((tx) => applyDecision(tx));
    } else {
      await applyDecision(null);
    }
    for (const job of notifyJobs) await job();
    // F32 (notifs-matrix): the reporter learns the outcome.
    if (r.reporterId) {
      const _f32decided =
        dto.action === 'dismiss'
          ? 'تمت مراجعة بلاغك'
          : 'تم اتخاذ إجراء بشأن بلاغك';
      await this.notify(
        r.reporterId,
        'report',
        _f32decided,
        dto.action === 'dismiss'
          ? `راجع مالك المنصة بلاغك ${r.no} عن «${r.targetLabel ?? ''}» ولم يتخذ إجراءً بشأنه${note ? ` — ${note}` : ''}`
          : `اتخذ مالك المنصة إجراءً بشأن بلاغك ${r.no} عن «${r.targetLabel ?? ''}» (${reportActionAr(r.actionTaken ?? dto.action)})${note ? ` — ${note}` : ''}`,
        {
          reportId: r.id,
          kind: r.kind,
          targetId: r.targetId,
          no: r.no,
          actionTaken: r.actionTaken ?? dto.action,
          senderName: 'مالك المنصة',
        },
      );
    }
    return { ...presentReport(r), ...affected };
  }
}

@Controller('reports')
export class ReportsController {
  constructor(private svc: ReportsService) {}
  @UseGuards(JwtAuthGuard)
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateReportDto,
  ) {
    return this.svc.createReport(u, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('user_reports.view')
  @Get()
  list(
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listReports(status, { limit, offset });
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('user_reports.manage')
  @Post(':id/action')
  action(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ActionReportDto,
  ) {
    return this.svc.actionReport(id, u, dto);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      Report,
      AdCampaign,
      Vendor,
      User,
      Notification,
      AuditLog,
      Subscription,
      AdPayment,
      Category,
    ]),
  ],
  providers: [ReportsService],
  controllers: [ReportsController],
  exports: [ReportsService],
})
export class ReportsModule {}
