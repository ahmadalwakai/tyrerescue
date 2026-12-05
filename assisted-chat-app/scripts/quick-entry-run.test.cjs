const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Quick entry pipeline with injected fakes: parse, geocode, slot check, ONE
// local patch, then price the merged draft. The deps have no save, confirm,
// send, dispatch or payment capability (see the Proxy test at the end).
function loadTs(relative, dependencies = {}, globals = {}) {
  const filename = path.join(__dirname, '..', 'src', relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, { ...globals }, { filename })((name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}

const geo = loadTs('lib/geo.ts');
const schedule = loadTs('lib/booking-schedule.ts');
const workflow = loadTs('lib/assisted-chat-workflow.ts', { './geo': geo, './booking-schedule': schedule });
const money = loadTs('lib/money.ts');
const callDraft = loadTs('lib/call-booking-draft.ts', { './assisted-chat-workflow': workflow });
const mapbox = loadTs('lib/mapbox.ts', {}, { process: { env: {} }, encodeURIComponent, Error });
const confirm = loadTs('lib/location-confirm.ts');
const parser = loadTs('lib/quick-entry-parser.ts', {
  './booking-schedule': schedule, './money': money, './call-booking-draft': callDraft, './mapbox': mapbox,
});
const location = loadTs('lib/quick-entry-location.ts', { './mapbox': mapbox, './geo': geo }, { setTimeout, clearTimeout });
const quickDraft = loadTs('lib/quick-entry-draft.ts', {
  './assisted-chat-workflow': workflow, './booking-schedule': schedule, './location-confirm': confirm,
  './call-booking-draft': callDraft, './money': money,
});
const run = loadTs('lib/quick-entry-run.ts', {
  './quick-entry-parser': parser, './quick-entry-location': location, './quick-entry-draft': quickDraft,
  './assisted-chat-workflow': workflow, './booking-schedule': schedule,
});

// A Wednesday in BST: 10:00 London.
const NOW = new Date('2026-07-01T09:00:00Z');
const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (actual, expected, message) => assert.deepEqual(plain(actual), expected, message);

const EXAMPLE = 'John Smith 07700 900123, 2x 205/55R16, G51 2AB, puncture, asap';
const STREET = 'John Smith 07700 900123, 2x 205/55R16, 45 Main Street Glasgow, asap';
const SCHEDULED = 'John Smith 07700 900123, 2x 205/55R16, G51 2AB, tomorrow 10am';

const feature = (id, place_type, text, place_name, context, center) => ({ id, place_type, text, place_name, center, context });
const G51 = feature('postcode.51', ['postcode'], 'G51 2AB', 'G51 2AB, Glasgow, Glasgow City, Scotland, United Kingdom', undefined, [-4.3101, 55.8566]);
const MAIN_45 = feature('address.45', ['address'], 'Main Street', '45 Main Street, Glasgow, G40 1QB, United Kingdom', [{ id: 'postcode.9', text: 'G40 1QB' }], [-4.2299, 55.8503]);
const MAIN_45_B = feature('address.45b', ['address'], 'Main Street', '45 Main Street, Rutherglen, G73 2JJ, United Kingdom', [{ id: 'postcode.7', text: 'G73 2JJ' }], [-4.2111, 55.8288]);
const FIXTURES = { 'G51 2AB': [G51], '45 Main Street, Glasgow': [MAIN_45, MAIN_45_B] };
const Q = { total: 128.4, subtotal: 107, vatAmount: 21.4, lineItems: [], distanceKm: 5, serviceOrigin: { lat: 55.86, lng: -4.25, source: 'driver', driverId: 'd1', etaMinutes: 23 } };
const SLOT_10 = { date: '2026-07-02', timeStart: '10:00', timeEnd: '12:00', label: '10:00 – 12:00' };

function oldDraft(extra = {}) {
  return {
    incomingCallSource: null, bookingType: 'emergency', scheduledAt: null, bookingTimingNeedsReview: false,
    customer: { phone: '', name: '', email: '' },
    location: { method: 'address', address: 'Old place, G1 1AA', lat: 55.9, lng: -4.2, postcode: 'G1 1AA', link: null, whatsappLink: null, status: 'received' },
    serviceType: 'assess', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '195/65/R15', quantity: 1 })], vehicle: null,
    tyreConfirmedFromSidewall: false, lockingNut: { answer: 'unknown', chargeGbp: null },
    quickBookingId: null, virtualLandlineInteractionId: null, savedQuoteId: null, savedQuoteRef: null,
    note: '', quote: null, priceNeedsRefresh: false, manualPriceGbp: null, paymentChoice: null, paymentLink: null,
    externalPayment: null, manualPaymentRecorded: null,
    dispatchedRefNumber: null, dispatchedBookingId: null, customerEmailMode: 'walk_in_customer', updatedAt: 1,
    ...extra,
  };
}

