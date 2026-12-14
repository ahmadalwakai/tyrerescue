const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// The booking address search must only confirm real fitting locations: a
// street address, or a full postcode followed by its house number. Cities and
// districts resolve to a centre point that can be miles from the customer.
function loadMapbox({ token = 'pk.test', fetchImpl } = {}) {
  const filename = path.join(__dirname, '..', 'src', 'lib', 'mapbox.ts');
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} };
  const requests = [];
  vm.runInNewContext(`(function(require,module,exports){${compiled}\n})`, {
    process: { env: { EXPO_PUBLIC_MAPBOX_TOKEN: token } },
    fetch: async (url) => { requests.push(url); return fetchImpl(url); },
    encodeURIComponent,
    Error,
  }, { filename })(() => { throw new Error('mapbox.ts has no imports'); }, module, module.exports);
  return { mapbox: module.exports, requests };
}

const respond = (features, status = 200) => async () => ({ ok: status < 400, status, json: async () => ({ features }) });

const feature = (id, place_type, text, place_name, context) => ({ id, place_type, text, place_name, center: [-4.24, 55.86], context });
const POSTCODE = feature('postcode.1', ['postcode'], 'G2 1DU', 'G2 1DU, Glasgow, Glasgow City, Scotland, United Kingdom');
const DISTRICT = feature('postcode.2', ['postcode'], 'G2', 'G2, Glasgow, Glasgow City, Scotland, United Kingdom');
const CITY = feature('place.1', ['place'], 'Glasgow', 'Glasgow, Glasgow City, Scotland, United Kingdom');
const ADDRESS = feature('address.1', ['address'], 'Main Street', '45 Main Street, Glasgow, G40 1QB, United Kingdom', [{ id: 'postcode.9', text: 'G40 1QB' }]);

test('cities and postcode districts are never offered; addresses and full postcodes are', async () => {
  const { mapbox, requests } = loadMapbox({ fetchImpl: respond([CITY, DISTRICT, POSTCODE, ADDRESS]) });
  const results = await mapbox.searchMapboxAddress('Glasgow');
  assert.deepEqual(results.map((r) => r.id), ['postcode.1', 'address.1']);
  assert.match(requests[0], /types=address,postcode&/);
  assert.doesNotMatch(requests[0], /types=[^&]*place/);
});

test('a postcode result keeps its own postcode (it was saved as null before)', () => {
  const { mapbox } = loadMapbox({ fetchImpl: respond([]) });
  assert.equal(mapbox.extractPostcode(POSTCODE), 'G2 1DU');
  assert.equal(mapbox.extractPostcode(ADDRESS), 'G40 1QB');
  assert.equal(mapbox.extractPostcode(feature('address.2', ['address'], 'X', '1 X Road, Glasgow, G11 6BH, United Kingdom')), 'G11 6BH');
  assert.equal(mapbox.classifyAddressFeature(POSTCODE), 'postcode');
  assert.equal(mapbox.classifyAddressFeature(DISTRICT), null);
  assert.equal(mapbox.classifyAddressFeature(CITY), null);
  assert.equal(mapbox.classifyAddressFeature(ADDRESS), 'address');
});

test('a search inside a chosen postcode asks for street addresses near it', async () => {
  const { mapbox, requests } = loadMapbox({ fetchImpl: respond([POSTCODE, ADDRESS]) });
  const results = await mapbox.searchMapboxAddress('45 Main Street, G40 1QB', { addressesOnly: true, proximity: [-4.24, 55.86] });
  assert.deepEqual(results.map((r) => r.id), ['address.1']);
  assert.match(requests[0], /types=address&/);
  assert.match(requests[0], /proximity=-4.24,55.86/);
});

test('inside a postcode, the same postcode comes first and far-away matches are dropped', async () => {
  const centre = [-4.2490, 55.8610];
  const near = { ...feature('address.near', ['address'], 'George Street', 'George Street, Glasgow, G1 1RF, United Kingdom'), center: [-4.2470, 55.8605] };
  const same = { ...feature('address.same', ['address'], 'George Square', 'George Square, Glasgow, G2 1DU, United Kingdom'), center: [-4.2500, 55.8612] };
  const edinburgh = { ...feature('address.far', ['address'], 'George Square', 'George Square, Edinburgh, EH8 9LH, United Kingdom'), center: [-3.1883, 55.9430] };
  const { mapbox } = loadMapbox({ fetchImpl: respond([near, edinburgh, same]) });
  const results = await mapbox.searchMapboxAddress('George Square, G2 1DU', { addressesOnly: true, proximity: centre });
  assert.deepEqual(results.map((r) => r.id), ['address.same', 'address.near']);
});

test('a typed full postcode shows only that postcode when it exists', async () => {
  const lookalike = feature('postcode.3', ['postcode'], 'G33 1DU', 'G33 1DU, Glasgow, Glasgow City, Scotland, United Kingdom');
  const { mapbox } = loadMapbox({ fetchImpl: respond([POSTCODE, lookalike]) });
  assert.deepEqual((await mapbox.searchMapboxAddress('g21du')).map((r) => r.id), ['postcode.1']);
  const unknown = loadMapbox({ fetchImpl: respond([lookalike]) }).mapbox;
  assert.deepEqual((await unknown.searchMapboxAddress('G2 1DU')).map((r) => r.id), ['postcode.3']);
});

test('a failed or unconfigured search is an error, not "no matching addresses"', async () => {
  const failing = loadMapbox({ fetchImpl: respond([], 401) }).mapbox;
  await assert.rejects(failing.searchMapboxAddress('G2 1DU'), (error) => error.name === 'AddressSearchError' && error.status === 401);
  const busy = loadMapbox({ fetchImpl: respond([], 429) }).mapbox;
  await assert.rejects(busy.searchMapboxAddress('G2 1DU'), /busy/);
  const noToken = loadMapbox({ token: '', fetchImpl: respond([]) }).mapbox;
  await assert.rejects(noToken.searchMapboxAddress('G2 1DU'), /not configured/);
  assert.equal((await noToken.searchMapboxAddress('G2')).length, 0);
});

test('the approximate postcode address says the house number is not confirmed', () => {
  const { mapbox } = loadMapbox({ fetchImpl: respond([]) });
  assert.equal(
    mapbox.approximatePostcodeAddress('G2 1DU', POSTCODE),
    'G2 1DU, Glasgow (postcode centre, house number not confirmed)',
  );
});

test('the location editor is locked once a booking or payment link exists', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'LocationSection.tsx'), 'utf8');
  assert.match(source, /const bookingSaved = Boolean\(draft\.dispatchedBookingId \|\| draft\.dispatchedRefNumber \|\| draft\.paymentLink\)/);
  for (const handler of ['const setMethod', 'const handleAddressChange', 'const selectAddress']) {
    const start = source.indexOf(handler);
    assert.ok(start > 0, handler);
    assert.match(source.slice(start, start + 200), /if \(bookingSaved\) return;/, handler);
  }
  assert.match(source, /editable=\{!bookingSaved\}/);
  assert.match(source, /onBlur=\{handleAddressBlur\}/);
});
