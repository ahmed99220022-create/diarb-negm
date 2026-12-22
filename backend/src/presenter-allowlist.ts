// Depths adversarial fix (2026-12-21) — explicit presenter allowlists.
//
// Root cause of presenters P1-1/P1-3 and P2-3/P2-4: presenters spread
// the whole entity (`...o`) and deleted a few known-sensitive fields,
// so every NEW column leaked automatically to every legitimate reader.
// Here the default is the opposite: a field reaches a viewer only if it
// is listed for that viewer below. Adding a column to an entity adds
// NOTHING to any response until a human adds it to a list here.
//
// Viewer kinds: customer (the buyer/patient), vendor (the business
// owner/employee acting for the business), owner (platform owner /
// admin), courier (delivery courier), guest/public (storefront).

export type PresenterViewer =
  | 'customer'
  | 'vendor'
  | 'owner'
  | 'courier'
  | 'guest';

/** Stage6 residual (2026-12-22): presenters are safe-by-default for
 *  ANY viewer value, not only the typed ones. An unknown/guest
 *  viewer normalises to 'guest' (fail closed) instead of crashing
 *  on ORDER_FIELDS[viewer] or — worse — falling through to the
 *  explicit post-allowlist fields (customer name/phone/address,
 *  payment snapshots, vendorDepositAmount) that presentOrder /
 *  presentBooking add for legitimate parties. Party viewers keep
 *  their exact current contracts; off-party viewers get only the
 *  minimal id/number shape from the presenters. */
const PRESENTER_VIEWERS: readonly string[] = [
  'customer',
  'vendor',
  'owner',
  'courier',
  'guest',
];
export function normalizePresenterViewer(viewer: unknown): PresenterViewer {
  return PRESENTER_VIEWERS.includes(viewer as string)
    ? (viewer as PresenterViewer)
    : 'guest';
}
/** Order parties: buyer, business, platform owner, assigned courier
 *  (delivery need: name/phone/address). Guest/unknown: no. */
export function isOrderPartyViewer(viewer: PresenterViewer): boolean {
  return viewer !== 'guest';
}
/** Booking parties: patient, business, platform owner. A courier
 *  has no booking need; guest/unknown: no. */
export function isBookingPartyViewer(viewer: PresenterViewer): boolean {
  return viewer === 'customer' || viewer === 'vendor' || viewer === 'owner';
}
/** Stage6 residual note 3 (2026-12-22): an open-request order's
 *  courier review is party data, not storefront data — it names
 *  the customer in full next to one specific order. Parties: the
 *  order's customer (the author), the rated courier, and the
 *  platform owner (identity decided by the caller from the DB
 *  row). Guest/unknown/stranger/second-admin: no. Fail-closed on
 *  empty ids — an empty viewer id never equals an empty party id. */
export function isOrderReviewParty(
  viewerId: string | null | undefined,
  orderUserId: string | null | undefined,
  courierUserId: string | null | undefined,
  isPlatformOwner: boolean,
): boolean {
  if (isPlatformOwner) return true;
  if (!viewerId) return false;
  return (
    (!!orderUserId && viewerId === orderUserId) ||
    (!!courierUserId && viewerId === courierUserId)
  );
}

/** Copy only `fields` that exist on `obj`. Never spreads the rest. */
export function pickFields<T extends object>(
  obj: T,
  fields: readonly string[],
): Record<string, unknown> {
  const src = obj as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f in src) out[f] = src[f];
  }
  return out;
}

const uniq = (...lists: readonly (readonly string[])[]): string[] => [
  ...new Set(lists.flat()),
];

