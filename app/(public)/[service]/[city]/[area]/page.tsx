import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getAreasForCity, getServiceBySlug, getAreaBySlug } from '@/lib/areas';
import { getCityBySlug } from '@/lib/cities';
import { ServiceAreaContent } from '@/components/seo/ServiceAreaContent';
import { JsonLd } from '@/components/seo/JsonLd';
import { getServiceSchema, getBreadcrumbSchema, getFAQSchema } from '@/lib/seo/schemas';
import { absoluteUrl, buildPageMetadata, DEFAULT_OG_IMAGE } from '@/lib/seo/metadata';
import { getNeighborhoodEnrichment } from '@/lib/data/neighborhoodEnrichment';
import { getPriorityServiceAreaParams } from '@/lib/seo/priority';
import { cityContent } from '@/lib/data/cityContent';
import { outOfHoursAnswer, responseTimeForPlace } from '@/lib/seo/response-time';
import { isServiceAreaIndexable } from '@/lib/seo/indexability';

// Hybrid rendering: generateStaticParams lists only the highest-priority
// indexable routes; every other area page renders on demand (revalidate
// below). At runtime this route only serves the mobile tyre fitting areas
// (about 700): emergency and puncture area URLs have their own static routes.
// Areas the gate leaves out of search (no local content or search visits, or
// a repeat of another page for the same place) are still served, marked
// noindex, so no URL breaks.
export const revalidate = 604800; // 7 days
export const dynamicParams = true;

export async function generateStaticParams() {
  return getPriorityServiceAreaParams();
}

export async function generateMetadata({ params }: { params: Promise<{ service: string; city: string; area: string }> }): Promise<Metadata> {
  const { service: serviceSlug, city: citySlug, area: areaSlug } = await params;
  const service = getServiceBySlug(serviceSlug);
  const city = getCityBySlug(citySlug);
  const area = getAreaBySlug(citySlug, areaSlug);
  if (!service || !city || !area) return {};

  const rt = responseTimeForPlace({ postcode: area.postcode, citySlug: city.slug });
  const availability = rt.roundTheClock ? 'Available 24/7' : rt.region === 'islands' ? 'Pre-booked visits' : 'Same-day visits';
  const description = `${service.name} in ${area.name}, ${city.name} (${area.postcode}). ${availability} at your home, work or roadside. ${rt.tagline}. Book online.`;

  return buildPageMetadata({
    title: `${service.name} ${area.name} ${area.postcode} | Tyre Rescue`,
    absoluteTitle: true,
    description,
    path: `/${service.slug}/${city.slug}/${area.slug}`,
    socialTitle: `${service.name} in ${area.name}, ${city.name} | Tyre Rescue`,
    image: { ...DEFAULT_OG_IMAGE, alt: `${service.name} in ${area.name}, ${city.name}` },
    noIndex: !isServiceAreaIndexable(service.slug, city.slug, area.slug),
  });
}

export default async function ServiceAreaPage({ params }: { params: Promise<{ service: string; city: string; area: string }> }) {
  const { service: serviceSlug, city: citySlug, area: areaSlug } = await params;
  const service = getServiceBySlug(serviceSlug);
  const city = getCityBySlug(citySlug);
  const area = getAreaBySlug(citySlug, areaSlug);
  if (!service || !city || !area) notFound();
  const areaResponse = responseTimeForPlace({ postcode: area.postcode, citySlug: city.slug });

  const allCityAreas = getAreasForCity(citySlug);
  const enrichment = getNeighborhoodEnrichment(citySlug, areaSlug);
  const cityData = cityContent[citySlug];

  const areaFaqs = [
    {
      question: `How quickly can you reach ${area.name} (${area.postcode}) for ${service.name.toLowerCase()}?`,
      answer: `${responseTimeForPlace({ postcode: area.postcode, citySlug: city.slug }).sentence} We dispatch the nearest available fitter to your exact location — whether you are near ${area.nearestLandmark} or anywhere else in the ${area.postcode} postcode.`,
    },
    {
      question: `How much does ${service.name.toLowerCase()} cost in ${area.name}?`,
      answer: `${service.name} in ${area.name}: ${service.priceFrom}. We confirm the full quote before starting work. Call 0131 287 7618 for an instant quote.`,
    },
    {
      question: `Do you cover ${area.name} 24 hours a day?`,
      answer: areaResponse.roundTheClock
        ? `Yes — we provide ${service.name.toLowerCase()} in ${area.name} 24 hours a day, 7 days a week including bank holidays. Emergency callouts are prioritised. Call 0131 287 7618 at any time.`
        : outOfHoursAnswer(area.name, areaResponse),
    },
    {
      question: `Where exactly in ${area.name} do you come to?`,
      answer: `We come to your exact location in ${area.name} — your driveway, a car park, a road, or the roadside. You do not need to drive anywhere. Just tell us the street address or nearest landmark when you call.`,
    },
    ...(cityData ? [{
      question: `Do you also cover the rest of ${city.name} near ${area.name}?`,
      answer: `Yes — ${area.name} is part of our ${city.name} service zone. ${cityData.uniqueIntro} We also cover all other areas across ${city.name}.`,
    }] : []),
  ];

  return (
    <>
      <JsonLd data={getServiceSchema({
        serviceName: `${service.name} in ${area.name}, ${city.name}`,
        areaName: area.name,
        areaType: 'Place',
        geo: { latitude: area.lat, longitude: area.lng },
        postcode: area.postcode,
        county: city.county,
        mapUrl: `https://maps.google.com/?q=${area.lat},${area.lng}`,
        url: absoluteUrl(`/${service.slug}/${city.slug}/${area.slug}`),
      })} />
      <JsonLd data={getBreadcrumbSchema([
        { name: 'Home', path: '/' },
        { name: `${service.name} ${city.name}`, path: `/${service.slug}/${city.slug}` },
        { name: area.name, path: `/${service.slug}/${city.slug}/${area.slug}` },
      ])} />
      <JsonLd data={getFAQSchema(areaFaqs)} />
      <ServiceAreaContent service={service} city={city} area={area} allCityAreas={allCityAreas} enrichment={enrichment} faqs={areaFaqs} />
    </>
  );
}
