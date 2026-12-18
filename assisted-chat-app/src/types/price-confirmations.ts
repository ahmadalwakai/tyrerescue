/**
 * Customers' prices from the location link, waiting for staff to confirm them
 * before the customer sees them (server: lib/location-share/price-confirmation.ts).
 */

export const PRICE_CONFIRM_ALERT_TYPES = ['price_needs_confirm', 'price_confirm_reminder'] as const;

/** The bundled sound the alert and the pop-up play. */
export const PRICE_CONFIRM_SOUND = 'price_confirm.wav';

/** "Later" puts the pop-up away for this long. */
export const PRICE_CONFIRM_LATER_MS = 2 * 60_000;

/** The pop-up's quick buttons, in pounds. */
export const PRICE_NUDGES = [-10, -5, 5, 10] as const;

/** The server refuses totals outside this range (pence). */
export const MIN_TOTAL_PENCE = 100;
export const MAX_TOTAL_PENCE = 500_000;

export interface PriceConfirmationTyre {
  size: string;
  brand: string | null;
  pattern: string | null;
  quantity: number;
}

/** The three prices the server offers for a discount request, lowest first. */
export type DiscountLevel = 'low' | 'medium' | 'high';

export interface DiscountOption {
  level: DiscountLevel;
  totalPence: number;
}

/**
 * A customer who was not happy with their price and gave a budget
 * (server: lib/location-share/price-discount.ts). `fromPence` is the price
 * they were shown, the same as the item's `totalPence`.
 */
export interface PriceDiscountRequest {
  budgetPence: number;
  fromPence: number;
  options: DiscountOption[];
}

