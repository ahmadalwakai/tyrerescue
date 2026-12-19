'use client';

import { Box, Container, Heading, Text, Flex } from '@chakra-ui/react';
import { Nav } from '@/components/ui/Nav';
import { Footer } from '@/components/ui/Footer';
import { colorTokens } from '@/lib/design-tokens';
import { anim } from '@/lib/animations';
import { Animated } from '@/components/ui/Animated';
import { removeStoredConsent } from '@/lib/analytics/consent';

const colors = {
  bg: colorTokens.bg,
  textPrimary: colorTokens.text,
  textSecondary: colorTokens.muted,
  border: colorTokens.border,
  accent: colorTokens.accent,
  card: colorTokens.card,
  surface: colorTokens.surface,
};

interface CookieRow {
  name: string;
  purpose: string;
  provider: string;
  duration: string;
  category: 'Essential' | 'Analytics' | 'Marketing';
}

const cookieTable: CookieRow[] = [
  { name: '__Secure-authjs.session-token', purpose: 'Keeps you signed in (cookie)', provider: 'Tyre Rescue', duration: '7 days', category: 'Essential' },
  { name: '__Host-authjs.csrf-token', purpose: 'Protects forms from misuse (cookie)', provider: 'Tyre Rescue', duration: 'Session', category: 'Essential' },
  { name: '__Secure-authjs.callback-url', purpose: 'Returns you to the right page after signing in (cookie)', provider: 'Tyre Rescue', duration: 'Session', category: 'Essential' },
  { name: 'tr_booking_…', purpose: 'Lets this device open your booking and invoice pages (cookie, one per booking)', provider: 'Tyre Rescue', duration: '30 days', category: 'Essential' },
  { name: 'tyrerescue_booking_draft', purpose: 'Saves a booking you have started (browser storage)', provider: 'Tyre Rescue', duration: 'Until the booking is finished or cleared', category: 'Essential' },
  { name: 'tyrerescue_reminder_snooze / _dismissed', purpose: 'Remembers if you hid the unfinished-booking reminder (browser storage)', provider: 'Tyre Rescue', duration: '30 minutes / until cleared', category: 'Essential' },
  { name: 'tyrerescue_consent_v2', purpose: 'Remembers your cookie choice (browser storage)', provider: 'Tyre Rescue', duration: 'Until you change it', category: 'Essential' },
  { name: 'Stripe cookies', purpose: 'Secure card payment and fraud checks, on the payment step only', provider: 'Stripe', duration: 'Set by Stripe', category: 'Essential' },
  { name: 'tr_utm', purpose: 'Which advert or link brought you here, so a booking can be linked to it (browser storage)', provider: 'Tyre Rescue', duration: 'This tab, whatever you choose; 90 days with marketing consent', category: 'Marketing' },
  { name: 'tr_visitor_sid', purpose: 'Links the pages of one visit (browser storage)', provider: 'Tyre Rescue', duration: 'This tab', category: 'Analytics' },
  { name: 'tr_visit_count', purpose: 'Counts your visits (browser storage)', provider: 'Tyre Rescue', duration: 'Until you clear it', category: 'Analytics' },
  { name: '_ga', purpose: 'Visitor identification', provider: 'Google Analytics', duration: '2 years', category: 'Analytics' },
  { name: '_ga_XXXXXXXX', purpose: 'Session tracking', provider: 'Google Analytics', duration: '2 years', category: 'Analytics' },
  { name: '_clck', purpose: 'Clarity visitor ID', provider: 'Microsoft Clarity', duration: '1 year', category: 'Analytics' },
  { name: '_clsk', purpose: 'Clarity session', provider: 'Microsoft Clarity', duration: '1 day', category: 'Analytics' },
  { name: 'Google Ads cookies', purpose: 'Link an ad click to a booking', provider: 'Google', duration: 'Set by Google', category: 'Marketing' },
  { name: '_fbp', purpose: 'Facebook Pixel tracking', provider: 'Meta', duration: '3 months', category: 'Marketing' },
];

const categoryColor: Record<string, string> = {
  Essential: '#22C55E',
  Analytics: '#3B82F6',
  Marketing: '#A855F7',
};

