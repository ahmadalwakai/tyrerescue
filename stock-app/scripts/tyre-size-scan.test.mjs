// Run with: npm test   (Node 24 strips the TypeScript types on import)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findPartialTyreSize, findTyreSizeCandidates, readTyreSizes } from '../src/tyre-size-scan.ts';

const searches = (text) => findTyreSizeCandidates(text).map((candidate) => candidate.search);
const searches2 = (result) => result.candidates.map((candidate) => candidate.search);

test('reads common passenger markings', () => {
  assert.deepEqual(searches('205/55 R16 91V'), ['205/55/R16']);
  assert.deepEqual(searches('205/55R16'), ['205/55/R16']);
  assert.deepEqual(searches('225/45 ZR17 94W XL'), ['225/45/R17']);
  assert.deepEqual(searches('P215/65R15 95H'), ['215/65/R15']);
});

test('keeps commercial suffixes that were read', () => {
  assert.deepEqual(searches('195/75 R16C 107/105R'), ['195/75/R16C']);
  assert.deepEqual(searches('215/65R16CP'), ['215/65/R16CP']);
  assert.deepEqual(searches('195 R14C'), ['195/R14C']);
});

test('joins a size split across two OCR lines', () => {
  assert.deepEqual(searches('MICHELIN\n205/55\nR16 91V'), ['205/55/R16']);
});

test('rejects text that is not a complete size', () => {
  assert.deepEqual(searches(''), []);
  assert.deepEqual(searches(null), []);
  assert.deepEqual(searches('DOT 4X3T 2419'), []);
  assert.deepEqual(searches('205/55'), []);
  assert.deepEqual(searches('MAX LOAD 615 KG'), []);
  assert.deepEqual(searches('999/55 R16'), []);
  assert.deepEqual(searches('205/55 R40'), []);
});

test('reads look-alike letters as digits and flags the correction', () => {
  assert.deepEqual(findTyreSizeCandidates('2O5/55 RI6 91V'), [{ label: '205/55 R16', search: '205/55/R16', corrected: true, service: '91V' }]);
  assert.deepEqual(searches('225/4S ZR1B'), ['225/45/R18']);
  assert.deepEqual(searches('l95/65 R15'), ['195/65/R15']);
  assert.equal(findTyreSizeCandidates('205/55 R16').at(0)?.corrected, undefined);
});

test('prefers a clean reading over a corrected one of the same size', () => {
  assert.deepEqual(findTyreSizeCandidates('2O5/55 R16\n205/55 R16'), [{ label: '205/55 R16', search: '205/55/R16' }]);
});

test('never rebuilds a number from letters alone', () => {
  assert.deepEqual(searches('SOS/55 R16'), []);
  assert.deepEqual(searches('205/OO R16'), []);
  assert.deepEqual(searches('205/55 RIS'), []);
  assert.deepEqual(searches('DOT BOLD RIDE'), []);
});

test('reads the load index and speed rating for display only', () => {
  const service = (text) => findTyreSizeCandidates(text).map((candidate) => candidate.service);
  assert.deepEqual(service('205/55 R16 91V'), ['91V']);
  assert.deepEqual(service('225/45ZR17 94 W XL'), ['94W']);
  assert.deepEqual(service('195/75 R16C 107/105R'), ['107/105R']);
  assert.deepEqual(service('205/55 R16'), [undefined]);
  assert.deepEqual(service('205/55 R16 12V'), [undefined]);
  assert.deepEqual(service('205/55 R16 91X'), [undefined]);
  assert.deepEqual(searches('205/55 R16 91V'), ['205/55/R16']);
});

test('fills the service description from a later reading of the same size', () => {
  assert.deepEqual(findTyreSizeCandidates('205/55 R16\n205/55 R16 91V').map((c) => c.service), ['91V']);
});

test('does not swallow a second size on the same line', () => {
  assert.deepEqual(searches('205/55 R16 91V 225/45 R17'), ['205/55/R16', '225/45/R17']);
  assert.deepEqual(searches('205/55 R16 225/45 R17'), ['205/55/R16', '225/45/R17']);
});

