const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./chat-modals.test.cjs');

const routes = () => loadSource('lib/routes.ts', { '@/lib/api': { api: {} }, '@/lib/optional-customer-fields': loadSource('lib/optional-customer-fields.ts', { './money': loadSource('lib/money.ts', {}) }) });

// 3 December 2026 is winter time: London reads the same as UTC.
const at = (time) => Date.parse(`2026-12-03T${time}:00Z`);
const planned = (arrive, extra = {}) => ({ id: 's', driveMiles: 5.2, driveMinutes: 12, arriveAtMs: at(arrive), waitMinutes: 0, lateMinutes: 0, departAtMs: at(arrive) + 35 * 60_000, ...extra });
const plan = (extra = {}) => ({ stops: [planned('10:00')], totalMiles: 20, totalDriveMinutes: 48, totalWaitMinutes: 0, totalLateMinutes: 0, lateStops: 0, startAtMs: at('09:48'), finishAtMs: at('14:05'), ...extra });

test('a stop shows every wait, however short', () => {
  const { stopTimingLine } = routes();
  assert.equal(stopTimingLine({ live: planned('10:00', { waitMinutes: 4 }), done: false }), '12 min drive (5.2 mi) · planned 10:00 · 4 min wait');
  assert.equal(stopTimingLine({ live: planned('10:00'), done: false }), '12 min drive (5.2 mi) · planned 10:00');
});

test('the planned time is the fixed one, and the live time is added only when it has moved', () => {
  const { stopTimingLine } = routes();
  const fixed = planned('10:47');
  assert.equal(stopTimingLine({ fixed, live: planned('10:50'), done: false }), '12 min drive (5.2 mi) · planned 10:47');
  assert.equal(
    stopTimingLine({ fixed, live: planned('12:20', { driveMinutes: 20, driveMiles: 8.1, lateMinutes: 20 }), done: false }),
    '20 min drive (8.1 mi) · planned 10:47 · now expected 12:20 · 20 min after the window',
  );
});

test('a finished stop keeps its planned time and says when it was completed', () => {
  const { stopTimingLine } = routes();
  assert.equal(stopTimingLine({ fixed: planned('10:47'), done: true, completedAt: '2026-12-03T11:25:00Z' }), 'planned 10:47 · completed 11:25');
  assert.equal(stopTimingLine({ fixed: planned('10:47'), done: true }), 'planned 10:47 · completed');
  assert.equal(stopTimingLine({ done: true }), 'completed');
});

test('a stop with no plan at all has no timing line', () => {
  const { stopTimingLine } = routes();
  assert.equal(stopTimingLine({ done: false }), null);
});

test('the route line counts the drive back to the garage', () => {
  const { planMiles, routeSummaryLine } = routes();
  const round = plan({ returnMiles: 4.2, returnMinutes: 10, backAtMs: at('14:15') });
  assert.equal(planMiles(round), 24.2);
  assert.equal(routeSummaryLine(round, 3), '3 stops · 24.2 mi · 58 min driving with the return · last stop done about 14:05 · back at the garage about 14:15');
});

test('the route line still reads from a server that does not send the return', () => {
  const { planMiles, routeSummaryLine } = routes();
  assert.equal(planMiles(plan()), 20);
  assert.equal(routeSummaryLine(plan(), 1), '1 stop · 20 mi · 48 min driving · last stop done about 14:05');
  assert.equal(routeSummaryLine(plan({ stops: [], finishAtMs: null, startAtMs: null }), 2), '2 stops');
});
