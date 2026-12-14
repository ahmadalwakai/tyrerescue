const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// Order independence for Quick entry: the admin types the booking details in
// any order. Each base booking is split into its pieces of information, and
// every permutation (or a fixed seeded sample when there are too many) must
// parse to the same fields, joined with ', ' AND with plain spaces.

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
const mapbox = loadTs('lib/mapbox.ts');
const parser = loadTs('lib/quick-entry-parser.ts', {
  './booking-schedule': schedule, './money': money, './call-booking-draft': callDraft, './mapbox': mapbox,
});

// A Wednesday in BST: 10:00 London.
const NOW = new Date('2026-07-01T09:00:00Z');
const TOMORROW_10 = { kind: 'scheduled', iso: '2026-07-02T09:00:00.000Z' };
const TOMORROW_2PM = { kind: 'scheduled', iso: '2026-07-02T13:00:00.000Z' };
const FRIDAY_2PM = { kind: 'scheduled', iso: '2026-07-03T13:00:00.000Z' };
const ASAP = { kind: 'asap', iso: null };

/** The fields that must not depend on the order the admin typed them in. */
function fields(text) {
  // JSON round trip: the parser runs in another vm realm, so its arrays have a different prototype.
  const result = JSON.parse(JSON.stringify(parser.parseQuickEntry(text, NOW)));
  return {
    name: result.name,
    phone: result.phone,
    email: result.email,
    tyres: result.tyres.map((tyre) => `${tyre.quantity}x ${tyre.size}`).sort(),
    postcode: result.postcode,
    streetText: result.streetText,
    serviceType: result.serviceType,
    timing: { kind: result.timing.kind, iso: result.timing.iso ?? null },
    problem: result.problem,
  };
}

const expected = (overrides) => ({
  name: null, phone: null, email: null, tyres: [], postcode: null, streetText: null, serviceType: null, timing: { kind: 'none', iso: null }, problem: null,
  ...overrides,
});

// Fixed LCG (Numerical Recipes constants), so the sample never changes between runs.
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function allPermutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  items.forEach((item, index) => {
    const rest = items.slice(0, index).concat(items.slice(index + 1));
    for (const tail of allPermutations(rest)) out.push([item, ...tail]);
  });
  return out;
}

const MAX_FULL = 720;
const SAMPLE = 60;

/** Every permutation up to 6 pieces; otherwise the typed order plus a seeded sample of 60 distinct orders. */
function permutationsOf(pieces, seed) {
  let factorial = 1;
  for (let n = 2; n <= pieces.length; n += 1) factorial *= n;
  if (factorial <= MAX_FULL) return allPermutations(pieces);
  const random = lcg(seed);
  const seen = new Set([pieces.join('\u0000')]);
  const out = [pieces.slice()];
  while (out.length < SAMPLE + 1) {
    const order = pieces.slice();
    for (let index = order.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      [order[index], order[swap]] = [order[swap], order[index]];
    }
    const key = order.join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(order);
  }
  return out;
}

/*
 * Each base: the pieces as the admin might type them, the fields every order
 * must produce, and `spaceExclusions`: orders that are genuinely ambiguous
 * when joined with plain spaces (no commas). Each exclusion is a predicate
 * over the order with a comment saying why. The comma-joined variant is
 * always strict: no exclusions.
 */