test('ranks clean, repeated readings first', () => {
  assert.deepEqual(searches('225/40 R18\n205/55 R16\n205/55 R16'), ['205/55/R16', '225/40/R18']);
  assert.deepEqual(searches('2O5/55 R16\n225/40 R18'), ['225/40/R18', '205/55/R16']);
  assert.deepEqual(searches('225/40 R18\n205/55 R16'), ['225/40/R18', '205/55/R16']);
});

test('drops a profile-less reading of a size that was also read in full', () => {
  assert.deepEqual(searches('205 R16\n205/55 R16'), ['205/55/R16']);
  assert.deepEqual(searches('195 R14C\n205/55 R16'), ['195/R14C', '205/55/R16']);
  assert.deepEqual(searches('205 R16C\n205/65 R16'), ['205/R16C', '205/65/R16']);
});

test('offers one width/profile pair when the rim is unreadable', () => {
  assert.deepEqual(findPartialTyreSize('MICHELIN 205/55 R1'), { label: '205/55', search: '205/55', partial: true });
  assert.deepEqual(findPartialTyreSize('205 / 55\nPRIMACY'), { label: '205/55', search: '205/55', partial: true });
});

test('offers no partial size when the reading is ambiguous or implausible', () => {
  assert.equal(findPartialTyreSize('205/55 225/45'), null);
  assert.equal(findPartialTyreSize('107/105R'), null);
  assert.equal(findPartialTyreSize('LOAD 203/57'), null);
  assert.equal(findPartialTyreSize('12/2019 100/90'), null);
  assert.equal(findPartialTyreSize('DOT 4X3T 2419'), null);
  assert.equal(findPartialTyreSize(undefined), null);
});

test('uses runner-up OCR readings only when the best reading has no size', () => {
  assert.deepEqual(readTyreSizes({ text: '205/55 R16', alternatives: '195/65 R15' }), {
    candidates: [{ label: '205/55 R16', search: '205/55/R16' }], partial: null,
  });
  assert.deepEqual(readTyreSizes({ text: '2C5/55 R16', alternatives: '205/55 R16\n205/55 R16' }), {
    candidates: [{ label: '205/55 R16', search: '205/55/R16', corrected: true }], partial: null,
  });
});

test('falls back to a partial size from either reading', () => {
  assert.deepEqual(readTyreSizes({ text: 'PRIMACY 205/55 R1', alternatives: '' }).partial?.search, '205/55');
  assert.deepEqual(readTyreSizes({ text: 'PRIMACY', alternatives: '205/55 R' }).partial?.search, '205/55');
  assert.deepEqual(readTyreSizes({ text: '', alternatives: '' }), { candidates: [], partial: null });
});

// Whole-sidewall OCR dumps: brand, pattern, DOT code, load/pressure text and the size together.
test('finds only the size in realistic sidewall text', () => {
  const passenger = [
    'MICHELIN', 'PRIMACY 4', '205/55 R16 91V', 'TUBELESS RADIAL X',
    'DOT EC3L 2321', 'MAX LOAD 615 KG (1356 LBS) AT 350 KPA (51 PSI) MAX PRESS',
    'TREAD PLIES: 2 POLYESTER + 2 STEEL + 1 POLYAMIDE', 'E11 02R 025832', 'MADE IN SPAIN',
  ].join('\n');
  assert.deepEqual(findTyreSizeCandidates(passenger), [{ label: '205/55 R16', search: '205/55/R16', service: '91V' }]);

  const van = ['CONTINENTAL VANCONTACT ECO', '235/65 R16C 115/113R 8PR', 'DOT 4X3T 1922', 'M+S', 'MAX LOAD SINGLE 1215 KG'].join('\n');
  assert.deepEqual(findTyreSizeCandidates(van), [{ label: '235/65 R16C', search: '235/65/R16C', service: '115/113R' }]);

  const camper = ['AGILIS CAMPING', '225/75 R16CP 116Q', 'REINFORCED'].join('\n');
  assert.deepEqual(searches(camper), ['225/75/R16CP']);

  const runFlat = ['BRIDGESTONE TURANZA T005', '225/45 R17 91W', 'RFT RUN FLAT', '★'].join('\n');
  assert.deepEqual(searches(runFlat), ['225/45/R17']);
});

