'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Box, Flex, Text, VStack } from '@chakra-ui/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { colorTokens as c } from '@/lib/design-tokens';
import {
  getStoredConsent,
  saveStoredConsent,
  type ConsentData,
} from '@/lib/analytics/consent';

/**
 * Pages that do not ask about cookies. On a phone the bar covered a customer's
 * location link: the puncture repair choice and the share button were under it.
 * Until it is answered nothing optional is allowed, and the booking's success
 * page asks.
 */
const HIDDEN_PREFIXES = ['/locate/'];

const COOKIE_HEIGHT_VAR = '--tr-cookie-h';

/**
 * Keeps --tr-cookie-h on the html element equal to the banner's height, and puts it back
 * to 0px when the returned function is called. The bars fixed to the bottom of the page
 * sit that far up, so the banner cannot cover the Call and Book buttons.
 */
export function publishBannerHeight(banner: HTMLElement): () => void {
  const root = document.documentElement;
  let published = '';
  const publish = () => {
    // Some bars are lifted with a transform, and a transform is drawn exactly where it says:
    // a lift that is not a whole number of screen pixels blurs their text. So the height is
    // rounded to the nearest screen pixel, which is never more than half of one away. An
    // exact half goes down, as it does when the browser draws the banner's top edge: rounded
    // up, a hairline of the page would show between a bar and the banner.
    const screenPixels = window.devicePixelRatio || 1;
    const height = `${Math.ceil(banner.getBoundingClientRect().height * screenPixels - 0.5) / screenPixels}px`;
    // Phones fire resize whenever the address bar slides in or out. Every element inherits
    // this variable, so it is only written when the height really changed.
    if (height === published) return;
    published = height;
    root.style.setProperty(COOKIE_HEIGHT_VAR, height);
  };

  publish();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish);
  observer?.observe(banner);
  window.addEventListener('resize', publish);
  window.addEventListener('orientationchange', publish);

  return () => {
    observer?.disconnect();
    window.removeEventListener('resize', publish);
    window.removeEventListener('orientationchange', publish);
    root.style.setProperty(COOKIE_HEIGHT_VAR, '0px');
  };
}

export function getConsent(): ConsentData | null {
  return getStoredConsent();
}

function Toggle({ on, onToggle, label }: { on: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className="cookie-consent-toggle"
      onClick={onToggle}
      style={{
        position: 'relative',
        width: 44,
        height: 24,
        borderRadius: 12,
        border: 'none',
        cursor: 'pointer',
        background: on ? c.accent : c.border,
        transition: 'background 0.2s',
        flexShrink: 0,
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 2,
          left: on ? 22 : 2,
          width: 20,
          height: 20,
          borderRadius: '50%',
          background: '#fff',
          transition: 'left 0.2s',
        }}
      />
    </button>
  );
}

