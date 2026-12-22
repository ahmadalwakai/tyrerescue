'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { Box, Flex, Text, Spinner, Input, Button } from '@chakra-ui/react';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import { WizardState } from './types';
import { BookingHelpLine } from './BookingHelpLine';
import { colorTokens as c } from '@/lib/design-tokens';
import { inputProps } from '@/lib/design-tokens';
import { trackCallClick } from '@/lib/analytics/gtag';
import { API } from '@/lib/api-endpoints';
import {
  AddressSearchError,
  MIN_ADDRESS_QUERY_LENGTH,
  approximatePostcodeAddress,
  classifyAddressFeature,
  extractPostcode,
  searchAddressSuggestions,
  type AddressFeature,
} from '@/lib/address-search';

type MapboxFeature = AddressFeature;
type PostcodeScope = { postcode: string; center: [number, number]; feature: AddressFeature };

if (process.env.NEXT_PUBLIC_MAPBOX_TOKEN) {
  mapboxgl.accessToken = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
}

export interface LocationValidation {
  valid: boolean;
  distanceMiles: number;
  estimatedMinutes?: number;
  message: string;
  /** The check itself failed (rate limit, server or network): no verdict on the address. */
  checkFailed?: boolean;
}

interface StepLocationProps {
  state: WizardState;
  updateState: (updates: Partial<WizardState>) => void;
  goToNext: () => void;
  goToPrev: () => void;
  /** Emergency bookings: takes the customer to the service chooser to pick a time slot instead. */
  onSwitchToScheduled?: () => void;
}

/** The address already saved in the booking, which was checked when it was saved. */
function savedSelection(state: WizardState): { lat: number; lng: number; address: string } | null {
  return state.lat && state.lng
    ? { lat: state.lat, lng: state.lng, address: state.address }
    : null;
}

function savedValidation(state: WizardState): LocationValidation | null {
  return state.lat && state.lng && state.distanceMiles != null
    ? { valid: true, distanceMiles: state.distanceMiles, message: '' }
    : null;
}

function failedLocationCheck(message: string): LocationValidation {
  return { valid: false, checkFailed: true, distanceMiles: 0, message };
}

/**
 * Reads the answer of the address check. A rate limit or a server error is
 * not a verdict on the address, so it must not be shown as "outside our
 * booking area".
 */
export function readLocationCheck(status: number, ok: boolean, body: unknown): LocationValidation {
  const verdict = body as LocationValidation | null | undefined;
  if (!ok || typeof verdict?.valid !== 'boolean') {
    return failedLocationCheck(
      status === 429
        ? 'Too many attempts. Please wait a minute and try again.'
        : 'Unable to check this location right now. Please try again.',
    );
  }
  return { ...verdict, checkFailed: false };
}

/**
 * The red box under an address that did not pass the check. A check that
 * could not be done says so and offers another go; only an address the check
 * turned down is told it may be outside the booking area.
 */
export function LocationCheckProblem({
  validation,
  onRetry,
}: {
  validation: LocationValidation;
  onRetry: () => void;
}) {
  return (
    <Box
      mt={3}
      p={4}
      bg="rgba(239,68,68,0.1)"
      border="1px solid rgba(239,68,68,0.3)"
      borderRadius="8px"
    >
      {validation.checkFailed ? (
        <>
          <Text fontSize="14px" color="red.400" style={{ fontFamily: 'var(--font-body)' }}>
            {validation.message}
          </Text>
          <Button
            onClick={onRetry}
            mt={3}
            h="48px"
            px={5}
            bg={c.accent}
            borderRadius="6px"
            color="#09090B"
            fontSize="15px"
            fontWeight={600}
            fontFamily="var(--font-body)"
            _hover={{ bg: c.accentHover }}
          >
            Try Again
          </Button>
          <Box mt={2}>
            <BookingHelpLine step="location" lead="We can confirm availability by phone." />
          </Box>
        </>
      ) : (
        <>
          <Text fontSize="14px" color="red.400" style={{ fontFamily: 'var(--font-body)' }}>
            This address may be outside our current online booking area. We cover all of Scotland — call us to confirm availability for your location.
          </Text>
          <Text fontSize="13px" color="red.400" mt={1} style={{ fontFamily: 'var(--font-body)' }}>
            Call us:{' '}
            <a href="tel:01312877618" style={{ color: c.accent, textDecoration: 'none', fontWeight: 600 }} onClick={() => trackCallClick('booking_step_location_out_of_area')}>
              0131 287 7618
            </a>
          </Text>
        </>
      )}
    </Box>
  );
}

