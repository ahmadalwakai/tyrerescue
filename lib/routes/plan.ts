// Pure planning for a driver's day route. No database, no network: straight-line
// distance with a road factor and a fixed urban speed, the same 25 mph the admin
// driver-situation estimate uses. The numbers are estimates for ordering stops and
// spotting a stop that cannot be reached inside its window, not a promise of an ETA.

export interface RoutePoint {
  lat: number;
  lng: number;
}

export interface RouteStopInput extends RoutePoint {
  id: string;
  /** Start of the customer's arrival window, epoch ms. */
  windowStartMs: number;
  /** End of the arrival window, epoch ms. */
  windowEndMs: number;
  /** Minutes on site. */
  serviceMinutes: number;
  /** A stop already attended or finished keeps its place and is never moved. */
  locked?: boolean;
}

export interface RouteStart extends RoutePoint {
  /** Earliest moment the driver can leave the start point, epoch ms. Null: leave in time for the first stop. */
  departAtMs: number | null;
}

export interface PlannedStop {
  id: string;
  driveMiles: number;
  driveMinutes: number;
  arriveAtMs: number;
  /** Minutes spent waiting for the window to open. */
  waitMinutes: number;
  /** Minutes past the end of the window; 0 when on time. */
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
  /** When the last stop is finished. */
  finishAtMs: number | null;
  /** The drive from the last stop back to the end point. Zero when no end point is given. */
  returnMiles: number;
  returnMinutes: number;
  /** When the van is back at the end point. Null with no end point or no stops. */
  backAtMs: number | null;
}

/** The arrival window promised to a mobile customer, from the slot start. */
export const ARRIVAL_WINDOW_MINUTES = 120;
/** Straight-line miles to road miles. */
export const ROAD_FACTOR = 1.3;
export const AVERAGE_MPH = 25;
/** Orders of up to this many stops are searched exhaustively. */
export const EXHAUSTIVE_LIMIT = 8;

const MINUTE_MS = 60_000;
const EARTH_RADIUS_MILES = 3959;

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

