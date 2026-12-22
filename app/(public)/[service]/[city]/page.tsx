import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getAreasForCity, getServiceBySlug, services } from '@/lib/areas';
import { cityContent } from '@/lib/data/cityContent';
import { neighborhoodEnrichments } from '@/lib/data/neighborhoodEnrichment';
import { getCityBySlug } from '@/lib/cities';
import { ServiceCityContent } from '@/components/seo/ServiceCityContent';
import { JsonLd } from '@/components/seo/JsonLd';
import { getServiceSchema, getBreadcrumbSchema, getFAQSchema } from '@/lib/seo/schemas';
import { absoluteUrl, buildPageMetadata, DEFAULT_OG_IMAGE } from '@/lib/seo/metadata';
import { getPriorityServiceCityParams } from '@/lib/seo/priority';
import { priceCitySlugs } from '@/lib/seo/cities';
import { getServiceCityFaqs } from '@/lib/content/serviceCityFaq';
import { availabilityTag, responseTimeForCity } from '@/lib/seo/response-time';
import { isServiceCityIndexable } from '@/lib/seo/indexability';

// generateStaticParams lists every indexable service-city combination (3
// services x 34 cities, less emergency pages outside the round-the-clock
// area that nobody finds from search); the rest still render on demand,
// marked noindex. ISR refreshes weekly so the
// pricing/landmark copy stays in sync with config changes without rebuilds.
export const revalidate = 604800; // 7 days
export const dynamicParams = true;

export async function generateStaticParams() {
  return getPriorityServiceCityParams();
}

export async function generateMetadata({ params }: { params: Promise<{ service: string; city: string }> }): Promise<Metadata> {
  const { service: serviceSlug, city: citySlug } = await params;
  const service = getServiceBySlug(serviceSlug);
  const city = getCityBySlug(citySlug);
  if (!service || !city) return {};

  const location = city.name;
  const rt = responseTimeForCity(city.slug);
  const title = `${service.name} ${location} | ${availabilityTag(rt)} | Tyre Rescue`;
  const description = `${service.name} in ${location}${rt.roundTheClock ? ', 24/7' : ''} at your home, work or roadside. ${service.priceFrom}. ${rt.tagline}. Book online.`;
  return buildPageMetadata({
    title,
    absoluteTitle: true,
    description,
    path: `/${service.slug}/${city.slug}`,
    socialTitle: `${service.name} in ${location} — Tyre Rescue`,
    image: { ...DEFAULT_OG_IMAGE, alt: `${service.name} in ${location}` },
    noIndex: !isServiceCityIndexable(service.slug, city.slug),
  });
}

export default async function ServiceCityPage({ params }: { params: Promise<{ service: string; city: string }> }) {
  const { service: serviceSlug, city: citySlug } = await params;
  const service = getServiceBySlug(serviceSlug);
  const city = getCityBySlug(citySlug);
  if (!service || !city) notFound();

  const areas = getAreasForCity(citySlug);
  const faqs = getServiceCityFaqs(serviceSlug, city.name, service.priceFrom);

  return (
    <>
      <JsonLd data={getServiceSchema({
        serviceName: `${service.name} in ${city.name}`,
        areaName: city.name,
        areaType: 'City',
        serviceSlug: service.slug,
        url: absoluteUrl(`/${service.slug}/${city.slug}`),
      })} />
      <JsonLd data={getBreadcrumbSchema([
        { name: 'Home', path: '/' },
        { name: `${service.name} ${city.name}`, path: `/${service.slug}/${city.slug}` },
      ])} />
      <JsonLd data={getFAQSchema(faqs)} />
      <ServiceCityContent
        service={service}
        city={city}
        areas={areas}
        services={services.map(({ slug, name, priceFrom }) => ({ slug, name, priceFrom }))}
        cityData={cityContent[city.slug]}
        cityEnrichments={neighborhoodEnrichments[city.slug]}
        faqs={faqs}
        priceGuideHref={priceCitySlugs.includes(city.slug) ? `/mobile-tyre-fitting-${city.slug}-price` : undefined}
      />
    </>
  );
}
