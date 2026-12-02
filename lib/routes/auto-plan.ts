// Auto-planning: splits a day's unrouted scheduled bookings into ordered draft
// routes. Pure maths first (groupStops), then the database side (autoPlanDay) and
// the switch for the nightly run. Drafts have no driver: choosing and assigning a
// driver stays a person's decision, because assigning emails the customers.
import { eq, sql } from 'drizzle-orm';
import { db, driverRoutes, driverRouteStops, routePlannerSettings } from '@/lib/db';
import { GARAGE_LOCATION } from '@/lib/garage';
import { createAdminNotification } from '@/lib/notifications/create-admin-notification';
import { NOTIFICATION_TYPES } from '@/lib/notifications/types';
import { MAX_ROUTE_STOPS, RouteError, isRouteDate, loadDayRoutes, londonToday, nextDate, type RouteBookingDto } from './day-routes';
import { planRoute, serviceMinutesForQuantity, straightLineMiles, suggestOrder, type RoutePoint, type RouteStart, type RouteStopInput } from './plan';

/** A van's comfortable day: the first split aims for routes of about this many stops. */
export const TARGET_STOPS_PER_ROUTE = 8;
/** Auto-plan never drafts more routes than this for one day. */
export const MAX_AUTO_ROUTES = 6;

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const centroid = (stops: readonly RoutePoint[]): RoutePoint => ({
  lat: stops.reduce((sum, stop) => sum + stop.lat, 0) / stops.length,
  lng: stops.reduce((sum, stop) => sum + stop.lng, 0) / stops.length,
});

/** k-means with farthest-point seeds. No randomness: the same stops always give the same groups. */
function clusterByArea(origin: RoutePoint, stops: RouteStopInput[], k: number): RouteStopInput[][] {
  if (k <= 1 || stops.length <= k) return k <= 1 ? [stops] : stops.map((stop) => [stop]);

  const seeds: RoutePoint[] = [];
  const distanceToSeeds = (stop: RoutePoint): number => Math.min(...seeds.map((seed) => straightLineMiles(seed, stop)));
  let first = stops[0];
  for (const stop of stops) if (straightLineMiles(origin, stop) > straightLineMiles(origin, first)) first = stop;
  seeds.push(first);
  while (seeds.length < k) {
    let next = stops[0];
    for (const stop of stops) if (distanceToSeeds(stop) > distanceToSeeds(next)) next = stop;
    seeds.push(next);
  }

  let centres = seeds;
  let groups: RouteStopInput[][] = [];
  for (let round = 0; round < 12; round += 1) {
    groups = centres.map(() => []);
    for (const stop of stops) {
      let nearest = 0;
      for (let index = 1; index < centres.length; index += 1) {
        if (straightLineMiles(centres[index], stop) < straightLineMiles(centres[nearest], stop)) nearest = index;
      }
      groups[nearest].push(stop);
    }
    groups = groups.filter((group) => group.length > 0);
    const moved = groups.map(centroid);
    const settled = moved.length === centres.length && moved.every((centre, index) => straightLineMiles(centre, centres[index]) < 0.01);
    centres = moved;
    if (settled) break;
  }
  return groups;
}

const ordered = (start: RouteStart, group: readonly RouteStopInput[]): RouteStopInput[] => {
  const stopById = new Map(group.map((stop) => [stop.id, stop]));
  return suggestOrder(start, group).map((id) => stopById.get(id) as RouteStopInput);
};

/**
 * Splits stops into routes and orders each one. Starts with one group per
 * TARGET_STOPS_PER_ROUTE stops, grouped by area; then, while a route cannot keep
 * every arrival window, the stops it would reach late move to a route of their
 * own. Returns booking ids per route, in visiting order.
 */
