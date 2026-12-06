export interface TyreSizeCandidate {
  label: string;
  search: string;
  /** True when a look-alike letter in the photo text (O for 0, I for 1…) was read as a digit. */
  corrected?: boolean;
  /** Load index and speed rating printed after the size, e.g. "91V" or "107/105R". Shown only, never searched. */
  service?: string;
  /** Width and profile only (rim unreadable): search as free text, never as an exact size. */
  partial?: boolean;
}

export interface TyreSizeReading {
  /** Best OCR reading of each line. */
  text: string;
  /** Runner-up OCR readings of the same lines, used only when the best reading has no size. */
  alternatives: string;
  /** True when `text` came from the photo read upside down; such sizes need a careful check. */
  flipped?: boolean;
}

export interface TyreSizeScanResult {
  candidates: TyreSizeCandidate[];
  /** Offered only when no complete size was found. */
  partial: TyreSizeCandidate | null;
}

/** Turn a photo's OCR reading into sizes to confirm, preferring the best reading of each line. */
export function readTyreSizes(reading: TyreSizeReading): TyreSizeScanResult {
  const text = typeof reading.text === 'string' ? reading.text : '';
  const alternativesText = typeof reading.alternatives === 'string' ? reading.alternatives : '';
  // A photo read upside down may show another tyre or embossed numbers, and a size outside
  // the standard steps (206/55, 105/55) is an OCR slip: never trust either blindly.
  const candidates = findTyreSizeCandidates(text)
    .map((c) => (reading.flipped || !hasStandardSteps(c) ? { ...c, corrected: true } : c));
  const guesses = findTyreSizeCandidates(alternativesText).filter(hasStandardSteps);
  const extra: TyreSizeCandidate[] = [];

  // A clean "205 R16" is suspect when a profile for width 205 was also read anywhere,
  // even imperfectly ("205/55 R16", "205/55 R16C", "205/55", "2O5/55"): the profile was
  // probably lost by OCR, and 205 R16 is a different (real) tyre. Offer both, flagged.
  const fullReadings = new Set([...candidates, ...guesses].filter(isFullSize).map((c) => widthAndRim(c.search)));
  const profileWidths = new Set([...profileWidthsRead(text), ...profileWidthsRead(alternativesText)]);
  const everything = normalise(`${text}\n${alternativesText}`);
  for (const [index, candidate] of candidates.entries()) {
    if (isFullSize(candidate)) continue;
    const key = widthAndRim(candidate.search);
    const [width, , rim] = sizeNumbers(candidate);
    if (!fullReadings.has(key) && !profileWidths.has(width) && !hasProfileWithoutSlash(everything, width, rim)) continue;
    candidates[index] = { ...candidate, corrected: true };
    extra.push(...guesses.filter((g) => isFullSize(g) && widthAndRim(g.search) === key));
  }

  // When the OCR's runner-up reading is another real size one step away (205/65 vs 205/55,
  // R16 vs R18, R16 vs R16C), the OCR itself wavered on that line: offer both, flagged.
  // A runner-up that merely lost the profile or the end of the suffix (R16C → R16,
  // R16CP → R16C) is the same marking, not a rival.
  for (const [index, candidate] of candidates.entries()) {
    const rivals = guesses.filter((g) => g.search !== candidate.search
      && (isFullSize(g) || !isFullSize(candidate)) && !lostSuffixOnly(g, candidate) && differsInOneNumber(g, candidate));
    if (!rivals.length) continue;
    candidates[index] = { ...candidates[index], corrected: true };
    extra.push(...rivals);
  }


  const merged = new Map(candidates.map((c) => [c.search, c]));
  const useGuesses = !candidates.some((c) => !c.corrected);
  // When the best reading has no clean size, the runner-up readings may hold the right one.
  // They are guesses by the OCR: every size from them needs a careful check.
  for (const candidate of useGuesses ? guesses : extra) {
    if (!merged.has(candidate.search)) merged.set(candidate.search, { ...candidate, corrected: true });
  }
  if (merged.size) return { candidates: [...merged.values()], partial: null };

  const partial = findPartialTyreSize(text);
  if (partial) return { candidates: [], partial: reading.flipped ? { ...partial, corrected: true } : partial };
  const guessed = findPartialTyreSize(alternativesText);
  return { candidates: [], partial: guessed ? { ...guessed, corrected: true } : null };
}

