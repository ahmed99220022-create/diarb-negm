// Coverage-API P2-6 (2026-12-21) — DTO class for every formerly
// bare `@Body()` inline-typed handler body.
//
// Why: the global ValidationPipe (main.ts, whitelist+transform)
// only acts when the parameter metatype is a DTO CLASS. Inline
// object types (`@Body() b: { reason?: string }`) have metatype
// Object, so the pipe did nothing and safety rested entirely on
// each service hand-picking fields — one future `...dto` spread
// would open mass-assignment. With a class here, whitelist strips
// every undeclared field before the handler runs.
//
// Field policy, by what the handler/service already enforced:
//  - Typed string/number/boolean fields get real validators with
//    generous length caps. Numeric/boolean strings from older
//    clients are coerced (null/undefined preserved exactly, so
//    "absent" never becomes 0/false); anything else is a 400.
//  - Fields the service deliberately types `unknown` and validates
//    itself with Arabic errors (receipt shapes, emergency shapes,
//    vendor profile, action input, …) are `@Allow()`: the DTO's
//    job for them is the whitelist — declared fields pass through
//    untouched to the existing service validation, undeclared
//    fields are stripped. No behaviour change for valid payloads.
// Webhook bodies (card-gateway/whatsapp) stay `unknown` by design:
// they are signature-verified over the raw bytes, not DTO-shaped.
import {
  Allow,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  Max,
  Min,
  IsString,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';

/** Numeric string -> number; null/undefined/'' and non-numeric
 *  values pass through unchanged (IsNumber then rejects the
 *  non-numeric, IsOptional skips the absent). */
const coerceNumber = () =>
  Transform(({ value }: { value: unknown }) =>
    value === null || value === undefined || value === ''
      ? value
      : typeof value === 'string' && Number.isFinite(Number(value))
        ? Number(value)
        : value,
  );

/** 'true'/'false' -> boolean; anything else passes through for
 *  IsBoolean to reject. Absent stays absent. */
const coerceBoolean = () =>
  Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  );

// ---- shared small shapes -------------------------------------------

export class ReasonBodyDto {
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
}

export class ReasonCodeBodyDto {
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
  @IsOptional() @IsString() @MaxLength(128) reasonCode?: string;
}

export class DecisionNoteBodyDto {
  @IsOptional() @coerceBoolean() @IsBoolean() upheld?: boolean;
  @IsOptional() @IsString() @MaxLength(5000) note?: string;
}

export class AmountReasonIdempotencyBodyDto {
  @IsOptional() @coerceNumber() @IsNumber() amount?: number;
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
  @IsOptional() @IsString() @MaxLength(255) idempotencyKey?: string;
}

export class ConfirmTextBodyDto {
  @IsOptional() @Allow() confirmText?: unknown;
  @IsOptional() @Allow() previewHash?: unknown;
}

export class IdempotencyKeyBodyDto {
  @IsOptional() @IsString() @MaxLength(255) idempotencyKey?: string;
}

export class ChatBodyDto {
  @IsOptional() @Allow() body?: unknown;
}

export class MessageBodyDto {
  @IsOptional() @IsString() @MaxLength(10000) message?: string;
}

export class DateBodyDto {
  @IsOptional() @IsString() @MaxLength(64) date?: string;
}

export class PeriodBodyDto {
  @IsOptional() @IsString() @MaxLength(64) period?: string;
}

export class DaysBodyDto {
  @IsOptional() @coerceNumber() @IsNumber() days?: number;
}

export class AcceptBodyDto {
  @IsOptional() @coerceBoolean() @IsBoolean() accept?: boolean;
}

export class CodeBodyDto {
  @IsOptional() @Allow() code?: unknown;
}

// ---- auth -----------------------------------------------------------

export class ExceptCurrentBodyDto {
  @IsOptional() @coerceBoolean() @IsBoolean() exceptCurrent?: boolean;
}

export class LogoutPendingBodyDto {
  @IsOptional() @Allow() userId?: unknown;
  @IsOptional() @Allow() nonce?: unknown;
}

// ---- admin ----------------------------------------------------------

