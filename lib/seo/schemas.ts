/**
 * Centralised JSON-LD structured data generators.
 * Every function returns a plain object ready for JSON.stringify.
 *
 * The business is described once, site-wide, in the root layout
 * (`getSiteGraphSchema`) under a stable `@id`. Page-level schemas describe
 * the page's service and point back to that business by `@id` instead of
 * declaring another LocalBusiness, so every page tells search engines about
 * one business at one address.
 */

import { SERVICE_PRICING, PRICE_RANGE_DISPLAY, type ServicePricingEntry } from '@/lib/pricing';
import { SEO_RESPONSE_TIME_LABEL } from '@/lib/seo/response-time';
import { WORKSHOP_ADDRESS } from '@/lib/config/business-contact';
import { getServicePricingKey } from '@/lib/seo/service-pricing';
import { DEFAULT_OG_IMAGE } from '@/lib/seo/metadata';

const DEFAULT_BASE_URL = 'https://www.tyrerescue.uk';
const PHONE = '+443330152519';
const EMAIL = 'support@tyrerescue.uk';
const BUSINESS_NAME = 'Tyre Rescue';
const BUSINESS_TYPES = ['AutoRepair', 'TireShop'];

const ADDRESS = {
  '@type': 'PostalAddress' as const,
  ...WORKSHOP_ADDRESS,
};

const WORKSHOP_GEO = {
  '@type': 'GeoCoordinates',
  latitude: 55.8547,
  longitude: -4.2206,
};

const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Phone support and emergency callouts: 24/7 (confirmed by the owner on 2026-11-30). */
const ROUND_THE_CLOCK = {
  '@type': 'OpeningHoursSpecification',
  dayOfWeek: ALL_DAYS,
  opens: '00:00',
  closes: '23:59',
};

/** Glasgow workshop: 8am to midnight, every day (same confirmation, see ContactContent). */
const WORKSHOP_HOURS = {
  '@type': 'OpeningHoursSpecification',
  dayOfWeek: ALL_DAYS,
  opens: '08:00',
  closes: '00:00',
};

const SAME_AS = [
  'https://www.facebook.com/share/1Bt1ZFNkXN/',
  'https://www.instagram.com/dukestreettyres/',
  'https://uk.trustpilot.com/review/tyrerescue.uk',
];

/** Towns and cities already listed as served across the site's own copy. */
const SERVED_CITIES = [
  'Glasgow', 'Edinburgh', 'Aberdeen', 'Inverness', 'Dundee', 'Stirling', 'Perth',
  'Paisley', 'Hamilton', 'Motherwell', 'East Kilbride', 'Cumbernauld', 'Livingston',
  'Kirkcaldy', 'Dunfermline', 'Falkirk', 'Kilmarnock', 'Ayr', 'Irvine', 'Elgin',
  'Fort William', 'Galashiels', 'Oban', 'Wick', 'Stornoway', 'Lerwick', 'Arbroath',
  'Dumfries', 'Greenock', 'Dingwall',
];

const SCOTLAND = { '@type': 'AdministrativeArea', name: 'Scotland' };

function cityPlace(name: string) {
  return { '@type': 'City', name, containedInPlace: SCOTLAND };
}

export function getBusinessId(baseUrl: string = DEFAULT_BASE_URL): string {
  return `${baseUrl}/#business`;
}

export function getWebSiteId(baseUrl: string = DEFAULT_BASE_URL): string {
  return `${baseUrl}/#website`;
}

/** Compact pointer to the site-wide business node, for `provider`/`publisher`. */
export function getBusinessReference(baseUrl: string = DEFAULT_BASE_URL) {
  return {
    '@type': BUSINESS_TYPES,
    '@id': getBusinessId(baseUrl),
    name: BUSINESS_NAME,
    url: baseUrl,
  };
}

