'use client';

import { useState, useEffect } from 'react';
import { Box, Container, Flex, Text, Link as ChakraLink, SimpleGrid } from '@chakra-ui/react';
import Link from 'next/link';
import { colorTokens } from '@/lib/design-tokens';
import { trackCallClick, trackWhatsAppClick } from '@/lib/analytics/gtag';
import { removeStoredConsent } from '@/lib/analytics/consent';

const colors = {
  bg: colorTokens.bg,
  accent: colorTokens.accent,
  textPrimary: colorTokens.text,
  textSecondary: colorTokens.muted,
  border: colorTokens.border,
};

const footerLinks = {
  about: [
    { label: 'Home', href: '/' },
    { label: 'Service Areas', href: '/service-areas' },
    { label: 'Blog', href: '/blog' },
    { label: 'Compare', href: '/compare' },
    { label: 'Help', href: '/help' },
    { label: 'Contact', href: '/contact' },
    { label: 'FAQ', href: '/faq' },
  ],
  navigation: [
    { label: 'Book a Fitting', href: '/book' },
    { label: 'Emergency', href: '/emergency' },
    { label: 'Browse Tyres', href: '/tyres' },
    { label: 'Track Booking', href: '/tracking' },
  ],
  services: [
    { label: 'Mobile Tyre Fitting Scotland', href: '/mobile-tyre-fitting' },
    { label: 'Emergency Callout', href: '/emergency-tyre-fitting-near-me' },
    { label: 'Tyre Fitting Glasgow', href: '/mobile-tyre-fitting/glasgow' },
    { label: 'Tyre Fitting Edinburgh', href: '/mobile-tyre-fitting/edinburgh' },
    { label: 'Tyre Fitting Aberdeen', href: '/mobile-tyre-fitting/aberdeen' },
    { label: 'Tyre Fitting Inverness', href: '/mobile-tyre-fitting/inverness' },
  ],
  legal: [
    { label: 'Privacy Policy', href: '/privacy-policy' },
    { label: 'Terms of Service', href: '/terms-of-service' },
    { label: 'Refund Policy', href: '/refund-policy' },
    { label: 'Cookie Policy', href: '/cookie-policy' },
  ],
};

function FooterColumn({ title, links }: { title: string; links: { label: string; href: string }[] }) {
  return (
    <Box>
      <Text
        fontSize="11px"
        fontWeight="500"
        color={colors.textSecondary}
        textTransform="uppercase"
        letterSpacing="0.15em"
        mb={4}
        style={{ fontFamily: 'var(--font-body)' }}
      >
        {title}
      </Text>
      <Flex direction="column" gap={3}>
        {links.map((link) => (
          <ChakraLink
            key={link.href + link.label}
            asChild
            fontSize="13px"
            color={colors.textSecondary}
            _hover={{ color: colors.textPrimary }}
            transition="color 0.2s"
            style={{ fontFamily: 'var(--font-body)' }}
          >
            <Link href={link.href}>{link.label}</Link>
          </ChakraLink>
        ))}
        {title === 'Legal' && (
          <Text
            as="button"
            fontSize="13px"
            color={colors.textSecondary}
            _hover={{ color: colors.textPrimary }}
            transition="color 0.2s"
            cursor="pointer"
            bg="transparent"
            border="none"
            p={0}
            textAlign="left"
            style={{ fontFamily: 'var(--font-body)' }}
            onClick={() => {
              removeStoredConsent();
              window.dispatchEvent(new CustomEvent('cookie-consent-reset'));
            }}
          >
            Cookie Settings
          </Text>
        )}
      </Flex>
    </Box>
  );
}