test('ignores sidewall numbers that only look like sizes', () => {
  assert.deepEqual(searches('MAX PRESS 350 KPA\nE4 0213456\nDOT 9T R1 2223\n3PMSF'), []);
  assert.deepEqual(findPartialTyreSize('MAX LOAD 615 KG (1356 LBS) AT 350 KPA (51 PSI)'), null);
  assert.deepEqual(findPartialTyreSize('DOT EC3L 2321\nE11 02R 025832'), null);
});

test('reads a large OCR dump quickly', () => {
  const noisy = ('2O5/5S RI6 ' + '1234567890/'.repeat(30) + '\n').repeat(40).slice(0, 12_000);
  const started = performance.now();
  findTyreSizeCandidates(noisy);
  findPartialTyreSize(noisy);
  assert.ok(performance.now() - started < 200, 'parser took too long');
});

// Regressions found by the adversarial review.
test('a load/speed reading never swallows the next size on the line', () => {
  assert.deepEqual(findTyreSizeCandidates('205/55R16 145/70 R 13'), [
    { label: '205/55 R16', search: '205/55/R16' }, { label: '145/70 R13', search: '145/70/R13' },
  ]);
  assert.deepEqual(searches('205/55R16 215/60 R 16'), ['205/55/R16', '215/60/R16']);
  assert.ok(findTyreSizeCandidates('205/55R16 100/98 R 15').every((c) => c.service === undefined));
  assert.deepEqual(searches('205/55R16 145/70 R 1B'), ['205/55/R16', '145/70/R18']);
  assert.deepEqual(findTyreSizeCandidates('235/65 R16C 115/113R 8PR').map((c) => c.service), ['115/113R']);
});

test('offers clean runner-up sizes when the best reading is only a corrected one', () => {
  assert.deepEqual(searches2(readTyreSizes({ text: '2O5/55 R1B', alternatives: '205/55 R16' })), ['205/55/R18', '205/55/R16']);
  assert.ok(readTyreSizes({ text: '2O5/55 R1B', alternatives: '205/55 R16' }).candidates.every((c) => c.corrected));
});

test('drops non-standard widths and profiles from guessed readings only', () => {
  assert.deepEqual(searches2(readTyreSizes({ text: '', alternatives: '205/56 R16\n2O5/55 R16' })), ['205/55/R16']);
  assert.deepEqual(searches('1O5/55R16'), []);
  assert.deepEqual(searches('2O0/55R16'), []);
  assert.deepEqual(searches('1I5/70 R15'), ['115/70/R15']);
  assert.deepEqual(searches('205/56 R16'), ['205/56/R16']);
});

test('keeps a clean profile-less reading next to a corrected full one', () => {
  assert.deepEqual(searches('205 R16\n2O5/55 R16'), ['205/R16', '205/55/R16']);
});

test('flags a partial size taken from runner-up readings', () => {
  assert.deepEqual(readTyreSizes({ text: '205/55 R1? 225/45', alternatives: '215/60' }).partial, { label: '215/60', search: '215/60', partial: true, corrected: true });
  assert.equal(readTyreSizes({ text: 'PRIMACY 205/55 R1', alternatives: '' }).partial?.corrected, undefined);
});

// Regressions found by the second review.
test('flags a profile-less reading when the full size was read anywhere', () => {
  const fromAlternatives = readTyreSizes({ text: 'MICHELIN\n205 R16 91V', alternatives: '205/55 R16 91V' }).candidates;
  assert.deepEqual(fromAlternatives.map((c) => [c.search, c.corrected]), [['205/R16', true], ['205/55/R16', true]]);
  const sameText = readTyreSizes({ text: '205 R16\n2O5/55 R16', alternatives: '' }).candidates;
  assert.ok(sameText.every((c) => c.corrected));
  assert.deepEqual(readTyreSizes({ text: '205 R16C', alternatives: '' }).candidates, [{ label: '205 R16C', search: '205/R16C' }]);
});

