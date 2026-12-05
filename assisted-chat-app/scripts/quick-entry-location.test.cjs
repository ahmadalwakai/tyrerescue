const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Quick entry location: coordinates only ever come from a geocoder feature,
// an ambiguous list is never auto-picked and a confirmed address is never
// downgraded to a postcode centre.
function loadTs(relative, dependencies = {}, globals = {}) {
  const filename = path.join(__dirname, '..', 'src', relative);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, globals, { filename })((name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}

const geo = loadTs('lib/geo.ts');
const mapbox = loadTs('lib/mapbox.ts', {}, { process: { env: {} }, encodeURIComponent, Error });
const location = loadTs('lib/quick-entry-location.ts', { './mapbox': mapbox, './geo': geo }, { setTimeout, clearTimeout });
const confirm = loadTs('lib/location-confirm.ts');
const plain = (value) => JSON.parse(JSON.stringify(value));

const feature = (id, place_type, text, place_name, context, center = [-4.24, 55.86]) => ({ id, place_type, text, place_name, center, context });
const G2_POSTCODE = feature('postcode.1', ['postcode'], 'G2 1DU', 'G2 1DU, Glasgow, Glasgow City, Scotland, United Kingdom', undefined, [-4.2551, 55.8611]);
const G33_LOOKALIKE = feature('postcode.3', ['postcode'], 'G33 1DU', 'G33 1DU, Glasgow, Glasgow City, Scotland, United Kingdom');
const G40_POSTCODE = feature('postcode.40', ['postcode'], 'G40 1QB', 'G40 1QB, Glasgow, Glasgow City, Scotland, United Kingdom', undefined, [-4.2301, 55.8502]);
const MAIN_45 = feature('address.45', ['address'], 'Main Street', '45 Main Street, Glasgow, G40 1QB, United Kingdom', [{ id: 'postcode.9', text: 'G40 1QB' }], [-4.2299, 55.8503]);
const MAIN_45_FLAT = feature('address.45b', ['address'], 'Main Street', '45 Main Street, Rutherglen, G40 1QB, United Kingdom', [{ id: 'postcode.9', text: 'G40 1QB' }], [-4.2290, 55.8500]);
const MAIN_47 = feature('address.47', ['address'], 'Main Street', '47 Main Street, Glasgow, G40 1QB, United Kingdom', [{ id: 'postcode.9', text: 'G40 1QB' }], [-4.2295, 55.8504]);
const HIGH_10 = feature('address.10', ['address'], 'High Street', '10 High Street, Glasgow, G1 1AA, United Kingdom', [{ id: 'postcode.8', text: 'G1 1AA' }], [-4.2400, 55.8580]);
const HIGH_10_EDI = feature('address.10e', ['address'], 'High Street', '10 High Street, Edinburgh, EH1 1SR, United Kingdom', [{ id: 'postcode.7', text: 'EH1 1SR' }], [-3.1880, 55.9500]);

function fakeSearch(fixtures, impl) {
  const calls = [];
  const search = async (query, options) => {
    calls.push({ query, options: options === undefined ? undefined : plain(options) });
    if (impl) return impl(query, options);
    if (!(query in fixtures)) throw new Error(`Unexpected query: ${query}`);
    return fixtures[query];
  };
  return { search, calls };
}

const emptyDraft = () => ({
  location: { method: 'address', address: '', lat: null, lng: null, postcode: null, link: null, whatsappLink: null, status: 'idle' },
  quote: null, priceNeedsRefresh: false,
});
const confirmedDraft = () => ({
  location: { method: 'address', address: '45 Main Street, Glasgow, G40 1QB', lat: 55.8503, lng: -4.2299, postcode: 'G40 1QB', link: null, whatsappLink: null, status: 'received' },
  quote: { total: 200 }, priceNeedsRefresh: false,
});
const parse = (extra) => ({ postcode: null, streetText: null, townText: null, ...extra });

test('a postcode alone confirms the exact postcode centre, marked approximate', async () => {
  const { search, calls } = fakeSearch({ 'G2 1DU': [G2_POSTCODE] });
  const result = plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G2 1DU' }), { search, draft: emptyDraft() }));
  assert.deepEqual(result, {
    kind: 'confirmed',
    address: 'G2 1DU, Glasgow (postcode centre, house number not confirmed)',
    center: G2_POSTCODE.center,
    postcode: 'G2 1DU',
    approximate: true,
  });
  assert.equal(calls.length, 1);
});

test('a look-alike postcode is never accepted', async () => {
  const { search, calls } = fakeSearch({ 'G2 1DU': [G33_LOOKALIKE] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'G2 1DU' }), { search, draft: emptyDraft() });
  assert.equal(result.kind, 'none');
  assert.match(result.message, /G2 1DU was not found/);
  assert.equal(calls.length, 1);
});