export class AdminUserProfileBodyDto {
  @IsOptional() @Allow() fullName?: unknown;
  @IsOptional() @Allow() phone?: unknown;
  @IsOptional() @Allow() email?: unknown;
  @IsOptional() @Allow() city?: unknown;
  @IsOptional() @Allow() gender?: unknown;
}

// ---- catalog --------------------------------------------------------

export class VendorProfileBodyDto {
  @IsOptional() @Allow() nameAr?: unknown;
  @IsOptional() @Allow() description?: unknown;
  @IsOptional() @Allow() hours?: unknown;
  @IsOptional() @Allow() area?: unknown;
  @IsOptional() @Allow() city?: unknown;
  @IsOptional() @Allow() phone?: unknown;
  @IsOptional() @Allow() lat?: unknown;
  @IsOptional() @Allow() lng?: unknown;
  @IsOptional() @Allow() categoryId?: unknown;
  @IsOptional() @Allow() imageUrl?: unknown;
  @IsOptional() @Allow() workingDays?: unknown;
  @IsOptional() @Allow() workingHours?: unknown;
  @IsOptional() @Allow() closedFrom?: unknown;
  @IsOptional() @Allow() closedUntil?: unknown;
  @IsOptional() @Allow() closedReason?: unknown;
  @IsOptional() @Allow() carsKind?: unknown;
}

export class EmergencyClosureBodyDto {
  @IsOptional() @Allow() closedFrom?: unknown;
  @IsOptional() @Allow() closedUntil?: unknown;
  @IsOptional() @Allow() closedReason?: unknown;
}

export class VendorPrepBodyDto {
  @IsOptional() @Allow() prepMinutes?: unknown;
  @IsOptional() @Allow() pickupWindowMinutes?: unknown;
}

export class VendorStatusBodyDto {
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'suspended'])
  status!: 'pending' | 'approved' | 'rejected' | 'suspended';
  @IsOptional() @IsString() @MaxLength(128) ownerId?: string;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
}

export class AiImageApproveBodyDto {
  @IsOptional() @Allow() confirmNoPeopleOrBrands?: unknown;
  @IsOptional() @Allow() confirmMatchesProduct?: unknown;
}

export class CleanupOrphansBodyDto {
  @IsOptional() @Allow() force?: unknown;
  @IsOptional() @IsString() @MaxLength(128) confirm?: string;
}

export class AiImageBodyDto {
  @IsOptional() @Allow() nameAr?: unknown;
  @IsOptional() @Allow() description?: unknown;
  @IsOptional() @Allow() productId?: unknown;
}

/** Multipart import options (fields arrive as form strings; the
 *  controller's parseImportOptions owns their validation). */
export class ImportOptionsBodyDto {
  @IsOptional() @Allow() mapping?: unknown;
  @IsOptional() @Allow() onlyRows?: unknown;
  @IsOptional() @Allow() duplicateStrategy?: unknown;
  @IsOptional() @Allow() fingerprint?: unknown;
  @IsOptional() @Allow() allowDuplicates?: unknown;
  // Notify7 proof (live DB/HTTP): the confirm form sends this key
  // and importProducts REQUIRES it, but the whitelist pipe stripped
  // it here — every real Excel confirm failed 400 «مفتاح منع
  // التكرار» despite the frontend sending it. Declare it.
  @IsOptional() @Allow() idempotencyKey?: unknown;
}

export class ProductIdsBodyDto {
  @IsOptional() @Allow() productIds?: unknown;
  // Semantic2 P2-2: import/undo sends {batchId} via fetch();
  // undeclared, whitelist stripped it and undo lost its batch.
  @IsOptional() @Allow() batchId?: unknown;
}

export class TranslationRetryBodyDto {
  @IsOptional() @Allow() field?: unknown;
}

export class TranslationEditBodyDto {
  @IsOptional() @Allow() field?: unknown;
  @IsOptional() @Allow() text?: unknown;
}

export class FingerprintBodyDto {
  @IsOptional() @Allow() fingerprint?: unknown;
}

// ---- commerce -------------------------------------------------------

