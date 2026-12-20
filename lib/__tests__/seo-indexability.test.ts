import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import nextConfig from '@/next.config';
import { services, serviceCities, getAreaBySlug, getAreasForCity, getServiceBySlug } from '@/lib/areas';
import { getCityBySlug } from '@/lib/cities';
import {
  EMERGENCY_SERVICE_AREAS,
  getEmergencyServiceArea,
  getPunctureRepairServiceArea,
} from '@/lib/ads/emergencyCampaign';
import { getNeighborhoodEnrichment } from '@/lib/data/neighborhoodEnrichment';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { isServiceAreaIndexable, isServiceCityIndexable } from '@/lib/seo/indexability';
import { getPriorityServiceAreaParams, getPriorityServiceCityParams } from '@/lib/seo/priority';
import { responseTimeForPlace } from '@/lib/seo/response-time';
import { SEARCH_LANDING_PAGES } from '@/lib/seo/search-landing-pages';

// Only metadata is tested here, so the page bodies are replaced.
vi.mock('@/components/seo/ServiceCityContent', () => ({ ServiceCityContent: () => null }));
vi.mock('@/components/seo/ServiceAreaContent', () => ({ ServiceAreaContent: () => null }));
vi.mock('@/components/ui/Nav', () => ({ Nav: () => null }));
vi.mock('@/components/ui/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/marketing/EmergencyHero', () => ({ EmergencyHero: () => null }));
vi.mock('@/components/marketing/EmergencyTrustBar', () => ({ EmergencyTrustBar: () => null }));
vi.mock('@/components/marketing/EmergencyServiceCards', () => ({ EmergencyServiceCards: () => null }));
vi.mock('@/components/marketing/EmergencyCoverageSection', () => ({ EmergencyCoverageSection: () => null }));
vi.mock('@/components/marketing/EmergencyPricingSection', () => ({ EmergencyPricingSection: () => null }));
vi.mock('@/components/marketing/EmergencyFaq', () => ({ EmergencyFaq: () => null }));
vi.mock('@/components/conversion/StickyMobileEmergencyBar', () => ({ StickyMobileEmergencyBar: () => null }));

// Importing the sitemap pulls in lib/db, which needs a URL to initialise; the
// tyre query is wrapped in try/catch and returns nothing without a database.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
}

const { default: sitemap } = await import('@/app/sitemap');
const { generateMetadata: serviceCityMetadata } = await import('@/app/(public)/[service]/[city]/page');
const { generateMetadata: serviceAreaMetadata } = await import('@/app/(public)/[service]/[city]/[area]/page');
const { generateMetadata: emergencyAreaMetadata } = await import('@/app/(public)/emergency-tyre-fitting/[city]/[area]/page');
const { generateMetadata: punctureAreaMetadata } = await import('@/app/(public)/puncture-repair/[city]/[area]/page');

const SITE = 'https://www.tyrerescue.uk';
const SERVICE_ROUTE = /^\/(mobile-tyre-fitting|emergency-tyre-fitting|puncture-repair)\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?$/;
const NO_INDEX = { index: false, follow: true };
const REMOVED = [
  { slug: 'tyre-repair', mergedInto: 'puncture-repair' },
  { slug: 'tyre-fitting', mergedInto: 'mobile-tyre-fitting' },
] as const;

const district = (postcode: string) => postcode.trim().split(/\s+/)[0].toUpperCase();
const serviceCityByName = new Map(serviceCities.map((slug) => [getCityBySlug(slug)!.name.toLowerCase(), slug]));
const landings = (path: string) => SEARCH_LANDING_PAGES.get(path) ?? 0;
const hasLocalContent = (city: string, area: string) => Boolean(getNeighborhoodEnrichment(city, area));

function isAdLanding(service: string, city: string, area: string): boolean {
  if (service === 'emergency-tyre-fitting') return getEmergencyServiceArea(city, area) !== undefined;
  if (service === 'puncture-repair') return getPunctureRepairServiceArea(city, area) !== undefined;
  return false;
}

function isIndexablePath(path: string): boolean {
  const [, service, city, area] = SERVICE_ROUTE.exec(path)!;
  return area ? isServiceAreaIndexable(service, city, area) : isServiceCityIndexable(service, city);
}

