'use client';

import Link from 'next/link';
import { Box, Container, Flex, Link as ChakraLink, SimpleGrid, Text } from '@chakra-ui/react';
import { StickyMobileEmergencyBar } from '@/components/conversion/StickyMobileEmergencyBar';
import { trackEmergencyCallClick } from '@/lib/analytics/conversions';
import { WORKSHOP_ADDRESS_LABEL } from '@/lib/config/business-contact';
import { colorTokens as c } from '@/lib/design-tokens';
import { RESPONSE_TIMES, availabilityTag } from '@/lib/seo/response-time';
import { EmergencyStickyCta } from './EmergencyStickyCta';
import { EmergencyServiceAreas, type ServiceArea } from './EmergencyServiceAreas';
import { EmergencyFaq } from './EmergencyFaq';
import type { FaqItem } from './emergency-faq-data';

export type EmergencyTyreLandingProps = {
  serviceAreas: readonly ServiceArea[];
  phoneDisplay: string;
  phoneHref: string;
  faqs: readonly FaqItem[];
};

const GLASGOW = RESPONSE_TIMES.glasgow;

const HERO_BADGE = `${availabilityTag(GLASGOW)} in ${GLASGOW.areaLabel}`;

const HERO_LEAD = `We come to you in ${GLASGOW.areaLabel} and fit a new tyre on the spot, subject to stock.`;

const TRUST_ITEMS = [
  'Fitted where you are',
  'Price confirmed before work starts',
  'Live tracking of your fitter',
  `Workshop: ${WORKSHOP_ADDRESS_LABEL}`,
];

const RESPONSE_ROWS = [
  { time: `${RESPONSE_TIMES.glasgow.short}`, area: 'Glasgow City Centre', sub: 'G1–G4 postcodes' },
  { time: `${RESPONSE_TIMES.glasgow.short}`, area: 'Greater Glasgow', sub: 'Paisley, East Kilbride, Hamilton' },
  { time: RESPONSE_TIMES.central.short, area: 'Edinburgh & Central Belt', sub: 'EH, FK, KY postcodes' },
  { time: 'Same day', area: 'Dundee, Perth, Aberdeen & Inverness', sub: 'DD, PH, AB, IV postcodes' },
];

const HOW_IT_WORKS = [
  {
    num: '1',
    title: 'Book Online or Call',
    text: 'Book online or call us. Tell us where you are and what tyre you need. Our team confirms availability and assigns the nearest fitter with your tyre size in stock.',
  },
  {
    num: '2',
    title: 'Fitter Dispatched',
    text: 'Your mobile fitter travels to your exact location — car park, roadside, home, or workplace. No tow truck or recovery van required.',
  },
  {
    num: '3',
    title: 'Tyre Fitted On-Site',
    text: 'Fitting is carried out at your location. You know the price before any work starts. Online bookings are paid securely when you book.',
  },
];

const LEGAL_LINKS = [
  { label: 'Privacy Policy', href: '/privacy-policy' },
  { label: 'Terms of Service', href: '/terms-of-service' },
  { label: 'Cookie Policy', href: '/cookie-policy' },
];

const FOOTER_LINK_FOCUS = {
  outline: '2px solid',
  outlineColor: c.accent,
  outlineOffset: '2px',
  borderRadius: '4px',
};

function CheckIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function EmergencyTyreLanding({
  serviceAreas,
  phoneDisplay,
  phoneHref,
  faqs,
}: EmergencyTyreLandingProps) {
  return (
    <Box bg={c.bg} minH="100vh">
      <Box as="main" id="main-content">

        {/* ── Hero ─────────────────────────────────────────── */}
        {/* No entrance animation here, and the phone paddings are tight on purpose: on a
            360px phone the pair has to end above the cookie banner and the sticky bar. */}
        <Box
          as="section"
          aria-label="Emergency tyre fitting — contact"
          bg={c.surface}
          pt={{ base: '16px', sm: '32px', md: '72px' }}
          pb={{ base: '32px', md: '72px' }}
          borderBottom="1px solid"
          borderColor={c.border}
        >
          <Container maxW="3xl" px={{ base: 4, md: 8 }}>

            {/* Badge */}
            <Text
              display="flex"
              alignItems="center"
              w="fit-content"
              bg={`${c.accent}18`}
              border="1px solid"
              borderColor={`${c.accent}44`}
              color={c.accent}
              px="12px"
              py="4px"
              borderRadius="full"
              fontSize="12px"
              fontWeight="700"
              lineHeight="1.3"
              letterSpacing="0.1em"
              mb={{ base: '10px', md: '20px' }}
              style={{
                fontFamily: 'var(--font-body)',
                textTransform: 'uppercase',
              }}
            >
              {HERO_BADGE}
            </Text>

            {/* H1: on phones the size follows the screen width, so the heading stays on two
                lines. 400 is the only weight Bebas Neue ships; a heavier value makes the
                browser fake the bold, and a faked bold is wider in some browsers. */}
            <Text
              as="h1"
              fontSize={{ base: 'clamp(30px, 10.5vw, 40px)', sm: '52px', md: '64px' }}
              fontWeight="400"
              color={c.text}
              lineHeight="1"
              textWrap="balance"
              mb={{ base: '8px', md: '20px' }}
              style={{
                fontFamily: 'var(--font-display)',
                letterSpacing: '0.01em',
              }}
            >
              Emergency Mobile Tyre Fitting Near You
            </Text>

            {/* Subtext */}
            <Text
              fontSize={{ base: '15px', md: '18px' }}
              color={c.muted}
              lineHeight={{ base: '1.5', md: '1.7' }}
              mb={{ base: '14px', md: '32px' }}
              maxW="560px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {HERO_LEAD}{' '}
              <Box as="span" color={c.text} fontWeight="600">
                {GLASGOW.sentence}
              </Box>
            </Text>

            {/* Book and Call */}
            <EmergencyStickyCta phoneDisplay={phoneDisplay} phoneHref={phoneHref} />

            {/* Trust row */}
            <Flex
              as="ul"
              wrap="wrap"
              columnGap="18px"
              rowGap="6px"
              mt={{ base: '14px', md: '24px' }}
              listStyleType="none"
            >
              {TRUST_ITEMS.map((item) => (
                <Flex as="li" key={item} align="flex-start" gap="7px">
                  <Box color={c.accent} flexShrink={0} lineHeight={0} mt="3px">
                    <CheckIcon />
                  </Box>
                  <Text
                    as="span"
                    fontSize="13px"
                    lineHeight="1.5"
                    color={c.muted}
                    style={{ fontFamily: 'var(--font-body)' }}
                  >
                    {item}
                  </Text>
                </Flex>
              ))}
            </Flex>
          </Container>
        </Box>

        {/* ── Response times ────────────────────────────────── */}
        <Box
          as="section"
          aria-label="Estimated response times by area"
          py={{ base: '40px', md: '56px' }}
          borderBottom="1px solid"
          borderColor={c.border}
        >
          <Container maxW="3xl" px={{ base: 4, md: 8 }}>
            <Text
              as="h2"
              fontSize={{ base: '22px', md: '28px' }}
              fontWeight="700"
              color={c.text}
              mb={{ base: '24px', md: '32px' }}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Response Times by Area
            </Text>

            <SimpleGrid columns={{ base: 1, md: 3 }} gap="14px">
              {RESPONSE_ROWS.map((item) => (
                <Box
                  key={item.area}
                  bg={c.card}
                  border="1px solid"
                  borderColor={c.border}
                  borderRadius="10px"
                  p={{ base: '20px', md: '24px' }}
                  textAlign="center"
                >
                  <Text
                    fontSize={{ base: '34px', md: '40px' }}
                    fontWeight="700"
                    color={c.accent}
                    mb="8px"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {item.time}
                  </Text>
                  <Text
                    fontSize="15px"
                    fontWeight="600"
                    color={c.text}
                    mb="5px"
                    style={{ fontFamily: 'var(--font-body)' }}
                  >
                    {item.area}
                  </Text>
                  <Text
                    fontSize="13px"
                    color={c.muted}
                    style={{ fontFamily: 'var(--font-body)' }}
                  >
                    {item.sub}
                  </Text>
                </Box>
              ))}
            </SimpleGrid>

            <Text
              mt="16px"
              fontSize="12px"
              color={c.muted}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Estimates based on typical conditions. Availability confirmed at time of contact.
            </Text>
          </Container>
        </Box>

        {/* ── How it works ─────────────────────────────────── */}
        <Box
          as="section"
          aria-label="How emergency tyre fitting works"
          py={{ base: '40px', md: '56px' }}
          borderBottom="1px solid"
          borderColor={c.border}
        >
          <Container maxW="3xl" px={{ base: 4, md: 8 }}>
            <Text
              as="h2"
              fontSize={{ base: '22px', md: '28px' }}
              fontWeight="700"
              color={c.text}
              mb={{ base: '24px', md: '32px' }}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              How Emergency Tyre Fitting Works
            </Text>

            <Flex direction="column" gap="28px">
              {HOW_IT_WORKS.map((step) => (
                <Flex key={step.num} gap="18px" align="flex-start">
                  <Text
                    fontSize="30px"
                    fontWeight="700"
                    color={c.accent}
                    lineHeight="1"
                    flexShrink={0}
                    w="28px"
                    textAlign="center"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {step.num}
                  </Text>
                  <Box>
                    <Text
                      fontSize="16px"
                      fontWeight="600"
                      color={c.text}
                      mb="6px"
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {step.title}
                    </Text>
                    <Text
                      fontSize="15px"
                      color={c.muted}
                      lineHeight="1.7"
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {step.text}
                    </Text>
                  </Box>
                </Flex>
              ))}
            </Flex>
          </Container>
        </Box>

        {/* ── Service areas ────────────────────────────────── */}
        <Box
          as="section"
          aria-label="Service areas"
          py={{ base: '40px', md: '56px' }}
          borderBottom="1px solid"
          borderColor={c.border}
        >
          <Container maxW="3xl" px={{ base: 4, md: 8 }}>
            <Text
              as="h2"
              fontSize={{ base: '22px', md: '28px' }}
              fontWeight="700"
              color={c.text}
              mb="10px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Service Areas
            </Text>
            <Text
              fontSize="15px"
              color={c.muted}
              mb="24px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Emergency tyre fitting available across all of Scotland — from Glasgow to Shetland. Contact us to confirm your exact ETA.
            </Text>
            <EmergencyServiceAreas areas={serviceAreas} />
          </Container>
        </Box>

        {/* ── FAQ ──────────────────────────────────────────── */}
        <Box
          as="section"
          aria-label="Frequently asked questions"
          py={{ base: '40px', md: '56px' }}
          borderBottom="1px solid"
          borderColor={c.border}
        >
          <Container maxW="3xl" px={{ base: 4, md: 8 }}>
            <Text
              as="h2"
              fontSize={{ base: '22px', md: '28px' }}
              fontWeight="700"
              color={c.text}
              mb={{ base: '24px', md: '32px' }}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Frequently Asked Questions
            </Text>
            <EmergencyFaq faqs={faqs} />
          </Container>
        </Box>

        {/* ── Bottom CTA ───────────────────────────────────── */}
        <Box
          as="section"
          aria-label="Contact for emergency tyre help"
          bg={c.surface}
          py={{ base: '40px', md: '72px' }}
        >
          <Container maxW="2xl" px={{ base: 4, md: 8 }}>
            <Text
              as="h2"
              fontSize={{ base: '28px', md: '40px' }}
              fontWeight="400"
              color={c.text}
              mb="12px"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              Need Emergency Tyre Help Now?
            </Text>
            <Text
              fontSize={{ base: '15px', md: '16px' }}
              color={c.muted}
              mb={{ base: '20px', md: '28px' }}
              maxW="480px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Book online or call us. Our team will confirm availability and dispatch the
              nearest fitter.
            </Text>
            <EmergencyStickyCta
              phoneDisplay={phoneDisplay}
              phoneHref={phoneHref}
              source="emergency_landing_bottom"
              size="compact"
            />
          </Container>
        </Box>
      </Box>

      {/* ── Identity footer ──────────────────────────────── */}
      {/* The page has no site navigation on purpose. On phones the body already reserves
          room for the sticky bar and the cookie banner; wider screens have no such room,
          so the footer adds the banner's height itself. */}
      <Box
        as="footer"
        borderTop="1px solid"
        borderColor={c.border}
        pt="20px"
        pb={{ base: '28px', md: 'calc(var(--tr-cookie-h, 0px) + 28px)' }}
        fontSize="13px"
        lineHeight="20px"
        color={c.muted}
        style={{ fontFamily: 'var(--font-body)' }}
      >
        <Container maxW="3xl" px={{ base: 4, md: 8 }}>
          <Box as="address" fontStyle="normal">
            <Text as="span" display="block" fontWeight="700" color={c.text}>
              Tyre Rescue
            </Text>
            <Text as="span" display="block">
              {WORKSHOP_ADDRESS_LABEL}
            </Text>
            {/* The number keeps a span of its own: Google's call tracking only swaps digits
                in an element whose single child is that text. */}
            <ChakraLink
              href={phoneHref}
              onClick={() => trackEmergencyCallClick('emergency_landing_footer')}
              display="inline-block"
              py="14px"
              color={c.text}
              fontWeight="600"
              textDecoration="underline"
              textUnderlineOffset="3px"
              _focusVisible={FOOTER_LINK_FOCUS}
            >
              Call <span>{phoneDisplay}</span>
            </ChakraLink>
          </Box>

          <Flex as="ul" wrap="wrap" columnGap="20px" listStyleType="none">
            {LEGAL_LINKS.map((link) => (
              <Box as="li" key={link.href}>
                <ChakraLink
                  asChild
                  display="inline-block"
                  py="14px"
                  color={c.muted}
                  textDecoration="underline"
                  textUnderlineOffset="3px"
                  _hover={{ color: c.text }}
                  _focusVisible={FOOTER_LINK_FOCUS}
                >
                  <Link href={link.href} prefetch={false}>
                    {link.label}
                  </Link>
                </ChakraLink>
              </Box>
            ))}
          </Flex>
        </Container>
      </Box>

      <StickyMobileEmergencyBar
        source="emergency_landing_sticky"
        phoneDisplay={phoneDisplay}
        phoneHref={phoneHref}
      />
    </Box>
  );
}
