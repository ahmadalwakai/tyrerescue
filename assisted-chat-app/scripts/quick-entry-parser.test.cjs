const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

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
const plain = (value) => JSON.parse(JSON.stringify(value));
const parse = (text) => plain(parser.parseQuickEntry(text, NOW));
const tyre = (size, quantity, extra = {}) => ({ size, quantity, quantityExplicit: true, uncertain: false, ...extra });
const tyresOf = (result) => result.tyres.map(({ size, quantity, quantityExplicit, uncertain }) => ({ size, quantity, quantityExplicit, uncertain }));

test("the owner's example parses into every field without guessing", () => {
  const result = parse('John Smith 07700 900123, 2x 205/55R16, G51 2AB, puncture, asap');
  assert.equal(result.name, 'John Smith');
  assert.equal(result.nameSource, 'before_phone');
  assert.equal(result.phone, '07700900123');
  assert.deepEqual(tyresOf(result), [tyre('205/55/R16', 2)]);
  assert.equal(result.postcode, 'G51 2AB');
  assert.equal(result.serviceType, 'fit');
  assert.equal(result.timing.kind, 'asap');
  assert.equal(result.problem, 'puncture');
  assert.equal(result.email, null);
  assert.equal(result.streetText, null);
  assert.deepEqual(result.leftover, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(parser.hasQuickEntryContent(parser.parseQuickEntry('John Smith 07700 900123', NOW)), true);
  assert.equal(parser.hasQuickEntryContent(parser.parseQuickEntry('   ', NOW)), false);
});

test('email, landline, street and a scheduled time are read together', () => {
  const result = parse('Sarah 0141 496 0000 sarah@x.co.uk 45 Main Street G40 1QB 225/45 R17 x4 tomorrow 10am');
  assert.equal(result.name, 'Sarah');
  assert.equal(result.phone, '01414960000');
  assert.equal(result.email, 'sarah@x.co.uk');
  assert.deepEqual(tyresOf(result), [tyre('225/45/R17', 4)]);
  assert.equal(result.streetText, '45 Main Street');
  assert.equal(result.townText, null);
  assert.equal(result.postcode, 'G40 1QB');
  assert.deepEqual(result.timing, { kind: 'scheduled', date: '2026-07-02', time: '10:00', iso: '2026-07-02T09:00:00.000Z', raw: 'tomorrow 10am' });
});

test('title name, word quantity, load index, town and registration', () => {
  const result = parse('Mrs Patel 0141 496 0000 two tyres 225/45 R17 91W, 45 Main Street Glasgow G40 1QB tomorrow 10am, reg AB12 CDE');
  assert.equal(result.name, 'Mrs Patel');
  assert.equal(result.nameSource, 'explicit');
  assert.deepEqual(tyresOf(result), [tyre('225/45/R17', 2)]);
  assert.equal(result.loadSpeed, '91W');
  assert.equal(result.streetText, '45 Main Street');
  assert.equal(result.townText, 'Glasgow');
  assert.equal(result.postcode, 'G40 1QB');
  assert.equal(result.registration, 'AB12 CDE');
  assert.equal(result.timing.kind, 'scheduled');
  assert.deepEqual(result.leftover, []);
});

test('Arabic digits and words', () => {
  const result = parse('محمد ٠٧٧٠٠٩٠٠١٢٣ مقاس ٢٠٥/٥٥R١٦ بنشر G51 2AB الآن');
  assert.equal(result.name, 'محمد');
  assert.equal(result.phone, '07700900123');
  assert.deepEqual(tyresOf(result), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  assert.equal(result.problem, 'بنشر');
  assert.equal(result.timing.kind, 'asap');
  assert.equal(result.serviceType, 'fit');
  assert.equal(result.postcode, 'G51 2AB');
});

test('phone safety: tyres, postcodes and registrations never become a phone', () => {
  assert.equal(parse('2x 205/55R16 G51 2AB AB12 CDE').phone, null);
  assert.equal(parse('2x 205/55R16 G51 2AB AB12 CDE').registration, 'AB12 CDE');
  assert.equal(parse('205 55 16 G1 1AA').phone, null);
  assert.deepEqual(tyresOf(parse('205 55 16 G1 1AA')), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  assert.equal(parse('+44 7700 900123').phone, '+447700900123');
  assert.equal(parse('0044 7700 900123').phone, '+447700900123');
  assert.equal(parse('0141 496 0000').phone, '01414960000');
  assert.equal(parse('٠٧٧٠٠٩٠٠١٢٣').phone, '07700900123');
  assert.equal(parse('07700 900123 2 205/55R16').phone, '07700900123');
  const two = parse('07700 900123 or 07700 900456');
  assert.equal(two.phone, null);
  assert.equal(two.warnings.includes('Two phone numbers found. Set the right one in Customer.'), true);
  // The same number written twice is one number.
  assert.equal(parse('07700 900123 / +44 7700 900123').phone, '07700900123');
});

test('quantities', () => {
  assert.deepEqual(tyresOf(parse('205/55R16 x4')), [tyre('205/55/R16', 4)]);
  assert.deepEqual(tyresOf(parse('2 tyres 205/55R16')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('pair of 205/55R16')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('all four 225/45R17')), [tyre('225/45/R17', 4)]);
  assert.deepEqual(tyresOf(parse('اثنين ٢٠٥/٥٥R١٦')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('205/55R16')), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  assert.deepEqual(tyresOf(parse('front 2x 205/55R16 and rear 2x 205/55R16')), [tyre('205/55/R16', 4)]);
  assert.deepEqual(tyresOf(parse('4x 205/55R16 and 4x 225/45R17 G51 2AB')), [tyre('205/55/R16', 4), tyre('225/45/R17', 4)]);
  const many = parse('12x 205/55R16');
  assert.deepEqual(tyresOf(many), [tyre('205/55/R16', 12)]);
  assert.equal(many.warnings.includes('The pricing engine accepts at most 10 tyres per booking.'), true);
  assert.deepEqual(tyresOf(parse('2 205/55R16')), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  // Fallback count elsewhere in the text, for a single size.
  assert.deepEqual(tyresOf(parse('205/55R16, needs 2 tyres')), [tyre('205/55/R16', 2)]);
  // A repeated bare mention is the same tyre.
  assert.deepEqual(tyresOf(parse('205/55R16 yes 205/55R16')), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
});

test('negation, uncertainty, alternatives and load index', () => {
  const ruledOut = parse("not 205/55R16, it's 225/45R17");
  assert.deepEqual(tyresOf(ruledOut), [tyre('225/45/R17', 1, { quantityExplicit: false })]);
  assert.deepEqual(ruledOut.rejectedSizes, ['205/55/R16']);
  assert.deepEqual(ruledOut.leftover, []);
  const onlyRejected = parse('not 205/55R16');
  assert.deepEqual(onlyRejected.tyres, []);
  assert.equal(onlyRejected.warnings.includes('The mentioned size was ruled out. Add the correct size.'), true);

  const unsure = parse('maybe 205/55R16 G2 1DU');
  assert.deepEqual(tyresOf(unsure), [tyre('205/55/R16', 1, { quantityExplicit: false, uncertain: true })]);
  assert.equal(unsure.warnings.includes('The size was marked as unsure. Check the sidewall, then tap “Size is correct”.'), true);

  const either = parse('205/55R16 or 215/55R16');
  assert.deepEqual(either.tyres, []);
  assert.deepEqual(either.alternativeSizes, ['205/55/R16', '215/55/R16']);
  assert.equal(either.warnings.includes('Two possible sizes (205/55R16 or 215/55R16). Keep the right one and press again.'), true);

  const ali = parse('Ali +44 7700 900456 ٢٠٥/٥٥ R١٦ maybe 215/55R16, EH1 1YZ');
  assert.deepEqual(ali.tyres, []);
  assert.deepEqual(ali.alternativeSizes, ['205/55/R16', '215/55/R16']);
  assert.equal(ali.warnings.some((warning) => warning.startsWith('Two possible sizes (205/55R16 or 215/55R16)')), true);
  assert.equal(ali.phone, '+447700900456');
  assert.equal(ali.name, 'Ali');
  assert.equal(ali.postcode, 'EH1 1YZ');
  assert.equal(ali.serviceType, 'fit');

  const load = parse('205/55R16 91V');
  assert.equal(load.loadSpeed, '91V');
  assert.deepEqual(tyresOf(load), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
});

test('timing', () => {
  assert.deepEqual(parse('tomorrow 10am').timing, { kind: 'scheduled', date: '2026-07-02', time: '10:00', iso: '2026-07-02T09:00:00.000Z', raw: 'tomorrow 10am' });
  const friday = parse('Fri 2pm').timing;
  assert.equal(friday.kind, 'scheduled');
  assert.equal(friday.date, '2026-07-03');
  assert.equal(friday.time, '14:00');
  const saturday = parse('Saturday 11:30').timing;
  assert.equal(saturday.date, '2026-07-04');
  assert.equal(saturday.time, '11:30');
  assert.equal(parse('Wednesday 3pm').timing.date, '2026-07-01');
  assert.equal(parse('next Wednesday 3pm').timing.date, '2026-07-08');
  const three = parse('3pm').timing;
  assert.equal(three.kind, 'scheduled');
  assert.equal(three.date, '2026-07-01');
  assert.equal(three.time, '15:00');
  assert.equal(parse('tomorrow 12pm').timing.time, '12:00');
  assert.equal(parse('tomorrow noon').timing.time, '12:00');
  assert.deepEqual(parse('8am').timing, { kind: 'unclear', raw: '8am', reason: 'out_of_range' });
  for (const vague of ['tomorrow morning', 'next week', 'tomorrow', 'after 2pm', 'الساعة 10']) {
    assert.equal(parse(vague).timing.kind, 'unclear', vague);
    assert.equal(parse(vague).timing.reason, 'vague', vague);
  }
  assert.equal(parse('asap tomorrow 10am').timing.reason, 'conflict');
  assert.equal(parse('asap 3pm').timing.reason, 'conflict');
  assert.equal(parse('tomorrow or Friday 10am').timing.reason, 'conflict');
  for (const asap of ['today asap', 'asap', 'الآن', 'stranded on the M8']) assert.equal(parse(asap).timing.kind, 'asap', asap);
  assert.equal(parse('20/07 10:00').timing.reason, 'out_of_range');
  assert.equal(parse('03/07 10:00').timing.date, '2026-07-03');
  assert.equal(parse('31/02 10:00').timing.reason, 'invalid');
  assert.deepEqual(parse('John').timing, { kind: 'none' });
  // A tyre size is never read as a date.
  const sized = parse('205/55 R16 tomorrow 10am');
  assert.equal(sized.timing.date, '2026-07-02');
  assert.deepEqual(tyresOf(sized), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
});

test('service type and problem', () => {
  assert.equal(parse('205/55R16 puncture').serviceType, 'fit');
  assert.equal(parse('repair puncture 205/55R16').serviceType, 'repair');
  const nut = parse('locking nut stuck, ML3 0AB, Dave 07123456789');
  assert.equal(nut.serviceType, 'locking_nut');
  assert.deepEqual(nut.tyres, []);
  assert.equal(nut.name, 'Dave');
  assert.equal(nut.problem, 'locking nut');
  assert.equal(nut.postcode, 'ML3 0AB');
  const nutWithSize = parse('2x 205/55R16 locking nut');
  assert.equal(nutWithSize.serviceType, 'fit');
  assert.equal(nutWithSize.mentionsLockingNut, true);
  assert.equal(parse('check it, not sure what is wrong').serviceType, 'assess');
  assert.equal(parse('puncture').serviceType, 'assess');
  assert.equal(parse('John Smith').serviceType, null);
  const negated = parse('no puncture, just a check');
  assert.equal(negated.problem, null);
  assert.equal(parse('problem: tyre keeps losing air').problem, 'tyre keeps losing air');
});

test('name, street and registration', () => {
  assert.equal(parse('name: ali hassan').name, 'Ali Hassan');
  assert.equal(parse('name: ali hassan').nameSource, 'explicit');
  assert.equal(parse('Puncture asap, 2x 205/55R16').name, null);
  const repair = parse('Repair puncture 205/55R16 G2 1DU');
  assert.equal(repair.serviceType, 'repair');
  assert.equal(repair.name, null);
  const address = parse('address: 12 High St, G1 1AA');
  assert.equal(address.streetText, '12 High St');
  assert.equal(address.postcode, 'G1 1AA');
  assert.equal(address.name, null);
  const at = parse('at 11am');
  assert.equal(at.streetText, null);
  assert.equal(at.timing.time, '11:00');
  const first = parse('Paul Jones, 2x 205/55R16, G51 2AB');
  assert.equal(first.name, 'Paul Jones');
  assert.equal(first.nameSource, 'first_segment');
  assert.equal(parse('puncture John 07700 900123').name, 'John');
  assert.equal(parse('reg: ab12cde').registration, 'AB12 CDE');
  const outward = parse('2x 205/55R16 G51');
  assert.equal(outward.postcode, null);
  assert.equal(outward.outwardPostcode, 'G51');
  assert.equal(outward.warnings.includes('The postcode looks incomplete (G51). Add the full postcode.'), true);
  assert.equal(parse('stranded on the M8, 2x 205/55R16').outwardPostcode, null);
  const twoPostcodes = parse('G51 2AB or G40 1QB');
  assert.equal(twoPostcodes.postcode, null);
  assert.equal(twoPostcodes.warnings.includes('Two postcodes found. Keep only the right one.'), true);
  const twoEmails = parse('a@example.com b@example.com');
  assert.equal(twoEmails.email, null);
  assert.equal(twoEmails.warnings.includes('Two email addresses found. Add the right one in Customer.'), true);
});

test('leftover keeps brand wishes for the note only', () => {
  const result = parse('John 07700 900123, 2x 205/55R16, Michelin please');
  assert.deepEqual(result.leftover, ['Michelin please']);
  assert.deepEqual(tyresOf(result), [tyre('205/55/R16', 2)]);
});

test('length limit and text normalisation', () => {
  assert.throws(() => parser.parseQuickEntry('a'.repeat(2001), NOW), /Quick entry must be 2,000 characters or fewer\./);
  assert.doesNotThrow(() => parser.parseQuickEntry('a'.repeat(2000), NOW));
  assert.equal(parser.MAX_QUICK_ENTRY_LENGTH, 2000);
  assert.equal(parser.normalizeQuickEntryText('  John\n\n  Smith \t 07700 '), 'John Smith 07700');
});

test('the parser is pure: no network, clock or randomness', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'quick-entry-parser.ts'), 'utf8');
  assert.doesNotMatch(source, /\bfetch\(|Date\.now\(|Math\.random\(|searchMapboxAddress/);
  assert.deepEqual(parse('John Smith 07700 900123, 2x 205/55R16'), parse('John Smith 07700 900123, 2x 205/55R16'));
});

test('a quantity glued to the size, ZR, the compact form and a spaced size after a grouped phone are all read', () => {
  assert.deepEqual(tyresOf(parse('Sam 07700900123 2x205/55R16 G51 2AB')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('Sam 205/55R16x4 G51 2AB')), [tyre('205/55/R16', 4)]);
  assert.deepEqual(tyresOf(parse('2×205/55R16')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('Sam 2055516 G51 2AB')), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  assert.deepEqual(tyresOf(parse('Sam 205/55ZR16 G51 2AB')), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  const grouped = parse('Sam 07700 900 123 205 55 16 G51 2AB asap');
  assert.equal(grouped.phone, '07700900123');
  assert.deepEqual(tyresOf(grouped), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  const landline = parse('Sam 0141 496 000 205 55 16 G51 2AB');
  assert.deepEqual(tyresOf(landline), [tyre('205/55/R16', 1, { quantityExplicit: false })]);
  const unreadable = parse('Sam 205/55 G51 2AB');
  assert.deepEqual(unreadable.tyres, []);
  assert.equal(unreadable.unreadableSize, '205/55');
  assert.ok(unreadable.warnings.includes('A tyre size could not be read (205/55). Fix it and press again.'));
  assert.equal(parse('Sam 205/55R16 G51 2AB').unreadableSize, null);
});

test('Arabic dual forms and عدد N are quantities', () => {
  assert.deepEqual(tyresOf(parse('أحمد ٠٧٧٠٠٩٠٠١٢٣ كفرين ٢٠٥/٥٥R١٦ G51 2AB')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('اطارين ٢٠٥/٥٥R١٦ G51 2AB')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('٢٠٥/٥٥R١٦ عدد ٢ G51 2AB')), [tyre('205/55/R16', 2)]);
  assert.deepEqual(tyresOf(parse('٢٠٥/٥٥R١٦ G51 2AB إطارين')), [tyre('205/55/R16', 2)]);
});

test('flat numbers and house ranges are not dates; unresolved dates and ranges are unclear', () => {
  const flat = parse('Jim 07700900123 Flat 3/7 12 Dumbarton Road G11 6AA 205/55R16 4pm');
  assert.equal(flat.timing.kind, 'scheduled');
  assert.equal(flat.timing.date, '2026-07-01');
  assert.equal(flat.streetText, '12 Dumbarton Road');
  const flatAsap = parse('Flat 2/1, 45 Main Street, G51 2AB, 205/55R16, asap');
  assert.equal(flatAsap.timing.kind, 'asap');
  assert.equal(flatAsap.streetText, '45 Main Street');
  const range = parse('2-4 Main Street G51 2AB 205/55R16 asap');
  assert.equal(range.timing.kind, 'asap');
  assert.equal(range.streetText, '2-4 Main Street');
  // A plain date next to a time is still read.
  assert.equal(parse('3/7 4pm').timing.date, '2026-07-03');
  for (const text of ['on 3rd july 4pm', 'july 3rd 4pm', '3pm on the 4th', '45 main st, G51 2AB, 1-2pm', '3 to 5pm']) {
    assert.deepEqual([text, parse(text).timing.kind, parse(text).timing.reason], [text, 'unclear', 'vague']);
  }
  assert.equal(parse('the 2nd tyre is flat 205/55R16 asap').timing.kind, 'asap');
  assert.equal(parse('Main st 45 may need 2 tyres').timing.kind, 'none');
});

test('negated urgency is never ASAP', () => {
  assert.deepEqual(parse('Sam 07700900123 205/55R16 G51 2AB not urgent').timing, { kind: 'unclear', raw: 'not urgent', reason: 'vague' });
  for (const text of ['not an emergency', 'non-urgent', 'no rush', 'غير مستعجل']) {
    assert.equal(parse(text).timing.kind, 'unclear', text);
  }
  assert.equal(parse('not urgent, tomorrow 10am').timing.kind, 'scheduled');
  assert.equal(parse('urgent').timing.kind, 'asap');
});

test('the town stops at a masked span and contact verbs are never a name', () => {
  const town = parse('45 Main Street Glasgow 205/55R16 Jim 07700900123');
  assert.equal(town.townText, 'Glasgow');
  assert.equal(town.name, 'Jim');
  const callBack = parse('call back on 07700900123, 205/55R16 front left, G51 2AB, at 1pm');
  assert.equal(callBack.name, null);
  assert.equal(callBack.phone, '07700900123');
});

test('the name is found in any position, and the source says when it is a guess', () => {
  // The owner's two probes: the name sits in a middle comma segment.
  const middle = parse('puncture, 2 tyres 205 55 16, customer at G51 2AB, John Smith, phone 07700900123');
  assert.equal(middle.name, 'John Smith');
  assert.equal(middle.nameSource, 'leftover_single');
  assert.deepEqual(middle.leftover, []);
  const sarah = parse('need 2x 205/55R16 tomorrow 10am at 45 Main Street G40 1QB, Sarah, 0141 496 0000');
  assert.equal(sarah.name, 'Sarah');
  assert.equal(sarah.streetText, '45 Main Street');
  assert.equal(sarah.townText, null);
  // After the phone in the same segment, and at the very end.
  const after = parse('07700 900123 John Smith, 2x 205/55R16, G51 2AB');
  assert.equal(after.name, 'John Smith');
  assert.equal(after.nameSource, 'after_phone');
  assert.equal(parse('2x 205/55R16, G51 2AB, asap, 07700 900123, John Smith').name, 'John Smith');
  assert.equal(parse('2x 205/55R16 G51 2AB asap John Smith').name, 'John Smith');
  // Arabic names anywhere.
  assert.equal(parse('٠٧٧٠٠٩٠٠١٢٣، كفرين ٢٠٥/٥٥R١٦، محمد، G51 2AB').name, 'محمد');
  assert.equal(parse('اريد اطارين ٢٠٥/٥٥R١٦ G51 2AB محمد').name, 'محمد');
  // A street suffix word is still a surname right next to the phone.
  assert.equal(parse('2x 205/55R16, John Park 07700900123').name, 'John Park');
  // A label or title still accepts a word that is also a make ('Mr Ford').
  assert.equal(parse('Mr Ford 07700900123').name, 'Mr Ford');
  assert.equal(parse('name: Ford, 205/55R16').name, 'Ford');
});

test('brands, vehicles, places and filler are never the name; two candidates ask instead of guessing', () => {
  for (const text of ['Michelin please, 205/55R16', 'Ford Focus 205/55R16', 'yes 205/55R16', 'check it, not sure what is wrong',
    'behind Tesco car park, G51 2AB', 'spare wheel missing, 205/55R16', 'the car is a blue Golf, 07700900123', 'Glasgow, 205/55R16 asap']) {
    assert.equal(parse(text).name, null, text);
  }
  const vehicle = parse('Kate Muir 3x 235/40R18 Michelin please 07700 900333 Ford Focus G42 9XX');
  assert.equal(vehicle.name, 'Kate Muir');
  assert.deepEqual(vehicle.leftover, ['Michelin please Ford Focus']);
  const two = parse('Paul Jones, Sarah Lee, 205/55R16');
  assert.equal(two.name, null);
  assert.ok(two.warnings.includes('Could not tell which words are the name. Check the name.'));
  // With two candidates, the one touching the phone wins (still a guess).
  const touching = parse('Gorbals, John, 07700900123');
  assert.equal(touching.name, 'John');
  assert.equal(touching.nameSource, 'leftover_single');
  // The words right before the phone win over a free run elsewhere.
  assert.equal(parse('Sarah 0141 496 0000 John').name, 'Sarah');
});

test('words after a street and a masked span are never the town', () => {
  const late = parse('45 Main Street G40 1QB Sarah 0141 496 0000');
  assert.equal(late.townText, null);
  assert.equal(late.name, 'Sarah');
  const place = parse('12 Dumbarton Road Glasgow Jim Reid 07700 900555');
  assert.equal(place.townText, 'Glasgow');
  assert.equal(place.name, 'Jim Reid');
  // With a full postcode, unknown words after the street are the name, not a town.
  const withPostcode = parse('12 Dumbarton Road Jim Reid G11 6AA');
  assert.equal(withPostcode.townText, null);
  assert.equal(withPostcode.name, 'Jim Reid');
  // An address label stops at the first detail after it.
  const labelled = parse('address: 12 High St G1 1AA John Smith asap');
  assert.equal(labelled.streetText, '12 High St');
  assert.equal(labelled.name, 'John Smith');
});