const BASES = [
  {
    label: "owner's example (English, mobile, postcode only, ASAP, quantity before size)",
    pieces: ['John Smith', '07700 900123', '2x 205/55R16', 'G51 2AB', 'puncture', 'asap'],
    want: expected({ name: 'John Smith', phone: '07700900123', tyres: ['2x 205/55/R16'], postcode: 'G51 2AB', serviceType: 'fit', timing: ASAP, problem: 'puncture' }),
  },
  {
    label: 'landline, email, street + postcode, quantity after size, tomorrow 10am',
    pieces: ['Sarah', '0141 496 0000', 'sarah@x.co.uk', '45 Main Street G40 1QB', '225/45 R17 x4', 'tomorrow 10am'],
    want: expected({ name: 'Sarah', phone: '01414960000', email: 'sarah@x.co.uk', tyres: ['4x 225/45/R17'], postcode: 'G40 1QB', streetText: '45 Main Street', serviceType: 'fit', timing: TOMORROW_10 }),
  },
  {
    label: "explicit 'name:' label, +44 mobile, 'pair of', nail",
    pieces: ['name: ali hassan', '+44 7700 900456', 'pair of 205/55R16', 'EH1 1YZ', 'nail in the tyre', 'tomorrow 10am'],
    want: expected({ name: 'Ali Hassan', phone: '+447700900456', tyres: ['2x 205/55/R16'], postcode: 'EH1 1YZ', serviceType: 'fit', timing: TOMORROW_10, problem: 'nail' }),
  },
  {
    label: 'Arabic name, Arabic digits, dual form, Arabic problem and urgency',
    pieces: ['محمد', '٠٧٧٠٠٩٠٠١٢٣', 'كفرين ٢٠٥/٥٥R١٦', 'G51 2AB', 'بنشر', 'الآن'],
    want: expected({ name: 'محمد', phone: '07700900123', tyres: ['2x 205/55/R16'], postcode: 'G51 2AB', serviceType: 'fit', timing: ASAP, problem: 'بنشر' }),
  },
  {
    label: "Arabic two-word name with 'الاسم:' label, 'عدد ٢' after the size, street + postcode, بكرة 10:00",
    pieces: ['الاسم: أحمد علي', '07123 456789', '٢٠٥/٥٥R١٦ عدد ٢', '12 High Street G1 1AA', 'بكرة ١٠:٠٠'],
    want: expected({ name: 'أحمد علي', phone: '07123456789', tyres: ['2x 205/55/R16'], postcode: 'G1 1AA', streetText: '12 High Street', serviceType: 'fit', timing: TOMORROW_10 }),
  },
  {
    label: "title name, word quantity 'two tyres', landline",
    pieces: ['Mrs Patel', '0141 496 0000', 'two tyres 225/45 R17', 'G40 1QB', 'puncture', 'tomorrow 10am'],
    want: expected({ name: 'Mrs Patel', phone: '01414960000', tyres: ['2x 225/45/R17'], postcode: 'G40 1QB', serviceType: 'fit', timing: TOMORROW_10, problem: 'puncture' }),
  },
  {
    label: 'single-word name, unspaced mobile, quantity suffix x4, no problem',
    pieces: ['Dave', '07123456789', '205/55R16 x4', 'ML3 0AB', 'asap'],
    want: expected({ name: 'Dave', phone: '07123456789', tyres: ['4x 205/55/R16'], postcode: 'ML3 0AB', serviceType: 'fit', timing: ASAP }),
  },
  {
    label: "the owner's second probe: 'need 2x', 'at <street> <postcode>', name in a middle segment",
    pieces: ['need 2x 205/55R16', 'tomorrow 10am', 'at 45 Main Street G40 1QB', 'Sarah', '0141 496 0000'],
    want: expected({ name: 'Sarah', phone: '01414960000', tyres: ['2x 205/55/R16'], postcode: 'G40 1QB', streetText: '45 Main Street', serviceType: 'fit', timing: TOMORROW_10 }),
  },
  {
    label: "the owner's first probe: spaced size, 'customer at', name in a middle segment, 'phone' label",
    pieces: ['puncture', '2 tyres 205 55 16', 'customer at G51 2AB', 'John Smith', 'phone 07700900123'],
    want: expected({ name: 'John Smith', phone: '07700900123', tyres: ['2x 205/55/R16'], postcode: 'G51 2AB', serviceType: 'fit', problem: 'puncture' }),
  },
  {
    label: "'all four', email and mobile, no problem, seven pieces with a vehicle",
    pieces: ['all four 225/45R17', 'Paul Jones', 'paul@example.com', '07700 900456', 'G2 1DU', 'asap', 'Ford Focus'],
    want: expected({ name: 'Paul Jones', phone: '07700900456', email: 'paul@example.com', tyres: ['4x 225/45/R17'], postcode: 'G2 1DU', serviceType: 'fit', timing: ASAP }),
  },
  {
    label: "no phone: name found as the only free run; quantity in a separate 'needs 2 tyres' piece",
    pieces: ['Emma Brown', 'emma.brown@example.co.uk', '205/55R16', 'needs 2 tyres', 'G12 8QQ', 'tomorrow 2pm'],
    want: expected({ name: 'Emma Brown', email: 'emma.brown@example.co.uk', tyres: ['2x 205/55/R16'], postcode: 'G12 8QQ', serviceType: 'fit', timing: TOMORROW_2PM }),
  },
  {
    label: "Arabic name with English details, 'mob' label, 'one' quantity, flat tyre",
    pieces: ['خالد', 'mob 07700 900789', 'one 195/65R15', 'flat tyre', 'G3 8AG', 'asap'],
    want: expected({ name: 'خالد', phone: '07700900789', tyres: ['1x 195/65/R15'], postcode: 'G3 8AG', serviceType: 'fit', timing: ASAP, problem: 'flat tyre' }),
  },
  {
    label: 'repair, weekday and time, bare size',
    pieces: ['Liam', '07700 900111', 'repair puncture', '215/60R16', 'G20 7AA', 'Fri 2pm'],
    want: expected({ name: 'Liam', phone: '07700900111', tyres: ['1x 215/60/R16'], postcode: 'G20 7AA', serviceType: 'repair', timing: FRIDAY_2PM, problem: 'puncture' }),
  },
  {
    label: 'brand wish and three tyres: the brand is never the name',
    pieces: ['Kate Muir', '07700 900333', '3x 235/40R18', 'Michelin please', 'G42 9XX', 'tomorrow 10am'],
    want: expected({ name: 'Kate Muir', phone: '07700900333', tyres: ['3x 235/40/R18'], postcode: 'G42 9XX', serviceType: 'fit', timing: TOMORROW_10 }),
  },
  {
    label: "two sizes front and rear, Arabic name after an English 'name:' label, seven pieces (seeded sample)",
    pieces: ['name: سارة', '07700 900444', 'front 2x 205/55R16', 'rear 2x 225/45R17', 'PA1 1AA', 'slow leak', 'asap'],
    want: expected({ name: 'سارة', phone: '07700900444', tyres: ['2x 205/55/R16', '2x 225/45/R17'], postcode: 'PA1 1AA', serviceType: 'fit', timing: ASAP, problem: 'slow leak' }),
  },
  {
    label: 'street with a known town and no postcode: the town stops at the place word',
    pieces: ['Jim Reid', '07700 900555', '205/55R16 x2', '12 Dumbarton Road Glasgow', 'tomorrow 10am'],
    want: expected({ name: 'Jim Reid', phone: '07700900555', tyres: ['2x 205/55/R16'], streetText: '12 Dumbarton Road', serviceType: 'fit', timing: TOMORROW_10 }),
  },
  {
    label: 'street with no town and no postcode',
    pieces: ['Jim Reid', '07700 900555', '205/55R16 x2', '12 Dumbarton Road', 'tomorrow 10am'],
    want: expected({ name: 'Jim Reid', phone: '07700900555', tyres: ['2x 205/55/R16'], streetText: '12 Dumbarton Road', serviceType: 'fit', timing: TOMORROW_10 }),
    spaceExclusions: [
      {
        // '12 Dumbarton Road Jim Reid' with no comma and no postcode reads as street + town ('Jim Reid'
        // could be an area such as 'Newton Mearns'). Without a separator or a postcode there is no safe
        // way to tell, so the name stays empty and the admin sees it. The comma-joined form is strict.
        why: 'street followed directly by the name, no postcode',
        when: (order) => order[order.indexOf('12 Dumbarton Road') + 1] === 'Jim Reid',
      },
    ],
  },
];

