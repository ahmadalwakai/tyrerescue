import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getDirections,
  haversineDistanceMiles,
  metersToMiles,
  secondsToMinutes,
  resolveDistance,
  resolveDistanceFromOrigin,
} from '../mapbox';
import { GARAGE_LOCATION } from '../garage';

// Mock global fetch for Mapbox API calls
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  vi.stubEnv('MAPBOX_SECRET_TOKEN', 'sk_test_mocktoken1234567890');
  vi.stubEnv('NEXT_PUBLIC_MAPBOX_TOKEN', '');
  vi.stubEnv('EXPO_PUBLIC_MAPBOX_TOKEN', '');
  vi.stubEnv('MAPBOX_TOKEN', '');
  mockFetch.mockReset();
});

describe('haversineDistanceMiles', () => {
  it('returns 0 for the same point', () => {
    const point = { lat: 55.8547, lng: -4.2206 };
    expect(haversineDistanceMiles(point, point)).toBe(0);
  });

  it('calculates Glasgow to Edinburgh correctly (~42 miles)', () => {
    const glasgow = { lat: 55.8547, lng: -4.2206 };
    const edinburgh = { lat: 55.9533, lng: -3.1883 };
    const dist = haversineDistanceMiles(glasgow, edinburgh);
    // Straight-line distance should be roughly 42 miles
    expect(dist).toBeGreaterThan(38);
    expect(dist).toBeLessThan(48);
  });

  it('calculates Glasgow to Stirling correctly (~20 miles)', () => {
    const glasgow = { lat: 55.8547, lng: -4.2206 };
    const stirling = { lat: 56.1165, lng: -3.9369 };
    const dist = haversineDistanceMiles(glasgow, stirling);
    expect(dist).toBeGreaterThan(15);
    expect(dist).toBeLessThan(25);
  });
});

describe('metersToMiles', () => {
  it('converts 1609.34 meters to ~1 mile', () => {
    expect(metersToMiles(1609.34)).toBeCloseTo(1, 1);
  });
});

describe('secondsToMinutes', () => {
  it('converts 120 seconds to 2 minutes', () => {
    expect(secondsToMinutes(120)).toBe(2);
  });

  it('rounds to nearest minute', () => {
    expect(secondsToMinutes(90)).toBe(2);
    expect(secondsToMinutes(89)).toBe(1);
  });
});

describe('GARAGE_LOCATION', () => {
  it('has Glasgow coordinates', () => {
    expect(GARAGE_LOCATION.lat).toBeCloseTo(55.85, 1);
    expect(GARAGE_LOCATION.lng).toBeCloseTo(-4.22, 1);
  });
});

describe('getDirections', () => {
  it('falls back to the public token when the secret token is a placeholder', async () => {
    vi.stubEnv('MAPBOX_SECRET_TOKEN', 'sk_xxx');
    vi.stubEnv('NEXT_PUBLIC_MAPBOX_TOKEN', 'pk_live_valid_public_token_1234567890');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        routes: [{
          distance: 7000,
          duration: 540,
          geometry: { coordinates: [[-4.17, 55.82], [-4.21, 55.85]] },
        }],
      }),
    });

    const result = await getDirections(
      { lat: 55.82, lng: -4.17 },
      { lat: 55.85, lng: -4.21 },
    );

    expect(result?.distance).toBe(7000);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).toContain('pk_live_valid_public_token_1234567890');
  });

  it('prices and times routes with live traffic', async () => {
    vi.stubEnv('NEXT_PUBLIC_MAPBOX_TOKEN', 'pk_live_valid_public_token_1234567890');
    mockFetch.mockClear();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ routes: [{ distance: 12900, duration: 1380, geometry: { coordinates: [] } }] }),
    });
    const result = await getDirections({ lat: 55.8547, lng: -4.2206 }, { lat: 55.7786, lng: -4.3057 });
    expect(result?.distance).toBe(12900);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).toContain('/directions/v5/mapbox/driving-traffic/');
  });

  it('falls back to the plain driving profile when the traffic request fails', async () => {
    vi.stubEnv('NEXT_PUBLIC_MAPBOX_TOKEN', 'pk_live_valid_public_token_1234567890');
    mockFetch.mockClear();
    mockFetch.mockResolvedValueOnce({ ok: false, statusText: 'Unprocessable' });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ routes: [{ distance: 15500, duration: 1800, geometry: { coordinates: [] } }] }),
    });
    const result = await getDirections({ lat: 55.8547, lng: -4.2206 }, { lat: 55.7786, lng: -4.3057 });
    expect(result?.distance).toBe(15500);
    expect(String(mockFetch.mock.calls[1][0])).toContain('/directions/v5/mapbox/driving/');
  });
});

