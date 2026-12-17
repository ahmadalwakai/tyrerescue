// Client for the day-routes API (app/api/mobile/admin/routes on the server) and the
// small pure helpers the Routes screen needs. Types mirror lib/routes/day-routes.ts.
import { api } from '@/lib/api';
import { customerGreetingName } from '@/lib/optional-customer-fields';

export interface RoutePayment {
  state: string;
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
}

export interface RouteBooking {
  id: string;
  refNumber: string;
  status: string;
  bookingType: string;
  sourceApp: string;
  sourceLabel: string;
  customerName: string;
  customerPhone: string;
  addressLine: string;
  lat: number | null;
  lng: number | null;
  scheduledAt: string;
  windowEndAt: string;
  quantity: number | null;
  tyreSize: string | null;
  totalAmount: string;
  payment: RoutePayment;
  driverId: string | null;
  driverName: string | null;
  specialOrder: boolean;
  atGarage: boolean;
  adSource: string | null;
  routeId: string | null;
  locked: boolean;
  /** When the job was finished. Absent from an older server. */
  completedAt?: string | null;
}

export interface PlannedStop {
  id: string;
  driveMiles: number;
  driveMinutes: number;
  arriveAtMs: number;
  waitMinutes: number;
  lateMinutes: number;
  departAtMs: number;
}

export interface RoutePlan {
  stops: PlannedStop[];
  totalMiles: number;
  totalDriveMinutes: number;
  totalWaitMinutes: number;
  totalLateMinutes: number;
  lateStops: number;
  startAtMs: number | null;
  finishAtMs: number | null;
  /** The drive back to the garage after the last stop. Absent from an older server. */
  returnMiles?: number;
  returnMinutes?: number;
  backAtMs?: number | null;
}

export interface DayRoute {
  id: string;
  date: string;
  driverId: string | null;
  driverName: string | null;
  status: 'draft' | 'assigned';
  assignedAt: string | null;
  stopIds: string[];
  start: { lat: number; lng: number; label: string };
  /** From where the van is now, stops still to do. Moves with the clock. */
  plan: RoutePlan;
  /** The fixed timetable from the garage, every stop. Absent from an older server. */
  schedule?: RoutePlan;
}

export interface RouteDriver {
  id: string;
  name: string;
  isOnline: boolean;
  status: string | null;
  lat: number | null;
  lng: number | null;
  locationAt: string | null;
  routeId: string | null;
}

export interface DayRoutes {
  date: string;
  generatedAt: string;
  garage: { lat: number; lng: number };
  bookings: RouteBooking[];
  routes: DayRoute[];
  drivers: RouteDriver[];
}

export interface StopAssignmentResult {
  bookingId: string;
  refNumber: string;
  outcome: 'assigned' | 'reassigned' | 'unchanged' | 'skipped';
  reason?: string;
}

export interface RouteAssignmentResult {
  routeId: string;
  date: string;
  driverId: string;
  driverName: string;
  results: StopAssignmentResult[];
  assigned: number;
  skipped: number;
  driverNotified: boolean;
}

export interface RouteSuggestion {
  date: string;
  stopIds: string[];
  plan: RoutePlan;
  unchanged: boolean;
}

export interface AutoPlanResult {
  date: string;
  routeIds: string[];
  planned: number;
  lateStops: number;
  skipped: { noLocation: number; atGarage: number; hasDriver: number; underway: number };
}

export interface RoutePlannerSettings {
  autoPlanEnabled: boolean;
  lastRunAt: string | null;
  lastRunDate: string | null;
}

const BASE = '/api/mobile/admin/routes';
const routePath = (routeId: string, suffix = ''): string => `${BASE}/${encodeURIComponent(routeId)}${suffix}`;

export const routesApi = {
  day: (date: string, signal?: AbortSignal) => api.get<DayRoutes>(`${BASE}?date=${encodeURIComponent(date)}`, { signal }),
  create: (input: { date: string; driverId?: string | null; bookingIds: string[] }) =>
    api.post<{ routeId: string; day: DayRoutes }>(BASE, input),
  update: (routeId: string, input: { bookingIds?: string[]; driverId?: string | null }) =>
    api.patch<{ routeId: string; day: DayRoutes }>(routePath(routeId), input),
  remove: (routeId: string) => api.del<{ day: DayRoutes }>(routePath(routeId)),
  suggest: (routeId: string) => api.post<RouteSuggestion>(routePath(routeId, '/suggest')),
  assign: (routeId: string, driverId?: string | null) =>
    api.post<{ result: RouteAssignmentResult; day: DayRoutes }>(routePath(routeId, '/assign'), driverId ? { driverId } : {}),
  autoPlan: (date: string) => api.post<{ result: AutoPlanResult; day: DayRoutes }>(`${BASE}/auto-plan`, { date }),
  settings: (signal?: AbortSignal) => api.get<RoutePlannerSettings>(`${BASE}/settings`, { signal }),
  saveSettings: (autoPlanEnabled: boolean) => api.put<RoutePlannerSettings>(`${BASE}/settings`, { autoPlanEnabled }),
};

const LONDON_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
const LONDON_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
const LONDON_DAY_LABEL = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' });

/** Today's date in London as YYYY-MM-DD. */
export function londonToday(now: Date = new Date()): string {
  return LONDON_DATE.format(now);
}

