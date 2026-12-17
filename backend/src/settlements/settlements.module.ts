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
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  UseGuards,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  MinLength,
  Min,
  Max,
  MaxLength,
} from 'class-validator';
import { assertMoneyNotNegative } from '../update-whitelist';
import { Settlement, Vendor, User, AuditLog, Notification } from '../entities';
import { PushModule, PushService } from '../push/push.module';
import { prepareNotification } from '../notification-copy';
import {
  dispatchWorkMirror,
  stampNotificationEventKey,
} from '../company-notify';
import { shouldSuppressFrozenNotification } from '../commission-freeze';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGranted,
  effectivePermissions,
  assertNotSelfDealing,
} from '../rbac';
import { assertMoneyCap } from '../input-limits';
import { round2 } from '../money';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateSettlementDto {
  @IsString() @MaxLength(128) vendorId!: string;
  @IsString() @MinLength(1) @MaxLength(64) period!: string;
  // R4-D461+D462: settlement amounts are money — never negative,
  // never above the decimal(10,2) ceiling.
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'مبلغ المبيعات في التسوية لا يمكن أن يكون سالبًا' },
  )
  @Min(0, { message: 'مبلغ المبيعات في التسوية لا يمكن أن يكون سالبًا' })
  @Max(99999999.99)
  sales?: number;
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'مبلغ الاستردادات في التسوية لا يمكن أن يكون سالبًا' },
  )
  @Min(0, { message: 'مبلغ الاستردادات في التسوية لا يمكن أن يكون سالبًا' })
  @Max(99999999.99)
  refundsAmt?: number;
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'صافي مبلغ التسوية لازم يكون أكبر من صفر' },
  )
  @Max(99999999.99)
  net?: number;
}

