'use client';

import { useCallback, useRef, useState } from 'react';
import {
  AddressSearchError,
  MIN_ADDRESS_QUERY_LENGTH,
  approximatePostcodeAddress,
  classifyAddressFeature,
  extractPostcode,
  searchAddressSuggestions,
  type AddressFeature,
} from '@/lib/address-search';

export interface ConfirmedAddress {
  label: string;
  lat: number;
  lng: number;
  postcode: string | null;
  /** True when only the postcode centre is known (no house number). */
  approximate: boolean;
}

export interface PostcodeScope {
  postcode: string;
  feature: AddressFeature;
}

const SEARCH_DELAY_MS = 250;

/**
 * Address autocomplete for admin booking forms (Mapbox, client side).
 *
 * Same rules as the customer booking step (`components/booking/StepLocation.tsx`):
 * - only street addresses and full postcodes are offered;
 * - choosing a postcode does not confirm a location: it scopes the next search
 *   to that postcode so the house number can be found;
 * - `applyPostcodeCentre` is the explicit, labelled approximate fallback;
 * - a failed search is an error, never "no results".
 */
export function useAddressAutocomplete(onConfirm: (address: ConfirmedAddress) => void) {
  const [suggestions, setSuggestions] = useState<AddressFeature[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchedQuery, setSearchedQuery] = useState('');
  const [postcodeScope, setPostcodeScope] = useState<PostcodeScope | null>(null);
  const sequence = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const search = useCallback(async (query: string, scope: PostcodeScope | null) => {
    const id = ++sequence.current;
    if (query.trim().length < MIN_ADDRESS_QUERY_LENGTH) {
      setSuggestions([]);
      setError(null);
      setSearchedQuery('');
      setSearching(false);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const results = await searchAddressSuggestions(query, {
        token: process.env.NEXT_PUBLIC_MAPBOX_TOKEN,
        withinPostcode: scope ? { postcode: scope.postcode, center: scope.feature.center } : null,
      });
      if (id !== sequence.current) return;
      setSuggestions(results);
      setSearchedQuery(query.trim());
    } catch (err) {
      if (id !== sequence.current) return;
      setSuggestions([]);
      setSearchedQuery('');
      setError(err instanceof AddressSearchError ? err.message : 'Address search failed. Check your connection.');
    } finally {
      if (id === sequence.current) setSearching(false);
    }
  }, []);

  /** Call on every keystroke; debounced. */
  const queueSearch = useCallback((query: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void search(query, postcodeScope), SEARCH_DELAY_MS);
  }, [search, postcodeScope]);

  const retry = useCallback((query: string) => void search(query, postcodeScope), [search, postcodeScope]);

  const reset = useCallback(() => {
    sequence.current += 1;
    if (timer.current) clearTimeout(timer.current);
    setSuggestions([]);
    setSearching(false);
    setError(null);
    setSearchedQuery('');
  }, []);

  /**
   * Returns true when the choice confirmed a location, false when it only
   * scoped the search to a postcode (the input should then be cleared).
   */
  const select = useCallback((feature: AddressFeature): boolean => {
    const kind = classifyAddressFeature(feature);
    if (kind === 'postcode') {
      const postcode = extractPostcode(feature);
      if (postcode) {
        reset();
        setPostcodeScope({ postcode, feature });
        return false;
      }
    }
    const [lng, lat] = feature.center;
    reset();
    setPostcodeScope(null);
    onConfirm({ label: feature.place_name, lat, lng, postcode: extractPostcode(feature), approximate: false });
    return true;
  }, [onConfirm, reset]);

  const applyPostcodeCentre = useCallback(() => {
    if (!postcodeScope) return;
    const [lng, lat] = postcodeScope.feature.center;
    reset();
    setPostcodeScope(null);
    onConfirm({
      label: approximatePostcodeAddress(postcodeScope.postcode, postcodeScope.feature),
      lat,
      lng,
      postcode: postcodeScope.postcode,
      approximate: true,
    });
  }, [onConfirm, postcodeScope, reset]);

  const clearPostcodeScope = useCallback(() => {
    reset();
    setPostcodeScope(null);
  }, [reset]);

  return {
    suggestions,
    searching,
    error,
    searchedQuery,
    postcodeScope,
    queueSearch,
    retry,
    reset,
    select,
    applyPostcodeCentre,
    clearPostcodeScope,
  };
}