export interface PriceConfirmationItem {
  quickBookingId: string;
  customerName: string;
  customerPhone: string | null;
  serviceType: string;
  totalPence: number;
  proposedAt: string;
  /** The customer has been told we will call. */
  overdue: boolean;
  /** The customer's page is open now: Done shows the price there, not by text. */
  pageOpen: boolean;
  etaMinutes: number | null;
  distanceMiles: number | null;
  bookingType: 'emergency' | 'scheduled';
  scheduledAt: string | null;
  tyres: PriceConfirmationTyre[];
  /** A discount request, or null for a price worked out. */
  discount: PriceDiscountRequest | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function penceOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

const LEVELS: readonly DiscountLevel[] = ['low', 'medium', 'high'];

/** A discount request as the server sent it, keeping only whole options under the price. */
export function readDiscountRequest(value: unknown): PriceDiscountRequest | null {
  const record = asRecord(value);
  const budgetPence = penceOrNull(record?.budgetPence);
  const fromPence = penceOrNull(record?.fromPence);
  if (budgetPence == null || fromPence == null) return null;
  const options = (Array.isArray(record?.options) ? record.options : []).flatMap((entry): DiscountOption[] => {
    const option = asRecord(entry);
    const totalPence = penceOrNull(option?.totalPence);
    const level = option?.level;
    return totalPence != null && totalPence < fromPence && typeof level === 'string' && (LEVELS as readonly string[]).includes(level)
      ? [{ level: level as DiscountLevel, totalPence }]
      : [];
  });
  return { budgetPence, fromPence, options };
}

/** How each option is labelled and coloured: green is the most money, red the least. */
export function discountLevelLook(level: DiscountLevel): { label: string; tone: 'success' | 'warning' | 'danger' } {
  switch (level) {
    case 'high': return { label: 'High', tone: 'success' };
    case 'medium': return { label: 'Medium', tone: 'warning' };
    default: return { label: 'Low', tone: 'danger' };
  }
}

/** "£16.40 off" for an option, against the price the customer was shown. */
export function discountOff(fromPence: number, totalPence: number): string {
  const off = fromPence - totalPence;
  const share = Math.round((off / fromPence) * 100);
  return `${formatPence(off)} off (${share}%)`;
}

/** The alert is a price to confirm: the quote it is for, or null. */
export function priceConfirmationIdFrom(data: unknown): string | null {
  const record = asRecord(data);
  const type = record?.type;
  if (typeof type !== 'string' || !(PRICE_CONFIRM_ALERT_TYPES as readonly string[]).includes(type)) return null;
  const id = record?.quickBookingId;
  return typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** The server's list, keeping only whole items. */
export function readPriceConfirmations(payload: unknown): PriceConfirmationItem[] {
  const items = asRecord(payload)?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((value) => {
    const item = asRecord(value);
    if (!item) return [];
    const { quickBookingId, totalPence, proposedAt } = item;
    if (typeof quickBookingId !== 'string' || typeof proposedAt !== 'string') return [];
    if (typeof totalPence !== 'number' || !Number.isSafeInteger(totalPence) || totalPence <= 0) return [];
    const tyres = (Array.isArray(item.tyres) ? item.tyres : []).flatMap((entry) => {
      const tyre = asRecord(entry);
      const quantity = finiteOrNull(tyre?.quantity);
      return tyre && typeof tyre.size === 'string' && quantity != null
        ? [{
          size: tyre.size,
          brand: typeof tyre.brand === 'string' ? tyre.brand : null,
          pattern: typeof tyre.pattern === 'string' ? tyre.pattern : null,
          quantity,
        }]
        : [];
    });
    return [{
      quickBookingId,
      customerName: typeof item.customerName === 'string' && item.customerName.trim() ? item.customerName.trim() : 'Customer',
      customerPhone: typeof item.customerPhone === 'string' && item.customerPhone.trim() ? item.customerPhone.trim() : null,
      serviceType: typeof item.serviceType === 'string' ? item.serviceType : 'fit',
      totalPence,
      proposedAt,
      overdue: item.overdue === true,
      pageOpen: item.pageOpen === true,
      etaMinutes: finiteOrNull(item.etaMinutes),
      distanceMiles: finiteOrNull(item.distanceMiles),
      bookingType: item.bookingType === 'scheduled' ? 'scheduled' : 'emergency',
      scheduledAt: typeof item.scheduledAt === 'string' ? item.scheduledAt : null,
      tyres,
      discount: item.discount == null ? null : readDiscountRequest(item.discount),
    }];
  });
}

export function formatPence(pence: number): string {
  return `£${(pence / 100).toFixed(2)}`;
}

/** The total as typed ("94.80", "£94.8", "95"), in pence, or null if it is not one. */
export function parsePoundsInput(text: string): number | null {
  const cleaned = text.replace(/[£,\s]/g, '');
  if (!/^\d{1,5}(\.\d{0,2})?$/.test(cleaned)) return null;
  const pence = Math.round(Number(cleaned) * 100);
  return Number.isSafeInteger(pence) ? pence : null;
}

/** The text field's value for an amount. */
export function poundsInputFor(pence: number): string {
  return (pence / 100).toFixed(2);
}

/** A quick button: the total moved by whole pounds, never below the minimum. */
export function nudgedTotal(pence: number, pounds: number): number {
  return Math.min(MAX_TOTAL_PENCE, Math.max(MIN_TOTAL_PENCE, pence + Math.round(pounds * 100)));
}

/** Why a typed total cannot be sent, or null when it can. */
export function totalProblem(pence: number | null): string | null {
  if (pence == null) return 'Type the total in pounds, for example 94.80.';
  if (pence < MIN_TOTAL_PENCE) return 'The total must be at least £1.00.';
  if (pence > MAX_TOTAL_PENCE) return 'The total cannot be over £5,000.';
  return null;
}

/** "2 x 235/65 R16C Budget" for each tyre, or the service when there is none. */
export function priceConfirmationJob(item: PriceConfirmationItem): string {
  if (item.tyres.length > 0) {
    return item.tyres.map((tyre) => `${tyre.quantity} x ${tyre.size}${tyre.brand ? ` ${tyre.brand}` : ''}`).join(', ');
  }
  switch (item.serviceType) {
    case 'repair': return 'Puncture repair';
    case 'assess': return 'Assessment';
    case 'locking_nut': return 'Locking wheel nut removal';
    default: return 'Tyre fitting';
  }
}

/** Distance and timing on one line: "5.0 mi away · fitter about 14 min" or the booked time. */
export function priceConfirmationWhere(item: PriceConfirmationItem): string {
  const parts: string[] = [];
  if (item.distanceMiles != null) parts.push(`${item.distanceMiles.toFixed(1)} mi away`);
  if (item.bookingType === 'scheduled' && item.scheduledAt) {
    const when = new Date(item.scheduledAt);
    if (Number.isFinite(when.getTime())) {
      parts.push(`booked for ${when.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}`);
    }
  } else if (item.etaMinutes != null && item.etaMinutes > 0) {
    parts.push(`fitter about ${Math.round(item.etaMinutes)} min`);
  } else {
    parts.push('emergency');
  }
  return parts.join(' · ');
}

/** How long the customer has waited, in whole minutes ("just now" under one). */
export function waitedFor(item: Pick<PriceConfirmationItem, 'proposedAt'>, now: number): string {
  const minutes = Math.floor((now - Date.parse(item.proposedAt)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return 'just now';
  return `${minutes} min`;
}

/** The pop-up to show next: the oldest not put away with "Later". */
export function nextPriceConfirmation(
  items: PriceConfirmationItem[],
  laterUntil: ReadonlyMap<string, number>,
  now: number,
): PriceConfirmationItem | null {
  return items.find((item) => (laterUntil.get(item.quickBookingId) ?? 0) <= now) ?? null;
}

/** Where Done sends the price. */
export function priceConfirmationDelivery(item: Pick<PriceConfirmationItem, 'pageOpen'>): string {
  return item.pageOpen
    ? 'On their page now: Done shows them the price.'
    : 'Not on their page: Done texts them the price and link.';
}

/** A refusal that means the list is out of date: refresh and move on. */
export function confirmRefusalIsStale(code: unknown): boolean {
  return code === 'NOT_WAITING' || code === 'PRICE_CHANGED' || code === 'BOOKED' || code === 'CLOSED' || code === 'NOT_FOUND';
}