function normalise(input: string): string {
  return input.slice(0, 24_000).normalize('NFKC').toUpperCase().replace(/[⁄∕]/g, '/');
}

/** Width, profile ('' when none), rim and C/CP suffix: "205/55/R16C" → ["205", "55", "16", "C"]. */
function sizeNumbers(candidate: TyreSizeCandidate): [string, string, string, string] {
  const parts = candidate.search.split('/');
  const [, rim = '', suffix = ''] = /^R(\d+)(.*)$/.exec(parts[parts.length - 1]) ?? [];
  return [parts[0], parts.length === 3 ? parts[1] : '', rim, suffix];
}

/** True when `guess` is `read` with the end of its C/CP suffix dropped. */
function lostSuffixOnly(guess: TyreSizeCandidate, read: TyreSizeCandidate): boolean {
  const [gw, ga, gr, gs] = sizeNumbers(guess);
  const [rw, ra, rr, rs] = sizeNumbers(read);
  return gw === rw && ga === ra && gr === rr && gs.length < rs.length && rs.startsWith(gs);
}

function differsInOneNumber(a: TyreSizeCandidate, b: TyreSizeCandidate): boolean {
  const left = sizeNumbers(a);
  const right = sizeNumbers(b);
  return left.filter((value, index) => value !== right[index]).length === 1;
}

/** "205 55 R16", "20555 R16", "205-55 R16", "205155 R16" (slash read as 1) for width 205, rim 16. */
function hasProfileWithoutSlash(text: string, width: string, rim: string): boolean {
  return new RegExp(`${width}[ \\t\\-1]?[0-9OQDILSB]{2}[ \\t]*Z?R[ \\t]*${rim}`).test(text);
}

// The P / LT / T prefixes may sit directly before the width.
const LOOK_ALIKE_PAIR = /(?:^|[^A-Z0-9/]|P|LT|T)([0-9OQDILSB|]{3})\s*\/\s*([0-9OQDILSB|]{2})(?![0-9/])/g;

/** Widths that had any profile read after them, look-alike letters included. Used only to raise doubt. */
function profileWidthsRead(input: string): string[] {
  const upper = normalise(input);
  const widths: string[] = [];
  for (const [, rawWidth, rawAspect] of upper.matchAll(LOOK_ALIKE_PAIR)) {
    const width = lookAlikeToDigits(rawWidth);
    if (width && lookAlikeToDigits(rawAspect)) widths.push(width);
  }
  return widths;
}

function isFullSize(candidate: TyreSizeCandidate): boolean {
  return candidate.search.split('/').length === 3;
}

/** Width and rim diameter only, ignoring profile and C/CP suffix: "205|16". */
function widthAndRim(search: string): string {
  const parts = search.split('/');
  return `${parts[0]}|${parts[parts.length - 1].replace(/^R(\d+).*$/, '$1')}`;
}

function isRealWidthAndProfile(width: number, aspect: number): boolean {
  return width >= 115 && width <= 355 && width % 10 === 5 && aspect >= 25 && aspect <= 85 && aspect % 5 === 0;
}

/**
 * Metric car and van widths run from 115 (space savers) to 355 in steps of 10 ending in 5,
 * and profiles end in 0 or 5. A guessed reading outside that is a misread.
 */
function hasStandardSteps(candidate: TyreSizeCandidate): boolean {
  const [width, aspect] = candidate.search.split('/');
  const widthValue = Number(width);
  return widthValue >= 115 && widthValue <= 355 && widthValue % 10 === 5
    && (!/^\d+$/.test(aspect) || Number(aspect) % 5 === 0);
}

const WIDTH_AND_PROFILE =/(?:^|[^A-Z0-9/])(\d{3})\s*\/\s*(\d{2})(?![0-9/])/g;

/**
 * When no complete size is readable, offer the width/profile pair (e.g. "205/55")
 * so the user can still narrow the search. Only offered when exactly one pair was read.
 */
export function findPartialTyreSize(input: unknown): TyreSizeCandidate | null {
  if (typeof input !== 'string') return null;
  const text = input.slice(0, 12_000).normalize('NFKC').toUpperCase().replace(/[⁄∕]/g, '/');
  const pairs = new Set<string>();
  for (const [, width, aspect] of text.matchAll(WIDTH_AND_PROFILE)) {
    if (isRealWidthAndProfile(Number(width), Number(aspect))) pairs.add(`${width}/${aspect}`);
  }
  if (pairs.size !== 1) return null;
  const [pair] = pairs;
  return { label: pair, search: pair, partial: true };
}

