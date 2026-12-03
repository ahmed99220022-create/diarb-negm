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
  Module, Injectable, Controller, Get, Post, Param, Body,
  UseGuards, NotFoundException, ConflictException, BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsNumber, MinLength } from 'class-validator';
import { Settlement, Vendor } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';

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
  ) {}

  list() {
    return this.settlements.find({ order: { createdAt: 'DESC' } })
      .then((rows) => rows.map(presentSettlement));
  }

  async create(u: AuthedUser, dto: CreateSettlementDto) {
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
    const s = await this.settlements.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Settlement not found');
    if (s.status === 'paid') throw new ConflictException('Settlement is already paid');
    if (s.status !== 'review') throw new ConflictException('Only a settlement under review can be marked paid');
    s.status = 'paid';
    s.paidDate = new Date().toISOString();
    s.paidBy = u.id;
    return presentSettlement(await this.settlements.save(s));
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
}

@Module({
  imports: [TypeOrmModule.forFeature([Settlement, Vendor])],
  providers: [SettlementsService],
  controllers: [SettlementsController],
  exports: [SettlementsService],
})
export class SettlementsModule {}
