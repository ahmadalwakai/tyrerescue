/**
 * Client-side address autocomplete (Mapbox geocoding v5) for booking forms.
 *
 * Only a street address or a full postcode is a usable fitting location.
 * Cities and postcode districts ("G40") resolve to a centre point that can be
 * miles from the customer, so they are never offered. A full postcode is the
 * centre of up to ~100 homes, so forms should ask for the house number inside
 * it (see `searchAddressSuggestions(..., { withinPostcode })`).
 *
 * Mirrors assisted-chat-app/src/lib/mapbox.ts (separate package).
 */

export interface AddressFeature {
  id: string;
  place_name: string;
  center: [number, number];
  place_type?: string[];
  text?: string;
  context?: Array<{ id?: string; text?: string }>;
}

export type AddressSuggestionKind = 'address' | 'postcode';

export class AddressSearchError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = 'AddressSearchError';
  }
}

const DEFAULT_PROXIMITY: [number, number] = [-4.2518, 55.8617];
const FULL_UK_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;
const SCOPED_SEARCH_RADIUS_KM = 3;
export const MIN_ADDRESS_QUERY_LENGTH = 3;

export function isFullUkPostcode(value: string | null | undefined): boolean {
  return Boolean(value && FULL_UK_POSTCODE.test(value.trim()));
}

export function formatUkPostcode(value: string): string {
  const compact = value.replace(/\s+/g, '').toUpperCase();
  return compact.length > 3 ? `${compact.slice(0, -3)} ${compact.slice(-3)}` : compact;
}

export function classifyAddressFeature(feature: AddressFeature): AddressSuggestionKind | null {
  const types = feature.place_type ?? [];
  if (types.includes('address')) return 'address';
  if (types.includes('postcode')) {
    const name = feature.text ?? feature.place_name.split(',')[0] ?? '';
    return isFullUkPostcode(name) ? 'postcode' : null;
  }
  return null;
}

export function extractPostcode(feature: AddressFeature): string | null {
  if (feature.place_type?.includes('postcode') && isFullUkPostcode(feature.text)) {
    return formatUkPostcode(feature.text!);
  }
  const fromContext = feature.context?.find((entry) => entry.id?.startsWith('postcode'))?.text;
  if (fromContext) return isFullUkPostcode(fromContext) ? formatUkPostcode(fromContext) : fromContext;
  const fromName = feature.place_name.split(',').map((part) => part.trim()).find((part) => isFullUkPostcode(part));
  return fromName ? formatUkPostcode(fromName) : null;
}

export function distanceKm([lng1, lat1]: [number, number], [lng2, lat2]: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

/** Text saved as the address when someone accepts a postcode centre. */
/**
 * The address text to send when no point was chosen. A house number and street
 * typed inside a chosen postcode keeps that postcode, so the server looks it
 * up in the right place rather than anywhere in the UK.
 */
export function addressWithScopedPostcode(text: string, lat: number | null, postcode: string | null | undefined): string {
  const typed = text.trim();
  if (lat !== null || !postcode || !typed) return text;
  const compact = (value: string) => value.replace(/\s+/g, '').toUpperCase();
  if (compact(typed).includes(compact(postcode))) return text;
  return `${typed}, ${postcode}`;
}

export function approximatePostcodeAddress(postcode: string, feature: AddressFeature): string {
  const area = feature.place_name.split(',').slice(1, 2).join('').trim();
  return `${postcode}${area ? `, ${area}` : ''} (postcode centre, house number not confirmed)`;
}

export interface AddressSearchOptions {
  token: string | null | undefined;
  /** Search for street addresses inside this already-chosen postcode. */
  withinPostcode?: { postcode: string; center: [number, number] } | null;
  fetchImpl?: typeof fetch;
}

export async function searchAddressSuggestions(query: string, options: AddressSearchOptions): Promise<AddressFeature[]> {
  const trimmed = query.trim();
  if (trimmed.length < MIN_ADDRESS_QUERY_LENGTH) return [];
  const token = options.token?.trim();
  if (!token) throw new AddressSearchError('Address search is not available right now.');
  const scope = options.withinPostcode ?? null;
  const text = scope ? `${trimmed}, ${scope.postcode}` : trimmed;
  const [lng, lat] = scope?.center ?? DEFAULT_PROXIMITY;
  const doFetch = options.fetchImpl ?? fetch;

  const response = await doFetch(
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(text)}.json` +
      `?country=gb&types=${scope ? 'address' : 'address,postcode'}&proximity=${lng},${lat}` +
      `&language=en&limit=8&autocomplete=true&access_token=${encodeURIComponent(token)}`,
  );
  if (!response.ok) {
    throw new AddressSearchError(
      response.status === 429 ? 'Address search is busy. Please wait a moment and try again.' : 'Address search failed. Please try again.',
      response.status,
    );
  }
  let data: { features?: AddressFeature[] };
  try {
    data = await response.json();
  } catch {
    throw new AddressSearchError('Address search failed. Please try again.', response.status);
  }
  const usable = (data.features ?? []).filter((feature) => classifyAddressFeature(feature) !== null);

  if (scope) {
    return usable
      .filter((feature) => classifyAddressFeature(feature) === 'address')
      .map((feature) => ({ feature, km: distanceKm(scope.center, feature.center), same: extractPostcode(feature) === scope.postcode }))
      .filter((entry) => entry.km <= SCOPED_SEARCH_RADIUS_KM)
      .sort((a, b) => Number(b.same) - Number(a.same) || a.km - b.km)
      .map((entry) => entry.feature)
      .slice(0, 6);
  }
  if (isFullUkPostcode(trimmed)) {
    const wanted = formatUkPostcode(trimmed);
    const exact = usable.filter((feature) => extractPostcode(feature) === wanted);
    if (exact.length) return exact.slice(0, 6);
  }
  return usable.slice(0, 6);
}
