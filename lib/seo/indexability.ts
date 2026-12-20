/**
 * Which service-city and service-area pages search engines should index.
 *
 * A page that fails the gate still renders, keeps its self-referencing
 * canonical and is still linked; it only gets robots `noindex, follow`, and
 * it is left out of the sitemap and of the priority prebuild lists for the
 * /[service] routes (the /emergency-tyre-fitting and /puncture-repair area
 * routes still list every area). This keeps thin, misleading or repeated
 * location pages out of search without breaking any URL. A page that people
 * already reach from a search engine stays indexable unless it repeats
 * another page of the same service for the same place.
 */

import { getAreaBySlug, getAreasForCity, getServiceBySlug, serviceCities, type Area } from '@/lib/areas';
import { getCityBySlug } from '@/lib/cities';
import { getNeighborhoodEnrichment } from '@/lib/data/neighborhoodEnrichment';
import {
  EMERGENCY_SERVICE_AREAS,
  getEmergencyServiceArea,
  getPunctureRepairServiceArea,
} from '@/lib/ads/emergencyCampaign';
import { responseTimeForCity, responseTimeForPlace } from '@/lib/seo/response-time';
import { SEARCH_LANDING_PAGES } from '@/lib/seo/search-landing-pages';

const EMERGENCY_SERVICE = 'emergency-tyre-fitting';
const PUNCTURE_SERVICE = 'puncture-repair';

/** Search-engine landings in the snapshot that keep a page indexable. */
const MIN_SEARCH_LANDINGS = 1;

function searchLandings(path: string): number {
  return SEARCH_LANDING_PAGES.get(path) ?? 0;
}

/**
 * Whether people already reach this page from a search engine
 * (lib/seo/search-landing-pages.ts). Taking such a page out of search would
 * only lose those visitors, so the content and cover rules below never do;
 * only the rules against repeated pages can.
 */
function earnsSearchVisits(path: string): boolean {
  return searchLandings(path) >= MIN_SEARCH_LANDINGS;
}

/**
 * A /[service]/[city] page is indexable unless it is the emergency service in
 * a city without round-the-clock fitter cover that brings in no search
 * visits. Unknown slugs are not indexable.
 */
