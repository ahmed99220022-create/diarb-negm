// Financial settlements (R35 F-LocalOnly, D-71; RC-F1 2026-12-18;
// money-adversarial fix 2026-12-21, calc v2).
//
// DIRECTION (the P0 fix): customer money for every live payment
// method goes DIRECTLY to the vendor (entities.ts: "the platform
// never holds customer money") — the vendor already has his sales
// and owes the platform commission through the dues ledger. A
// settlement payout of (sales - refunds - commission) therefore
// paid the vendor his sales a SECOND time while the commission
// stayed owed. Calc v2 settles ONLY money the platform actually
// holds: card_gateway collections (gateway settles to the platform
// merchant account; card is OFF today, so normally there is nothing
// to pay out and create() refuses with that explanation).
//   net = platform-held collected (card orders/bookings)
//       - approved refunds of that platform-held money (capped per
//         source at what the platform held for it)
//       - prior paid settlements - review-reserved settlements.
// Vendor-collected sales/refunds and commission owed are reported
// on the row (sales/refundsAmt/commissionAmt) as information only:
// commission is NOT netted here (it stays payable through the dues
// ledger — netting it without crediting that ledger charged it
// twice), and subscription dues likewise stay a separate ledger.
// Amounts are recomputed by the server; client sales/refundsAmt/net
// are ignored. Source rows are cumulative up to periodEnd (Cairo
// day); prior/reserved deductions make each settlement incremental.
// Every money-moving component is a signed settlement_lines row
// (sum = net); their SHA-256 fingerprint is re-verified at
// mark-paid. Audit rows are inside the same transaction; the vendor
// notification fires only after commit. Create/mark-paid/delete
// take the commission-pay advisory lock as before.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  ValidationPipe,
  Optional,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In } from 'typeorm';
