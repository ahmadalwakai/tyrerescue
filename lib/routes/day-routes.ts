// Day routes for scheduled bookings: what the admin Routes screen and the driver's
// "today's route" read and write. Planning maths lives in ./plan (pure); this file
// is the database side. Tables: driver_routes, driver_route_stops (migration 0046).
import { and, asc, eq, gte, inArray, lt, ne, notInArray, sql } from 'drizzle-orm';
import { db, bookings, drivers, driverRoutes, driverRouteStops, users } from '@/lib/db';
import { londonDateTimeToUtcDate } from '@/lib/availability';
import { GARAGE_LOCATION } from '@/lib/garage';
import { getBookingPaymentSummaryMap, type PaymentSummary } from '@/lib/payments/payment-summary';
import {
  ARRIVAL_WINDOW_MINUTES,
  planRoute,
  serviceMinutesForQuantity,
  suggestOrder,
  type RoutePlan,
  type RouteStart,
  type RouteStopInput,
} from './plan';

export class RouteError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'RouteError';
  }
}

/** Statuses a scheduled booking can be in and still belong on a day's board. */
export const ROUTE_BOARD_STATUSES = [
  'awaiting_payment',
  'paid',
  'deposit_paid',
  'driver_assigned',
  'en_route',
  'arrived',
  'in_progress',
  'completed',
] as const;

/** The driver is already on the job or it is finished: the stop keeps its place. */
const LOCKED_STATUSES = new Set(['en_route', 'arrived', 'in_progress', 'completed']);
const DRIVER_LOCATION_MAX_AGE_MS = 20 * 60_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const MAX_ROUTE_STOPS = 20;

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);

export function isRouteDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Today's date in London, as YYYY-MM-DD. */
export function londonToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function nextDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/** The UTC instants that bound a London calendar day: [from, to). */
export function londonDayRange(date: string): { from: Date; to: Date } {
  return { from: londonDateTimeToUtcDate(date, '00:00'), to: londonDateTimeToUtcDate(nextDate(date), '00:00') };
}

/** "Google Ads", "Paid", "Campaign" or null, from the booking's own columns or a Kerbside "Source:" notes line. */
export function adSourceLabel(row: { gclid: string | null; utmMedium: string | null; utmCampaign: string | null; notes: string | null }): string | null {
  const sourceLine = row.notes?.split('\n').find((line) => line.trim().toLowerCase().startsWith('source:')) ?? '';
  const line = sourceLine.toLowerCase();
  if (row.gclid || row.utmMedium === 'cpc' || /\/\s*cpc\b|gclid=|gbraid=|wbraid=/.test(line)) return 'Google Ads';
  if (row.utmMedium === 'paid' || /\/\s*paid\b/.test(line)) return 'Paid';
  if (/campaign=/.test(line)) return 'Campaign';
  return null;
}

export const isSpecialOrder = (row: { hasPreOrderItems: boolean | null; notes: string | null }): boolean =>
  row.hasPreOrderItems === true || /special order/i.test(row.notes ?? '');

/** A garage booking is fitted at the garage: it needs a bay, not a van. */
export const isGarageBooking = (row: { notes: string | null }): boolean => /\bat the garage\b/i.test(row.notes ?? '');

export interface RouteBookingDto {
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
  payment: Pick<PaymentSummary, 'state' | 'label' | 'tone'>;
  driverId: string | null;
  driverName: string | null;
  specialOrder: boolean;
  atGarage: boolean;
  adSource: string | null;
  routeId: string | null;
  locked: boolean;
  /** When the job was finished, for a completed stop. */
  completedAt: string | null;
}

export interface RouteDto {
  id: string;
  date: string;
  driverId: string | null;
  driverName: string | null;
  status: 'draft' | 'assigned';
  assignedAt: string | null;
  /** Booking ids in visiting order. */
  stopIds: string[];
  /** Where the plan starts from. */
  start: { lat: number; lng: number; label: string };
  /**
   * Timings for the stops still to do, from where the van is now. A job already
   * under way is timed first. Finished stops are left out. Moves with the clock.
   */
  plan: RoutePlan;
  /**
   * The fixed timetable: every stop in the saved order, from the garage. It depends
   * only on the bookings and their order, so it reads the same whenever it is loaded.
   */
  schedule: RoutePlan;
}