/** Moves a YYYY-MM-DD date by whole days. */
export function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** "Today", "Tomorrow" or "Thu 3 Dec". */
export function dayLabel(date: string, today: string = londonToday()): string {
  if (date === today) return 'Today';
  if (date === shiftDate(today, 1)) return 'Tomorrow';
  if (date === shiftDate(today, -1)) return 'Yesterday';
  const [year, month, day] = date.split('-').map(Number);
  return LONDON_DAY_LABEL.format(new Date(Date.UTC(year, month - 1, day)));
}

export function londonTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '--:--';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? LONDON_TIME.format(date) : '--:--';
}

/** "10:00-12:00": the arrival window the customer was given. */
export function windowLabel(booking: Pick<RouteBooking, 'scheduledAt' | 'windowEndAt'>): string {
  return `${londonTime(booking.scheduledAt)}-${londonTime(booking.windowEndAt)}`;
}

export function minutesLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** A planned and a live arrival closer than this are shown as one time. */
export const LIVE_SHIFT_MINUTES = 5;

/**
 * The timing line under a stop. `fixed` is the stop in the route's timetable,
 * which does not move; `live` is the same stop planned from where the van is now.
 */
export function stopTimingLine(input: { fixed?: PlannedStop; live?: PlannedStop; done: boolean; completedAt?: string | null }): string | null {
  const { fixed, live, done, completedAt } = input;
  if (done) {
    return [fixed ? `planned ${londonTime(fixed.arriveAtMs)}` : null, completedAt ? `completed ${londonTime(completedAt)}` : 'completed']
      .filter(Boolean)
      .join(' · ');
  }
  const current = live ?? fixed;
  if (!current) return null;
  const planned = fixed ?? current;
  const moved = live !== undefined && fixed !== undefined && Math.abs(live.arriveAtMs - fixed.arriveAtMs) >= LIVE_SHIFT_MINUTES * 60_000;
  return [
    current.driveMinutes > 0 ? `${minutesLabel(current.driveMinutes)} drive (${current.driveMiles} mi)` : null,
    `planned ${londonTime(planned.arriveAtMs)}`,
    moved ? `now expected ${londonTime(current.arriveAtMs)}` : null,
    current.waitMinutes > 0 ? `${minutesLabel(current.waitMinutes)} wait` : null,
    current.lateMinutes > 0 ? `${minutesLabel(current.lateMinutes)} after the window` : null,
  ].filter(Boolean).join(' · ');
}

/** Miles of driving on a plan, with the drive back to the garage. */
export function planMiles(plan: RoutePlan): number {
  return Math.round((plan.totalMiles + (plan.returnMiles ?? 0)) * 10) / 10;
}

/** "3 stops · 24.1 mi · 58 min driving with the return · last stop done about 14:05 · back at the garage about 14:20". */
export function routeSummaryLine(plan: RoutePlan, stopCount: number): string {
  const hasReturn = typeof plan.backAtMs === 'number';
  return [
    `${stopCount} ${stopCount === 1 ? 'stop' : 'stops'}`,
    plan.stops.length > 0 ? `${planMiles(plan)} mi` : null,
    plan.stops.length > 0 ? `${minutesLabel(plan.totalDriveMinutes + (plan.returnMinutes ?? 0))} driving${hasReturn ? ' with the return' : ''}` : null,
    plan.finishAtMs ? `last stop done about ${londonTime(plan.finishAtMs)}` : null,
    hasReturn ? `back at the garage about ${londonTime(plan.backAtMs)}` : null,
  ].filter(Boolean).join(' · ');
}

/** Moves one item of a list up (-1) or down (+1). Returns the same list when the move is impossible. */
export function moveItem<T>(items: readonly T[], index: number, direction: -1 | 1): T[] {
  const target = index + direction;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return [...items];
  const next = [...items];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/** The text sent to a customer whose fitter will miss the window. No promise beyond the planned time. */
export function lateMessage(booking: Pick<RouteBooking, 'sourceLabel' | 'refNumber' | 'customerName'>, arriveAtMs: number): string {
  const first = customerGreetingName(booking.customerName);
  return `Hi ${first}, this is ${booking.sourceLabel} about booking ${booking.refNumber}. Our fitter is running behind and now expects to reach you at about ${londonTime(arriveAtMs)}. Sorry for the delay. Reply or call us if that no longer suits.`;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** What auto-plan did, in one sentence the admin can act on. */
export function autoPlanMessage(result: AutoPlanResult): string {
  const left = [
    result.skipped.noLocation > 0 ? `${plural(result.skipped.noLocation, 'booking has', 'bookings have')} no map position` : null,
    result.skipped.atGarage > 0 ? `${plural(result.skipped.atGarage, 'is', 'are')} fitted at the garage` : null,
    result.skipped.hasDriver > 0 ? `${plural(result.skipped.hasDriver, 'already has', 'already have')} a driver` : null,
  ].filter(Boolean);
  const leftOut = left.length > 0 ? ` Left out: ${left.join(', ')}.` : '';
  if (result.routeIds.length === 0) return `Nothing to plan: no unrouted booking can go on a van route.${leftOut}`;
  const late = result.lateStops > 0
    ? ` ${plural(result.lateStops, 'stop is', 'stops are')} still outside the arrival window: move them or add a van.`
    : ' Every stop is inside its window.';
  return `${plural(result.routeIds.length, 'draft route', 'draft routes')} made from ${plural(result.planned, 'booking', 'bookings')}.${late} Choose drivers, then assign.${leftOut}`;
}
