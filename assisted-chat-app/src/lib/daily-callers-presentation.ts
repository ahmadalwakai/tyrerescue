import type { DailyCaller, DailyCallerStage } from '@/types/daily-callers';

export type DailyCallerTone = 'success' | 'accent' | 'info' | 'danger' | 'muted';

/** What happened with the caller, in a few words. */
export const DAILY_CALLER_STAGE: Record<DailyCallerStage, { label: string; tone: DailyCallerTone }> = {
  paid: { label: 'Paid', tone: 'success' },
  booked: { label: 'Booked', tone: 'success' },
  cancelled: { label: 'Booking cancelled', tone: 'muted' },
  priced: { label: 'Price sent', tone: 'accent' },
  location_received: { label: 'Location shared', tone: 'info' },
  link_sent: { label: 'Link sent', tone: 'info' },
  answered: { label: 'Answered, no link yet', tone: 'muted' },
  missed: { label: 'Missed, call back', tone: 'danger' },
  unknown: { label: 'Rang', tone: 'muted' },
};

const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

/** "09:14", London time. */
export function callerTime(value: string): string {
  const at = Date.parse(value);
  return Number.isFinite(at) ? TIME.format(at) : '';
}

/** "1st", "2nd", "3rd", "11th", "22nd". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

/** Where the call came in, and how many times the line rang. */
export function callerLine(caller: DailyCaller): string {
  if (caller.source === 'other_line') return 'Other line · link sent';
  const rings = `${caller.calls} call${caller.calls === 1 ? '' : 's'}`;
  return caller.missed > 0 && caller.answered === 0 ? `bOnline · ${rings}, none answered` : `bOnline · ${rings}`;
}

/** "Wed 16 Dec". */
export function dayHeading(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(date.getTime())
    ? day
    : date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
}

/**
 * The caller's bookings, newest first. The server matches the number's last
 * 9 digits, so 07…, +44 7… and 44 7… all find the same customer.
 */
export function callerBookingsPath(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, '');
  return `/api/mobile/admin/bookings?search=${encodeURIComponent(digits)}&perPage=5`;
}

/** The newest booking's ref in that list; null when the number has none. Throws on an unexpected answer. */
export function newestBookingRef(raw: unknown): string | null {
  const items = raw && typeof raw === 'object' ? (raw as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) throw new Error('The bookings search came back in an unexpected shape.');
  for (const item of items) {
    const ref = item && typeof item === 'object' ? (item as { refNumber?: unknown }).refNumber : undefined;
    if (typeof ref === 'string' && ref.trim()) return ref.trim();
  }
  return null;
}
