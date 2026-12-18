import { normalizeContactPhone, normalizeEmailAddress } from './money';

/**
 * Owner's rule (6 Dec 2026): only the tyre size and the postcode are required
 * to price and book. Name, phone, email and vehicle are optional, so a value
 * the server would reject (a half-typed phone or email, a long registration)
 * is left out of the request instead of failing the price or the booking.
 *
 * These mirror the server's checks in app/api/admin/quick-book (zod 4):
 * phone = digits and a leading '+', 5–20 long after '00' becomes '+';
 * email = z.string().email(); vehicle reg ≤ 10, make and model ≤ 100.
 */

/** Sent when the optional value is missing or unusable (the server requires both). */
export const PLACEHOLDER_CUSTOMER_NAME = 'Walk-in customer';
export const PLACEHOLDER_CUSTOMER_PHONE = '0000000000';

// zod 4's z.string().email() pattern, which the server uses.
const SERVER_EMAIL = /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

/**
 * Names put in when staff took none, and anything that is not a name (a phone
 * number typed into the name box). Same rule as the server's
 * lib/customer-greeting.ts.
 */
const PLACEHOLDER_NAMES = new Set(['walk-in', 'walk-in customer', 'walkin', 'walk in', 'walk in customer', 'customer', 'unknown', 'guest', 'n/a', 'na']);

/** True when the booking holds no real customer name ("Walk-in customer"). */
export function isPlaceholderCustomerName(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim();
  // A phone number typed into the name box (5+ digits) is not a name; "A1 Taxis" is.
  return !trimmed || PLACEHOLDER_NAMES.has(trimmed.toLowerCase()) || trimmed.replace(/[^0-9]/g, '').length >= 5;
}

/** True when no real number was taken ("0000000000", or too short to dial). */
export function isPlaceholderCustomerPhone(phone: string | null | undefined): boolean {
  const digits = (phone ?? '').replace(/[^0-9]/g, '');
  return digits.length < 5 || /^0+$/.test(digits.replace(/^44/, ''));
}

/** What a list shows for the customer: the name, else the number, else "No name given". Never "Walk-in customer". */
export function customerDisplayName(name: string | null | undefined, phone?: string | null): string {
  if (!isPlaceholderCustomerName(name)) return (name ?? '').trim();
  if (phone && !isPlaceholderCustomerPhone(phone)) return phone.trim();
  return 'No name given';
}

/** First name for "Hi …", or "there" when the booking has no real name. */
export function customerGreetingName(name: string | null | undefined): string {
  if (isPlaceholderCustomerName(name)) return 'there';
  const first = (name ?? '').trim().split(/\s+/)[0];
  return first && !PLACEHOLDER_NAMES.has(first.toLowerCase()) ? first : 'there';
}

/** The phone as the server stores it, or null when it would be rejected. */
export function sendableCustomerPhone(raw: string | null | undefined): string | null {
  let phone = normalizeContactPhone(raw ?? '');
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  return phone.length >= 5 && phone.length <= 20 ? phone : null;
}

/** The email as the server stores it, or null when empty or invalid. */
export function sendableCustomerEmail(raw: string | null | undefined): string | null {
  const email = normalizeEmailAddress(raw ?? '');
  return email && email.length <= 254 && SERVER_EMAIL.test(email) ? email : null;
}

/** The trimmed name, or null when empty. */
export function sendableCustomerName(raw: string | null | undefined): string | null {
  const name = (raw ?? '').trim();
  return name ? name.slice(0, 255) : null;
}

/** The vehicle snapshot, or null when the server would reject it. */
export function sendableVehicle<T extends { registrationNumber: string; make: string; model: string | null }>(
  vehicle: T | null,
): T | null {
  if (!vehicle) return null;
  return vehicle.registrationNumber.length <= 10 && vehicle.make.length <= 100 && (vehicle.model ?? '').length <= 100
    ? vehicle
    : null;
}

/**
 * The phone for a later update of an existing price row. The draft is the
 * only source of the row's contact (a location-link contact is copied into
 * the draft when the link is sent), so what the admin sees is always sent:
 * the placeholder when the box is empty or unusable. A booking never quietly
 * keeps an older number the admin cleared (the Customer step warns that an
 * unusable one will not be saved).
 */
export function customerPhoneForUpdate(raw: string | null | undefined): string {
  return sendableCustomerPhone(raw) ?? PLACEHOLDER_CUSTOMER_PHONE;
}

/** The name for a later update: what the admin sees, or the placeholder once cleared. */
export function customerNameForUpdate(raw: string | null | undefined): string {
  return sendableCustomerName(raw) ?? PLACEHOLDER_CUSTOMER_NAME;
}

/** Something was typed, but the server would reject it: shown as a warning, never a block. */
export function isUnusableCustomerPhone(raw: string | null | undefined): boolean {
  return Boolean((raw ?? '').trim()) && sendableCustomerPhone(raw) === null;
}

export function isUnusableCustomerEmail(raw: string | null | undefined): boolean {
  return Boolean((raw ?? '').trim()) && sendableCustomerEmail(raw) === null;
}
