import {
  AddressSearchError,
  approximatePostcodeAddress,
  classifyAddressFeature,
  extractPostcode,
  type AddressSearchOptions,
  type MapboxFeature,
} from './mapbox';
import { isValidCoordinate } from './geo';
import type { QuickEntryParse } from './quick-entry-parser';
import type { AssistedChatDraft } from '../types/assisted-chat';

export type AddressSearchFn = (query: string, options?: AddressSearchOptions) => Promise<MapboxFeature[]>;

export interface QuickEntryChosenLocation {
  feature: MapboxFeature;
  approximate: boolean;
}

/** The address the admin picked, remembered with the location part of the text it was picked for. */
export interface QuickEntryLastPick {
  key: string;
  chosen: QuickEntryChosenLocation;
}

type LocationParse = Pick<QuickEntryParse, 'postcode' | 'outwardPostcode' | 'streetText' | 'townText'>;

/** Only the location part of the text, so editing the tyres or the time keeps the same key. */
export function quickEntryLocationKey(parse: LocationParse): string {
  const part = (value: string | null | undefined) => (value ? squash(value) : '');
  return JSON.stringify([part(parse.postcode), part(parse.outwardPostcode), part(parse.streetText), part(parse.townText)]);
}

export type QuickEntryLocation =
  | {
      kind: 'confirmed';
      address: string;
      center: [number, number];
      postcode: string | null;
      approximate: boolean;
      /**
       * Only on an approximate postcode-centre result: the street addresses the
       * geocoder found, offered as an optional exact pick after the price.
       */
      alternatives?: MapboxFeature[];
    }
  | { kind: 'choose'; query: string; candidates: MapboxFeature[]; postcodeFeature: MapboxFeature | null; message: string }
  | { kind: 'none'; query: string; message: string }
  | { kind: 'error'; message: string; retryable: boolean }
  | { kind: 'keep' }
  | { kind: 'missing' };

const MAX_CANDIDATES = 6;
const PICK_MESSAGE = 'Pick the customer’s address.';
const NOT_CONFIGURED = 'Address search is not configured in this build.';
const TIMEOUT_MESSAGE = 'Address search timed out. Try again.';

function squash(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function inOutward(postcode: string | null | undefined, outward: string | null): boolean {
  return !outward || (postcode ?? '').toUpperCase().startsWith(`${outward} `);
}


function houseNumberOf(streetText: string | null | undefined): string | null {
  const match = streetText ? /^\s*(\d{1,4}[A-Z]?)\b/i.exec(streetText) : null;
  return match ? match[1].toUpperCase() : null;
}

function startsWithHouse(feature: MapboxFeature, house: string | null): boolean {
  if (!house) return true;
  const name = feature.place_name.trim().toUpperCase();
  return name.startsWith(`${house} `) || name.startsWith(`${house},`);
}

/**
 * The typed street appears in the address starting on a word boundary, so
 * '5 Main Street' is never found inside '45 Main Street' (a corrected house
 * number must look the address up again). Letters and digits must follow in
 * order, but any punctuation or spacing may sit between them, so the usual
 * spelling variants still match: "Kings Road" and "King's Road", "Southbrae"
 * and "South Brae", "12 A" and "12A". The text may stop early: 'Main St'
 * matches 'Main Street'. Letter case is ignored.
 */
export function addressHasStreet(address: string, streetText: string): boolean {
  const letters = streetText.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!letters) return true;
  return new RegExp(`(?:^|[^a-z0-9])${letters.split('').join('[^a-z0-9]*')}`).test(address.toLowerCase());
}

function draftHasCoordinates(draft: AssistedChatDraft): boolean {
  return isValidCoordinate(draft.location?.lat, draft.location?.lng);
}

function sameAddressesIn(postcode: string, ...lists: MapboxFeature[][]): MapboxFeature[] {
  const seen = new Set<string>();
  const out: MapboxFeature[] = [];
  for (const feature of lists.flat()) {
    const key = feature.id || feature.place_name;
    if (seen.has(key) || classifyAddressFeature(feature) !== 'address' || extractPostcode(feature) !== postcode) continue;
    seen.add(key);
    out.push(feature);
  }
  return out;
}

