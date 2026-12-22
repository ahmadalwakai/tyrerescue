'use client';

import {
  Box,
  Container,
  Text,
  Flex,
  SimpleGrid,
  Link as ChakraLink,
  type LinkProps as ChakraLinkProps,
} from '@chakra-ui/react';
import Link from 'next/link';
import { Nav } from '@/components/ui/Nav';
import { Footer } from '@/components/ui/Footer';
import { Breadcrumbs } from '@/components/ui/Breadcrumbs';
import { EmergencyActions } from '@/components/conversion/EmergencyActions';
import { StickyMobileEmergencyBar } from '@/components/conversion/StickyMobileEmergencyBar';
import { colorTokens } from '@/lib/design-tokens';
import { trackEmergencyBookingClick, type EmergencyConversionSource } from '@/lib/analytics/conversions';
import { event, trackCallClick, trackWhatsAppClick } from '@/lib/analytics/gtag';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';
import type { ServiceSEO, Area } from '@/lib/areas';
import type { City } from '@/lib/cities';
import type { CityContent } from '@/lib/data/cityContent';
import type { NeighborhoodEnrichment } from '@/lib/data/neighborhoodEnrichment';
import type { FaqItem } from '@/lib/content/serviceCityFaq';
import { availabilityTag, responseTimeForCity, responseTimeForCityName, responseTimeForPlace } from '@/lib/seo/response-time';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL, WORKSHOP_ADDRESS_LABEL } from '@/lib/config/business-contact';

const c = colorTokens;
const PHONE_HREF = `tel:${BUSINESS_PHONE_TEL}`;

/**
 * Hubs whose visitors need help now. Every Book action on them opens the wizard as an
 * emergency job, and they carry their own bottom bar on phones, because FloatingContactBar
 * hides the site-wide one on these two paths.
 */
const URGENT_SERVICE_SLUGS: ReadonlySet<string> = new Set(['emergency-tyre-fitting', 'puncture-repair']);

/**
 * For a link to the wizard's service chooser. The wizard records the start of a booking
 * itself when the customer leaves the chooser, so only the button is recorded here.
 */
function trackChooserBookingClick(label: string): void {
  event({ action: 'booking_cta_click', category: 'conversion', label });
}

type BookLinkProps = Omit<ChakraLinkProps, 'href' | 'onClick' | 'asChild'> & {
  /** True on a hub whose visitors need help now. */
  readonly urgent: boolean;
  readonly label: EmergencyConversionSource;
};

/** A Book button lower down the page: an emergency job on an urgent hub, the service chooser elsewhere. */
function BookLink({ urgent, label, children, ...look }: BookLinkProps) {
  if (urgent) {
    // A plain anchor, as in EmergencyActions: the full page load keeps the ad click that
    // Google passes along in the link, which a client-side route change would drop.
    return (
      <ChakraLink {...look} href={EMERGENCY_BOOKING_HREF} onClick={() => trackEmergencyBookingClick(label)}>
        {children}
      </ChakraLink>
    );
  }
  return (
    <ChakraLink {...look} asChild>
      <Link href="/book" onClick={() => trackChooserBookingClick(label)}>{children}</Link>
    </ChakraLink>
  );
}

const serviceDescriptions: Record<string, (city: string) => string> = {
  'mobile-tyre-fitting': (city) =>
    `Our mobile tyre fitting service in ${city} brings the garage to you. Whether you are at home, at work, or stranded at the roadside, our certified fitters come to your exact location with everything needed to fit your new tyres on the spot.`,
  'emergency-tyre-fitting': (city) =>
    `When you have a flat tyre emergency in ${city}, every minute counts. ${responseTimeForCityName(city).roundTheClock ? 'Our emergency response team is available 24 hours a day. ' : ''}${responseTimeForCityName(city).sentence} Do not wait for a recovery truck — call us and we come to you.`,
  'puncture-repair': (city) =>
    `A puncture does not have to ruin your day. Our mobile puncture repair service in ${city} can fix most standard punctures at your location in under an hour. Nail in your tyre? Slow puncture? Call us and we come to you.`,
};