/** The other pages of the same service for the place a listed area describes. */
function samePlacePaths(service: string, city: string, areaSlug: string): string[] {
  const area = getAreaBySlug(city, areaSlug)!;
  const name = area.name.toLowerCase();
  const paths: string[] = [];
  for (const ad of EMERGENCY_SERVICE_AREAS) {
    if (ad.citySlug !== city || ad.areaSlug === areaSlug || ad.areaName.toLowerCase() !== name) continue;
    if (service === 'emergency-tyre-fitting') paths.push(ad.emergencyPath);
    if (service === 'puncture-repair' && 'punctureRepairPath' in ad) paths.push(ad.punctureRepairPath);
  }
  const namesake = serviceCityByName.get(name);
  if (namesake) paths.push(`/${service}/${namesake}`);
  for (const other of serviceCities) {
    for (const listed of getAreasForCity(other)) {
      if (other === city && listed.slug === areaSlug) continue;
      if (listed.name.toLowerCase() === name && district(listed.postcode) === district(area.postcode)) {
        paths.push(`/${service}/${other}/${listed.slug}`);
      }
    }
  }
  return paths;
}

/** One key per place and service: a city, a listed area's name and postcode district, or an ad-only area. */
function placeOf(service: string, city: string, areaSlug: string | undefined): string {
  if (!areaSlug) return `${service}|${getCityBySlug(city)!.name.toLowerCase()}`;
  const listed = getAreaBySlug(city, areaSlug);
  if (!listed) return `${service}|ad|${city}|${areaSlug}`;
  const name = listed.name.toLowerCase();
  return serviceCityByName.has(name) ? `${service}|${name}` : `${service}|${name}|${district(listed.postcode)}`;
}