/**
 * Owner's rule (6 Dec 2026): the tyre size and the postcode are enough for a
 * price. When the geocoder has no unique street address, the job is priced at
 * the postcode centre (marked approximate, as 'Use postcode centre' does). The
 * typed street stays in the address text for the driver, and the street
 * results stay on offer as an optional exact pick.
 *
 * Without a postcode feature, the centre is the mean of the geocoder's
 * addresses inside that exact postcode (a UK postcode covers a few streets).
 */
function approximateAtPostcode(
  postcode: string,
  streetText: string | null,
  postcodeFeature: MapboxFeature | null,
  sameAddresses: MapboxFeature[],
  alternatives: MapboxFeature[],
): QuickEntryLocation | null {
  let center: [number, number] | null = null;
  let source: MapboxFeature | null = null;
  if (postcodeFeature && isValidCoordinate(postcodeFeature.center?.[1], postcodeFeature.center?.[0])) {
    center = [postcodeFeature.center[0], postcodeFeature.center[1]];
    source = postcodeFeature;
  } else {
    const points = sameAddresses.filter((f) => Array.isArray(f.center) && isValidCoordinate(f.center[1], f.center[0]));
    if (points.length) {
      const lng = points.reduce((sum, f) => sum + f.center[0], 0) / points.length;
      const lat = points.reduce((sum, f) => sum + f.center[1], 0) / points.length;
      center = [lng, lat];
      source = points[0];
    }
  }
  if (!center || !source) return null;
  const base = approximatePostcodeAddress(postcode, source);
  const address = streetText ? `${streetText}, ${base}` : base;
  const picks = alternatives.slice(0, MAX_CANDIDATES);
  return {
    kind: 'confirmed',
    address,
    center,
    postcode,
    approximate: true,
    ...(picks.length ? { alternatives: picks } : {}),
  };
}

/**
 * Coordinates only ever come from a geocoder feature. A postcode feature (or
 * an explicit approximate choice) becomes the postcode centre, worded exactly
 * as LocationSection's 'Use postcode centre' does.
 */
export function confirmedFromFeature(feature: MapboxFeature, approximate: boolean): QuickEntryLocation {
  const query = feature.place_name ?? '';
  const center = feature.center;
  const lng = Array.isArray(center) ? center[0] : NaN;
  const lat = Array.isArray(center) ? center[1] : NaN;
  if (!isValidCoordinate(lat, lng)) {
    return { kind: 'none', query, message: 'The address search returned an invalid location.' };
  }
  const kind = classifyAddressFeature(feature);
  if (kind === 'postcode' || (approximate && kind === 'address')) {
    const postcode = extractPostcode(feature);
    if (!postcode) return { kind: 'none', query, message: 'Pick a street address or a full postcode.' };
    return { kind: 'confirmed', address: approximatePostcodeAddress(postcode, feature), center: [lng, lat], postcode, approximate: true };
  }
  if (kind === 'address') {
    return { kind: 'confirmed', address: feature.place_name, center: [lng, lat], postcode: extractPostcode(feature), approximate: false };
  }
  return { kind: 'none', query, message: 'Pick a street address or a full postcode.' };
}

/**
 * Resolves the Quick entry location from the parsed text. It never guesses an
 * exact address: an ambiguous result list is never auto-picked. With a full
 * postcode it prices at the postcode centre (approximate) and offers the list
 * as an optional exact pick; without one it returns 'choose'. A confirmed
 * address is never downgraded to a postcode centre. Never throws.
 */
