import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addressWithScopedPostcode,
  approximatePostcodeAddress,
  classifyAddressFeature,
  extractPostcode,
  searchAddressSuggestions,
  type AddressFeature,
} from '@/lib/address-search';

const feature = (id: string, place_type: string[], text: string, place_name: string, center: [number, number] = [-4.24, 55.86], context?: AddressFeature['context']): AddressFeature =>
  ({ id, place_type, text, place_name, center, context });

const POSTCODE = feature('postcode.1', ['postcode'], 'G2 1DU', 'G2 1DU, Glasgow, Glasgow City, Scotland, United Kingdom', [-4.2435, 55.8687]);
const DISTRICT = feature('postcode.2', ['postcode'], 'G2', 'G2, Glasgow, Glasgow City, Scotland, United Kingdom');
const CITY = feature('place.1', ['place'], 'Glasgow', 'Glasgow, Glasgow City, Scotland, United Kingdom');
const LOOKALIKE = feature('postcode.3', ['postcode'], 'G33 1DU', 'G33 1DU, Glasgow, Glasgow City, Scotland, United Kingdom');
const ADDRESS = feature('address.1', ['address'], 'Main Street', '45 Main Street, Glasgow, G40 1QB, United Kingdom', [-4.226, 55.847], [{ id: 'postcode.9', text: 'G40 1QB' }]);

function fakeFetch(features: AddressFeature[], status = 200) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return { ok: status < 400, status, json: async () => ({ features }) } as Response;
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

describe('address typed inside a chosen postcode', () => {
  it('keeps the postcode when no point was chosen', () => {
    expect(addressWithScopedPostcode('45 Main Street', null, 'G40 1AA')).toBe('45 Main Street, G40 1AA');
    expect(addressWithScopedPostcode('  45 Main Street ', null, 'G40 1AA')).toBe('45 Main Street, G40 1AA');
  });
  it('leaves the text alone with a chosen point, no postcode, no text, or the postcode already in it', () => {
    expect(addressWithScopedPostcode('45 Main Street', 55.85, 'G40 1AA')).toBe('45 Main Street');
    expect(addressWithScopedPostcode('45 Main Street', null, null)).toBe('45 Main Street');
    expect(addressWithScopedPostcode('', null, 'G40 1AA')).toBe('');
    expect(addressWithScopedPostcode('45 Main Street g401aa', null, 'G40 1AA')).toBe('45 Main Street g401aa');
  });
});

describe('address autocomplete', () => {
  it('never offers cities or postcode districts', async () => {
    const { urls, fetchImpl } = fakeFetch([CITY, DISTRICT, POSTCODE, ADDRESS]);
    const results = await searchAddressSuggestions('Glasgow', { token: 'pk.test', fetchImpl });
    expect(results.map((r) => r.id)).toEqual(['postcode.1', 'address.1']);
    expect(urls[0]).toContain('types=address,postcode&');
    expect(classifyAddressFeature(CITY)).toBeNull();
    expect(classifyAddressFeature(DISTRICT)).toBeNull();
  });

  it('a typed full postcode shows only that postcode when it exists', async () => {
    const { fetchImpl } = fakeFetch([LOOKALIKE, POSTCODE]);
    expect((await searchAddressSuggestions('g21du', { token: 'pk.test', fetchImpl })).map((r) => r.id)).toEqual(['postcode.1']);
  });

  it('inside a chosen postcode: addresses only, same postcode first, nothing far away', async () => {
    const same = feature('address.same', ['address'], 'George Square', 'George Square, Glasgow, G2 1DU, United Kingdom', [-4.2500, 55.8612]);
    const near = feature('address.near', ['address'], 'George Street', 'George Street, Glasgow, G1 1RF, United Kingdom', [-4.2470, 55.8605]);
    const far = feature('address.far', ['address'], 'George Square', 'George Square, Edinburgh, EH8 9LH, United Kingdom', [-3.1883, 55.9430]);
    const { urls, fetchImpl } = fakeFetch([near, far, POSTCODE, same]);
    const results = await searchAddressSuggestions('George Square', {
      token: 'pk.test', fetchImpl, withinPostcode: { postcode: 'G2 1DU', center: POSTCODE.center },
    });
    expect(results.map((r) => r.id)).toEqual(['address.same', 'address.near']);
    expect(urls[0]).toContain(encodeURIComponent('George Square, G2 1DU'));
    expect(urls[0]).toContain('types=address&');
  });

  it('reports a failed or unconfigured search as an error, not as no results', async () => {
    await expect(searchAddressSuggestions('G2 1DU', { token: 'pk.test', fetchImpl: fakeFetch([], 401).fetchImpl })).rejects.toMatchObject({ name: 'AddressSearchError', status: 401 });
    await expect(searchAddressSuggestions('G2 1DU', { token: 'pk.test', fetchImpl: fakeFetch([], 429).fetchImpl })).rejects.toThrow(/busy/);
    await expect(searchAddressSuggestions('G2 1DU', { token: '', fetchImpl: fakeFetch([]).fetchImpl })).rejects.toThrow(/not available/);
    expect(await searchAddressSuggestions('G2', { token: '', fetchImpl: fakeFetch([]).fetchImpl })).toEqual([]);
  });

  it('every booking form uses the shared search, never the old city-level query', () => {
    const root = path.resolve(__dirname, '..', '..');
    const forms = [
      'components/booking/StepLocation.tsx',
      'components/admin/quick-book/QuickBookForm.tsx',
      'components/admin/assisted-chat/AssistedChatPage.tsx',
    ];
    for (const form of forms) {
      const source = fs.readFileSync(path.join(root, form), 'utf8');
      expect(source, form).not.toMatch(/types=address,postcode,place/);
      expect(source, form).toMatch(/searchAddressSuggestions|useAddressAutocomplete/);
    }
    const assisted = fs.readFileSync(path.join(root, 'components/admin/assisted-chat/AssistedChatPage.tsx'), 'utf8');
    expect(assisted).toMatch(/const bookingSaved = Boolean\(draft\.dispatchedRefNumber \|\| paymentResult\)/);
    expect(assisted).toMatch(/readOnly=\{bookingSaved\}/);
  });

  it('keeps the postcode of a postcode result and marks an approximate address', () => {
    expect(extractPostcode(POSTCODE)).toBe('G2 1DU');
    expect(extractPostcode(ADDRESS)).toBe('G40 1QB');
    expect(approximatePostcodeAddress('G2 1DU', POSTCODE)).toBe('G2 1DU, Glasgow (postcode centre, house number not confirmed)');
  });
});