test('street plus postcode with one same-postcode match for the house number is confirmed', async () => {
  const { search, calls } = fakeSearch({ 'G40 1QB': [G40_POSTCODE], '45 Main Street, G40 1QB': [MAIN_45, MAIN_47] });
  const result = plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '45 Main Street' }), { search, draft: emptyDraft() }));
  assert.deepEqual(result, { kind: 'confirmed', address: MAIN_45.place_name, center: MAIN_45.center, postcode: 'G40 1QB', approximate: false });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { query: 'G40 1QB', options: undefined });
  assert.deepEqual(calls[1], { query: '45 Main Street, G40 1QB', options: { addressesOnly: true, proximity: G40_POSTCODE.center } });
});

test('two same-postcode addresses matching the house number are offered, never auto-picked', async () => {
  const { search } = fakeSearch({ 'G40 1QB': [G40_POSTCODE], '45 Main Street, G40 1QB': [MAIN_45, MAIN_45_FLAT] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '45 Main Street' }), { search, draft: emptyDraft() });
  assert.equal(result.kind, 'choose');
  assert.equal(result.candidates.length, 2);
  assert.equal(result.postcodeFeature.id, 'postcode.40');
  assert.equal(result.query, '45 Main Street, G40 1QB');
  assert.equal(result.message, 'Pick the customer’s address.');
});

test('a street not found inside a known postcode offers the postcode centre', async () => {
  const { search } = fakeSearch({ 'G40 1QB': [G40_POSTCODE], '99 Nowhere Road, G40 1QB': [] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '99 Nowhere Road' }), { search, draft: emptyDraft() });
  assert.equal(result.kind, 'choose');
  assert.deepEqual(plain(result.candidates), []);
  assert.equal(result.postcodeFeature.id, 'postcode.40');
  assert.equal(result.message, 'Street not found in G40 1QB. Use the postcode centre or fix the street.');
});

test('street plus an unknown postcode with no addresses is none; the scoped search has no proximity', async () => {
  const { search, calls } = fakeSearch({ 'ZZ9 9ZZ': [], '1 Fake Road, ZZ9 9ZZ': [] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'ZZ9 9ZZ', streetText: '1 Fake Road' }), { search, draft: emptyDraft() });
  assert.equal(result.kind, 'none');
  assert.equal(result.message, 'Postcode ZZ9 9ZZ was not found. Check it and press again.');
  assert.deepEqual(calls[1].options, { addressesOnly: true });
});

test('street only: two results means choose, one matching result is confirmed', async () => {
  const two = fakeSearch({ '10 High Street': [HIGH_10, HIGH_10_EDI] });
  const chooseResult = await location.resolveQuickEntryLocation(parse({ streetText: '10 High Street' }), { search: two.search, draft: emptyDraft() });
  assert.equal(chooseResult.kind, 'choose');
  assert.equal(chooseResult.candidates.length, 2);
  assert.equal(chooseResult.postcodeFeature, null);

  const one = fakeSearch({ '10 High Street, Glasgow': [HIGH_10, G2_POSTCODE] });
  const confirmed = plain(await location.resolveQuickEntryLocation(parse({ streetText: '10 High Street', townText: 'Glasgow' }), { search: one.search, draft: emptyDraft() }));
  assert.deepEqual(confirmed, { kind: 'confirmed', address: HIGH_10.place_name, center: HIGH_10.center, postcode: 'G1 1AA', approximate: false });
  assert.equal(one.calls[0].query, '10 High Street, Glasgow');

  const wrongHouse = fakeSearch({ '12 High Street': [HIGH_10] });
  const mismatch = await location.resolveQuickEntryLocation(parse({ streetText: '12 High Street' }), { search: wrongHouse.search, draft: emptyDraft() });
  assert.equal(mismatch.kind, 'choose');

  const nothing = fakeSearch({ '12 High Street': [] });
  const none = await location.resolveQuickEntryLocation(parse({ streetText: '12 High Street' }), { search: nothing.search, draft: emptyDraft() });
  assert.equal(none.kind, 'none');
  assert.equal(none.message, 'No matching street address. Add the full postcode.');
});