export class ReceiptSubmitBodyDto {
  @IsOptional() @Allow() method?: unknown;
  @IsOptional() @Allow() receiptNumber?: unknown;
  @IsOptional() @Allow() amount?: unknown;
  @IsOptional() @Allow() receiptPhotoUrl?: unknown;
  @IsOptional() @Allow() ocrText?: unknown;
  @IsOptional() @Allow() ocrPayeeName?: unknown;
  @IsOptional() @Allow() ocrPayeeNumber?: unknown;
}

export class MarkPaidBodyDto {
  @IsOptional() @Allow() receiptNumber?: unknown;
  @IsOptional() @Allow() amount?: unknown;
}

export class PriceBodyDto {
  @IsOptional() @Allow() price?: unknown;
  @IsOptional() @Allow() itemsText?: unknown;
}

export class PaymentMethodBodyDto {
  @IsOptional() @Allow() paymentMethod?: unknown;
  @IsOptional() @Allow() couponCode?: unknown;
}

export class OrderStatusBodyDto {
  @IsOptional() @IsString() @MaxLength(64) status?: string;
  @IsOptional() @coerceBoolean() @IsBoolean() force?: boolean;
  @IsOptional() @Allow() prepMinutes?: unknown;
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
}

export class DeliveryStatusBodyDto {
  @IsOptional() @IsString() @MaxLength(64) status!: string;
  @IsOptional() @IsString() @MaxLength(4096) proofImageUrl?: string;
}

export class EmergencyAbsenceBodyDto {
  @IsOptional() @Allow() startsAt?: unknown;
  @IsOptional() @Allow() endsAt?: unknown;
  @IsOptional() @Allow() reason?: unknown;
  @IsOptional() @Allow() clearWindowId?: unknown;
}

export class EmergencyExtraSlotBodyDto {
  @IsOptional() @Allow() date?: unknown;
  @IsOptional() @Allow() startTime?: unknown;
  @IsOptional() @Allow() durationMins?: unknown;
  @IsOptional() @Allow() preview?: unknown;
  @IsOptional() @Allow() notifyPatients?: unknown;
}

export class EmergencyRegroupBodyDto {
  @IsOptional() @Allow() sourceDate?: unknown;
  @IsOptional() @Allow() sourceHour?: unknown;
  @IsOptional() @Allow() bookingIds?: unknown;
  @IsOptional() @Allow() targetDate?: unknown;
  @IsOptional() @Allow() targetStartTime?: unknown;
  @IsOptional() @Allow() minutesPerPatient?: unknown;
  @IsOptional() @Allow() preview?: unknown;
  @IsOptional() @Allow() notifyPatients?: unknown;
}

export class EmergencyChoiceBodyDto {
  @IsOptional() @Allow() choice?: unknown;
  @IsOptional() @Allow() resourceId?: unknown;
  @IsOptional() @Allow() date?: unknown;
  @IsOptional() @Allow() startTime?: unknown;
}

export class RescheduleBodyDto {
  @IsOptional() @IsString() @MaxLength(64) date?: string;
  @IsOptional() @IsString() @MaxLength(64) startTime?: string;
  @IsOptional() @IsString() @MaxLength(64) timeSlot?: string;
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
}

export class RescheduleBatchBodyDto {
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
  @IsOptional() @Allow() moves?: Array<{
    bookingId: string;
    date?: string;
    startTime?: string;
    timeSlot?: string;
  }>;
}

export class ReassignBodyDto {
  @IsOptional() @IsString() @MaxLength(128) courierId?: string;
  @IsOptional() @IsString() @MaxLength(5000) reason?: string;
}

export class OlderThanHoursBodyDto {
  @IsOptional() @coerceNumber() @IsNumber() olderThanHours?: number;
}

// ---- ops ------------------------------------------------------------

export class DocumentReviewBodyDto {
  @IsOptional()
  @IsIn(['approved', 'rejected'])
  status!: 'approved' | 'rejected';
  @IsOptional() @IsString() @MaxLength(5000) note?: string;
}