export function CookieContent() {
  return (
    <Box minH="100vh" display="flex" flexDirection="column" bg={colors.bg}>
      <Nav />
      <Box as="main" flex={1} py={{ base: 16, md: 24 }}>
        <Container maxW="4xl">
          <Heading
            as="h1"
            fontSize={{ base: '32px', md: '48px' }}
            fontWeight="900"
            color={colors.textPrimary}
            letterSpacing="-0.03em"
            mb={8}
            style={anim.fadeUp('0.5s')}
          >
            Cookie Policy
          </Heading>
          <Text fontSize="14px" color={colors.textSecondary} lineHeight="1.8" mb={6} style={anim.fadeUp('0.5s', '0.1s')}>
            This policy explains how Tyre Rescue uses cookies and similar technologies, such as your browser&apos;s
            storage, on our website. You can change your choice at any time with Cookie Settings at the bottom of every
            page or the button below.
          </Text>
          <Animated animation={anim.fadeUp('0.5s')}>
            <Heading as="h2" fontSize="20px" fontWeight="600" color={colors.textPrimary} mb={4} mt={8}>
              What Are Cookies
            </Heading>
            <Text fontSize="14px" color={colors.textSecondary} lineHeight="1.8" mb={6}>
              Cookies are small text files stored on your device when you visit our website. Some of the items below are
              kept in your browser&apos;s storage instead of cookies; they work the same way and you can clear them in your
              browser settings.
            </Text>
          </Animated>
          <Animated animation={anim.fadeUp('0.5s')}>
            <Heading as="h2" fontSize="20px" fontWeight="600" color={colors.textPrimary} mb={4} mt={8}>
              Essential Cookies
            </Heading>
            <Text fontSize="14px" color={colors.textSecondary} lineHeight="1.8" mb={6}>
              We use essential cookies and storage to keep you signed in, protect our forms, remember your cookie choice
              and take card payments securely. On the payment step, Stripe sets its own essential cookies for security
              and fraud checks. These are needed for the service to work and cannot be switched off.
            </Text>
          </Animated>
          <Animated animation={anim.fadeUp('0.5s')}>
            <Heading as="h2" fontSize="20px" fontWeight="600" color={colors.textPrimary} mb={4} mt={8}>
              Analytics Cookies
            </Heading>
            <Text fontSize="14px" color={colors.textSecondary} lineHeight="1.8" mb={6}>
              Only if you agree, we use Google Analytics and, when we have it switched on, Microsoft Clarity to understand
              how visitors use our site, and we keep a visit code and a count of your visits in your browser. We also
              count visits ourselves: the pages you see, the buttons you press, your device type and a scrambled form of
              your internet address. The visit code and count are only stored in your browser once you agree.
            </Text>
          </Animated>
          <Animated animation={anim.fadeUp('0.5s')}>
            <Heading as="h2" fontSize="20px" fontWeight="600" color={colors.textPrimary} mb={4} mt={8}>
              Marketing Cookies
            </Heading>
            <Text fontSize="14px" color={colors.textSecondary} lineHeight="1.8" mb={6}>
              Only if you agree, Google Ads and, when we have it switched on, the Meta Pixel measure how well our adverts
              work, and the advert or link that brought you here is remembered for 90 days. Without that consent it is kept only
              for the browser tab you are using. Google&apos;s tag loads on every page
              in Google&apos;s consent mode: until you agree it sets no cookies and sends Google only limited signals, such
              as a page view or the value and reference of a paid booking. We never sell your personal data.
            </Text>
          </Animated>

          {/* Cookie table */}
          <Animated animation={anim.fadeUp('0.5s')}>
            <Heading as="h2" fontSize="20px" fontWeight="600" color={colors.textPrimary} mb={4} mt={8}>
              Cookies We Use
            </Heading>

            {/* Desktop table */}
            <Box
              display={{ base: 'none', md: 'block' }}
              borderWidth="1px"
              borderColor={colors.border}
              borderRadius="8px"
              overflow="hidden"
            >
              <Box as="table" w="100%" style={{ borderCollapse: 'collapse' }}>
                <Box as="thead">
                  <Box as="tr" bg={colors.surface}>
                    {['Name', 'Purpose', 'Provider', 'Duration', 'Category'].map((h) => (
                      <Box
                        key={h}
                        as="th"
                        textAlign="left"
                        px={4}
                        py={3}
                        color={colors.textSecondary}
                        fontSize="12px"
                        fontWeight="600"
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        {h}
                      </Box>
                    ))}
                  </Box>
                </Box>
                <Box as="tbody">
                  {cookieTable.map((row) => (
                    <Box
                      key={row.name}
                      as="tr"
                      borderTopWidth="1px"
                      borderColor={colors.border}
                    >
                      <Box as="td" px={4} py={3} color={colors.textPrimary} fontSize="13px" fontWeight="500" style={{ fontFamily: 'var(--font-body)' }}>
                        {row.name}
                      </Box>
                      <Box as="td" px={4} py={3} color={colors.textSecondary} fontSize="13px" style={{ fontFamily: 'var(--font-body)' }}>
                        {row.purpose}
                      </Box>
                      <Box as="td" px={4} py={3} color={colors.textSecondary} fontSize="13px" style={{ fontFamily: 'var(--font-body)' }}>
                        {row.provider}
                      </Box>
                      <Box as="td" px={4} py={3} color={colors.textSecondary} fontSize="13px" style={{ fontFamily: 'var(--font-body)' }}>
                        {row.duration}
                      </Box>
                      <Box as="td" px={4} py={3}>
                        <Box
                          as="span"
                          display="inline-block"
                          px="8px"
                          py="2px"
                          borderRadius="4px"
                          fontSize="11px"
                          fontWeight="600"
                          color="#09090B"
                          bg={categoryColor[row.category]}
                          style={{ fontFamily: 'var(--font-body)' }}
                        >
                          {row.category}
                        </Box>
                      </Box>
                    </Box>
                  ))}
                </Box>
              </Box>
            </Box>

            {/* Mobile cards */}
            <Flex
              display={{ base: 'flex', md: 'none' }}
              direction="column"
              gap={3}
            >
              {cookieTable.map((row) => (
                <Box
                  key={row.name}
                  bg={colors.card}
                  borderWidth="1px"
                  borderColor={colors.border}
                  borderRadius="8px"
                  p={4}
                >
                  <Flex justify="space-between" align="center" mb={2}>
                    <Text color={colors.textPrimary} fontSize="13px" fontWeight="600" style={{ fontFamily: 'var(--font-body)' }}>
                      {row.name}
                    </Text>
                    <Box
                      as="span"
                      px="8px"
                      py="2px"
                      borderRadius="4px"
                      fontSize="10px"
                      fontWeight="600"
                      color="#09090B"
                      bg={categoryColor[row.category]}
                      flexShrink={0}
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {row.category}
                    </Box>
                  </Flex>
                  <Text color={colors.textSecondary} fontSize="12px" style={{ fontFamily: 'var(--font-body)' }}>
                    {row.purpose}
                  </Text>
                  <Flex gap={3} mt={2}>
                    <Text color={colors.textSecondary} fontSize="11px" style={{ fontFamily: 'var(--font-body)' }}>
                      {row.provider}
                    </Text>
                    <Text color={colors.textSecondary} fontSize="11px" style={{ fontFamily: 'var(--font-body)' }}>
                      {row.duration}
                    </Text>
                  </Flex>
                </Box>
              ))}
            </Flex>
          </Animated>

          {/* Manage preferences button */}
          <Animated animation={anim.fadeUp('0.5s')}>
            <Box mt={10}>
              <button
                type="button"
                onClick={() => {
                  removeStoredConsent();
                  window.dispatchEvent(new CustomEvent('cookie-consent-reset'));
                }}
                style={{
                  background: colorTokens.accent,
                  color: '#09090B',
                  border: 'none',
                  borderRadius: 6,
                  height: 48,
                  padding: '0 24px',
                  cursor: 'pointer',
                  fontFamily: 'var(--font-display)',
                  fontSize: 18,
                }}
              >
                MANAGE COOKIE PREFERENCES
              </button>
            </Box>
          </Animated>
        </Container>
      </Box>
      <Footer />
    </Box>
  );
}