export function Footer() {
  const [vatInfo, setVatInfo] = useState<{ vatRegistered: boolean; vatNumber: string } | null>(null);
  const [year, setYear] = useState(2026); // static default avoids hydration mismatch

  useEffect(() => {
    const yearTimer = window.setTimeout(() => setYear(new Date().getFullYear()), 0);
    fetch('/api/public/settings')
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (data) setVatInfo(data); })
      .catch(() => {});
    return () => window.clearTimeout(yearTimer);
  }, []);

  return (
    <Box as="footer" bg={colors.bg} borderTopWidth="1px" borderColor={colors.border} mt="auto">
      <Container maxW="7xl" py="80px">
        {/* Top row */}
        <Flex
          justify="space-between"
          align={{ base: 'flex-start', md: 'center' }}
          direction={{ base: 'column', md: 'row' }}
          gap={4}
          mb="60px"
        >
          <Box>
            <img
              src="/logo.svg"
              alt="Tyre Rescue"
              style={{ height: '48px', width: 'auto', objectFit: 'contain' }}
            />
            <Text
              fontSize="13px"
              color={colors.textSecondary}
              mt={2}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Emergency mobile tyre fitting — Glasgow &amp; Edinburgh
            </Text>
          </Box>
          <Flex direction="column" gap={2} align={{ base: 'flex-start', md: 'flex-end' }}>
            <ChakraLink
              href="tel:01312877618"
              onClick={() => trackCallClick('footer')}
              fontSize={{ base: '24px', md: '32px' }}
              color={colors.accent}
              _hover={{ opacity: 0.8 }}
              transition="opacity 0.2s"
              style={{ fontFamily: 'var(--font-display)' }}
            >
              0131 287 7618
            </ChakraLink>
            <ChakraLink
              href="https://wa.me/441312877618"
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => trackWhatsAppClick('footer')}
              fontSize="13px"
              color="#25D366"
              _hover={{ opacity: 0.8 }}
              transition="opacity 0.2s"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              WhatsApp Us
            </ChakraLink>
            <ChakraLink
              href="https://www.facebook.com/share/1Bt1ZFNkXN/"
              target="_blank"
              rel="noopener noreferrer"
              fontSize="13px"
              color="#1877F2"
              _hover={{ opacity: 0.8 }}
              transition="opacity 0.2s"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Facebook
            </ChakraLink>
            <ChakraLink
              href="https://www.instagram.com/dukestreettyres/"
              target="_blank"
              rel="noopener noreferrer"
              fontSize="13px"
              color="#E4405F"
              _hover={{ opacity: 0.8 }}
              transition="opacity 0.2s"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Instagram
            </ChakraLink>
          </Flex>
        </Flex>

        {/* Six columns */}
        <SimpleGrid columns={{ base: 2, md: 6 }} gap={12} mb="60px">
          <FooterColumn title="About" links={footerLinks.about} />
          <FooterColumn title="Navigation" links={footerLinks.navigation} />
          <FooterColumn title="Legal" links={footerLinks.legal} />
          <Box>
            <Text
              fontSize="11px"
              fontWeight="500"
              color={colors.textSecondary}
              textTransform="uppercase"
              letterSpacing="0.15em"
              mb={4}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Our Services
            </Text>
            <Flex direction="column" gap={2}>
              {[
                { label: 'Mobile Tyre Fitting Scotland', href: '/mobile-tyre-fitting' },
                { label: 'Emergency Tyre Fitting', href: '/emergency' },
                { label: '24 Hour Tyre Fitting', href: '/24-hour-tyre-fitting' },
                { label: 'Puncture Repair', href: '/puncture-repair' },
                { label: 'Puncture Repair Glasgow', href: '/puncture-repair/glasgow' },
                { label: 'Mobile Tyre Fitting Glasgow', href: '/mobile-tyre-fitting/glasgow' },
              ].map((link) => (
                <ChakraLink
                  key={link.href}
                  asChild
                  fontSize="13px"
                  color={colors.textSecondary}
                  _hover={{ color: colors.textPrimary }}
                  transition="color 0.2s"
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  <Link href={link.href}>{link.label}</Link>
                </ChakraLink>
              ))}
            </Flex>
          </Box>
          <Box>
            <Text
              fontSize="11px"
              fontWeight="500"
              color={colors.textSecondary}
              textTransform="uppercase"
              letterSpacing="0.15em"
              mb={4}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Cities We Cover
            </Text>
            <Flex direction="column" gap={2}>
              {[
                { label: 'Glasgow', href: '/mobile-tyre-fitting/glasgow' },
                { label: 'Edinburgh', href: '/mobile-tyre-fitting/edinburgh' },
                { label: 'Dundee', href: '/mobile-tyre-fitting/dundee' },
                { label: 'Stirling', href: '/mobile-tyre-fitting/stirling' },
                { label: 'Falkirk', href: '/mobile-tyre-fitting/falkirk' },
                { label: 'Paisley', href: '/mobile-tyre-fitting/paisley' },
                { label: 'Hamilton', href: '/mobile-tyre-fitting/hamilton' },
                { label: 'East Kilbride', href: '/mobile-tyre-fitting/east-kilbride' },
                { label: 'Motherwell', href: '/mobile-tyre-fitting/motherwell' },
                { label: 'Livingston', href: '/mobile-tyre-fitting/livingston' },
                { label: 'Kirkcaldy', href: '/mobile-tyre-fitting/kirkcaldy' },
                { label: 'Perth', href: '/mobile-tyre-fitting/perth' },
                { label: 'Greenock', href: '/mobile-tyre-fitting/greenock' },
                { label: 'Dunfermline', href: '/mobile-tyre-fitting/dunfermline' },
              ].map((link) => (
                <ChakraLink
                  key={link.href}
                  asChild
                  fontSize="13px"
                  color={colors.textSecondary}
                  _hover={{ color: colors.textPrimary }}
                  transition="color 0.2s"
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  <Link href={link.href}>{link.label}</Link>
                </ChakraLink>
              ))}
            </Flex>
          </Box>
          <Box>
            <Text
              fontSize="11px"
              fontWeight="500"
              color={colors.textSecondary}
              textTransform="uppercase"
              letterSpacing="0.15em"
              mb={4}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Popular Areas
            </Text>
            <Flex direction="column" gap={2}>
              {[
                { label: 'Govan', href: '/mobile-tyre-fitting/glasgow/govan' },
                { label: 'Partick', href: '/mobile-tyre-fitting/glasgow/partick' },
                { label: 'Leith', href: '/mobile-tyre-fitting/edinburgh/leith' },
                { label: 'Broughty Ferry', href: '/mobile-tyre-fitting/dundee/broughty-ferry' },
                { label: 'Shawlands', href: '/mobile-tyre-fitting/glasgow/shawlands' },
                { label: 'Dennistoun', href: '/mobile-tyre-fitting/glasgow/dennistoun' },
              ].map((link) => (
                <ChakraLink
                  key={link.href}
                  asChild
                  fontSize="13px"
                  color={colors.textSecondary}
                  _hover={{ color: colors.textPrimary }}
                  transition="color 0.2s"
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  <Link href={link.href}>{link.label}</Link>
                </ChakraLink>
              ))}
            </Flex>
          </Box>
        </SimpleGrid>

        {/* Payment methods */}
        <Flex gap={4} align="center" mb={8} mt={2} wrap="wrap">
          <Text fontSize="11px" color={colors.textSecondary} style={{ fontFamily: 'var(--font-body)' }}>
            We accept:
          </Text>
          {['Visa', 'Mastercard', 'Apple Pay', 'Google Pay'].map((method) => (
            <Box
              key={method}
              px={3}
              py="4px"
              borderWidth="1px"
              borderColor={colors.border}
              borderRadius="4px"
            >
              <Text fontSize="11px" color={colors.textSecondary} style={{ fontFamily: 'var(--font-body)' }}>
                {method}
              </Text>
            </Box>
          ))}
        </Flex>

        {/* Bottom bar */}
        <Box pt={8} borderTopWidth="1px" borderColor={colors.border}>
          <Flex
            direction={{ base: 'column', md: 'row' }}
            justify="space-between"
            align="center"
            gap={4}
          >
            <Text
              fontSize="11px"
              color={colors.textSecondary}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              © {year} Tyre Rescue. All rights reserved.
            </Text>
            {vatInfo?.vatRegistered && vatInfo.vatNumber && (
              <Text
                fontSize="11px"
                color={colors.textSecondary}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                VAT Reg: {vatInfo.vatNumber}
              </Text>
            )}
          </Flex>
        </Box>
      </Container>
    </Box>
  );
}
