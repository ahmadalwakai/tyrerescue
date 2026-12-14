const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Quick entry field checklist: which booking fields the text gives, which the
// draft keeps, and which are still missing (yellow). Pure, no network.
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
const optionalFields = loadTs('lib/optional-customer-fields.ts', { './money': loadTs('lib/money.ts', {}, { Intl }) });
const fields = loadTs('lib/quick-entry-fields.ts', { './assisted-chat-workflow': workflow, './booking-schedule': schedule, './geo': geo, './optional-customer-fields': optionalFields });
function loadParser() {
  const callDraft = loadTs('lib/call-booking-draft.ts', { './assisted-chat-workflow': workflow });
  return loadTs('lib/quick-entry-parser.ts', {
    './booking-schedule': schedule, './money': loadTs('lib/money.ts'), './call-booking-draft': callDraft, './mapbox': loadTs('lib/mapbox.ts'),
  });
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const CENTER = [-4.2551, 55.8611];

function draft(extra = {}) {
  return {
    incomingCallSource: null,
    bookingType: 'emergency', scheduledAt: null, bookingTimingNeedsReview: false,
    customer: { phone: '', name: '', email: '' },
    location: { method: 'address', address: '', lat: null, lng: null, postcode: null, link: null, whatsappLink: null, status: 'idle' },
    serviceType: 'fit', tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1' })], vehicle: null,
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
const LOCATED = { location: { method: 'address', address: '45 Main Street, Glasgow G40 1QB', lat: CENTER[1], lng: CENTER[0], postcode: 'G40 1QB', link: null, whatsappLink: null, status: 'received' } };
const TYRED = { tyreLines: [workflow.createBookingTyreLine({ id: 'tyre-1', size: '205/55/R16', quantity: 2 })], tyreConfirmedFromSidewall: true };
const located = (extra = {}) => draft({ ...LOCATED, ...extra });
const tyred = (extra = {}) => draft({ ...TYRED, ...extra });
const full = (extra = {}) => draft({ ...LOCATED, ...TYRED, ...extra });
const rows = (input) => plain(fields.getQuickEntryFieldStatuses({ outcome: null, ...input }));
const byKey = (list) => Object.fromEntries(list.map((item) => [item.key, item]));
const statuses = (list) => Object.fromEntries(list.map((item) => [item.key, item.status]));
const sorted = (set) => Array.from(set).sort();

test('live: the owner example in any order is all found, in a fixed row order', () => {
  const list = rows({
    parse: parse({ name: 'John Smith', nameSource: 'before_phone', phone: '07700900123', tyres: [tyre('205/55/R16', 2)], postcode: 'G51 2AB', serviceType: 'fit', problem: 'puncture', timing: { kind: 'asap', raw: 'asap' } }),
    draft: draft(),
  });
  assert.deepEqual(list.map((item) => item.key), ['name', 'phone', 'tyres', 'location', 'timing']);
  assert.deepEqual(statuses(list), { name: 'found', phone: 'found', tyres: 'found', location: 'found', timing: 'found' });
  const map = byKey(list);
  assert.equal(map.tyres.value, '2 × 205/55R16 · Replacement tyre');
  assert.equal(map.location.value, 'G51 2AB');
  assert.equal(map.location.hint, 'will look up');
  assert.equal(map.timing.value, 'ASAP (emergency)');
});

test('live: an absent postcode is missing (yellow); name and phone are optional (grey); timing defaults to ASAP', () => {
  const map = byKey(rows({ parse: parse({ tyres: [tyre('205/55/R16', 2)], serviceType: 'fit' }), draft: draft() }));
  assert.equal(map.location.status, 'missing');
  assert.equal(map.location.value, 'Missing');
  assert.equal(map.location.hint, null, 'location: no hint while typing');
  for (const key of ['name', 'phone']) {
    assert.equal(map[key].status, 'default', key);
    assert.equal(map[key].value, 'Optional', key);
    assert.equal(map[key].hint, null, key);
  }
  assert.equal(map.timing.status, 'default');
  assert.equal(map.timing.value, 'ASAP (default)');
  assert.equal(map.email, undefined);
});

test('live: values already in the draft are kept, not yellow', () => {
  const d = full({ customer: { name: 'Jane Doe', phone: '07700900123', email: '' } });
  const map = byKey(rows({ parse: parse({ timing: { kind: 'asap', raw: 'asap' } }), draft: d }));
  assert.deepEqual(statuses(Object.values(map)), { name: 'kept', phone: 'kept', tyres: 'kept', location: 'kept', timing: 'found' });
  assert.equal(map.name.value, 'Jane Doe');
  assert.equal(map.tyres.value, '2 × 205/55R16 · Replacement tyre');
  assert.equal(map.location.value, '45 Main Street, Glasgow G40 1QB');
});

test('tyres are not required for service-only jobs', () => {
  assert.equal(byKey(rows({ parse: parse({ serviceType: 'locking_nut' }), draft: draft() })).tyres.status, 'found');
  assert.equal(byKey(rows({ parse: parse({ serviceType: 'assess', problem: 'puncture' }), draft: draft() })).tyres.hint, 'No tyre size needed');
  assert.equal(byKey(rows({ parse: parse(), draft: draft({ serviceType: 'assess' }) })).tyres.status, 'kept');
  assert.equal(byKey(rows({ parse: parse(), draft: draft() })).tyres.status, 'missing');
});

test('timing is never missing', () => {
  const timings = [
    { kind: 'none' }, { kind: 'asap', raw: 'asap' },
    { kind: 'scheduled', date: '2026-07-02', time: '10:00', iso: '2026-07-02T09:00:00.000Z', raw: 'tomorrow 10am' },
    { kind: 'unclear', raw: 'tomorrow morning', reason: 'vague' },
  ];
  for (const timing of timings) {
    for (const outcome of [null, { status: 'needs_input', parse: parse({ timing }), location: { kind: 'keep' }, missing: [{ code: 'timing', message: 'x' }] }]) {
      const map = byKey(rows({ parse: parse({ timing }), draft: draft(), outcome }));
      assert.notEqual(map.timing.status, 'missing', JSON.stringify({ timing, outcome: Boolean(outcome) }));
    }
  }
  const scheduled = draft({ bookingType: 'scheduled', scheduledAt: '2026-07-02T09:00:00.000Z' });
  assert.equal(byKey(rows({ parse: parse(), draft: scheduled })).timing.status, 'kept');
  assert.equal(byKey(rows({ parse: parse({ timing: timings[3] }), draft: draft() })).timing.status, 'warn');
});

test('email shows only when present', () => {
  const map = byKey(rows({ parse: parse({ email: 'sarah@x.co.uk' }), draft: draft() }));
  assert.equal(map.email.status, 'found');
  assert.deepEqual(rows({ parse: parse({ email: 'sarah@x.co.uk' }), draft: draft() }).map((item) => item.key), ['name', 'phone', 'email', 'tyres', 'location', 'timing']);
});

test('conflicts and unsure values are yellow with a short hint', () => {
  // Two numbers in the text but a phone in the draft: that phone is used, shown yellow to check.
  let map = byKey(rows({ parse: parse({ warnings: ['Two phone numbers found. Set the right one in Customer.'] }), draft: draft({ customer: { name: '', phone: '07700900123', email: '' } }) }));
  assert.equal(map.phone.status, 'warn');
  assert.equal(map.phone.value, '07700900123');
  assert.equal(map.phone.hint, 'Two numbers – keep one');
  map = byKey(rows({ parse: parse({ warnings: ['Two phone numbers found. Set the right one in Customer.'] }), draft: draft() }));
  assert.equal(map.phone.status, 'warn', 'optional, but two numbers are worth a check');
  assert.equal(map.phone.value, 'Optional');
  assert.equal(map.phone.hint, 'Two numbers – keep one');
  map = byKey(rows({ parse: parse({ alternativeSizes: ['205/55/R16', '215/55/R16'] }), draft: tyred() }));
  assert.equal(map.tyres.status, 'missing');
  assert.equal(map.tyres.value, '205/55R16 or 215/55R16?');
  map = byKey(rows({ parse: parse({ tyres: [tyre('205/55/R16', 1, { uncertain: true })], serviceType: 'fit' }), draft: draft() }));
  assert.equal(map.tyres.status, 'warn');
  map = byKey(rows({ parse: parse({ name: 'Paisley', nameSource: 'first_segment' }), draft: draft() }));
  assert.equal(map.name.status, 'warn');
  map = byKey(rows({ parse: parse({ outwardPostcode: 'G51' }), draft: draft() }));
  assert.equal(map.location.status, 'missing');
  assert.equal(map.location.hint, 'Postcode incomplete');
  assert.equal(byKey(rows({ parse: parse({ outwardPostcode: 'G51' }), draft: located() })).location.status, 'kept');
  // No quantity typed: 1 is priced, so the row is yellow until the admin checks it.
  map = byKey(rows({ parse: parse({ tyres: [tyre('205/55/R16', 1, { quantityExplicit: false })], serviceType: 'fit' }), draft: draft() }));
  assert.equal(map.tyres.status, 'warn');
  assert.equal(map.tyres.hint, 'Check quantity');
  map = byKey(rows({ parse: parse({ tyres: [tyre('205/55/R16', 2)], serviceType: 'fit' }), draft: draft() }));
  assert.equal(map.tyres.status, 'found');
  assert.equal(map.tyres.hint, null);
});

test('a service-only job with an unreadable size is priced without a size: Tyres is a check, not missing', () => {
  for (const [p, d] of [
    [parse({ serviceType: 'assess', unreadableSize: '205/55' }), draft()],
    [parse({ unreadableSize: '205/55' }), draft({ serviceType: 'locking_nut' })],
  ]) {
    const map = byKey(rows({ parse: p, draft: d }));
    assert.equal(map.tyres.status, 'warn');
    assert.match(map.tyres.hint, /^No tyre size needed – 205\/55 not readable$/);
  }
  // Fit job: an unreadable size still blocks pricing, so it stays missing.
  assert.equal(byKey(rows({ parse: parse({ serviceType: 'fit', unreadableSize: '205/55' }), draft: draft() })).tyres.status, 'missing');
});

test('Timing turns back from yellow once a valid slot is picked below', () => {
  const now = new Date('2026-07-01T09:00:00Z');
  const outcome = { status: 'needs_input', missing: [{ code: 'schedule', message: 'This appointment has passed. Choose another available time.' }] };
  const past = draft({ bookingType: 'scheduled', scheduledAt: '2026-06-30T09:00:00.000Z' });
  assert.equal(byKey(rows({ parse: parse(), draft: past, outcome, now })).timing.status, 'warn');
  const fixed = draft({ bookingType: 'scheduled', scheduledAt: '2026-07-02T09:00:00.000Z' });
  const timing = byKey(rows({ parse: parse(), draft: fixed, outcome, now })).timing;
  assert.equal(timing.status, 'kept');
  assert.equal(timing.hint, null);
});

test('a missing nut removal charge and an invalid scheduled slot are missing draft fields (yellow below)', () => {
  const now = new Date('2026-07-01T09:00:00Z');
  const noCharge = full({ customer: { name: 'Sam', phone: '07700900123', email: '' }, lockingNut: { answer: 'no', chargeGbp: null } });
  assert.deepEqual(sorted(fields.getDraftMissingFields(noCharge, now)), ['lockingNutCharge']);
  assert.deepEqual(plain(fields.getQuickEntryStepAttention(noCharge, fields.getDraftMissingFields(noCharge, now))), { tyre: 'Missing nut removal charge' });
  const charged = full({ customer: { name: 'Sam', phone: '07700900123', email: '' }, lockingNut: { answer: 'no', chargeGbp: 15 } });
  assert.deepEqual(sorted(fields.getDraftMissingFields(charged, now)), []);
  // Service-only jobs never ask for the charge.
  const assess = full({ customer: { name: 'Sam', phone: '07700900123', email: '' }, serviceType: 'assess', lockingNut: { answer: 'no', chargeGbp: null } });
  assert.deepEqual(sorted(fields.getDraftMissingFields(assess, now)), []);
  const pastSlot = full({ customer: { name: 'Sam', phone: '07700900123', email: '' }, bookingType: 'scheduled', scheduledAt: '2026-06-30T09:00:00.000Z' });
  assert.deepEqual(sorted(fields.getDraftMissingFields(pastSlot, now)), ['slot']);
  const goodSlot = full({ customer: { name: 'Sam', phone: '07700900123', email: '' }, bookingType: 'scheduled', scheduledAt: '2026-07-02T09:00:00.000Z' });
  assert.deepEqual(sorted(fields.getDraftMissingFields(goodSlot, now)), []);
});

test('name typed in any order: only a label or the words before the phone are sure', () => {
  for (const nameSource of ['explicit', 'before_phone']) {
    assert.equal(byKey(rows({ parse: parse({ name: 'John Smith', nameSource }), draft: draft() })).name.status, 'found', nameSource);
  }
  for (const nameSource of ['after_phone', 'after_address', 'first_segment', 'leftover_single']) {
    const map = byKey(rows({ parse: parse({ name: 'Sarah', nameSource }), draft: draft() }));
    assert.equal(map.name.status, 'warn', nameSource);
    assert.equal(map.name.value, 'Sarah');
    assert.equal(map.name.hint, 'Check the name');
  }
  const unsure = parse({ warnings: ['Could not tell which words are the name. Check the name.'] });
  let map = byKey(rows({ parse: unsure, draft: draft() }));
  assert.equal(map.name.status, 'warn', 'optional, but worth a check');
  assert.equal(map.name.value, 'Optional');
  assert.match(map.name.hint, /Could not tell the name/);
  map = byKey(rows({ parse: unsure, draft: draft({ customer: { name: 'Jim Reid', phone: '', email: '' } }) }));
  assert.equal(map.name.status, 'kept');
});

test('real parser output in random order gives the same yellow rows', () => {
  const { parseQuickEntry } = loadParser();
  const now = new Date('2026-12-05T10:00:00Z');
  const orders = [
    'John Smith 07700 900123 205/55R16 x2 G51 2AB asap',
    'G51 2AB, 2x 205/55R16, asap, John Smith 07700 900123',
    'asap 205/55R16 x2, 07700 900123 John Smith, G51 2AB',
  ];
  for (const text of orders) {
    const map = byKey(rows({ parse: plain(parseQuickEntry(text, now)), draft: draft() }));
    assert.equal(map.phone.status, 'found', text);
    assert.equal(map.tyres.status, 'found', text);
    assert.equal(map.location.status, 'found', text);
    assert.equal(map.name.value, 'John Smith', text);
  }
  // Nothing about the customer: name and phone are optional (grey), whatever the order,
  // and the size and the postcode alone are found (owner's rule).
  for (const text of ['205/55R16 G51 2AB', 'G51 2AB 205/55R16']) {
    const map = byKey(rows({ parse: plain(parseQuickEntry(text, now)), draft: draft() }));
    assert.equal(map.name.status, 'default', text);
    assert.equal(map.phone.status, 'default', text);
    assert.equal(map.tyres.status, 'warn', `${text}: no quantity typed, 1 is priced`);
    assert.equal(map.location.status, 'found', text);
  }
});

test('after a press: needs_input and needs_location items map to their rows in yellow', () => {
  const p = parse({ name: 'John Smith', nameSource: 'before_phone', postcode: 'G51 2AB' });
  let map = byKey(rows({ parse: p, draft: draft(), outcome: { status: 'needs_input', parse: p, location: { kind: 'keep' }, missing: [{ code: 'tyre_size', message: 'Add the tyre size (e.g. 205/55R16).' }] } }));
  assert.equal(map.tyres.status, 'missing');
  assert.equal(map.tyres.hint, 'Type it above or fill it below');
  assert.equal(map.phone.status, 'default', 'phone is optional, even after a press');
  assert.equal(map.phone.hint, null);
  const choose = { kind: 'choose', query: '45 Main Street, G40 1QB', candidates: [], postcodeFeature: null, message: 'Pick the customer’s address.' };
  map = byKey(rows({ parse: p, draft: draft(), outcome: { status: 'needs_location', parse: p, location: choose, missing: [] } }));
  assert.equal(map.location.status, 'warn');
  assert.equal(map.location.hint, 'Pick the address below');
  // Picked below afterwards: the row stops being yellow.
  assert.equal(byKey(rows({ parse: p, draft: located(), outcome: { status: 'needs_location', parse: p, location: choose, missing: [] } })).location.status, 'kept');
  map = byKey(rows({ parse: p, draft: draft(), outcome: { status: 'needs_location', parse: p, location: { kind: 'none', query: 'ZZ9 9ZZ', message: 'x' }, missing: [] } }));
  assert.equal(map.location.status, 'missing');
  map = byKey(rows({ parse: p, draft: located(), outcome: { status: 'needs_location', parse: p, location: { kind: 'error', message: 'Address search timed out. Try again.', retryable: true }, missing: [] } }));
  assert.equal(map.location.status, 'warn');
  assert.equal(map.location.hint, 'Lookup failed');
  const sized = parse({ tyres: [tyre('205/55/R16', 2)], serviceType: 'fit' });
  map = byKey(rows({ parse: sized, draft: draft(), outcome: { status: 'needs_input', parse: sized, location: { kind: 'keep' }, missing: [{ code: 'size_unsure', message: 'x' }] } }));
  assert.equal(map.tyres.status, 'warn');
  const tooMany = parse({ tyres: [tyre('205/55/R16', 12)], serviceType: 'fit' });
  map = byKey(rows({ parse: tooMany, draft: draft(), outcome: { status: 'needs_input', parse: tooMany, location: { kind: 'keep' }, missing: [{ code: 'too_many_tyres', message: 'x' }] } }));
  assert.equal(map.tyres.status, 'warn');
  assert.equal(map.tyres.hint, 'At most 10 tyres');
});

test('after a press: priced, locating and a replaced phone', () => {
  const p = parse({ phone: '07700900999', postcode: 'G51 2AB' });
  const priced = { status: 'priced', parse: p, location: { kind: 'confirmed' }, quote: {}, fingerprint: '', reused: false, tyreSummary: [], serviceType: 'fit', bookingType: 'emergency', scheduledAt: null, address: 'G51 2AB, Glasgow (postcode centre, house number not confirmed)', approximate: true };
  let map = byKey(rows({ parse: p, draft: located(), outcome: priced, replacedPhone: '0123' }));
  assert.equal(map.location.status, 'found');
  assert.equal(map.location.approximate, true);
  assert.equal(map.phone.value, '07700900999 (was …0123)');
  map = byKey(rows({ parse: p, draft: draft(), outcome: null, locating: true }));
  assert.equal(map.location.status, 'default');
  assert.equal(map.location.busy, true);
  assert.equal(map.location.value, 'Finding G51 2AB…');
});

test('a kept phone that would not be saved is a check (yellow), never missing', () => {
  const map = byKey(rows({ parse: parse(), draft: draft({ customer: { name: '', phone: '0770', email: '' } }) }));
  assert.equal(map.phone.status, 'warn');
  assert.equal(map.phone.value, '0770');
  assert.equal(map.phone.hint, 'Incomplete – won’t be saved');
  assert.equal(byKey(rows({ parse: parse(), draft: draft({ customer: { name: '', phone: '07700 900123', email: '' } }) })).phone.status, 'kept');
  assert.deepEqual(sorted(fields.getDraftMissingFields(full({ customer: { name: '', phone: '0770', email: '' } }))), [], 'never blocks');
});

test('accessibility labels say missing for required fields and optional for name and phone', () => {
  const map = byKey(fields.getQuickEntryFieldStatuses({ parse: parse(), draft: draft(), outcome: { status: 'needs_input', parse: parse(), location: { kind: 'missing' }, missing: [] } }));
  assert.equal(fields.getQuickEntryFieldAccessibilityLabel(map.location), 'Location: missing. Type it above or fill it below.');
  assert.equal(fields.getQuickEntryFieldAccessibilityLabel(map.phone), 'Phone: Optional.');
  assert.equal(fields.getQuickEntryFieldAccessibilityLabel(map.name), 'Name: Optional.');
  assert.equal(fields.getQuickEntryFieldAccessibilityLabel(map.timing), 'Timing: ASAP (default).');
});

test('getDraftMissingFields: required booking data in the draft', () => {
  assert.deepEqual(sorted(fields.getDraftMissingFields(draft())), ['location', 'tyre']);
  assert.deepEqual(sorted(fields.getDraftMissingFields(draft({ serviceType: 'assess' }))), ['location']);
  assert.deepEqual(sorted(fields.getDraftMissingFields(tyred({ tyreConfirmedFromSidewall: false }))), ['location', 'tyre']);
  assert.deepEqual(sorted(fields.getDraftMissingFields(full({ customer: { name: 'A', phone: '07700900123', email: '' } }))), []);
  // Owner's rule: only the tyre size and the postcode are required; no name, phone or email is still complete.
  assert.deepEqual(sorted(fields.getDraftMissingFields(full({ customer: { name: '', phone: '', email: '' } }))), []);
  assert.deepEqual(sorted(fields.getDraftMissingFields(draft({ customer: { name: '  ', phone: '07700900123', email: '' } }))), ['location', 'tyre']);
  const nanLocation = { ...draft().location, lat: Number.NaN, lng: -4.2 };
  assert.ok(fields.getDraftMissingFields(draft({ location: nanLocation })).has('location'));
  const waiting = { ...draft().location, method: 'link', link: 'https://example.invalid/l/abc' };
  assert.ok(!fields.getDraftMissingFields(draft({ location: waiting })).has('location'), 'a pending share link is waiting, not missing');
});

test('getQuickEntryStepAttention: stepper hints, null when complete', () => {
  assert.deepEqual(plain(fields.getQuickEntryStepAttention(draft())), { location: 'Missing postcode', tyre: 'Missing tyre size' });
  assert.equal(fields.getQuickEntryStepAttention(full({ customer: { name: '', phone: '', email: '' } })), null, 'no name or phone is not missing');
  assert.deepEqual(plain(fields.getQuickEntryStepAttention(full({ tyreConfirmedFromSidewall: false, customer: { name: 'A', phone: '1', email: '' } }))), { tyre: 'Confirm tyre size' });
  assert.equal(fields.getQuickEntryStepAttention(full({ customer: { name: 'A', phone: '1', email: '' } })), null);
});