export interface RouteDriverDto {
  id: string;
  name: string;
  isOnline: boolean;
  status: string | null;
  lat: number | null;
  lng: number | null;
  locationAt: string | null;
  routeId: string | null;
}

export interface DayRoutesDto {
  date: string;
  generatedAt: string;
  garage: { lat: number; lng: number };
  bookings: RouteBookingDto[];
  routes: RouteDto[];
  drivers: RouteDriverDto[];
}

const toNumber = (value: string | number | null | undefined): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const BOARD_SELECTION = {
  id: bookings.id,
  refNumber: bookings.refNumber,
  status: bookings.status,
  bookingType: bookings.bookingType,
  sourceApp: bookings.sourceApp,
  sourceLabel: bookings.sourceLabel,
  customerName: bookings.customerName,
  customerPhone: bookings.customerPhone,
  addressLine: bookings.addressLine,
  lat: bookings.lat,
  lng: bookings.lng,
  scheduledAt: bookings.scheduledAt,
  quantity: bookings.quantity,
  tyreSizeDisplay: bookings.tyreSizeDisplay,
  totalAmount: bookings.totalAmount,
  subtotal: bookings.subtotal,
  vatAmount: bookings.vatAmount,
  paymentType: bookings.paymentType,
  depositAmountPence: bookings.depositAmountPence,
  remainingBalancePence: bookings.remainingBalancePence,
  depositPaidAt: bookings.depositPaidAt,
  stripePiId: bookings.stripePiId,
  stripeDepositPiId: bookings.stripeDepositPiId,
  hasPreOrderItems: bookings.hasPreOrderItems,
  notes: bookings.notes,
  gclid: bookings.gclid,
  utmMedium: bookings.utmMedium,
  utmCampaign: bookings.utmCampaign,
  driverId: bookings.driverId,
  completedAt: bookings.completedAt,
} as const;

interface DriverRow {
  id: string;
  name: string;
  isOnline: boolean | null;
  status: string | null;
  currentLat: string | null;
  currentLng: string | null;
  locationAt: Date | null;
  suspended: boolean;
}

async function loadDrivers(): Promise<DriverRow[]> {
  return db
    .select({
      id: drivers.id,
      name: users.name,
      isOnline: drivers.isOnline,
      status: drivers.status,
      currentLat: drivers.currentLat,
      currentLng: drivers.currentLng,
      locationAt: drivers.locationAt,
      suspended: sql<boolean>`${users.staffSuspendedAt} IS NOT NULL`,
    })
    .from(drivers)
    .innerJoin(users, eq(drivers.userId, users.id))
    .orderBy(asc(users.name));
}

function stopInput(booking: RouteBookingDto): RouteStopInput | null {
  if (booking.lat === null || booking.lng === null) return null;
  return {
    id: booking.id,
    lat: booking.lat,
    lng: booking.lng,
    windowStartMs: Date.parse(booking.scheduledAt),
    windowEndMs: Date.parse(booking.windowEndAt),
    serviceMinutes: serviceMinutesForQuantity(booking.quantity),
    locked: booking.locked,
  };
}

/**
 * Where a route's plan starts. Today, with a driver whose position is fresh, it
 * starts from the driver now; today otherwise, from the garage no earlier than
 * now; on a future day, from the garage in time for the first window.
 */
export function routeStart(date: string, driver: DriverRow | undefined, now: Date): { start: RouteStart; label: string } {
  const isToday = date === londonToday(now);
  const lat = toNumber(driver?.currentLat);
  const lng = toNumber(driver?.currentLng);
  const fresh = driver?.locationAt ? now.getTime() - driver.locationAt.getTime() <= DRIVER_LOCATION_MAX_AGE_MS : false;
  if (isToday && lat !== null && lng !== null && fresh) {
    return { start: { lat, lng, departAtMs: now.getTime() }, label: 'Driver position' };
  }
  return { start: { ...GARAGE_LOCATION, departAtMs: null }, label: 'Garage' };
}

