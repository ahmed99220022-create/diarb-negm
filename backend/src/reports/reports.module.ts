// Reports / moderation (R35, D-75): user reports (بلاغات) about an ad
// or about a vendor's content, plus the owner's review actions.
// Before R35 no backend reports endpoint existed at all — the frontend
// kept reports in S.reports (local only), so a report filed on one
// device never reached the owner, and owner actions (ban / disable /
// dismiss) never touched the server. Now:
//   POST /reports            any signed-in user (kind 'ad' | 'content')
//   GET  /reports            owner (admin.reports), ?status=new|actioned|dismissed
//   POST /reports/:id/action owner (admin.reports): ban | disable | dismiss
// Effects are server-side: 'ban' sets the ad 'banned' (and, with
// banOwner, all of the advertiser's other ads); 'disable' suspends
// the vendor (same as PATCH /vendors/:id/active {active:false});
// 'dismiss' only closes the report. Every action is audit-logged
// and the owner is notified when a report is filed.
import {
  Module, Injectable, Controller, Get, Post, Param, Body, Query,
  UseGuards, NotFoundException, BadRequestException, ConflictException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsIn, IsOptional, IsBoolean } from 'class-validator';
import { Report, AdCampaign, Vendor, User, Notification, AuditLog, Subscription } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateReportDto {
  @IsIn(['ad', 'content']) kind!: 'ad' | 'content';
  @IsString() targetId!: string;
  @IsOptional() @IsString() targetLabel?: string;
  @IsString() reason!: string;
}

export class ActionReportDto {
  @IsIn(['ban', 'disable', 'dismiss']) action!: 'ban' | 'disable' | 'dismiss';
  @IsOptional() @IsBoolean() banOwner?: boolean;
  @IsOptional() @IsString() note?: string;
}

