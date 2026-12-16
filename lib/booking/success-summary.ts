/**
 * Rows of the customer's booking summary (the page after payment), in the
 * customer's words rather than the database's.
 */

/** "emergency" + "tyre_replacement" -> "Emergency · Tyre replacement". */
export function serviceTypeLabel(bookingType: string, serviceType: string): string {
  const words = (value: string) => value.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').toLowerCase();
  const sentence = (value: string) => {
    const text = words(value);
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
  };
  return [sentence(bookingType), sentence(serviceType)].filter(Boolean).join(' · ');
}

const COORDINATES = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

/**
 * A location shared by GPS is saved as "55.857867, -4.217438". The customer
 * sees "Your shared location" with a map link instead of the numbers.
 */
export function customerLocationLabel(addressLine: string): { text: string; mapsHref: string | null } {
  const match = COORDINATES.exec(addressLine ?? '');
  if (!match) return { text: addressLine, mapsHref: null };
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return { text: addressLine, mapsHref: null };
  return {
    text: 'Your shared location',
    mapsHref: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`,
  };
}

interface SnapshotLine {
  type?: unknown;
  code?: unknown;
  amount?: unknown;
}

export interface SummaryPriceLines {
  /** Fitting, travel and surcharges together. */
  fittingAndCallout: number;
  /** Discounts and staff price changes: negative for a discount. Zero when none. */
  adjustment: number;
}

const FEE_TYPES = new Set(['service', 'callout', 'surcharge']);
const roundPence = (value: number) => Math.round(value * 100) / 100;

/**
 * The lines between the tyres and the total, read from the booking's price
 * snapshot: what the fitting and call-out cost, and any discount or price
 * change staff made. Null when the snapshot has no line items, or when tyres
 * + fees + adjustment do not add up to the subtotal (older bookings), so the
 * page never shows rows that do not sum.
 */
export function summaryPriceLines(priceSnapshot: unknown, tyresTotal: number, subtotal: number): SummaryPriceLines | null {
  const lineItems = priceSnapshot && typeof priceSnapshot === 'object'
    ? (priceSnapshot as { lineItems?: unknown }).lineItems
    : undefined;
  if (!Array.isArray(lineItems) || lineItems.length === 0) return null;

  let fees = 0;
  let adjustment = 0;
  for (const raw of lineItems as SnapshotLine[]) {
    if (!raw || typeof raw !== 'object') continue;
    const amount = typeof raw.amount === 'number' && Number.isFinite(raw.amount) ? raw.amount : null;
    if (amount === null) continue;
    if (raw.code === 'ADMIN_ADJUSTMENT' || raw.type === 'discount') {
      adjustment += raw.type === 'discount' ? -Math.abs(amount) : amount;
    } else if (typeof raw.type === 'string' && FEE_TYPES.has(raw.type)) {
      fees += amount;
    }
  }
  fees = roundPence(fees);
  adjustment = roundPence(adjustment);
  if (fees <= 0 && adjustment === 0) return null;
  // Whole pence, so the rows never disagree with the subtotal by a penny.
  if (Math.round((tyresTotal + fees + adjustment) * 100) !== Math.round(subtotal * 100)) return null;
  return { fittingAndCallout: fees, adjustment };
}
