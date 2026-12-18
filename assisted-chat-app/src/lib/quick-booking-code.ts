/**
 * A short code for a quick booking ("#A1B2C3"), the same on every screen that
 * shows it: the location request card and the price pop-up. With several
 * customers at once (and many called "Walk-in customer") it tells the admin
 * which pop-up belongs to which booking. Null until the booking exists.
 */
export function quickBookingCode(quickBookingId: string | null | undefined): string | null {
  const hex = (quickBookingId ?? '').replace(/[^0-9a-f]/gi, '');
  return hex.length >= 6 ? `#${hex.slice(0, 6).toUpperCase()}` : null;
}