function presentReport(r: Report) {
  return {
    id: r.id, no: r.no, kind: r.kind, targetId: r.targetId,
    targetLabel: r.targetLabel ?? null, reason: r.reason,
    reporterId: r.reporterId, reporterName: r.reporterName,
    by: r.reporterName, status: r.status, actionTaken: r.actionTaken ?? null,
    actionBy: r.actionBy ?? null, actionNote: r.actionNote ?? null,
    time: r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : null,
    createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

@Injectable()
export class ReportsService {
  constructor(
    @InjectRepository(Report) private reports: Repository<Report>,
    @InjectRepository(AdCampaign) private ads: Repository<AdCampaign>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
  ) {}

  private async notifyAdmins(type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) {
      await this.notifications.save(this.notifications.create({ userId: a.id, type, titleAr, bodyAr, data }));
    }
  }

  async createReport(user: AuthedUser, dto: CreateReportDto) {
    const reason = (dto.reason ?? '').trim();
    if (!reason) throw new BadRequestException('reason is required');
    const targetId = (dto.targetId ?? '').trim();
    if (!targetId) throw new BadRequestException('targetId is required');
    let label = (dto.targetLabel ?? '').trim() || null;
    if (dto.kind === 'ad') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
        throw new BadRequestException('targetId is not a valid ad id');
      }
      const ad = await this.ads.findOne({ where: { id: targetId } });
      if (!ad) throw new NotFoundException('Ad not found');
      if (!label) label = ad.titleAr;
    } else {
      // R55: a non-UUID targetId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(targetId)) throw new NotFoundException('Vendor not found');
      const v = await this.vendors.findOne({ where: { id: targetId } });
      if (!v) throw new NotFoundException('Vendor not found');
      if (!label) label = v.nameAr;
    }
    const reporter = await this.users.findOne({ where: { id: user.id } });
    const n = await this.reports.count();
    const r = await this.reports.save(this.reports.create({
      no: 'RP-' + (101 + n), kind: dto.kind, targetId, targetLabel: label,
      reason, reporterId: user.id, reporterName: reporter?.fullName ?? 'مستخدم',
      status: 'new',
    }));
    await this.notifyAdmins('report',
      'بلاغ جديد بانتظار مراجعتك',
      `بلاغ عن «${label}» — ${reason}`,
      { reportId: r.id, kind: r.kind, targetId, no: r.no });
    return presentReport(r);
  }

  async listReports(status?: string) {
    const where = status && ['new', 'actioned', 'dismissed'].includes(status) ? { status: status as Report['status'] } : {};
    const rows = await this.reports.find({ where, order: { createdAt: 'DESC' } });
    return rows.map(presentReport);
  }

  async actionReport(id: string, user: AuthedUser, dto: ActionReportDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('Report not found');
    const r = await this.reports.findOne({ where: { id } });
    if (!r) throw new NotFoundException('Report not found');
    if (r.status !== 'new') throw new ConflictException('this report was already decided');
    const note = (dto.note ?? '').trim() || undefined;
    let affected: Record<string, unknown> = {};
    if (dto.action === 'dismiss') {
      r.status = 'dismissed'; r.actionTaken = 'dismiss';
    } else if (dto.action === 'ban') {
      if (r.kind !== 'ad') throw new BadRequestException('ban applies only to ad reports');
      const ad = await this.ads.findOne({ where: { id: r.targetId } });
      if (!ad) throw new NotFoundException('Ad not found');
      ad.status = 'banned'; ad.reviewedBy = user.id; ad.reviewNote = note ?? 'banned after a user report';
      await this.ads.save(ad);
      const bannedIds = [ad.id];
      if (dto.banOwner) {
        const sibs = await this.ads.find({ where: {} });
        for (const sib of sibs) {
          if (sib.id === ad.id || sib.status === 'banned' || sib.status === 'rejected') continue;
          const sameOwner = (ad.createdById && sib.createdById === ad.createdById) || (!ad.createdById && sib.vendorId === ad.vendorId);
          if (!sameOwner) continue;
          sib.status = 'banned'; sib.reviewedBy = user.id; sib.reviewNote = note ?? 'banned with the advertiser';
          await this.ads.save(sib);
          bannedIds.push(sib.id);
        }
      }
      affected = { bannedAdIds: bannedIds };
      r.status = 'actioned'; r.actionTaken = 'ban';
      const v = await this.vendors.findOne({ where: { id: ad.vendorId } });
      if (v) {
        await this.notifications.save(this.notifications.create({
          userId: v.ownerId, type: 'ad', titleAr: 'تم حظر إعلانك',
          bodyAr: `إعلان «${ad.titleAr}» حُظر بعد مراجعة بلاغ — ${note ?? 'راجعه المالك'}`,
          data: { adId: ad.id, merchantName: v.nameAr, vendorId: ad.vendorId },
        }));
      }
    } else {
      // 'disable'
      if (r.kind !== 'content') throw new BadRequestException('disable applies only to content reports');
      const v = await this.vendors.findOne({ where: { id: r.targetId } });
      if (!v) throw new NotFoundException('Vendor not found');
      // Same as PATCH /vendors/:id/active {active:false}: suspend the
      // vendor + its active/grace subscription, owner toggle stays set.
      v.status = 'suspended'; v.manuallySuspended = true;
      await this.vendors.save(v);
      const sub = await this.subs.findOne({ where: { vendorId: v.id }, order: { createdAt: 'DESC' } });
      if (sub && ['active', 'grace'].includes(sub.status)) {
        sub.status = 'suspended';
        await this.subs.save(sub);
      }
      affected = { disabledVendorId: v.id };
      r.status = 'actioned'; r.actionTaken = 'disable';
    }
    r.actionBy = user.id; r.actionNote = note ?? null;
    await this.reports.save(r);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: `report.${dto.action}`, resourceType: 'report', resourceId: id,
      resourceName: r.targetLabel ?? r.no, details: { kind: r.kind, targetId: r.targetId, banOwner: !!dto.banOwner, ...affected },
    }));
    return { ...presentReport(r), ...affected };
  }
}

@Controller('reports')
export class ReportsController {
  constructor(private svc: ReportsService) {}
  @UseGuards(JwtAuthGuard)
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateReportDto) {
    return this.svc.createReport(u, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('admin.reports')
  @Get() list(@Query('status') status?: string) {
    return this.svc.listReports(status);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('admin.reports')
  @Post(':id/action') action(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: ActionReportDto) {
    return this.svc.actionReport(id, u, dto);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Report, AdCampaign, Vendor, User, Notification, AuditLog, Subscription])],
  providers: [ReportsService],
  controllers: [ReportsController],
  exports: [ReportsService],
})
export class ReportsModule {}
