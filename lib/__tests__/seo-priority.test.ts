import { describe, it, expect } from 'vitest';
import {
  getPriorityServiceCityParams,
  getPriorityServiceAreaParams,
} from '@/lib/seo/priority';
import { services, serviceCities, getAreasForCity } from '@/lib/areas';
import { isServiceAreaIndexable, isServiceCityIndexable } from '@/lib/seo/indexability';

describe('SEO priority — generateStaticParams gating', () => {
  it('prebuilds every indexable service × city page, and only those', () => {
    const params = getPriorityServiceCityParams();
    // The city list grows over time; the invariant is full coverage of the
    // pages the indexability gate lets into search, not a fixed count.
    const indexable = services.flatMap((service) =>
      serviceCities
        .filter((city) => isServiceCityIndexable(service.slug, city))
        .map((city) => `${service.slug}/${city}`),
    );
    expect(params.map((p) => `${p.service}/${p.city}`)).toEqual(indexable);
    expect(new Set(params.map((p) => `${p.service}/${p.city}`)).size).toBe(params.length);
  });

  it('prebuilds only service-area pages that pass the indexability gate', () => {
    for (const p of getPriorityServiceAreaParams()) {
      expect(isServiceAreaIndexable(p.service, p.city, p.area), `/${p.service}/${p.city}/${p.area}`).toBe(true);
    }
  });

  it('keeps prebuilt service-area count conservative (≤ 100)', () => {
    const params = getPriorityServiceAreaParams();
    expect(params.length).toBeGreaterThan(0);
    expect(params.length).toBeLessThanOrEqual(100);
  });

  it('only references area slugs that exist in lib/areas data', () => {
    const params = getPriorityServiceAreaParams();
    for (const p of params) {
      const slugs = new Set(getAreasForCity(p.city).map((a) => a.slug));
      expect(slugs.has(p.area)).toBe(true);
    }
  });

  it('only references known service slugs', () => {
    const known = new Set(services.map((s) => s.slug));
    for (const p of getPriorityServiceAreaParams()) {
      expect(known.has(p.service)).toBe(true);
    }
  });
});
