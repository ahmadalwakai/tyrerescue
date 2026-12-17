export interface MapboxFeature {
  id: string;
  place_name: string;
  center: [number, number];
  /** Mapbox v5 feature types, e.g. ['address'] or ['postcode']. */
  place_type?: string[];
  /** The feature's own name; for a postcode feature this is the postcode. */
  text?: string;
  context?: Array<{ id?: string; text?: string }>;
}

interface MapboxResponse {
  features?: MapboxFeature[];
}

export type AddressSuggestionKind = 'address' | 'postcode';

/** Thrown when address search itself failed, as opposed to finding nothing. */
export class AddressSearchError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = 'AddressSearchError';
  }
}

const DEFAULT_PROXIMITY: [number, number] = [-4.2518, 55.8617];
const FULL_UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;

export function getMapboxToken(): string | null {
  const token = process.env.EXPO_PUBLIC_MAPBOX_TOKEN?.trim();
  return token || null;
}

export function isFullUkPostcode(value: string | null | undefined): boolean {
  return Boolean(value && FULL_UK_POSTCODE.test(value.trim()));
}

export function formatUkPostcode(value: string): string {
  const compact = value.replace(/\s+/g, '').toUpperCase();
  return compact.length > 3 ? `${compact.slice(0, -3)} ${compact.slice(-3)}` : compact;
}

/**
 * Only a street address or a full postcode is a usable fitting location.
 * Cities, districts ("G40") and other areas resolve to a centre point that
 * can be miles from the customer, so they are never offered.
 */
export function classifyAddressFeature(feature: MapboxFeature): AddressSuggestionKind | null {
  const types = feature.place_type ?? [];
  if (types.includes('address')) return 'address';
  if (types.includes('postcode')) {
    const name = feature.text ?? feature.place_name.split(',')[0] ?? '';
    return isFullUkPostcode(name) ? 'postcode' : null;
  }
  return null;
}

export function usableAddressFeatures(features: MapboxFeature[]): MapboxFeature[] {
  return features.filter((feature) => classifyAddressFeature(feature) !== null);
}

export interface AddressSearchOptions {
  /** Restrict to street addresses (used once a postcode has been chosen). */
  addressesOnly?: boolean;
  /** Bias results towards this [lng, lat]. */
  proximity?: [number, number];
}

export async function searchMapboxAddress(query: string, options: AddressSearchOptions = {}): Promise<MapboxFeature[]> {
  const trimmed = query.trim();
  if (trimmed.length < 3) return [];
  const token = getMapboxToken();
  if (!token) throw new AddressSearchError('Address search is not configured in this build.');

  const [lng, lat] = options.proximity ?? DEFAULT_PROXIMITY;
  const types = options.addressesOnly ? 'address' : 'address,postcode';
  const response = await fetch(
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(trimmed)}.json` +
      `?country=gb&types=${types}&proximity=${lng},${lat}&language=en&limit=8&autocomplete=true` +
      `&access_token=${encodeURIComponent(token)}`,
  );

  if (!response.ok) {
    throw new AddressSearchError(
      response.status === 429 ? 'Address search is busy. Wait a moment and try again.' : 'Address search failed.',
      response.status,
    );
  }
  let data: MapboxResponse;
  try {
    data = (await response.json()) as MapboxResponse;
  } catch {
    throw new AddressSearchError('Address search returned an unreadable response.', response.status);
  }
  const usable = usableAddressFeatures(data.features ?? []);
  if (options.addressesOnly) {
    const addresses = usable.filter((f) => classifyAddressFeature(f) === 'address');
    return options.proximity ? nearScopedAddresses(addresses, options.proximity, postcodeInQuery(trimmed)) : addresses.slice(0, 6);
  }
  // A typed full postcode should not also offer look-alikes in other areas
  // (G2 1DU also matched G33 1DU, G81 1DU, ML1 1DU...).
  if (isFullUkPostcode(trimmed)) {
    const wanted = formatUkPostcode(trimmed);
    const exact = usable.filter((f) => extractPostcode(f) === wanted);
    if (exact.length) return exact.slice(0, 6);
  }
  return usable.slice(0, 6);
}

const SCOPED_SEARCH_RADIUS_KM = 3;

function postcodeInQuery(query: string): string | null {
  const last = query.split(',').pop()?.trim() ?? '';
  return isFullUkPostcode(last) ? formatUkPostcode(last) : null;
}

export function distanceKm([lng1, lat1]: [number, number], [lng2, lat2]: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

/** Inside a chosen postcode: same postcode first, then nearest; nothing far away. */
function nearScopedAddresses(features: MapboxFeature[], centre: [number, number], postcode: string | null): MapboxFeature[] {
  return features
    .map((feature) => ({ feature, km: distanceKm(centre, feature.center), same: postcode !== null && extractPostcode(feature) === postcode }))
    .filter((entry) => entry.km <= SCOPED_SEARCH_RADIUS_KM)
    .sort((a, b) => Number(b.same) - Number(a.same) || a.km - b.km)
    .map((entry) => entry.feature)
    .slice(0, 6);
}

export function extractPostcode(feature: MapboxFeature): string | null {
  // A postcode result carries its own postcode in `text`, not in `context`.
  if (feature.place_type?.includes('postcode') && isFullUkPostcode(feature.text)) {
    return formatUkPostcode(feature.text!);
  }
  const fromContext = feature.context?.find((entry) => entry.id?.startsWith('postcode'))?.text;
  if (fromContext) return isFullUkPostcode(fromContext) ? formatUkPostcode(fromContext) : fromContext;
  const fromName = feature.place_name.split(',').map((part) => part.trim()).find((part) => isFullUkPostcode(part));
  return fromName ? formatUkPostcode(fromName) : null;
}

const UK_POSTCODE_IN_TEXT = /(?:^|[^A-Z0-9])([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})(?=$|[^A-Z0-9])/i;

/**
 * A full UK postcode typed in the address box, and the rest of the text
 * (house number and street). Null when no full postcode was typed.
 */
export function splitTypedPostcode(text: string): { postcode: string; rest: string } | null {
  const match = UK_POSTCODE_IN_TEXT.exec(text);
  if (!match) return null;
  const postcode = formatUkPostcode(`${match[1]}${match[2]}`);
  const start = match.index + match[0].indexOf(match[1]);
  const rest = `${text.slice(0, start)} ${text.slice(match.index + match[0].length)}`
    .replace(/[\s,]+/g, ' ')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .trim();
  return { postcode, rest };
}

/** The search result that is exactly this postcode, if any. */
export function postcodeFeatureFor(postcode: string, results: MapboxFeature[]): MapboxFeature | null {
  return results.find((feature) => classifyAddressFeature(feature) === 'postcode' && extractPostcode(feature) === postcode) ?? null;
}

/** Text saved as the address when the operator accepts a postcode centre. */
export function approximatePostcodeAddress(postcode: string, feature: MapboxFeature): string {
  const area = feature.place_name.split(',').slice(1, 2).join('').trim();
  return `${postcode}${area ? `, ${area}` : ''} (postcode centre, house number not confirmed)`;
}