import { createHash } from 'crypto';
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
import {
  Settlement,
  SettlementLine,
  Vendor,
  User,
  AuditLog,
  Notification,
  Order,
  Booking,
  RefundRequest,
  CardGatewayCheckoutSession,
  CardGatewayRefund,
  CardGatewayDispute,
} from '../entities';
import { lockRefundParent } from '../money-locks';
import { orderMoney, bookingMoney } from '../finance/finance-buckets';
import { PeopleModule, PeopleService } from '../people/people.module';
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
import { assertMoneyCap, isRealDateStr } from '../input-limits';
import { round2 } from '../money';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateSettlementDto {
  @IsString() @MaxLength(128) vendorId!: string;
  /** RC-F1: period label is optional when periodStart/periodEnd are
   *  given (derived as 'start..end'); one of the two shapes is
   *  required, enforced in the service with an Arabic 400. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) period?: string;
  /** Cairo calendar days 'YYYY-MM-DD', both or neither. */
  @IsOptional() @IsString() @MaxLength(10) periodStart?: string;
  @IsOptional() @IsString() @MaxLength(10) periodEnd?: string;
  // RC-F1: sales/refundsAmt/net below are IGNORED by the server
  // (recomputed from source rows). They stay in the DTO only so old
  // clients keep validating; sign/cap are still checked so garbage
  // input is an honest Arabic 400, never silently stored.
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

const CALC_VERSION = 2;
/** Approved-refund statuses — same set PeopleService/finance use. */
const APPROVED_REFUND_STATUSES = [
  'approved',
  'cash_pending_admin',
  'settled_cash',
  'settled_wallet',
  'settled_customer',
  'disputed',
];

const dayOf = (v: Date | string | null | undefined): string | null =>
  v ? (v instanceof Date ? v.toISOString() : v).slice(0, 10) : null;

/** Cairo calendar day of a timestamp ('YYYY-MM-DD'), for the
 *  periodEnd cutoff — a row created late on the last Cairo day is
 *  inside the period even though its UTC day may differ. */
function cairoDay(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return dayOf(v);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** عمولة مستحقة حتى نهاية الفترة فقط (بند 6): المتراكم من دلاء
 *  الشهور <= شهر periodEnd ناقص المدفوع حتى periodEnd
 *  (totalCommissionInRange عند تمرير to=نهاية اليوم). بلا فترة:
 *  العمر كله كما كان. ملخص قديم/وهمي بلا دلاء شهور ولا مدفوع
 *  فترة يرجع للعمر كله (لا اختراع أرقام). حدّ معروف: دلو الشهر
 *  خشن — فترة تنتهي منتصف شهر تشمل متراكم الشهر كله (نفس قاعدة
 *  كشف العمولة الشهري القائمة). */
export function settlementCommissionOwed(
  summary: {
    commissionAccrued?: number | null;
    commissionPaid?: number | null;
    commissionAccruedByMonth?: Record<string, number> | null;
    totalCommissionInRange?: number | null;
  },
  periodEnd: string | null,
): number {
  const accruedLifetime = Number(summary.commissionAccrued ?? 0);
  const paidLifetime = Number(summary.commissionPaid ?? 0);
  if (!periodEnd) return Math.max(0, round2(accruedLifetime - paidLifetime));
  const byMonth = summary.commissionAccruedByMonth ?? {};
  const monthKeys = Object.keys(byMonth);
  const endMonth = periodEnd.slice(0, 7);
  const accrued = monthKeys.length
    ? round2(
        monthKeys
          .filter((mk) => mk <= endMonth)
          .reduce((sum, mk) => sum + Number(byMonth[mk] || 0), 0),
      )
    : accruedLifetime;
  const paid =
    summary.totalCommissionInRange != null
      ? Number(summary.totalCommissionInRange)
      : paidLifetime;
  return Math.max(0, round2(accrued - paid));
}

/** قفل موحد (بند 6): تسوية النشاط ودفع عمولته على نفس القفل
 *  الاستشاري commission-pay:<vendorId> الذي تأخذه أبواب دفع
 *  العمولة في people — بصمة التسوية لا تُحسب/تُتحقق أثناء دفع
 *  عمولة متزامن فيمر صافي قديم. ترتيب ثابت: settlement أولًا ثم
 *  commission-pay (دفع العمولة لا يأخذ قفل التسوية، فلا دورة). */
export const settlementLockKeys = (vendorId: string): string[] => [
  `settlement:${vendorId}`,
  `commission-pay:${vendorId}`,
];

/** Money-adversarial-2 P0/P1 — platform-held cap for one source.
 *  paid is the vendor's collected total; only the card-collected
 *  slice sits in the platform merchant account. split_cash: the
 *  deposit is card, the cash balance is already the vendor's —
 *  paying paid again pays the balance twice. Applied wallet
 *  credit is the vendor's own refund debt being spent, never new
 *  platform cash. Settled card sessions, when present, are the
 *  ground truth (a split_online balance paid by vendor receipt
 *  is online but NOT platform-held). */
export function platformHeldAmount(input: {
  paid: number;
  paidOnline?: number | null;
  walletCreditApplied?: number | null;
  settledCardMinor?: number | null;
}): number {
  const paid = Math.max(0, round2(input.paid));
  const onlineCap = Math.max(
    0,
    round2(
      Math.min(paid, round2(input.paidOnline ?? paid)) -
        Math.max(0, round2(input.walletCreditApplied ?? 0)),
    ),
  );
  if (input.settledCardMinor != null)
    return Math.max(
      0,
      Math.min(onlineCap, round2(input.settledCardMinor / 100)),
    );
  return onlineCap;
}

/** Only a refund the PLATFORM itself paid out (card gateway back
 *  to the card, settled_customer) reduces a payout. A wallet/cash
 *  refund of a card order is the vendor's own debt to the
 *  customer — deducting it here too charged the vendor twice
 *  (money-adversarial-2 P1). */
export function refundReducesPayout(r: {
  status?: string | null;
  originalMethod?: string | null;
  originalReference?: string | null;
}): boolean {
  return (
    r.status === 'settled_customer' &&
    (r.originalMethod === 'card_gateway' ||
      String(r.originalReference ?? '').startsWith('card-session:'))
  );
}

interface CalcLine {
  kind: string;
  sourceType: string | null;
  sourceId: string | null;
  amount: number;
}

interface SettlementCalc {
  sales: number;
  refundsAmt: number;
  commissionAmt: number;
  net: number;
  lines: CalcLine[];
  fingerprint: string;
}

/** Canonical SHA-256 over the signed source lines (sorted, piastre-
 *  exact strings) + vendor/period/version. Any source change —
 *  new/changed order, refund, commission payment, another
 *  settlement paid/reserved — changes the fingerprint. */
function fingerprintOf(
  vendorId: string,
  periodStart: string | null,
  periodEnd: string | null,
  lines: CalcLine[],
): string {
  const canonical = {
    v: CALC_VERSION,
    vendorId,
    periodStart,
    periodEnd,
    lines: [...lines]
      .sort((a, b) =>
        `${a.kind}:${a.sourceId ?? ''}`.localeCompare(
          `${b.kind}:${b.sourceId ?? ''}`,
        ),
      )
      .map((l) => [l.kind, l.sourceType, l.sourceId, l.amount.toFixed(2)]),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function presentSettlement(s: Settlement, lines?: CalcLine[]) {
  return {
    id: s.id,
    vendorId: s.vendorId,
    period: s.period,
    periodStart: dayOf(s.periodStart),
    periodEnd: dayOf(s.periodEnd),
    sales: Number(s.sales),
    refundsAmt: Number(s.refundsAmt),
    commissionAmt: s.commissionAmt == null ? null : Number(s.commissionAmt),
    net: Number(s.net),
    fingerprint: s.fingerprint ?? null,
    calcVersion: s.calcVersion ?? null,
    ...(lines ? { lines } : {}),
    status: s.status,
    // Calc v2 direction is explicit: the platform pays the vendor
    // ONLY platform-held (card) money; vendor-collected sales and
    // commission owed are informational, never netted into net.
    // Adv4 P1-5: a negative-net row is a clawback DEBT the vendor
    // owes the platform (chargeback after payout), recovered by
    // offsetting future settlements — never a payable.
    direction:
      s.status === 'debt' || s.status === 'debt_settled' || Number(s.net) < 0
        ? 'vendor_owes_platform'
        : 'platform_to_vendor',
    isDebt: s.status === 'debt' || s.status === 'debt_settled',
    commissionDeducted: false,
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
    // RC-F1: canonical commission truth. Optional only so legacy unit
    // fakes constructing the service positionally keep working; in
    // the real module PeopleModule always provides it, and a missing
    // provider deducts 0 commission rather than inventing a formula.
    @Optional() private people?: PeopleService,
  ) {}

  /** RC-F1 canonical recalculation inside the caller's transaction.
   *  See the file header for the formula and the subscription-dues
   *  decision. `excludeSettlementId` is the settlement being
   *  re-verified at mark-paid (it must not reserve against itself). */
  private async computeSettlement(
    tx: EntityManager,
    vendor: Vendor,
    periodStart: string | null,
    periodEnd: string | null,
    excludeSettlementId?: string,
  ): Promise<SettlementCalc> {
    // Money-adversarial-3 P2-1: the cutoff is the PAYMENT day
    // (paidAt), not creation — an order created 31 Jan and paid
    // by card 2 Feb is February money. Sources stay cumulative
    // to periodEnd (prior/reserved deductions make each payout
    // incremental); periodStart bounds only the informational
    // sales/refundsAmt window.
    const within = (at: Date | string | null | undefined) => {
      if (!periodEnd) return true;
      const d = cairoDay(at);
      return !d || d <= periodEnd;
    };
    const inWindow = (at: Date | string | null | undefined) => {
      const d = cairoDay(at);
      if (!d) return true;
      if (periodStart && d < periodStart) return false;
      if (periodEnd && d > periodEnd) return false;
      return true;
    };
    // Money-adversarial-4 P2-10: ids first, parent locks, THEN
    // the full rows — reading orders/bookings before the locks
    // priced the payout on a pre-lock snapshot (a cancel/refund
    // committing while we waited was invisible).
    const orderIds = await tx
      .getRepository(Order)
      .find({ where: { vendorId: vendor.id }, select: { id: true } });
    const bookingIds = await tx
      .getRepository(Booking)
      .find({ where: { vendorId: vendor.id }, select: { id: true } });
    // Money-adversarial-3 P0-2/P0-3: shared refund-parent locks
    // (sorted, inside this tx after the vendor settlement lock)
    // so a card-refund create / wallet approve / cancel racing
    // this compute either commits first (and is seen below) or
    // waits and re-reads after payout. Lock order is global:
    // settlement -> refund-parent -> card-refund.
    const parentKeys = [
      ...orderIds.map((o) => ['order', o.id] as const),
      ...bookingIds.map((b) => ['booking', b.id] as const),
    ].sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`));
    for (const [kind, id] of parentKeys) await lockRefundParent(tx, kind, id);
    const orders = await tx
      .getRepository(Order)
      .find({ where: { vendorId: vendor.id } });
    const bookings = await tx
      .getRepository(Booking)
      .find({ where: { vendorId: vendor.id } });
    const refundRows = await tx
      .getRepository(RefundRequest)
      .find({ where: { vendorId: vendor.id } });
    const approved = refundRows.filter((r) =>
      APPROVED_REFUND_STATUSES.includes(r.status),
    );
    const refundByKey = new Map<
      string,
      { amount: number; originalTotal: number | null }
    >();
    for (const r of approved) {
      const key = r.kind === 'order' ? `o:${r.orderId}` : `b:${r.bookingId}`;
      const prev = refundByKey.get(key);
      refundByKey.set(key, {
        amount: round2((prev?.amount ?? 0) + Number(r.amount ?? 0)),
        originalTotal:
          prev?.originalTotal != null
            ? prev.originalTotal
            : r.originalTotal != null
              ? Number(r.originalTotal)
              : null,
      });
    }
    // Money-adversarial-4 P1-3: a cancelled/no-show source whose
    // refund is RESOLVED (a refund row exists and none is still
    // pending/disputed/cash-pending) has an earned retained
    // part: held minus the settled card-refund deduction below.
    // The delivered/completed-only gate trapped that retained
    // money at the platform forever. Unresolved (pending
    // decision) or no refund row at all stays unearned.
    const refundResolved = (kind: 'order' | 'booking', id: string) => {
      const rows = refundRows.filter((r) =>
        kind === 'order' ? r.orderId === id : r.bookingId === id,
      );
      return (
        rows.length > 0 &&
        !rows.some((r) =>
          ['pending', 'disputed', 'cash_pending_admin'].includes(r.status),
        )
      );
    };
    const lines: CalcLine[] = [];
    let sales = 0;
    const heldByKey = new Map<string, number>();
    // Settled card sessions are the ground truth of platform-held
    // money per source — WHATEVER the order's original payment
    // method (Money-adversarial-3 P1-3: an InstaPay deposit +
    // card balance used to strand the card balance forever
    // because held was gated on paymentMethod='card_gateway').
    // Legacy card rows with no session fall back to the
    // paidOnline cap under the card_gateway method gate.
    const settledCardByKey = new Map<string, number>();
    const sessionKeyById = new Map<string, string>();
    let cardSessions: CardGatewayCheckoutSession[] = [];
    // Fail-closed: a session-fetch/row error must abort the
    // calculation (caller's transaction rolls back). Swallowing
    // it paid the full paidOnline cap with no settled-session
    // cap and skipped in-flight/dispute deductions; a partial
    // row failure also left the maps populated while
    // cardSessions was reset, an inconsistent half-state.
    const refIds = [...orders.map((o) => o.id), ...bookings.map((b) => b.id)];
    cardSessions = refIds.length
      ? await tx.getRepository(CardGatewayCheckoutSession).find({
          where: { referenceId: In(refIds) },
        })
      : [];
    for (const cs of cardSessions) {
      if (cs.purpose !== 'order' && cs.purpose !== 'booking') continue;
      const k = `${cs.purpose === 'order' ? 'o' : 'b'}:${cs.referenceId}`;
      sessionKeyById.set(cs.id, k);
      // Adv4 P2-10: a card balance settled in February is not
      // January money — held sessions obey the same paidAt
      // cutoff as their parent (in-flight/dispute deductions
      // below stay whenever, they only protect).
      if (
        cs.settlementStatus === 'settled' &&
        within(cs.paidAt ?? cs.settledAt ?? cs.createdAt)
      )
        settledCardByKey.set(
          k,
          (settledCardByKey.get(k) ?? 0) + Number(cs.amountMinor ?? 0),
        );
    }
    for (const o of orders) {
      if (!within(o.paidAt ?? o.createdAt)) continue;
      const refundEntry = refundByKey.get(`o:${o.id}`);
      const m = orderMoney({
        status: o.status,
        paymentMethod: o.paymentMethod ?? null,
        paymentStatus: o.paymentStatus,
        total: Number(o.total),
        subtotal: Number(o.subtotal),
        cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
        approvedRefundAmount: refundEntry?.amount ?? 0,
        paidTotal: refundEntry?.originalTotal ?? undefined,
        paymentModeSnapshot: o.paymentModeSnapshot ?? null,
        amountDueNow: o.amountDueNow ?? null,
        balanceDue: o.balanceDue ?? null,
        balancePaidAt: o.balancePaidAt ?? null,
        commissionRate: 0,
        commissionAccrues: false,
      });
      if (m.paid > 0) {
        if (inWindow(o.paidAt ?? o.createdAt)) sales = round2(sales + m.paid);
        // Money-adversarial-3 P1-3 (earned gate): platform-held
        // money is payable only once the order is DELIVERED —
        // paying a paid-but-undelivered order, then cancelling +
        // card-refunding it, paid the same money twice with no
        // clawback. Cancelled money belongs back to the customer.
        const settledMinor = settledCardByKey.get(`o:${o.id}`);
        const orderEarned =
          o.status === 'delivered' ||
          (o.status === 'cancelled' && refundResolved('order', o.id));
        if (
          orderEarned &&
          (settledMinor != null || o.paymentMethod === 'card_gateway')
        ) {
          const held = platformHeldAmount({
            paid: m.paid,
            paidOnline: m.paidOnline,
            walletCreditApplied: Number(o.walletCreditApplied ?? 0),
            settledCardMinor: settledMinor ?? null,
          });
          if (held > 0) {
            heldByKey.set(`o:${o.id}`, held);
            lines.push({
              kind: 'platform_held_order',
              sourceType: 'order',
              sourceId: o.id,
              amount: held,
            });
          }
        }
      }
    }
    for (const b of bookings) {
      if (!within(b.paidAt ?? b.createdAt)) continue;
      const m = bookingMoney({
        status: b.status,
        paymentStatus: b.paymentStatus,
        totalPrice: Number(b.totalPrice),
        paidAmount: Number(b.paidAmount ?? 0),
        approvedRefundAmount: refundByKey.get(`b:${b.id}`)?.amount ?? 0,
        paymentMethod: b.paymentMethod ?? null,
        balanceMethod: b.balanceMethod ?? null,
        paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
        walletCreditApplied: Number(b.walletCreditApplied ?? 0),
        paidCashAmount: Number(b.paidCashAmount ?? 0),
        commissionRate: 0,
        commissionAccrues: false,
      });
      if (m.paid > 0) {
        if (inWindow(b.paidAt ?? b.createdAt)) sales = round2(sales + m.paid);
        // Earned gate (bookings): completed only — a future
        // booking's card deposit stays held until it happens.
        const settledMinor = settledCardByKey.get(`b:${b.id}`);
        const bookingEarned =
          b.status === 'completed' ||
          ((b.status === 'cancelled' || b.status === 'no_show') &&
            refundResolved('booking', b.id));
        const held =
          bookingEarned &&
          (settledMinor != null || b.paymentMethod === 'card_gateway')
            ? platformHeldAmount({
                paid: m.paid,
                paidOnline: m.paidOnline,
                // Money-adv5 P1-2: wallet credit is money the
                // vendor already holds (bookingMoney counts it in
                // paidOnline) — without this the platform paid it
                // to the vendor a second time. Mirror of orders.
                walletCreditApplied: Number(b.walletCreditApplied ?? 0),
                settledCardMinor: settledMinor ?? null,
              })
            : 0;
        if (held > 0) {
          heldByKey.set(`b:${b.id}`, held);
          lines.push({
            kind: 'platform_held_booking',
            sourceType: 'booking',
            sourceId: b.id,
            amount: held,
          });
        }
      }
    }
    // Money-adversarial-3 P0-2: ONE aggregated deduction per
    // source covering (a) card refunds the platform already paid
    // (settled_customer) WHENEVER they settled — a refund after
    // periodEnd still reduces this payout and changes the
    // mark-paid fingerprint; (b) in-flight card refunds
    // (requested/pending — requested reserves forever, P1-2);
    // (c) open disputes/chargebacks. Capped at held per source.
    // Aggregating under one kind/source keeps the fingerprint
    // stable when pending -> settled for the same amount.
    const deductByKey = new Map<string, number>();
    const addDeduction = (key: string, amount: number) => {
      if (!(amount > 0)) return;
      deductByKey.set(key, round2((deductByKey.get(key) ?? 0) + amount));
    };
    let refundsAmt = 0;
    for (const r of approved) {
      const amount = Math.max(0, round2(Number(r.amount ?? 0)));
      if (amount <= 0) continue;
      if (inWindow(r.createdAt)) refundsAmt = round2(refundsAmt + amount);
      if (!refundReducesPayout(r)) continue;
      addDeduction(
        r.kind === 'order' ? `o:${r.orderId}` : `b:${r.bookingId}`,
        amount,
      );
    }
    // Fail-closed, same as the session fetch above: swallowing
    // a refund/dispute fetch error paid out without those
    // deductions (and a refund error hid disputes entirely).
    const sessionIds = cardSessions.map((cs) => cs.id);
    if (sessionIds.length) {
      const inFlight = await tx.getRepository(CardGatewayRefund).find({
        where: {
          checkoutSessionId: In(sessionIds),
          status: In(['requested', 'pending']),
        },
      });
      for (const r of inFlight) {
        const key = sessionKeyById.get(r.checkoutSessionId);
        if (key) addDeduction(key, round2(Number(r.amountMinor ?? 0) / 100));
      }
      const openDisputes = await tx.getRepository(CardGatewayDispute).find({
        where: { checkoutSessionId: In(sessionIds), status: 'open' },
      });
      for (const d of openDisputes) {
        const key = sessionKeyById.get(d.checkoutSessionId);
        if (key) addDeduction(key, round2(Number(d.amountMinor ?? 0) / 100));
      }
    }
    for (const [key, total] of [...deductByKey.entries()].sort()) {
      const held = heldByKey.get(key) ?? 0;
      const deduct = Math.max(0, Math.min(total, held));
      if (deduct > 0)
        lines.push({
          kind: 'card_refund_or_reserve',
          sourceType: key.startsWith('o:') ? 'order' : 'booking',
          sourceId: key.slice(2),
          amount: -deduct,
        });
    }
    let commissionAmt = 0;
    if (this.people) {
      const summary = await this.people.subscriptionSummary(
        vendor,
        null,
        periodEnd ? new Date(`${periodEnd}T23:59:59.999Z`) : null,
        { mgr: tx, afterCommit: [] },
      );
      commissionAmt = settlementCommissionOwed(summary, periodEnd);
    }
    // commissionAmt is informational only in calc v2 (see header).
    const prior = await tx
      .getRepository(Settlement)
      .find({ where: { vendorId: vendor.id } });
    for (const s of prior) {
      if (excludeSettlementId && s.id === excludeSettlementId) continue;
      const amount = round2(Number(s.net ?? 0));
      if (amount === 0) continue;
      const legacy = !s.fingerprint || (s.calcVersion ?? 0) < CALC_VERSION;
      if (s.status === 'paid')
        lines.push({
          // Money-adversarial-3 P2-2: a legacy v1 PAID settlement
          // really did move money out, so it still deducts (the
          // recovery is declared on its own line kind for the
          // owner, never silent). A legacy v1 REVIEW row can
          // never be paid (mark-paid refuses it), so it must not
          // reserve — deleting it used to break v2 fingerprints.
          kind: legacy
            ? 'prior_paid_settlement_legacy_v1'
            : 'prior_paid_settlement',
          sourceType: 'settlement',
          sourceId: s.id,
          amount: -amount,
        });
      else if (s.status === 'review' && !legacy)
        lines.push({
          kind: 'review_reserved',
          sourceType: 'settlement',
          sourceId: s.id,
          amount: -amount,
        });
      else if (s.status === 'debt')
        // Adv4 P1-5: the cumulative formula already carries the
        // negative (held - refunds - prior paid), so the debt
        // row itself must NOT deduct again — it is the visible
        // record, declared as a zero line so fingerprints change
        // when a debt opens/closes.
        lines.push({
          kind: 'clawback_debt_open',
          sourceType: 'settlement',
          sourceId: s.id,
          amount: 0,
        });
    }
    const net = round2(lines.reduce((a, l) => a + l.amount, 0));
    return {
      sales,
      refundsAmt,
      commissionAmt,
      net,
      lines,
      fingerprint: fingerprintOf(vendor.id, periodStart, periodEnd, lines),
    };
  }

  /** Audit row inside the caller's transaction (atomic with the
   *  money change — a settlement can never exist unaudited). */
  private async auditTx(
    tx: EntityManager,
    actorId: string,
    action: string,
    resourceId: string,
    resourceName: string,
    details: Record<string, unknown>,
  ) {
    const actor = await tx
      .getRepository(User)
      .findOne({ where: { id: actorId } });
    const repo = tx.getRepository(AuditLog);
    await repo.save(
      repo.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType: 'settlement',
        resourceId,
        resourceName,
        details,
      }),
    );
  }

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

  async list(
    user?: AuthedUser,
    opts?: { limit?: string | number; offset?: string | number },
  ) {
    // Money-adv7 P2-5: scoped filter in SQL + bounded page (was:
    // load every settlement row, filter in memory, return all).
    // Default page 500 mirrors listSubscribers; callers page with
    // limit/offset. Response shape unchanged (array).
    const rawLimit = Number(opts?.limit);
    const take =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(500, Math.floor(rawLimit))
        : 500;
    const rawOffset = Number(opts?.offset);
    const skip =
      Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    // Phase1A.2: scoped subscriptions.manage holder lists ONLY his
    // vendor's settlements (was: every vendor's money rows).
    let scopeVendorId: string | null = null;
    if (user) {
      const eff = await effectivePermissions(this.ds, user);
      scopeVendorId = eff.scopeVendorId ?? null;
    }
    const rows = await this.settlements.find({
      where: scopeVendorId ? { vendorId: scopeVendorId } : {},
      // Stable total order: createdAt alone leaves same-timestamp
      // rows in unspecified order, so take/skip pages could repeat
      // one settlement and drop another across a page boundary
      // (frontend concatenates pages; STL-<id8> numbering then
      // duplicates/misses). id is the PK — unique tiebreak.
      order: { createdAt: 'DESC', id: 'DESC' },
      take,
      skip,
    });
    return rows.map((r) => presentSettlement(r));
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
    // RC-F1: client amounts are ignored, but garbage still gets an
    // honest Arabic 400 (sign + decimal ceiling) instead of passing
    // silently — direct callers bypass the DTO.
    if (dto.sales !== undefined)
      assertMoneyNotNegative(dto.sales, 'مبلغ المبيعات في التسوية');
    if (dto.refundsAmt !== undefined)
      assertMoneyNotNegative(dto.refundsAmt, 'مبلغ الاستردادات في التسوية');
    if (dto.net !== undefined && !(round2(dto.net) >= 0))
      throw new BadRequestException('صافي التسوية لازم يكون أكبر من صفر');
    assertMoneyCap(dto.sales ?? 0, 'المبيعات');
    assertMoneyCap(dto.refundsAmt ?? 0, 'الاستردادات');
    assertMoneyCap(dto.net ?? 0, 'الصافي');
    // RC-F1 period: dates both-or-neither, real Cairo days, end not
    // before start; period label derived from the dates when absent.
    const periodStart = dto.periodStart?.trim() || null;
    const periodEnd = dto.periodEnd?.trim() || null;
    if (!!periodStart !== !!periodEnd)
      throw new BadRequestException(
        'لازم تبعت تاريخ بداية الفترة ونهايتها مع بعض، أو متبعتش تواريخ خالص',
      );
    if (
      (periodStart && !isRealDateStr(periodStart)) ||
      (periodEnd && !isRealDateStr(periodEnd))
    )
      throw new BadRequestException('تواريخ فترة التسوية مش صحيحة');
    if (periodStart && periodEnd && periodEnd < periodStart)
      throw new BadRequestException(
        'نهاية فترة التسوية قبل بدايتها — راجع التواريخ',
      );
    const period =
      dto.period?.trim() ||
      (periodStart && periodEnd ? `${periodStart}..${periodEnd}` : '');
    if (!period)
      throw new BadRequestException(
        'لازم تحدد فترة التسوية أو تاريخ بدايتها ونهايتها',
      );
    // RC-F1: one advisory lock PER VENDOR (was vendor+period) so
    // create/mark-paid/delete for the same activity always serialize;
    // overlap + recalculation + lines + audit all happen inside this
    // one transaction, notification after commit.
    let created: ReturnType<typeof presentSettlement>;
    try {
      created = await this.ds.transaction(async (tx) => {
        for (const key of settlementLockKeys(dto.vendorId))
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const existing = await tx
          .getRepository(Settlement)
          .find({ where: { vendorId: dto.vendorId } });
        // Duplicate period is a 409 conflict even when the reserved
        // payout leaves net 0 for a second create — checking net
        // first turned concurrent/duplicate creates into a 400
        // «nothing to pay» and hid the existing settlement.
        for (const s of existing) {
          if (
            (s.status === 'review' || s.status === 'paid') &&
            s.period === period
          ) {
            throw new ConflictException(
              s.status === 'paid'
                ? 'توجد تسوية مدفوعة بالفعل لهذا التاجر عن هذه الفترة'
                : 'توجد تسوية قيد المراجعة بالفعل لهذا التاجر عن هذه الفترة',
            );
          }
        }
        const calc = await this.computeSettlement(
          tx,
          v,
          periodStart,
          periodEnd,
        );
        if (calc.net === 0)
          throw new BadRequestException(
            `مفيش مبلغ محصّل لدى المنصة يتصرف للنشاط ده — الصافي المحسوب ${calc.net} جنيه. مبيعات النشاط بيحصّلها التاجر بنفسه من العميل، والتسوية بتصرف بس اللي المنصة حصّلته فعلًا (بطاقة)، والعمولة المستحقة بتتدفع من مستحقات العمولة لوحدها`,
          );
        // Adv4 P1-5: negative net is a clawback DEBT record
        // (chargeback/refund after payout), not a refusal — the
        // debt used to be unrecordable and invisible. It is
        // recovered by offsetting future settlements (the
        // cumulative formula already carries it) and closes
        // when a later settlement pays out positive.
        const isDebt = calc.net < 0;
        for (const s of existing) {
          if (s.status === 'debt') {
            // Same open-debt net = same snapshot (the fingerprint
            // itself shifts once the debt row exists, via the
            // clawback_debt_open zero line).
            if (isDebt && Number(s.net) === calc.net)
              throw new ConflictException(
                'الدين ده متسجل أصلًا بنفس الأرقام — هيتخصم من تسويات النشاط الجاية لحد ما يتغطى',
              );
            continue;
          }
          if (s.status !== 'review' && s.status !== 'paid') continue;
          // A debt record may share the paid settlement's period
          // (that is exactly the chargeback-after-payout case);
          // a review row still blocks everything (its reserve is
          // inside the computed net).
          if (isDebt && s.status === 'paid') continue;
          if (s.period === period) {
            throw new ConflictException(
              s.status === 'paid'
                ? 'توجد تسوية مدفوعة بالفعل لهذا التاجر عن هذه الفترة'
                : 'توجد تسوية قيد المراجعة بالفعل لهذا التاجر عن هذه الفترة',
            );
          }
          const sStart = dayOf(s.periodStart);
          const sEnd = dayOf(s.periodEnd);
          if (s.status === 'review' && (!sStart || !sEnd)) {
            throw new ConflictException(
              'في تسوية قديمة قيد المراجعة من غير تواريخ فترة لهذا النشاط — اصرفها أو امسحها الأول قبل ما تعمل تسوية جديدة',
            );
          }
          if (
            periodStart &&
            periodEnd &&
            sStart &&
            sEnd &&
            sStart <= periodEnd &&
            periodStart <= sEnd
          ) {
            throw new ConflictException(
              'فترة التسوية دي بتتداخل مع تسوية موجودة لهذا النشاط — اختار فترة تانية أو راجع التسويات الموجودة',
            );
          }
        }
        const repo = tx.getRepository(Settlement);
        const saved = await repo.save(
          repo.create({
            vendorId: dto.vendorId,
            period,
            periodStart,
            periodEnd,
            sales: calc.sales,
            refundsAmt: calc.refundsAmt,
            commissionAmt: calc.commissionAmt,
            net: calc.net,
            fingerprint: calc.fingerprint,
            calcVersion: CALC_VERSION,
            status: isDebt ? 'debt' : 'review',
            createdBy: u.id,
          }),
        );
        const lineRepo = tx.getRepository(SettlementLine);
        await lineRepo.save(
          calc.lines.map((l) =>
            lineRepo.create({ settlementId: saved.id, ...l }),
          ),
        );
        await this.auditTx(
          tx,
          u.id,
          isDebt ? 'settlement.debt_recorded' : 'settlement.created',
          saved.id,
          period,
          {
            vendorId: dto.vendorId,
            period,
            periodStart,
            periodEnd,
            sales: calc.sales,
            refundsAmt: calc.refundsAmt,
            commissionAmt: calc.commissionAmt,
            net: calc.net,
            fingerprint: calc.fingerprint,
            calcVersion: CALC_VERSION,
          },
        );
        return presentSettlement(saved, calc.lines);
      });
    } catch (e) {
      if ((e as { code?: string })?.code === '23505') {
        throw new ConflictException(
          'توجد تسوية بالفعل لهذا التاجر عن هذه الفترة',
        );
      }
      throw e;
    }
    // Notification only after commit (the settlement + audit are
    // durable before the vendor hears about them).
    await this.notifyVendorOwner(
      dto.vendorId,
      u.id,
      created.isDebt ? 'دين تسوية على نشاطك' : 'تسوية جديدة لنشاطك',
      created.isDebt
        ? `اتسجل دين تسوية على نشاطك عن فترة ${period} بمبلغ ${Math.abs(created.net)} جنيه (استرداد/نزاع بعد صرف سابق) — هيتخصم من تسوياتك الجاية لحد ما يتغطى`
        : `اتعملت تسوية لنشاطك عن فترة ${period} بصافي ${created.net} جنيه — قيد المراجعة لحد ما تتصرف`,
      { settlementId: created.id, period, net: created.net },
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
    if (!pre) throw new NotFoundException('التسوية غير موجودة');
    await assertNotSelfDealing(this.ds, u, pre.createdBy);
    const sv = await this.vendors.findOne({ where: { id: pre.vendorId } });
    await assertNotSelfDealing(this.ds, u, sv?.ownerId);
    // RC-F1: under the per-vendor lock, re-verify the fingerprint
    // against today's source rows before paying — if the source
    // changed since creation (new order/refund/commission payment,
    // another settlement moved), paying the stale net would pay the
    // wrong money: Arabic 409, delete + recreate. Legacy rows with
    // no fingerprint / calc v1 are refused outright (below).
    // The conditional UPDATE ... WHERE status='review' stays the
    // atomic claim (R3-D121); audit is inside the same transaction.
    const paid = await this.ds.transaction(async (tx) => {
      for (const key of settlementLockKeys(pre.vendorId))
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      const repo = tx.getRepository(Settlement);
      const s = await repo.findOne({ where: { id } });
      if (!s) throw new NotFoundException('التسوية غير موجودة');
      if (s.status === 'paid')
        throw new ConflictException('هذه التسوية مدفوعة بالفعل');
      if (s.status === 'debt' || s.status === 'debt_settled')
        throw new ConflictException(
          'دي تسوية دين على النشاط مش مبلغ يتصرف — الدين بيتغطى بخصمه من تسويات النشاط الجاية، وبيتقفل تلقائيًا لما تسوية موجبة تتصرف',
        );
      if (s.status !== 'review')
        throw new ConflictException(
          'لا يمكن اعتبار التسوية مدفوعة إلا وهي قيد المراجعة',
        );
      // Money-adversarial-2 P0: a legacy (v1 / fingerprint-less)
      // review settlement must NEVER pay its stored net — v1
      // netted vendor-collected sales, so paying it after the v2
      // publish pays those sales a second time. Delete +
      // recreate under calc v2 is the only path.
      if (!s.fingerprint || (s.calcVersion ?? 0) < CALC_VERSION)
        throw new ConflictException(
          'التسوية دي قديمة (قبل حساب المنصة المحتجَز) وصافيها المخزن مايتصرفش — امسحها واعملها من جديد بالأرقام الحالية',
        );
      if (s.fingerprint) {
        const vendor =
          sv ??
          (await tx
            .getRepository(Vendor)
            .findOne({ where: { id: s.vendorId } }));
        if (!vendor) throw new NotFoundException('النشاط غير موجود');
        const calc = await this.computeSettlement(
          tx,
          vendor,
          dayOf(s.periodStart),
          dayOf(s.periodEnd),
          s.id,
        );
        if (calc.fingerprint !== s.fingerprint)
          throw new ConflictException(
            'أرقام المصدر اتغيرت من ساعة ما التسوية اتعملت (طلبات أو استردادات أو عمولة أو تسويات تانية) — ماينفعش تصرف الصافي القديم، امسح التسوية واعملها من جديد بالأرقام الحالية',
          );
      }
      const res = await repo.update(
        { id, status: 'review' },
        { status: 'paid', paidDate: new Date().toISOString(), paidBy: u.id },
      );
      if ((res.affected ?? 0) !== 1)
        throw new ConflictException('هذه التسوية مدفوعة بالفعل');
      // Adv4 P1-5: a positive payout means the cumulative net
      // recovered past every open clawback debt — close them.
      const openDebts = await repo.find({
        where: { vendorId: s.vendorId, status: 'debt' },
      });
      for (const d of openDebts) {
        await repo.update(
          { id: d.id, status: 'debt' },
          { status: 'debt_settled' },
        );
        await this.auditTx(
          tx,
          u.id,
          'settlement.debt_settled',
          d.id,
          d.period,
          {
            vendorId: s.vendorId,
            period: d.period,
            net: Number(d.net),
            settledBySettlementId: id,
          },
        );
      }
      const after = await repo.findOne({ where: { id } });
      await this.auditTx(tx, u.id, 'settlement.marked_paid', id, s.period, {
        vendorId: s.vendorId,
        period: s.period,
        net: Number(s.net),
        fingerprint: s.fingerprint ?? null,
      });
      return presentSettlement(after!);
    });
    await this.notifyVendorOwner(
      paid.vendorId,
      u.id,
      'اتصرفت تسويتك',
      `تسوية فترة ${paid.period} بصافي ${paid.net} جنيه اتعلّمت مدفوعة`,
      { settlementId: id, period: paid.period, net: paid.net },
    );
    return paid;
  }

  /** R64 (D1-7) — حذف تسوية واحدة (مالك فقط، نمط F6).
   *  - status = 'review': يُحذف مع بنوده (RC-F1) وتدقيقه في معاملة
   *    واحدة تحت قفل النشاط؛ وحذفه يحرر الفترة لإعادة الإنشاء.
   *  - status = 'paid': سجل دفع مكتمل — 409، تاريخ الدفع لا يُحذف. */
  async deleteSettlement(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'settlements.delete');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('التسوية غير موجودة');
    const pre = await this.settlements.findOne({ where: { id } });
    if (!pre) throw new NotFoundException('التسوية غير موجودة');
    const result = await this.ds.transaction(async (tx) => {
      for (const key of settlementLockKeys(pre.vendorId))
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      const repo = tx.getRepository(Settlement);
      const s = await repo.findOne({ where: { id } });
      if (!s) throw new NotFoundException('التسوية غير موجودة');
      if (s.status === 'paid') {
        throw new ConflictException(
          'ماينفعش تمسح تسوية مدفوعة: هي سجل صرف مكتمل — سجل الصرف عمره ما يتمسح',
        );
      }
      if (s.status === 'debt' || s.status === 'debt_settled') {
        throw new ConflictException(
          'ماينفعش تمسح تسوية دين: هي سجل مال مستحق للمنصة على النشاط وبيتقفل بتغطيته من تسويات جاية، مش بالحذف',
        );
      }
      const { vendorId, period, status } = s;
      await tx.getRepository(SettlementLine).delete({ settlementId: id });
      const res = await repo.delete({ id, status: 'review' });
      if ((res.affected ?? 0) !== 1)
        throw new ConflictException(
          'لا يمكن حذف تسوية مدفوعة: هي سجل دفع مكتمل — تاريخ الدفع لا يُحذف أبدًا',
        );
      await this.auditTx(tx, admin.id, 'settlement.deleted', id, period, {
        vendorId,
        period,
        status,
        net: Number(s.net),
        fingerprint: s.fingerprint ?? null,
      });
      return { deleted: true, settlementId: id, vendorId, period };
    });
    return result;
  }
}

@Controller('settlements')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('subscriptions.manage')
export class SettlementsController {
  constructor(private svc: SettlementsService) {}

  @Get() list(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.list(u, { limit, offset });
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
    // RC-F1: canonical commission (PeopleService.subscriptionSummary).
    // PeopleModule does not import SettlementsModule — no cycle.
    PeopleModule,
    TypeOrmModule.forFeature([
      Settlement,
      SettlementLine,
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