test('treats every size from an upside-down reading as needing a check', () => {
  const flipped = readTyreSizes({ text: '225/45 R17', alternatives: '2O5/55 R16', flipped: true }).candidates;
  assert.deepEqual(flipped.map((c) => [c.search, c.corrected]), [['225/45/R17', true], ['205/55/R16', true]]);
  assert.equal(readTyreSizes({ text: '205/55 R1', alternatives: '', flipped: true }).partial?.corrected, true);
  assert.equal(readTyreSizes({ text: '225/45 R17', alternatives: '' }).candidates[0].corrected, undefined);
});

test('never reads M+S as a speed rating', () => {
  assert.deepEqual(findTyreSizeCandidates('195/65 R15 91 M+S').map((c) => c.service), [undefined]);
  assert.deepEqual(findTyreSizeCandidates('195/65 R15 91M&S').map((c) => c.service), [undefined]);
  assert.deepEqual(findTyreSizeCandidates('195/65 R15 91T M+S').map((c) => c.service), ['91T']);
});

test('offers partial sizes only for real widths', () => {
  assert.equal(findPartialTyreSize('210/55 R1'), null);
  assert.equal(findPartialTyreSize('115/70 R1')?.search, '115/70');
});

// Regressions found by the third review.
const flags = (reading) => readTyreSizes({ alternatives: '', ...reading }).candidates.map((c) => [c.search, Boolean(c.corrected)]);

test('flags sizes outside the standard width and profile steps', () => {
  assert.deepEqual(flags({ text: '206/55 R16' }), [['206/55/R16', true]]);
  assert.deepEqual(flags({ text: '205/56 R16' }), [['205/56/R16', true]]);
  assert.deepEqual(flags({ text: '105/55 R16' }), [['105/55/R16', true]]);
  assert.deepEqual(flags({ text: '205/55 R16' }), [['205/55/R16', false]]);
  assert.deepEqual(flags({ text: '195 R14C' }), [['195/R14C', false]]);
});

test('flags a slash with no profile after it', () => {
  assert.deepEqual(flags({ text: '205/ R16' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: '205/R16' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: 'P205 R16' }), [['205/R16', false]]);
});

test('flags a profile-less size when a width/profile pair was read', () => {
  assert.deepEqual(flags({ text: '205 R16\n205/55' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: '205 R16', alternatives: '205/55' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: '195 R15', alternatives: '195/65 R15C' }), [['195/R15', true], ['195/65/R15C', true]]);
});

test('flags a size joined across two OCR lines, but not a clean one-line reading', () => {
  assert.deepEqual(flags({ text: 'LOAD 205/55\nR16' }), [['205/55/R16', true]]);
  assert.deepEqual(flags({ text: 'LOAD 205/55\nR16\n205/55 R16' }), [['205/55/R16', false]]);
  assert.deepEqual(flags({ text: 'MICHELIN\n205/55 R16\nDOT' }), [['205/55/R16', false]]);
});

// Stock products store size_display as "205/55/R16", "175/R16C" (checked against all 249
// stored sizes on 2026-12-06). The exact-size stock filter in useStockInventory needs every
// such string to read back as itself, or scanned sizes would hide stock.
test('every stored stock size format reads back as itself', () => {
  const failures = [];
  for (let width = 115; width <= 355; width += 10) {
    for (const suffix of ['', 'C', 'CP']) {
      for (let rim = 10; rim <= 24; rim++) {
        const sizes = [`${width}/R${rim}${suffix}`];
        for (let aspect = 25; aspect <= 85; aspect += 5) sizes.push(`${width}/${aspect}/R${rim}${suffix}`);
        for (const size of sizes) {
          const read = findTyreSizeCandidates(size).map((c) => c.search);
          if (read.length !== 1 || read[0] !== size) failures.push(`${size} -> ${JSON.stringify(read)}`);
        }
      }
    }
  }
  assert.deepEqual(failures.slice(0, 10), []);
});