function harness({ draft = {}, search, slots = [SLOT_10], prices } = {}) {
  const log = [];
  const state = { draft: oldDraft(draft), current: true, busy: null, searches: [], slotDates: [], patches: [], priceCalls: [], steps: [] };
  const queue = [...(prices ?? [{ ok: true, quote: Q, quickBookingId: 'quick' }])];
  const deps = {
    getDraft: () => state.draft,
    isCurrent: () => state.current,
    getBusyReason: () => state.busy,
    search: async (query, options) => {
      log.push('search');
      state.searches.push({ query, options: options === undefined ? undefined : plain(options) });
      if (search) return search(query, options, state);
      return FIXTURES[query] ?? [];
    },
    loadSlots: async (date) => {
      log.push('loadSlots');
      state.slotDates.push(date);
      if (slots instanceof Error) throw slots;
      return slots;
    },
    applyPatch: (patch) => {
      log.push('applyPatch');
      state.patches.push(patch);
      state.draft = { ...state.draft, ...patch, updatedAt: state.draft.updatedAt + 1 };
    },
    priceDraft: async (target, options) => {
      log.push('priceDraft');
      state.priceCalls.push({ target, options });
      const result = queue.shift();
      if (!result) throw new Error('Unexpected priceDraft call');
      if (result.ok) {
        state.draft = { ...state.draft, quickBookingId: result.quickBookingId, quote: result.quote, priceNeedsRefresh: false, updatedAt: state.draft.updatedAt + 1 };
      }
      return result;
    },
    onStep: (step) => state.steps.push(step),
    now: () => NOW,
  };
  return { deps, state, log, go: (text, opts = {}) => run.runQuickEntry(text, opts, deps) };
}

test("happy path: the owner's example geocodes, applies one patch and prices the merged draft", async () => {
  const h = harness();
  const outcome = await h.go(EXAMPLE);
  same(h.log, ['search', 'applyPatch', 'priceDraft']);
  same(h.state.steps, ['reading', 'locating', 'pricing']);
  same(h.state.searches, [{ query: 'G51 2AB' }]);

  const { target, options } = h.state.priceCalls[0];
  assert.equal(target.location.lat, G51.center[1]);
  assert.equal(target.location.lng, G51.center[0]);
  assert.equal(target.location.status, 'received');
  assert.equal(target.tyreConfirmedFromSidewall, true);
  same(target.tyreLines.map((line) => [line.size, line.quantity]), [['205/55/R16', 2]]);
  assert.equal(target.serviceType, 'fit');
  assert.equal(target.customer.name, 'John Smith');
  assert.equal(target.customer.phone, '07700900123');
  assert.equal(target.note, 'Problem: puncture');
  assert.equal(options.isCurrent, h.deps.isCurrent);

  assert.equal(outcome.status, 'priced');
  assert.equal(outcome.quote, Q);
  assert.equal(outcome.reused, false);
  same(outcome.tyreSummary, ['2 × 205/55R16']);
  assert.equal(outcome.approximate, true);
  assert.equal(outcome.serviceType, 'fit');
  assert.equal(outcome.bookingType, 'emergency');
  assert.equal(outcome.scheduledAt, null);
  assert.equal(outcome.address, 'G51 2AB, Glasgow (postcode centre, house number not confirmed)');
  assert.equal(outcome.fingerprint, quickDraft.pricingFingerprint(target));
  assert.equal(quickDraft.getQuickEntryResultState(h.state.draft, outcome), 'current');
});

