import { MetadataRoute } from 'next';
import { getSiteUrl } from '@/lib/config/site';

export default function robots(): MetadataRoute.Robots {
  const baseUrl = getSiteUrl();

  return {
    // One group for every crawler. Private token links (/locate, /track) are
    // not blocked here on purpose: they send noindex, which a crawler can only
    // see if it may fetch the page.
    rules: {
      userAgent: '*',
      // The tyre catalogue loads /api/tyres while it renders, so a crawler
      // has to be able to fetch it to see the tyres; the rest of /api/ stays closed.
      allow: ['/', '/api/tyres', '/api/quote'],
      disallow: [
        '/admin/',
        '/driver/',
        '/dashboard/',
        '/api/',
        '/login',
        '/register',
        '/forgot-password',
        '/reset-password/',
        '/verify-email/',
        '/tracking/',
      ],
    },
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}
