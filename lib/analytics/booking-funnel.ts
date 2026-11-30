/**
 * Booking-wizard funnel vocabulary, shared by the browser (GA4 + first-party
 * beacon) and the server (which stores anonymous daily counts only).
 */

export const BOOKING_FUNNEL_STEPS = [
  'service-type',
  'location',
  'eligibility',
  'tyre-details',
  'tyre-selection',
  'schedule',
  'pricing',
  'customer-details',
  'payment',
] as const;

export type BookingFunnelStep = (typeof BOOKING_FUNNEL_STEPS)[number];
export type BookingFunnelEvent = 'view' | 'error';
export type BookingFunnelType = 'emergency' | 'scheduled' | 'unknown';

export function isBookingFunnelStep(value: unknown): value is BookingFunnelStep {
  return typeof value === 'string' && (BOOKING_FUNNEL_STEPS as readonly string[]).includes(value);
}

export function normaliseFunnelBookingType(value: unknown): BookingFunnelType {
  return value === 'emergency' || value === 'scheduled' ? value : 'unknown';
}

/** Error codes are free text from APIs; keep them short and low-cardinality. */
export function normaliseFunnelErrorCode(value: unknown): string {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return /^[A-Za-z0-9_]{1,40}$/.test(raw) ? raw.toUpperCase() : 'OTHER';
}