export function groupStops(start: RouteStart, input: readonly RouteStopInput[], maxRoutes: number = MAX_AUTO_ROUTES): string[][] {
  const stops = [...input].sort(byId);
  if (stops.length === 0) return [];

  const wanted = Math.min(maxRoutes, Math.max(1, Math.ceil(stops.length / TARGET_STOPS_PER_ROUTE)));
  let routes = clusterByArea(start, stops, wanted).map((group) => ordered(start, group));

  // Too many stops for the route limit: cut the day in visiting order instead.
  if (routes.some((route) => route.length > MAX_ROUTE_STOPS)) {
    const all = [...stops].sort((a, b) => a.windowStartMs - b.windowStartMs || byId(a, b));
    routes = [];
    for (let index = 0; index < all.length; index += MAX_ROUTE_STOPS) routes.push(ordered(start, all.slice(index, index + MAX_ROUTE_STOPS)));
  }

  for (let guard = 0; guard < maxRoutes && routes.length < maxRoutes; guard += 1) {
    const index = routes.findIndex((route) => planRoute(start, route).lateStops > 0);
    if (index === -1) break;
    const plan = planRoute(start, routes[index]);
    const lateIds = new Set(plan.stops.filter((stop) => stop.lateMinutes > 0).map((stop) => stop.id));
    const late = routes[index].filter((stop) => lateIds.has(stop.id));
    const kept = routes[index].filter((stop) => !lateIds.has(stop.id));
    if (kept.length === 0) break; // a single stop that is late from the garage cannot be helped by another van
    routes[index] = ordered(start, kept);
    routes.push(ordered(start, late));
  }

  // Earliest-starting route first, so "Route 1" is the first van out.
  return routes
    .map((route) => ({ ids: route.map((stop) => stop.id), startAt: planRoute(start, route).startAtMs ?? 0 }))
    .sort((a, b) => a.startAt - b.startAt || (a.ids[0] < b.ids[0] ? -1 : 1))
    .map((route) => route.ids);
}

export interface AutoPlanResult {
  date: string;
  /** Ids of the draft routes created, first van out first. */
  routeIds: string[];
  /** Bookings placed on those routes. */
  planned: number;
  /** Stops the drafts would still reach after their window closes. */
  lateStops: number;
  /** Unrouted bookings left alone, by reason. */
  skipped: { noLocation: number; atGarage: number; hasDriver: number; underway: number };
}

function toStop(booking: RouteBookingDto): RouteStopInput {
  return {
    id: booking.id,
    lat: booking.lat as number,
    lng: booking.lng as number,
    windowStartMs: Date.parse(booking.scheduledAt),
    windowEndMs: Date.parse(booking.windowEndAt),
    serviceMinutes: serviceMinutesForQuantity(booking.quantity),
  };
}

/**
 * Drafts routes for every scheduled booking on the day that is not on a route yet.
 * Existing routes are never touched, so running it twice adds nothing the second
 * time. Left out: garage fittings (they need a bay, not a van), bookings with no
 * map position, bookings that already have a driver, and jobs under way or done.
 */
export async function autoPlanDay(input: { date: unknown; adminId: string | null; now?: Date }): Promise<AutoPlanResult> {
  if (!isRouteDate(input.date)) throw new RouteError('date must be YYYY-MM-DD', 400);
  const date = input.date;
  const now = input.now ?? new Date();
  const day = await loadDayRoutes(date, now);

  const skipped = { noLocation: 0, atGarage: 0, hasDriver: 0, underway: 0 };
  const stops: RouteStopInput[] = [];
  for (const booking of day.bookings) {
    if (booking.routeId !== null) continue;
    if (booking.locked) skipped.underway += 1;
    else if (booking.atGarage) skipped.atGarage += 1;
    else if (booking.driverId !== null) skipped.hasDriver += 1;
    else if (booking.lat === null || booking.lng === null) skipped.noLocation += 1;
    else stops.push(toStop(booking));
  }

  // Later today the vans leave now, not in time for a window that has already opened.
  const start: RouteStart = { ...GARAGE_LOCATION, departAtMs: date === londonToday(now) ? now.getTime() : null };
  const room = Math.max(0, MAX_AUTO_ROUTES - day.routes.filter((route) => route.status === 'draft' && route.driverId === null).length);
  if (stops.length > 0 && room === 0) throw new RouteError(`There are already ${MAX_AUTO_ROUTES} draft routes without a driver on this day. Use or delete them first.`, 409);
  const groups = groupStops(start, stops, room);

  const routeIds: string[] = [];
  let lateStops = 0;
  const stopById = new Map(stops.map((stop) => [stop.id, stop]));
  for (const group of groups) {
    const [route] = await db.insert(driverRoutes).values({ routeDate: date, driverId: null, createdBy: input.adminId }).returning({ id: driverRoutes.id });
    // A booking someone put on a route a moment ago stays where they put it.
    await db
      .insert(driverRouteStops)
      .values(group.map((bookingId, position) => ({ bookingId, routeId: route.id, position })))
      .onConflictDoNothing({ target: driverRouteStops.bookingId });
    routeIds.push(route.id);
    lateStops += planRoute(start, group.map((id) => stopById.get(id) as RouteStopInput)).lateStops;
  }

  return { date, routeIds, planned: stops.length, lateStops, skipped };
}

