import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import nextConfig from '@/next.config';
import { services, serviceCities, getAreaBySlug, getAreasForCity } from '@/lib/areas';
import { EMERGENCY_SERVICE_AREAS } from '@/lib/ads/emergencyCampaign';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { isServiceAreaIndexable, isServiceCityIndexable } from '@/lib/seo/indexability';
import { getPriorityServiceAreaParams, getPriorityServiceCityParams } from '@/lib/seo/priority';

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

describe('indexability gate', () => {
  it('indexes an enriched Glasgow area for mobile tyre fitting', () => {
    expect(isServiceCityIndexable('mobile-tyre-fitting', 'glasgow')).toBe(true);
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'govan')).toBe(true);
    expect(isServiceAreaIndexable('puncture-repair', 'edinburgh', 'leith')).toBe(true);
  });

  it('does not index an area without its own local content', () => {
    expect(isServiceAreaIndexable('mobile-tyre-fitting', 'glasgow', 'pollok')).toBe(false);
    expect(isServiceAreaIndexable('puncture-repair', 'glasgow', 'springburn')).toBe(false);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'glasgow', 'parkhead')).toBe(false);
  });

  it('keeps emergency pages out of search where fitters do not go out round the clock', () => {
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'lerwick')).toBe(false);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'lerwick', 'scalloway')).toBe(false);
    expect(isServiceCityIndexable('emergency-tyre-fitting', 'dundee')).toBe(false);
    expect(isServiceAreaIndexable('emergency-tyre-fitting', 'dundee', 'broughty-ferry')).toBe(false);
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
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__tests__' && name !== 'node_modules') walk(path);
        } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(name)) {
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
  });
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
    const thin = await serviceAreaMetadata({ params: Promise.resolve({ service: 'mobile-tyre-fitting', city: 'glasgow', area: 'pollok' }) });
    expect(thin.robots).toEqual(NO_INDEX);
    expect(thin.alternates?.canonical).toBe(`${SITE}/mobile-tyre-fitting/glasgow/pollok`);

    const enriched = await serviceAreaMetadata({ params: Promise.resolve({ service: 'mobile-tyre-fitting', city: 'glasgow', area: 'govan' }) });
    expect(enriched.robots).toBeUndefined();
  });

  it('gates the local emergency and puncture pages, and keeps their ad landing areas indexable', async () => {
    const islands = await emergencyAreaMetadata({ params: Promise.resolve({ city: 'lerwick', area: 'scalloway' }) });
    expect(islands.robots).toEqual(NO_INDEX);
    expect(islands.alternates?.canonical).toBe(`${SITE}/emergency-tyre-fitting/lerwick/scalloway`);
    expect((await emergencyAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'govan' }) })).robots).toBeUndefined();
    expect((await emergencyAreaMetadata({ params: Promise.resolve({ city: 'dundee', area: 'city-centre' }) })).robots).toBeUndefined();

    const thin = await punctureAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'pollok' }) });
    expect(thin.robots).toEqual(NO_INDEX);
    expect(thin.alternates?.canonical).toBe(`${SITE}/puncture-repair/glasgow/pollok`);
    expect((await punctureAreaMetadata({ params: Promise.resolve({ city: 'glasgow', area: 'govan' }) })).robots).toBeUndefined();
    expect((await punctureAreaMetadata({ params: Promise.resolve({ city: 'aberdeen', area: 'city-centre' }) })).robots).toBeUndefined();
  });

  it('uses the same robots value buildPageMetadata sends for noIndex', () => {
    expect(buildPageMetadata({ title: 'T', description: 'D', path: '/', noIndex: true }).robots).toEqual(NO_INDEX);
  });
});