export function StepLocation({
  state,
  updateState,
  goToNext,
  goToPrev,
  onSwitchToScheduled,
}: StepLocationProps) {
  const [address, setAddress] = useState(state.address || '');
  const [suggestions, setSuggestions] = useState<MapboxFeature[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchedQuery, setSearchedQuery] = useState('');
  /** A chosen postcode: the next search looks for the house inside it. */
  const [postcodeScope, setPostcodeScope] = useState<PostcodeScope | null>(null);
  const searchSequence = useRef(0);
  const [isLocating, setIsLocating] = useState(false);
  const [isValidating, setIsValidating] = useState(false);
  const [validation, setValidation] = useState<LocationValidation | null>(() => savedValidation(state));
  const [geoError, setGeoError] = useState<string | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<{
    lat: number;
    lng: number;
    address: string;
  } | null>(() => savedSelection(state));

  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<mapboxgl.Map | null>(null);
  const marker = useRef<mapboxgl.Marker | null>(null);
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mapInitialized = useRef(false);

  // The emergency link opens this step before the wizard has read a saved
  // booking. When the saved address arrives, show it the way it is shown to a
  // customer who comes back to this step.
  const savedLocationKey = `${state.address}|${state.lat}|${state.lng}|${state.distanceMiles}`;
  const [shownLocationKey, setShownLocationKey] = useState(savedLocationKey);
  if (shownLocationKey !== savedLocationKey) {
    setShownLocationKey(savedLocationKey);
    setAddress(state.address || '');
    setSelectedLocation(savedSelection(state));
    setValidation(savedValidation(state));
  }

  // Initialize / update map when a location is confirmed
  useEffect(() => {
    if (!selectedLocation || !mapContainer.current) return;

    const buildMarker = (m: mapboxgl.Map) => {
      if (marker.current) marker.current.remove();

      // Stable root wrapper — NO animation / NO transform so Mapbox
      // can freely set transform: translate() for positioning.
      const el = document.createElement('div');
      el.style.width = '28px';
      el.style.height = '28px';
      el.style.position = 'relative';

      // Visible core dot — animation lives on this child only
      const core = document.createElement('div');
      core.className = 'map-marker-pulse';
      core.style.width = '28px';
      core.style.height = '28px';
      core.style.borderRadius = '50%';
      core.style.backgroundColor = c.accent;
      core.style.border = `3px solid ${c.bg}`;
      core.style.boxShadow = `0 0 12px ${c.accentGlow}`;
      core.style.cursor = 'pointer';
      core.style.animation = 'mapMarkerPulse 3s ease-in-out infinite';
      el.appendChild(core);

      // Expanding ping ring
      const ring = document.createElement('div');
      ring.className = 'map-marker-ring';
      ring.style.position = 'absolute';
      ring.style.inset = '-8px';
      ring.style.borderRadius = '50%';
      ring.style.border = `2px solid ${c.accent}`;
      ring.style.animation = 'mapMarkerPing 3s ease-out infinite';
      ring.style.opacity = '0';
      el.appendChild(ring);

      marker.current = new mapboxgl.Marker({ element: el, anchor: 'center' })
        .setLngLat([selectedLocation.lng, selectedLocation.lat])
        .addTo(m);
    };

    if (!map.current) {
      const m = new mapboxgl.Map({
        container: mapContainer.current,
        style: 'mapbox://styles/mapbox/dark-v11',
        center: [selectedLocation.lng, selectedLocation.lat],
        zoom: 14,
      });
      map.current = m;
      m.addControl(
        new mapboxgl.NavigationControl({ showCompass: false }),
        'top-right',
      );
      mapInitialized.current = true;

      // Defer the marker until the map has loaded and measured its box.
      // Built earlier, it was placed in the corner.
      m.once('load', () => {
        m.resize();
        buildMarker(m);
      });
    } else {
      map.current.flyTo({
        center: [selectedLocation.lng, selectedLocation.lat],
        zoom: 14,
      });
      buildMarker(map.current);
    }
  }, [selectedLocation]);

  // Cleanup map on unmount
  useEffect(() => {
    return () => {
      map.current?.remove();
      map.current = null;
    };
  }, []);

  // Search for addresses via Mapbox geocoding
  const searchAddress = useCallback(async (query: string, scope: PostcodeScope | null) => {
    const sequence = ++searchSequence.current;
    setSearchError(null);
    if (query.trim().length < MIN_ADDRESS_QUERY_LENGTH) {
      setSuggestions([]);
      setSearchedQuery('');
      setIsSearching(false);
      return;
    }
    setIsSearching(true);
    try {
      const results = await searchAddressSuggestions(query, {
        token: process.env.NEXT_PUBLIC_MAPBOX_TOKEN,
        withinPostcode: scope ? { postcode: scope.postcode, center: scope.center } : null,
      });
      // A slower response for earlier text must not replace newer results.
      if (sequence !== searchSequence.current) return;
      setSuggestions(results);
      setSearchedQuery(query.trim());
    } catch (error) {
      if (sequence !== searchSequence.current) return;
      setSuggestions([]);
      setSearchedQuery(query.trim());
      setSearchError(error instanceof AddressSearchError ? error.message : 'Address search failed. Please try again.');
    } finally {
      if (sequence === searchSequence.current) setIsSearching(false);
    }
  }, []);

  const handleAddressChange = (value: string) => {
    setAddress(value);
    setShowSuggestions(true);
    setValidation(null);
    setSelectedLocation(null);

    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    searchTimeout.current = setTimeout(() => searchAddress(value, postcodeScope), 250);
  };

  const resetSearch = () => {
    searchSequence.current += 1;
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    setSuggestions([]);
    setSearchedQuery('');
    setSearchError(null);
    setIsSearching(false);
  };

  const confirmLocation = async (lat: number, lng: number, addr: string) => {
    setAddress(addr);
    setSelectedLocation({ lat, lng, address: addr });
    setPostcodeScope(null);
    resetSearch();
    setShowSuggestions(false);
    await validateLocation(lat, lng, addr);
  };

  const selectAddress = async (feature: MapboxFeature) => {
    const kind = classifyAddressFeature(feature);
    if (kind === 'postcode') {
      // A postcode alone covers many homes: ask for the house inside it.
      const postcode = extractPostcode(feature);
      if (!postcode) return;
      resetSearch();
      setPostcodeScope({ postcode, center: feature.center, feature });
      setAddress('');
      setShowSuggestions(true);
      return;
    }
    if (kind !== 'address') return;
    const [lng, lat] = feature.center;
    await confirmLocation(lat, lng, feature.place_name);
  };

  const applyPostcodeCentre = async () => {
    if (!postcodeScope) return;
    const [lng, lat] = postcodeScope.center;
    await confirmLocation(lat, lng, approximatePostcodeAddress(postcodeScope.postcode, postcodeScope.feature));
  };

  const changePostcode = () => {
    setPostcodeScope(null);
    resetSearch();
    setAddress('');
  };

  const clearSelection = () => {
    setSelectedLocation(null);
    setValidation(null);
    setAddress('');
    setPostcodeScope(null);
    resetSearch();
  };

  const useCurrentLocation = () => {
    if (!navigator.geolocation) {
      setGeoError('Geolocation is not supported by your browser');
      return;
    }
    setIsLocating(true);
    setGeoError(null);

    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude: lat, longitude: lng } = position.coords;
        try {
          const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
          const res = await fetch(
            `https://api.mapbox.com/geocoding/v5/mapbox.places/${lng},${lat}.json?country=gb&language=en&limit=1&access_token=${token}`,
          );
          const data = await res.json();
          const addr =
            data.features?.[0]?.place_name ||
            `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
          setAddress(addr);
          setSelectedLocation({ lat, lng, address: addr });
          await validateLocation(lat, lng, addr);
        } catch {
          const addr = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
          setAddress(addr);
          setSelectedLocation({ lat, lng, address: addr });
          await validateLocation(lat, lng, addr);
        } finally {
          setIsLocating(false);
        }
      },
      (error) => {
        setIsLocating(false);
        if (error.code === error.PERMISSION_DENIED) {
          setGeoError('Location access denied. Please type your address below.');
        } else {
          setGeoError('Unable to get your location. Please type your address below.');
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  };

  const validateLocation = async (lat: number, lng: number, addr: string) => {
    setIsValidating(true);
    setValidation(null);
    try {
      const res = await fetch(API.BOOKINGS_VALIDATE_LOCATION, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lat, lng, address: addr }),
      });
      const check = readLocationCheck(res.status, res.ok, await res.json());
      setValidation(check);
      if (check.valid) setSelectedLocation({ lat, lng, address: addr });
    } catch {
      setValidation(failedLocationCheck('Unable to validate location. Please try again.'));
    } finally {
      setIsValidating(false);
    }
  };

  const retryValidation = () => {
    if (!selectedLocation) return;
    void validateLocation(selectedLocation.lat, selectedLocation.lng, selectedLocation.address);
  };

  const handleContinue = () => {
    if (!selectedLocation || !validation?.valid) return;
    updateState({
      address: selectedLocation.address,
      lat: selectedLocation.lat,
      lng: selectedLocation.lng,
      distanceMiles: validation.distanceMiles,
    });
    goToNext();
  };

  const canContinue = !!selectedLocation && !!validation?.valid;

  return (
    <Box>
      {/* The emergency link skips the service chooser: say which service this is and offer the other. */}
      {state.bookingType === 'emergency' && onSwitchToScheduled && (
        <Flex wrap="wrap" align="center" columnGap={2} mb={1}>
          <Text fontSize="13px" lineHeight="1.5" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>
            Emergency callout: we send a fitter to you as quickly as possible.
          </Text>
          <Text
            as="button"
            display="inline-flex"
            alignItems="center"
            minH="48px"
            fontSize="13px"
            fontWeight="600"
            color={c.accent}
            bg="transparent"
            border="none"
            borderRadius="4px"
            cursor="pointer"
            textAlign="left"
            _focusVisible={{ outline: `2px solid ${c.accent}`, outlineOffset: '2px' }}
            style={{ fontFamily: 'var(--font-body)', textDecoration: 'underline', textUnderlineOffset: '3px' }}
            onClick={onSwitchToScheduled}
          >
            Not urgent? Book a time slot instead
          </Text>
        </Flex>
      )}

      {/* Header */}
      <Box mb={6}>
        <Flex justify="space-between" align="center" mb={2}>
          <Text
            fontSize="11px"
            fontWeight="500"
            letterSpacing="0.15em"
            color={c.accent}
            style={{ fontFamily: 'var(--font-body)' }}
          >
            LOCATION
          </Text>
          <Text
            as="button"
            fontSize="13px"
            color={c.muted}
            bg="transparent"
            border="none"
            cursor="pointer"
            _hover={{ color: c.accent }}
            style={{ fontFamily: 'var(--font-body)' }}
            onClick={goToPrev}
          >
            ← Back
          </Text>
        </Flex>
        <Text
          color={c.text}
          lineHeight="1"
          mb={2}
          fontSize={{ base: '40px', md: '64px' }}
          style={{ fontFamily: 'var(--font-display)' }}
        >
          WHERE ARE YOU?
        </Text>
        <Text
          fontSize="15px"
          color={c.muted}
          style={{ fontFamily: 'var(--font-body)' }}
        >
          We come to you. Enter your address or postcode.
        </Text>
      </Box>

      {/* Location button */}
      {!selectedLocation && (
        <Box>
          <Button
            variant="outline"
            onClick={useCurrentLocation}
            disabled={isLocating}
            w="full"
            h="52px"
            bg={c.surface}
            borderColor={c.border}
            color={c.text}
            fontSize="15px"
            fontWeight={500}
            fontFamily="var(--font-body)"
            borderRadius="8px"
            _hover={{ borderColor: c.accent }}
          >
            {isLocating ? (
              <>
                <Spinner size="xs" mr={2} />
                Getting your location…
              </>
            ) : (
              <>
                {/* Animated GPS icon */}
                <Box
                  as="span"
                  display="inline-flex"
                  alignItems="center"
                  justifyContent="center"
                  position="relative"
                  w="24px"
                  h="24px"
                  mr={2}
                  flexShrink={0}
                >
                  {/* Ping ring */}
                  <Box
                    className="gps-ping"
                    position="absolute"
                    inset="0"
                    borderRadius="full"
                    border="2px solid"
                    borderColor={c.accent}
                    style={{
                      animation: 'gpsPing 3s ease-out infinite',
                    }}
                  />
                  {/* Icon core */}
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke={c.accent}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    width="18"
                    height="18"
                    className="gps-pulse"
                    style={{
                      animation: 'gpsPulse 3s ease-in-out infinite',
                    }}
                  >
                    <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z" />
                    <circle cx="12" cy="9" r="2.5" fill={c.accent} stroke="none" />
                  </svg>
                </Box>
                Use My Current Location
              </>
            )}
          </Button>

          {geoError && (
            <Text fontSize="13px" color={c.muted} mt={2} style={{ fontFamily: 'var(--font-body)' }}>
              {geoError}
            </Text>
          )}

          {/* Divider */}
          <Flex align="center" gap={3} my={4}>
            <Box flex={1} h="1px" bg={c.border} />
            <Text fontSize="13px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>
              or
            </Text>
            <Box flex={1} h="1px" bg={c.border} />
          </Flex>

          {/* Address input */}
          {postcodeScope && (
            <Text fontSize="13px" color={c.text} mb={2} style={{ fontFamily: 'var(--font-body)' }}>
              House number and street in {postcodeScope.postcode}
            </Text>
          )}
          <Box position="relative">
            <Input
              {...inputProps}
              type="text"
              placeholder={postcodeScope ? 'e.g. 45 Main Street' : 'Address or postcode…'}
              value={address}
              onChange={(e) => handleAddressChange(e.target.value)}
              onFocus={() => setShowSuggestions(true)}
              onBlur={() => setTimeout(() => setShowSuggestions(false), 200)}
              aria-label={postcodeScope ? `House number and street in ${postcodeScope.postcode}` : 'Address or postcode'}
              aria-autocomplete="list"
            />

            {isSearching && (
              <Box position="absolute" right="14px" top="50%" style={{ transform: 'translateY(-50%)' }}>
                <Spinner size="xs" />
              </Box>
            )}

            {/* Suggestions dropdown */}
            {showSuggestions && suggestions.length > 0 && (
              <Box
                position="absolute"
                top="100%"
                left={0}
                right={0}
                zIndex={9999}
                bg={c.card}
                border={`1px solid ${c.border}`}
                borderRadius="8px"
                overflow="hidden"
                maxH="240px"
                overflowY="auto"
                boxShadow="0 8px 32px rgba(0,0,0,0.4)"
                mt="2px"
              >
                {suggestions.map((feature) => {
                  const parts = feature.place_name.split(', ');
                  const main = parts[0];
                  const rest = parts.slice(1).join(', ');
                  return (
                    <Box
                      key={feature.id}
                      px={4}
                      py={3}
                      cursor="pointer"
                      borderBottom={`1px solid ${c.border}`}
                      _hover={{ bg: c.surface }}
                      onClick={() => selectAddress(feature)}
                    >
                      <Text fontSize="14px" color={c.text} style={{ fontFamily: 'var(--font-body)' }}>
                        {main}
                      </Text>
                      {rest && (
                        <Text fontSize="12px" color={c.muted} mt="2px" style={{ fontFamily: 'var(--font-body)' }}>
                          {rest}
                        </Text>
                      )}
                    </Box>
                  );
                })}
              </Box>
            )}
          </Box>

          {/* Search feedback: an error is never shown as "no results" */}
          {!isSearching && searchError && address.trim().length >= MIN_ADDRESS_QUERY_LENGTH && (
            <>
              <Flex mt={2} gap={3} align="center" role="alert">
                <Text fontSize="13px" color="red.400" style={{ fontFamily: 'var(--font-body)' }}>
                  {searchError}
                </Text>
                <Text
                  as="button"
                  fontSize="13px"
                  color={c.accent}
                  bg="transparent"
                  border="none"
                  cursor="pointer"
                  style={{ fontFamily: 'var(--font-body)' }}
                  onClick={() => { void searchAddress(address, postcodeScope); }}
                >
                  Retry
                </Text>
              </Flex>
              <BookingHelpLine step="location" />
            </>
          )}
          {!isSearching && !searchError && suggestions.length === 0 && searchedQuery && searchedQuery === address.trim() && (
            <Text fontSize="13px" color={c.muted} mt={2} role="status" style={{ fontFamily: 'var(--font-body)' }}>
              {postcodeScope
                ? `We couldn't find that street in ${postcodeScope.postcode}. Check the house number and street, or use the postcode location below.`
                : "We couldn't find that address. Try your postcode, or use your current location."}
            </Text>
          )}

          {/* Postcode chosen: ask for the house inside it */}
          {postcodeScope && (
            <Box mt={3} p={3} bg={c.surface} border={`1px solid ${c.border}`} borderRadius="8px">
              <Text fontSize="13px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>
                Postcode {postcodeScope.postcode} found. A postcode covers many homes, so please add your house number and street so our fitter finds you.
              </Text>
              <Flex gap={4} mt={2} wrap="wrap">
                <Text
                  as="button"
                  fontSize="13px"
                  color={c.accent}
                  bg="transparent"
                  border="none"
                  cursor="pointer"
                  style={{ fontFamily: 'var(--font-body)' }}
                  onClick={() => { void applyPostcodeCentre(); }}
                >
                  Use postcode location (approximate)
                </Text>
                <Text
                  as="button"
                  fontSize="13px"
                  color={c.muted}
                  bg="transparent"
                  border="none"
                  cursor="pointer"
                  style={{ fontFamily: 'var(--font-body)' }}
                  onClick={changePostcode}
                >
                  Change postcode
                </Text>
              </Flex>
            </Box>
          )}
        </Box>
      )}

      {/* Selected address confirmation */}
      {selectedLocation && (
        <Box>
          {/* Address card */}
          <Box
            bg={c.surface}
            border={`1px solid ${c.accent}`}
            borderRadius="8px"
            p="12px 16px"
          >
            <Flex justify="space-between" align="center" gap={3}>
              <Text fontSize="14px" color={c.text} style={{ fontFamily: 'var(--font-body)' }}>
                {selectedLocation.address}
              </Text>
              <Text
                as="button"
                fontSize="12px"
                color={c.accent}
                bg="transparent"
                border="none"
                cursor="pointer"
                flexShrink={0}
                _hover={{ textDecoration: 'underline' }}
                style={{ fontFamily: 'var(--font-body)' }}
                onClick={clearSelection}
              >
                Change
              </Text>
            </Flex>
          </Box>

          {/* Map preview — only when address confirmed */}
          <Box
            ref={mapContainer}
            h={{ base: '200px', md: '280px' }}
            borderRadius="8px"
            overflow="hidden"
            border={`1px solid ${c.border}`}
            mt={4}
            position="relative"
          />

          {/* Validation */}
          {isValidating && (
            <Flex gap={2} justify="center" py={4}>
              <Spinner size="sm" />
              <Text fontSize="14px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>
                Checking service area…
              </Text>
            </Flex>
          )}

          {validation && !isValidating && !validation.valid && (
            <LocationCheckProblem validation={validation} onRetry={retryValidation} />
          )}
        </Box>
      )}

      {/* Navigation buttons - only show when location selected */}
      {selectedLocation && (
        <Flex gap={3} mt={5}>
          <Button
            variant="outline"
            onClick={goToPrev}
            flex={1}
            h="52px"
            bg="transparent"
            borderColor={c.border}
            borderRadius="6px"
            color={c.text}
            fontSize="15px"
            fontWeight={500}
            fontFamily="var(--font-body)"
            _hover={{ borderColor: c.accent }}
          >
            Back
          </Button>
          {canContinue && (
            <Button
              onClick={handleContinue}
              flex={1}
              h="52px"
              bg={c.accent}
              borderRadius="6px"
              color="#09090B"
              fontSize="20px"
              letterSpacing="0.05em"
              fontFamily="var(--font-display)"
              _hover={{ bg: c.accentHover }}
            >
              CONTINUE →
            </Button>
          )}
        </Flex>
      )}
    </Box>
  );
}