/* ------------------------------------------------------------------ */
/*  Offers — numeric "from" fees come only from SERVICE_PRICING       */
/* ------------------------------------------------------------------ */
export function getServiceOffer(opts: {
  serviceSlug: string;
  serviceName: string;
  /** Display label used only when the service has no configured numeric fee. */
  fallbackDescription?: string;
  url?: string;
  /** false: the price figure only, with no price wording (as on the live emergency pages). */
  withDescription?: boolean;
}) {
  const pricingKey = getServicePricingKey(opts.serviceSlug);
  const pricing = pricingKey ? SERVICE_PRICING[pricingKey] : undefined;

  return {
    '@type': 'Offer',
    itemOffered: { '@type': 'Service', name: opts.serviceName },
    priceCurrency: 'GBP',
    ...(pricing && { price: pricing.from }),
    ...(opts.withDescription !== false && {
      description: pricing
        ? `${pricing.label}. ${pricing.disclaimer}`
        : opts.fallbackDescription ?? 'Price confirmed before any work starts.',
    }),
    availability: 'https://schema.org/InStock',
    ...(opts.url && { url: opts.url }),
  };
}

/* ------------------------------------------------------------------ */
/*  LocalBusiness — the one business node                              */
/* ------------------------------------------------------------------ */
function getBusinessNode(baseUrl: string) {
  return {
    '@type': BUSINESS_TYPES,
    '@id': getBusinessId(baseUrl),
    name: BUSINESS_NAME,
    alternateName: 'Duke Street Tyres',
    description:
      '24/7 mobile tyre fitting, emergency tyre replacement, and puncture repair across all of Scotland — Glasgow, Edinburgh, Aberdeen, Inverness, Highlands, Islands and every postcode in between.',
    url: baseUrl,
    logo: {
      '@type': 'ImageObject',
      url: `${baseUrl}/icon-512x512.png`,
      width: 512,
      height: 512,
    },
    image: `${baseUrl}${DEFAULT_OG_IMAGE.url}`,
    telephone: PHONE,
    email: EMAIL,
    address: ADDRESS,
    geo: WORKSHOP_GEO,
    openingHoursSpecification: [ROUND_THE_CLOCK],
    priceRange: PRICE_RANGE_DISPLAY,
    areaServed: [SCOTLAND, ...SERVED_CITIES.map(cityPlace)],
    sameAs: SAME_AS,
    contactPoint: [
      {
        '@type': 'ContactPoint',
        telephone: PHONE,
        contactType: 'customer service',
        areaServed: 'GB',
        availableLanguage: 'English',
        hoursAvailable: ROUND_THE_CLOCK,
      },
      {
        '@type': 'ContactPoint',
        telephone: PHONE,
        contactType: 'emergency',
        areaServed: 'GB',
        availableLanguage: 'English',
        hoursAvailable: ROUND_THE_CLOCK,
      },
    ],
    department: {
      '@type': 'TireShop',
      '@id': `${baseUrl}/#workshop`,
      name: `${BUSINESS_NAME} Glasgow workshop`,
      telephone: PHONE,
      address: ADDRESS,
      geo: WORKSHOP_GEO,
      openingHoursSpecification: [WORKSHOP_HOURS],
    },
    makesOffer: getBusinessOffers(),
  };
}

/**
 * The three services the business offers. "From" figures and their small
 * print come only from SERVICE_PRICING (lib/pricing.ts), the same figures a
 * quote charges.
 */
function getBusinessOffers() {
  // Same offers as the live business node: puncture repair carries no small print there.
  const offer = (name: string, description: string, pricing: ServicePricingEntry, smallPrint = true) => ({
    '@type': 'Offer',
    itemOffered: { '@type': 'Service', name, description },
    priceCurrency: 'GBP',
    priceSpecification: {
      '@type': 'PriceSpecification',
      priceCurrency: 'GBP',
      minPrice: pricing.from,
      maxPrice: pricing.typicalMax,
      ...(smallPrint && { description: pricing.disclaimer }),
    },
    availability: 'https://schema.org/InStock',
  });

  return [
    offer(
      'Emergency Mobile Tyre Fitting',
      `24/7 emergency tyre replacement at your location across all of Scotland — Glasgow, Edinburgh, Aberdeen, Inverness and beyond. ${SERVICE_PRICING.emergency.label}.`,
      SERVICE_PRICING.emergency,
    ),
    offer(
      'Mobile Tyre Fitting',
      `Scheduled tyre fitting at home, work, or roadside. ${SERVICE_PRICING.fitting.label}.`,
      SERVICE_PRICING.fitting,
    ),
    offer(
      'Puncture Repair',
      `On-the-spot puncture repair where possible. ${SERVICE_PRICING.punctureRepair.label}.`,
      SERVICE_PRICING.punctureRepair,
      false,
    ),
  ];
}