// Commercial suffixes are part of the stock size. Preserve the ones actually read.
// `#` stands for one digit slot; the strict and the look-alike readers share this shape.
// The optional service description (load index + speed rating) follows on the same line.
// Its speed letter must not be the R of a following size ("145/70 R 13"), so it may not
// be followed by a lone rim number. OCR sometimes glues it to the rim ("R1691V").
// The Z of ZR is often read as 2 ("2R18"); that reading is kept but flagged.
const GLUED_SERVICE = String.raw`(?=\d{2,3}(?:\/\d{2,3})?[ \t]?[LMNPQRSTUHVWY](?![A-Z0-9+&]))`;
const MARKING_SHAPE = String.raw`(?:^|[^A-Z0-9/])(?:(?<prefix>LT|P|T)[ \t]*)?(?<width>###)(?:\s*\/\s*(?<aspect>###?)\s*(?:\/\s*)?|\s*\/\s*|[ \t]*)(?:(?<zed>[Z2])[ \t]*)?R[ \t]*(?<rim>##)(?:[ \t]*(?<suffix>C(?:P|[ \t]P(?=\s|$))?)(?:(?![A-Z0-9])|${GLUED_SERVICE}))?(?:(?![A-Z0-9]|[.,]\d)|${GLUED_SERVICE})(?:[ \t]*(?<load>\d{2,3}(?:\/\d{2,3})?)[ \t]?(?<speed>[LMNPQRSTUHVWY])(?![A-Z0-9+&])(?![ \t]*[0-9OQDILSB|]{2}(?:CP?)?(?![0-9A-Z])))?`;

interface MarkingGroups {
  prefix?: string; width: string; aspect?: string; zed?: string; rim: string; suffix?: string; load?: string; speed?: string;
}

/**
 * Doubts that do not change the size itself: "2R" read for ZR; a dual load index
 * (109/107T) on a size read without C — those are printed on C (or LT) tyres only; or
 * digits glued to the rim that are not a real load index ("R17591V" is R17.5 with the
 * dot lost), which casts doubt on the rim itself.
 */
