import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_WINDOW_MINUTES,
  EXHAUSTIVE_LIMIT,
  driveMinutesForMiles,
  planRoute,
  roadMiles,
  serviceMinutesForQuantity,
  straightLineMiles,
  suggestOrder,
  type RouteStart,
  type RouteStopInput,
} from '../routes/plan';

const GARAGE = { lat: 55.8547, lng: -4.2206 };
const HOUR = 3_600_000;
const tenAm = Date.parse('2026-12-03T10:00:00Z');

const stop = (id: string, lat: number, lng: number, startHour = 10, extra: Partial<RouteStopInput> = {}): RouteStopInput => {
  const windowStartMs = tenAm + (startHour - 10) * HOUR;
  return { id, lat, lng, windowStartMs, windowEndMs: windowStartMs + ARRIVAL_WINDOW_MINUTES * 60_000, serviceMinutes: 30, ...extra };
};

const fromGarage: RouteStart = { ...GARAGE, departAtMs: null };

describe('distance and time estimates', () => {
  it('measures Glasgow to Edinburgh at roughly 42 straight-line miles', () => {
    const miles = straightLineMiles({ lat: 55.8642, lng: -4.2518 }, { lat: 55.9533, lng: -3.1883 });
    expect(miles).toBeGreaterThan(40);
    expect(miles).toBeLessThan(44);
  });

  it('adds a road factor and never reports a zero-minute drive between two different places', () => {
    const a = { lat: 55.86, lng: -4.25 };
    const b = { lat: 55.861, lng: -4.251 };
    expect(roadMiles(a, b)).toBeGreaterThan(straightLineMiles(a, b));
    expect(driveMinutesForMiles(roadMiles(a, b))).toBe(1);
    expect(driveMinutesForMiles(0)).toBe(0);
    expect(driveMinutesForMiles(25)).toBe(60);
  });

  it('allows more time on site for more tyres, within a cap', () => {
    expect(serviceMinutesForQuantity(1)).toBe(25);
    expect(serviceMinutesForQuantity(4)).toBe(55);
    expect(serviceMinutesForQuantity(40)).toBe(75);
    expect(serviceMinutesForQuantity(null)).toBe(25);
  });
});

describe('planRoute', () => {
  it('leaves in time to reach the first stop as its window opens', () => {
    const plan = planRoute(fromGarage, [stop('a', 55.8642, -4.2518)]);
    expect(plan.stops[0].arriveAtMs).toBe(tenAm);
    expect(plan.stops[0].waitMinutes).toBe(0);
    expect(plan.startAtMs).toBe(tenAm - plan.stops[0].driveMinutes * 60_000);
    expect(plan.lateStops).toBe(0);
    expect(plan.finishAtMs).toBe(tenAm + 30 * 60_000);
  });

  it('waits when a stop is reached before its window', () => {
    const plan = planRoute(fromGarage, [stop('a', 55.8642, -4.2518, 10), stop('b', 55.8652, -4.2528, 13)]);
    expect(plan.stops[1].arriveAtMs).toBe(tenAm + 3 * HOUR);
    expect(plan.stops[1].waitMinutes).toBeGreaterThan(120);
    expect(plan.totalLateMinutes).toBe(0);
  });

  it('reports the minutes past the window for a stop that cannot be reached in time', () => {
    // Glasgow at 10:00 with a late departure, then Edinburgh in the same window.
    const start: RouteStart = { ...GARAGE, departAtMs: tenAm + 100 * 60_000 };
    const plan = planRoute(start, [stop('glasgow', 55.8642, -4.2518), stop('edinburgh', 55.9533, -3.1883)]);
    expect(plan.stops[0].lateMinutes).toBe(0);
    expect(plan.stops[1].lateMinutes).toBeGreaterThan(0);
    expect(plan.lateStops).toBe(1);
    expect(plan.totalLateMinutes).toBe(plan.stops[1].lateMinutes);
  });

  it('adds up miles and drive minutes across the stops', () => {
    const plan = planRoute(fromGarage, [stop('a', 55.8642, -4.2518), stop('b', 55.9533, -3.1883, 12)]);
    expect(plan.totalMiles).toBeCloseTo(plan.stops[0].driveMiles + plan.stops[1].driveMiles, 0);
    expect(plan.totalDriveMinutes).toBe(plan.stops[0].driveMinutes + plan.stops[1].driveMinutes);
  });

  it('returns an empty plan for no stops', () => {
    expect(planRoute(fromGarage, [])).toMatchObject({ stops: [], totalMiles: 0, startAtMs: null, finishAtMs: null });
    expect(planRoute(fromGarage, [], GARAGE)).toMatchObject({ returnMiles: 0, returnMinutes: 0, backAtMs: null });
  });

  it('adds the drive back to the end point after the last stop, outside the totals', () => {
    const stops = [stop('a', 55.8642, -4.2518), stop('edinburgh', 55.9533, -3.1883, 12)];
    const oneWay = planRoute(fromGarage, stops);
    const round = planRoute(fromGarage, stops, GARAGE);
    expect(oneWay).toMatchObject({ returnMiles: 0, returnMinutes: 0, backAtMs: null });
    expect(round.returnMiles).toBeCloseTo(roadMiles(stops[1], GARAGE), 1);
    expect(round.returnMinutes).toBe(driveMinutesForMiles(roadMiles(stops[1], GARAGE)));
    expect(round.backAtMs).toBe((round.finishAtMs as number) + round.returnMinutes * 60_000);
    expect(round.totalMiles).toBe(oneWay.totalMiles);
    expect(round.totalDriveMinutes).toBe(oneWay.totalDriveMinutes);
    expect(round.stops).toEqual(oneWay.stops);
  });
});