// ---------------------------------------------------------------- Order
const ORDER_COMMON = [
  'id',
  'orderNumber',
  'vendorId',
  'isOpenRequest',
  'openRequestText',
  'shopName',
  'purchaseAmount',
  'purchasedAt',
  'status',
  'deliveryType',
  'paymentMethod',
  'paymentStatus',
  'subtotal',
  'discount',
  'couponCode',
  'deliveryFee',
  'cashOnDeliveryFee',
  'total',
  'notes',
  'place',
  'cancelReason',
  'cancelledAt',
  'receiptNumber',
  'receiptMethod',
  'receiptAmount',
  'receiptStatus',
  'receiptSubmittedAt',
  'receiptConfirmedAt',
  'paidAt',
  'refundAmount',
  'refundReason',
  'refundedAt',
  'walletCreditApplied',
  'paymentModeSnapshot',
  'amountDueNow',
  'balanceDue',
  'balanceMethod',
  'balancePaidMethod',
  'balancePaidAt',
  'createdAt',
  'updatedAt',
  // Security8 P2-1: `items`/`history` are NOT raw here — presentOrder
  // re-adds them through presentOrderItems/presentOrderHistory below,
  // so nested rows (history.changedBy = actor account id) cannot ride
  // along raw to every legitimate order reader.
] as const;
// Payment-destination snapshots are re-added by presentOrder in a
// name-stripped form (payDetailsSnapshot / vendorPaymentDetail are
// normalised there), so the raw columns are NOT in any list below.
// idempotencyKey/Fingerprint and rxImageDataUrl are in NO list.
// cancelledBy (account id) is owner-only; everyone else gets
// cancelledByName. Commission snapshots are vendor/owner only — the
// customer and the courier never see the vendor's commission rate.
export const ORDER_FIELDS: Record<PresenterViewer, string[]> = {
  customer: uniq(ORDER_COMMON, [
    'userId',
    'addressId',
    'deliveryPhone',
    'deliveryLat',
    'deliveryLng',
    'receiptPhotoUrl',
    'purchaseReceiptPhotoUrl',
    'reviewSubmittedAt',
  ]),
  vendor: uniq(ORDER_COMMON, [
    'addressId',
    'deliveryPhone',
    'deliveryLat',
    'deliveryLng',
    'receiptPhotoUrl',
    'purchaseReceiptPhotoUrl',
    'commissionRateSnapshot',
    'commissionAccruesSnapshot',
    'couponType',
    'couponValue',
    'couponMinSubtotal',
    'courierCashSettledAt',
  ]),
  owner: uniq(ORDER_COMMON, [
    'userId',
    'addressId',
    'deliveryPhone',
    'deliveryLat',
    'deliveryLng',
    'receiptPhotoUrl',
    'purchaseReceiptPhotoUrl',
    'commissionRateSnapshot',
    'commissionAccruesSnapshot',
    'couponType',
    'couponValue',
    'couponId',
    'couponMinSubtotal',
    'cancelledBy',
    'stockRestored',
    'staleRemindedAt',
    'staleReminderCount',
    'courierCashSettledAt',
    'deliveryGroupId',
    'isDemo',
  ]),
  courier: uniq(ORDER_COMMON, [
    'deliveryPhone',
    'deliveryLat',
    'deliveryLng',
    'courierCashSettledAt',
  ]),
  guest: [],
};

// Security8 P2-1 — nested order rows get their own allowlists.
// History: status/note/time for every legitimate reader; the actor
// account id (`changedBy`) and row/order ids are owner-only, exactly
// like top-level `cancelledBy` (everyone else gets cancelledByName).
// Items: display/pricing snapshot fields only; `orderId` (redundant)
// and any future column stay out until listed here.
export const ORDER_HISTORY_FIELDS = ['status', 'note', 'createdAt'] as const;
export const ORDER_HISTORY_OWNER_FIELDS = uniq(ORDER_HISTORY_FIELDS, [
  'id',
  'orderId',
  'changedBy',
]);
export const ORDER_ITEM_FIELDS = [
  'id',
  'productId',
  'nameSnapshot',
  'nameSnapshotEn',
  'priceSnapshot',
  'quantity',
  'total',
  'size',
  'quantityType',
  'extrasTotal',
] as const;
const ORDER_ITEM_EXTRA_FIELDS = ['code', 'nameAr', 'nameEn', 'price'] as const;

export function presentOrderHistory(
  history: readonly object[] | null | undefined,
  viewer: PresenterViewer,
): Record<string, unknown>[] | undefined {
  if (viewer === 'guest') return [];
  if (!Array.isArray(history)) return undefined;
  const fields =
    viewer === 'owner' ? ORDER_HISTORY_OWNER_FIELDS : ORDER_HISTORY_FIELDS;
  return history.map((h) => pickFields(h, fields));
}

export function presentOrderItems(
  items: readonly object[] | null | undefined,
  viewer: PresenterViewer,
): Record<string, unknown>[] | undefined {
  if (viewer === 'guest') return [];
  if (!Array.isArray(items)) return undefined;
  return items.map((it) => {
    const out = pickFields(it, ORDER_ITEM_FIELDS);
    const extras = (it as { extras?: unknown }).extras;
    out.extras = Array.isArray(extras)
      ? extras.map((e) =>
          e && typeof e === 'object'
            ? pickFields(e as object, ORDER_ITEM_EXTRA_FIELDS)
            : {},
        )
      : null;
    return out;
  });
}