describe('indexability gate', () => {
  it('indexes an enriched Glasgow area for mobile tyre fitting', () => {
    expect(isServiceCityIndexable('mobile-tyre-fitting', 'glasgow')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'govan')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'edinburgh', 'leith')).toBe(true);
  });

  it('does not index an area without its own local content or search visits', () => {
    for (const path of [
      '/mobile-tyre-fitting/glasgow/hyndland',
      '/puncture-repair/glasgow/riddrie',
      '/emergency-tyre-fitting/glasgow/toryglen',
    ]) {
      expect(SEARCH_LANDING_PAGES.has(path), path).toBe(false);
    }
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'hyndland')).toBe(false);
    expect(isServiceAreaIndexable('puncture-repair', 'glasgow', 'riddrie')).toBe(false);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'glasgow', 'toryglen')).toBe(false);
  });

  it('keeps pages that bring in search visits indexable unless they repeat another page for the same place', () => {
    for (const path of [
      '/mobile-tyre-fitting/edinburgh/tranent',
      '/puncture-repair/glasgow/pollok',
      '/emergency-tyre-fitting/dumfries',
      '/emergency-tyre-fitting/dumfries/lockerbie',
    ]) {
      expect(landings(path), path).toBeGreaterThan(0);
    }
    expect(hasLocalContent('edinburgh', 'tranent')).toBe(false);
    expect(hasLocalContent('glasgow', 'pollok')).toBe(false);
    // No local content, but people land on them from search.
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'edinburgh', 'tranent')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'glasgow', 'pollok')).toBe(true);
    // Emergency pages outside the round-the-clock area that people found from search.
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'dumfries')).toBe(true);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'dumfries', 'lockerbie')).toBe(true);

    for (const path of SEARCH_LANDING_PAGES.keys()) {
      const [, service, city, area] = SERVICE_ROUTE.exec(path)!;
      if (!area) {
        expect(isServiceCityIndexable(service, city), path).toBe(true);
        continue;
      }
      // A page left out of search must leave an indexable page of the same service for that place.
      const kept = isServiceAreaIndexable(service, city, area) || samePlacePaths(service, city, area).some(isIndexablePath);
      expect(kept, path).toBe(true);
    }
  });

  it('keeps one page of each service per place', () => {
    // Tranent is listed under Edinburgh and East Lothian; the Edinburgh page brings in more search visits.
    expect(landings('/mobile-tyre-fitting/edinburgh/tranent')).toBeGreaterThan(landings('/mobile-tyre-fitting/east-lothian/tranent'));
    expect(hasLocalContent('east-lothian', 'tranent')).toBe(false);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'edinburgh', 'tranent')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'east-lothian', 'tranent')).toBe(false);

    // A clear lead in search visits beats local content: North Berwick under Edinburgh.
    expect(landings('/mobile-tyre-fitting/edinburgh/north-berwick')).toBeGreaterThanOrEqual(
      landings('/mobile-tyre-fitting/east-lothian/north-berwick') + 2,
    );
    expect(hasLocalContent('east-lothian', 'north-berwick')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'edinburgh', 'north-berwick')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'east-lothian', 'north-berwick')).toBe(false);

    // A lead of one visit does not: Renfrew under Paisley and Montrose under Arbroath have local content.
    expect(landings('/mobile-tyre-fitting/glasgow/renfrew')).toBe(landings('/mobile-tyre-fitting/paisley/renfrew-paisley') + 1);
    expect(hasLocalContent('paisley', 'renfrew-paisley')).toBe(true);
    expect(hasLocalContent('glasgow', 'renfrew')).toBe(false);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'paisley', 'renfrew-paisley')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'renfrew')).toBe(false);
    expect(landings('/mobile-tyre-fitting/dundee/montrose')).toBe(landings('/mobile-tyre-fitting/arbroath/montrose') + 1);
    expect(hasLocalContent('arbroath', 'montrose')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'arbroath', 'montrose')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'dundee', 'montrose')).toBe(false);

    // Musselburgh brings in as many visits under both, so the page with local content holds the place.
    expect(landings('/mobile-tyre-fitting/edinburgh/musselburgh')).toBe(landings('/mobile-tyre-fitting/east-lothian/musselburgh'));
    expect(hasLocalContent('east-lothian', 'musselburgh')).toBe(true);
    expect(hasLocalContent('edinburgh', 'musselburgh')).toBe(false);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'east-lothian', 'musselburgh')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'edinburgh', 'musselburgh')).toBe(false);

    // A full tie goes to the city listed first: Glasgow for Bothwell, Edinburgh for Tranent.
    expect(landings('/mobile-tyre-fitting/glasgow/bothwell')).toBe(landings('/mobile-tyre-fitting/hamilton/bothwell-hamilton'));
    expect(hasLocalContent('glasgow', 'bothwell') || hasLocalContent('hamilton', 'bothwell-hamilton')).toBe(false);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'bothwell')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'hamilton', 'bothwell-hamilton')).toBe(false);
    expect(landings('/puncture-repair/edinburgh/tranent')).toBe(landings('/puncture-repair/east-lothian/tranent'));
    expect(isServiceAreaIndexable('puncture-repair', 'edinburgh', 'tranent')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'east-lothian', 'tranent')).toBe(false);

    // Pitlochry has its own city page, so the Pitlochry area under Perth is left out.
    expect(isServiceCityIndexable('mobile-tyre-fitting', 'pitlochry')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'perth', 'pitlochry')).toBe(false);

    // Places that only share a name stay apart: Town Centre in Kilmarnock (KA1) and in Greenock (PA15).
    for (const [city, area] of [['kilmarnock', 'kilmarnock-town-centre'], ['greenock', 'greenock-town-centre']]) {
      expect(landings(`/mobile-tyre-fitting/${city}/${area}`)).toBe(0);
      expect(hasLocalContent(city, area)).toBe(true);
      expect(isServiceAreaIndexable('mobile-tyre-fitting', city, area), area).toBe(true);
    }
  });

  it('keeps exactly one page of each service for a place whenever one of its pages could be indexed', () => {
    const places = new Map<string, { city: string; slug: string; name: string; postcode: string }[]>();
    for (const city of serviceCities) {
      for (const area of getAreasForCity(city)) {
        const key = `${area.name.toLowerCase()}|${district(area.postcode)}`;
        places.set(key, [...(places.get(key) ?? []), { city, slug: area.slug, name: area.name, postcode: area.postcode }]);
      }
    }
    // The landing, local-content and cover rules for one listing, without the rules against repeats.
    const passesOnItsOwn = (service: string, l: { city: string; slug: string; postcode: string }) =>
      landings(`/${service}/${l.city}/${l.slug}`) > 0 ||
      (hasLocalContent(l.city, l.slug) &&
        isServiceCityIndexable(service, l.city) &&
        (service !== 'emergency-tyre-fitting' || responseTimeForPlace({ postcode: l.postcode, citySlug: l.city }).roundTheClock));

    const wrong: string[] = [];
    for (const { slug: service } of services) {
      for (const [place, listings] of places) {
        const name = listings[0].name.toLowerCase();
        const pages = new Set<string>();
        let couldIndex = false;
        for (const l of listings) {
          pages.add(`/${service}/${l.city}/${l.slug}`);
          if (passesOnItsOwn(service, l) || isAdLanding(service, l.city, l.slug)) couldIndex = true;
          for (const ad of EMERGENCY_SERVICE_AREAS) {
            if (ad.citySlug !== l.city || ad.areaName.toLowerCase() !== name || !isAdLanding(service, ad.citySlug, ad.areaSlug)) continue;
            pages.add(`/${service}/${ad.citySlug}/${ad.areaSlug}`);
            couldIndex = true;
          }
        }
        const namesake = serviceCityByName.get(name);
        if (namesake) {
          pages.add(`/${service}/${namesake}`);
          if (isServiceCityIndexable(service, namesake)) couldIndex = true;
        }
        const indexed = [...pages].filter(isIndexablePath);
        if (indexed.length !== (couldIndex ? 1 : 0)) wrong.push(`${service} ${place}: [${indexed.join(' ')}]`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('holds only organic search landings on listed service pages, under their final URL', () => {
    expect(SEARCH_LANDING_PAGES.size).toBeGreaterThan(500);
    for (const [path, landings] of SEARCH_LANDING_PAGES) {
      const match = SERVICE_ROUTE.exec(path);
      expect(match, path).not.toBeNull();
      const [, service, city, area] = match!;
      expect(getServiceBySlug(service), path).toBeDefined();
      expect(getCityBySlug(city), path).toBeDefined();
      if (area) {
        expect(getAreaBySlug(city, area), path).toBeDefined();
        // Ad landing areas are always indexable, so the snapshot leaves them out.
        expect(isAdLanding(service, city, area), path).toBe(false);
      }
      expect(Number.isInteger(landings) && landings > 0, path).toBe(true);
    }
  });

  it('keeps emergency pages out of search where fitters do not go out round the clock', () => {
    for (const path of [
      '/emergency-tyre-fitting/lerwick',
      '/emergency-tyre-fitting/lerwick/scalloway',
      '/emergency-tyre-fitting/perth',
      '/emergency-tyre-fitting/dundee/broughty-ferry',
    ]) {
      expect(SEARCH_LANDING_PAGES.has(path), path).toBe(false);
    }
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'lerwick')).toBe(false);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'lerwick', 'scalloway')).toBe(false);
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'perth')).toBe(false);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'dundee', 'broughty-ferry')).toBe(false);
    // Its only Google landings came while it was a Google Ads final URL, so they do not count.
    expect(SEARCH_LANDING_PAGES.has('/emergency-tyre-fitting/dundee')).toBe(false);
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'dundee')).toBe(false);
    // The same islands area is still indexed for a service that does not promise emergency cover.
    expect(isServiceCityIndexable('mobile-tyre-fitting', 'lerwick')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'lerwick', 'scalloway')).toBe(true);
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'glasgow')).toBe(true);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'edinburgh', 'leith')).toBe(true);
  });

  it('rejects unknown services, cities and areas, including the removed services', () => {
    expect(isServiceCityIndexable('unknown-service', 'glasgow')).toBe(false);
    expect(isServiceCityIndexable('mobile-tyre-fitting', 'atlantis')).toBe(false);
    expect(isServiceAreaIndexable('unknown-service', 'glasgow', 'govan')).toBe(false);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'atlantis', 'govan')).toBe(false);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'atlantis')).toBe(false);
    for (const { slug } of REMOVED) {
      expect(isServiceCityIndexable(slug, 'glasgow')).toBe(false);
      expect(isServiceAreaIndexable(slug, 'glasgow', 'govan')).toBe(false);
    }
  });

  it('keeps only the ad page where a listed area repeats it under another slug', () => {
    expect(isServiceAreaIndexable('puncture-repair', 'aberdeen', 'city-centre')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'aberdeen', 'aberdeen-city-centre')).toBe(false);
    expect(isServiceAreaIndexable('puncture-repair', 'inverness', 'city-centre')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'inverness', 'inverness-city-centre')).toBe(false);
    // With no ad page for the same service there is nothing to repeat.
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'aberdeen', 'aberdeen-city-centre')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'kilmarnock', 'kilmarnock-town-centre')).toBe(true);
  });

  it('keeps every Google Ads landing area indexable (owner decision, 20 Dec 2026)', () => {
    for (const area of EMERGENCY_SERVICE_AREAS) {
      expect(isServiceAreaIndexable('emergency-tyre-fitting', area.citySlug, area.areaSlug), area.emergencyPath).toBe(true);
      if ('punctureRepairPath' in area) {
        expect(isServiceAreaIndexable('puncture-repair', area.citySlug, area.areaSlug), area.punctureRepairPath).toBe(true);
      }
    }
  });
});

