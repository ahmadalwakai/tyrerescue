import { inArray } from 'drizzle-orm';
import { pageAnalysis } from '@/lib/db/schema';

/**
 * Pages the admin SEO crawl fetches. List final URLs only: the crawl follows
 * redirects, so a redirecting path would be saved with its target's content.
 */
export const SEO_CRAWL_PATHS = [
  '/', '/emergency', '/book', '/tyres', '/tracking', '/contact',
  '/blog', '/faq', '/privacy-policy', '/terms-of-service',
  '/mobile-tyre-fitting/glasgow', '/mobile-tyre-fitting/edinburgh',
  '/emergency-tyre-fitting/glasgow', '/puncture-repair/glasgow',
] as const;

/**
 * Condition for every read of page_analysis. The crawl saves one row per path
 * and never deletes one, so the row of a path taken off the list would stay on
 * the SEO dashboards for good, showing its last crawl.
 */
export function onCrawlList() {
  return inArray(pageAnalysis.path, [...SEO_CRAWL_PATHS]);
}