for (const [baseIndex, base] of BASES.entries()) {
  test(`order-independent: ${base.label}`, () => {
    const orders = permutationsOf(base.pieces, 0x5eed + baseIndex);
    const total = allPermutations(base.pieces).length;
    // Every order when there are at most 720; otherwise at least 40 seeded orders.
    assert.ok(orders.length === total || orders.length >= 40, `orders checked: ${orders.length}`);
    const exclusions = base.spaceExclusions ?? [];
    let excluded = 0;
    for (const order of orders) {
      const comma = order.join(', ');
      assert.deepEqual(fields(comma), base.want, `comma-joined: ${comma}`);
      const spaced = order.join(' ');
      if (exclusions.some((item) => item.when(order))) {
        excluded += 1;
        continue;
      }
      assert.deepEqual(fields(spaced), base.want, `space-joined: ${spaced}`);
    }
    // An exclusion must match something and must never hide most of the orders.
    for (const item of exclusions) assert.ok(orders.some((order) => item.when(order)), `unused exclusion: ${item.why}`);
    assert.ok(excluded <= orders.length / 2, `too many space-joined orders excluded: ${excluded}/${orders.length}`);
  });
}

const quick = (text) => JSON.parse(JSON.stringify(parser.parseQuickEntry(text, NOW)));
const quantities = (text) => quick(text).tyres.map((tyre) => `${tyre.quantity}${tyre.quantityExplicit ? '' : '?'}x ${tyre.size}`);