export async function resolveQuickEntryLocation(
  parse: LocationParse,
  ctx: {
    search: AddressSearchFn;
    draft: AssistedChatDraft;
    chosen?: QuickEntryChosenLocation | null;
    lastPick?: QuickEntryLastPick | null;
  },
): Promise<QuickEntryLocation> {
  const { search, draft, chosen, lastPick } = ctx;
  const postcode = parse.postcode?.trim() || null;
  const outward = postcode ? null : parse.outwardPostcode?.trim().toUpperCase() || null;
  const streetText = parse.streetText?.trim() || null;
  const townText = parse.townText?.trim() || null;
  const location = draft.location;

  // (0) The admin picked a candidate: no network call.
  if (chosen) return confirmedFromFeature(chosen.feature, chosen.approximate);

  // (1) Nothing location-like in the text. An incomplete postcode outside the
  // draft's postcode district never keeps the old coordinates.
  if (!postcode && !streetText) {
    return draftHasCoordinates(draft) && inOutward(location.postcode, outward) ? { kind: 'keep' } : { kind: 'missing' };
  }

  // (2a) The admin already picked this address for the same location text.
  if (lastPick && lastPick.key === quickEntryLocationKey(parse) && draftHasCoordinates(draft) && location.status === 'received') {
    const picked = confirmedFromFeature(lastPick.chosen.feature, lastPick.chosen.approximate);
    if (
      picked.kind === 'confirmed' &&
      picked.address === location.address &&
      picked.center[0] === location.lng &&
      picked.center[1] === location.lat
    ) {
      return { kind: 'keep' };
    }
  }

  // (2b) Never downgrade a confirmed address that already matches the text.
  const address = squash(location.address ?? '');
  if (
    draftHasCoordinates(draft) &&
    location.status === 'received' &&
    (postcode
      ? (location.postcode ?? null) === postcode
      : inOutward(location.postcode, outward) && (!townText || address.includes(squash(townText)))) &&
    (!streetText || addressHasStreet(location.address ?? '', streetText))
  ) {
    return { kind: 'keep' };
  }

  try {
    // (3) Postcode and street.
    if (postcode && streetText) {
      const postcodeResults = await search(postcode);
      const postcodeFeature =
        postcodeResults.find((f) => classifyAddressFeature(f) === 'postcode' && extractPostcode(f) === postcode) ?? null;
      const query = `${streetText}, ${postcode}`;
      let addresses: MapboxFeature[];
      try {
        addresses = await search(
          query,
          postcodeFeature ? { addressesOnly: true, proximity: postcodeFeature.center } : { addressesOnly: true },
        );
      } catch (error) {
        // The street lookup failed but the postcode was found: its centre still gives a price.
        const fallback = postcodeFeature
          ? approximateAtPostcode(postcode, streetText, postcodeFeature, sameAddressesIn(postcode, postcodeResults), [])
          : null;
        if (fallback) return fallback;
        throw error;
      }
      const house = houseNumberOf(streetText);
      const matches = addresses.filter((f) => extractPostcode(f) === postcode && startsWithHouse(f, house));
      // Without a typed house number a single result is never an exact address.
      if (house && matches.length === 1) return confirmedFromFeature(matches[0], false);
      // No unique street address: the postcode alone still gives a price. The optional
      // exact picks are only addresses inside the typed postcode, never another area.
      const approx = approximateAtPostcode(postcode, streetText, postcodeFeature,
        sameAddressesIn(postcode, postcodeResults, addresses), sameAddressesIn(postcode, addresses));
      if (approx) return approx;
      // The postcode itself was not found: offer what the street search found elsewhere.
      if (addresses.length) {
        return { kind: 'choose', query, candidates: addresses.slice(0, MAX_CANDIDATES), postcodeFeature, message: PICK_MESSAGE };
      }
      return { kind: 'none', query, message: `Postcode ${postcode} was not found. Check it and press again.` };
    }

    // (4) Postcode only: the exact postcode feature gives the postcode centre;
    // without one, the centre of the addresses inside that postcode does.
    if (postcode) {
      const results = await search(postcode);
      const postcodeFeature =
        results.find((f) => classifyAddressFeature(f) === 'postcode' && extractPostcode(f) === postcode) ?? null;
      if (postcodeFeature) return confirmedFromFeature(postcodeFeature, true);
      const sameAddresses = sameAddressesIn(postcode, results);
      const approx = approximateAtPostcode(postcode, null, null, sameAddresses, sameAddresses);
      if (approx) return approx;
      return { kind: 'none', query: postcode, message: `Postcode ${postcode} was not found. Check it and press again.` };
    }

    // (5) Street only (with an optional town).
    const query = townText ? `${streetText}, ${townText}` : streetText!;
    const results = (await search(query)).filter((f) => classifyAddressFeature(f) === 'address');
    const house = houseNumberOf(streetText);
    const only = results.length === 1 ? results[0] : null;
    // Auto-confirmed only with a typed house number, inside a typed postcode
    // district and town; anything else is offered for the admin to pick.
    if (
      only &&
      house &&
      startsWithHouse(only, house) &&
      inOutward(extractPostcode(only), outward) &&
      (!townText || squash(only.place_name ?? '').includes(squash(townText)))
    ) {
      return confirmedFromFeature(only, false);
    }
    if (results.length) {
      return { kind: 'choose', query, candidates: results.slice(0, MAX_CANDIDATES), postcodeFeature: null, message: PICK_MESSAGE };
    }
    return { kind: 'none', query, message: 'No matching street address. Add the full postcode.' };
  } catch (error) {
    // (6) A failed lookup changes nothing.
    // Checked by name, not instanceof, so it also holds across JS realms.
    const known = error as { name?: unknown; message?: unknown } | null;
    const message =
      known && known.name === 'AddressSearchError' && typeof known.message === 'string' && known.message
        ? known.message
        : 'Address search failed.';
    return { kind: 'error', message, retryable: message !== NOT_CONFIGURED };
  }
}