test('a feature with an invalid centre is never confirmed', async () => {
  const broken = { ...G2_POSTCODE, center: [NaN, 55] };
  const { search } = fakeSearch({ 'G2 1DU': [broken] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'G2 1DU' }), { search, draft: emptyDraft() });
  assert.equal(result.kind, 'none');
  assert.equal(result.message, 'The address search returned an invalid location.');
  assert.equal(location.confirmedFromFeature({ ...MAIN_45, center: [-4.2, 95] }, false).kind, 'none');
});

test('address search failures become errors; only the unconfigured build is not retryable', async () => {
  const busy = fakeSearch({}, async () => { throw new mapbox.AddressSearchError('Address search is busy. Wait a moment and try again.', 429); });
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G2 1DU' }), { search: busy.search, draft: emptyDraft() })), {
    kind: 'error', message: 'Address search is busy. Wait a moment and try again.', retryable: true,
  });
  const unconfigured = fakeSearch({}, async () => { throw new mapbox.AddressSearchError('Address search is not configured in this build.'); });
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ streetText: '45 Main Street' }), { search: unconfigured.search, draft: emptyDraft() })), {
    kind: 'error', message: 'Address search is not configured in this build.', retryable: false,
  });
  const generic = fakeSearch({}, async () => { throw new TypeError('Network request failed'); });
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G2 1DU' }), { search: generic.search, draft: emptyDraft() })), {
    kind: 'error', message: 'Address search failed.', retryable: true,
  });
});

test('a confirmed draft address matching the text is kept, never downgraded to the postcode centre', async () => {
  const { search, calls } = fakeSearch({});
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB' }), { search, draft: confirmedDraft() })), { kind: 'keep' });
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '45 Main St.' }), { search, draft: confirmedDraft() })), { kind: 'keep' });
  assert.equal(calls.length, 0);
});

test('a different street in the same postcode is looked up again', async () => {
  const { search, calls } = fakeSearch({ 'G40 1QB': [G40_POSTCODE], '47 Main Street, G40 1QB': [MAIN_47] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '47 Main Street' }), { search, draft: confirmedDraft() });
  assert.equal(result.kind, 'confirmed');
  assert.equal(result.address, MAIN_47.place_name);
  assert.equal(calls.length, 2);
});

test('no location in the text keeps existing coordinates, otherwise it is missing', async () => {
  const { search, calls } = fakeSearch({});
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ townText: 'Glasgow' }), { search, draft: confirmedDraft() })), { kind: 'keep' });
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({}), { search, draft: emptyDraft() })), { kind: 'missing' });
  assert.equal(calls.length, 0);
});

test('a chosen feature is confirmed with no search call', async () => {
  const { search, calls } = fakeSearch({});
  const approx = plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '45 Main Street' }), {
    search, draft: emptyDraft(), chosen: { feature: G40_POSTCODE, approximate: true },
  }));
  assert.deepEqual(approx, {
    kind: 'confirmed', address: 'G40 1QB, Glasgow (postcode centre, house number not confirmed)', center: G40_POSTCODE.center, postcode: 'G40 1QB', approximate: true,
  });
  const exact = plain(await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB' }), {
    search, draft: confirmedDraft(), chosen: { feature: MAIN_47, approximate: false },
  }));
  assert.equal(exact.address, MAIN_47.place_name);
  assert.equal(exact.approximate, false);
  assert.equal(calls.length, 0);
});

test('withSearchTimeout rejects a hung search and passes through results and errors', async () => {
  const hung = location.withSearchTimeout(() => new Promise(() => {}), 5);
  await assert.rejects(hung('G2 1DU'), (error) => error.name === 'AddressSearchError' && error.message === 'Address search timed out. Try again.');
  const fast = location.withSearchTimeout(async (query, options) => [{ query, options }], 1000);
  assert.deepEqual(plain(await fast('G2 1DU', { addressesOnly: true })), [{ query: 'G2 1DU', options: { addressesOnly: true } }]);
  const failing = location.withSearchTimeout(async () => { throw new mapbox.AddressSearchError('Address search failed.', 500); }, 1000);
  await assert.rejects(failing('G2 1DU'), /Address search failed\./);
  const timedOut = await location.resolveQuickEntryLocation(parse({ postcode: 'G2 1DU' }), { search: hung, draft: emptyDraft() });
  assert.deepEqual(plain(timedOut), { kind: 'error', message: 'Address search timed out. Try again.', retryable: true });
});

