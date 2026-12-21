import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import nextConfig from '@/next.config';
import { getAreaBySlug, getServiceBySlug } from '@/lib/areas';
import { cityContent } from '@/lib/data/cityContent';
import { getCityBySlug } from '@/lib/cities';
import {
  EMERGENCY_LANDING_PAGES,
  getEmergencyServiceArea,
  getPunctureRepairServiceArea,
} from '@/lib/ads/emergencyCampaign';
import { SEO_CRAWL_PATHS } from '@/lib/seo/crawl-pages';

/**
 * A next.config.ts redirect source as a pattern, the way Next reads it: letter
 * case is ignored, ":name" is one path segment, "/:name*", "/:name+" and
 * "/:name?" repeat that segment or make it optional, and one slash may follow.
 * Any other syntax stops the test until this helper learns to read it.
 */
function sourcePattern(source: string): RegExp {
  const unread = () => new Error(`Teach sourcePattern() to read "${source}"`);
  const body = source
    .split(/(\/?:[A-Za-z0-9_]+[*+?]?)/)
    .map((part) => {
      const param = /^(\/?):[A-Za-z0-9_]+([*+?]?)$/.exec(part);
      if (!param) {
        // A group, an escape, or a modifier with no parameter in front of it.
        if (/[(){}\\*+?]/.test(part)) throw unread();
        return part.replace(/[.^$|[\]]/g, '\\$&');
      }
      const [, slash, modifier] = param;
      // Next also repeats a parameter that follows a dot, as in "/file.:ext?".
      if (modifier && !slash) throw unread();
      const one = `${slash}[^/]+`;
      const many = `${one}(?:/[^/]+)*`;
      if (modifier === '*') return `(?:${many})?`;
      if (modifier === '+') return many;
      return modifier === '?' ? `(?:${one})?` : one;
    })
    .join('');
  return new RegExp(`^${body}/?$`, 'i');
}

/** The redirect a request for the path would get, if any. */
async function redirectFor(path: string): Promise<string | undefined> {
  if (path !== '/' && path.endsWith('/')) return `${path} -> ${path.slice(0, -1)}`;
  // A redirect with a has or missing condition depends on the request, not on the path alone.
  const redirects = (await nextConfig.redirects!()).filter((redirect) => !redirect.has && !redirect.missing);
  const hit = redirects.find((redirect) => sourcePattern(redirect.source).test(path));
  return hit && `${path} -> ${hit.destination}`;
}

async function redirecting(paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map(redirectFor));
  return found.filter((hit): hit is string => Boolean(hit));
}

const APP_DIR = join(process.cwd(), 'app');
// A route group such as (public) is a folder that adds nothing to the URL.
const ROUTE_ROOTS = [
  APP_DIR,
  ...readdirSync(APP_DIR).filter((name) => name.startsWith('(')).map((name) => join(APP_DIR, name)),
];

/** Whether a page file sits at exactly these segments. Names are compared by letter case on every system. */
function hasPageFile(root: string, segments: string[]): boolean {
  let dir = root;
  for (const segment of segments) {
    if (!readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory() && entry.name === segment)) return false;
    dir = join(dir, segment);
  }
  return readdirSync(dir).includes('page.tsx');
}

/**
 * Whether the site serves a page at the path: a page file of its own, or a
 * location page whose slugs are known. No other dynamic route is read here
 * (blog articles, comparisons, tyre products, price pages), so teach this
 * helper before listing one of those.
 */
function pageExists(path: string): boolean {
  const segments = path.split('/').filter(Boolean);
  // One leading slash, no empty segment, and no folder name that is not part of a URL.
  if (path !== `/${segments.join('/')}` || segments.some((segment) => /^[([]/.test(segment))) return false;
  if (ROUTE_ROOTS.some((root) => hasPageFile(root, segments))) return true;
  const [service, city, area] = segments;
  if (segments.length < 2 || segments.length > 3 || !getServiceBySlug(service) || !getCityBySlug(city)) return false;
  if (!area || getAreaBySlug(city, area)) return true;
  // An ad landing area that lib/areas.ts does not list. Its route serves it only
  // while pages render on request: the route sets dynamicParams = false, and its
  // generateStaticParams does not return these areas.
  if (service === 'emergency-tyre-fitting') return Boolean(getEmergencyServiceArea(city, area));
  return service === 'puncture-repair' && Boolean(getPunctureRepairServiceArea(city, area));
}

const CRAWL_ROUTE = 'app/api/admin/seo-analytics/crawl/route.ts';
const CRAWL_TABLE_READERS = ['app/api/admin/seo-analytics/route.ts', 'app/api/mobile/admin/seo/route.ts'];

const sourceOf = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');

/** Source files outside the tests whose text matches, as paths from the repo root. */
function filesMatching(pattern: RegExp): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(process.cwd(), dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(path);
      } else if (/\.tsx?$/.test(entry.name) && pattern.test(sourceOf(path))) {
        found.push(path);
      }
    }
  };
  for (const dir of ['app', 'components', 'lib', 'scripts']) walk(dir);
  return found.sort();
}

