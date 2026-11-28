import type { PricingContext } from '@/lib/pricing-engine';
import { londonDateTimeToUtcDate, validateScheduledSlotForBooking } from '@/lib/availability';

export interface QuickBookSchedule {
  bookingType: 'emergency' | 'scheduled';
  scheduledAt: string | null;
}

export class QuickBookScheduleError extends Error {
  constructor(message: string, public readonly code: string, public readonly status = 400) {
    super(message);
    this.name = 'QuickBookScheduleError';
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Read persisted timing without expiring historical bookings or hiding incomplete scheduled drafts. */
export function readQuickBookSchedule(value: unknown): QuickBookSchedule {
  const data = record(value);
  const scheduled = data.bookingType === 'scheduled'
    || (data.bookingType !== 'emergency' && typeof data.pricingContext === 'string' && data.pricingContext.startsWith('scheduled_'));
  return {
    bookingType: scheduled ? 'scheduled' : 'emergency',
    scheduledAt: scheduled && typeof data.scheduledAt === 'string' && Number.isFinite(Date.parse(data.scheduledAt))
      ? new Date(data.scheduledAt).toISOString() : null,
  };
}

/** An omitted PATCH field retains the stored appointment; explicit emergency clears it. */
export function resolveQuickBookSchedule(input: {
  bookingType?: 'emergency' | 'scheduled'; scheduledAt?: string | null; pricingContext?: string;
}, existingBreakdown?: unknown): QuickBookSchedule {
  const existing = readQuickBookSchedule(existingBreakdown);
  const bookingType = input.bookingType ?? (input.pricingContext?.startsWith('scheduled_') ? 'scheduled' : existing.bookingType);
  if (bookingType === 'emergency') {
    if (input.scheduledAt != null) throw new QuickBookScheduleError('Select Scheduled before choosing an appointment.', 'BOOKING_TYPE_MISMATCH');
    return { bookingType, scheduledAt: null };
  }
  const value = input.scheduledAt === undefined ? existing.scheduledAt : input.scheduledAt;
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    || !Number.isFinite(Date.parse(value))) {
    throw new QuickBookScheduleError('Choose an available date and time for this scheduled booking.', 'SCHEDULED_TIME_REQUIRED');
  }
  return { bookingType, scheduledAt: new Date(value).toISOString() };
}

export function resolveQuickBookPricingContext(schedule: QuickBookSchedule, requested?: PricingContext): PricingContext {
  if (schedule.bookingType === 'scheduled') return 'scheduled_mobile_fitting';
  return requested === 'assisted_chat' || requested === 'admin_quick_book' || requested === 'emergency_mobile_fitting'
    ? requested : 'admin_quick_book';
}

const londonDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Draft pricing checks availability, but does not reserve capacity. Finalization repeats this under the slot row lock. */
export async function validateQuickBookSchedule(schedule: QuickBookSchedule, now = new Date()): Promise<{ slotId: string } | null> {
  if (schedule.bookingType !== 'scheduled') return null;
  if (!schedule.scheduledAt) throw new QuickBookScheduleError('Choose a scheduled service time.', 'SCHEDULED_TIME_REQUIRED');
  const scheduled = new Date(schedule.scheduledAt);
  const today = londonDate.format(now);
  const horizon = new Date(`${today}T12:00:00Z`);
  horizon.setUTCDate(horizon.getUTCDate() + 14);
  if (!Number.isFinite(scheduled.getTime()) || scheduled.getTime() <= now.getTime()
    || londonDate.format(scheduled) < today || londonDate.format(scheduled) > horizon.toISOString().slice(0, 10)) {
    throw new QuickBookScheduleError('Choose a future appointment within the next 14 days.', 'SLOT_EXPIRED', 409);
  }
  const validation = await validateScheduledSlotForBooking(scheduled);
  if (!validation.ok) throw new QuickBookScheduleError(validation.message, validation.code, 409);
  const slotStart = londonDateTimeToUtcDate(validation.slot.date, validation.slot.timeStart);
  if (scheduled.getTime() !== slotStart.getTime()) {
    throw new QuickBookScheduleError('Choose one of the available appointment start times.', 'SLOT_NOT_FOUND', 409);
  }
  return { slotId: validation.slot.id };
}

/** The appointment is never lost when a quote is recalculated or a location is supplied. */
export function withQuickBookSchedule<T extends object>(breakdown: T, schedule: QuickBookSchedule): T & QuickBookSchedule {
  return { ...breakdown, ...schedule };
}
