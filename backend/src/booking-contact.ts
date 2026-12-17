// R47 (f4) — booking contact fallback: PURE helpers, no Nest imports,
// so jest unit can import this module (commerce.module.ts pulls in
// @nestjs/typeorm, which is ESM-only under this repo's jest setup and
// cannot be required from a unit spec).
//
// Rule (the SAME as the order card, live check 6): the account phone
// wins; else the default-address phone; the address TEXT is the
// customer's default address. R45 returned the fallback phone but no
// address text, and no booking surface rendered even the phone —
// presentBooking now delegates both fields to resolveBookingContact
// and the end-to-end shape is pinned in test-e2e.py (R47 block).
export type AddressTextParts = {
  street?: string | null;
  building?: string | null;
  floor?: string | null;
  apartment?: string | null;
  area?: string | null;
  city?: string | null;
  governorate?: string | null;
  phone?: string | null;
};

/** R35 (D-56/D3) — the address PARTS rendering: street +
 *  building/floor/apartment + area + city + governorate, in that
 *  order, skipping blanks. Null when the record carries nothing at
 *  all. The phone is NOT part of this rendering — the delivery
 *  contact phone rides on formatDeliveryAddress (commerce.module.ts),
 *  which is the ONE rendering every vendor/courier view uses
 *  (R36 Decision 9). Moved here verbatim from commerce.module.ts so
 *  the booking presenter + its unit test share one renderer. */
export function formatAddressAr(
  a: AddressTextParts | null | undefined,
): string | null {
  if (!a) return null;
  const parts: string[] = [];
  if (a.street?.trim()) parts.push(a.street.trim());
  if (a.building?.trim()) parts.push(`عمارة ${a.building.trim()}`);
  if (a.floor?.trim()) parts.push(`الدور ${a.floor.trim()}`);
  if (a.apartment?.trim()) parts.push(`شقة ${a.apartment.trim()}`);
  if (a.area?.trim()) parts.push(a.area.trim());
  if (a.city?.trim()) parts.push(a.city.trim());
  if (a.governorate?.trim()) parts.push(a.governorate.trim());
  return parts.length ? parts.join('، ') : null;
}

/** R47 (f4) — the booking contact pair: `customerPhone` is the
 *  account phone when present, else the default-address phone;
 *  `customerAddress` is the default-address text (or null when the
 *  customer has no address on file). Both null when neither exists —
 *  the UI then renders no contact line, exactly like the order card. */
export function resolveBookingContact(
  customerPhone: string | null | undefined,
  addressPhone: string | null | undefined,
  addressText: string | null | undefined,
): { customerPhone: string | null; customerAddress: string | null } {
  return {
    customerPhone: customerPhone ?? addressPhone ?? null,
    customerAddress: addressText ?? null,
  };
}