describe('sitemap', () => {
  it('lists every service page that passes the gate and none that fails it', async () => {
    const paths = new Set((await sitemap()).map((entry) => entry.url.replace(SITE, '')));

    for (const path of paths) {
      const match = SERVICE_ROUTE.exec(path);
      if (!match) continue;
      const [, service, city, area] = match;
      const indexable = area ? isServiceAreaIndexable(service, city, area) : isServiceCityIndexable(service, city);
      expect(indexable, path).toBe(true);
    }

    for (const service of services) {
      for (const city of serviceCities) {
        expect(paths.has(`/${service.slug}/${city}`)).toBe(isServiceCityIndexable(service.slug, city));
        for (const area of getAreasForCity(city)) {
          expect(paths.has(`/${service.slug}/${city}/${area.slug}`)).toBe(isServiceAreaIndexable(service.slug, city, area.slug));
        }
      }
    }
  });

  it('keeps every Google Ads landing area and lists no redirected URL', async () => {
    const paths = new Set((await sitemap()).map((entry) => entry.url.replace(SITE, '')));

    for (const area of EMERGENCY_SERVICE_AREAS) {
      expect(paths.has(area.emergencyPath), area.emergencyPath).toBe(true);
      if ('punctureRepairPath' in area) expect(paths.has(area.punctureRepairPath), area.punctureRepairPath).toBe(true);
    }
    for (const path of paths) {
      expect(path).not.toMatch(/^\/(?:tyre-repair|tyre-fitting|services)(?:\/|$)/);
    }
  });

  it('never lists two pages of one service for the same place, across cities either', async () => {
    const seen = new Map<string, string>();
    for (const { url } of await sitemap()) {
      const path = url.replace(SITE, '');
      const match = SERVICE_ROUTE.exec(path);
      if (!match) continue;
      const [, service, city, areaSlug] = match;
      const place = placeOf(service, city, areaSlug);
      expect(seen.get(place), `${path} repeats ${seen.get(place)}`).toBeUndefined();
      seen.set(place, path);
    }
  });

  it('never lists two pages of one service for the same named place in a city', async () => {
    const seen = new Map<string, string>();
    for (const { url } of await sitemap()) {
      const path = url.replace(SITE, '');
      const match = SERVICE_ROUTE.exec(path);
      if (!match?.[3]) continue;
      const [, service, city, areaSlug] = match;
      const name = getAreaBySlug(city, areaSlug)?.name
        ?? EMERGENCY_SERVICE_AREAS.find((ad) => ad.citySlug === city && ad.areaSlug === areaSlug)?.areaName;
      expect(name, path).toBeDefined();
      const place = `${service}/${city}/${name!.toLowerCase()}`;
      expect(seen.get(place), `${path} repeats ${seen.get(place)}`).toBeUndefined();
      seen.set(place, path);
    }
  });
});

