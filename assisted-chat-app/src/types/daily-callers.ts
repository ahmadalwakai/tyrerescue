/** GET /api/mobile/admin/phone/daily-callers: one London day's callers, first to last. */
export type DailyCallerSource = 'bonline' | 'other_line';
export type DailyCallerStage =
  | 'paid' | 'booked' | 'cancelled' | 'priced' | 'location_received' | 'link_sent'
  | 'answered' | 'missed' | 'unknown';

export interface DailyCaller {
  order: number;
  phone: string;
  firstAt: string;
  lastAt: string;
  calls: number;
  answered: number;
  missed: number;
  source: DailyCallerSource;
  name: string | null;
  stage: DailyCallerStage;
  quickBookingId: string | null;
  bookingRef: string | null;
}

export interface DailyCallersSummary {
  callers: number;
  booked: number;
  paid: number;
  callBack: number;
}

export interface DailyCallersResponse {
  date: string;
  today: string;
  bonlineEnabled: boolean;
  callers: DailyCaller[];
  summary: DailyCallersSummary;
}

const STAGES = new Set<DailyCallerStage>([
  'paid', 'booked', 'cancelled', 'priced', 'location_received', 'link_sent', 'answered', 'missed', 'unknown',
]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const count = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
};
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** Keeps only well-formed rows, so an older or newer server never breaks the list. */
export function normalizeDailyCallers(raw: unknown): DailyCallersResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  const date = text(body.date);
  if (!date || !DAY.test(date)) return null;
  const today = text(body.today);
  const callers: DailyCaller[] = [];
  for (const item of Array.isArray(body.callers) ? body.callers : []) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const phone = text(row.phone);
    const firstAt = text(row.firstAt);
    if (!phone || !firstAt || !Number.isFinite(Date.parse(firstAt))) continue;
    const stage = STAGES.has(row.stage as DailyCallerStage) ? row.stage as DailyCallerStage : 'unknown';
    callers.push({
      order: count(row.order) || callers.length + 1,
      phone,
      firstAt,
      lastAt: text(row.lastAt) ?? firstAt,
      calls: count(row.calls),
      answered: count(row.answered),
      missed: count(row.missed),
      source: row.source === 'other_line' ? 'other_line' : 'bonline',
      name: text(row.name),
      stage,
      quickBookingId: text(row.quickBookingId),
      bookingRef: text(row.bookingRef),
    });
  }
  const summary = body.summary && typeof body.summary === 'object' ? body.summary as Record<string, unknown> : {};
  return {
    date,
    today: today && DAY.test(today) ? today : date,
    bonlineEnabled: body.bonlineEnabled !== false,
    callers,
    summary: {
      callers: count(summary.callers) || callers.length,
      booked: count(summary.booked),
      paid: count(summary.paid),
      callBack: count(summary.callBack),
    },
  };
}
