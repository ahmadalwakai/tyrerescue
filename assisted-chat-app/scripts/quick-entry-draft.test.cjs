const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Quick entry draft rules: locks, caller conflict, the single combined local
// patch, the pricing fingerprint and the result state. Pure, no network.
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
const confirm = loadTs('lib/location-confirm.ts');
const quickDraft = loadTs('lib/quick-entry-draft.ts', {
  './assisted-chat-workflow': workflow,
  './booking-schedule': schedule,
  './location-confirm': confirm,
  './call-booking-draft': callDraft,
  './money': money,
});

// A Wednesday in BST: 10:00 London.
const NOW = new Date('2026-07-01T09:00:00Z');
const TOMORROW_10 = '2026-07-02T09:00:00.000Z';
const plain = (value) => JSON.parse(JSON.stringify(value));
// vm objects have another realm's prototypes, so compare plain copies.
const same = (actual, expected, message) => assert.deepEqual(plain(actual), expected, message);

function draft(extra = {}) {
  return {
    incomingCallSource: null,
    bookingType: 'emergency', scheduledAt: null, bookingTimingNeedsReview: false,
    customer: { phone: '', name: '', email: '' },
    location: { method: 'address', address: '', lat: null, lng: null, postcode: null, link: null, whatsappLink: null, status: 'idle' },
    serviceType: 'assess', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1' })], vehicle: null,
    tyreConfirmedFromSidewall: false, lockingNut: { answer: 'unknown', chargeGbp: null },
    quickBookingId: null, virtualLandlineInteractionId: null, savedQuoteId: null, savedQuoteRef: null,
    note: '', quote: null, priceNeedsRefresh: false, manualPriceGbp: null, paymentChoice: null, paymentLink: null,
    externalPayment: null, manualPaymentRecorded: null,
    dispatchedRefNumber: null, dispatchedBookingId: null, customerEmailMode: 'walk_in_customer', updatedAt: 1,
    ...extra,
  };
}

function parse(extra = {}) {
  return {
    name: null, nameSource: null, phone: null, email: null,
    tyres: [], alternativeSizes: [], rejectedSizes: [], unreadableSize: null, loadSpeed: null,
    postcode: null, outwardPostcode: null, streetText: null, townText: null,
    serviceType: null, problem: null, mentionsLockingNut: false,
    timing: { kind: 'none' }, registration: null, leftover: [], warnings: [],
    ...extra,
  };
}

const tyre = (size, quantity, extra = {}) => ({ size, quantity, quantityExplicit: true, uncertain: false, raw: size, ...extra });
const CENTER = [-4.2551, 55.8611];
const CONFIRMED = { kind: 'confirmed', address: 'G51 2AB, Glasgow (postcode centre, house number not confirmed)', center: CENTER, postcode: 'G51 2AB', approximate: true };
const NONE = { kind: 'none' };
const ASAP = { kind: 'asap' };
const opts = (extra = {}) => ({ confirmSize: false, now: NOW, ...extra });
const build = (d, p, location = { kind: 'keep' }, timing = NONE, o = opts()) => quickDraft.buildQuickEntryDraftPatch(d, p, location, timing, o);
const codes = (missing) => missing.map((item) => item.code);

test('locks: a quick booking id alone is allowed; anything saved, paid, linked, dispatched or under review blocks', () => {
  assert.equal(quickDraft.getQuickEntryBlockedReason(draft({ quickBookingId: 'q' })), null);
  assert.equal(quickDraft.getQuickEntryBlockedReason(draft()), null);
  const locked = 'This draft has a saved quote or booking. Start a new draft for a new quick entry.';
  for (const extra of [
    { savedQuoteId: 'sq' }, { savedQuoteRef: 'Q-1' },
    { paymentLink: { kind: 'full', paymentUrl: 'https://pay', amountPence: 100, remainingBalancePence: null, bookingId: 'b', refNumber: 'R', createdAtIso: 'x' } },
    { dispatchedBookingId: 'b' }, { dispatchedRefNumber: 'TR-1' }, { externalPayment: 'full' }, { manualPaymentRecorded: 'deposit' },
  ]) {
    assert.equal(quickDraft.getQuickEntryBlockedReason(draft(extra)), locked, JSON.stringify(extra));
    assert.throws(() => build(draft(extra), parse({ name: 'A' })), { message: locked });
  }
  assert.equal(
    quickDraft.getQuickEntryBlockedReason(draft({ bookingTimingNeedsReview: true })),
    'Open Bookings to review this booking’s appointment before changing its price.',
  );
});