export function getLocalBusinessSchema(baseUrl: string = DEFAULT_BASE_URL) {
  return {
    '@context': 'https://schema.org',
    ...getBusinessNode(baseUrl),
  };
}

/* ------------------------------------------------------------------ */
/*  WebSite — site-wide via layout.tsx                                 */
/* ------------------------------------------------------------------ */
function getWebSiteNode(baseUrl: string) {
  return {
    '@type': 'WebSite',
    '@id': getWebSiteId(baseUrl),
    name: BUSINESS_NAME,
    url: baseUrl,
    inLanguage: 'en-GB',
    publisher: { '@id': getBusinessId(baseUrl) },
  };
}

export function getWebSiteSchema(baseUrl: string = DEFAULT_BASE_URL) {
  return {
    '@context': 'https://schema.org',
    ...getWebSiteNode(baseUrl),
  };
}

/** WebSite + business in one graph; rendered once per page by the root layout. */
export function getSiteGraphSchema(baseUrl: string = DEFAULT_BASE_URL) {
  return {
    '@context': 'https://schema.org',
    '@graph': [getWebSiteNode(baseUrl), getBusinessNode(baseUrl)],
  };
}

/* ------------------------------------------------------------------ */
/*  Service — for /[service]/[city], /[service]/[city]/[area] etc.     */
/* ------------------------------------------------------------------ */
export function getServiceSchema(opts: {
  serviceName: string;
  areaName: string;
  /** 'Region' describes a whole area such as "Scotland". */
  areaType?: 'City' | 'Place' | 'Region';
  geo?: { latitude: number; longitude: number };
  postcode?: string;
  county?: string;
  mapUrl?: string;
  /** Route slug of the service, used to attach the configured "from" fee. */
  serviceSlug?: string;
  /** Canonical URL of the page describing this service. */
  url?: string;
  description?: string;
  baseUrl?: string;
}) {
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
  const areaServed: Record<string, unknown> =
    opts.areaType === 'Place'
      ? {
          '@type': 'Place',
          name: opts.areaName,
          ...(opts.geo && {
            geo: { '@type': 'GeoCoordinates', ...opts.geo },
          }),
          ...(opts.postcode && {
            address: {
              '@type': 'PostalAddress',
              postalCode: opts.postcode,
              ...(opts.county && { addressRegion: opts.county }),
              addressCountry: 'GB',
            },
          }),
          ...(opts.mapUrl && { hasMap: opts.mapUrl }),
          containedInPlace: SCOTLAND,
        }
      : opts.areaType === 'Region'
        ? { '@type': 'AdministrativeArea', name: opts.areaName }
        : cityPlace(opts.areaName);

  const serviceType = opts.serviceName.replace(/ in .+$/, '');

  return {
    '@context': 'https://schema.org',
    '@type': 'Service',
    ...(opts.url && { '@id': `${opts.url}#service`, url: opts.url }),
    name: opts.serviceName,
    serviceType,
    ...(opts.description && { description: opts.description }),
    provider: getBusinessReference(baseUrl),
    areaServed,
    ...(opts.serviceSlug && {
      offers: getServiceOffer({
        serviceSlug: opts.serviceSlug,
        serviceName: opts.serviceName,
        url: opts.url,
      }),
    }),
  };
}

/* ------------------------------------------------------------------ */
/*  BreadcrumbList                                                     */
/* ------------------------------------------------------------------ */
export function getBreadcrumbSchema(
  items: { name: string; path: string }[],
  baseUrl: string = DEFAULT_BASE_URL,
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      item: item.path === '/' ? baseUrl : `${baseUrl}${item.path}`,
    })),
  };
}

