// الطلب الدوري المتكرر — «اشتراك الطلب الأسبوعي» (فكرة 4 من القسم (ب)
// في better-features-PROPOSAL.md، شريحة 6 — فرع feat-bf-recurring-order).
// المسارات فقط؛ المنطق في recurring.service.ts. يعيش جوه «سلاتي
// المحفوظة» في الواجهة (تبويب في «حسابي»)، مش قسم جديد على الرئيسية.
import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  RecurringOrder,
  RecurringOrderDraft,
  Vendor,
  Product,
  Address,
  Notification,
  User,
  Category,
} from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { CommerceModule } from '../commerce/commerce.module';
import { PushModule } from '../push/push.module';
import {
  RecurringService,
  CreateRecurringOrderDto,
  ConfirmDraftDto,
} from './recurring.service';

@Controller('recurring-orders')
@UseGuards(JwtAuthGuard)
export class RecurringController {
  constructor(private svc: RecurringService) {}

  /** أنشئ اشتراكًا دوريًا أسبوعيًا (من «سلاتي المحفوظة»). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('orders.create')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateRecurringOrderDto,
  ) {
    return this.svc.create(u, dto);
  }
  /** اشتراكاتي الدورية. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('orders.view')
  @Get('mine')
  mine(@CurrentUser() u: AuthedUser) {
    return this.svc.listMine(u);
  }
  /** مسوداتي بانتظار التأكيد. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('orders.view')
  @Get('drafts/mine')
  myDrafts(@CurrentUser() u: AuthedUser) {
    return this.svc.listMyDrafts(u);
  }
  /** اشتراك واحد. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('orders.view')
  @Get(':id')
  getOne(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.getOne(u, id);
  }
  /** ألغِ اشتراكًا دوريًا (يوقف المسودات الجاية فورًا).
   *  Coverage1 P2-9: same permission gate as its siblings — a
   *  revoked orders.create must not keep cancelling. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('orders.create')
  @Patch(':id/cancel')
  cancel(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.cancel(u, id);
  }
  /** أكّد مسودة صراحة — الموافقة الوحيدة التي تنشئ طلبًا. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('orders.create')
  @Post('drafts/:id/confirm')
  confirm(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: ConfirmDraftDto,
  ) {
    return this.svc.confirmDraft(u, id, dto);
  }
  /** شغّل جولة توليد المسودات يدويًا (المالك أو ممنوح ops.view):
   *  توليد المستحق + إنهاء المنتهية، ويرجع التقرير. لا ينشئ
   *  طلبًا ولا يخصم شيئًا. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('ops.view')
  @Post('admin/run-sweep')
  runSweep(@CurrentUser() u: AuthedUser) {
    return this.svc.runSweep(u);
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([
      RecurringOrder,
      RecurringOrderDraft,
      Vendor,
      Product,
      Address,
      Notification,
      User,
      Category,
    ]),
    CommerceModule,
    PushModule,
  ],
  providers: [RecurringService],
  controllers: [RecurringController],
  exports: [RecurringService],
})
export class RecurringModule {}
