import type { Metadata } from 'next';
import { getSiteUrl } from '@/lib/config/site';
import { RESPONSE_TIMES, ROUND_THE_CLOCK_AREA, availabilityTag, responseTimeForPlace } from '@/lib/seo/response-time';
import { buildPageMetadata } from '@/lib/seo/metadata';
import {
  EMERGENCY_PHONE_DISPLAY,
  emergencyCampaign,
  type CampaignService,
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
    title: 'Emergency Tyre Fitting Scotland | 24/7 Central Belt',
    description:
      // Price wording kept exactly as live: prices are outside the SEO pass (owner, 16 Dec 2026).
      `Flat tyre or puncture? Call Tyre Rescue for emergency mobile tyre fitting across all of Scotland \u2014 24/7 in ${ROUND_THE_CLOCK_AREA}, usually within ${RESPONSE_TIMES.glasgow.label} around Glasgow, callout from \u00a349.`,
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
  const rt = responseTimeForPlace({ postcode: area.postcode, citySlug: area.citySlug });
  // Price wording kept exactly as live: prices are outside the SEO pass (owner, 16 Dec 2026).
  const title =
    kind === 'puncture'
      ? `${name} ${area.cityName} ${area.areaName} | From \u00a325`
      : `${name} ${area.cityName} ${area.areaName} | ${availabilityTag(rt)}`;
  const description =
    kind === 'puncture'
      ? `Mobile puncture repair in ${area.areaName}, ${area.cityName}. Repair from \u00a325 where safe, ${rt.roundTheClock ? '24/7 help' : rt.region === 'islands' ? 'pre-booked visits' : 'same-day help'}, all of Scotland covered. Call ${EMERGENCY_PHONE_DISPLAY}.`
      : `Emergency tyre fitting in ${area.areaName}, ${area.cityName}. ${rt.roundTheClock ? '24/7 mobile tyre fitter' : 'Mobile tyre fitter'}, ${rt.adjective} response, callout from \u00a349. All of Scotland covered.`;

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
 * Structured data for /emergency and the local emergency/puncture pages
 * (Google Ads landing pages). Kept exactly as live, including its price
 * range and offer: prices are outside the SEO pass (owner, 16 Dec 2026).
 */
export function buildEmergencyServiceJsonLd(
  area?: ServiceArea,
  kind: EmergencyLocalKind = 'emergency',
) {
  const name = area
    ? `${serviceName(kind)} in ${area.areaName}, ${area.cityName}`
    : 'Tyre Rescue - 24/7 Emergency Tyre Fitting';
  const serviceType: CampaignService =
    kind === 'puncture' ? 'puncture-repair' : 'emergency-tyre-fitting';
  const path = area ? servicePath(area, kind) : '/emergency';
  const priceItem =
    kind === 'puncture'
      ? emergencyCampaign.priceItems.find((item) => item.id === 'punctureRepair')
      : emergencyCampaign.priceItems.find((item) => item.id === 'emergency');

  return {
    '@context': 'https://schema.org',
    '@type': ['LocalBusiness', 'AutoRepair'],
    name,
    url: absoluteUrl(path),
    telephone: '+443330152519',
    description: area
      ? `${serviceName(kind)} covering ${area.areaName}, ${area.cityName} and all of Scotland — Glasgow to Shetland.`
      : `Emergency mobile tyre fitting across all of Scotland — Glasgow, Edinburgh, Aberdeen, Inverness, Highlands and Islands — 24/7 in ${ROUND_THE_CLOCK_AREA}.`,
    openingHours: 'Mo-Su 00:00-23:59',
    priceRange: '\u00a320-\u00a3220',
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
        }
      : [
          { '@type': 'AdministrativeArea', name: 'Mainland Scotland' },
          ...emergencyCampaign.serviceAreas.map((item) => ({
            '@type': 'City',
            name: item.cityName,
          })),
        ],
    makesOffer: {
      '@type': 'Offer',
      availability: 'https://schema.org/InStock',
      priceCurrency: 'GBP',
      price: priceItem?.fromAmount,
      itemOffered: {
        '@type': 'Service',
        name: serviceName(kind),
        serviceType,
      },
    },
    contactPoint: {
      '@type': 'ContactPoint',
      telephone: '+443330152519',
      contactType: 'emergency',
      areaServed: 'Mainland Scotland',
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
    },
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