test('the shared confirmed-location patch matches the LocationSection suggestion tap', () => {
  const draft = { ...confirmedDraft(), location: { ...confirmedDraft().location, method: 'link', link: 'old-link', whatsappLink: 'old-share', status: 'pending' } };
  assert.deepEqual(plain(confirm.buildConfirmedLocationPatch(draft, MAIN_47.place_name, MAIN_47.center, 'G40 1QB')), {
    location: { method: 'address', address: MAIN_47.place_name, lat: MAIN_47.center[1], lng: MAIN_47.center[0], postcode: 'G40 1QB', link: null, whatsappLink: null, status: 'received' },
    quote: null, priceNeedsRefresh: true, paymentChoice: null, paymentLink: null, dispatchedRefNumber: null, dispatchedBookingId: null,
  });
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'LocationSection.tsx'), 'utf8');
  assert.match(source, /update\(buildConfirmedLocationPatch\(draft, address, feature\.center, postcode\)\)/);
  assert.match(source, /from '@\/lib\/location-confirm'/);
});

test('an incomplete postcode outside the draft district never keeps the old coordinates', async () => {
  const { search, calls } = fakeSearch({});
  // The draft is confirmed in G40 1QB; the text names only 'G51'.
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ outwardPostcode: 'G51' }), { search, draft: confirmedDraft() })), { kind: 'missing' });
  // The same district keeps the confirmed address.
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(parse({ outwardPostcode: 'G40' }), { search, draft: confirmedDraft() })), { kind: 'keep' });
  assert.equal(calls.length, 0);
});

test('a single street result outside the typed district or town is offered, never auto-confirmed', async () => {
  const aberdeen = feature('address.ab', ['address'], 'Main Street', '45 Main Street, Aberdeen, AB10 1AA, United Kingdom', [{ id: 'postcode.ab', text: 'AB10 1AA' }]);
  const outward = fakeSearch({ '45 Main Street': [aberdeen] });
  const wrongDistrict = await location.resolveQuickEntryLocation(parse({ streetText: '45 Main Street', outwardPostcode: 'G51' }), { search: outward.search, draft: emptyDraft() });
  assert.equal(wrongDistrict.kind, 'choose');
  const town = fakeSearch({ '45 Main Street, Paisley': [aberdeen] });
  const wrongTown = await location.resolveQuickEntryLocation(parse({ streetText: '45 Main Street', townText: 'Paisley' }), { search: town.search, draft: emptyDraft() });
  assert.equal(wrongTown.kind, 'choose');
});

test('without a typed house number a single result is offered, never confirmed as exact', async () => {
  const streetOnly = fakeSearch({ 'Main Street': [MAIN_45] });
  assert.equal((await location.resolveQuickEntryLocation(parse({ streetText: 'Main Street' }), { search: streetOnly.search, draft: emptyDraft() })).kind, 'choose');
  const withPostcode = fakeSearch({ 'G40 1QB': [G40_POSTCODE], 'Main Street, G40 1QB': [MAIN_45] });
  const result = await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: 'Main Street' }), { search: withPostcode.search, draft: emptyDraft() });
  assert.equal(result.kind, 'choose');
  assert.equal(result.postcodeFeature.id, G40_POSTCODE.id);
});

test('an address the admin picked is kept on a later run with the same location text, with no search', async () => {
  const pickedDraft = () => ({
    location: { method: 'address', address: MAIN_45.place_name, lat: MAIN_45.center[1], lng: MAIN_45.center[0], postcode: 'G40 1QB', link: null, whatsappLink: null, status: 'received' },
    quote: null, priceNeedsRefresh: false,
  });
  const typed = parse({ postcode: 'G40 1QB', streetText: '45 Main Rd' });
  const lastPick = { key: location.quickEntryLocationKey(typed), chosen: { feature: MAIN_45, approximate: false } };
  const { search, calls } = fakeSearch({});
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(typed, { search, draft: pickedDraft(), lastPick })), { kind: 'keep' });
  assert.equal(calls.length, 0);
  // Street-only text picked from two results keeps the pick too.
  const streetOnly = parse({ streetText: '45 Main Street' });
  assert.deepEqual(plain(await location.resolveQuickEntryLocation(streetOnly, { search, draft: pickedDraft() })), { kind: 'keep' });
  // A changed location text is searched again.
  const moved = fakeSearch({ 'G40 1QB': [G40_POSTCODE], '47 Main Street, G40 1QB': [MAIN_47] });
  const next = await location.resolveQuickEntryLocation(parse({ postcode: 'G40 1QB', streetText: '47 Main Street' }), { search: moved.search, draft: pickedDraft(), lastPick });
  assert.equal(next.address, MAIN_47.place_name);
  // The key ignores everything but the location fields.
  assert.equal(location.quickEntryLocationKey(parse({ postcode: 'G40 1QB', streetText: '45 Main Rd' })), location.quickEntryLocationKey({ ...typed, outwardPostcode: null }));
});
