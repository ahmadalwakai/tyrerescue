/**
 * Mapbox service utilities
 * Server-side geocoding and directions APIs
 */

import { GARAGE_LOCATION } from '@/lib/garage';

const MAPBOX_BASE_URL = 'https://api.mapbox.com';

interface GeocodingResult {
  center: [number, number]; // [longitude, latitude]
  placeName: string;
  text: string;
  context: Array<{
    id: string;
    text: string;
  }>;
}

interface DirectionsResult {
  distance: number; // meters
  duration: number; // seconds
  geometry: {
    coordinates: Array<[number, number]>;
  };
}

/**
 * Structured distance result with full metadata for auditability.
 * Records which provider was used, which origin point, and why.
 */
export interface DistanceResult {
  /** Operational route distance from the chosen service origin. */
  distanceMiles: number;
  durationMinutes: number | null;
  distanceProvider: 'mapbox' | 'haversine';
  distanceSource: 'driver' | 'garage';
  /**
   * Distance used for quote pricing. Driver-origin routing can be useful for
   * ETA, but quotes must not become artificially cheap when a driver happens
   * to be near a distant city.
   */
  pricingDistanceMiles: number;
  pricingDistanceSource: 'driver' | 'garage' | 'garage_floor';
  garageDistanceMiles: number;
  garageDurationMinutes: number | null;
  distanceFloorApplied: boolean;
  originLat: number;
  originLng: number;
  destLat: number;
  destLng: number;
  distanceMeters: number | null;
  durationSeconds: number | null;
  fallbackReason: string | null;
  selectedDriverId: string | null;
  originLabel?: string;
}

export interface DistanceOrigin {
  lat: number;
  lng: number;
  label?: string;
}

/**
 * Forward geocoding - address to coordinates
 */
export async function geocodeAddress(
  address: string
): Promise<GeocodingResult | null> {
  const token = getMapboxAccessToken();
  if (!token) {
    throw new Error('Missing Mapbox access token environment variable');
  }

  const encodedAddress = encodeURIComponent(address);
  const url = `${MAPBOX_BASE_URL}/geocoding/v5/mapbox.places/${encodedAddress}.json?access_token=${token}&country=GB&limit=1`;

  const response = await fetch(url);

  if (!response.ok) {
    console.error('Geocoding failed:', response.statusText);
    return null;
  }

  const data = await response.json();

  if (!data.features || data.features.length === 0) {
    return null;
  }

  const feature = data.features[0];
  return {
    center: feature.center,
    placeName: feature.place_name,
    text: feature.text,
    context: feature.context || [],
  };
}

/**
 * Reverse geocoding - coordinates to address
 */
export async function reverseGeocode(
  lng: number,
  lat: number
): Promise<GeocodingResult | null> {
  const token = getMapboxAccessToken();
  if (!token) {
    throw new Error('Missing Mapbox access token environment variable');
  }

  const url = `${MAPBOX_BASE_URL}/geocoding/v5/mapbox.places/${lng},${lat}.json?access_token=${token}&country=GB&limit=1`;

  const response = await fetch(url);

  if (!response.ok) {
    console.error('Reverse geocoding failed:', response.statusText);
    return null;
  }

  const data = await response.json();

  if (!data.features || data.features.length === 0) {
    return null;
  }

  const feature = data.features[0];
  return {
    center: feature.center,
    placeName: feature.place_name,
    text: feature.text,
    context: feature.context || [],
  };
}

/**
 * Get driving directions and distance between two points.
 * Hard 8-second timeout prevents the quote API from hanging on Mapbox.
 */
const MAPBOX_TIMEOUT_MS = 8_000;

/** Warn once if token looks like a placeholder */
let _tokenWarned = false;
function isPlaceholderToken(token: string): boolean {
  return token.length < 20 || /^sk\.x+$/i.test(token) || /your-.*token/i.test(token);
}

function warnIfPlaceholderToken(name: string, token: string): boolean {
  const isPlaceholder = isPlaceholderToken(token);
  if (isPlaceholder && !_tokenWarned) {
    console.warn(`[MAPBOX] ${name} appears to be a placeholder — trying the next configured token`);
    _tokenWarned = true;
  }
  return isPlaceholder;
}