function capitalize(slug: string) {
  return slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** What a link to another service shows. */
export type ServiceLink = Pick<ServiceSEO, 'slug' | 'name' | 'priceFrom'>;

// The data files hold every city. The server page reads this city's part and passes it in,
// so the browser is not sent the rest: do not import them here.
export function ServiceCityContent({ service, city, areas, services, cityData, cityEnrichments, faqs = [], priceGuideHref }: {
  service: ServiceSEO;
  city: City;
  areas: Area[];
  /** Every service, for the links to the same city's other pages. */
  services: readonly ServiceLink[];
  /** This city's own copy, when it has any. */
  cityData?: CityContent;
  /** This city's featured neighbourhoods, by area slug. */
  cityEnrichments?: Record<string, NeighborhoodEnrichment>;
  faqs?: FaqItem[];
  /** The city's price page, when one exists. */
  priceGuideHref?: string;
}) {
  const otherServices = services.filter((s) => s.slug !== service.slug);
  const hasUniqueContent = cityData && !cityData.uniqueIntro.startsWith('TODO');
  const urgent = URGENT_SERVICE_SLUGS.has(service.slug);
  const whatsappMessage = `Hi, I need ${service.name.toLowerCase()} in ${city.name}.`;

  if (process.env.NODE_ENV === 'development' && cityData && !hasUniqueContent) {
    console.warn(`City ${city.name} needs unique content`);
  }

  return (
    <Box minH="100vh" display="flex" flexDirection="column" bg={c.bg}>
      <Nav />
      <Box as="main" flex={1}>

        {/* ── BREADCRUMB ── */}
        <Box bg={c.bg} pt={{ base: '80px', md: '100px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Breadcrumbs items={[
              { label: 'Home', href: '/' },
              { label: service.name, href: `/${service.slug}/${city.slug}` },
              { label: city.name },
            ]} />
          </Container>
        </Box>

        {/* ── HERO ── */}
        <Box bg={c.bg} py={{ base: '40px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Text
              fontSize="11px"
              color={c.accent}
              letterSpacing="0.15em"
              mb={6}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {service.name.toUpperCase()}
            </Text>
            <Text
              as="h1"
              fontSize={{ base: '52px', md: '80px', lg: '100px' }}
              lineHeight="0.95"
              color={c.text}
              textTransform="uppercase"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {service.h1Template.replace('{location}', city.name)}.
            </Text>
            <Text
              fontSize="17px"
              color={c.muted}
              maxW="520px"
              lineHeight="1.6"
              mt={6}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {service.heroText.replace('{location}', city.name)}
            </Text>

            <Box className="hero-cta-panel" mt={10} maxW={{ md: '520px' }}>
            {urgent ? (
              <EmergencyActions source={`city_hero:${city.slug}`} whatsappMessage={whatsappMessage} />
            ) : (
            <Flex gap={{ base: '14px', md: '16px' }} direction="column">
              <ChakraLink
                href={PHONE_HREF}
                onClick={() => trackCallClick(`city_hero:${city.slug}`)}
                className="hero-cta-call"
                display="inline-flex"
                alignItems="center"
                justifyContent="center"
                gap="10px"
                w="100%"
                h={{ base: '58px', md: '60px' }}
                bg="linear-gradient(135deg, #f97316 0%, #ea580c 100%)"
                color="white"
                fontSize={{ base: '18px', md: '20px' }}
                fontWeight="800"
                letterSpacing="0.04em"
                borderRadius="14px"
                transition="all 0.3s cubic-bezier(0.4,0,0.2,1)"
                boxShadow="0 4px 20px rgba(249,115,22,0.35), 0 0 0 1px rgba(255,255,255,0.06) inset"
                _hover={{ transform: 'translateY(-3px)', boxShadow: '0 12px 40px rgba(249,115,22,0.6), 0 0 0 1px rgba(255,255,255,0.12) inset' }}
                _active={{ transform: 'scale(0.97)' }}
                aria-label="Call now"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                CALL NOW
              </ChakraLink>
              {/* A plain anchor, for the reason given in BookLink. */}
              <ChakraLink
                href={EMERGENCY_BOOKING_HREF}
                onClick={() => trackEmergencyBookingClick(`city_hero_emergency:${city.slug}`)}
                className="hero-cta-emergency"
                w="100%"
                h={{ base: '54px', md: '56px' }}
                display="inline-flex"
                alignItems="center"
                justifyContent="center"
                bg="rgba(249,115,22,0.12)"
                color={c.accent}
                fontSize={{ base: '17px', md: '19px' }}
                fontWeight="700"
                letterSpacing="0.04em"
                borderRadius="12px"
                borderWidth="1.5px"
                borderColor="rgba(249,115,22,0.4)"
                transition="all 0.3s cubic-bezier(0.4,0,0.2,1)"
                boxShadow="0 2px 12px rgba(249,115,22,0.1)"
                _hover={{ bg: 'rgba(249,115,22,0.22)', borderColor: c.accent, transform: 'translateY(-2px)', boxShadow: '0 6px 24px rgba(249,115,22,0.25)' }}
                _active={{ transform: 'scale(0.98)' }}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                EMERGENCY CALLOUT
              </ChakraLink>
              <Flex direction={{ base: 'column', md: 'row' }} gap={{ base: '14px', md: '12px' }}>
                <ChakraLink
                  asChild
                  className="hero-cta-schedule"
                  w="100%"
                  flex={{ md: '1' }}
                  h={{ base: '54px', md: '52px' }}
                  display="inline-flex"
                  alignItems="center"
                  justifyContent="center"
                  bg="rgba(24,24,27,0.6)"
                  color={c.text}
                  fontSize="17px"
                  fontWeight="700"
                  letterSpacing="0.04em"
                  borderRadius="12px"
                  borderWidth="1px"
                  borderColor={c.border}
                  transition="all 0.3s cubic-bezier(0.4,0,0.2,1)"
                  boxShadow="0 2px 12px rgba(0,0,0,0.15)"
                  _hover={{ borderColor: 'rgba(249,115,22,0.5)', color: c.accent, transform: 'translateY(-2px)', boxShadow: '0 6px 24px rgba(249,115,22,0.18)' }}
                  _active={{ transform: 'scale(0.98)' }}
                  style={{ fontFamily: 'var(--font-display)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
                >
                  <Link href="/book" onClick={() => trackChooserBookingClick(`city_hero_schedule:${city.slug}`)}>
                    SCHEDULE A FITTING
                  </Link>
                </ChakraLink>
                <ChakraLink
                  href={buildWhatsAppHref(whatsappMessage)}
                  onClick={() => trackWhatsAppClick(`city_hero:${city.slug}`)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hero-cta-whatsapp"
                  w="100%"
                  flex={{ md: '1' }}
                  h={{ base: '54px', md: '52px' }}
                  display="inline-flex"
                  alignItems="center"
                  justifyContent="center"
                  gap="8px"
                  bg="rgba(37,211,102,0.08)"
                  color="#25D366"
                  fontSize="17px"
                  fontWeight="700"
                  letterSpacing="0.04em"
                  borderRadius="12px"
                  borderWidth="1px"
                  borderColor="rgba(37,211,102,0.3)"
                  transition="all 0.3s cubic-bezier(0.4,0,0.2,1)"
                  boxShadow="0 2px 12px rgba(37,211,102,0.08)"
                  _hover={{ bg: 'rgba(37,211,102,0.14)', borderColor: '#25D366', transform: 'translateY(-2px)', boxShadow: '0 6px 24px rgba(37,211,102,0.25)' }}
                  _active={{ transform: 'scale(0.98)' }}
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.198.297-.767.966-.94 1.164-.174.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.174-.297-.019-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.174-.008-.372-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413z"/></svg>
                  WHATSAPP US
                </ChakraLink>
              </Flex>
            </Flex>
            )}
            </Box>

            <Flex mt={12} gap={{ base: 6, md: 0 }} wrap="wrap">
              <Box pr={{ base: 4, md: 8 }}>
                <Text fontSize={{ base: '32px', md: '48px' }} color={c.text} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>{responseTimeForCity(city.slug).short.toUpperCase()}</Text>
                <Text fontSize="12px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>Usual Response</Text>
              </Box>
              <Box borderLeftWidth="1px" borderRightWidth="1px" borderColor={c.border} px={{ base: 4, md: 8 }}>
                <Text fontSize={{ base: '32px', md: '48px' }} color={c.accent} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>{availabilityTag(responseTimeForCity(city.slug)).toUpperCase()}</Text>
                <Text fontSize="12px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>Availability</Text>
              </Box>
              <Box pl={{ base: 4, md: 8 }}>
                <Text fontSize={{ base: '32px', md: '48px' }} color={c.text} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>4.8</Text>
                <Text fontSize="12px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }}>Google Rating</Text>
              </Box>
            </Flex>
          </Container>
        </Box>

        {/* ── AREAS WE COVER ── */}
        {areas.length > 0 && (
          <Box bg={c.surface} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
            <Container maxW="1200px">
              <Text
                as="h2"
                fontSize={{ base: '36px', md: '48px' }}
                color={c.text}
                mb={6}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                {service.name.toUpperCase()} ACROSS {city.name.toUpperCase()}
              </Text>
              <Text
                fontSize="15px"
                color={c.muted}
                lineHeight="1.7"
                maxW="640px"
                mb={2}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                We provide {service.name.toLowerCase()} throughout {city.name} and all surrounding areas.
                Our mobile fitters cover every postcode in {city.county}.
              </Text>
              <Text fontSize="13px" color={c.muted} mb={8} style={{ fontFamily: 'var(--font-body)' }}>
                We cover {areas.length} areas in {city.name}.
              </Text>

              {/* Featured area cards (enrichment available) */}
              {(() => {
                if (!cityEnrichments) return null;
                const featuredAreas = areas.filter((a) => cityEnrichments[a.slug]);
                if (featuredAreas.length === 0) return null;
                return (
                  <Box mb={8}>
                    <Text fontSize="14px" fontWeight="600" color={c.accent} mb={4} style={{ fontFamily: 'var(--font-body)' }}>
                      Featured Neighbourhoods
                    </Text>
                    <SimpleGrid columns={{ base: 1, md: 2, lg: 3 }} gap={4} mb={8}>
                      {featuredAreas.slice(0, 6).map((area) => {
                        const enrichment = cityEnrichments[area.slug];
                        return (
                          <ChakraLink
                            key={area.slug}
                            asChild
                            bg={c.card}
                            borderWidth="1px"
                            borderColor={c.border}
                            borderRadius="8px"
                            p={5}
                            _hover={{ borderColor: c.accent }}
                            transition="border-color 0.2s"
                            textDecoration="none"
                          >
                            <Link href={`/${service.slug}/${city.slug}/${area.slug}`}>
                              <Text fontSize="18px" color={c.text} mb={1} style={{ fontFamily: 'var(--font-display)' }}>
                                {area.name}
                              </Text>
                              <Text fontSize="12px" color={c.accent} mb={3} style={{ fontFamily: 'var(--font-body)' }}>
                                {area.postcode} — {responseTimeForPlace({ postcode: area.postcode, citySlug: city.slug }).tagline}
                              </Text>
                              <Text fontSize="13px" color={c.muted} lineHeight="1.6" lineClamp={2} style={{ fontFamily: 'var(--font-body)' }}>
                                {enrichment.characterDescription}
                              </Text>
                            </Link>
                          </ChakraLink>
                        );
                      })}
                    </SimpleGrid>
                  </Box>
                );
              })()}

              {/* All areas */}
              <Flex gap={2} wrap="wrap">
                {areas.map((area) => (
                  <ChakraLink
                    key={area.slug}
                    asChild
                    bg={c.card}
                    borderWidth="1px"
                    borderColor={c.border}
                    borderRadius="4px"
                    px={4}
                    py={2}
                    _hover={{ borderColor: c.accent, color: c.accent }}
                    transition="all 0.2s"
                  >
                    <Link href={`/${service.slug}/${city.slug}/${area.slug}`}>
                      <Text fontSize="13px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }} _hover={{ color: c.accent }}>
                        {area.name}
                      </Text>
                    </Link>
                  </ChakraLink>
                ))}
              </Flex>
            </Container>
          </Box>
        )}

        {/* ── SERVICE DESCRIPTION ── */}
        <Box bg={c.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Text
              as="h2"
              fontSize={{ base: '36px', md: '48px' }}
              color={c.text}
              mb={6}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              OUR {service.name.toUpperCase()} SERVICE
            </Text>
            <Text
              fontSize="15px"
              color={c.muted}
              lineHeight="1.8"
              maxW="640px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {serviceDescriptions[service.slug]?.(city.name) ?? service.heroText.replace('{location}', city.name)}
            </Text>
          </Container>
        </Box>

        {/* ── UNIQUE CITY CONTENT ── */}
        {hasUniqueContent && (
          <Box bg={c.surface} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
            <Container maxW="1200px">
              <Text
                as="h2"
                fontSize={{ base: '36px', md: '48px' }}
                color={c.text}
                mb={6}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                {service.name.toUpperCase()} IN {city.name.toUpperCase()}
              </Text>
              <Text
                fontSize="15px"
                color={c.muted}
                lineHeight="1.8"
                maxW="640px"
                mb={6}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                {cityData!.uniqueIntro}
              </Text>
              <Text
                fontSize="15px"
                color={c.muted}
                lineHeight="1.8"
                maxW="640px"
                style={{ fontFamily: 'var(--font-body)' }}
              >
                {cityData!.uniqueBody}
              </Text>
            </Container>
          </Box>
        )}

        {/* ── NEARBY SERVICE AREAS ── */}
        {cityData && cityData.neighborCities.length > 0 && (
          <Box bg={c.bg} py={{ base: '40px', md: '60px' }} px={{ base: 4, md: 8 }}>
            <Container maxW="1200px">
              <Text
                as="h2"
                fontSize={{ base: '24px', md: '32px' }}
                color={c.text}
                mb={6}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                NEARBY SERVICE AREAS
              </Text>
              <Flex wrap="wrap" gap={2}>
                {cityData.neighborCities.map((nc) => (
                  <ChakraLink
                    key={nc}
                    asChild
                    bg={c.card}
                    borderWidth="1px"
                    borderColor={c.border}
                    borderRadius="4px"
                    px={4}
                    py={2}
                    _hover={{ borderColor: c.accent, color: c.accent }}
                    transition="all 0.2s"
                  >
                    <Link href={`/${service.slug}/${nc}`}>
                      <Text fontSize="13px" color={c.muted} style={{ fontFamily: 'var(--font-body)' }} _hover={{ color: c.accent }}>
                        {capitalize(nc)}
                      </Text>
                    </Link>
                  </ChakraLink>
                ))}
              </Flex>
            </Container>
          </Box>
        )}

        {/* ── REAL FITTERS NOT BROKERS ── */}
        <Box bg={c.surface} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Text
              as="h2"
              fontSize={{ base: '32px', md: '48px' }}
              color={c.text}
              mb={6}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              REAL FITTERS. NOT A BROKER.
            </Text>
            <Text fontSize="15px" color={c.muted} lineHeight="1.8" maxW="640px" mb={4} style={{ fontFamily: 'var(--font-body)' }}>
              Most mobile tyre websites in {city.name} are brokers. They take your booking, post the job on a WhatsApp group, and whoever responds goes to your car. You have no idea who is coming, what van they are in, or whether they carry the right insurance.
            </Text>
            <Text fontSize="15px" color={c.muted} lineHeight="1.8" maxW="640px" mb={8} style={{ fontFamily: 'var(--font-body)' }}>
              Tyre Rescue is different. We have our own workshop at {WORKSHOP_ADDRESS_LABEL}. Every fitter who attends your vehicle is employed or directly contracted by us — trained, insured, and accountable. Your fitter arrives in a Tyre Rescue van carrying a full stock of sizes and professional fitting equipment.
            </Text>
            <SimpleGrid columns={{ base: 1, md: 3 }} gap={4}>
              {[
                { heading: 'OWN WORKSHOP', body: 'Based at Gateside St, Parkhead G31 — a real tyre shop, not a call centre.' },
                { heading: 'DIRECT FITTERS', body: 'Every fitter is employed or contracted by us. Not a random contractor from a WhatsApp group.' },
                { heading: 'FULLY INSURED', body: 'Public liability and trade insurance on every job. You are protected if anything goes wrong.' },
              ].map((item) => (
                <Box key={item.heading} bg={c.card} borderWidth="1px" borderColor={c.border} borderRadius="8px" p={5}>
                  <Text fontSize="14px" fontWeight="700" color={c.accent} mb={2} style={{ fontFamily: 'var(--font-display)' }}>
                    {item.heading}
                  </Text>
                  <Text fontSize="13px" color={c.muted} lineHeight="1.6" style={{ fontFamily: 'var(--font-body)' }}>
                    {item.body}
                  </Text>
                </Box>
              ))}
            </SimpleGrid>
          </Container>
        </Box>

        {/* ── PRICE & BOOKING ── */}
        <Box bg={c.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Text
              as="h2"
              fontSize={{ base: '36px', md: '48px' }}
              color={c.text}
              mb={4}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {service.name.toUpperCase()} PRICE {city.name.toUpperCase()}
            </Text>
            <Text
              fontSize={{ base: '48px', md: '64px' }}
              color={c.accent}
              lineHeight="1"
              mb={4}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {service.priceFrom.toUpperCase()}
            </Text>
            <Text fontSize="14px" color={c.muted} mb={8} style={{ fontFamily: 'var(--font-body)' }}>
              Price includes labour. Tyre cost extra if applicable.
              {priceGuideHref ? (
                <>
                  {' '}
                  <Link href={priceGuideHref} style={{ color: c.accent, textDecoration: 'underline' }}>
                    See the full {city.name} price guide
                  </Link>
                  .
                </>
              ) : null}
            </Text>
            <BookLink
              urgent={urgent}
              label={`city_cta_book:${city.slug}`}
              px={10} h="56px" display="inline-flex" alignItems="center" justifyContent="center"
              bg={c.accent} color={c.bg} fontSize="20px" letterSpacing="0.05em" borderRadius="4px"
              w={{ base: '100%', md: 'auto' }} _hover={{ opacity: 0.9 }}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              BOOK NOW
            </BookLink>
          </Container>
        </Box>

        {/* ── RELATED SERVICES ── */}
        <Box bg={c.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Text
              as="h2"
              fontSize={{ base: '36px', md: '48px' }}
              color={c.text}
              mb={8}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              OTHER SERVICES IN {city.name.toUpperCase()}
            </Text>
            <SimpleGrid columns={{ base: 1, md: 2 }} gap={4}>
              {otherServices.map((s) => (
                <ChakraLink
                  key={s.slug}
                  asChild
                  bg={c.card}
                  borderWidth="1px"
                  borderColor={c.border}
                  borderRadius="8px"
                  p={5}
                  _hover={{ borderColor: c.accent }}
                  transition="border-color 0.2s"
                  textDecoration="none"
                >
                  <Link href={`/${s.slug}/${city.slug}`}>
                    <Text fontSize={{ base: '18px', md: '20px' }} color={c.text} mb={2} style={{ fontFamily: 'var(--font-display)' }}>
                      {s.name}
                    </Text>
                    <Text fontSize="16px" color={c.accent} style={{ fontFamily: 'var(--font-display)' }}>
                      {s.priceFrom}
                    </Text>
                  </Link>
                </ChakraLink>
              ))}
            </SimpleGrid>
          </Container>
        </Box>

        {/* ── ALL SERVICES ── */}
        <Box bg={c.surface} py={{ base: '40px', md: '60px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
            <Text fontSize="16px" fontWeight="600" color={c.text} mb={4} style={{ fontFamily: 'var(--font-body)' }}>
              All Services in {city.name}
            </Text>
            <Flex wrap="wrap" gap={2}>
              {services.map((s) => (
                <ChakraLink
                  key={s.slug}
                  asChild
                  bg={c.card}
                  borderWidth="1px"
                  borderColor={c.border}
                  borderRadius="4px"
                  px={4}
                  py={2}
                  _hover={{ borderColor: c.accent, color: c.accent }}
                  transition="all 0.2s"
                >
                  <Link href={`/${s.slug}/${city.slug}`}>
                    <Text fontSize="13px" color={s.slug === service.slug ? c.accent : c.muted} style={{ fontFamily: 'var(--font-body)' }}>
                      {s.name}
                    </Text>
                  </Link>
                </ChakraLink>
              ))}
            </Flex>
          </Container>
        </Box>

        {/* ── FAQ ── */}
        {faqs.length > 0 && (
          <Box bg={c.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
            <Container maxW="1200px">
              <Text
                as="h2"
                fontSize={{ base: '36px', md: '48px' }}
                color={c.text}
                mb={8}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                FREQUENTLY ASKED QUESTIONS
              </Text>
              <Flex direction="column" gap={4} maxW="760px">
                {faqs.map((faq, i) => (
                  <Box
                    key={i}
                    bg={c.surface}
                    borderWidth="1px"
                    borderColor={c.border}
                    borderRadius="8px"
                    p={6}
                  >
                    <Text
                      as="h3"
                      fontSize={{ base: '16px', md: '18px' }}
                      color={c.text}
                      fontWeight="700"
                      mb={3}
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {faq.question}
                    </Text>
                    <Text
                      fontSize="15px"
                      color={c.muted}
                      lineHeight="1.7"
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {faq.answer}
                    </Text>
                  </Box>
                ))}
              </Flex>
            </Container>
          </Box>
        )}

        {/* ── CTA ── */}
        <Box bg={c.accent} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px" textAlign="center">
            <Text
              fontSize={{ base: '36px', md: '64px' }}
              color={c.bg}
              lineHeight="0.95"
              mb={6}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              NEED {service.name.toUpperCase()} IN {city.name.toUpperCase()}?
            </Text>
            <ChakraLink
              href={PHONE_HREF}
              onClick={() => trackCallClick(`city_cta_main:${city.slug}`)}
              display="inline-block"
              py={{ base: '3px', md: 0 }}
              fontSize={{ base: '28px', md: '48px' }}
              color={c.bg}
              mb={4}
              _hover={{ opacity: 0.7 }}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {/* The number keeps an element of its own, where call tracking can swap it. */}
              CALL <span>{BUSINESS_PHONE_DISPLAY}</span>
            </ChakraLink>
            <Flex direction={{ base: 'column', sm: 'row' }} gap={4} justify="center" mt={6}>
              <ChakraLink
                href={PHONE_HREF}
                onClick={() => trackCallClick(`city_cta_button:${city.slug}`)}
                px={8} py={4} bg={c.bg} color={c.accent}
                fontSize="18px" letterSpacing="0.05em" borderRadius="4px"
                textAlign="center" w={{ base: '100%', sm: 'auto' }}
                minH="48px" display="inline-flex" alignItems="center" justifyContent="center"
                _hover={{ opacity: 0.9 }}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                CALL NOW
              </ChakraLink>
              <BookLink
                urgent={urgent}
                label={`city_cta_book:${city.slug}`}
                px={8} py={4} bg="transparent" color={c.bg}
                fontSize="18px" letterSpacing="0.05em" borderRadius="4px"
                borderWidth="2px" borderColor={c.bg}
                textAlign="center" w={{ base: '100%', sm: 'auto' }}
                minH="48px" display="inline-flex" alignItems="center" justifyContent="center"
                _hover={{ bg: 'rgba(10,10,10,0.1)' }}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                BOOK ONLINE
              </BookLink>
            </Flex>
          </Container>
        </Box>
      </Box>
      <Footer />
      {urgent && <StickyMobileEmergencyBar source={`city_sticky:${city.slug}`} />}
    </Box>
  );
}