describe('static prebuild', () => {
  it('prebuilds every indexable service-city page and nothing else', () => {
    const expected = services.flatMap((service) =>
      serviceCities
        .filter((city) => isServiceCityIndexable(service.slug, city))
        .map((city) => ({ service: service.slug, city })),
    );
    expect(getPriorityServiceCityParams()).toEqual(expected);
  });

  it('prebuilds only indexable service-area pages', () => {
    const params = getPriorityServiceAreaParams();
    expect(params.length).toBeGreaterThan(0);
    for (const { service, city, area } of params) {
      expect(isServiceAreaIndexable(service, city, area), `/${service}/${city}/${area}`).toBe(true);
    }
  });
});

describe('merged services', () => {
  it('keeps exactly the three services that are not duplicates', () => {
    expect(services.map((service) => service.slug)).toEqual([
      'mobile-tyre-fitting',
      'emergency-tyre-fitting',
      'puncture-repair',
    ]);
  });

  it('permanently redirects both removed services at city and area depth', async () => {
    const redirects = await nextConfig.redirects!();
    for (const { slug, mergedInto } of REMOVED) {
      expect(redirects).toContainEqual({ source: `/${slug}/:city`, destination: `/${mergedInto}/:city`, permanent: true });
      expect(redirects).toContainEqual({ source: `/${slug}/:city/:area`, destination: `/${mergedInto}/:city/:area`, permanent: true });
    }
  });

  it('never sends a redirect to another redirect', async () => {
    const redirects = await nextConfig.redirects!();
    const sourcePattern = (source: string) =>
      new RegExp(`^${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z0-9_]+/g, '[^/]+')}$`);
    for (const redirect of redirects) {
      const landing = redirect.destination.replace(/:[A-Za-z0-9_]+/g, 'glasgow');
      for (const other of redirects) {
        expect(sourcePattern(other.source).test(landing), `${redirect.source} -> ${landing} -> ${other.destination}`).toBe(false);
      }
    }
  });

  it('leaves no internal link or slug pointing at a removed service', () => {
    const root = process.cwd();
    const sourceFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(path);
        } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
          sourceFiles.push(path);
        }
      }
    };
    // scripts/ holds the Google Ads Editor import generators, whose final URLs must never redirect.
    for (const dir of ['app', 'components', 'lib', 'scripts']) walk(join(root, dir));
    sourceFiles.push(join(root, 'proxy.ts'));
    expect(sourceFiles.length).toBeGreaterThan(200);

    const offenders = sourceFiles.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      const hits: string[] = [];
      if (/\/tyre-(?:repair|fitting)\//.test(text)) hits.push('path prefix');
      if (/\/tyre-(?:repair|fitting)(?=['"`?#\s)]|$)/m.test(text)) hits.push('path');
      if (/['"`]tyre-(?:repair|fitting)['"`]/.test(text)) hits.push('slug');
      return hits.length ? [`${relative(root, file)}: ${hits.join(', ')}`] : [];
    });
    expect(offenders).toEqual([]);
    // Reads every source file: under the full suite, with every other file running alongside, that took 50 s.
  }, 120_000);
});