test('caller conflict fires only for a different phone on an already priced draft', () => {
  const priced = draft({ quickBookingId: 'q', customer: { name: 'A', phone: '+447700900123', email: '' } });
  assert.equal(
    quickDraft.getQuickEntryCallerConflict(priced, parse({ phone: '07700900999' })),
    'This draft is already priced for another caller (…0123). Start a new draft for this caller.',
  );
  assert.equal(quickDraft.getQuickEntryCallerConflict(priced, parse({ phone: '07700900123' })), null);
  assert.equal(quickDraft.getQuickEntryCallerConflict(priced, parse({ phone: null })), null);
  assert.equal(quickDraft.getQuickEntryCallerConflict({ ...priced, quickBookingId: null }, parse({ phone: '07700900999' })), null);
  assert.equal(quickDraft.getQuickEntryCallerConflict({ ...priced, customer: { ...priced.customer, phone: '  ' } }, parse({ phone: '07700900999' })), null);
});

test('the combined patch applies the location, typed tyres and service and clears old pricing state, idempotently', () => {
  const before = draft({
    note: 'Existing note',
    quote: { total: 200, subtotal: 166.67, vatAmount: 33.33, lineItems: [], distanceKm: null },
    manualPriceGbp: 180,
    paymentChoice: 'cash',
    tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '195/65/R15', quantity: 1, brand: 'Old brand', price: 90 })],
    tyreConfirmedFromSidewall: false,
  });
  const p = parse({ name: 'John Smith', phone: '07700900123', tyres: [tyre('205/55/R16', 2)], postcode: 'G51 2AB', serviceType: 'fit', problem: 'puncture', timing: { kind: 'asap', raw: 'asap' } });
  const { patch, next, missing, pricingChanged } = build(before, p, CONFIRMED, ASAP);

  assert.equal(pricingChanged, true);
  same(missing, []);
  assert.equal(patch.location.status, 'received');
  assert.equal(patch.location.lat, CENTER[1]);
  assert.equal(patch.location.lng, CENTER[0]);
  assert.equal(patch.location.address, CONFIRMED.address);
  assert.equal(patch.location.postcode, 'G51 2AB');
  assert.equal(patch.tyreLines.length, 1);
  same(
    (({ id, size, quantity, brand, price }) => ({ id, size, quantity, brand, price }))(patch.tyreLines[0]),
    { id: 'tyre-1', size: '205/55/R16', quantity: 2, brand: null, price: null },
  );
  assert.equal(patch.tyreConfirmedFromSidewall, true);
  assert.equal(patch.serviceType, 'fit');
  assert.equal(patch.quote, null);
  assert.equal(patch.priceNeedsRefresh, true);
  assert.equal(patch.manualPriceGbp, null);
  assert.equal(patch.paymentChoice, null);
  same(plain(patch.customer), { phone: '07700900123', name: 'John Smith', email: '' });
  assert.equal(patch.note, 'Existing note\nProblem: puncture');
  for (const key of ['savedQuoteId', 'savedQuoteRef', 'paymentLink', 'dispatchedBookingId', 'dispatchedRefNumber', 'customerEmailMode', 'vehicle', 'lockingNut']) {
    assert.ok(!(key in patch) || patch[key] === null, key);
  }
  assert.ok(!('vehicle' in patch) && !('lockingNut' in patch) && !('customerEmailMode' in patch));
  assert.equal(next.location.lat, CENTER[1]);

  const again = build(next, p, CONFIRMED, ASAP);
  same(plain(again.patch), {});
  assert.equal(again.pricingChanged, false);
  assert.equal(again.next.note, 'Existing note\nProblem: puncture');
});