export interface RoutePlannerSettingsDto {
  /** True: draft routes for the next day are made every evening without anyone asking. */
  autoPlanEnabled: boolean;
  /** When the evening run last did its work, and for which day. */
  lastRunAt: string | null;
  lastRunDate: string | null;
}

const SETTINGS_ID = 1;

export async function getRoutePlannerSettings(): Promise<RoutePlannerSettingsDto> {
  const [row] = await db.select().from(routePlannerSettings).where(eq(routePlannerSettings.id, SETTINGS_ID)).limit(1);
  return {
    autoPlanEnabled: row?.autoPlanEnabled === true,
    lastRunAt: row?.lastRunAt?.toISOString() ?? null,
    lastRunDate: row?.lastRunDate ?? null,
  };
}

export async function setAutoPlanEnabled(enabled: unknown, adminId: string): Promise<RoutePlannerSettingsDto> {
  if (typeof enabled !== 'boolean') throw new RouteError('autoPlanEnabled must be true or false', 400);
  await db
    .insert(routePlannerSettings)
    .values({ id: SETTINGS_ID, autoPlanEnabled: enabled, updatedBy: adminId })
    .onConflictDoUpdate({ target: routePlannerSettings.id, set: { autoPlanEnabled: enabled, updatedBy: adminId, updatedAt: sql`NOW()` } });
  return getRoutePlannerSettings();
}

export type NightlyAutoPlanOutcome =
  | { ran: false; reason: 'disabled' | 'already_ran'; date: string }
  | ({ ran: true } & AutoPlanResult);

/**
 * The evening run: when the switch is on, drafts tomorrow's routes once and tells
 * the admins. A second call for the same day does nothing, so a retried cron is safe.
 */
export async function runNightlyAutoPlan(now: Date = new Date()): Promise<NightlyAutoPlanOutcome> {
  const date = nextDate(londonToday(now));
  const settings = await getRoutePlannerSettings();
  if (!settings.autoPlanEnabled) return { ran: false, reason: 'disabled', date };
  if (settings.lastRunDate === date) return { ran: false, reason: 'already_ran', date };

  const result = await autoPlanDay({ date, adminId: null, now });
  await db.update(routePlannerSettings).set({ lastRunAt: now, lastRunDate: date }).where(eq(routePlannerSettings.id, SETTINGS_ID));

  if (result.routeIds.length > 0) {
    const routes = result.routeIds.length === 1 ? '1 draft route' : `${result.routeIds.length} draft routes`;
    const late = result.lateStops > 0 ? ` ${result.lateStops} would be reached late: check them.` : '';
    await createAdminNotification({
      type: NOTIFICATION_TYPES.ROUTES_DRAFTED,
      title: 'Tomorrow’s routes are drafted',
      body: `${routes} for ${result.planned} bookings on ${date}. Review them, choose drivers and assign.${late}`,
      entityType: 'route',
      entityId: date,
      severity: result.lateStops > 0 ? 'warning' : 'info',
      metadata: { adminPath: 'routes', routeDate: date, routes: result.routeIds.length, bookings: result.planned, lateStops: result.lateStops },
    });
  }
  return { ran: true, ...result };
}
