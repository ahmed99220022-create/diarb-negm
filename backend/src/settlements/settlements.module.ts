// Financial settlements (R35 F-LocalOnly, D-71).
//
// The owner finance tab (createSettlement/markSettlementPaid) created
// S.settlements rows locally only — the "settled / deducted from dues"
// claim never reached the server and evaporated on reload. A settlement
// is the owner's record that a vendor's net dues for a period were paid
// out: one open-or-paid row per vendor + period (the old local M17
// duplicate rule, now enforced server-side). The amounts are the
// snapshot the owner settled on; the server validates the vendor
// exists and the no-duplicate rule — it does not recompute dues (dues
// logic lives in the subscriptions ledger).
import {
  Module, Injectable, Controller, Get, Post, Delete, Param, Body,
  UseGuards, NotFoundException, ConflictException, BadRequestException,
  ForbiddenException, ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { IsString, IsOptional, IsNumber, MinLength } from 'class-validator';
import { Settlement, Vendor, User, AuditLog } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions, assertOwnerOrGranted } from '../rbac';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateSettlementDto {
  @IsString() vendorId!: string;
  @IsString() @MinLength(1) period!: string;
  @IsOptional() @IsNumber() sales?: number;
  @IsOptional() @IsNumber() refundsAmt?: number;
  @IsOptional() @IsNumber() net?: number;
}

function presentSettlement(s: Settlement) {
  return {
    id: s.id, vendorId: s.vendorId, period: s.period,
    sales: Number(s.sales), refundsAmt: Number(s.refundsAmt), net: Number(s.net),
    status: s.status, createdBy: s.createdBy ?? null,
    paidDate: s.paidDate ?? null, paidBy: s.paidBy ?? null,
    createdAt: s.createdAt, updatedAt: s.updatedAt,
  };
}

@Injectable()
export class SettlementsService {
  constructor(
    @InjectRepository(Settlement) private settlements: Repository<Settlement>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** R64 (D1-7) — owner-only guard (F6): the DB role must be admin —
   *  a route permission alone is not the check. */
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
  }

  list() {
    return this.settlements.find({ order: { createdAt: 'DESC' } })
      .then((rows) => rows.map(presentSettlement));
  }

  async create(u: AuthedUser, dto: CreateSettlementDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId)) throw new NotFoundException('Vendor not found');
    const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    const net = dto.net ?? 0;
    if (!(net > 0)) throw new BadRequestException('Settlement net must be greater than zero');
    const dup = await this.settlements.findOne({
      where: { vendorId: dto.vendorId, period: dto.period.trim() },
    });
    if (dup && (dup.status === 'review' || dup.status === 'paid')) {
      throw new ConflictException(
        `A ${dup.status === 'paid' ? 'paid' : 'pending review'} settlement already exists for this vendor and period`,
      );
    }
    const s = this.settlements.create({
      vendorId: dto.vendorId,
      period: dto.period.trim(),
      sales: dto.sales ?? 0,
      refundsAmt: dto.refundsAmt ?? 0,
      net,
      status: 'review',
      createdBy: u.id,
    });
    return presentSettlement(await this.settlements.save(s));
  }

  async markPaid(id: string, u: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('Settlement not found');
    const s = await this.settlements.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Settlement not found');
    if (s.status === 'paid') throw new ConflictException('Settlement is already paid');
    if (s.status !== 'review') throw new ConflictException('Only a settlement under review can be marked paid');
    s.status = 'paid';
    s.paidDate = new Date().toISOString();
    s.paidBy = u.id;
    return presentSettlement(await this.settlements.save(s));
  }

  /** R64 (D1-7) — حذف تسوية واحدة (مالك فقط، نمط F6). القرار مشروط
   *  بما تثبته الكيان واستخداماته (settlements.module.ts + entities.ts):
   *  - status = 'review': ملخص مشتق لم يُدفع بعد (أرقام الفترة) —
   *    يُحذف مباشرة؛ وحذفه يحرر قاعدة «تسوية واحدة لكل تاجر + فترة»
   *    في create() فيُعاد إنشاؤها من جديد.
   *  - status = 'paid': سجل دفع مكتمل (paidDate + paidBy يثبتان أن
   *    المستحقات صُرفت فعلًا) — 409، تاريخ الدفع لا يُحذف أبدًا،
   *    نفس مبدأ سجل المحفظة وسجل التدقيق (D7). */
  async deleteSettlement(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'settlements.delete');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('Settlement not found');
    const s = await this.settlements.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Settlement not found');
    if (s.status === 'paid') {
      throw new ConflictException('Cannot delete a paid settlement: it is the record of a completed payout — payout history is never deleted');
    }
    const { vendorId, period, status } = s;
    await this.settlements.remove(s);
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(this.audit.create({
      actorId: admin.id, actorName: actor?.fullName ?? null,
      action: 'settlement.deleted', resourceType: 'settlement', resourceId: id,
      resourceName: period, details: { vendorId, period, status },
    }));
    return { deleted: true, settlementId: id, vendorId, period };
  }
}

@Controller('settlements')
@UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('subscriptions.manage')
export class SettlementsController {
  constructor(private svc: SettlementsService) {}

  @Get() list() { return this.svc.list(); }

  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateSettlementDto) {
    return this.svc.create(u, dto);
  }

  @Post(':id/mark-paid') markPaid(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markPaid(id, u);
  }

  /** R64 (D1-7) — owner-only hard delete of one settlement. A 'review'
   *  (unpaid) settlement deletes plainly; a 'paid' one 409s (payout
   *  history is never deleted). The method-level permission overrides
   *  the class-level 'subscriptions.manage'. */
  @RequirePermissions('settlements.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteSettlement(id, u);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Settlement, Vendor, User, AuditLog])],
  providers: [SettlementsService],
  controllers: [SettlementsController],
  exports: [SettlementsService],
})
export class SettlementsModule {}