test('stale guards: a scope or draft change during the lookup writes nothing', async () => {
  const scope = harness({ search: async (query, _options, state) => { state.current = false; return FIXTURES[query]; } });
  const scoped = await scope.go(EXAMPLE);
  same(plain(scoped), { status: 'stale', message: 'The account or draft changed. Press Get price & ETA again.' });
  same(scope.log, ['search']);

  const edited = harness({ search: async (query, _options, state) => { state.draft = { ...state.draft, updatedAt: 99 }; return FIXTURES[query]; } });
  const changed = await edited.go(EXAMPLE);
  same(plain(changed), { status: 'stale', message: 'The draft changed while looking up the address. Press Get price & ETA again.' });
  same(edited.log, ['search']);

  const before = harness();
  before.state.current = false;
  assert.equal((await before.go(EXAMPLE)).status, 'stale');
  same(before.log, []);
});

test('busy, locked and caller-conflict drafts are blocked before any network call', async () => {
  const busy = harness();
  busy.state.busy = 'Wait for the current booking action to finish.';
  same(plain(await busy.go(EXAMPLE)), { status: 'blocked', message: 'Wait for the current booking action to finish.', action: 'wait' });
  same(busy.log, []);

  const locked = harness({ draft: { savedQuoteId: 'sq-1' } });
  same(plain(await locked.go(EXAMPLE)), {
    status: 'blocked', message: 'This draft has a saved quote or booking. Start a new draft for a new quick entry.', action: 'new_draft',
  });
  same(locked.log, []);

  const caller = harness({ draft: { quickBookingId: 'quick', customer: { name: 'Ann', phone: '+447700900123', email: '' } } });
  const conflict = await caller.go('Dave 07700 900999, 2x 205/55R16, G51 2AB, asap');
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.action, 'new_draft');
  assert.equal(conflict.message, 'This draft is already priced for another caller (…0123). Start a new draft for this caller.');
  same(caller.log, []);
});

test('a failed address search changes nothing and can be retried', async () => {
  const h = harness({ search: async () => { throw new mapbox.AddressSearchError('Address search is busy. Wait a moment and try again.', 429); } });
  const outcome = await h.go(EXAMPLE);
  assert.equal(outcome.status, 'needs_location');
  same(outcome.location, { kind: 'error', message: 'Address search is busy. Wait a moment and try again.', retryable: true });
  same(outcome.missing, []);
  same(h.log, ['search']);
});

test('partial success: an ambiguous street applies the rest unconfirmed; a picked candidate then prices', async () => {
  const h = harness();
  const first = await h.go(STREET);
  assert.equal(first.status, 'needs_location');
  assert.equal(first.location.kind, 'choose');
  assert.equal(first.location.candidates.length, 2);
  same(h.log, ['search', 'applyPatch']);
  const patch = h.state.patches[0];
  assert.equal(patch.customer.name, 'John Smith');
  assert.equal(patch.customer.phone, '07700900123');
  same(patch.tyreLines.map((line) => [line.size, line.quantity]), [['205/55/R16', 2]]);
  assert.equal(patch.location.lat, null);
  assert.equal(patch.location.lng, null);
  assert.equal(patch.location.address, '45 Main Street, Glasgow');
  assert.equal(patch.location.status, 'idle');
  assert.ok(first.missing.some((item) => item.code === 'address'));

  const second = await h.go(STREET, { chosen: { feature: first.location.candidates[1], approximate: false } });
  same(h.log, ['search', 'applyPatch', 'applyPatch', 'priceDraft']);
  assert.equal(h.state.searches.length, 1);
  const target = h.state.priceCalls[0].target;
  assert.equal(target.location.lat, MAIN_45_B.center[1]);
  assert.equal(target.location.lng, MAIN_45_B.center[0]);
  assert.equal(target.location.address, MAIN_45_B.place_name);
  assert.equal(second.status, 'priced');
  assert.equal(second.approximate, false);
});