function planFor(date: string, driver: DriverRow | undefined, stops: RouteBookingDto[], now: Date): { plan: RoutePlan; start: RouteStart; label: string } {
  const { start, label } = routeStart(date, driver, now);
  const open = stops.filter((stop) => stop.status !== 'completed').map(stopInput).filter((stop): stop is RouteStopInput => stop !== null);
  // The job the driver is on now is what they do next, wherever it sits in the saved order.
  const inputs = [...open.filter((stop) => stop.locked), ...open.filter((stop) => !stop.locked)];
  let plan = planRoute(start, inputs, GARAGE_LOCATION);
  // Today, a plan that would have started in the past starts now instead.
  if (start.departAtMs === null && date === londonToday(now) && plan.startAtMs !== null && plan.startAtMs < now.getTime()) {
    plan = planRoute({ ...start, departAtMs: now.getTime() }, inputs, GARAGE_LOCATION);
  }
  return { plan, start, label };
}

/** The route's fixed timetable: out from the garage in time for the first window, every stop in order, and back. */
function scheduleFor(stops: RouteBookingDto[]): RoutePlan {
  const inputs = stops.map(stopInput).filter((stop): stop is RouteStopInput => stop !== null);
  return planRoute({ ...GARAGE_LOCATION, departAtMs: null }, inputs, GARAGE_LOCATION);
}

/** Everything the Routes screen shows for one London day. */
export async function loadDayRoutes(date: string, now: Date = new Date()): Promise<DayRoutesDto> {
  if (!isRouteDate(date)) throw new RouteError('date must be YYYY-MM-DD', 400);
  const { from, to } = londonDayRange(date);

  const [rows, driverRows, routeRows] = await Promise.all([
    db
      .select(BOARD_SELECTION)
      .from(bookings)
      .where(and(eq(bookings.bookingType, 'scheduled'), gte(bookings.scheduledAt, from), lt(bookings.scheduledAt, to), inArray(bookings.status, [...ROUTE_BOARD_STATUSES])))
      .orderBy(asc(bookings.scheduledAt), asc(bookings.refNumber)),
    loadDrivers(),
    db.select().from(driverRoutes).where(eq(driverRoutes.routeDate, date)).orderBy(asc(driverRoutes.createdAt)),
  ]);

  const routeIds = routeRows.map((route) => route.id);
  const stopRows = routeIds.length > 0
    ? await db.select().from(driverRouteStops).where(inArray(driverRouteStops.routeId, routeIds)).orderBy(asc(driverRouteStops.position))
    : [];

  const payments = await getBookingPaymentSummaryMap(
    rows.map((row) => ({
      id: row.id,
      refNumber: row.refNumber,
      status: row.status,
      paymentType: row.paymentType,
      totalAmount: row.totalAmount?.toString() ?? null,
      subtotal: row.subtotal?.toString() ?? null,
      vatAmount: row.vatAmount?.toString() ?? null,
      depositAmountPence: row.depositAmountPence,
      remainingBalancePence: row.remainingBalancePence,
      depositPaidAt: row.depositPaidAt,
      stripePiId: row.stripePiId,
      stripeDepositPiId: row.stripeDepositPiId,
    })),
  );

  const driverById = new Map(driverRows.map((driver) => [driver.id, driver]));
  const routeIdByBooking = new Map(stopRows.map((stop) => [stop.bookingId, stop.routeId]));

  const board: RouteBookingDto[] = rows.map((row) => {
    const scheduledAt = row.scheduledAt as Date;
    const payment = payments.get(row.id);
    return {
      id: row.id,
      refNumber: row.refNumber,
      status: row.status,
      bookingType: row.bookingType,
      sourceApp: row.sourceApp,
      sourceLabel: row.sourceLabel,
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      addressLine: row.addressLine,
      lat: toNumber(row.lat),
      lng: toNumber(row.lng),
      scheduledAt: scheduledAt.toISOString(),
      windowEndAt: new Date(scheduledAt.getTime() + ARRIVAL_WINDOW_MINUTES * 60_000).toISOString(),
      quantity: row.quantity,
      tyreSize: row.tyreSizeDisplay,
      totalAmount: row.totalAmount?.toString() ?? '0',
      payment: payment ? { state: payment.state, label: payment.label, tone: payment.tone } : { state: 'unknown' as PaymentSummary['state'], label: 'Payment unknown', tone: 'neutral' },
      driverId: row.driverId,
      driverName: row.driverId ? driverById.get(row.driverId)?.name ?? null : null,
      specialOrder: isSpecialOrder(row),
      atGarage: isGarageBooking(row),
      adSource: adSourceLabel(row),
      routeId: routeIdByBooking.get(row.id) ?? null,
      locked: LOCKED_STATUSES.has(row.status),
      completedAt: row.status === 'completed' ? row.completedAt?.toISOString() ?? null : null,
    };
  });
  const bookingById = new Map(board.map((booking) => [booking.id, booking]));

  const routes: RouteDto[] = routeRows.map((route) => {
    // A stop whose booking was cancelled or moved to another day is no longer on the board.
    const stops = stopRows.filter((stop) => stop.routeId === route.id).map((stop) => bookingById.get(stop.bookingId)).filter((stop): stop is RouteBookingDto => Boolean(stop));
    const driver = route.driverId ? driverById.get(route.driverId) : undefined;
    const { plan, start, label } = planFor(date, driver, stops, now);
    return {
      id: route.id,
      date,
      driverId: route.driverId,
      driverName: driver?.name ?? null,
      status: route.status === 'assigned' ? 'assigned' : 'draft',
      assignedAt: route.assignedAt?.toISOString() ?? null,
      stopIds: stops.map((stop) => stop.id),
      start: { lat: start.lat, lng: start.lng, label },
      plan,
      schedule: scheduleFor(stops),
    };
  });

  const routeIdByDriver = new Map(routeRows.filter((route) => route.driverId).map((route) => [route.driverId as string, route.id]));

  return {
    date,
    generatedAt: now.toISOString(),
    garage: { ...GARAGE_LOCATION },
    bookings: board,
    routes,
    // Every driver still names their bookings above; a suspended one is not offered a route.
    drivers: driverRows.filter((driver) => !driver.suspended).map((driver) => ({
      id: driver.id,
      name: driver.name,
      isOnline: driver.isOnline === true,
      status: driver.status,
      lat: toNumber(driver.currentLat),
      lng: toNumber(driver.currentLng),
      locationAt: driver.locationAt?.toISOString() ?? null,
      routeId: routeIdByDriver.get(driver.id) ?? null,
    })),
  };
}

function cleanBookingIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new RouteError('bookingIds must be a list', 400);
  const ids = value.filter(isUuid);
  if (ids.length !== value.length) throw new RouteError('bookingIds must be booking ids', 400);
  const unique = Array.from(new Set(ids));
  if (unique.length > MAX_ROUTE_STOPS) throw new RouteError(`A route holds at most ${MAX_ROUTE_STOPS} stops`, 400);
  return unique;
}

/** Every id must be a scheduled booking on the route's day that is still on the board. */
async function assertBookingsOnDay(date: string, bookingIds: string[]): Promise<void> {
  if (bookingIds.length === 0) return;
  const { from, to } = londonDayRange(date);
  const found = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(inArray(bookings.id, bookingIds), eq(bookings.bookingType, 'scheduled'), gte(bookings.scheduledAt, from), lt(bookings.scheduledAt, to), inArray(bookings.status, [...ROUTE_BOARD_STATUSES])));
  if (found.length !== bookingIds.length) throw new RouteError('Every stop must be a scheduled booking on the route day', 400);
}

async function assertDriverFree(date: string, driverId: string, exceptRouteId: string | null): Promise<void> {
  const [driver] = await db
    .select({ id: drivers.id, suspendedAt: users.staffSuspendedAt })
    .from(drivers)
    .leftJoin(users, eq(drivers.userId, users.id))
    .where(eq(drivers.id, driverId))
    .limit(1);
  if (!driver) throw new RouteError('Driver not found', 404);
  if (driver.suspendedAt) throw new RouteError('This driver is suspended. Reactivate them before giving them a route.', 409);
  const conditions = [eq(driverRoutes.routeDate, date), eq(driverRoutes.driverId, driverId)];
  if (exceptRouteId) conditions.push(ne(driverRoutes.id, exceptRouteId));
  const [taken] = await db.select({ id: driverRoutes.id }).from(driverRoutes).where(and(...conditions)).limit(1);
  if (taken) throw new RouteError('This driver already has a route on that day. Add the stops to it instead.', 409);
}