describe('the helpers of this file', () => {
  it('read a redirect source the way Next does', () => {
    const matches = (source: string, path: string) => sourcePattern(source).test(path);
    expect(matches('/services/:city', '/services/glasgow')).toBe(true);
    expect(matches('/services/:city', '/Services/Glasgow')).toBe(true);
    expect(matches('/services/:city', '/services/glasgow/govan')).toBe(false);
    expect(matches('/services/:city', '/services')).toBe(false);
    expect(matches('/mobile-tyre-fitting-:city-price', '/mobile-tyre-fitting-glasgow-price')).toBe(true);
    expect(matches('/old/:path*', '/old')).toBe(true);
    expect(matches('/old/:path*', '/old/a/b')).toBe(true);
    expect(matches('/old/:path+', '/old')).toBe(false);
    expect(matches('/old/:path+', '/old/a/b')).toBe(true);
    expect(matches('/old/:page?', '/old')).toBe(true);
    expect(matches('/old/:page?', '/old/a/b')).toBe(false);
    expect(matches('/terms', '/terms-of-service')).toBe(false);
    expect(matches('/:path*', '/')).toBe(true);

    for (const source of ['/old/(.*)', '/old{/:page}?', '/file.:ext?', '/a\\:b', '/old/*']) {
      expect(() => sourcePattern(source), source).toThrow('Teach sourcePattern()');
    }
  });

  it('find the redirects and the pages of this site', async () => {
    expect(await redirectFor('/services/glasgow')).toBe('/services/glasgow -> /mobile-tyre-fitting/:city');
    expect(await redirectFor('/tyre-repair/glasgow/govan')).toBe('/tyre-repair/glasgow/govan -> /puncture-repair/:city/:area');
    expect(await redirectFor('/book/')).toBe('/book/ -> /book');
    expect(await redirectFor('/mobile-tyre-fitting/glasgow')).toBeUndefined();
    expect(await redirectFor('/')).toBeUndefined();

    const real = ['/', '/book', '/pricing-faq', '/mobile-tyre-fitting', '/mobile-tyre-fitting/glasgow', '/mobile-tyre-fitting/glasgow/govan', '/emergency-tyre-fitting/glasgow/city-centre'];
    const missing = [
      '/bok', '/Book', '/mobile-tyre-fitting/inverurie', '/mobile-tyre-fitting/glasgow/not-an-area', '/tyre-repair/glasgow',
      '', 'book', '//book', '/mobile-tyre-fitting//glasgow', '/(public)/book', '/[service]/[city]',
    ];
    expect(real.filter((path) => !pageExists(path))).toEqual([]);
    expect(missing.filter(pageExists)).toEqual([]);
  });
});

describe('internal links to location pages', () => {
  // The city page links each neighbour as /{service}/{slug}; an unknown slug is a 404.
  it('names only real cities as nearby service areas', () => {
    expect(Object.keys(cityContent).length).toBeGreaterThan(30);
    const broken = Object.values(cityContent).flatMap((city) =>
      city.neighborCities.filter((slug) => !getCityBySlug(slug)).map((slug) => `${city.slug} -> ${slug}`),
    );
    expect(broken).toEqual([]);
  });

  // Every entry goes into the sitemap, so each must be a final URL of a real page.
  it('lists only real ad landing pages that do not redirect', async () => {
    const paths = EMERGENCY_LANDING_PAGES.map((page) => page.path);
    expect(paths.length).toBeGreaterThan(5);
    expect(await redirecting(paths)).toEqual([]);
    expect(paths.filter((path) => !pageExists(path))).toEqual([]);
  });
});

describe('admin SEO crawl', () => {
  // The crawl follows redirects and saves the target page under the listed
  // path, so a redirecting entry shows as a second row of its target.
  it('crawls only real pages that do not redirect', async () => {
    expect(SEO_CRAWL_PATHS.length).toBeGreaterThan(5);
    expect(new Set(SEO_CRAWL_PATHS).size).toBe(SEO_CRAWL_PATHS.length);
    expect(await redirecting(SEO_CRAWL_PATHS)).toEqual([]);
    expect(SEO_CRAWL_PATHS.filter((path) => !pageExists(path))).toEqual([]);
    expect(sourceOf(CRAWL_ROUTE)).toContain('for (const path of SEO_CRAWL_PATHS)');
  });

  // The crawl never deletes a row, so each reader must leave out the rows of
  // paths that are no longer crawled.
  it('shows crawl rows only for the pages still on the list', () => {
    for (const file of CRAWL_TABLE_READERS) {
      const code = sourceOf(file).replace(/^import\s[^;]*?\sfrom\s+['"][^'"]+['"];?/gm, '');
      // Each mention of the table as a whole is one read, and takes one filter.
      const reads = code.match(/\bpageAnalysis\b(?!\.)/g) ?? [];
      const filters = code.match(/\bonCrawlList\(\)/g) ?? [];
      expect(reads.length, file).toBeGreaterThan(0);
      expect(filters.length, file).toBe(reads.length);
      // Raw SQL and the relational query API would read the table without being counted.
      expect(code, file).not.toMatch(/page_analysis|query\.pageAnalysis/);
    }
  });

  // A new reader of the table has to be listed here on purpose, and filtered.
  it('names the crawl table in the known files only', () => {
    expect(filesMatching(/pageAnalysis|page_analysis/)).toEqual([
      CRAWL_ROUTE,
      ...CRAWL_TABLE_READERS,
      'lib/db/schema.ts',
      'lib/seo/crawl-pages.ts',
    ]);
  }, 120_000);
});
