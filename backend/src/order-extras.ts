// Design216 ease (a) — cart extras are priced by the SERVER, never by
// the client. The food customize sheet used to charge extras in the
// cart totals but send them to checkout only as free-text notes, so
// the order subtotal (price x qty) silently dropped the extras and
// the vendor was never paid for them.
//
// Contract: the client sends extra CODES only (plus, optionally, the
// extrasTotal it displayed — a claim the server verifies and rejects
// when it does not match the server price: tampered/stale = 400, no
// silent repricing of a promise the customer already saw). Unknown
// or duplicated codes are rejected. The priced snapshot
// [{code,nameAr,price}] + per-unit extrasTotal is stored on the order
// item, and the item total is (base price + extrasTotal) x quantity.
//
// The catalogue below is the single source of truth; the frontend
// FOOD_EXTRAS list mirrors it (code + name + price) for display only.
export interface OrderExtraDef {
  code: string;
  nameAr: string;
  nameEn: string;
  price: number;
}
export const ORDER_EXTRAS_CATALOG: readonly OrderExtraDef[] = [
  {
    code: 'extra_cheese',
    nameAr: 'جبنة إضافية',
    nameEn: 'Extra cheese',
    price: 15,
  },
  {
    code: 'extra_sauce',
    nameAr: 'صوص إضافي',
    nameEn: 'Extra sauce',
    price: 10,
  },
  {
    code: 'extra_bread',
    nameAr: 'خبز بلدي إضافي',
    nameEn: 'Extra baladi bread',
    price: 5,
  },
  { code: 'soft_drink', nameAr: 'مشروب غازي', nameEn: 'Soft drink', price: 20 },
];

export interface PricedOrderExtras {
  extras: OrderExtraDef[];
  /** Per-unit extras total (EGP), server-priced. */
  extrasTotal: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Price a client-sent extras selection. Throws Error with an Arabic
 * message (callers wrap in BadRequestException) on: non-array input,
 * unknown code, duplicated code, or a claimed extrasTotal that does
 * not equal the server total (tampered/stale price).
 */
export function priceOrderExtras(
  codes: unknown,
  claimedTotal?: unknown,
  catalogue: readonly OrderExtraDef[] = ORDER_EXTRAS_CATALOG,
): PricedOrderExtras {
  if (codes === undefined || codes === null) {
    if (
      claimedTotal !== undefined &&
      claimedTotal !== null &&
      Number(claimedTotal) !== 0
    ) {
      throw new Error(
        'قيمة الإضافات مش مطابقة لأسعار المنصة — حدّث السلة وحاول تاني',
      );
    }
    return { extras: [], extrasTotal: 0 };
  }
  if (!Array.isArray(codes)) throw new Error('الإضافات لازم تكون قائمة');
  const seen = new Set<string>();
  const extras: OrderExtraDef[] = [];
  for (const raw of codes) {
    const code = typeof raw === 'string' ? raw.trim() : '';
    const def = catalogue.find((x) => x.code === code);
    if (!def)
      throw new Error(
        `إضافة غير معروفة: ${String(raw)} — حدّث السلة وحاول تاني`,
      );
    if (seen.has(code)) throw new Error(`الإضافة مكررة: ${def.nameAr}`);
    seen.add(code);
    extras.push({ ...def });
  }
  const extrasTotal = round2(extras.reduce((a, x) => a + x.price, 0));
  if (claimedTotal !== undefined && claimedTotal !== null) {
    const claimed = Number(claimedTotal);
    if (
      !Number.isFinite(claimed) ||
      Math.abs(round2(claimed) - extrasTotal) > 0.005
    ) {
      throw new Error(
        'قيمة الإضافات مش مطابقة لأسعار المنصة — حدّث السلة وحاول تاني',
      );
    }
  }
  return { extras, extrasTotal };
}