export function straightLineMiles(a: RoutePoint, b: RoutePoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const roadMiles = (a: RoutePoint, b: RoutePoint): number => straightLineMiles(a, b) * ROAD_FACTOR;

export const driveMinutesForMiles = (miles: number): number => (miles <= 0 ? 0 : Math.max(1, Math.round((miles / AVERAGE_MPH) * 60)));

/** Minutes on site for a job: a base visit plus time per tyre, capped. */
export function serviceMinutesForQuantity(quantity: number | null | undefined): number {
  const tyres = Number.isFinite(quantity) && (quantity as number) > 0 ? Math.min(Math.floor(quantity as number), 6) : 1;
  return Math.min(75, 15 + tyres * 10);
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * Walks the stops in the given order and works out when each is reached. With an
 * end point, also the drive back to it after the last stop; that leg is reported
 * on its own and is not part of the totals.
 */
export function planRoute(start: RouteStart, stops: readonly RouteStopInput[], end: RoutePoint | null = null): RoutePlan {
  const planned: PlannedStop[] = [];
  let position: RoutePoint = start;
  let clock: number | null = start.departAtMs;
  let startAtMs: number | null = null;
  let totalMiles = 0;
  let totalDriveMinutes = 0;
  let totalWaitMinutes = 0;
  let totalLateMinutes = 0;
  let lateStops = 0;

  for (const stop of stops) {
    const miles = roadMiles(position, stop);
    const driveMinutes = driveMinutesForMiles(miles);
    // With no fixed departure the driver leaves just in time for the first window.
    if (clock === null) clock = stop.windowStartMs - driveMinutes * MINUTE_MS;
    if (startAtMs === null) startAtMs = clock;

    const reachedAt = clock + driveMinutes * MINUTE_MS;
    const arriveAtMs = Math.max(reachedAt, stop.windowStartMs);
    const waitMinutes = Math.round((arriveAtMs - reachedAt) / MINUTE_MS);
    const lateMinutes = Math.max(0, Math.round((arriveAtMs - stop.windowEndMs) / MINUTE_MS));
    const departAtMs = arriveAtMs + stop.serviceMinutes * MINUTE_MS;

    planned.push({ id: stop.id, driveMiles: round1(miles), driveMinutes, arriveAtMs, waitMinutes, lateMinutes, departAtMs });
    totalMiles += miles;
    totalDriveMinutes += driveMinutes;
    totalWaitMinutes += waitMinutes;
    totalLateMinutes += lateMinutes;
    if (lateMinutes > 0) lateStops += 1;
    position = stop;
    clock = departAtMs;
  }

  const finishAtMs = planned.length > 0 ? planned[planned.length - 1].departAtMs : null;
  const returnMiles = end !== null && finishAtMs !== null ? roadMiles(position, end) : 0;
  const returnMinutes = driveMinutesForMiles(returnMiles);

  return {
    stops: planned,
    totalMiles: round1(totalMiles),
    totalDriveMinutes,
    totalWaitMinutes,
    totalLateMinutes,
    lateStops,
    startAtMs,
    finishAtMs,
    returnMiles: round1(returnMiles),
    returnMinutes,
    backAtMs: end !== null && finishAtMs !== null ? finishAtMs + returnMinutes * MINUTE_MS : null,
  };
}

// Lateness dominates: an order that keeps every window always beats one that
// saves driving by missing a window. Waiting is a mild cost, so two orders that
// drive the same prefer the one with less idle time.
const cost = (plan: RoutePlan): number => plan.totalLateMinutes * 10_000 + plan.totalDriveMinutes * 10 + plan.totalWaitMinutes;

function permutations<T>(items: readonly T[], visit: (order: T[]) => void): void {
  const work = [...items];
  const walk = (index: number): void => {
    if (index >= work.length - 1) {
      visit(work);
      return;
    }
    for (let i = index; i < work.length; i += 1) {
      [work[index], work[i]] = [work[i], work[index]];
      walk(index + 1);
      [work[index], work[i]] = [work[i], work[index]];
    }
  };
  walk(0);
}

function bestByTwoOpt(start: RouteStart, initial: RouteStopInput[]): RouteStopInput[] {
  let best = initial;
  let bestCost = cost(planRoute(start, best));
  let improved = true;
  let guard = 0;
  while (improved && guard < 50) {
    improved = false;
    guard += 1;
    for (let i = 0; i < best.length - 1; i += 1) {
      for (let j = i + 1; j < best.length; j += 1) {
        const candidate = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        const candidateCost = cost(planRoute(start, candidate));
        if (candidateCost < bestCost) {
          best = candidate;
          bestCost = candidateCost;
          improved = true;
        }
      }
    }
  }
  return best;
}

/**
 * Suggests an order for the stops. Locked stops (attended or finished) stay at
 * the front in the order given; the rest are arranged to keep every window and
 * then to drive least. Returns ids only: the caller plans the result.
 */
export function suggestOrder(start: RouteStart, stops: readonly RouteStopInput[]): string[] {
  const locked = stops.filter((stop) => stop.locked);
  const open = stops.filter((stop) => !stop.locked);
  if (open.length <= 1) return [...locked, ...open].map((stop) => stop.id);

  // The open stops start where the locked ones end.
  const lockedPlan = planRoute(start, locked);
  const openStart: RouteStart = locked.length > 0
    ? { lat: locked[locked.length - 1].lat, lng: locked[locked.length - 1].lng, departAtMs: lockedPlan.finishAtMs }
    : start;

  let best: RouteStopInput[];
  if (open.length <= EXHAUSTIVE_LIMIT) {
    best = [...open];
    let bestCost = Number.POSITIVE_INFINITY;
    permutations(open, (order) => {
      const orderCost = cost(planRoute(openStart, order));
      if (orderCost < bestCost) {
        bestCost = orderCost;
        best = [...order];
      }
    });
  } else {
    // Earliest window first, nearest first inside a window, then local swaps.
    const remaining = [...open].sort((a, b) => a.windowStartMs - b.windowStartMs);
    const seeded: RouteStopInput[] = [];
    let position: RoutePoint = openStart;
    while (remaining.length > 0) {
      const earliest = remaining[0].windowStartMs;
      const sameWindow = remaining.filter((stop) => stop.windowStartMs === earliest);
      const origin = position;
      sameWindow.sort((a, b) => straightLineMiles(origin, a) - straightLineMiles(origin, b));
      const next = sameWindow[0];
      seeded.push(next);
      remaining.splice(remaining.indexOf(next), 1);
      position = next;
    }
    best = bestByTwoOpt(openStart, seeded);
  }

  return [...locked, ...best].map((stop) => stop.id);
}