function markingDoubt(groups: MarkingGroups, suffix: string, service: string | undefined, marking: string): boolean {
  const gluedRejected = Boolean(groups.load) && !service && /R[ \t]*\d{2}(?:C[ \t]?P?)?\d/.test(marking);
  // A C separated from the rim ("R16 C") may be a stray letter rather than the suffix.
  const detachedSuffix = Boolean(suffix) && /R[ \t]*\d{2}[ \t]+C/.test(marking);
  return groups.zed === '2' || gluedRejected || detachedSuffix || Boolean(service?.includes('/') && !suffix && groups.prefix !== 'LT');
}
const SIDEWALL_MARKING = new RegExp(MARKING_SHAPE.replace(/#/g, String.raw`\d`), 'g');

// Sidewall text is moulded rubber, so OCR often swaps digits for look-alike letters.
const LOOK_ALIKE_DIGITS: Record<string, string> = { O: '0', Q: '0', D: '0', I: '1', L: '1', '|': '1', S: '5', B: '8' };
const LOOK_ALIKE_MARKING = new RegExp(MARKING_SHAPE.replace(/#/g, '[0-9OQDILSB|]'), 'g');

function lookAlikeToDigits(slot: string): string | null {
  // Never rebuild a number from letters alone: every slot must contain a real digit.
  if (!/\d/.test(slot)) return null;
  return slot.replace(/[^0-9]/g, (letter) => LOOK_ALIKE_DIGITS[letter] ?? letter);
}

function serviceFrom(load: string | undefined, speed: string | undefined): string | undefined {
  if (!load || !speed) return undefined;
  // Real load indexes sit between 50 and 150; anything else is a misread neighbour.
  if (load.split('/').some((index) => Number(index) < 50 || Number(index) > 150)) return undefined;
  return `${load}${speed}`;
}

function candidateFrom(width: string, aspect: string | undefined, rim: string, suffix: string, corrected: boolean, service?: string): TyreSizeCandidate | null {
  const widthValue = Number(width);
  const rimValue = Number(rim);
  const aspectValue = Number(aspect);
  if (widthValue < 100 || widthValue > 400 || rimValue < 10 || rimValue > 26) return null;
  if (aspect && (aspectValue < 20 || aspectValue > 100)) return null;

  const prefix = aspect ? `${width}/${aspect}` : width;
  const construction = `R${rim}${suffix}`;
  const search = `${prefix}/${construction}`;
  return { label: `${prefix} ${construction}`, search, ...(corrected ? { corrected: true } : {}), ...(service ? { service } : {}) };
}

/** Read complete metric sidewall markings without inferring missing digits or a profile. */
export function findTyreSizeCandidates(input: unknown): TyreSizeCandidate[] {
  if (typeof input !== 'string') return [];

  const text = input.slice(0, 12_000).normalize('NFKC').toUpperCase().replace(/[⁄∕]/g, '/');
  const found = new Map<string, TyreSizeCandidate>();
  const reads = new Map<string, number>();

  for (const match of text.matchAll(SIDEWALL_MARKING)) {
    const groups = match.groups as unknown as MarkingGroups;
    const { width, aspect, rim, load, speed } = groups;
    const suffix = (groups.suffix ?? '').replace(/[ \t]/g, '');
    const service = serviceFrom(load, speed);
    // Flag readings that look assembled: a slash with no profile after it ("205/ R16" — real
    // profile-less sizes have no slash) or a size joined across two OCR lines.
    const body = match[0].replace(/^[^0-9A-Z]/, '');
    const assembled = (!aspect && /^\D*\d{3}\s*\//.test(body)) || /\n/.test(body.trimEnd());
    const candidate = candidateFrom(width, aspect, rim, suffix, assembled || markingDoubt(groups, suffix, service, match[0]), service);
    if (!candidate) continue;
    reads.set(candidate.search, (reads.get(candidate.search) ?? 0) + 1);
    const known = found.get(candidate.search);
    if (!known) found.set(candidate.search, candidate);
    else if (known.corrected && !candidate.corrected) found.set(candidate.search, { ...candidate, service: candidate.service ?? known.service });
    else if (!known.service && candidate.service) known.service = candidate.service;
  }

  for (const match of text.matchAll(LOOK_ALIKE_MARKING)) {
    const groups = match.groups as unknown as MarkingGroups;
    const { width: rawWidth, aspect: rawAspect, rim: rawRim, load, speed } = groups;
    const suffix = (groups.suffix ?? '').replace(/[ \t]/g, '');
    const width = lookAlikeToDigits(rawWidth);
    const aspect = rawAspect === undefined ? undefined : lookAlikeToDigits(rawAspect);
    const rim = lookAlikeToDigits(rawRim);
    if (!width || aspect === null || !rim) continue;
    const service = serviceFrom(load, speed);
    const corrected = width !== rawWidth || aspect !== rawAspect || rim !== rawRim || markingDoubt(groups, suffix, service, match[0]);
    const candidate = candidateFrom(width, aspect, rim, suffix, corrected, service);
    if (!candidate || (corrected && !hasStandardSteps(candidate))) continue;
    if (found.has(candidate.search) && !found.get(candidate.search)?.corrected) continue;
    reads.set(candidate.search, (reads.get(candidate.search) ?? 0) + 1);
    if (!found.has(candidate.search)) found.set(candidate.search, candidate);
  }

  return rankCandidates([...found.values()], reads);
}

/** Width and construction without the profile, e.g. "205|R16" for both 205/55 R16 and 205 R16. */
function widthAndConstruction(search: string): string {
  const parts = search.split('/');
  return `${parts[0]}|${parts[parts.length - 1]}`;
}

function rankCandidates(candidates: TyreSizeCandidate[], reads: Map<string, number>): TyreSizeCandidate[] {
  // A profile-less reading next to a clean full one with the same width and rim is the
  // same marking with the profile lost by OCR, not a second tyre.
  const fullSizes = new Set(candidates.filter((c) => c.search.split('/').length === 3 && !c.corrected).map((c) => widthAndConstruction(c.search)));
  const kept = candidates.filter((c) => c.search.split('/').length === 3 || !fullSizes.has(widthAndConstruction(c.search)));
  const order = new Map(kept.map((c, index) => [c.search, index]));
  return kept.sort((a, b) =>
    Number(Boolean(a.corrected)) - Number(Boolean(b.corrected))
    || (reads.get(b.search) ?? 0) - (reads.get(a.search) ?? 0)
    || (order.get(a.search) ?? 0) - (order.get(b.search) ?? 0));
}
