/**
 * Approximate visitor location for the first-party visitor analytics.
 *
 * Vercel works out the location at its edge and attaches it to every request
 * as headers, so the visitor's IP address is never sent to another company to
 * look it up. Away from Vercel (local development, tests) the headers are
 * missing and both values are null.
 *
 * Header reference: https://vercel.com/docs/headers/request-headers
 */

export type VisitorGeo = {
  city: string | null;
  country: string | null;
};

const CITY_HEADER = 'x-vercel-ip-city';
const COUNTRY_HEADER = 'x-vercel-ip-country';

// site_visitors.city is varchar(100) and site_visitors.country is varchar(50).
const CITY_MAX_LENGTH = 100;
const COUNTRY_MAX_LENGTH = 50;

let regionNames: Intl.DisplayNames | undefined;

/** "GB" -> "United Kingdom": staff read this value, and older rows hold names. */
function countryNameFromCode(code: string): string {
  try {
    regionNames ??= new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' });
    return regionNames.of(code) || code;
  } catch {
    return code;
  }
}

function cleanText(value: string, maxLength: number): string | null {
  let text = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    // Control characters carry no meaning here, and Postgres rejects a NUL.
    text += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : char;
  }

  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return null;

  // The columns count characters, not UTF-16 units.
  return Array.from(compact).slice(0, maxLength).join('').trimEnd();
}

function cityFromHeader(value: string | null): string | null {
  if (!value) return null;

  // Vercel percent-encodes the city ("Newton%20Mearns").
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Keep original value when decoding fails
  }

  return cleanText(decoded, CITY_MAX_LENGTH);
}

function countryFromHeader(value: string | null): string | null {
  // Vercel sends a two-letter ISO 3166-1 code.
  const code = value?.trim();
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return null;

  return cleanText(countryNameFromCode(code.toUpperCase()), COUNTRY_MAX_LENGTH);
}

export function visitorGeoFromHeaders(headers: Pick<Headers, 'get'>): VisitorGeo {
  return {
    city: cityFromHeader(headers.get(CITY_HEADER)),
    country: countryFromHeader(headers.get(COUNTRY_HEADER)),
  };
}
