/**
 * Which service-city and service-area pages search engines should index.
 *
 * A page that fails the gate still renders, keeps its self-referencing
 * canonical and is still linked; it only gets robots `noindex, follow`, and
 * it is left out of the sitemap and of the priority prebuild lists for the
 * /[service] routes (the /emergency-tyre-fitting and /puncture-repair area
 * routes still list every area). This keeps thin or misleading location
 * pages out of search without breaking any URL.
 */

import { getAreaBySlug, getServiceBySlug } from '@/lib/areas';
import { getCityBySlug } from '@/lib/cities';
import { getNeighborhoodEnrichment } from '@/lib/data/neighborhoodEnrichment';
import {
  EMERGENCY_SERVICE_AREAS,
  getEmergencyServiceArea,
  getPunctureRepairServiceArea,
} from '@/lib/ads/emergencyCampaign';
import { responseTimeForCity, responseTimeForPlace } from '@/lib/seo/response-time';

const EMERGENCY_SERVICE = 'emergency-tyre-fitting';
const PUNCTURE_SERVICE = 'puncture-repair';

/**
 * A /[service]/[city] page is indexable unless it is the emergency service in
 * a city without round-the-clock fitter cover. Unknown slugs are not indexable.
 */
export function isServiceCityIndexable(serviceSlug: string, citySlug: string): boolean {
  if (!getServiceBySlug(serviceSlug) || !getCityBySlug(citySlug)) return false;
  if (serviceSlug === EMERGENCY_SERVICE && !responseTimeForCity(citySlug).roundTheClock) return false;
  return true;
}

/**
 * The local emergency and puncture pages that Google Ads campaigns land on
 * (lib/ads/emergencyCampaign.ts). The owner decided on 20 Dec 2026 to keep
 * them in search and in the sitemap whatever the rules below say.
 */
function isAdLandingArea(serviceSlug: string, citySlug: string, areaSlug: string): boolean {
  if (serviceSlug === EMERGENCY_SERVICE) return getEmergencyServiceArea(citySlug, areaSlug) !== undefined;
  if (serviceSlug === PUNCTURE_SERVICE) return getPunctureRepairServiceArea(citySlug, areaSlug) !== undefined;
  return false;
}

/**
 * A listed area that repeats a Google Ads landing area of the same service
 * under another slug, such as /puncture-repair/aberdeen/aberdeen-city-centre
 * next to the ad page /puncture-repair/aberdeen/city-centre. Both build the
 * same title and description from the area name, so only the ad page is
 * indexed.
 */
function repeatsAdLandingArea(serviceSlug: string, citySlug: string, area: { slug: string; name: string }): boolean {
  return EMERGENCY_SERVICE_AREAS.some(
    (ad) =>
      ad.citySlug === citySlug &&
      ad.areaSlug !== area.slug &&
      ad.areaName.toLowerCase() === area.name.toLowerCase() &&
      isAdLandingArea(serviceSlug, ad.citySlug, ad.areaSlug),
  );
}

/**
 * A /[service]/[city]/[area] page is indexable only when the area has its own
 * local content (neighbourhood enrichment), its service-city page is
 * indexable, and, for the emergency service, fitters go out round the clock
 * at the area's postcode. Google Ads landing areas are always indexable, and
 * a listed area that repeats one of them is not. Unknown slugs are not
 * indexable.
 */
export function isServiceAreaIndexable(serviceSlug: string, citySlug: string, areaSlug: string): boolean {
  if (isAdLandingArea(serviceSlug, citySlug, areaSlug)) return true;

  const area = getAreaBySlug(citySlug, areaSlug);
  if (!area || !getNeighborhoodEnrichment(citySlug, areaSlug)) return false;
  if (repeatsAdLandingArea(serviceSlug, citySlug, area)) return false;
  if (!isServiceCityIndexable(serviceSlug, citySlug)) return false;
  if (serviceSlug === EMERGENCY_SERVICE && !responseTimeForPlace({ postcode: area.postcode, citySlug }).roundTheClock) {
    return false;
  }
  return true;
}