test('scheduled timing is used only when a free slot starts at that exact time', async () => {
  const ok = harness();
  const priced = await ok.go(SCHEDULED);
  same(ok.state.slotDates, ['2026-07-02']);
  same(ok.state.steps, ['reading', 'locating', 'checking_time', 'pricing']);
  assert.equal(priced.status, 'priced');
  assert.equal(ok.state.priceCalls[0].target.bookingType, 'scheduled');
  assert.equal(ok.state.priceCalls[0].target.scheduledAt, '2026-07-02T09:00:00.000Z');
  assert.equal(priced.bookingType, 'scheduled');
  assert.equal(priced.scheduledAt, '2026-07-02T09:00:00.000Z');

  const noSlot = harness({ slots: [{ ...SLOT_10, timeStart: '12:00' }] });
  const missing = await noSlot.go(SCHEDULED);
  assert.equal(missing.status, 'needs_input');
  same(missing.missing.map((item) => item.code), ['timing']);
  assert.equal(missing.missing[0].message, 'No free slot starts at 10:00 on Thu 2 Jul. Pick one under Booking time, then press again.');
  assert.ok(!noSlot.log.includes('priceDraft'));
  assert.equal(noSlot.state.draft.bookingType, 'emergency');
  assert.match(noSlot.state.draft.note, /Requested time: tomorrow 10am \(pick a slot\)/);

  const failed = harness({ slots: new Error('Network down') });
  const outcome = await failed.go(SCHEDULED);
  assert.equal(outcome.status, 'needs_input');
  assert.equal(outcome.missing[0].message, 'Could not check appointment times: Network down');
  assert.ok(!failed.log.includes('priceDraft'));
});

test('re-press: identical text on an unchanged priced draft is a no-op; a changed quantity re-prices the same row', async () => {
  const h = harness({ prices: [{ ok: true, quote: Q, quickBookingId: 'quick' }, { ok: true, quote: { ...Q, total: 240 }, quickBookingId: 'quick' }] });
  const first = await h.go(EXAMPLE);
  const previous = { text: parser.normalizeQuickEntryText(EXAMPLE), fingerprint: first.fingerprint, quote: first.quote };

  const again = await h.go(`  ${EXAMPLE}  `, { previous });
  assert.equal(again.status, 'priced');
  assert.equal(again.reused, true);
  assert.equal(again.quote, Q);
  same(h.log, ['search', 'applyPatch', 'priceDraft']);

  const changed = await h.go(EXAMPLE.replace('2x', '4x'), { previous });
  assert.equal(changed.status, 'priced');
  assert.equal(changed.reused, false);
  // The confirmed postcode centre is kept (no new search) and the same quick booking is re-priced.
  same(h.log, ['search', 'applyPatch', 'priceDraft', 'applyPatch', 'priceDraft']);
  assert.equal(h.state.priceCalls[1].target.quickBookingId, 'quick');
  same(h.state.priceCalls[1].target.tyreLines.map((line) => [line.size, line.quantity]), [['205/55/R16', 4]]);
  same(changed.tyreSummary, ['4 × 205/55R16']);
});