test('a quantity typed after the size, or as x2 / qty 2 / 2 of before it, is read in any position', () => {
  const lead = 'john 07700900123 G51 2AB';
  for (const piece of [
    '205/55R16 pair', '205/55R16 two', '205/55R16 2 new tyres', '205/55R16 اثنين', '205/55R16 front pair', '205/55R16 qty 2',
    'qty 2 205/55R16', 'x2 205/55R16', 'tyres x2 205/55R16', '205/55R16 tyres x2', '2 of 205/55R16', '205/55R16 need 2',
  ]) {
    assert.deepEqual(quantities(`${lead} ${piece} asap`), ['2x 205/55/R16'], piece);
    assert.deepEqual(quantities(`${piece} asap ${lead}`), ['2x 205/55/R16'], `${piece} (first)`);
    assert.deepEqual(quantities(`${lead}, ${piece}, asap`), ['2x 205/55/R16'], `${piece} (commas)`);
  }
  // The same words in their own piece, away from the size.
  for (const piece of ['need 2', 'tyres x 2', 'qty: 2', 'both front', 'front pair', '2 new tyres']) {
    assert.deepEqual(quantities(`205/55R16, ${lead}, ${piece}`), ['2x 205/55/R16'], piece);
  }
  // A count that runs into the next size belongs to that size; a time or a duration is never a count.
  assert.deepEqual(quantities('205/55R16 2 tyres 225/45R17').sort(), ['1?x 205/55/R16', '2x 225/45/R17']);
  assert.deepEqual(quantities('front 2x 205/55R16 rear 2x 225/45R17').sort(), ['2x 205/55/R16', '2x 225/45/R17']);
  assert.deepEqual(quantities('205/55R16 need 2pm'), ['1?x 205/55/R16']);
  assert.deepEqual(quantities('205/55R16 two days ago'), ['1?x 205/55/R16']);
  // The quantity words never reach the note.
  assert.deepEqual(quick(`${lead} qty 2 205/55R16 asap`).leftover, []);
});