/** Writes the stop order. Stops move here from any other route; stops no longer listed are dropped. */
async function writeStops(routeId: string, bookingIds: string[]): Promise<void> {
  if (bookingIds.length > 0) {
    await db
      .insert(driverRouteStops)
      .values(bookingIds.map((bookingId, index) => ({ bookingId, routeId, position: index })))
      .onConflictDoUpdate({ target: driverRouteStops.bookingId, set: { routeId: sql`excluded.route_id`, position: sql`excluded.position` } });
    await db.delete(driverRouteStops).where(and(eq(driverRouteStops.routeId, routeId), notInArray(driverRouteStops.bookingId, bookingIds)));
  } else {
    await db.delete(driverRouteStops).where(eq(driverRouteStops.routeId, routeId));
  }
}

export async function createRoute(input: { date: unknown; driverId?: unknown; bookingIds?: unknown; adminId: string }): Promise<string> {
  if (!isRouteDate(input.date)) throw new RouteError('date must be YYYY-MM-DD', 400);
  const driverId = input.driverId === null || input.driverId === undefined || input.driverId === '' ? null : input.driverId;
  if (driverId !== null && !isUuid(driverId)) throw new RouteError('driverId must be a driver id', 400);
  const bookingIds = cleanBookingIds(input.bookingIds ?? []);
  await assertBookingsOnDay(input.date, bookingIds);
  if (driverId) await assertDriverFree(input.date, driverId, null);

  const [route] = await db.insert(driverRoutes).values({ routeDate: input.date, driverId, createdBy: input.adminId }).returning({ id: driverRoutes.id });
  await writeStops(route.id, bookingIds);
  return route.id;
}

export async function getRouteRow(routeId: string) {
  if (!isUuid(routeId)) throw new RouteError('Route not found', 404);
  const [route] = await db.select().from(driverRoutes).where(eq(driverRoutes.id, routeId)).limit(1);
  if (!route) throw new RouteError('Route not found', 404);
  return route;
}

/** Changes the stop order and, when given, the driver the route is planned for. Does not assign bookings. */
export async function updateRoute(routeId: string, input: { bookingIds?: unknown; driverId?: unknown }): Promise<string> {
  const route = await getRouteRow(routeId);
  if (input.driverId !== undefined) {
    const driverId = input.driverId === null || input.driverId === '' ? null : input.driverId;
    if (driverId !== null && !isUuid(driverId)) throw new RouteError('driverId must be a driver id', 400);
    if (driverId !== route.driverId) {
      if (driverId) await assertDriverFree(route.routeDate, driverId, route.id);
      // A route planned for someone else is a draft again until it is assigned to them.
      await db.update(driverRoutes).set({ driverId, status: 'draft', assignedAt: null, assignedBy: null, updatedAt: new Date() }).where(eq(driverRoutes.id, route.id));
    }
  }
  if (input.bookingIds !== undefined) {
    const bookingIds = cleanBookingIds(input.bookingIds);
    await assertBookingsOnDay(route.routeDate, bookingIds);
    await writeStops(route.id, bookingIds);
    await db.update(driverRoutes).set({ updatedAt: new Date() }).where(eq(driverRoutes.id, route.id));
  }
  return route.routeDate;
}

/** Removes the route. Bookings keep whatever driver they have. */
export async function deleteRoute(routeId: string): Promise<string> {
  const route = await getRouteRow(routeId);
  await db.delete(driverRoutes).where(eq(driverRoutes.id, route.id));
  return route.routeDate;
}