test('note lines are added once, in order, and the locking nut line is skipped for a locking nut job', () => {
  const p = parse({
    tyres: [tyre('225/45/R17', 2)], serviceType: 'fit', problem: 'puncture', registration: 'AB12 CDE', loadSpeed: '91W',
    leftover: ['blue golf', 'gate code 12'], mentionsLockingNut: true,
  });
  const { patch } = build(draft({ note: 'Problem: puncture' }), p);
  assert.equal(
    patch.note,
    'Problem: puncture\nReg: AB12 CDE\nLoad/speed: 91W\nExtra: blue golf; gate code 12\nLocking wheel nut mentioned – check the key is available.',
  );
  const nut = build(draft(), parse({ serviceType: 'locking_nut', problem: 'locking nut', mentionsLockingNut: true }));
  assert.equal(nut.patch.note, 'Problem: locking nut');
  assert.equal(nut.patch.serviceType, 'locking_nut');
});

test('an uncertain size needs a tap; confirmSize confirms it; already confirmed identical lines stay confirmed', () => {
  const p = parse({ tyres: [tyre('205/55/R16', 1, { uncertain: true, quantityExplicit: false })], serviceType: 'fit' });
  const unsure = build(draft(), p, CONFIRMED);
  assert.equal(unsure.patch.tyreConfirmedFromSidewall, undefined); // false already in the draft, so no key
  assert.equal(unsure.next.tyreConfirmedFromSidewall, false);
  same(codes(unsure.missing), ['size_unsure']);
  assert.match(unsure.missing[0].message, /Size is correct/);

  const tapped = build(unsure.next, p, CONFIRMED, NONE, opts({ confirmSize: true }));
  assert.equal(tapped.patch.tyreConfirmedFromSidewall, true);
  same(tapped.missing, []);

  // A later re-run of the same unsure text (e.g. after picking an address) keeps the confirmation.
  const rerun = build(tapped.next, p, CONFIRMED);
  assert.equal(rerun.next.tyreConfirmedFromSidewall, true);
  same(rerun.missing, []);

  // No typed tyres: the tap confirms valid existing lines only.
  const existing = draft({ serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16', quantity: 2 })] });
  assert.equal(build(existing, parse({ name: 'A' }), CONFIRMED, NONE, opts({ confirmSize: true })).patch.tyreConfirmedFromSidewall, true);
  assert.equal(build(draft({ serviceType: 'fit' }), parse({ name: 'A' }), CONFIRMED, NONE, opts({ confirmSize: true })).patch.tyreConfirmedFromSidewall, undefined);
});

test('too many tyres or sizes leave the tyre lines untouched and report why', () => {
  const before = draft({ serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16', quantity: 2 })], tyreConfirmedFromSidewall: true });
  const many = build(before, parse({ tyres: [tyre('205/55/R16', 12)], serviceType: 'fit' }), CONFIRMED);
  assert.ok(!('tyreLines' in many.patch));
  same(codes(many.missing), ['too_many_tyres']);
  assert.equal(many.missing[0].message, 'The pricing engine accepts at most 10 tyres per booking. Check the quantity.');

  const sizes = ['205/55/R16', '215/55/R16', '225/45/R17', '235/45/R18', '195/65/R15'].map((size) => tyre(size, 1));
  const tooMany = build(before, parse({ tyres: sizes, serviceType: 'fit' }), CONFIRMED);
  assert.ok(!('tyreLines' in tooMany.patch));
  same(codes(tooMany.missing), ['too_many_sizes']);
});

test('alternatives or a ruled-out size never price the size already in the draft', () => {
  const before = draft({ serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16', quantity: 2 })], tyreConfirmedFromSidewall: true });
  const located = { ...before, location: { ...before.location, lat: 55.8, lng: -4.2, address: 'x', status: 'received' } };
  const alternatives = build(located, parse({ alternativeSizes: ['205/55/R16', '215/55/R16'], serviceType: 'fit' }));
  same(codes(alternatives.missing), ['tyre_size']);
  assert.equal(alternatives.missing[0].message, 'Two possible sizes (205/55R16 or 215/55R16). Keep the right one and press again.');
  const ruledOut = build(located, parse({ rejectedSizes: ['205/55/R16'] }));
  same(codes(ruledOut.missing), ['tyre_size']);
  same(build(located, parse({ rejectedSizes: ['225/45/R17'] })).missing, []);
});

test('location: choose writes an unconfirmed address, keep writes nothing, and a missing address is reported', () => {
  const located = draft({ location: { method: 'address', address: 'Old place', lat: 55.9, lng: -4.2, postcode: 'G1 1AA', link: null, whatsappLink: null, status: 'received' }, quote: { total: 50 } });
  const choose = { kind: 'choose', query: '45 Main Street, Glasgow', candidates: [], postcodeFeature: null, message: 'Pick the customer’s address.' };
  const chosen = build(located, parse({ streetText: '45 Main Street', townText: 'Glasgow' }), choose);
  same(plain(chosen.patch.location), {
    method: 'address', address: '45 Main Street, Glasgow', lat: null, lng: null, postcode: null, link: null, whatsappLink: null, status: 'idle',
  });
  assert.equal(chosen.patch.quote, null);
  assert.equal(chosen.patch.priceNeedsRefresh, true);
  assert.ok(codes(chosen.missing).includes('address'));

  const kept = build(located, parse({ name: 'Ali' }), { kind: 'keep' });
  assert.ok(!('location' in kept.patch));
  assert.equal(kept.pricingChanged, false);

  const incomplete = build(draft(), parse({ outwardPostcode: 'G51' }), { kind: 'missing' });
  same(incomplete.missing.find((item) => item.code === 'address'), {
    code: 'address', message: 'The postcode looks incomplete (G51). Add the full postcode.',
  });
  assert.equal(build(draft(), parse({ name: 'A' }), { kind: 'missing' }).missing.find((item) => item.code === 'address').message,
    'Add the postcode or street address to get a price.');
});

test('timing: unclear goes to the note, scheduled and asap switch the booking type', () => {
  const needsSlot = { kind: 'needs_slot', raw: 'tomorrow morning', message: 'Timing is unclear (“tomorrow morning”). Pick a slot under Booking time, then press Get price & ETA again.' };
  const unclear = build(draft(), parse({ timing: { kind: 'unclear', raw: 'tomorrow morning', reason: 'vague' } }), CONFIRMED, needsSlot);
  assert.equal(unclear.patch.note, 'Requested time: tomorrow morning (pick a slot)');
  assert.ok(!('bookingType' in unclear.patch));
  same(unclear.missing.find((item) => item.code === 'timing'), { code: 'timing', message: needsSlot.message });

  const scheduled = build(draft(), parse({ name: 'A' }), CONFIRMED, { kind: 'scheduled', iso: TOMORROW_10, label: 'Thu' });
  assert.equal(scheduled.patch.bookingType, 'scheduled');
  assert.equal(scheduled.patch.scheduledAt, TOMORROW_10);
  assert.ok(!codes(scheduled.missing).includes('schedule'));

  const asap = build(draft({ bookingType: 'scheduled', scheduledAt: TOMORROW_10, quote: { total: 9 } }), parse({ name: 'A' }), CONFIRMED, ASAP);
  assert.equal(asap.patch.bookingType, 'emergency');
  assert.equal(asap.patch.scheduledAt, null);
  assert.equal(asap.patch.quote, null);

  const past = build(draft({ bookingType: 'scheduled', scheduledAt: '2026-06-30T09:00:00.000Z' }), parse({ name: 'A' }), CONFIRMED);
  assert.equal(past.missing.find((item) => item.code === 'schedule').message, 'This appointment has passed. Choose another available time.');
});

test('absent fields keep their draft values; a service-only job records the typed size in the note only', () => {
  const before = draft({ customer: { name: 'Old', phone: '+447700900123', email: 'old@example.com' } });
  const kept = build(before, parse({ name: 'New Name' }));
  same(plain(kept.patch.customer), { name: 'New Name', phone: '+447700900123', email: 'old@example.com' });

  const assess = build(draft(), parse({ tyres: [tyre('205/55/R16', 1)], serviceType: 'assess' }), CONFIRMED);
  assert.equal(assess.patch.note, 'Reported tyre size: 205/55/R16 (confirm before tyre work).');
  assert.ok(!('tyreLines' in assess.patch));
  assert.ok(!('tyreConfirmedFromSidewall' in assess.patch));
  same(assess.missing, []);

  const nut = build(draft({ serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16' })], tyreConfirmedFromSidewall: true, lockingNut: { answer: 'no', chargeGbp: null } }), parse({ name: 'A' }), CONFIRMED);
  same(codes(nut.missing), ['locking_nut_charge']);
});

test('result state is current only for the same quote object, no refresh flag and an unchanged fingerprint', () => {
  const quote = { total: 128.4 };
  const priced = draft({
    serviceType: 'fit', quote, tyreConfirmedFromSidewall: true,
    tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55R16', quantity: 2 })],
    location: { method: 'address', address: 'x', lat: 55.8, lng: -4.2, postcode: null, link: null, whatsappLink: null, status: 'received' },
  });
  const result = { quote, fingerprint: quickDraft.pricingFingerprint(priced) };
  assert.equal(quickDraft.getQuickEntryResultState(priced, result), 'current');
  assert.equal(quickDraft.getQuickEntryResultState(priced, null), null);
  assert.equal(quickDraft.getQuickEntryResultState({ ...priced, quote: { ...quote } }, result), 'stale');
  assert.equal(quickDraft.getQuickEntryResultState({ ...priced, priceNeedsRefresh: true }, result), 'stale');
  assert.equal(quickDraft.getQuickEntryResultState({ ...priced, tyreLines: [{ ...priced.tyreLines[0], quantity: 4 }] }, result), 'stale');
  // The fingerprint normalises the size spelling.
  assert.equal(
    quickDraft.pricingFingerprint({ ...priced, tyreLines: [{ ...priced.tyreLines[0], size: '205/55/R16' }] }),
    result.fingerprint,
  );
});

test('timing: a slot the admin already picked satisfies an unclear or unmatched time', () => {
  const needsSlot = { kind: 'needs_slot', raw: 'tomorrow morning', message: 'Timing is unclear (“tomorrow morning”). Pick a slot under Booking time, then press Get price & ETA again.' };
  const timed = parse({ serviceType: 'fit', tyres: [tyre('205/55/R16', 1)], timing: { kind: 'unclear', raw: 'tomorrow morning', reason: 'vague' } });
  // No slot yet: blocked with the timing message.
  assert.ok(codes(build(draft(), timed, CONFIRMED, needsSlot).missing).includes('timing'));
  // A valid slot picked under Booking time: not blocked, the request stays in the note.
  const picked = draft({ bookingType: 'scheduled', scheduledAt: '2026-07-02T09:00:00.000Z' });
  const result = build(picked, timed, CONFIRMED, needsSlot);
  same(codes(result.missing), []);
  assert.equal(result.next.scheduledAt, '2026-07-02T09:00:00.000Z');
  assert.equal(result.patch.note, 'Requested time: tomorrow morning (pick a slot)');
  // A named day must match the picked slot's day.
  const dated = { ...needsSlot, message: 'No free slot starts at 09:00 on Fri 3 Jul. Pick one under Booking time, then press again.', date: '2026-07-03' };
  assert.ok(codes(build(picked, timed, CONFIRMED, dated).missing).includes('timing'));
  same(codes(build(picked, timed, CONFIRMED, { ...dated, date: '2026-07-02' }).missing), []);
  // A slot in the past never counts.
  const past = draft({ bookingType: 'scheduled', scheduledAt: '2026-06-30T09:00:00.000Z' });
  assert.ok(codes(build(past, timed, CONFIRMED, needsSlot).missing).includes('timing'));
});

test('an unreadable typed size never prices the size already in the draft', () => {
  const priced = draft({ serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16', quantity: 1 })], tyreConfirmedFromSidewall: true });
  const result = build(priced, parse({ unreadableSize: '225/45' }), CONFIRMED);
  same(result.missing.find((item) => item.code === 'tyre_size'), { code: 'tyre_size', message: 'The tyre size could not be read (225/45). Fix it and press again.' });
});

test('an incomplete postcode the location step could not use blocks pricing at the old coordinates', () => {
  const located = draft({
    serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16', quantity: 1 })], tyreConfirmedFromSidewall: true,
    location: { method: 'address', address: 'Old place, G1 1AA', lat: 55.9, lng: -4.2, postcode: 'G1 1AA', link: null, whatsappLink: null, status: 'received' },
  });
  const result = build(located, parse({ outwardPostcode: 'G51' }), { kind: 'missing' });
  same(result.missing.find((item) => item.code === 'address'), { code: 'address', message: 'The postcode looks incomplete (G51). Add the full postcode.' });
  same(codes(build(located, parse({ outwardPostcode: 'G1' }), { kind: 'keep' }).missing), []);
});