describe('resolveDistance', () => {
  function mockMapboxDirections(distance: number, duration: number) {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        routes: [{
          distance,
          duration,
          geometry: { coordinates: [] },
        }],
      }),
    });
  }

  // A failed route means both profiles failed: driving-traffic, then driving.
  function mockMapboxFail() {
    mockFetch.mockResolvedValueOnce({ ok: false, statusText: 'Error' });
    mockFetch.mockResolvedValueOnce({ ok: false, statusText: 'Error' });
  }

  const customer = { lat: 55.9, lng: -4.0 };

  it('returns driver-based distance when driver available', async () => {
    const drivers = [{ id: 'drv-1', lat: 55.86, lng: -4.25 }];
    // 8000 meters = ~5 miles, 600 seconds = 10 minutes
    mockMapboxDirections(8000, 600);
    // Garage pricing floor: 50000 meters = ~31 miles
    mockMapboxDirections(50000, 3600);

    const result = await resolveDistance(customer, drivers);

    expect(result.distanceSource).toBe('driver');
    expect(result.distanceProvider).toBe('mapbox');
    expect(result.selectedDriverId).toBe('drv-1');
    expect(result.distanceMiles).toBeCloseTo(metersToMiles(8000), 1);
    expect(result.durationMinutes).toBe(10);
    expect(result.pricingDistanceMiles).toBeCloseTo(metersToMiles(50000), 1);
    expect(result.pricingDistanceSource).toBe('garage_floor');
    expect(result.garageDistanceMiles).toBeCloseTo(metersToMiles(50000), 1);
    expect(result.garageDurationMinutes).toBe(60);
    expect(result.distanceFloorApplied).toBe(true);
    expect(result.fallbackReason).toBeNull();
  });

  it('selects the fastest driver by duration', async () => {
    const drivers = [
      { id: 'drv-close-slow', lat: 55.85, lng: -4.22 }, // closer by haversine → sorted 1st
      { id: 'drv-far-fast', lat: 56.0, lng: -4.5 },     // farther by haversine → sorted 2nd
    ];
    // 1st mock for drv-close-slow (sorted first): 15000m, 1200s (20 min)
    mockMapboxDirections(15000, 1200);
    // 2nd mock for drv-far-fast: 8000m, 600s (10 min)
    mockMapboxDirections(8000, 600);
    mockMapboxDirections(50000, 3600);

    const result = await resolveDistance(customer, drivers);

    expect(result.distanceSource).toBe('driver');
    // Should select faster driver by duration, not by haversine
    expect(result.selectedDriverId).toBe('drv-far-fast');
    expect(result.durationMinutes).toBe(10);
  });

  it('falls back to garage when no drivers available', async () => {
    mockMapboxDirections(10000, 900);

    const result = await resolveDistance(customer, []);

    expect(result.distanceSource).toBe('garage');
    expect(result.distanceProvider).toBe('mapbox');
    expect(result.pricingDistanceMiles).toBe(result.distanceMiles);
    expect(result.pricingDistanceSource).toBe('garage');
    expect(result.distanceFloorApplied).toBe(false);
    expect(result.selectedDriverId).toBeNull();
    expect(result.fallbackReason).toBe('No available drivers; using garage fallback');
  });

  it('uses garage coordinates when no drivers are available', async () => {
    mockMapboxDirections(50000, 3600);

    const result = await resolveDistance(customer, []);

    expect(result.distanceSource).toBe('garage');
    expect(result.distanceProvider).toBe('mapbox');
    expect(result.pricingDistanceMiles).toBe(result.distanceMiles);
    expect(result.pricingDistanceSource).toBe('garage');
    expect(result.originLat).toBeCloseTo(GARAGE_LOCATION.lat, 1);
    expect(result.originLng).toBeCloseTo(GARAGE_LOCATION.lng, 1);
    expect(result.fallbackReason).toBe('No available drivers; using garage fallback');
  });

  it('uses haversine when all Mapbox calls fail for drivers', async () => {
    const drivers = [{ id: 'drv-1', lat: 55.86, lng: -4.25 }];
    mockMapboxFail();
    mockMapboxDirections(50000, 3600);

    const result = await resolveDistance(customer, drivers);

    expect(result.distanceSource).toBe('driver');
    expect(result.distanceProvider).toBe('haversine');
    expect(result.selectedDriverId).toBe('drv-1');
    expect(result.fallbackReason).toBe('Mapbox directions unavailable for drivers');
    expect(result.distanceMiles).toBeGreaterThan(0);
    expect(result.pricingDistanceMiles).toBeCloseTo(metersToMiles(50000), 1);
    expect(result.pricingDistanceSource).toBe('garage_floor');
    expect(result.distanceFloorApplied).toBe(true);
  });

  it('uses haversine from garage as absolute last resort', async () => {
    // All Mapbox calls fail
    mockMapboxFail(); // garage attempt

    const result = await resolveDistance(customer, []);

    expect(result.distanceSource).toBe('garage');
    expect(result.distanceProvider).toBe('haversine');
    expect(result.fallbackReason).toBe('No available drivers; mapbox unavailable, using haversine from garage');
    expect(result.distanceMiles).toBeGreaterThan(0);
  });

  it('uses driver haversine fallback when drivers exist and Mapbox fails', async () => {
    const drivers = [{ id: 'drv-1', lat: 55.86, lng: -4.25 }];
    mockMapboxFail();
    mockMapboxDirections(50000, 3600);

    const result = await resolveDistance(customer, drivers);

    expect(result.distanceSource).toBe('driver');
    expect(result.distanceProvider).toBe('haversine');
    expect(result.pricingDistanceSource).toBe('garage_floor');
  });

  it('records full metadata for auditability', async () => {
    const drivers = [{ id: 'drv-1', lat: 55.86, lng: -4.25 }];
    mockMapboxDirections(8000, 600);
    mockMapboxDirections(50000, 3600);

    const result = await resolveDistance(customer, drivers);

    // Verify all metadata fields are present
    expect(result).toHaveProperty('distanceMiles');
    expect(result).toHaveProperty('durationMinutes');
    expect(result).toHaveProperty('distanceProvider');
    expect(result).toHaveProperty('distanceSource');
    expect(result).toHaveProperty('pricingDistanceMiles');
    expect(result).toHaveProperty('pricingDistanceSource', 'garage_floor');
    expect(result).toHaveProperty('garageDistanceMiles');
    expect(result).toHaveProperty('garageDurationMinutes', 60);
    expect(result).toHaveProperty('distanceFloorApplied', true);
    expect(result).toHaveProperty('originLat');
    expect(result).toHaveProperty('originLng');
    expect(result).toHaveProperty('destLat', customer.lat);
    expect(result).toHaveProperty('destLng', customer.lng);
    expect(result).toHaveProperty('distanceMeters', 8000);
    expect(result).toHaveProperty('durationSeconds', 600);
    expect(result).toHaveProperty('selectedDriverId', 'drv-1');
  });

  it('uses an authorized project origin for branch pricing', async () => {
    const edinburghBranch = {
      lat: 55.873557,
      lng: -3.16378,
      label: 'Unit 28, Imex Business Centre, Loanhead, EH20 9LZ',
    };
    mockMapboxDirections(6400, 720);

    const result = await resolveDistanceFromOrigin(
      { lat: 55.9533, lng: -3.1883 },
      edinburghBranch,
      'Using Edinburgh Tyre Fitting pricing origin',
    );

    expect(result.distanceSource).toBe('garage');
    expect(result.pricingDistanceSource).toBe('garage');
    expect(result.pricingDistanceMiles).toBeCloseTo(metersToMiles(6400), 1);
    expect(result.originLat).toBe(edinburghBranch.lat);
    expect(result.originLng).toBe(edinburghBranch.lng);
    expect(result.originLabel).toBe(edinburghBranch.label);
    expect(result.selectedDriverId).toBeNull();
  });
});