test('price failures: expired retries once as a new row, manual quote and stale do not retry', async () => {
  const expired = harness({
    draft: { quickBookingId: 'gone' },
    prices: [
      { ok: false, code: 'expired', error: 'This quick booking session expired. Tap Get Price again to start a new one.' },
      { ok: true, quote: Q, quickBookingId: 'fresh' },
    ],
  });
  const retried = await expired.go(EXAMPLE);
  assert.equal(retried.status, 'priced');
  assert.equal(expired.state.priceCalls.length, 2);
  assert.equal(expired.state.priceCalls[0].target.quickBookingId, 'gone');
  assert.equal(expired.state.priceCalls[1].target.quickBookingId, null);
  assert.equal(expired.state.priceCalls[1].target.savedQuoteId, null);

  const manual = harness({ prices: [{ ok: false, code: 'manual_quote', error: 'This job needs a manual quote.' }] });
  same(plain(await manual.go(EXAMPLE)).code, 'manual_quote');
  const manualOutcome = await harness({ prices: [{ ok: false, code: 'manual_quote', error: 'Too far.' }] }).go(EXAMPLE);
  assert.equal(manualOutcome.status, 'price_failed');
  assert.equal(manualOutcome.error, 'Too far.');
  assert.equal(manual.state.priceCalls.length, 1);

  const stale = harness({ prices: [{ ok: false, code: 'stale', error: 'The draft or account changed while pricing. Press Get price & ETA again.' }] });
  same(plain(await stale.go(EXAMPLE)), { status: 'stale', message: 'The draft or account changed while pricing. Press Get price & ETA again.' });
  assert.equal(stale.state.priceCalls.length, 1);
});

test('read errors: nothing recognised, too long, and a thrown dependency never escape as exceptions', async () => {
  const empty = harness();
  same(plain(await empty.go('   ')), {
    status: 'error', message: 'Nothing recognised. Try: John Smith 07700 900123, 2x 205/55R16, G51 2AB, puncture, asap',
  });
  same(empty.log, []);
  same(plain(await harness().go('a'.repeat(2001))), { status: 'error', message: 'Quick entry must be 2,000 characters or fewer.' });

  const broken = harness();
  broken.deps.applyPatch = () => { throw new Error('Draft storage failed'); };
  same(plain(await broken.go(EXAMPLE)), { status: 'error', message: 'Draft storage failed' });
});

test('timing messages for unclear and out-of-range times', async () => {
  const noSlots = { loadSlots: async () => { throw new Error('must not load'); } };
  same(plain(await run.resolveQuickEntryTiming({ kind: 'unclear', raw: 'tomorrow morning', reason: 'vague' }, noSlots)), {
    kind: 'needs_slot', raw: 'tomorrow morning',
    message: 'Timing is unclear (“tomorrow morning”). Pick a slot under Booking time, then press Get price & ETA again.',
  });
  same(plain(await run.resolveQuickEntryTiming({ kind: 'unclear', raw: '20/07 10:00', reason: 'out_of_range' }, noSlots)), {
    kind: 'needs_slot', raw: '20/07 10:00', message: 'That time is in the past or more than 14 days ahead. Pick a slot under Booking time.',
  });
  same(plain(await run.resolveQuickEntryTiming({ kind: 'asap', raw: 'asap' }, noSlots)), { kind: 'asap' });
  same(plain(await run.resolveQuickEntryTiming({ kind: 'none' }, noSlots)), { kind: 'none' });
  const scheduled = await run.resolveQuickEntryTiming(
    { kind: 'scheduled', date: '2026-07-02', time: '10:00', iso: '2026-07-02T09:00:00.000Z', raw: 'tomorrow 10am' },
    { loadSlots: async () => [SLOT_10] },
  );
  assert.equal(scheduled.kind, 'scheduled');
  assert.equal(scheduled.iso, '2026-07-02T09:00:00.000Z');
  assert.match(scheduled.label, /\(UK time\)$/);
});