export function isServiceCityIndexable(serviceSlug: string, citySlug: string): boolean {
  if (!getServiceBySlug(serviceSlug) || !getCityBySlug(citySlug)) return false;
  if (earnsSearchVisits(`/${serviceSlug}/${citySlug}`)) return true;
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
function repeatsAdLandingArea(serviceSlug: string, citySlug: string, area: Area): boolean {
  return EMERGENCY_SERVICE_AREAS.some(
    (ad) =>
      ad.citySlug === citySlug &&
      ad.areaSlug !== area.slug &&
      ad.areaName.toLowerCase() === area.name.toLowerCase() &&
      isAdLandingArea(serviceSlug, ad.citySlug, ad.areaSlug),
  );
}

let serviceCityByName: ReadonlyMap<string, string> | undefined;

/**
 * A listed area that carries the name of a service city, such as Pitlochry
 * under /perth next to the /pitlochry city page. The city page is the page
 * for that place, so the area page is not indexed while the city page is.
 */
function repeatsCityPage(serviceSlug: string, area: Area): boolean {
  serviceCityByName ??= new Map(
    serviceCities.flatMap((slug) => {
      const city = getCityBySlug(slug);
      return city ? [[city.name.toLowerCase(), slug] as const] : [];
    }),
  );
  const namesake = serviceCityByName.get(area.name.toLowerCase());
  return namesake !== undefined && isServiceCityIndexable(serviceSlug, namesake);
}

interface Listing {
  readonly citySlug: string;
  readonly cityOrder: number;
  readonly areaOrder: number;
  readonly area: Area;
}

let listingsByPlace: ReadonlyMap<string, readonly Listing[]> | undefined;

/** One place: the same area name in the same postcode district, such as Tranent EH33. */
function placeKey(area: Area): string {
  return `${area.name.toLowerCase()}|${area.postcode.trim().split(/\s+/)[0].toUpperCase()}`;
}

/** Every listing of the area's place across the service cities, its own included. */
function listingsOfPlace(area: Area): readonly Listing[] {
  if (!listingsByPlace) {
    const index = new Map<string, Listing[]>();
    serviceCities.forEach((citySlug, cityOrder) => {
      getAreasForCity(citySlug).forEach((listed, areaOrder) => {
        const key = placeKey(listed);
        index.set(key, [...(index.get(key) ?? []), { citySlug, cityOrder, areaOrder, area: listed }]);
      });
    });
    listingsByPlace = index;
  }
  return listingsByPlace.get(placeKey(area)) ?? [];
}

/**
 * The lead in search landings a listing needs to hold its place over a
 * listing with local content: one landing in six months says little about
 * which page people look for.
 */
const LANDING_LEAD_OVER_CONTENT = 2;

/**
 * Order between two listings of one place: more search landings first, then
 * the one with local content, then the city listed first in serviceCities.
 * Against a listing with local content, a lead of a single landing does not
 * count.
 */
function outranks(serviceSlug: string, a: Listing, b: Listing): boolean {
  const landingsA = searchLandings(`/${serviceSlug}/${a.citySlug}/${a.area.slug}`);
  const landingsB = searchLandings(`/${serviceSlug}/${b.citySlug}/${b.area.slug}`);
  const contentA = Boolean(getNeighborhoodEnrichment(a.citySlug, a.area.slug));
  const contentB = Boolean(getNeighborhoodEnrichment(b.citySlug, b.area.slug));
  const landingsDecide =
    contentA === contentB ? landingsA !== landingsB : Math.abs(landingsA - landingsB) >= LANDING_LEAD_OVER_CONTENT;
  if (landingsDecide) return landingsA > landingsB;
  if (contentA !== contentB) return contentA;
  if (a.cityOrder !== b.cityOrder) return a.cityOrder < b.cityOrder;
  return a.areaOrder < b.areaOrder;
}

/**
 * The search-visit, local-content and cover rules for one listed area,
 * without the rules against repeated pages.
 */
function passesAreaRules(serviceSlug: string, citySlug: string, area: Area): boolean {
  if (earnsSearchVisits(`/${serviceSlug}/${citySlug}/${area.slug}`)) return true;
  if (!getNeighborhoodEnrichment(citySlug, area.slug)) return false;
  if (!isServiceCityIndexable(serviceSlug, citySlug)) return false;
  if (serviceSlug === EMERGENCY_SERVICE && !responseTimeForPlace({ postcode: area.postcode, citySlug }).roundTheClock) {
    return false;
  }
  return true;
}

/**
 * A listed area that another service city lists too, such as Tranent under
 * both /edinburgh and /east-lothian. Both pages describe one place (for
 * mobile tyre fitting they even share a title), so only the listing that
 * outranks the others is indexed. A listing that is not indexable for its
 * own reasons never holds the place; a Google Ads landing page always does,
 * whether it is one of the listings or an ad page that one of them repeats.
 * Called only for an area that does not repeat its namesake city page; the
 * other listings share its name, so they do not either.
 */
function repeatsStrongerListing(serviceSlug: string, citySlug: string, area: Area): boolean {
  const listings = listingsOfPlace(area);
  const self = listings.find((listing) => listing.citySlug === citySlug && listing.area.slug === area.slug);
  if (!self) return false;
  return listings.some((other) => {
    if (other === self) return false;
    if (isAdLandingArea(serviceSlug, other.citySlug, other.area.slug)) return true;
    if (repeatsAdLandingArea(serviceSlug, other.citySlug, other.area)) return true;
    return outranks(serviceSlug, other, self) && passesAreaRules(serviceSlug, other.citySlug, other.area);
  });
}

/**
 * A /[service]/[city]/[area] page is indexable when it brings in search
 * visits, or when the area has its own local content (neighbourhood
 * enrichment), its service-city page is indexable and, for the emergency
 * service, fitters go out round the clock at the area's postcode. Google Ads
 * landing areas are always indexable. A listed area is not indexable when it
 * repeats another page of the same service for the same place: an ad landing
 * area under another slug, the city page it is named after, or a stronger
 * listing under another city. Unknown slugs are not indexable.
 */
export function isServiceAreaIndexable(serviceSlug: string, citySlug: string, areaSlug: string): boolean {
  if (isAdLandingArea(serviceSlug, citySlug, areaSlug)) return true;

  const area = getAreaBySlug(citySlug, areaSlug);
  if (!area || !getServiceBySlug(serviceSlug)) return false;
  if (repeatsAdLandingArea(serviceSlug, citySlug, area)) return false;
  if (repeatsCityPage(serviceSlug, area)) return false;
  if (!passesAreaRules(serviceSlug, citySlug, area)) return false;
  return !repeatsStrongerListing(serviceSlug, citySlug, area);
}