/* ------------------------------------------------------------------ */
/*  Emergency service — for /24-hour-tyre-fitting and near-me pages    */
/* ------------------------------------------------------------------ */
export function getEmergencyServiceSchema(baseUrl: string = DEFAULT_BASE_URL) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Service',
    '@id': `${baseUrl}/emergency#service`,
    name: 'Tyre Rescue — 24/7 Emergency Tyre Fitting Scotland',
    description:
      `Emergency mobile tyre fitting service covering all of Scotland — Glasgow, Edinburgh, Aberdeen, Inverness, Dundee, Perth, Highlands, Islands and every postcode from G to ZE. Average response time: ${SEO_RESPONSE_TIME_LABEL}.`,
    serviceType: 'Emergency Tyre Fitting',
    url: `${baseUrl}/emergency`,
    provider: getBusinessReference(baseUrl),
    areaServed: [SCOTLAND, ...SERVED_CITIES.map(cityPlace)],
    availableChannel: {
      '@type': 'ServiceChannel',
      serviceUrl: `${baseUrl}/emergency`,
      servicePhone: {
        '@type': 'ContactPoint',
        telephone: PHONE,
        contactType: 'emergency',
      },
    },
    hoursAvailable: ROUND_THE_CLOCK,
    // No price here: the live near-me and 24-hour pages show none in their data.
  };
}

/* ------------------------------------------------------------------ */
/*  FAQPage — reusable for any page with FAQ content                  */
/* ------------------------------------------------------------------ */
export function getFAQSchema(
  faqs: readonly { question: string; answer: string }[],
  _baseUrl?: string,
) {
  void _baseUrl;

  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map((f) => ({
      '@type': 'Question',
      name: f.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: f.answer,
      },
    })),
  };
}

/* ------------------------------------------------------------------ */
/*  Article — for /blog/[slug] pages                                  */
/* ------------------------------------------------------------------ */
export function getArticleSchema(opts: {
  title: string;
  description: string;
  slug: string;
  publishDate: string;
  lastModified: string;
  keywords: string[];
  baseUrl?: string;
}) {
  const url = opts.baseUrl ?? DEFAULT_BASE_URL;
  const publisher = {
    ...getBusinessReference(url),
    logo: {
      '@type': 'ImageObject',
      url: `${url}/icon-512x512.png`,
      width: 512,
      height: 512,
    },
  };

  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: opts.title,
    description: opts.description,
    url: `${url}/blog/${opts.slug}`,
    inLanguage: 'en-GB',
    datePublished: opts.publishDate,
    dateModified: opts.lastModified,
    keywords: opts.keywords.join(', '),
    image: {
      '@type': 'ImageObject',
      url: `${url}${DEFAULT_OG_IMAGE.url}`,
      width: DEFAULT_OG_IMAGE.width,
      height: DEFAULT_OG_IMAGE.height,
    },
    author: publisher,
    publisher,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': `${url}/blog/${opts.slug}`,
    },
  };
}

/* ------------------------------------------------------------------ */
/*  HowTo — e.g. "How we calculate your price"                        */
/* ------------------------------------------------------------------ */
export function getHowToSchema(
  opts: {
    name: string;
    description?: string;
    steps: { name: string; text: string }[];
  },
  _baseUrl: string = DEFAULT_BASE_URL,
) {
  void _baseUrl;

  return {
    '@context': 'https://schema.org',
    '@type': 'HowTo',
    name: opts.name,
    ...(opts.description && { description: opts.description }),
    step: opts.steps.map((s, i) => ({
      '@type': 'HowToStep',
      position: i + 1,
      name: s.name,
      text: s.text,
    })),
  };
}

/* ------------------------------------------------------------------ */
/*  Aliases matching generate* naming convention                       */
/* ------------------------------------------------------------------ */
export const generateLocalBusinessSchema = getLocalBusinessSchema;
export const generateServiceSchema = getServiceSchema;
export const generateFAQSchema = getFAQSchema;
export const generateBreadcrumbSchema = getBreadcrumbSchema;
export const generateHowToSchema = getHowToSchema;