describe('page metadata', () => {
  it('marks a service-city page that fails the gate noindex and keeps its own canonical', async () => {
    const closed = await serviceCityMetadata({ params: Promise.resolve({ service: 'emergency-tyre-fitting', city: 'lerwick' }) });
    expect(closed.robots).toEqual(NO_INDEX);
    expect(closed.alternates?.canonical).toBe(`${SITE}/emergency-tyre-fitting/lerwick`);

    const open = await serviceCityMetadata({ params: Promise.resolve({ service: 'mobile-tyre-fitting', city: 'lerwick' }) });
    expect(open.robots).toBeUndefined();
    expect(open.alternates?.canonical).toBe(`${SITE}/mobile-tyre-fitting/lerwick`);
  });

  it('marks a service-area page that fails the gate noindex and keeps its own canonical', async () => {
    const thin = await serviceAreaMetadata({ params: Promise.resolve({ service: 'mobile-tyre-fitting', city: 'glasgow', area: 'hyndland' }) });
    expect(thin.robots).toEqual(NO_INDEX);
    expect(thin.alternates?.canonical).toBe(`${SITE}/mobile-tyre-fitting/glasgow/hyndland`);

    const enriched = await serviceAreaMetadata({ params: Promise.resolve({ service: 'mobile-tyre-fitting', city: 'glasgow', area: 'govan' }) });
    expect(enriched.robots).toBeUndefined();
  });

  it('gates the local emergency and puncture pages, and keeps their ad landing areas indexable', async () => {
    const islands = await emergencyAreaMetadata({ params: Promise.resolve({ city: 'lerwick', area: 'scalloway' }) });
    expect(islands.robots).toEqual(NO_INDEX);
    expect(islands.alternates?.canonical).toBe(`${SITE}/emergency-tyre-fitting/lerwick/scalloway`);
    expect((await emergencyAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'govan' }) })).robots).toBeUndefined();
    expect((await emergencyAreaMetadata({ params: Promise.resolve({ city: 'dundee', area: 'city-centre' }) })).robots).toBeUndefined();

    const thin = await punctureAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'riddrie' }) });
    expect(thin.robots).toEqual(NO_INDEX);
    expect(thin.alternates?.canonical).toBe(`${SITE}/puncture-repair/glasgow/riddrie`);
    // A thin area that people find from search stays indexable.
    expect((await punctureAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'pollok' }) })).robots).toBeUndefined();
    expect((await punctureAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'govan' }) })).robots).toBeUndefined();
    expect((await punctureAreaMetadata({ params: Promise.resolve({ city: 'aberdeen', area: 'city-centre' }) })).robots).toBeUndefined();
  });

  it('uses the same robots value buildPageMetadata sends for noIndex', () => {
    expect(buildPageMetadata({ title: 'T', description: 'D', path: '/', noIndex: true }).robots).toEqual(NO_INDEX);
  });
});
