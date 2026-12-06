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
  | { kind: 'confirmed'; address: string; center: [number, number]; postcode: string | null; approximate: boolean }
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

function draftHasCoordinates(draft: AssistedChatDraft): boolean {
  return isValidCoordinate(draft.location?.lat, draft.location?.lng);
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
 * Resolves the Quick entry location from the parsed text. It never guesses:
 * an ambiguous result list is returned as 'choose', never auto-picked, and a
 * confirmed address is never downgraded to a postcode centre. Never throws.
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
    (!streetText || address.includes(squash(streetText)))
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
      const addresses = await search(
        query,
        postcodeFeature ? { addressesOnly: true, proximity: postcodeFeature.center } : { addressesOnly: true },
      );
      const house = houseNumberOf(streetText);
      const matches = addresses.filter((f) => extractPostcode(f) === postcode && startsWithHouse(f, house));
      // Without a typed house number a single result is never an exact address.
      if (house && matches.length === 1) return confirmedFromFeature(matches[0], false);
      if (addresses.length) {
        return { kind: 'choose', query, candidates: addresses.slice(0, MAX_CANDIDATES), postcodeFeature, message: PICK_MESSAGE };
      }
      if (postcodeFeature) {
        return {
          kind: 'choose',
          query,
          candidates: [],
          postcodeFeature,
          message: `Street not found in ${postcode}. Use the postcode centre or fix the street.`,
        };
      }
      return { kind: 'none', query, message: `Postcode ${postcode} was not found. Check it and press again.` };
    }

    // (4) Postcode only: the exact postcode feature gives the postcode centre.
    if (postcode) {
      const results = await search(postcode);
      const postcodeFeature =
        results.find((f) => classifyAddressFeature(f) === 'postcode' && extractPostcode(f) === postcode) ?? null;
      if (postcodeFeature) return confirmedFromFeature(postcodeFeature, true);
      const sameAddresses = results.filter((f) => classifyAddressFeature(f) === 'address' && extractPostcode(f) === postcode);
      if (sameAddresses.length) {
        return { kind: 'choose', query: postcode, candidates: sameAddresses.slice(0, MAX_CANDIDATES), postcodeFeature: null, message: PICK_MESSAGE };
      }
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