// Regressions found by the fourth review.
test('flags both sizes when the OCR wavered between two real sizes', () => {
  assert.deepEqual(flags({ text: '205/65 R16 91V', alternatives: '205/55 R16 91V' }), [['205/65/R16', true], ['205/55/R16', true]]);
  assert.deepEqual(flags({ text: '205/55 R16', alternatives: '205/55 R18' }), [['205/55/R16', true], ['205/55/R18', true]]);
  assert.deepEqual(flags({ text: '205/55 R16', alternatives: '205/S5 R16\n2O5/55 R16' }), [['205/55/R16', false]]);
  assert.deepEqual(flags({ text: '205/55 R16', alternatives: '225/40 R18' }), [['205/55/R16', false]]);
});

test('flags a profile-less size when a profile was read imperfectly', () => {
  assert.deepEqual(flags({ text: '205 R16\n2O5/55' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: '205 R16\n205/56' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: '205 R16', alternatives: '2O5/55' }), [['205/R16', true]]);
  assert.deepEqual(flags({ text: '205 R16', alternatives: 'SOS/OO' }), [['205/R16', false]]);
});

test('readTyreSizes tolerates missing text', () => {
  assert.deepEqual(readTyreSizes({ text: undefined, alternatives: undefined }), { candidates: [], partial: null });
});

// Regressions found by the fifth review.
test('a lost C suffix is flagged and the C size offered', () => {
  assert.deepEqual(flags({ text: '215/65 R16 109/107T', alternatives: '215/65 R16C 109/107T' }), [['215/65/R16', true], ['215/65/R16C', true]]);
  assert.deepEqual(flags({ text: '195/75 R16 107/105R 8PR' }), [['195/75/R16', true]]);
  assert.deepEqual(flags({ text: '195/75 R16C 107/105R 8PR' }), [['195/75/R16C', false]]);
});

test('a profile read without its slash still casts doubt on a profile-less size', () => {
  for (const alternatives of ['205 55 R16 91V', '20555 R16', '205-55 R16', '205155 R16', 'P205/55 R1']) {
    assert.deepEqual(flags({ text: '205 R16 91V', alternatives })[0], ['205/R16', true], alternatives);
  }
});

test('a runner-up that only lost the profile does not cast doubt on a full size', () => {
  assert.deepEqual(flags({ text: '205/55 R16 91V', alternatives: '205 R16 91V' }), [['205/55/R16', false]]);
  assert.deepEqual(flags({ text: '205/55 R16 91V', alternatives: '205/ R16 91V' }), [['205/55/R16', false]]);
});

test('reads space-saver spares with a T prefix', () => {
  assert.deepEqual(findTyreSizeCandidates('T125/80 R15 95M'), [{ label: '125/80 R15', search: '125/80/R15', service: '95M' }]);
  assert.deepEqual(flags({ text: 'T125/80 R15 95M' }), [['125/80/R15', false]]);
});

// Regressions found by the sixth review.
test('reads a load index glued to the rim', () => {
  assert.deepEqual(findTyreSizeCandidates('205/55 R1691V'), [{ label: '205/55 R16', search: '205/55/R16', service: '91V' }]);
  assert.deepEqual(flags({ text: '205/55 R1691V', alternatives: '205/55 R1691 V\n205/55R1691V' }), [['205/55/R16', false]]);
  assert.deepEqual(findTyreSizeCandidates('215/65 R16C109/107T').map((c) => [c.search, c.service]), [['215/65/R16C', '109/107T']]);
  assert.deepEqual(searches('205/55 R165'), []);
});

test('reads 2R as ZR but flags it', () => {
  assert.deepEqual(flags({ text: '245/40 2R18 97Y' }), [['245/40/R18', true]]);
  assert.deepEqual(flags({ text: '245/40 ZR18 97Y' }), [['245/40/R18', false]]);
});