// -------------------------------------------------------------- Booking
const BOOKING_COMMON = [
  'id',
  'bookingNumber',
  'resourceId',
  'resourceType',
  'vendorId',
  'productId',
  'notes',
  'guests',
  'date',
  'startTime',
  'endTime',
  'hoursCount',
  'durationMinutes',
  'totalPrice',
  'depositPaid',
  'paidAmount',
  'paymentMode',
  'balanceMethod',
  'balancePaidMethod',
  'balancePaidAt',
  'paidOnlineAmount',
  'paidCashAmount',
  'walletCreditApplied',
  'status',
  'paymentMethod',
  'paymentStatus',
  'followUpOrdinal',
  'paidAt',
  'receiptNumber',
  'receiptMethod',
  'receiptAmount',
  'receiptStatus',
  'receiptSubmittedAt',
  'receiptConfirmedAt',
  'createdAt',
  'updatedAt',
] as const;
// visitReason/patientName: the patient himself and the treating
// vendor (clinical need) — never a courier/guest. emergencyRecovery
// internals and past-due reminder/escalation stamps: vendor/owner.
// Commission snapshots: vendor/owner only.
export const BOOKING_FIELDS: Record<PresenterViewer, string[]> = {
  customer: uniq(BOOKING_COMMON, [
    'userId',
    'visitReason',
    'patientName',
    'receiptPhotoUrl',
    'originalAppointmentAt',
    'depositRefundPolicySnapshot',
  ]),
  vendor: uniq(BOOKING_COMMON, [
    'visitReason',
    'patientName',
    'receiptPhotoUrl',
    'originalAppointmentAt',
    'depositRefundPolicySnapshot',
    'commissionRateSnapshot',
    'commissionAccruesSnapshot',
    'vendorDepositAmount',
    'emergencyRecovery',
    'pastDueRemindedAt',
    'pastDueEscalatedAt',
    'reminderSentAt',
  ]),
  owner: uniq(BOOKING_COMMON, [
    'userId',
    'visitReason',
    'patientName',
    'receiptPhotoUrl',
    'originalAppointmentAt',
    'depositRefundPolicySnapshot',
    'commissionRateSnapshot',
    'commissionAccruesSnapshot',
    'vendorDepositAmount',
    'emergencyRecovery',
    'pastDueRemindedAt',
    'pastDueEscalatedAt',
    'reminderSentAt',
    'isDemo',
  ]),
  courier: [],
  guest: [],
};

// --------------------------------------------------------------- Refund
const REFUND_COMMON = [
  'id',
  'requestNumber',
  'vendorId',
  'vendorName',
  'kind',
  'orderId',
  'bookingId',
  'orderNumber',
  'bookingNumber',
  'amount',
  'deliveryFeeIncluded',
  'originalMethod',
  'rule',
  'ruleLabelAr',
  'reason',
  'status',
  'cashHold',
  'proofNote',
  'receiptNumber',
  'payoutMethod',
  'proofSubmittedAt',
  'disputeReason',
  'originalTotal',
  'reviewedAt',
  'rejectReason',
  'settledAt',
  'createdAt',
  'updatedAt',
] as const;
// proofImageSha / reviewedBy / disputeTicketId / partialOfferId are
// internal: owner only (disputeTicketId also vendor, who is a party
// to the dispute ticket). originalReference (the customer's payment
// reference) is re-exposed only inside refundDestination by
// presentRefund; the raw column is owner+customer (his own payment).
export const REFUND_FIELDS: Record<PresenterViewer, string[]> = {
  customer: uniq(REFUND_COMMON, ['userId', 'proofImageUrl']),
  vendor: uniq(REFUND_COMMON, ['proofImageUrl', 'disputeTicketId']),
  owner: uniq(REFUND_COMMON, [
    'userId',
    'proofImageUrl',
    'proofImageSha',
    'reviewedBy',
    'disputeTicketId',
    'partialOfferId',
    'originalReference',
  ]),
  courier: [],
  guest: [],
};