function getMapboxAccessToken(): string | null {
  const candidates = [
    ['MAPBOX_SECRET_TOKEN', process.env.MAPBOX_SECRET_TOKEN],
    ['NEXT_PUBLIC_MAPBOX_TOKEN', process.env.NEXT_PUBLIC_MAPBOX_TOKEN],
    ['EXPO_PUBLIC_MAPBOX_TOKEN', process.env.EXPO_PUBLIC_MAPBOX_TOKEN],
    ['MAPBOX_TOKEN', process.env.MAPBOX_TOKEN],
  ] as const;

  for (const [name, raw] of candidates) {
    const token = raw?.trim();
    if (!token) continue;
    if (warnIfPlaceholderToken(name, token)) continue;
    return token;
  }

  return null;
}

export async function getDirections(
  origin: { lng: number; lat: number },
  destination: { lng: number; lat: number }
): Promise<DirectionsResult | null> {
  const token = getMapboxAccessToken();
  if (!token) {
    throw new Error('Missing Mapbox access token environment variable');
  }

  const url = (profile: 'driving-traffic' | 'driving') =>
    `${MAPBOX_BASE_URL}/directions/v5/mapbox/${profile}/${origin.lng},${origin.lat};${destination.lng},${destination.lat}?access_token=${token}&geometries=geojson&overview=full`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), MAPBOX_TIMEOUT_MS);

    // Live traffic for "now". The plain driving profile ignores traffic and
    // time of day and often picks a longer route than a driver would take,
    // which overstated quote distances and ETAs. It stays as the fallback.
    let response: Response;
    try {
      response = await fetch(url('driving-traffic'), { signal: controller.signal });
      if (!response.ok) response = await fetch(url('driving'), { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      console.error('Directions request failed:', response.statusText);
      return null;
    }

    const data = await response.json();

    if (!data.routes || data.routes.length === 0) {
      return null;
    }

    const route = data.routes[0];
    return {
      distance: route.distance,
      duration: route.duration,
      geometry: route.geometry,
    };
  } catch (err) {
    console.error('Directions request failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Convert meters to miles
 */
export function metersToMiles(meters: number): number {
  return meters * 0.000621371;
}

/**
 * Convert seconds to minutes
 */
export function secondsToMinutes(seconds: number): number {
  return Math.round(seconds / 60);
}

/**
 * Calculate driving distance in miles between two points
 */
export async function getDrivingDistanceMiles(
  origin: { lng: number; lat: number },
  destination: { lng: number; lat: number }
): Promise<{ distanceMiles: number; durationMinutes: number } | null> {
  const directions = await getDirections(origin, destination);

  if (!directions) {
    return null;
  }

  return {
    distanceMiles: Math.round(metersToMiles(directions.distance) * 100) / 100,
    durationMinutes: secondsToMinutes(directions.duration),
  };
}

/**
 * Calculate straight-line distance (Haversine formula)
 * Used as a fallback when directions API is unavailable
 */
export function haversineDistanceMiles(
  point1: { lat: number; lng: number },
  point2: { lat: number; lng: number }
): number {
  const R = 3959; // Earth's radius in miles

  const dLat = ((point2.lat - point1.lat) * Math.PI) / 180;
  const dLng = ((point2.lng - point1.lng) * Math.PI) / 180;

  const lat1Rad = (point1.lat * Math.PI) / 180;
  const lat2Rad = (point2.lat * Math.PI) / 180;

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1Rad) * Math.cos(lat2Rad);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c * 100) / 100;
}

/** Maximum candidates per type to try via Mapbox directions API */
const MAX_MAPBOX_CANDIDATES = 3;

async function resolveGarageDistanceForPricing(customer: {
  lat: number;
  lng: number;
}, origin: DistanceOrigin = GARAGE_LOCATION): Promise<{
  distanceMiles: number;
  durationMinutes: number | null;
  provider: 'mapbox' | 'haversine';
  distanceMeters: number | null;
  durationSeconds: number | null;
}> {
  let garageDirections: DirectionsResult | null = null;
  try {
    garageDirections = await getDirections(
      { lng: origin.lng, lat: origin.lat },
      { lng: customer.lng, lat: customer.lat },
    );
  } catch {
    garageDirections = null;
  }

  if (garageDirections) {
    return {
      distanceMiles: Math.round(metersToMiles(garageDirections.distance) * 100) / 100,
      durationMinutes: secondsToMinutes(garageDirections.duration),
      provider: 'mapbox',
      distanceMeters: garageDirections.distance,
      durationSeconds: garageDirections.duration,
    };
  }

  const hvDist = haversineDistanceMiles(origin, customer) * 1.3;
  return {
    distanceMiles: Math.round(hvDist * 100) / 100,
    durationMinutes: null,
    provider: 'haversine',
    distanceMeters: null,
    durationSeconds: null,
  };
}

export async function resolveDistanceFromOrigin(
  customer: { lat: number; lng: number },
  origin: DistanceOrigin,
  fallbackReason = 'Using configured pricing origin',
): Promise<DistanceResult> {
  const originDistance = await resolveGarageDistanceForPricing(customer, origin);

  return {
    distanceMiles: originDistance.distanceMiles,
    durationMinutes: originDistance.durationMinutes,
    distanceProvider: originDistance.provider,
    distanceSource: 'garage',
    pricingDistanceMiles: originDistance.distanceMiles,
    pricingDistanceSource: 'garage',
    garageDistanceMiles: originDistance.distanceMiles,
    garageDurationMinutes: originDistance.durationMinutes,
    distanceFloorApplied: false,
    originLat: origin.lat,
    originLng: origin.lng,
    destLat: customer.lat,
    destLng: customer.lng,
    distanceMeters: originDistance.distanceMeters,
    durationSeconds: originDistance.durationSeconds,
    fallbackReason,
    selectedDriverId: null,
    originLabel: origin.label,
  };
}

function withGaragePricingFloor(
  result: Omit<
    DistanceResult,
    | 'pricingDistanceMiles'
    | 'pricingDistanceSource'
    | 'garageDistanceMiles'
    | 'garageDurationMinutes'
    | 'distanceFloorApplied'
  >,
  garage: {
    distanceMiles: number;
    durationMinutes: number | null;
  },
): DistanceResult {
  const floorApplied = garage.distanceMiles > result.distanceMiles;
  return {
    ...result,
    pricingDistanceMiles: floorApplied ? garage.distanceMiles : result.distanceMiles,
    pricingDistanceSource: floorApplied
      ? 'garage_floor'
      : result.distanceSource,
    garageDistanceMiles: garage.distanceMiles,
    garageDurationMinutes: garage.durationMinutes,
    distanceFloorApplied: floorApplied,
  };
}

/**
 * Resolve the best origin-to-customer distance using the fallback chain:
 *   1. Nearest online driver (by driving time)
 *   2. Garage fallback (3, 10 Gateside St, Glasgow G31 1PD)
 *
 * Driver candidates are pre-sorted by haversine (cheap) and
 * only the closest N are checked via Mapbox **in parallel** to keep
 * worst-case latency to a single timeout window (~8s) instead of N × 8s.
 * If all Mapbox calls fail for available drivers, haversine × 1.3 is used.
 * If no drivers are available, the garage origin is used.
 */
export async function resolveDistance(
  customer: { lat: number; lng: number },
  driverCandidates: Array<{ id: string; lat: number; lng: number }>,
): Promise<DistanceResult> {
  // --- Phase 1: Try drivers (parallel) ---
  const sortedDrivers = [...driverCandidates]
    .sort((a, b) =>
      haversineDistanceMiles(a, customer) - haversineDistanceMiles(b, customer)
    )
    .slice(0, MAX_MAPBOX_CANDIDATES);

  if (sortedDrivers.length > 0) {
    const results = await Promise.allSettled(
      sortedDrivers.map(d =>
        getDirections(
          { lng: d.lng, lat: d.lat },
          { lng: customer.lng, lat: customer.lat },
        ).then(dirs => dirs ? { driver: d, dirs } : null),
      ),
    );

    let bestDriver: DistanceResult | null = null;
    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const { driver: d, dirs } = r.value;
      const miles = Math.round(metersToMiles(dirs.distance) * 100) / 100;
      const mins = secondsToMinutes(dirs.duration);
      if (!bestDriver || mins < (bestDriver.durationMinutes ?? Infinity)) {
        bestDriver = {
          distanceMiles: miles,
          durationMinutes: mins,
          distanceProvider: 'mapbox',
          distanceSource: 'driver',
          pricingDistanceMiles: miles,
          pricingDistanceSource: 'driver',
          garageDistanceMiles: miles,
          garageDurationMinutes: null,
          distanceFloorApplied: false,
          originLat: d.lat,
          originLng: d.lng,
          destLat: customer.lat,
          destLng: customer.lng,
          distanceMeters: dirs.distance,
          durationSeconds: dirs.duration,
          fallbackReason: null,
          selectedDriverId: d.id,
        };
      }
    }
    if (bestDriver) {
      const garage = await resolveGarageDistanceForPricing(customer);
      return withGaragePricingFloor(bestDriver, garage);
    }

    // Haversine fallback for nearest driver
    const d = sortedDrivers[0];
    const hvDist = haversineDistanceMiles(d, customer) * 1.3;
    const driverFallback: DistanceResult = {
      distanceMiles: Math.round(hvDist * 100) / 100,
      durationMinutes: null,
      distanceProvider: 'haversine',
      distanceSource: 'driver',
      pricingDistanceMiles: Math.round(hvDist * 100) / 100,
      pricingDistanceSource: 'driver' as const,
      garageDistanceMiles: Math.round(hvDist * 100) / 100,
      garageDurationMinutes: null,
      distanceFloorApplied: false,
      originLat: d.lat,
      originLng: d.lng,
      destLat: customer.lat,
      destLng: customer.lng,
      distanceMeters: null,
      durationSeconds: null,
      fallbackReason: 'Mapbox directions unavailable for drivers',
      selectedDriverId: d.id,
    };
    const garage = await resolveGarageDistanceForPricing(customer);
    return withGaragePricingFloor(driverFallback, garage);
  }

  // --- Phase 2: Garage fallback ---
  const garage = await resolveGarageDistanceForPricing(customer);

  if (garage.provider === 'mapbox') {
    return {
      distanceMiles: garage.distanceMiles,
      durationMinutes: garage.durationMinutes,
      distanceProvider: 'mapbox',
      distanceSource: 'garage',
      pricingDistanceMiles: garage.distanceMiles,
      pricingDistanceSource: 'garage',
      garageDistanceMiles: garage.distanceMiles,
      garageDurationMinutes: garage.durationMinutes,
      distanceFloorApplied: false,
      originLat: GARAGE_LOCATION.lat,
      originLng: GARAGE_LOCATION.lng,
      destLat: customer.lat,
      destLng: customer.lng,
      distanceMeters: garage.distanceMeters,
      durationSeconds: garage.durationSeconds,
      fallbackReason: 'No available drivers; using garage fallback',
      selectedDriverId: null,
    };
  }

  // Absolute last resort: haversine from garage
  return {
    distanceMiles: garage.distanceMiles,
    durationMinutes: null,
    distanceProvider: 'haversine',
    distanceSource: 'garage',
    pricingDistanceMiles: garage.distanceMiles,
    pricingDistanceSource: 'garage',
    garageDistanceMiles: garage.distanceMiles,
    garageDurationMinutes: null,
    distanceFloorApplied: false,
    originLat: GARAGE_LOCATION.lat,
    originLng: GARAGE_LOCATION.lng,
    destLat: customer.lat,
    destLng: customer.lng,
    distanceMeters: null,
    durationSeconds: null,
    fallbackReason: 'No available drivers; mapbox unavailable, using haversine from garage',
    selectedDriverId: null,
  };
}