test('a name typed after a street with no postcode is the name (a guess), never the town', () => {
  for (const text of [
    '12 Main Street John Smith 07700900123 205/55R16 asap',
    '205/55R16 asap 12 Main Street john smith 07700900123',
    '12 Main Street Newton Mearns John Smith 07700900123 205/55R16 asap',
  ]) {
    const result = quick(text);
    assert.equal(result.name, 'John Smith', text);
    assert.equal(result.nameSource, 'after_address', text);
    assert.equal(result.streetText, '12 Main Street', text);
    assert.equal(result.townText, null, text);
  }
  // A comma after the street or a known place keeps the name sure.
  const comma = quick('12 Main Street, John Smith 07700900123 205/55R16 asap');
  assert.deepEqual([comma.name, comma.nameSource, comma.townText], ['John Smith', 'before_phone', null]);
  const placed = quick('12 Dumbarton Road Glasgow Jim Reid 07700 900555');
  assert.deepEqual([placed.name, placed.nameSource, placed.townText], ['Jim Reid', 'before_phone', 'Glasgow']);
  // Words after a street that do not reach the phone are still the town.
  assert.equal(quick('12 Dumbarton Road Jim Reid, 07700 900555').townText, 'Jim Reid');
});

test('an address marker never swallows a name typed after the address', () => {
  for (const [text, name, street, town] of [
    ['address: 12 Main St Glasgow john smith 07700900123 205/55R16 asap', 'John Smith', '12 Main St', 'Glasgow'],
    ['i am at 12 Main St Glasgow john 07700900123 205/55R16', 'John', '12 Main St', 'Glasgow'],
    ['العنوان 12 Main Street Glasgow احمد 07700900123 205/55R16 الان', 'احمد', '12 Main Street', 'Glasgow'],
    ['location: Braehead Centre John on 07700900123', 'John', 'Braehead Centre', null],
    ['address: 12 High St G1 1AA John 07700900123', 'John', '12 High St', null],
  ]) {
    const result = quick(text);
    assert.deepEqual([result.name, result.nameSource, result.streetText, result.townText], [name, 'before_phone', street, town], text);
  }
});

test('with the phone first, a place phrase or the area after a street is never taken as the name', () => {
  const braehead = quick('07700900123 at Braehead John Smith 205/55R16 asap G51 2AB');
  assert.equal(braehead.name, null);
  const mearns = quick('07700900123 12 Main Street Newton Mearns G77 6AA John Smith 205/55R16 asap');
  assert.equal(mearns.name, 'John Smith');
  assert.notEqual(mearns.nameSource, 'before_phone');
  const glued = quick('07700900123 G77 6AA 12 Main Street Newton Mearns John Smith 205/55R16 asap');
  assert.deepEqual([glued.name, glued.nameSource], ['John Smith', 'after_address']);
});

test('East Kilbride and West Kilbride stay whole towns', () => {
  for (const [text, street, town] of [
    ['12 Main Street East Kilbride G74 1AA John Smith 07700900123 205/55R16 asap', '12 Main Street', 'East Kilbride'],
    ['07700900123 205/55R16 asap 12 High St East Kilbride', '12 High St', 'East Kilbride'],
    ['12 West Street West Kilbride 07700900123', '12 West Street', 'West Kilbride'],
    ['12 High Street North Glasgow', '12 High Street North', 'Glasgow'],
  ]) {
    const result = quick(text);
    assert.deepEqual([result.streetText, result.townText], [street, town], text);
  }
});

test("'its john smith' in its own comma piece is the name (a guess)", () => {
  const result = quick('needs 2 tyres 205/55R16 G51 2AB asap, its john smith, 07700900123');
  assert.deepEqual([result.name, result.nameSource], ['John Smith', 'leftover_single']);
  assert.equal(quick("its wrong, 205/55R16").name, null);
});

test('the sampler is deterministic and uses a fixed LCG seed', () => {
  const pieces = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  assert.deepEqual(permutationsOf(pieces, 7), permutationsOf(pieces, 7));
  assert.equal(permutationsOf(pieces, 7).length, SAMPLE + 1);
  assert.equal(permutationsOf(['a', 'b', 'c'], 1).length, 6);
  const source = fs.readFileSync(__filename, 'utf8');
  assert.doesNotMatch(source, /Math\.random\s*\(/);
});
