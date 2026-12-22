'use client';

import { Box, Container, Flex, SimpleGrid, Text } from '@chakra-ui/react';
import { EmergencyActions } from '@/components/conversion/EmergencyActions';
import type { ServiceArea } from '@/lib/ads/emergencyCampaign';
import { FALLBACK_WHATSAPP_MESSAGE } from '@/lib/contact/whatsapp-options';
import { colorTokens } from '@/lib/design-tokens';
import {
  NATIONAL_RESPONSE_SHORT,
  RESPONSE_TIMES,
  ROUND_THE_CLOCK_AREA,
  availabilityTag,
  responseTimeForPlace,
} from '@/lib/seo/response-time';

type EmergencyHeroProps = {
  readonly area?: ServiceArea;
  readonly serviceLabel?: string;
  readonly headline?: string;
  /** Shown under the actions. The line above them is the response time for the place. */
  readonly copy?: string;
  /** First message of the WhatsApp link. No personal data. */
  readonly whatsappMessage?: string;
};

type HeroStat = {
  readonly value: string;
  readonly label: string;
  /** A place name may run to two lines; a figure never breaks. */
  readonly wraps?: boolean;
};

function LocationIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

export function EmergencyHero({
  area,
  serviceLabel = 'Emergency tyre fitting',
  headline,
  copy,
  whatsappMessage,
}: EmergencyHeroProps) {
  const heroResponse = area
    ? responseTimeForPlace({ postcode: area.postcode, citySlug: area.citySlug })
    : RESPONSE_TIMES.glasgow;
  const title =
    headline ??
    (area
      ? `${serviceLabel} in ${area.areaName}, ${area.cityName}`
      : 'Emergency tyre fitting across all of Scotland');
  const badge = area
    ? `${area.areaName}: ${heroResponse.tagline}`
    : 'All of Scotland — Glasgow to Shetland';
  const intro = area
    ? heroResponse.sentence
    : `A fitter usually reaches you within ${NATIONAL_RESPONSE_SHORT}.`;
  const body =
    copy ??
    (area
      ? `Flat tyre near ${area.landmark}? Tyre Rescue sends a ${heroResponse.roundTheClock ? '24/7 ' : ''}mobile tyre fitter to ${area.areaName} with a ${heroResponse.adjective} emergency response, subject to live dispatch and tyre availability.`
      : `Flat tyre, puncture, or roadside tyre failure? Tyre Rescue sends a mobile tyre fitter to your location anywhere in Scotland, 24/7 in ${ROUND_THE_CLOCK_AREA}.`);
  const firstMessage =
    whatsappMessage ??
    (area
      ? `Hi, I need emergency tyre help in ${area.areaName}, ${area.cityName}.`
      : FALLBACK_WHATSAPP_MESSAGE);

  const stats: readonly HeroStat[] = [
    {
      value: heroResponse.short,
      label: area ? 'Emergency response' : 'Response around Glasgow',
    },
    heroResponse.roundTheClock
      ? { value: '24/7', label: 'Day and night' }
      : { value: availabilityTag(heroResponse), label: 'Call to confirm your time' },
    area
      ? { value: area.areaName, label: 'We come to you in', wraps: true }
      : { value: 'All Scotland', label: 'Glasgow to Shetland' },
  ];

  return (
    <Box
      as="section"
      bg={colorTokens.bg}
      color={colorTokens.text}
      borderBottomWidth="1px"
      borderColor={colorTokens.border}
      pt={{ base: '18px', sm: '38px', md: '72px' }}
      pb={{ base: '36px', sm: '44px', md: '76px' }}
      px={{ base: 4, md: 8 }}
    >
      <Container maxW="1180px" px={0}>
        <SimpleGrid columns={{ base: 1, lg: 2 }} gap={{ base: '26px', sm: '34px', lg: '54px' }} alignItems="center">
          {/* The phone sizes in this column are a budget: on a 360px screen the badge, heading,
              lead and both actions end within the first 470px of the page, 64px of which is the
              site header. Under 480px wide, check that again after changing any of them. */}
          <Box>
            <Flex
              display="inline-flex"
              align="center"
              gap="8px"
              px={{ base: '10px', sm: '12px' }}
              py={{ base: '5px', sm: '7px' }}
              bg="rgba(20,184,166,0.12)"
              color="#7dd3fc"
              borderWidth="1px"
              borderColor="rgba(125,211,252,0.3)"
              borderRadius="8px"
              fontSize="12px"
              fontWeight="800"
              mb={{ base: '10px', sm: '18px' }}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              <LocationIcon />
              {badge}
            </Flex>

            <Text
              as="h1"
              fontSize={{ base: 'clamp(30px, 10vw, 36px)', sm: '50px', md: '70px', lg: '82px' }}
              lineHeight="0.96"
              fontWeight="900"
              color={colorTokens.text}
              maxW="780px"
              textWrap="balance"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {title}
            </Text>

            <Text
              mt={{ base: '10px', sm: '20px' }}
              fontSize={{ base: '15px', sm: '16px', md: '18px' }}
              lineHeight={{ base: '1.5', sm: '1.7' }}
              color={colorTokens.text}
              maxW="660px"
              textWrap="balance"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {intro}
            </Text>

            <Box mt={{ base: '14px', sm: '28px' }} maxW="720px">
              <EmergencyActions
                source={area ? 'emergency_local' : 'emergency_hero'}
                whatsappMessage={firstMessage}
              />
            </Box>

            <Text
              mt={{ base: '6px', md: '10px' }}
              fontSize={{ base: '15px', md: '16px' }}
              lineHeight="1.7"
              color={colorTokens.muted}
              maxW="660px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {body}
            </Text>

            <Text mt="10px" fontSize="13px" color={colorTokens.muted} style={{ fontFamily: 'var(--font-body)' }}>
              Availability and tyre size confirmed before dispatch.
            </Text>
          </Box>

          <Box
            borderWidth="1px"
            borderColor={colorTokens.border}
            borderRadius="8px"
            bg={colorTokens.surface}
            p={{ base: '12px', sm: '18px', md: '24px' }}
          >
            <SimpleGrid columns={1} gap="12px">
              {stats.map((stat) => (
                <Flex
                  key={stat.label}
                  align="center"
                  gap="12px"
                  minH="82px"
                  borderWidth="1px"
                  borderColor={colorTokens.border}
                  borderRadius="8px"
                  bg={colorTokens.card}
                  px={{ base: '12px', sm: '16px', md: '20px' }}
                  py="8px"
                >
                  <Text
                    flex="1 1 84px"
                    minW="84px"
                    fontSize="14px"
                    textWrap="balance"
                    color={colorTokens.muted}
                    style={{ fontFamily: 'var(--font-body)' }}
                  >
                    {stat.label}
                  </Text>
                  <Text
                    minW={0}
                    fontSize={{ base: 'clamp(25px, 8vw, 30px)', sm: '34px', md: '42px' }}
                    color={stat.value === '24/7' ? '#5eead4' : colorTokens.accent}
                    lineHeight="1"
                    textAlign="right"
                    whiteSpace={stat.wraps ? 'normal' : 'nowrap'}
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {stat.value}
                  </Text>
                </Flex>
              ))}
            </SimpleGrid>
          </Box>
        </SimpleGrid>
      </Container>
    </Box>
  );
}
