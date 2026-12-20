import type { MetadataRoute } from 'next';
import { db } from '@/lib/db';
import { tyreProducts } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { services, serviceCities, getAreasForCity } from '@/lib/areas';
import { articles } from '@/lib/blog/articles';
import { competitors } from '@/lib/data/competitors';
import { getSiteUrl } from '@/lib/config/site';
import { priceCitySlugs } from '@/lib/seo/cities';
import { EMERGENCY_LANDING_PAGES } from '@/lib/ads/emergencyCampaign';
import { isServiceAreaIndexable, isServiceCityIndexable } from '@/lib/seo/indexability';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getSiteUrl();
  const out: MetadataRoute.Sitemap = [];
  const emittedUrls = new Set<string>();
  // Private areas, plus /services/* which permanently redirects to
  // /mobile-tyre-fitting/*: a sitemap lists final, indexable URLs only.
  const excludedPathPattern = /^\/(?:admin|api|auth|login|dashboard|tracking|checkout|services)(?:\/|$)/;

  // lastModified is only sent where the project knows a real change date
  // (articles, comparisons, tyre products). Stamping every page with the
  // request time would make the field meaningless to crawlers.

  function addUrl(path: string, priority: number, freq: 'daily' | 'weekly' | 'monthly') {
    if (excludedPathPattern.test(path)) return;
    const url = `${baseUrl}${path}`;
    if (emittedUrls.has(url)) return;
    emittedUrls.add(url);
    out.push({
      url,
      changeFrequency: freq,
      priority,
    });
  }

  const staticPages: { path: string; priority: number; freq: 'daily' | 'weekly' | 'monthly' }[] = [
    { path: '', priority: 1, freq: 'daily' },
    { path: '/emergency', priority: 0.9, freq: 'weekly' },
    { path: '/emergency-tyre-fitting-near-me', priority: 0.9, freq: 'weekly' },
    { path: '/book', priority: 0.9, freq: 'weekly' },
    { path: '/quote', priority: 0.6, freq: 'monthly' },
    { path: '/tyres', priority: 0.8, freq: 'weekly' },
    { path: '/pricing-faq', priority: 0.7, freq: 'monthly' },
    { path: '/help', priority: 0.7, freq: 'monthly' },
    { path: '/faq', priority: 0.7, freq: 'monthly' },
    { path: '/contact', priority: 0.7, freq: 'monthly' },
    { path: '/privacy-policy', priority: 0.3, freq: 'monthly' },
    { path: '/terms-of-service', priority: 0.3, freq: 'monthly' },
    { path: '/refund-policy', priority: 0.3, freq: 'monthly' },
    { path: '/cookie-policy', priority: 0.3, freq: 'monthly' },
    { path: '/service-areas', priority: 0.9, freq: 'weekly' },
    { path: '/mobile-tyre-fitting', priority: 0.95, freq: 'weekly' },
    { path: '/24-hour-tyre-fitting', priority: 0.9, freq: 'weekly' },
    { path: '/puncture-repair', priority: 0.85, freq: 'weekly' },
  ];

  for (const page of staticPages) {
    addUrl(page.path, page.priority, page.freq);
  }

  // /[service]/[city] — 3 services × 34 cities, less the combinations the
  // indexability gate keeps out of search (emergency outside 24/7 cover,
  // unless people already find the page from search).
  for (const service of services) {
    for (const citySlug of serviceCities) {
      if (!isServiceCityIndexable(service.slug, citySlug)) continue;
      addUrl(`/${service.slug}/${citySlug}`, 0.85, 'weekly');
    }
  }

  // /mobile-tyre-fitting-[city]-price, served by a rewrite to a valid internal route.
  for (const slug of priceCitySlugs) {
    addUrl(`/mobile-tyre-fitting-${slug}-price`, 0.8, 'weekly');
  }

  // /[service]/[city]/[area] — areas with their own local content (emergency
  // only where fitters go out round the clock), plus area pages that people
  // already find from search, with one page per service for each place.
  for (const service of services) {
    for (const citySlug of serviceCities) {
      for (const area of getAreasForCity(citySlug)) {
        if (!isServiceAreaIndexable(service.slug, citySlug, area.slug)) continue;
        addUrl(`/${service.slug}/${citySlug}/${area.slug}`, 0.5, 'monthly');
      }
    }
  }

  // Google Ads landing pages; the gate keeps every local one indexable.
  for (const page of EMERGENCY_LANDING_PAGES) {
    addUrl(page.path, 0.8, 'weekly');
  }

  addUrl('/blog', 0.8, 'weekly');
  for (const article of articles) {
    const url = `${baseUrl}/blog/${article.slug}`;
    if (emittedUrls.has(url)) continue;
    emittedUrls.add(url);
    out.push({
      url,
      lastModified: new Date(article.lastModified),
      changeFrequency: 'monthly',
      priority: 0.7,
    });
  }

  addUrl('/compare', 0.7, 'monthly');
  for (const comp of competitors) {
    const url = `${baseUrl}/compare/${comp.slug}`;
    if (emittedUrls.has(url)) continue;
    emittedUrls.add(url);
    out.push({
      url,
      lastModified: new Date(comp.lastModified),
      changeFrequency: 'monthly',
      priority: 0.7,
    });
  }

  try {
    const tyres = await db
      .select({ slug: tyreProducts.slug, updatedAt: tyreProducts.updatedAt })
      .from(tyreProducts)
      .where(eq(tyreProducts.availableNew, true));
    for (const tyre of tyres) {
      const url = `${baseUrl}/tyres/${tyre.slug}`;
      if (emittedUrls.has(url)) continue;
      emittedUrls.add(url);
      out.push({
        url,
        ...(tyre.updatedAt ? { lastModified: tyre.updatedAt } : {}),
        changeFrequency: 'weekly' as const,
        priority: 0.6,
      });
    }
  } catch {
    // DB unavailable at build time: still emit the core crawlable pages.
  }

  return out;
}