test('reads a CP suffix printed with a space', () => {
  assert.deepEqual(searches('235/65 R16C P 115/113Q'), ['235/65/R16CP']);
});

test('a runner-up that only dropped the C is not a rival', () => {
  assert.deepEqual(flags({ text: '235/65 R16C', alternatives: '235/65 R16\n235/65 R16C' }), [['235/65/R16C', false]]);
  assert.deepEqual(flags({ text: '235/65 R16CP', alternatives: '235/65 R16C P' }), [['235/65/R16CP', false]]);
  assert.deepEqual(flags({ text: '235/65 R16', alternatives: '235/65 R16C' }), [['235/65/R16', true], ['235/65/R16C', true]]);
});

test('LT tyres carry dual load indexes without a C', () => {
  assert.deepEqual(flags({ text: 'LT245/75 R16 120/116Q' }), [['245/75/R16', false]]);
});

// Regressions found by the seventh review.
test('a spaced C P is CP only when the P stands alone', () => {
  assert.deepEqual(searches('215/65 R16C P-ZERO'), ['215/65/R16C']);
  assert.deepEqual(searches('205/65R16C P.R.'), ['205/65/R16C']);
  assert.deepEqual(searches('205/65R16 C P/N'), ['205/65/R16C']);
  assert.deepEqual(searches('235/65 R16C P\nAGILIS'), ['235/65/R16CP']);
});

test('digits glued to the rim that are no load index cast doubt on the rim', () => {
  assert.deepEqual(flags({ text: '215/75 R17591V' }), [['215/75/R17', true]]);
  assert.deepEqual(flags({ text: '205/55R1615V' }), [['205/55/R16', true]]);
  assert.deepEqual(flags({ text: '205/55R1691V' }), [['205/55/R16', false]]);
  assert.deepEqual(flags({ text: '205/55 R16 12V' }), [['205/55/R16', false]]);
});

// Found by a 200k-case fuzz: a stray "C" after the rim became a C suffix.
test('a C separated from the rim is read but flagged', () => {
  assert.deepEqual(flags({ text: 'DOT\n235/ 60 ZR20 C' }), [['235/60/R20C', true]]);
  assert.deepEqual(flags({ text: '195/75 R16 C 107/105R' }), [['195/75/R16C', true]]);
  assert.deepEqual(flags({ text: '195/75 R16C 107/105R' }), [['195/75/R16C', false]]);
});

test('lists different sizes once each', () => {
  assert.deepEqual(searches('205/55 R16\n205/55R16\n225/40 R18'), ['205/55/R16', '225/40/R18']);
});

// ── Add new tyre form ───────────────────────────────────────────────
const { cleanNewTyreBrand, normalizeNewTyreSize } = await import('../src/new-tyre.ts');

test('new tyre: reads the ways staff type a size', () => {
  for (const [typed, stored] of [
    ['225/40/R17', '225/40/R17'], ['225/40R17', '225/40/R17'], ['225/40/17', '225/40/R17'],
    ['225 40 17', '225/40/R17'], ['2254017', '225/40/R17'], [' 225/40 zr17 ', '225/40/R17'],
    ['195/75/r16c', '195/75/R16C'], ['195 75 16 C', '195/75/R16C'], ['155/R13', '155/R13'], ['195 R14C', '195/R14C'],
  ]) assert.equal(normalizeNewTyreSize(typed), stored, typed);
});

test('new tyre: rejects incomplete or impossible sizes', () => {
  for (const typed of ['225/40', '225', 'budget', '', '999/40/R17', '225/40/R99', '22/40/R17', '22540170', null, 17]) {
    assert.equal(normalizeNewTyreSize(typed), null, String(typed));
  }
});

test('new tyre: cleans the brand', () => {
  assert.equal(cleanNewTyreBrand('  Good   year '), 'Good year');
  assert.equal(cleanNewTyreBrand(''), 'Budget');
  assert.equal(cleanNewTyreBrand('---'), null);
  assert.equal(cleanNewTyreBrand('x'.repeat(61)), null);
  assert.equal(cleanNewTyreBrand(5), null);
});
