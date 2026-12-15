import type { Metadata } from 'next';
import { getSiteUrl } from '@/lib/config/site';
import { SEO_RESPONSE_TIME_MINUTES } from '@/lib/seo/response-time';
import { PUBLIC_PRICES as P, gbp } from '@/lib/pricing';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { getBusinessReference, getServiceOffer } from '@/lib/seo/schemas';
import {
  EMERGENCY_PHONE_DISPLAY,
  type ServiceArea,
} from '@/lib/ads/emergencyCampaign';

type EmergencyLocalKind = 'emergency' | 'puncture';

const siteUrl = getSiteUrl();

function absoluteUrl(path: string): string {
  return path === '/' ? siteUrl : `${siteUrl}${path}`;
}

function serviceName(kind: EmergencyLocalKind): string {
  return kind === 'puncture' ? 'Puncture Repair' : 'Emergency Tyre Fitting';
}

function servicePath(area: ServiceArea, kind: EmergencyLocalKind): string {
  if (kind === 'puncture') {
    return area.punctureRepairPath ?? area.emergencyPath;
  }
  return area.emergencyPath;
}

export function buildEmergencyMetadata(): Metadata {
  return buildPageMetadata({
    title: 'Emergency Tyre Fitting Scotland | 24/7',
    description:
      `Flat tyre or puncture? Call Tyre Rescue for 24/7 emergency mobile tyre fitting across Scotland. ${SEO_RESPONSE_TIME_MINUTES}-minute response, callout from ${gbp(P.emergencyJobFrom)} + tyre.`,
    path: '/emergency',
    image: {
      url: '/images/og/tyre-rescue-og.jpg',
      width: 1200,
      height: 630,
      alt: 'Tyre Rescue emergency mobile tyre fitting',
    },
  });
}

export function buildEmergencyLocalMetadata(
  area: ServiceArea,
  kind: EmergencyLocalKind,
): Metadata {
  const name = serviceName(kind);
  const path = servicePath(area, kind);
  const title =
    kind === 'puncture'
      ? `${name} ${area.cityName} ${area.areaName} | From ${gbp(P.mobileRepairFrom)}`
      : `${name} ${area.cityName} ${area.areaName} | 24/7`;
  const description =
    kind === 'puncture'
      ? `Mobile puncture repair in ${area.areaName}, ${area.cityName}. Repair visit from ${gbp(P.mobileRepairFrom)} where safe, 24/7 help, all of Scotland covered. Call ${EMERGENCY_PHONE_DISPLAY}.`
      : `Emergency tyre fitting in ${area.areaName}, ${area.cityName}. 24/7 mobile tyre fitter, ${SEO_RESPONSE_TIME_MINUTES}-minute response, callout from ${gbp(P.emergencyJobFrom)} + tyre. All of Scotland covered.`;

  return buildPageMetadata({
    title,
    description,
    path,
    image: {
      url: '/images/og/tyre-rescue-og.jpg',
      width: 1200,
      height: 630,
      alt: `${name} in ${area.areaName}, ${area.cityName}`,
    },
  });
}

/**
 * Service description for the emergency and local emergency/puncture pages.
 * The business itself is the site-wide node from the root layout; this only
 * points to it, so the local pages no longer declare a separate business per
 * area without an address.
 */
export function buildEmergencyServiceJsonLd(
  area?: ServiceArea,
  kind: EmergencyLocalKind = 'emergency',
) {
  const name = area
    ? `${serviceName(kind)} in ${area.areaName}, ${area.cityName}`
    : 'Tyre Rescue - 24/7 Emergency Tyre Fitting';
  const path = area ? servicePath(area, kind) : '/emergency';
  const url = absoluteUrl(path);

  return {
    '@context': 'https://schema.org',
    '@type': 'Service',
    '@id': `${url}#service`,
    name,
    url,
    serviceType: serviceName(kind),
    description: area
      ? `${serviceName(kind)} covering ${area.areaName}, ${area.cityName} and all of Scotland — Glasgow to Shetland.`
      : '24/7 emergency mobile tyre fitting across all of Scotland — Glasgow, Edinburgh, Aberdeen, Inverness, Highlands and Islands.',
    provider: getBusinessReference(siteUrl),
    areaServed: area
      ? {
          '@type': 'Place',
          name: `${area.areaName}, ${area.cityName}`,
          address: {
            '@type': 'PostalAddress',
            postalCode: area.postcode,
            addressRegion: area.county,
            addressCountry: 'GB',
          },
          containedInPlace: { '@type': 'AdministrativeArea', name: 'Scotland' },
        }
      : { '@type': 'AdministrativeArea', name: 'Scotland' },
    hoursAvailable: {
      '@type': 'OpeningHoursSpecification',
      dayOfWeek: [
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        'Saturday',
        'Sunday',
      ],
      opens: '00:00',
      closes: '23:59',
    },
    offers: getServiceOffer({
      serviceSlug: kind === 'puncture' ? 'puncture-repair' : 'emergency-tyre-fitting',
      serviceName: serviceName(kind),
      url,
    }),
  };
}

export function buildEmergencyBreadcrumbJsonLd(
  items: readonly { name: string; path: string }[],
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  };
}