describe('suggestOrder', () => {
  it('keeps an earlier window before a later one even when the later one is nearer', () => {
    const order = suggestOrder(fromGarage, [stop('near-late', 55.856, -4.222, 14), stop('far-early', 55.9533, -3.1883, 10)]);
    expect(order).toEqual(['far-early', 'near-late']);
  });

  it('stops the driver crossing the country twice within one window', () => {
    const stops = [stop('glasgow-1', 55.8642, -4.2518), stop('edinburgh', 55.9533, -3.1883), stop('glasgow-2', 55.8611, -4.2500)];
    const order = suggestOrder(fromGarage, stops);
    expect(order.indexOf('edinburgh')).toBe(2);
    const byId = new Map(stops.map((item) => [item.id, item]));
    const suggested = planRoute(fromGarage, order.map((id) => byId.get(id) as RouteStopInput));
    expect(suggested.totalDriveMinutes).toBeLessThan(planRoute(fromGarage, stops).totalDriveMinutes);
  });

  it('never moves a stop the driver has already started', () => {
    const order = suggestOrder(fromGarage, [stop('edinburgh', 55.9533, -3.1883, 10, { locked: true }), stop('paisley', 55.8456, -4.4239), stop('glasgow', 55.8642, -4.2518)]);
    expect(order[0]).toBe('edinburgh');
    expect(order).toHaveLength(3);
  });

  it('returns every stop exactly once on a long route', () => {
    const many = Array.from({ length: EXHAUSTIVE_LIMIT + 4 }, (_, index) => stop(`s${index}`, 55.8 + (index % 5) * 0.03, -4.4 + (index % 4) * 0.1, 10 + (index % 3) * 2));
    const order = suggestOrder(fromGarage, many);
    expect([...order].sort()).toEqual(many.map((item) => item.id).sort());
    const byId = new Map(many.map((item) => [item.id, item]));
    const windows = order.map((id) => (byId.get(id) as RouteStopInput).windowStartMs);
    expect(planRoute(fromGarage, order.map((id) => byId.get(id) as RouteStopInput)).totalLateMinutes).toBeLessThanOrEqual(planRoute(fromGarage, many).totalLateMinutes);
    expect(windows[0]).toBe(tenAm);
  });

  it('is a no-op for one stop or none', () => {
    expect(suggestOrder(fromGarage, [])).toEqual([]);
    expect(suggestOrder(fromGarage, [stop('only', 55.86, -4.25)])).toEqual(['only']);
  });
});