test('safety: deps limited to the 9 declared capabilities complete the whole happy path', async () => {
  const h = harness();
  const allowed = new Set(['getDraft', 'isCurrent', 'getBusyReason', 'search', 'loadSlots', 'applyPatch', 'priceDraft', 'onStep', 'now']);
  const touched = new Set();
  const guarded = new Proxy(h.deps, {
    get(target, key) {
      if (!allowed.has(key)) throw new Error(`Quick entry touched a forbidden capability: ${String(key)}`);
      touched.add(key);
      return target[key];
    },
    has(_target, key) { throw new Error(`Quick entry probed a capability: ${String(key)}`); },
    ownKeys() { throw new Error('Quick entry enumerated its capabilities'); },
  });
  const outcome = await run.runQuickEntry(EXAMPLE, {}, guarded);
  assert.equal(outcome.status, 'priced');
  same(h.log, ['search', 'applyPatch', 'priceDraft']);
  for (const key of touched) assert.ok(allowed.has(key));

  const scheduled = harness();
  const guardedScheduled = new Proxy(scheduled.deps, {
    get(target, key) {
      if (!allowed.has(key)) throw new Error(`Quick entry touched a forbidden capability: ${String(key)}`);
      return target[key];
    },
  });
  assert.equal((await run.runQuickEntry(SCHEDULED, {}, guardedScheduled)).status, 'priced');

  // The source itself names no save, send, dispatch or payment action.
  for (const file of ['quick-entry-run.ts', 'quick-entry-draft.ts']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', file), 'utf8');
    assert.doesNotMatch(source, /saveQuote|confirmQuote|sendQuote|requestLink|finalize|retryPaymentLink|\bdispatch\.|\bfetch\(|api\./, file);
  }
});

test('after the admin picks a slot, pressing again with the same unclear text prices it (no dead loop)', async () => {
  const text = 'John Smith 07700 900123, 2x 205/55R16, G51 2AB, tomorrow morning';
  const h = harness();
  const first = await h.go(text);
  assert.equal(first.status, 'needs_input');
  same(first.missing.map((item) => item.code), ['timing']);
  // The admin picks tomorrow 10:00 under Booking time.
  h.state.draft = { ...h.state.draft, bookingType: 'scheduled', scheduledAt: '2026-07-02T09:00:00.000Z', updatedAt: h.state.draft.updatedAt + 1 };
  const second = await h.go(text);
  assert.equal(second.status, 'priced');
  assert.equal(h.state.priceCalls[0].target.scheduledAt, '2026-07-02T09:00:00.000Z');

  // A slot on another day than the one the text names does not count.
  const dated = harness({ slots: [{ ...SLOT_10, timeStart: '12:00' }], draft: { bookingType: 'scheduled', scheduledAt: '2026-07-03T09:00:00.000Z' } });
  const wrongDay = await dated.go(SCHEDULED);
  assert.equal(wrongDay.status, 'needs_input');
  same(wrongDay.missing.map((item) => item.code), ['timing']);
});

test('an incomplete postcode never prices at the old coordinates', async () => {
  const h = harness();
  const outcome = await h.go('Sam, 2x 205/55R16, G51, asap');
  assert.equal(outcome.status, 'needs_input');
  same(outcome.missing.map((item) => item.code), ['address']);
  assert.ok(!h.log.includes('priceDraft'));
});

test('a picked address survives a later run with edited text', async () => {
  const text = 'John Smith 07700 900123, 2x 205/55R16, 45 Main Street Glasgow, asap';
  const priced = { ok: true, quote: Q, quickBookingId: 'quick' };
  const h = harness({ prices: [priced, { ...priced, quote: { ...Q } }] });
  const first = await h.go(text);
  assert.equal(first.status, 'needs_location');
  await h.go(text, { chosen: { feature: MAIN_45, approximate: false } });
  assert.equal(h.state.draft.location.address, MAIN_45.place_name);
  const lastPick = { key: location.quickEntryLocationKey(parser.parseQuickEntry(text, NOW)), chosen: { feature: MAIN_45, approximate: false } };
  const searches = h.state.searches.length;
  const edited = await h.go(text.replace('2x', '4x'), { lastPick });
  assert.equal(edited.status, 'priced');
  assert.equal(h.state.searches.length, searches);
  assert.equal(h.state.draft.location.address, MAIN_45.place_name);
  assert.equal(h.state.draft.location.status, 'received');
});