/**
 * The street addresses offered after a postcode-centre price, remembered so a
 * later run that keeps that location ('Size is correct', a re-press, a tyre
 * edit) still offers them. Tied to the location text and the draft address.
 */
export interface QuickEntryExactPicks {
  key: string;
  address: string;
  alternatives: MapboxFeature[];
}

type QuickEntryOutcomeLike = { status: string; parse?: LocationParse; location?: QuickEntryLocation } | null | undefined;

/** A newly resolved location replaces the remembered picks; any other outcome leaves them. */
export function rememberQuickEntryExactPicks(
  previous: QuickEntryExactPicks | null,
  outcome: QuickEntryOutcomeLike,
): QuickEntryExactPicks | null {
  const location = outcome?.location;
  if (!outcome?.parse || !location || location.kind !== 'confirmed') return previous;
  return location.approximate && location.alternatives?.length
    ? { key: quickEntryLocationKey(outcome.parse), address: location.address, alternatives: location.alternatives.slice(0, MAX_CANDIDATES) }
    : null;
}

/** The optional exact picks for a priced result: its own, or the remembered ones while the draft still holds that address. */
export function selectQuickEntryExactPicks(
  outcome: QuickEntryOutcomeLike,
  draftAddress: string | null | undefined,
  remembered: QuickEntryExactPicks | null,
): MapboxFeature[] {
  if (!outcome || outcome.status !== 'priced' || !outcome.parse || !outcome.location) return [];
  const location = outcome.location;
  if (location.kind === 'confirmed') {
    return location.approximate ? (location.alternatives ?? []).slice(0, MAX_CANDIDATES) : [];
  }
  if (
    location.kind === 'keep' &&
    remembered &&
    remembered.address === (draftAddress ?? '') &&
    remembered.key === quickEntryLocationKey(outcome.parse)
  ) {
    return remembered.alternatives;
  }
  return [];
}

/**
 * Rejects with AddressSearchError after `ms`. The underlying request has no
 * AbortSignal, so it keeps running but its late result is ignored.
 */
export function withSearchTimeout(search: AddressSearchFn, ms = 10_000): AddressSearchFn {
  return (query, options) =>
    new Promise<MapboxFeature[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new AddressSearchError(TIMEOUT_MESSAGE)), ms);
      Promise.resolve()
        .then(() => search(query, options))
        .then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
    });
}