// --------------------------------------------------------------- Vendor
// Public storefront shape (guest + signed-in customer browsing).
// Deliberately ABSENT: ownerId, activationState, trialEndsAt/trialDays,
// pendingEscalatedAt, manuallySuspended, activityFrozen, frozen*,
// depositAmount, paymentMode, commissionPercent, revenueModel,
// commissionExplicit, wrongfulRejectStrikes, pendingTerms,
// termsAgreedAt, recruitedByEmployeeId, firstListingAllowed,
// enabledPaymentMethods, paymentDetails (re-added as {} + method
// names by publicVendor), isDemo.
export const VENDOR_PUBLIC_FIELDS = [
  'id',
  'nameAr',
  'nameEn',
  'categoryId',
  'description',
  'descriptionEn',
  'descriptionAr',
  'imageUrl',
  'hours',
  'hoursEn',
  'hoursAr',
  'workingDays',
  'workingHours',
  'closedFrom',
  'closedUntil',
  'closedReason',
  'closedReasonEn',
  'closedReasonAr',
  'city',
  'area',
  'areaEn',
  'areaAr',
  'status',
  'prepMinutes',
  'pickupWindowMinutes',
  'lat',
  'lng',
  'ratingAvg',
  'ratingCount',
  'createdAt',
  'updatedAt',
] as const;
// Full read for the vendor himself / platform owner: everything the
// panel legitimately edits or displays. Still an explicit list — a
// new internal column does not ride along.
export const VENDOR_FULL_FIELDS = uniq(VENDOR_PUBLIC_FIELDS, [
  'ownerId',
  'phone',
  'manuallySuspended',
  'activityFrozen',
  'frozenAt',
  'frozenById',
  'freezeReason',
  'firstListingAllowed',
  'activationState',
  'trialEndsAt',
  'trialDays',
  'pendingTerms',
  'termsAgreedAt',
  'commissionPercent',
  'commissionExplicit',
  'revenueModel',
  'carsKind',
  'paymentDetails',
  'enabledPaymentMethods',
  'wrongfulRejectStrikes',
  'recruitedByEmployeeId',
  'paymentMode',
  'depositAmount',
  'pendingEscalatedAt',
  'isDemo',
]);
// Live customer (full payment numbers, not private): public fields +
// paymentDetails (name-stripped by enrichVendor) + phone. No trial /
// escalation / freeze / subscription standing.
export const VENDOR_LIVE_CUSTOMER_FIELDS = uniq(VENDOR_PUBLIC_FIELDS, [
  'phone',
  'paymentDetails',
  'carsKind',
]);

// ------------------------------------------------------------- Resource
// Public bookable-resource shape. disabledSlots / depositRefundPolicy
// are operational terms the booking UI prices from — they stay, but
// by explicit listing, and assignedUserId / emergencyExtraSlots /
// absence reason internals never ride. A future column is absent
// until listed.
export const RESOURCE_PUBLIC_FIELDS = [
  'id',
  'vendorId',
  'categoryId',
  'type',
  'subtype',
  'maxBookingsPerHalfHour',
  'maxBookingsPerHour',
  'seats',
  'maxBookingHours',
  'nameAr',
  'nameEn',
  'pricePerUnit',
  'nightPricePerUnit',
  'nightFromHour',
  'depositAmount',
  'disabledSlots',
  'depositRefundPolicy',
  'workingHours',
  'workingDays',
  'daysOff',
  'followUpCount',
  'followUpPrices',
  'isActive',
  'createdAt',
  'updatedAt',
] as const;

// -------------------------------------------------------------- Product
// Public product shape: no batchCode / stock / expiryDate /
// lastStockoutAt / sortOrder (inventory internals). Availability is
// the boolean the storefront needs. The vendor's own product list
// goes through the same presenter today; inventory fields the panel
// needs must be added here deliberately, not by spread.
export const PRODUCT_PUBLIC_FIELDS = [
  'id',
  'vendorId',
  'categoryId',
  'nameAr',
  'nameEn',
  'description',
  'descriptionEn',
  'descriptionAr',
  'price',
  'oldPrice',
  'imageUrl',
  'imageAiGenerated',
  'unit',
  'menuSection',
  'menuSectionEn',
  'sizePrices',
  'extras',
  'quantityType',
  'isAvailable',
  'sizes',
  'sizesEn',
  'kind',
  'serviceDurationMinutes',
  'depositAmount',
  'createdAt',
  'updatedAt',
] as const;
// Fields the vendor panel / owner legitimately manages on top of the
// public shape (stock editing, expiry, ordering).
export const PRODUCT_VENDOR_FIELDS = uniq(PRODUCT_PUBLIC_FIELDS, [
  'stock',
  'expiryDate',
  'batchCode',
  'sortOrder',
  'lastStockoutAt',
  'isDemo',
]);

// ------------------------------------------------------- ServiceRequest
// Before assignment (hideCustomer): a matching vendor sees only what
// he needs to price the job — type, general area, date/hour, status.
// NOT userId, NOT description (free text may carry phone/address),
// NOT pickup/destination exact addresses.
export const SERVICE_REQUEST_PRE_ASSIGN_FIELDS = [
  'id',
  'requestNumber',
  'type',
  'typeEn',
  'typeAr',
  'area',
  'areaEn',
  'areaAr',
  'date',
  'timeHour',
  'vendorId',
  'status',
  'createdAt',
  'updatedAt',
] as const;
export const SERVICE_REQUEST_FULL_FIELDS = uniq(
  SERVICE_REQUEST_PRE_ASSIGN_FIELDS,
  [
    'userId',
    'description',
    'descriptionEn',
    'descriptionAr',
    'pickup',
    'destination',
    'bookingId',
  ],
);