function presentSettlement(s: Settlement) {
  return {
    id: s.id,
    vendorId: s.vendorId,
    period: s.period,
    sales: Number(s.sales),
    refundsAmt: Number(s.refundsAmt),
    net: Number(s.net),
    status: s.status,
    createdBy: s.createdBy ?? null,
    paidDate: s.paidDate ?? null,
    paidBy: s.paidBy ?? null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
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
    // Appended last: existing positional constructions in specs
    // keep working; Nest resolves by type/decorator either way.
    private push: PushService,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
  ) {}

  /** Sections audit: settlements (owner payout records) were created
   *  and marked paid SILENTLY and with no audit row — the vendor
   *  whose money it is never learned a settlement existed or was
   *  paid. Same notify shape as the other modules (bell + best-
   *  effort push + work mirror); type 'settlement' is freeze-allowed
   *  (a money record, like dues). */
  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    if (await shouldSuppressFrozenNotification(this.ds, userId, type, data))
      return;
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, {
      ...data,
    });
    await stampNotificationEventKey(this.ds, type, _prep.data);
    await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        titleAr: _prep.titleAr,
        bodyAr: _prep.bodyAr,
        data: _prep.data,
      }),
    );
    try {
      await this.push.sendToUser(userId, {
        title: _prep.titleAr,
        body: _prep.bodyAr,
        url: _prep.url,
      });
    } catch {
      /* best-effort: bell row is the durable record */
    }
    try {
      await dispatchWorkMirror(
        this.ds,
        this.notifications,
        (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
        userId,
        type,
        _prep.titleAr,
        _prep.bodyAr,
        _prep.data,
      );
    } catch {
      /* best-effort */
    }
  }

  private async notifyVendorOwner(
    vendorId: string,
    actorId: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown>,
  ) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || v.ownerId === actorId) return;
    await this.notify(v.ownerId, 'settlement', titleAr, bodyAr, {
      ...data,
      vendorId,
      merchantName: v.nameAr,
      senderName: 'مالك المنصة',
    });
  }

  /** R64 (D1-7) — owner-only guard (F6): the DB role must be admin —
   *  a route permission alone is not the check. */
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
  }

  async list(user?: AuthedUser) {
    const rows = await this.settlements.find({ order: { createdAt: 'DESC' } });
    // Phase1A.2: scoped subscriptions.manage holder lists ONLY his
    // vendor's settlements (was: every vendor's money rows).
    if (user) {
      const eff = await effectivePermissions(this.ds, user);
      if (eff.scopeVendorId) {
        return rows
          .filter((r) => r.vendorId === eff.scopeVendorId)
          .map(presentSettlement);
      }
    }
    return rows.map(presentSettlement);
  }

  async create(u: AuthedUser, dto: CreateSettlementDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // No self-dealing (roles audit 2026-12-15): a delegated holder never creates
    // a settlement for his own activity.
    await assertNotSelfDealing(this.ds, u, v.ownerId);
    // Phase1A.2: scoped holder creates settlements for his vendor only.
    const effCreate = await effectivePermissions(this.ds, u);
    if (effCreate.scopeVendorId && effCreate.scopeVendorId !== dto.vendorId) {
      throw new ForbiddenException(
        'صلاحياتك مقصورة على نشاطك المسند إليك — النشاط ده بره نطاقك',
      );
    }
    // R4-D461+D462: service-level guards too (direct callers bypass
    // the DTO) — sign AND decimal(10,2) ceiling, both Arabic 400s.
    if (dto.sales !== undefined)
      assertMoneyNotNegative(dto.sales, 'مبلغ المبيعات في التسوية');
    if (dto.refundsAmt !== undefined)
      assertMoneyNotNegative(dto.refundsAmt, 'مبلغ الاستردادات في التسوية');
    assertMoneyCap(dto.sales ?? 0, 'المبيعات');
    assertMoneyCap(dto.refundsAmt ?? 0, 'الاستردادات');
    assertMoneyCap(dto.net ?? 0, 'الصافي');
    // Task-B piastre: service-level rounding too (direct callers
    // bypass the DTO) — 10.005 must not store as a silent 10.01
    // while the audit/notify claim 10.005, and net 0.001 is not > 0
    // money (it stored as 0.00).
    const sales = round2(dto.sales ?? 0);
    const refundsAmt = round2(dto.refundsAmt ?? 0);
    const net = round2(dto.net ?? 0);
    if (!(net > 0))
      throw new BadRequestException('صافي التسوية لازم يكون أكبر من صفر');
    // Phase4 money2: refunds cannot exceed the sales they refund —
    // an inconsistent snapshot (sales 100, refunds 500, net 50)
    // poisoned every report that sums the three columns. Only when
    // sales is stated (>0): a net-only settlement stays allowed.
    if (sales > 0 && refundsAmt > sales) {
      throw new BadRequestException(
        'مبلغ الاستردادات في التسوية لا يمكن أن يكون أكبر من مبلغ المبيعات',
      );
    }
    const period = dto.period.trim();
    // R3-D120: «تسوية واحدة لكل تاجر + فترة» كانت فحصًا ثم إنشاءً بلا
    // قفل — 6 طلبات متزامنة أنشأت 4 صفوف. الآن الفحص والإدراج داخل
    // معاملة واحدة تحت قفل استشاري (advisory xact lock) بمفتاح
    // التاجر+الفترة: المتزامنون يتسلسلون، الأول ينشئ والباقي يرون
    // صفّه فيأخذون 409 عربيًا. القفل الاستشاري (لا فهرس فريد في
    // الكيان) مقصود: synchronize عند الإقلاع كان سيحاول بناء فهرس
    // فريد فوق أي تكرارات قديمة موجودة فعلًا في القاعدة الحية
    // فيفشل الإقلاع كله؛ الهجرة r3fix-settlement-unique.sql تضيف
    // الفهرس الفريد فقط إن لم توجد تكرارات (وإلا تحذّر ولا تحذف
    // شيئًا — التنظيف قرار مالك موثق). و23505 إن وُجد الفهرس يُترجم
    // هنا إلى نفس الـ409، لا 500 أبدًا (R3-D122 نمطًا).
    let created: ReturnType<typeof presentSettlement>;
    try {
      created = await this.ds.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `settlement:${dto.vendorId}:${period}`,
        ]);
        const dup = await tx.findOne(Settlement, {
          where: { vendorId: dto.vendorId, period },
        });
        if (dup && (dup.status === 'review' || dup.status === 'paid')) {
          throw new ConflictException(
            dup.status === 'paid'
              ? 'توجد تسوية مدفوعة بالفعل لهذا التاجر عن هذه الفترة'
              : 'توجد تسوية قيد المراجعة بالفعل لهذا التاجر عن هذه الفترة',
          );
        }
        const s = tx.create(Settlement, {
          vendorId: dto.vendorId,
          period,
          sales,
          refundsAmt,
          net,
          status: 'review',
          createdBy: u.id,
        });
        return presentSettlement(await tx.save(s));
      });
    } catch (e) {
      if ((e as { code?: string })?.code === '23505') {
        throw new ConflictException(
          'توجد تسوية بالفعل لهذا التاجر عن هذه الفترة',
        );
      }
      throw e;
    }
    const actor = await this.users.findOne({ where: { id: u.id } });
    await this.audit.save(
      this.audit.create({
        actorId: u.id,
        actorName: actor?.fullName ?? null,
        action: 'settlement.created',
        resourceType: 'settlement',
        resourceId: created.id,
        resourceName: period,
        details: { vendorId: dto.vendorId, period, net },
      }),
    );
    await this.notifyVendorOwner(
      dto.vendorId,
      u.id,
      'تسوية جديدة لنشاطك',
      `اتعملت تسوية لنشاطك عن فترة ${period} بصافي ${net} جنيه — قيد المراجعة لحد ما تتصرف`,
      { settlementId: created.id, period, net },
    );
    return created;
  }

  async markPaid(id: string, u: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('التسوية غير موجودة');
    // No self-approval (roles audit 2026-12-15): neither the settlement's creator
    // (four-eyes) nor the vendor owner himself may mark it paid with
    // a delegated permission; the platform owner is exempt.
    const pre = await this.settlements.findOne({ where: { id } });
    if (pre) {
      await assertNotSelfDealing(this.ds, u, pre.createdBy);
      const sv = await this.vendors.findOne({ where: { id: pre.vendorId } });
      await assertNotSelfDealing(this.ds, u, sv?.ownerId);
    }
    // R3-D121: انتقال شرطي ذرّي واحد — UPDATE ... WHERE status=
    // 'review' فقط. كان قراءة-ثم-حفظًا فنجح mark-paid 4/4 متزامنًا.
    // الآن فائز واحد (affected=1) والخاسرون affected=0 فيأخذون 409
    // عربيًا بلا أي أثر مكرر (paidDate/paidBy من الفائز فقط).
    const res = await this.settlements.update(
      { id, status: 'review' },
      { status: 'paid', paidDate: new Date().toISOString(), paidBy: u.id },
    );
    if ((res.affected ?? 0) === 1) {
      const s = await this.settlements.findOne({ where: { id } });
      const actor = await this.users.findOne({ where: { id: u.id } });
      await this.audit.save(
        this.audit.create({
          actorId: u.id,
          actorName: actor?.fullName ?? null,
          action: 'settlement.marked_paid',
          resourceType: 'settlement',
          resourceId: id,
          resourceName: s!.period,
          details: {
            vendorId: s!.vendorId,
            period: s!.period,
            net: Number(s!.net),
          },
        }),
      );
      await this.notifyVendorOwner(
        s!.vendorId,
        u.id,
        'اتصرفت تسويتك',
        `تسوية فترة ${s!.period} بصافي ${Number(s!.net)} جنيه اتعلّمت مدفوعة`,
        { settlementId: id, period: s!.period, net: Number(s!.net) },
      );
      return presentSettlement(s!);
    }
    const s = await this.settlements.findOne({ where: { id } });
    if (!s) throw new NotFoundException('التسوية غير موجودة');
    if (s.status === 'paid')
      throw new ConflictException('هذه التسوية مدفوعة بالفعل');
    throw new ConflictException(
      'لا يمكن اعتبار التسوية مدفوعة إلا وهي قيد المراجعة',
    );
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
    if (!UUID_RE.test(id)) throw new NotFoundException('التسوية غير موجودة');
    const s = await this.settlements.findOne({ where: { id } });
    if (!s) throw new NotFoundException('التسوية غير موجودة');
    if (s.status === 'paid') {
      throw new ConflictException(
        'ماينفعش تمسح تسوية مدفوعة: هي سجل صرف مكتمل — سجل الصرف عمره ما يتمسح',
      );
    }
    const { vendorId, period, status } = s;
    // R3-F1b (عيب مجاور اكتُشف أثناء الإصلاح): الحذف كان قراءة-ثم-
    // إزالة — حذف متزامن مع mark-paid كان يمكن أن يمسح تسوية صارت
    // مدفوعة للتو (تاريخ دفع يُمحى). الآن حذف شرطي ذرّي تحت نفس
    // قفل التاجر+الفترة الذي يستخدمه create (حذف/إنشاء متزامنان
    // يتسلسلان أيضًا): DELETE ... WHERE status='review' فقط؛ إن
    // سبقه mark-paid فـaffected=0 و409، وإن سبق هو فـmark-paid
    // يرى الصف غائبًا فيأخذ 404/409 — لا حالة وسطى أبدًا.
    const deleted = await this.ds.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `settlement:${vendorId}:${period}`,
      ]);
      const res = await tx.delete(Settlement, { id, status: 'review' });
      return res.affected ?? 0;
    });
    if (deleted !== 1) {
      const now = await this.settlements.findOne({ where: { id } });
      if (!now) throw new NotFoundException('التسوية غير موجودة');
      throw new ConflictException(
        'لا يمكن حذف تسوية مدفوعة: هي سجل دفع مكتمل — تاريخ الدفع لا يُحذف أبدًا',
      );
    }
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'settlement.deleted',
        resourceType: 'settlement',
        resourceId: id,
        resourceName: period,
        details: { vendorId, period, status },
      }),
    );
    return { deleted: true, settlementId: id, vendorId, period };
  }
}

@Controller('settlements')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('subscriptions.manage')
export class SettlementsController {
  constructor(private svc: SettlementsService) {}

  @Get() list(@CurrentUser() u: AuthedUser) {
    return this.svc.list(u);
  }

  @Post() create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateSettlementDto,
  ) {
    return this.svc.create(u, dto);
  }

  @Post(':id/mark-paid') markPaid(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.markPaid(id, u);
  }

  /** R64 (D1-7) — owner-only hard delete of one settlement. A 'review'
   *  (unpaid) settlement deletes plainly; a 'paid' one 409s (payout
   *  history is never deleted). The method-level permission overrides
   *  the class-level 'subscriptions.manage'. */
  @RequirePermissions('settlements.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteSettlement(id, u);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      Settlement,
      Vendor,
      User,
      AuditLog,
      Notification,
    ]),
  ],
  providers: [SettlementsService],
  controllers: [SettlementsController],
  exports: [SettlementsService],
})
export class SettlementsModule {}