/** The order the planner would put this route's stops in. Nothing is saved. */
export async function suggestRouteOrder(routeId: string, now: Date = new Date()): Promise<{ date: string; stopIds: string[]; plan: RoutePlan; unchanged: boolean }> {
  const route = await getRouteRow(routeId);
  const day = await loadDayRoutes(route.routeDate, now);
  const current = day.routes.find((candidate) => candidate.id === route.id);
  if (!current) throw new RouteError('Route not found', 404);
  const bookingById = new Map(day.bookings.map((booking) => [booking.id, booking]));
  const stops = current.stopIds.map((id) => bookingById.get(id)).filter((stop): stop is RouteBookingDto => Boolean(stop));

  const done = stops.filter((stop) => stop.status === 'completed');
  const todo = stops.filter((stop) => stop.status !== 'completed');
  const inputs = todo.map(stopInput).filter((stop): stop is RouteStopInput => stop !== null);
  const unplaced = todo.filter((stop) => stop.lat === null || stop.lng === null).map((stop) => stop.id);

  const start: RouteStart = { lat: current.start.lat, lng: current.start.lng, departAtMs: current.plan.startAtMs };
  const ordered = suggestOrder(start, inputs);
  const stopIds = [...done.map((stop) => stop.id), ...ordered, ...unplaced];
  const inputById = new Map(inputs.map((stop) => [stop.id, stop]));
  const plan = planRoute(start, ordered.map((id) => inputById.get(id) as RouteStopInput), GARAGE_LOCATION);
  return { date: route.routeDate, stopIds, plan, unchanged: stopIds.join() === current.stopIds.join() };
}

export interface DriverRouteStopDto {
  position: number;
  bookingId: string;
  refNumber: string;
  status: string;
  customerName: string;
  customerPhone: string;
  addressLine: string;
  lat: number | null;
  lng: number | null;
  scheduledAt: string;
  windowEndAt: string;
  tyreSize: string | null;
  quantity: number | null;
  specialOrder: boolean;
  /** Planned arrival, or null for a finished stop. */
  plannedArrivalAt: string | null;
  lateMinutes: number;
}

export interface DriverRouteDto {
  date: string;
  routeId: string | null;
  assignedAt: string | null;
  stops: DriverRouteStopDto[];
  totalMiles: number;
  nextStopRef: string | null;
}

/** The driver's own assigned route for a day, in the admin's order. Only stops still assigned to them. */
export async function loadDriverRoute(driverId: string, date: string, now: Date = new Date()): Promise<DriverRouteDto> {
  if (!isRouteDate(date)) throw new RouteError('date must be YYYY-MM-DD', 400);
  const empty: DriverRouteDto = { date, routeId: null, assignedAt: null, stops: [], totalMiles: 0, nextStopRef: null };
  const [route] = await db
    .select()
    .from(driverRoutes)
    .where(and(eq(driverRoutes.routeDate, date), eq(driverRoutes.driverId, driverId), eq(driverRoutes.status, 'assigned')))
    .limit(1);
  if (!route) return empty;

  const day = await loadDayRoutes(date, now);
  const current = day.routes.find((candidate) => candidate.id === route.id);
  if (!current) return empty;
  const bookingById = new Map(day.bookings.map((booking) => [booking.id, booking]));
  const planned = new Map(current.plan.stops.map((stop) => [stop.id, stop]));
  const stops = current.stopIds
    .map((id) => bookingById.get(id))
    .filter((stop): stop is RouteBookingDto => Boolean(stop) && stop?.driverId === driverId)
    .map((stop, index) => ({
      position: index + 1,
      bookingId: stop.id,
      refNumber: stop.refNumber,
      status: stop.status,
      customerName: stop.customerName,
      customerPhone: stop.customerPhone,
      addressLine: stop.addressLine,
      lat: stop.lat,
      lng: stop.lng,
      scheduledAt: stop.scheduledAt,
      windowEndAt: stop.windowEndAt,
      tyreSize: stop.tyreSize,
      quantity: stop.quantity,
      specialOrder: stop.specialOrder,
      plannedArrivalAt: planned.has(stop.id) ? new Date((planned.get(stop.id) as { arriveAtMs: number }).arriveAtMs).toISOString() : null,
      lateMinutes: planned.get(stop.id)?.lateMinutes ?? 0,
    }));

  return {
    date,
    routeId: route.id,
    assignedAt: route.assignedAt?.toISOString() ?? null,
    stops,
    totalMiles: current.plan.totalMiles,
    nextStopRef: stops.find((stop) => stop.status !== 'completed')?.refNumber ?? null,
  };
}
