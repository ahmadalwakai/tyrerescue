'use client';

import { Box, Text } from '@chakra-ui/react';
import { EmergencyActions } from '@/components/conversion/EmergencyActions';
import type { EmergencyConversionSource } from '@/lib/analytics/conversions';
import { colorTokens } from '@/lib/design-tokens';
import { RESPONSE_TIMES } from '@/lib/seo/response-time';

const GLASGOW = RESPONSE_TIMES.glasgow;

/** What WhatsApp opens with when a driver taps the link under the pair. No personal data. */
export const EMERGENCY_LANDING_WHATSAPP_MESSAGE =
  'Hi, I need emergency tyre help in the Glasgow area. I can send my location.';

export type EmergencyStickyCtaProps = {
  readonly phoneDisplay: string;
  readonly phoneHref: string;
  /** Analytics label of the Book, Call and WhatsApp links. */
  readonly source?: EmergencyConversionSource;
  readonly size?: 'hero' | 'compact';
};

/**
 * The Book and Call pair of the emergency landing page, with the WhatsApp link and the
 * Glasgow response line under it.
 *
 * Despite its name it sits in the page flow. The global FloatingContactBar is hidden on
 * this page, so the bar fixed to the bottom of a phone is StickyMobileEmergencyBar, which
 * the landing renders itself.
 */
export function EmergencyStickyCta({
  phoneDisplay,
  phoneHref,
  source = 'emergency_landing_hero',
  size = 'hero',
}: EmergencyStickyCtaProps) {
  return (
    <Box>
      <EmergencyActions
        source={source}
        size={size}
        phoneDisplay={phoneDisplay}
        phoneHref={phoneHref}
        whatsappMessage={EMERGENCY_LANDING_WHATSAPP_MESSAGE}
      />
      {/* Each fact stays whole, so a narrow phone breaks the line between the two. */}
      <Text
        mt="2px"
        fontSize="13px"
        lineHeight="1.5"
        color={colorTokens.muted}
        style={{ fontFamily: 'var(--font-body)' }}
      >
        <Box as="span" display="inline-block" whiteSpace="nowrap">
          {`${GLASGOW.areaLabel}: usually ${GLASGOW.short}.`}
        </Box>{' '}
        <Box as="span" display="inline-block" whiteSpace="nowrap">
          Phone line open 24/7.
        </Box>
      </Text>
    </Box>
  );
}