export function CookieBanner() {
  const pathname = usePathname();
  const [show, setShow] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [customerPromptOpen, setCustomerPromptOpen] = useState(false);
  const [preferences, setPreferences] = useState({ analytics: false, marketing: false });
  const [bannerTitle, setBannerTitle] = useState('We use cookies');
  const [bannerMessage, setBannerMessage] = useState(
    'We use essential cookies to make this site work. With your consent, we also use analytics cookies to improve your experience.'
  );

  useEffect(() => {
    const existing = getConsent();
    if (!existing) {
      const timer = setTimeout(() => setShow(true), 1000);
      return () => clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    const handleReset = () => {
      setPreferences({ analytics: false, marketing: false });
      setExpanded(false);
      setShow(true);
    };
    window.addEventListener('cookie-consent-reset', handleReset);
    return () => window.removeEventListener('cookie-consent-reset', handleReset);
  }, []);

  useEffect(() => {
    const syncCustomerPromptState = () => {
      setCustomerPromptOpen(document.body.dataset.customerInstallPromptOpen === 'true');
    };

    syncCustomerPromptState();
    const observer = new MutationObserver(syncCustomerPromptState);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-customer-install-prompt-open'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    fetch('/api/public/cookie-settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.bannerTitle) setBannerTitle(data.bannerTitle);
        if (data?.bannerMessage) setBannerMessage(data.bannerMessage);
      })
      .catch(() => {});
  }, []);

  const saveConsent = useCallback((analytics: boolean, marketing: boolean) => {
    const consent: ConsentData = {
      essential: true,
      analytics,
      marketing,
      timestamp: Date.now(),
      version: '2',
    };
    saveStoredConsent(consent);
    window.dispatchEvent(new CustomEvent('cookie-consent-updated'));
    setShow(false);
    setExpanded(false);
  }, []);

  // React hands this the banner when it is added to the page and null when it is removed,
  // whatever the reason: a choice, a hidden page or the install prompt.
  const stopPublishingHeight = useRef<(() => void) | null>(null);
  const bannerRef = useCallback((banner: HTMLDivElement | null) => {
    stopPublishingHeight.current?.();
    stopPublishingHeight.current = banner ? publishBannerHeight(banner) : null;
  }, []);

  if (!show || customerPromptOpen || HIDDEN_PREFIXES.some((p) => pathname.startsWith(p))) return null;

  // The look every button in the banner shares. The three first choices take their size
  // from .cookie-consent-choice in app/globals.css, because it is smaller on phones.
  const btnLook: React.CSSProperties = {
    fontFamily: 'var(--font-body)',
    fontSize: 13,
    fontWeight: 500,
    borderRadius: 6,
    cursor: 'pointer',
    border: `1px solid ${c.border}`,
    background: 'transparent',
    color: c.muted,
    transition: 'border-color 0.2s, background 0.2s',
  };

  const btnBase: React.CSSProperties = {
    ...btnLook,
    padding: '10px 20px',
    minHeight: 48,
  };

  return (
    <Box
      ref={bannerRef}
      className="cookie-consent-banner"
      role="region"
      aria-label="Cookie consent"
      position="fixed"
      bottom={0}
      left={0}
      right={0}
      zIndex={200}
      bg={c.card}
      borderTopStyle="solid"
      borderTopColor={c.border}
      borderTopWidth={{ base: '1px', md: '2px' }}
      px={{ base: '12px', md: '24px' }}
      pt={{ base: '12px', md: '24px' }}
      pb={{ base: 'calc(12px + env(safe-area-inset-bottom, 0px))', md: '24px' }}
    >
      {!expanded ? (
        <Flex
          maxW="7xl"
          mx="auto"
          justify="space-between"
          align="center"
          flexWrap="wrap"
          gap={{ base: '4px', md: 3 }}
        >
          {/* On phones the title runs into the message as one small block, which keeps the
              banner short. The block has the text's own font and size so that each line is
              exactly one line-height tall. */}
          <Box
            flex={1}
            minW="200px"
            fontSize={{ mdDown: '12.5px' }}
            lineHeight={{ mdDown: '1.25' }}
            style={{ fontFamily: 'var(--font-body)' }}
          >
            <Text
              display={{ mdDown: 'inline' }}
              mr={{ mdDown: '4px' }}
              color={c.text}
              fontSize={{ base: '12.5px', md: '14px' }}
              fontWeight="600"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {bannerTitle}
            </Text>{' '}
            <Text
              display={{ mdDown: 'inline' }}
              color={c.muted}
              fontSize={{ base: '12.5px', md: '13px' }}
              mt="2px"
              style={{ fontFamily: 'var(--font-body)' }}
            >
              {bannerMessage}{' '}
              <Link
                href="/cookie-policy"
                className="cookie-consent-link"
                style={{ color: c.accent, textDecoration: 'underline' }}
              >
                Learn more
              </Link>
            </Text>
          </Box>
          <Flex className="cookie-consent-choices" gap={2} flexWrap="wrap">
            <button
              type="button"
              className="cookie-consent-choice"
              style={btnLook}
              onMouseEnter={(e) => { e.currentTarget.style.borderColor = c.accent; }}
              onMouseLeave={(e) => { e.currentTarget.style.borderColor = c.border; }}
              onClick={() => setExpanded(true)}
            >
              Customise
            </button>
            <button
              type="button"
              className="cookie-consent-choice"
              style={btnLook}
              onMouseEnter={(e) => { e.currentTarget.style.borderColor = c.accent; }}
              onMouseLeave={(e) => { e.currentTarget.style.borderColor = c.border; }}
              onClick={() => saveConsent(false, false)}
            >
              Reject All
            </button>
            <button
              type="button"
              className="cookie-consent-choice cookie-consent-choice-filled"
              style={{
                ...btnLook,
                background: c.accent,
                color: '#09090B',
                border: 'none',
                fontWeight: 600,
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = c.accentHover; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = c.accent; }}
              onClick={() => saveConsent(true, true)}
            >
              Accept All
            </button>
          </Flex>
        </Flex>
      ) : (
        <Box maxW="7xl" mx="auto">
          <Text
            color={c.text}
            fontSize="15px"
            fontWeight="600"
            mb="16px"
            style={{ fontFamily: 'var(--font-body)' }}
          >
            Cookie Preferences
          </Text>

          <VStack align="stretch" gap={3}>
            {/* Essential */}
            <Flex justify="space-between" align="center" gap={4}>
              <Box>
                <Text color={c.text} fontSize="14px" fontWeight="600" style={{ fontFamily: 'var(--font-body)' }}>
                  Essential Cookies
                </Text>
                <Text color={c.muted} fontSize="12px" style={{ fontFamily: 'var(--font-body)' }}>
                  Required for login, payments and booking. Cannot be disabled.
                </Text>
              </Box>
              <Box
                bg={c.accent}
                borderRadius="12px"
                px="12px"
                py="4px"
                flexShrink={0}
              >
                <Text
                  fontSize="11px"
                  fontWeight="700"
                  color="#09090B"
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  ALWAYS ON
                </Text>
              </Box>
            </Flex>

            {/* Analytics */}
            <Flex justify="space-between" align="center" gap={4}>
              <Box>
                <Text color={c.text} fontSize="14px" fontWeight="600" style={{ fontFamily: 'var(--font-body)' }}>
                  Analytics Cookies
                </Text>
                <Text color={c.muted} fontSize="12px" style={{ fontFamily: 'var(--font-body)' }}>
                  Google Analytics and Clarity. Helps us improve the site.
                </Text>
              </Box>
              <Toggle
                label="Analytics cookies"
                on={preferences.analytics}
                onToggle={() => setPreferences((p) => ({ ...p, analytics: !p.analytics }))}
              />
            </Flex>

            {/* Marketing */}
            <Flex justify="space-between" align="center" gap={4}>
              <Box>
                <Text color={c.text} fontSize="14px" fontWeight="600" style={{ fontFamily: 'var(--font-body)' }}>
                  Marketing Cookies
                </Text>
                <Text color={c.muted} fontSize="12px" style={{ fontFamily: 'var(--font-body)' }}>
                  Meta Pixel for relevant ads. We never sell your data.
                </Text>
              </Box>
              <Toggle
                label="Marketing cookies"
                on={preferences.marketing}
                onToggle={() => setPreferences((p) => ({ ...p, marketing: !p.marketing }))}
              />
            </Flex>
          </VStack>

          <Flex gap={2} mt="16px" flexWrap="wrap">
            <button
              type="button"
              style={{
                ...btnBase,
                background: c.accent,
                color: '#09090B',
                border: 'none',
                fontFamily: 'var(--font-display)',
                fontSize: 18,
                fontWeight: 400,
                height: 44,
                paddingLeft: 24,
                paddingRight: 24,
              }}
              onClick={() => saveConsent(preferences.analytics, preferences.marketing)}
            >
              Save Preferences
            </button>
            <button
              type="button"
              style={{
                ...btnBase,
                background: c.accent,
                color: '#09090B',
                border: 'none',
                fontFamily: 'var(--font-display)',
                fontSize: 18,
                fontWeight: 400,
                height: 44,
                paddingLeft: 24,
                paddingRight: 24,
              }}
              onClick={() => saveConsent(true, true)}
            >
              Accept All
            </button>
          </Flex>
        </Box>
      )}
    </Box>
  );
}