export class AdReviewBodyDto {
  @IsOptional()
  @IsIn(['approved', 'rejected', 'stopped', 'banned'])
  status!: 'approved' | 'rejected' | 'stopped' | 'banned';
  @IsOptional() @IsString() @MaxLength(5000) note?: string;
  @IsOptional() @coerceBoolean() @IsBoolean() banOwner?: boolean;
}

export class AdUpdateBodyDto {
  @IsOptional() @Allow() titleAr?: unknown;
  @IsOptional() @Allow() description?: unknown;
  @IsOptional() @Allow() itemPrice?: unknown;
  @IsOptional() @Allow() area?: unknown;
  @IsOptional() @Allow() adType?: unknown;
  @IsOptional() @Allow() contactPhone?: unknown;
  @IsOptional() @Allow() sizeSqm?: unknown;
  @IsOptional() @Allow() features?: unknown;
  @IsOptional() @Allow() imageUrl?: unknown;
}

// ---- people ---------------------------------------------------------

export class CourierPermissionsBodyDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  permissions?: string[];
  @IsOptional() @Allow() permissionWindows?: unknown;
  @IsOptional() @IsString() @MaxLength(128) expiresAt?: string | null;
}

export class CategoryTiersBodyDto {
  @IsOptional() @Allow() tiers?: Array<{
    category: string;
    size?: string;
    amount: number;
  }>;
  // Accepted for API compatibility (mutations5); stage6 union keeps
  // the stricter rule: an empty tier list is rejected regardless.
  @IsOptional() @IsBoolean() confirmEmpty?: boolean;
}

export class VendorFeesBodyDto {
  @IsOptional() @coerceNumber() @IsNumber() amountMonthly?: number;
  // Semantic-stage4 P2-S4-9b: same ceiling as delivery companies
  // (0-100, max 2 decimals) — 12.345 must not pass for a vendor
  // activity while a company rejects it.
  @IsOptional()
  @coerceNumber()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  commissionPercent?: number;
  @IsOptional() @IsString() @MaxLength(64) revenueModel?: string;
  @IsOptional() @IsString() @MaxLength(64) effectiveDate?: string;
}

export class DelegateBodyDto {
  @IsOptional() @IsString() @MaxLength(128) userId?: string | null;
}

export class ExtendDeadlineBodyDto {
  @IsOptional() @Allow() days?: unknown;
  @IsOptional() @Allow() until?: unknown;
  @IsOptional() @IsString() @MaxLength(128) statementId?: string;
}

export class FrozenBodyDto {
  @IsOptional() @Allow() frozen?: unknown;
  @IsOptional() @Allow() reason?: unknown;
}

export class MarkCashPaidBodyDto {
  @IsOptional() @coerceNumber() @IsNumber() months?: number;
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  periods?: string[];
  @IsOptional() @coerceNumber() @IsNumber() amount?: number;
  @IsOptional() @IsString() @MaxLength(64) method?: string;
  @IsOptional() @IsString() @MaxLength(255) idempotencyKey?: string;
}

export class SweepBodyDto {
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
  @IsOptional() @coerceBoolean() @IsBoolean() force?: boolean;
}

export class TzBodyDto {
  @IsOptional() @IsString() @MaxLength(128) tz?: string;
}

export class CommissionCashPaidBodyDto {
  @IsOptional() @coerceNumber() @IsNumber() amount?: number;
  @IsOptional() @IsString() @MaxLength(64) method?: string;
  @IsOptional() @IsString() @MaxLength(255) idempotencyKey?: string;
}

// ---- uploads / action registry --------------------------------------

export class UploadDeleteBodyDto {
  @IsOptional() @Allow() url?: unknown;
  @IsOptional() @Allow() path?: unknown;
}

export class ActionPreviewBodyDto {
  @IsOptional() @Allow() input?: unknown;
}

export class ActionExecuteBodyDto {
  @IsOptional() @Allow() input?: unknown;
  @IsOptional() @Allow() confirmText?: unknown;
  @IsOptional() @Allow() previewHash?: unknown;
  @IsOptional() @Allow() idempotencyKey?: unknown;
}
