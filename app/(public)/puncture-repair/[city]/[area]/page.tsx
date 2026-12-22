import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { JsonLd } from '@/components/seo/JsonLd';
import { getFAQSchema } from '@/lib/seo/schemas';
import { Nav } from '@/components/ui/Nav';
import { Footer } from '@/components/ui/Footer';
import { EmergencyHero } from '@/components/marketing/EmergencyHero';
import { EmergencyTrustBar } from '@/components/marketing/EmergencyTrustBar';
import { EmergencyServiceCards } from '@/components/marketing/EmergencyServiceCards';
import { EmergencyCoverageSection } from '@/components/marketing/EmergencyCoverageSection';
import { EmergencyPricingSection } from '@/components/marketing/EmergencyPricingSection';
import { EmergencyFaq } from '@/components/marketing/EmergencyFaq';
import { EMERGENCY_PAGE_FAQS } from '@/components/marketing/emergency-faq-data';
import { StickyMobileEmergencyBar } from '@/components/conversion/StickyMobileEmergencyBar';
import {
  EMERGENCY_RESPONSE_MINUTES,
  getPunctureRepairServiceArea,
  type ServiceArea,
} from '@/lib/ads/emergencyCampaign';
import { getAreaBySlug, getAreasForCity, serviceCities } from '@/lib/areas';
import { getCityBySlug } from '@/lib/cities';
import {
  buildEmergencyBreadcrumbJsonLd,
  buildEmergencyLocalMetadata,
  buildEmergencyServiceJsonLd,
} from '@/lib/seo/emergencyMetadata';
import { availabilityPhrase, responseTimeForPlace } from '@/lib/seo/response-time';
import { isServiceAreaIndexable } from '@/lib/seo/indexability';

export const dynamicParams = false;

export type PunctureRepairPageProps = {
  readonly params: Promise<{
    readonly city: string;
    readonly area: string;
  }>;
};

export function generateStaticParams() {
  return serviceCities.flatMap((city) =>
    getAreasForCity(city).map((area) => ({
      city,
      area: area.slug,
    })),
  );
}

function getServiceArea(citySlug: string, areaSlug: string): ServiceArea | undefined {
  const configuredArea = getPunctureRepairServiceArea(citySlug, areaSlug);
  if (configuredArea) return configuredArea;

  const city = getCityBySlug(citySlug);
  const area = getAreaBySlug(citySlug, areaSlug);
  if (!city || !area) return undefined;

  return {
    citySlug: city.slug,
    cityName: city.name,
    areaSlug: area.slug,
    areaName: area.name,
    postcode: area.postcode,
    county: city.county,
    landmark: area.nearestLandmark,
    responseMinutes: EMERGENCY_RESPONSE_MINUTES,
    emergencyPath: `/emergency-tyre-fitting/${city.slug}/${area.slug}`,
    punctureRepairPath: `/puncture-repair/${city.slug}/${area.slug}`,
  };
}

export async function generateMetadata({ params }: PunctureRepairPageProps): Promise<Metadata> {
  const { city, area } = await params;
  const serviceArea = getServiceArea(city, area);
  if (!serviceArea) return {};

  const metadata = buildEmergencyLocalMetadata(serviceArea, 'puncture');
  if (isServiceAreaIndexable('puncture-repair', city, area)) return metadata;
  // The robots value buildPageMetadata sends for noIndex: out of search, links still followed.
  return { ...metadata, robots: { index: false, follow: true } };
}

export default async function PunctureRepairLocalPage({ params }: PunctureRepairPageProps) {
  const { city, area } = await params;
  const serviceArea = getServiceArea(city, area);
  if (!serviceArea) notFound();

  const location = `${serviceArea.areaName}, ${serviceArea.cityName}`;
  const areaResponse = responseTimeForPlace({ postcode: serviceArea.postcode, citySlug: serviceArea.citySlug });

  return (
    <>
      <Nav />
      <main id="main-content">
        <EmergencyHero
          area={serviceArea}
          serviceLabel="Mobile puncture repair"
          headline={`Puncture repair in ${location}`}
          copy={`Puncture in ${location}? Tyre Rescue can repair safe punctures from \u00a325 or fit a replacement tyre if the damage is not legally repairable. Mobile help here ${availabilityPhrase(areaResponse)}, and across all of Scotland.`}
          whatsappMessage={`Hi, I need a puncture repair in ${location}.`}
        />
        <EmergencyTrustBar />
        <EmergencyServiceCards />
        <EmergencyPricingSection />
        <EmergencyCoverageSection currentArea={serviceArea} kind="puncture" />
        <EmergencyFaq framed />
      </main>
      <Footer />
      <StickyMobileEmergencyBar />
      <JsonLd data={buildEmergencyServiceJsonLd(serviceArea, 'puncture')} />
      <JsonLd
        data={buildEmergencyBreadcrumbJsonLd([
          { name: 'Home', path: '/' },
          { name: 'Puncture Repair', path: '/puncture-repair' },
          {
            name: serviceArea.cityName,
            path: `/puncture-repair/${serviceArea.citySlug}`,
          },
          {
            name: serviceArea.areaName,
            path: serviceArea.punctureRepairPath ?? serviceArea.emergencyPath,
          },
        ])}
      />
      <JsonLd data={getFAQSchema(EMERGENCY_PAGE_FAQS)} />
    </>
  );
}
