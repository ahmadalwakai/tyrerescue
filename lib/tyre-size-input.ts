/**
 * A tyre size as a customer types it.
 *
 * People copy the size off the side of the tyre in many shapes: "205/55 R16",
 * "205/55R16 91V", "205 55 16", "2055516". This turns any of them into the
 * canonical form quotes are stored in ("205/55/R16") and the short form people
 * read ("205/55 R16").
 *
 * No server imports: the customer's page uses it too.
 */
import { parseTyreSize } from '@/lib/inventory/tyre-size';

/** Longer than any size with its load and speed marks ("195/75 R16C 107/105R"). */
export const MAX_TYRE_SIZE_INPUT_LENGTH = 40;

const SEP = '[\\s/.\\-]*';
/** A van tyre's C, on the rim or after a gap ("R16C", "R16 C"), then anything after a gap (load and speed marks). */
const COMMERCIAL_AND_REST = '(?:\\s*(C)(?=$|[\\s/,]))?(?:[\\s/,].*)?$';
/** Width, profile, optional R (ZR, RF), rim. */
const STANDARD = new RegExp(`^(\\d{3})${SEP}(\\d{2})${SEP}(?:Z?RF?)?${SEP}(\\d{2})${COMMERCIAL_AND_REST}`);
/** A size with no profile, such as an old 155 R13. The R is required here. */
const COMPACT = new RegExp(`^(\\d{3})${SEP}Z?R${SEP}(\\d{2})${COMMERCIAL_AND_REST}`);

export type TyreSizeInputResult =
  | { ok: true; size: string; display: string }
  | { ok: false };

export function parseTyreSizeInput(input: string | null | undefined): TyreSizeInputResult {
  if (typeof input !== 'string') return { ok: false };
  const text = input.trim().toUpperCase().replace(/^[^0-9]+/, '');
  if (!text || text.length > MAX_TYRE_SIZE_INPUT_LENGTH) return { ok: false };

  const standard = text.match(STANDARD);
  const compact = standard ? null : text.match(COMPACT);
  const candidate = standard
    ? `${standard[1]}/${standard[2]}/R${standard[3]}${standard[4] ? 'C' : ''}`
    : compact
    ? `${compact[1]}/R${compact[2]}${compact[3] ? 'C' : ''}`
    : null;
  if (!candidate) return { ok: false };

  const parsed = parseTyreSize(candidate);
  if (!parsed.valid) return { ok: false };
  return { ok: true, size: parsed.size.sizeDisplay, display: displayTyreSize(parsed.size.sizeDisplay) };
}

/** "205/55/R16" → "205/55 R16", the way it is printed on the tyre. */
export function displayTyreSize(size: string): string {
  const parsed = parseTyreSize(size);
  if (!parsed.valid) return size;
  const { width, aspect, rim, isCommercial } = parsed.size;
  const rimPart = `R${rim}${isCommercial ? 'C' : ''}`;
  return aspect > 0 ? `${width}/${aspect} ${rimPart}` : `${width} ${rimPart}`;
}

/**
 * The van (C) version of a car size: "235/65/R16" gives "235/65/R16C". Null
 * for a van size or a size that cannot be read.
 *
 * A customer who leaves the C off their van tyre's size means the van tyre:
 * a van tyre carries more weight, so it is safe on either. The other way round
 * is never offered, because a car tyre must not go on a van.
 */
export function vanTyreSize(size: string): string | null {
  const parsed = parseTyreSize(size);
  if (!parsed.valid || parsed.size.isCommercial) return null;
  const van = parseTyreSize(`${parsed.size.sizeDisplay}C`);
  return van.valid && van.size.isCommercial ? van.size.sizeDisplay : null;
}

/** "235/65/R16C" → "2356516": the digits a size is typed with. */
function sizeDigits(size: string): string {
  return size.replace(/\D/g, '');
}

/**
 * Sizes we sell that start with what the customer has typed so far, as printed
 * on a tyre, in the order given (most stocked first).
 *
 * Once a whole size is typed, nothing is offered for a size we sell, and the
 * only other offer is its van tyre ("235/65 R16" typed, "235/65 R16C" offered).
 * A car size is never offered for a van size typed with its C.
 */
export function suggestTyreSizes(input: string, sizes: readonly string[], limit = 6): string[] {
  const parsed = parseTyreSizeInput(input);
  if (parsed.ok) {
    if (sizes.includes(parsed.size)) return [];
    const van = vanTyreSize(parsed.size);
    return van && sizes.includes(van) ? [displayTyreSize(van)] : [];
  }
  const typed = input.replace(/\D/g, '');
  if (typed.length < 3) return [];
  const found: string[] = [];
  for (const size of sizes) {
    if (!sizeDigits(size).startsWith(typed)) continue;
    const display = displayTyreSize(size);
    if (!found.includes(display)) found.push(display);
    if (found.length >= limit) break;
  }
  return found;
}
