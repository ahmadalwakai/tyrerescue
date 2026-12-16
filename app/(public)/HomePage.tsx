'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Box,
  Container,
  Text,
  Flex,
  Input,
  Textarea,
  SimpleGrid,
  Grid,
  Image,
  Button,
  Link as ChakraLink,
} from '@chakra-ui/react';
import { motion, useReducedMotion } from 'motion/react';
import Link from 'next/link';
import { Footer } from '@/components/ui/Footer';
import { HomeConversionHero } from '@/components/home/HomeConversionHero';
import { colorTokens, inputProps, textareaProps } from '@/lib/design-tokens';
import { cities } from '@/lib/cities';
import { services as seoServices, serviceCities } from '@/lib/areas';
import {
  SERVICE_PRICING,
  PRICING_DISCLAIMER,
  PRICING_DISCLAIMER_HREF,
  PUBLIC_PRICES,
  gbp,
} from '@/lib/pricing';
import { homepageFAQItems } from '@/lib/content/faq';
import { TrustpilotReviewCollector } from '@/components/ui/TrustpilotReviewCollector';
import { event, trackCallClick, trackContactSubmit } from '@/lib/analytics/gtag';
import { AIOptimizedSection } from '@/components/seo/AIOptimizedSection';
import { HONEYPOT_FIELD } from '@/lib/security/honeypot';
import { NATIONAL_RESPONSE_SENTENCE, RESPONSE_TIMES, ROUND_THE_CLOCK_AREA } from '@/lib/seo/response-time';

const colors = {
  bg: colorTokens.bg,
  surface: colorTokens.surface,
  card: colorTokens.card,
  accent: colorTokens.accent,
  textPrimary: colorTokens.text,
  textSecondary: colorTokens.muted,
  border: colorTokens.border,
};

const PHONE_NUMBER = '0333 015 2519';
const PHONE_HREF = `tel:${PHONE_NUMBER.replace(/\s/g, '')}`;
const heroMenuItems = [
  { label: 'Emergency', href: '/emergency' },
  { label: 'Book Online', href: '/book' },
  { label: 'Instant Quote', href: '/quote' },
  { label: 'Track Booking', href: '/tracking' },
  { label: 'Contact', href: '/contact' },
];

const services = [
  {
    num: '01',
    title: 'Emergency Callout',
    description:
      `Flat tyre anywhere in Scotland? Our emergency mobile tyre fitters cover the whole country. ${NATIONAL_RESPONSE_SENTENCE} Round-the-clock cover is in ${ROUND_THE_CLOCK_AREA}.`,
    price: SERVICE_PRICING.emergency.label,
  },
  {
    num: '02',
    title: 'Mobile Tyre Fitting',
    description:
      'New tyres fitted at your location anywhere in Scotland. We are the mobile tyre shop that comes to you — at home, at work, or at the roadside across Glasgow, Edinburgh, Aberdeen, Inverness and beyond.',
    price: SERVICE_PRICING.fitting.label,
  },
  {
    num: '03',
    title: 'Puncture Repair',
    description:
      'Professional tyre repair near me service. Where possible we repair your tyre on the spot. Faster and cheaper than a full tyre replacement.',
    price: SERVICE_PRICING.punctureRepair.label,
  },
];

const steps = [
  { number: '01', title: 'Book Online', description: 'Select your service and enter your location in under 3 minutes.' },
  { number: '02', title: 'We Dispatch', description: 'A certified fitter is assigned and heads to your exact location.' },
  { number: '03', title: 'Driver Arrives', description: 'Track your fitter in real-time as they travel to you.' },
  { number: '04', title: 'Job Done', description: 'Professional fitting complete. Back on the road safely.' },
];

const testimonials = [
  { author: 'James M.', content: 'Called at 10pm with a flat on the M8. They arrived in 35 minutes and had me back on the road. Brilliant service.', rating: '4.9 / 5' },
  { author: 'Sarah K.', content: 'Booked a fitting for my driveway. The fitter was professional, quick, and competitively priced. Will use again.', rating: '5.0 / 5' },
  { author: 'David R.', content: 'Best mobile tyre service in Glasgow. Fair prices and they actually turn up when they say they will.', rating: '4.8 / 5' },
  { author: 'Emma W.', content: 'Flat tyre on the way to Edinburgh airport. These guys saved me from missing my flight. Cannot recommend enough.', rating: '5.0 / 5' },
];



const marqueeItems = [
  'EMERGENCY CALLOUT',
  'ALL OF SCOTLAND',
  '24 HOURS A DAY',
  'FULLY INSURED',
  'GLASGOW TO SHETLAND',
  'MOBILE TYRE FITTING',
  'PUNCTURE REPAIR',
  'QUALITY TYRES',
];

interface PartnerCompany {
  name: string;
  url: string;
  badges: string[];
  description: string;
}

const partnerCompanies: PartnerCompany[] = [
  {
    name: 'Speedy Van',
    url: 'https://www.speedy-van.co.uk/',
    badges: ['24/7 Availability', 'GPS-Tracked Fleet'],
    description: 'A reliable delivery partner assisting with tyre logistics across central Scotland.',
  },
  {
    name: 'VanJet',
    url: 'https://www.van-jet.com/',
    badges: ['Same-Day Delivery', 'Nationwide Coverage'],
    description: 'Supporting our emergency callout operations with rapid courier services.',
  },
  {
    name: 'VanItGo',
    url: 'https://www.vanitgo.com/',
    badges: ['Express Service', 'Eco-Friendly Fleet'],
    description: 'Helping us maintain fast turnaround times for scheduled mobile tyre fitting.',
  },
];

const cssKeyframes = `
  @keyframes marquee {
    from { transform: translateX(0); }
    to { transform: translateX(-50%); }
  }
  @keyframes lineGrow {
    from { width: 0; }
    to { width: 60px; }
  }
  @keyframes timelineGrow {
    from { width: 0; }
    to { width: 100%; }
  }
  /* Homepage only: this style block is mounted with HomePage and removed on navigation.
     The hero Book card carries the page's main attention cue, so the always-on contact
     controls drop their big glow pulse and their sweep here. The phone icon keeps its ring
     (floatingPhoneRing in app/globals.css) so Call still feels alive. Delete these two
     rules to restore the full pulse. */
  .sticky-cta-bar .floating-call-btn,
  .sticky-cta-bar .floating-wa-btn,
  .floating-action-stack .floating-call-btn,
  .floating-action-stack .floating-wa-btn { animation: none; will-change: auto; }
  .sticky-cta-bar .floating-call-btn::after,
  .floating-action-stack .floating-call-btn::after { content: none; }

  /* Top capsule (ProgressiveCallBar): the Book Online button carries the same calm light
     band as the hero Book card. One pass of about 1.1s in every 7s, hidden and paused while
     the button is hovered or focused. Its Call Now button stays still. */
  @keyframes trBookCue {
    0% { transform: translateX(-60%); opacity: 0; }
    4% { opacity: 0.85; }
    16%, 100% { transform: translateX(60%); opacity: 0; }
  }
  .tr-book-cue {
    position: relative;
    overflow: hidden;
    isolation: isolate;
  }
  .tr-book-cue::before {
    content: "";
    position: absolute;
    inset: -25% -50%;
    z-index: -1;
    pointer-events: none;
    opacity: 0;
    background: linear-gradient(110deg, transparent 42%, rgba(255,250,243,0.36) 50%, transparent 58%);
    transform: translateX(-60%);
    animation: trBookCue 7s ease-out 1s infinite;
  }
  .tr-book-cue:focus-visible::before {
    animation-play-state: paused;
    visibility: hidden;
  }
  @media (hover: hover) {
    .tr-book-cue:hover::before {
      animation-play-state: paused;
      visibility: hidden;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .tr-book-cue::before {
      display: none;
      animation: none;
    }
  }
`;

// ─── Animated Section ────────────────────────────────────
function AnimatedSection({ children, delay = 0 }: { children: React.ReactNode; delay?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.1 }
    );
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  return (
    <Box
      ref={ref}
      style={{
        opacity: isVisible ? 1 : 0,
        transform: isVisible ? 'translateY(0)' : 'translateY(40px)',
        transition: `all 0.6s ease-out ${delay}s`,
      }}
    >
      {children}
    </Box>
  );
}

// ─── FAQ Item ────────────────────────────────────────────
function FAQItem({ question, answer, index }: { question: string; answer: string; index: number }) {
  const [isOpen, setIsOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const panelId = `faq-panel-${index}`;
  const headingId = `faq-heading-${index}`;

  return (
    <Box borderBottomWidth="1px" borderColor={colors.border} itemScope itemType="https://schema.org/Question">
      <Flex
        as="button"
        id={headingId}
        role="button"
        aria-expanded={isOpen}
        aria-controls={panelId}
        justify="space-between"
        align="center"
        cursor="pointer"
        py="24px"
        w="100%"
        bg="transparent"
        border="none"
        textAlign="left"
        onClick={() => setIsOpen(!isOpen)}
        _hover={{ opacity: 0.8 }}
      >
        <Text
          as="span"
          fontWeight="500"
          color={colors.textPrimary}
          fontSize="16px"
          pr={4}
          itemProp="name"
          style={{ fontFamily: 'var(--font-body)' }}
        >
          {question}
        </Text>
        <Text
          as="span"
          color={colors.accent}
          fontSize="24px"
          flexShrink={0}
          className={`faq-toggle${isOpen ? ' open' : ''}`}
          aria-hidden="true"
          style={{ fontFamily: 'var(--font-body)' }}
        >
          +
        </Text>
      </Flex>
      <Box
        ref={contentRef}
        id={panelId}
        role="region"
        aria-labelledby={headingId}
        overflow="hidden"
        itemScope
        itemType="https://schema.org/Answer"
        itemProp="acceptedAnswer"
        style={{
          maxHeight: isOpen ? '500px' : '0',
          opacity: isOpen ? 1 : 0,
          transition: 'max-height 0.4s ease, opacity 0.3s ease',
        }}
      >
        <Text
          color={colors.textSecondary}
          fontSize="14px"
          lineHeight="1.7"
          pb="24px"
          itemProp="text"
          style={{ fontFamily: 'var(--font-body)' }}
        >
          {answer}
        </Text>
      </Box>
    </Box>
  );
}

// ─── Contact Section ─────────────────────────────────────
function ContactSection() {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [message, setMessage] = useState('');
  // Honeypot — must remain empty.
  const [companyWebsite, setCompanyWebsite] = useState('');
  const [status, setStatus] = useState<'idle' | 'submitting' | 'success' | 'error'>('idle');
  const [errorText, setErrorText] = useState<string | null>(null);

  async function handleSubmit() {
    if (!name.trim() || !email.trim() || !message.trim()) return;
    setStatus('submitting');
    setErrorText(null);
    try {
      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          phone: phone.trim() || undefined,
          message: message.trim(),
          [HONEYPOT_FIELD]: companyWebsite,
        }),
      });
      if (res.ok) {
        trackContactSubmit();
        setStatus('success');
        setName(''); setEmail(''); setPhone(''); setMessage('');
      } else {
        let friendly = 'Something went wrong. Please try again.';
        try {
          const data = await res.json();
          if (res.status === 429) {
            friendly = typeof data?.error === 'string'
              ? data.error
              : 'Too many attempts. Please try again shortly.';
          } else if (data?.code === 'SUSPICIOUS_SUBMISSION') {
            friendly = 'We could not process this request. Please try again.';
          } else if (typeof data?.error === 'string') {
            friendly = data.error;
          }
        } catch {
          // ignore
        }
        setErrorText(friendly);
        setStatus('error');
      }
    } catch {
      setErrorText('Something went wrong. Please try again.');
      setStatus('error');
    }
  }

  return (
    <Box bg={colors.bg} py="120px">
      <Container maxW="4xl">
        <AnimatedSection>
          <Text
            fontSize="11px"
            color={colors.accent}
            letterSpacing="0.2em"
            mb={4}
            style={{ fontFamily: 'var(--font-body)' }}
          >
            GET IN TOUCH
          </Text>
          <Text
            as="h2"
            fontSize={{ base: '36px', md: '64px', lg: '80px' }}
            color={colors.textPrimary}
            lineHeight="1"
            mb="60px"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            CONTACT US
          </Text>
        </AnimatedSection>

        <AnimatedSection delay={0.2}>
          {status === 'success' ? (
            <Box bg={colors.surface} p={8} borderRadius="8px" borderWidth="1px" borderColor={colors.border} textAlign="center" role="status" aria-live="polite">
              <Text fontWeight="700" fontSize="lg" color={colors.textPrimary} mb={2}>
                Message sent
              </Text>
              <Text color={colors.textSecondary} fontSize="sm">
                We will get back to you as soon as possible.
              </Text>
            </Box>
          ) : (
            <Box bg={colors.surface} p={{ base: 6, md: 8 }} borderRadius="8px" borderWidth="1px" borderColor={colors.border}>
              <Flex gap={4} direction={{ base: 'column', md: 'row' }}>
                <Box flex="1" as="label" display="block">
                  <Text fontSize="13px" color={colors.textSecondary} mb="6px" fontWeight="500" style={{ fontFamily: 'var(--font-body)' }}>Name</Text>
                  <Input {...inputProps} placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />
                </Box>
                <Box flex="1" as="label" display="block">
                  <Text fontSize="13px" color={colors.textSecondary} mb="6px" fontWeight="500" style={{ fontFamily: 'var(--font-body)' }}>Email</Text>
                  <Input {...inputProps} placeholder="your@email.com" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                </Box>
              </Flex>
              <Box mt={4} as="label" display="block">
                <Text fontSize="13px" color={colors.textSecondary} mb="6px" fontWeight="500" style={{ fontFamily: 'var(--font-body)' }}>Phone (optional)</Text>
                <Input {...inputProps} placeholder="Your phone number" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
              </Box>
              <Box mt={4} as="label" display="block">
                <Text fontSize="13px" color={colors.textSecondary} mb="6px" fontWeight="500" style={{ fontFamily: 'var(--font-body)' }}>Message</Text>
                <Textarea
                  {...textareaProps}
                  placeholder="How can we help?"
                  value={message}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setMessage(e.target.value)}
                />
              </Box>
              {/* Honeypot: visually hidden, off the tab order, not labelled for users. */}
              <Box
                aria-hidden="true"
                position="absolute"
                left="-10000px"
                top="auto"
                width="1px"
                height="1px"
                overflow="hidden"
                pointerEvents="none"
              >
                <Input
                  type="text"
                  name="companyWebsite"
                  tabIndex={-1}
                  autoComplete="off"
                  value={companyWebsite}
                  onChange={(e) => setCompanyWebsite(e.target.value)}
                />
              </Box>
              {status === 'error' && (
                <Text color="#EF4444" fontSize="sm" mt={2} role="alert">{errorText ?? 'Something went wrong. Please try again.'}</Text>
              )}
              <Box mt={6}>
                <Box
                  as="button"
                  bg={colors.accent}
                  color="white"
                  fontWeight="700"
                  fontSize="16px"
                  letterSpacing="0.05em"
                  borderRadius="4px"
                  px={8}
                  py={4}
                  w={{ base: '100%', md: 'auto' }}
                  cursor="pointer"
                  transition="all 0.2s"
                  _hover={{ bg: '#EA580C' }}
                  _active={{ transform: 'scale(0.98)' }}
                  onClick={handleSubmit}
                  aria-disabled={!name.trim() || !email.trim() || !message.trim() || status === 'submitting'}
                  pointerEvents={(!name.trim() || !email.trim() || !message.trim() || status === 'submitting') ? 'none' : 'auto'}
                  opacity={(!name.trim() || !email.trim() || !message.trim()) ? 0.5 : 1}
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  {status === 'submitting' ? 'SENDING...' : 'SEND MESSAGE'}
                </Box>
              </Box>
            </Box>
          )}
        </AnimatedSection>
      </Container>
    </Box>
  );
}

function PhoneIcon({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.94.35 1.86.7 2.75a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.33-1.27a2 2 0 0 1 2.11-.45c.89.35 1.81.57 2.75.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" aria-hidden="true">
      <path d="M4 7h16" />
      <path d="M4 12h16" />
      <path d="M4 17h16" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function LandingHeader() {
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 16);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);

  return (
    <Box position="fixed" top={0} left={0} right={0} zIndex={80} pointerEvents="none">
      <Box
        as="header"
        h={{ base: '66px', md: '76px' }}
        display="flex"
        alignItems="center"
        bg={scrolled || menuOpen ? 'rgba(9,9,11,0.94)' : 'rgba(9,9,11,0.18)'}
        borderBottomWidth="1px"
        borderColor={scrolled || menuOpen ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.04)'}
        transition="background 0.28s ease, border-color 0.28s ease, box-shadow 0.28s ease"
        boxShadow={scrolled || menuOpen ? '0 16px 40px rgba(0,0,0,0.28)' : 'none'}
        style={{
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
        pointerEvents="auto"
      >
        <Container maxW="7xl">
          <Flex align="center" justify="space-between" gap={4}>
            <motion.div
              initial={{ opacity: 0, y: -12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
            >
              <Link href="/" aria-label="Tyre Rescue home">
                <Image
                  src="/logo.svg"
                  alt="Tyre Rescue"
                  h={{ base: '44px', md: '52px' }}
                  w="auto"
                  display="block"
                />
              </Link>
            </motion.div>

            <ChakraLink
              href={PHONE_HREF}
              onClick={() => trackCallClick('home_header_phone')}
              aria-label={`Call Tyre Rescue on ${PHONE_NUMBER}`}
              display="inline-flex"
              alignItems="center"
              justifyContent="center"
              gap={2}
              ml="auto"
              minW="44px"
              minH="44px"
              color={colors.textPrimary}
              fontSize="13px"
              fontWeight="800"
              whiteSpace="nowrap"
              textDecoration="none"
              _hover={{ color: colors.accent, textDecoration: 'none' }}
            >
              <PhoneIcon size={18} />
              <Box as="span" display={{ base: 'none', sm: 'inline' }}>{PHONE_NUMBER}</Box>
            </ChakraLink>

            <Button
              type="button"
              display="inline-flex"
              alignItems="center"
              justifyContent="center"
              gap="9px"
              h="42px"
              px={{ base: 3, md: 4 }}
              borderRadius="999px"
              borderWidth="1px"
              borderColor="rgba(255,255,255,0.14)"
              bg="rgba(15,15,18,0.56)"
              color={colors.textPrimary}
              fontSize="12px"
              fontWeight="800"
              letterSpacing="0.08em"
              cursor="pointer"
              transition="all 0.2s ease"
              _hover={{ borderColor: 'rgba(249,115,22,0.55)', color: colors.accent }}
              _active={{ transform: 'scale(0.97)' }}
              aria-expanded={menuOpen}
              aria-controls="home-conversion-menu"
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              onClick={() => setMenuOpen((open) => !open)}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              {menuOpen ? <CloseIcon /> : <MenuIcon />}
              Menu
            </Button>
          </Flex>
        </Container>
      </Box>

      {menuOpen && (
        <Box
          id="home-conversion-menu"
          position="fixed"
          top={{ base: '78px', md: '88px' }}
          left={{ base: 3, md: 'auto' }}
          right={{ base: 3, md: 6 }}
          w={{ base: 'auto', md: '360px' }}
          p={3}
          bg="rgba(9,9,11,0.96)"
          borderWidth="1px"
          borderColor="rgba(255,255,255,0.12)"
          borderRadius="18px"
          boxShadow="0 28px 80px rgba(0,0,0,0.48)"
          style={{
            backdropFilter: 'blur(22px)',
            WebkitBackdropFilter: 'blur(22px)',
          }}
          pointerEvents="auto"
        >
          <Flex direction="column" gap={1}>
            {heroMenuItems.map((item, index) => (
              <motion.div
                key={item.href}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.24, delay: index * 0.035 }}
              >
                <ChakraLink
                  asChild
                  display="flex"
                  alignItems="center"
                  justifyContent="space-between"
                  px={4}
                  py={3}
                  borderRadius="12px"
                  color={colors.textPrimary}
                  fontSize="15px"
                  fontWeight="800"
                  textDecoration="none"
                  _hover={{ bg: 'rgba(249,115,22,0.12)', color: colors.accent, textDecoration: 'none' }}
                  onClick={() => setMenuOpen(false)}
                >
                  <Link href={item.href}>
                    {item.label}
                    <Text as="span" color={colors.accent} aria-hidden="true">→</Text>
                  </Link>
                </ChakraLink>
              </motion.div>
            ))}
          </Flex>
        </Box>
      )}
    </Box>
  );
}

function ProgressiveCallBar() {
  const [visible, setVisible] = useState(false);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    const heroCallCard = document.getElementById('home-hero-call-card');
    if (!heroCallCard) return;

    const update = () => {
      const headerOffset = window.innerWidth < 768 ? 78 : 88;
      const rect = heroCallCard.getBoundingClientRect();
      setVisible(window.scrollY > 80 && rect.bottom <= headerOffset);
    };

    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);

    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  if (!visible) return null;

  return (
    <Box
      position="fixed"
      top={{ base: '78px', md: '88px' }}
      left={0}
      right={0}
      zIndex={70}
      display="flex"
      justifyContent="center"
      pointerEvents="none"
      px={4}
    >
      <motion.div
        initial={reduceMotion ? false : { opacity: 0, y: -14, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
        style={{ width: 'min(86vw, 440px)', minWidth: '260px', pointerEvents: 'auto' }}
      >
        <Flex
          gap="8px"
          p="6px"
          borderRadius="18px"
          bg="rgba(13,16,21,0.94)"
          borderWidth="1px"
          borderColor="#343c47"
          boxShadow="0 18px 46px rgba(0,0,0,0.38)"
          style={{ backdropFilter: 'blur(18px)', WebkitBackdropFilter: 'blur(18px)' }}
        >
          <ChakraLink
            asChild
            className="tr-book-cue"
            flex="1.3"
            minH="48px"
            display="flex"
            alignItems="center"
            justifyContent="center"
            px={4}
            borderRadius="12px"
            bg="#fb842e"
            color="#1b140d"
            fontSize="16px"
            fontWeight="800"
            lineHeight="1"
            whiteSpace="nowrap"
            textDecoration="none"
            transition="transform 0.2s ease"
            _hover={{ textDecoration: 'none' }}
            _active={{ transform: 'scale(0.98)' }}
            _focusVisible={{ outline: '3px solid #fffaf3', outlineOffset: '2px' }}
            style={{ fontFamily: 'var(--font-body)' }}
          >
            <Link
              href="/book"
              onClick={() => event({ action: 'home_booking_click', category: 'engagement', label: 'home_progressive_bar' })}
            >
              Book Online
            </Link>
          </ChakraLink>
          <ChakraLink
            href={PHONE_HREF}
            onClick={() => trackCallClick('home_progressive_call_bar')}
            aria-label={`Call Tyre Rescue now on ${PHONE_NUMBER}`}
            display={{ base: 'none', md: 'flex' }}
            flex="1"
            minH="48px"
            alignItems="center"
            justifyContent="center"
            gap="8px"
            px={3}
            borderRadius="12px"
            borderWidth="2px"
            borderColor="#fffaf3"
            bg="transparent"
            color="#fffaf3"
            fontSize="16px"
            fontWeight="800"
            lineHeight="1"
            whiteSpace="nowrap"
            textDecoration="none"
            transition="transform 0.2s ease, background 0.2s ease"
            _hover={{ textDecoration: 'none', bg: 'rgba(255,250,243,0.10)' }}
            _active={{ transform: 'scale(0.98)' }}
            _focusVisible={{ outline: '3px solid #fb842e', outlineOffset: '2px' }}
            style={{ fontFamily: 'var(--font-body)' }}
          >
            <PhoneIcon size={18} />
            <Box as="span">Call Now</Box>
          </ChakraLink>
        </Flex>
      </motion.div>
    </Box>
  );
}

export function HomePage() {
  const [timelineVisible, setTimelineVisible] = useState(false);
  const timelineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setTimelineVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.3 }
    );
    if (timelineRef.current) observer.observe(timelineRef.current);
    return () => observer.disconnect();
  }, []);

  return (
    <Box minH="100vh" display="flex" flexDirection="column" bg={colors.bg}>
      <style>{cssKeyframes}</style>
      <LandingHeader />
      <ProgressiveCallBar />

      <Box as="main" id="main-content" flex={1}>
        {/* ═══════════════════════════════════════════════════
            SECTION 1: CONVERSION HERO
        ═══════════════════════════════════════════════════ */}
        <HomeConversionHero />

        {/* ═══════════════════════════════════════════════════
            SECTION 2: MARQUEE STRIP
        ═══════════════════════════════════════════════════ */}
        <Box bg={colors.accent} h="44px" overflow="hidden" display="flex" alignItems="center" className="marquee-container">
          <Box
            display="flex"
            whiteSpace="nowrap"
            style={{
              animation: 'marquee 20s linear infinite',
            }}
          >
            {[...Array(4)].map((_, repeat) => (
              <Box key={repeat} display="flex" alignItems="center">
                {marqueeItems.map((item) => (
                  <Text
                    key={`${repeat}-${item}`}
                    as="span"
                    fontSize="18px"
                    color={colors.bg}
                    letterSpacing="0.1em"
                    mx={4}
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    {item} ·
                  </Text>
                ))}
              </Box>
            ))}
          </Box>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: TRUSTED TRANSPORT PARTNERS
        ═══════════════════════════════════════════════════ */}
        <Box
          as="section"
          id="partners"
          aria-labelledby="partners-heading"
          bg={colors.bg}
          py={{ base: '60px', md: '80px' }}
          px={{ base: 4, md: 8 }}
        >
          <Container maxW="1200px">
            <AnimatedSection>
              <Box textAlign="center" mb={{ base: 10, md: 12 }}>
                <Text
                  fontSize="11px"
                  color={colors.accent}
                  letterSpacing="0.2em"
                  mb={3}
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  OUR NETWORK
                </Text>
                <Text
                  as="h2"
                  id="partners-heading"
                  fontSize={{ base: '32px', md: '48px' }}
                  color={colors.textPrimary}
                  lineHeight="1.1"
                  style={{ fontFamily: 'var(--font-display)' }}
                >
                  Trusted Transport Partners
                </Text>
                <Box h="2px" w="60px" bg={colors.accent} mt={4} mx="auto" />
                <Text
                  fontSize="14px"
                  color={colors.textSecondary}
                  maxW="600px"
                  mx="auto"
                  mt={4}
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  We work with trusted logistics partners to ensure your tyres arrive quickly and reliably.
                </Text>
              </Box>

              <SimpleGrid columns={{ base: 1, md: 3 }} gap={{ base: 6, md: 8 }}>
                {partnerCompanies.map((partner) => (
                  <Box
                    key={partner.name}
                    bg={colors.card}
                    borderWidth="1px"
                    borderColor={colors.border}
                    p={{ base: 6, md: 8 }}
                    position="relative"
                    transition="all 0.3s"
                    _hover={{
                      borderColor: 'rgba(249,115,22,0.35)',
                      transform: 'translateY(-4px)',
                    }}
                    style={{
                      clipPath: 'polygon(0 0, 100% 0, 100% 92%, 92% 100%, 0 100%)',
                    }}
                  >
                    <Text
                      as="h3"
                      fontSize={{ base: '20px', md: '24px' }}
                      color={colors.textPrimary}
                      mb={3}
                      style={{ fontFamily: 'var(--font-display)' }}
                    >
                      {partner.name}
                    </Text>

                    <Flex gap={2} flexWrap="wrap" mb={4}>
                      {partner.badges.map((badge) => (
                        <Box
                          key={badge}
                          bg={colors.surface}
                          px={3}
                          py={1}
                          borderWidth="1px"
                          borderColor={colors.border}
                        >
                          <Text
                            fontSize="10px"
                            color={colors.accent}
                            letterSpacing="0.1em"
                            style={{ fontFamily: 'var(--font-body)' }}
                          >
                            {badge.toUpperCase()}
                          </Text>
                        </Box>
                      ))}
                    </Flex>

                    <Text
                      fontSize="13px"
                      color={colors.textSecondary}
                      lineHeight="1.6"
                      mb={4}
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {partner.description}
                    </Text>

                    <ChakraLink
                      href={partner.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      display="inline-flex"
                      alignItems="center"
                      gap={2}
                      fontSize="12px"
                      color={colors.accent}
                      letterSpacing="0.1em"
                      _hover={{ color: colors.textPrimary }}
                      transition="color 0.2s"
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      VISIT WEBSITE →
                    </ChakraLink>
                  </Box>
                ))}
              </SimpleGrid>

              <Text
                fontSize="11px"
                color={colors.textSecondary}
                textAlign="center"
                mt={8}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                Partner listings are for reference only and do not imply endorsement. Services are provided independently.
              </Text>
            </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION 3: TRUST PILLARS
        ═══════════════════════════════════════════════════ */}
        <Box id="trust" bg={colors.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
          <AnimatedSection>
            <SimpleGrid columns={{ base: 2, md: 4 }} gap={{ base: 6, md: 0 }}>
              <Box textAlign="center">
                <Text fontSize={{ base: '48px', md: '64px' }} color={colors.accent} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>£2M</Text>
                <Text fontSize="14px" fontWeight="600" color={colors.textPrimary} mt={2} style={{ fontFamily: 'var(--font-body)' }}>Public Liability</Text>
                <Text fontSize="12px" color={colors.textSecondary} maxW="160px" mx="auto" mt={1} style={{ fontFamily: 'var(--font-body)' }}>All fitters fully insured</Text>
              </Box>
              <Box textAlign="center">
                <Text fontSize={{ base: '48px', md: '64px' }} color={colors.accent} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>{RESPONSE_TIMES.glasgow.short.toUpperCase()}</Text>
                <Text fontSize="14px" fontWeight="600" color={colors.textPrimary} mt={2} style={{ fontFamily: 'var(--font-body)' }}>Avg Response Time</Text>
                <Text fontSize="12px" color={colors.textSecondary} maxW="160px" mx="auto" mt={1} style={{ fontFamily: 'var(--font-body)' }}>Emergency callouts around Glasgow</Text>
              </Box>
              <Box textAlign="center">
                <Text fontSize={{ base: '48px', md: '64px' }} color={colors.accent} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>10+</Text>
                <Text fontSize="14px" fontWeight="600" color={colors.textPrimary} mt={2} style={{ fontFamily: 'var(--font-body)' }}>Years Experience</Text>
                <Text fontSize="12px" color={colors.textSecondary} maxW="160px" mx="auto" mt={1} style={{ fontFamily: 'var(--font-body)' }}>Duke Street Tyres, est. 2014</Text>
              </Box>
              <Box textAlign="center">
                <Text fontSize={{ base: '48px', md: '64px' }} color={colors.accent} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>4.8</Text>
                <Text fontSize="14px" fontWeight="600" color={colors.textPrimary} mt={2} style={{ fontFamily: 'var(--font-body)' }}>Google Rating</Text>
                <Text fontSize="12px" color={colors.textSecondary} maxW="160px" mx="auto" mt={1} style={{ fontFamily: 'var(--font-body)' }}>97 verified reviews</Text>
              </Box>
            </SimpleGrid>
            <Box h="1px" bg={colors.border} mt={10} />
          </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION 3: SERVICES
        ═══════════════════════════════════════════════════ */}
        <Box id="services" bg={colors.bg} py="120px">
          <Container maxW="7xl">
            <AnimatedSection>
              <Flex
                justify="space-between"
                align={{ base: 'flex-start', md: 'flex-end' }}
                direction={{ base: 'column', md: 'row' }}
                gap={4}
                mb="60px"
              >
                <Text
                  fontSize="11px"
                  color={colors.accent}
                  letterSpacing="0.2em"
                  style={{ fontFamily: 'var(--font-body)' }}
                >
                  WHAT WE DO
                </Text>
                <Box>
                  <Text
                    as="h2"
                    fontSize={{ base: '36px', md: '64px' }}
                    color={colors.textPrimary}
                    lineHeight="1"
                    style={{ fontFamily: 'var(--font-display)' }}
                  >
                    Complete Mobile Tyre Service
                  </Text>
                  <Box h="2px" w="60px" bg={colors.accent} mt={3} />
                </Box>
              </Flex>
            </AnimatedSection>

            {services.map((service, index) => (
              <AnimatedSection key={service.title} delay={index * 0.1}>
                <Box
                  className="service-row"
                  borderBottomWidth="1px"
                  borderColor={colors.border}
                  py="48px"
                  transition="background 0.3s"
                  _hover={{ bg: colors.surface }}
                  cursor="pointer"
                >
                  <Flex
                    direction={{ base: 'column', md: 'row' }}
                    align={{ base: 'flex-start', md: 'center' }}
                    gap={{ base: 4, md: 0 }}
                  >
                    <Box flex={{ md: '0 0 40%' }}>
                      <Text
                        className="service-num"
                        fontSize={{ base: '48px', md: '72px' }}
                        color={colors.border}
                        lineHeight="1"
                        transition="color 0.3s"
                        style={{ fontFamily: 'var(--font-display)' }}
                      >
                        {service.num}
                      </Text>
                    </Box>
                    <Box flex={{ md: '0 0 40%' }}>
                      <Text
                        fontSize={{ base: '24px', md: '32px' }}
                        color={colors.textPrimary}
                        mb={2}
                        style={{ fontFamily: 'var(--font-display)' }}
                      >
                        {service.title}
                      </Text>
                      <Text
                        fontSize="14px"
                        color={colors.textSecondary}
                        maxW="400px"
                        lineHeight="1.6"
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        {service.description}
                      </Text>
                    </Box>
                    <Flex flex={{ md: '0 0 20%' }} justify="flex-end" align="center" gap={4}>
                      <Text
                        fontSize={{ base: '20px', md: '28px' }}
                        color={colors.accent}
                        style={{ fontFamily: 'var(--font-display)' }}
                      >
                        {service.price}
                      </Text>
                      <Text
                        className="service-arrow"
                        fontSize="24px"
                        color={colors.textSecondary}
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        →
                      </Text>
                    </Flex>
                  </Flex>
                </Box>
              </AnimatedSection>
            ))}
            <AnimatedSection>
              <Text
                fontSize="13px"
                color={colors.textSecondary}
                lineHeight="1.6"
                mt={6}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                * {PRICING_DISCLAIMER}{' '}
                <Link
                  href={PRICING_DISCLAIMER_HREF}
                  style={{ color: colors.accent, textDecoration: 'underline' }}
                >
                  See full pricing FAQ
                </Link>
                .
              </Text>
            </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: GUARANTEE
        ═══════════════════════════════════════════════════ */}
        <Box id="guarantee" bg={colors.surface} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
          <AnimatedSection>
            <Grid templateColumns={{ base: '1fr', md: '1fr 1fr' }} gap={{ base: 10, md: 16 }} alignItems="flex-start">
              <Flex direction="column" gap={4} align="flex-start">
                <Text fontSize="11px" color={colors.accent} letterSpacing="0.15em" style={{ fontFamily: 'var(--font-body)' }}>OUR GUARANTEE</Text>
                <Text as="h2" fontSize={{ base: '40px', md: '56px' }} color={colors.textPrimary} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>
                  WE STAND BEHIND EVERY JOB.
                </Text>
                <Text fontSize="15px" color={colors.textSecondary} lineHeight="1.7" style={{ fontFamily: 'var(--font-body)' }}>
                  If you are not completely satisfied with our work, we will return and put it right at no extra charge. No arguments, no hassle.
                </Text>
                <Box mt={4}>
                  <Text fontSize="13px" color={colors.textSecondary} style={{ fontFamily: 'var(--font-body)' }}>
                    Call us anytime:{' '}
                    <ChakraLink href="tel:03330152519" color={colors.accent} _hover={{ opacity: 0.8 }} onClick={() => trackCallClick('home_guarantee')}>0333 015 2519</ChakraLink>
                  </Text>
                </Box>
              </Flex>
              <Flex direction="column" gap={4}>
                {[
                  { title: 'Quality Parts Only', body: 'We only fit tyres from reputable manufacturers with full EU tyre ratings. No inferior products.' },
                  { title: 'Transparent Pricing', body: 'The price you see before you pay is the price you pay. No hidden fees, no surprise charges.' },
                  { title: 'Trained Fitters', body: 'All our mobile fitters are trained and experienced professionals. Your vehicle is in safe hands.' },
                ].map((card) => (
                  <Box
                    key={card.title}
                    bg={colors.card}
                    borderLeftWidth="3px"
                    borderColor={colors.accent}
                    borderRadius="0 8px 8px 0"
                    p={{ base: '16px', md: '20px' }}
                  >
                    <Text fontSize="15px" fontWeight="600" color={colors.textPrimary} style={{ fontFamily: 'var(--font-body)' }}>{card.title}</Text>
                    <Text fontSize="13px" color={colors.textSecondary} mt="4px" style={{ fontFamily: 'var(--font-body)' }}>{card.body}</Text>
                  </Box>
                ))}
              </Flex>
            </Grid>
          </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION 4: HOW IT WORKS
        ═══════════════════════════════════════════════════ */}
        <Box id="how-it-works" bg={colors.surface} py="120px">
          <Container maxW="7xl">
            <AnimatedSection>
              <Text
                fontSize="11px"
                color={colors.accent}
                letterSpacing="0.2em"
                mb={4}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                THE PROCESS
              </Text>
              <Text
                as="h2"
                fontSize={{ base: '36px', md: '64px', lg: '80px' }}
                color={colors.textPrimary}
                lineHeight="1"
                mb="80px"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Booked. Dispatched. Fixed.
              </Text>
            </AnimatedSection>

            <Box position="relative" ref={timelineRef}>
              {/* Connecting line */}
              <Box
                display={{ base: 'none', md: 'block' }}
                position="absolute"
                top="48px"
                left="0"
                right="0"
                h="1px"
                bg={colors.border}
              >
                <Box
                  h="1px"
                  bg={colors.accent}
                  style={{
                    width: timelineVisible ? '100%' : '0',
                    transition: 'width 1.5s ease-out',
                  }}
                />
              </Box>

              <Flex
                direction={{ base: 'column', md: 'row' }}
                gap={{ base: 12, md: 8 }}
              >
                {steps.map((step, index) => (
                  <AnimatedSection key={step.number} delay={index * 0.15}>
                    <Box
                      flex={1}
                      position="relative"
                      textAlign={{ base: 'left', md: 'center' }}
                      _hover={{ '& .step-number': { color: colors.accent } }}
                    >
                      <Text
                        className="step-number"
                        fontSize={{ base: '64px', md: '96px' }}
                        color={colors.card}
                        lineHeight="1"
                        mb={4}
                        transition="color 0.3s"
                        style={{ fontFamily: 'var(--font-display)' }}
                      >
                        {step.number}
                      </Text>
                      <Text
                        fontSize={{ base: '22px', md: '28px' }}
                        color={colors.textPrimary}
                        mb={2}
                        style={{ fontFamily: 'var(--font-display)' }}
                      >
                        {step.title}
                      </Text>
                      <Text
                        fontSize="13px"
                        color={colors.textSecondary}
                        lineHeight="1.6"
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        {step.description}
                      </Text>
                    </Box>
                  </AnimatedSection>
                ))}
              </Flex>
            </Box>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: AREAS WE COVER
        ═══════════════════════════════════════════════════ */}
        <Box id="areas" bg={colors.surface} py={{ base: '50px', md: '70px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
          <AnimatedSection>
            <Text
              as="h2"
              fontSize={{ base: '36px', md: '56px' }}
              color={colors.textPrimary}
              mb={2}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              AREAS WE COVER
            </Text>
            <Box h="2px" w="60px" bg={colors.accent} mb={4} />
            <Text fontSize="15px" color={colors.textSecondary} mb={6} style={{ fontFamily: 'var(--font-body)' }}>
              We operate across all of Scotland — from Glasgow to Shetland. Select your city or{' '}
              <Link href="/service-areas" style={{ color: '#F97316', textDecoration: 'underline' }}>view full coverage map</Link>.
            </Text>
            <Flex wrap="wrap" gap={3}>
              {cities.map((city) => (
                <ChakraLink
                  key={city.slug}
                  asChild
                  _hover={{ borderColor: colors.accent, color: colors.accent }}
                  transition="all 0.2s"
                >
                  <Link href={`/mobile-tyre-fitting/${city.slug}`}>
                    <Box
                      bg={colors.card}
                      borderWidth="1px"
                      borderColor={colors.border}
                      borderRadius="4px"
                      px={5}
                      py="10px"
                    >
                      <Text fontSize="13px" color={colors.textSecondary} style={{ fontFamily: 'var(--font-body)' }}>{city.name}</Text>
                    </Box>
                  </Link>
                </ChakraLink>
              ))}
            </Flex>
          </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: OUR SERVICES BY LOCATION
        ═══════════════════════════════════════════════════ */}
        <Box bg={colors.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }} borderTop={`1px solid ${colors.border}`}>
          <Container maxW="1200px">
            <Text
              as="h2"
              fontSize={{ base: '36px', md: '48px' }}
              color={colors.textPrimary}
              mb={10}
              style={{ fontFamily: 'var(--font-display)' }}
            >
              OUR SERVICES BY LOCATION
            </Text>
            {seoServices.map((svc) => {
              const citiesForService = serviceCities.map((slug) => cities.find((c) => c.slug === slug)).filter(Boolean);
              return (
                <Box key={svc.slug} mb={6}>
                  <Text fontSize="14px" fontWeight="600" color={colors.textPrimary} mb={2} style={{ fontFamily: 'var(--font-body)' }}>
                    {svc.name}
                  </Text>
                  <Flex wrap="wrap" gap={2}>
                    {citiesForService.map((city) => (
                      <ChakraLink key={city!.slug} asChild _hover={{ borderColor: colors.accent, color: colors.accent }} transition="all 0.2s">
                        <Link href={`/${svc.slug}/${city!.slug}`}>
                          <Box bg={colors.surface} borderWidth="1px" borderColor={colors.border} borderRadius="4px" px={3} py="6px">
                            <Text fontSize="12px" color={colors.textSecondary} style={{ fontFamily: 'var(--font-body)' }}>{city!.name}</Text>
                          </Box>
                        </Link>
                      </ChakraLink>
                    ))}
                  </Flex>
                </Box>
              );
            })}
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION 5: TESTIMONIALS
        ═══════════════════════════════════════════════════ */}
        <Box id="testimonials" bg={colors.bg} py="120px">
          <Container maxW="7xl">
            <AnimatedSection>
              <Text
                fontSize="11px"
                color={colors.accent}
                letterSpacing="0.2em"
                mb={4}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                WHAT THEY SAY
              </Text>
              <Text
                as="h2"
                fontSize={{ base: '36px', md: '64px', lg: '80px' }}
                color={colors.textPrimary}
                lineHeight="1"
                mb={2}
                style={{ fontFamily: 'var(--font-display)' }}
              >
                Real Reviews
              </Text>
              <Box h="2px" w="60px" bg={colors.accent} mb="60px" />
            </AnimatedSection>

            <Box mb={{ base: 8, md: 10 }}>
              <TrustpilotReviewCollector />
            </Box>

            <Box
              overflowX="auto"
              mx={{ base: -4, md: 0 }}
              px={{ base: 4, md: 0 }}
              css={{
                '&::-webkit-scrollbar': { display: 'none' },
                scrollbarWidth: 'none',
              }}
            >
              <Flex gap={6} pb={4}>
                {testimonials.map((t, i) => (
                  <Box
                    key={i}
                    className="testimonial-card"
                    minW={{ base: '300px', md: '360px' }}
                    bg={colors.surface}
                    borderWidth="1px"
                    borderColor={colors.border}
                    borderTopWidth="3px"
                    borderTopColor={colors.accent}
                    p="32px"
                    position="relative"
                    flexShrink={0}
                  >
                    {/* Large decorative quote */}
                    <Text
                      position="absolute"
                      top="16px"
                      left="24px"
                      fontSize="120px"
                      color={colors.card}
                      lineHeight="1"
                      userSelect="none"
                      style={{ fontFamily: 'var(--font-display)' }}
                    >
                      &ldquo;
                    </Text>
                    <Box position="relative" zIndex={1}>
                      <Text
                        fontSize="15px"
                        color={colors.textPrimary}
                        lineHeight="1.6"
                        mb="24px"
                        mt="40px"
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        {t.content}
                      </Text>
                      <Text
                        fontSize="13px"
                        color={colors.textSecondary}
                        mb={1}
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        {t.author}
                      </Text>
                      <Text
                        fontSize="13px"
                        color={colors.accent}
                        style={{ fontFamily: 'var(--font-body)' }}
                      >
                        {t.rating}
                      </Text>
                    </Box>
                  </Box>
                ))}
              </Flex>
            </Box>

            <Text
              textAlign="center"
              fontSize="13px"
              color={colors.textSecondary}
              mt={10}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              4.8 stars based on 97 Google reviews
            </Text>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: ABOUT US
        ═══════════════════════════════════════════════════ */}
        <Box id="about" bg={colors.bg} py={{ base: '60px', md: '80px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="1200px">
          <AnimatedSection>
            <Grid templateColumns={{ base: '1fr', md: '2fr 3fr' }} gap={{ base: 10, md: 16 }}>
              <Flex direction="column" gap={5} align="flex-start">
                <Text fontSize="11px" color={colors.accent} letterSpacing="0.15em" style={{ fontFamily: 'var(--font-body)' }}>ABOUT US</Text>
                <Text as="h2" fontSize={{ base: '40px', md: '56px' }} color={colors.textPrimary} lineHeight="1" style={{ fontFamily: 'var(--font-display)' }}>
                  DUKE STREET TYRES.
                </Text>
                <Text fontSize="15px" color={colors.textSecondary} lineHeight="1.7" style={{ fontFamily: 'var(--font-body)' }}>
                  Based in Glasgow&apos;s East End, Duke Street Tyres has been providing mobile tyre fitting in Glasgow since 2014. Whether you need tyres near me, emergency tyre repair, or a scheduled mobile tyre fitter, our service brings the expertise of a full tyre shop to your exact location.
                </Text>
                <Text fontSize="15px" color={colors.textSecondary} lineHeight="1.7" style={{ fontFamily: 'var(--font-body)' }}>
                  We are a real local tyre shop in Glasgow with a physical workshop you can visit. Every job is carried out by our own trained mobile tyre fitters &mdash; not contractors.
                </Text>
                <Box bg={colors.surface} borderWidth="1px" borderColor={colors.border} borderRadius="8px" p={4} mt={2}>
                  <Text fontSize="14px" color={colors.textPrimary} style={{ fontFamily: 'var(--font-body)' }}>3, 10 Gateside St, Glasgow G31 1PD</Text>
                  <Text fontSize="12px" color={colors.textSecondary} mt="4px" style={{ fontFamily: 'var(--font-body)' }}>Callouts 24/7 in Glasgow &amp; the Central Belt · Workshop open 8am to midnight</Text>
                </Box>
              </Flex>
              <Flex direction="column" gap={3}>
                {[
                  { title: 'Established 2014', sub: 'Over a decade serving Scotland' },
                  { title: 'Glasgow Based, Scotland Wide', sub: 'Workshop in Parkhead, coverage across Scotland' },
                  { title: 'Fully Insured and Licensed', sub: '£2 million public liability insurance' },
                ].map((card) => (
                  <Box
                    key={card.title}
                    bg={colors.card}
                    borderLeftWidth="3px"
                    borderColor={colors.accent}
                    borderRadius="0 8px 8px 0"
                    p={5}
                  >
                    <Text fontSize="15px" fontWeight="600" color={colors.textPrimary} style={{ fontFamily: 'var(--font-body)' }}>{card.title}</Text>
                    <Text fontSize="13px" color={colors.textSecondary} mt="4px" style={{ fontFamily: 'var(--font-body)' }}>{card.sub}</Text>
                  </Box>
                ))}
              </Flex>
            </Grid>
          </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: CONTACT
        ═══════════════════════════════════════════════════ */}
        <ContactSection />

        {/* ═══════════════════════════════════════════════════
            SECTION: AI-OPTIMIZED CONTENT
        ═══════════════════════════════════════════════════ */}
        <Box bg={colors.bg} py={{ base: '60px', md: '100px' }} px={{ base: 4, md: 8 }}>
          <Container maxW="4xl">
            <AIOptimizedSection
              question="What is Mobile Tyre Fitting and How Does It Work?"
              directAnswer={`Mobile tyre fitting is when a certified technician comes to your location — home, work, or roadside — with all equipment needed to fit new tyres or repair punctures. Tyre Rescue covers all of Scotland: a fitter usually reaches you within ${RESPONSE_TIMES.glasgow.label} around Glasgow and ${RESPONSE_TIMES.central.label} in the Central Belt, with the Highlands and Islands served by advance booking. Confirm availability and your exact ETA when you call. Fitting is completed on-site in 30–45 minutes and you pay only when the job is done.`}
              entityType="process"
              detailedAnswer={
                <Flex direction="column" gap="30px">
                  <Box>
                    <Text as="h3" fontSize={{ base: '20px', md: '24px' }} fontWeight="700" color={colors.textPrimary} mb="16px" style={{ fontFamily: 'var(--font-body)' }}>
                      The 4-Step Mobile Tyre Fitting Process
                    </Text>
                    <SimpleGrid columns={{ base: 1, md: 2 }} gap="16px">
                      {[
                        { step: '1. Book Online or Call', text: 'Book in under 3 minutes via our website or call 0333 015 2519. Select your tyre size, location, and preferred time — or request an emergency callout.' },
                        { step: '2. Fitter Dispatched', text: 'A certified mobile fitter is assigned with the correct tyres already in stock. You receive live tracking and ETA via email.' },
                        { step: '3. Professional Fitting On-Site', text: 'The fitter arrives with professional equipment: hydraulic jack, torque wrench, balancing machine. Fitting takes 30–45 minutes per tyre.' },
                        { step: '4. Payment & Warranty', text: 'Pay by card when the job is complete. All tyres come with manufacturer warranty and our satisfaction guarantee.' },
                      ].map((item) => (
                        <Box key={item.step} bg={colors.surface} p="24px" borderRadius="8px" border="1px solid" borderColor={colors.border}>
                          <Text fontWeight="700" fontSize="16px" mb="10px" color={colors.accent} style={{ fontFamily: 'var(--font-body)' }}>{item.step}</Text>
                          <Text fontSize="15px" color={colors.textSecondary} lineHeight="1.7" style={{ fontFamily: 'var(--font-body)' }}>{item.text}</Text>
                        </Box>
                      ))}
                    </SimpleGrid>
                  </Box>
                  <Box>
                    <Text as="h3" fontSize={{ base: '20px', md: '24px' }} fontWeight="700" color={colors.textPrimary} mb="16px" style={{ fontFamily: 'var(--font-body)' }}>
                      What&apos;s Included in Mobile Tyre Fitting
                    </Text>
                    <Flex direction="column" gap="10px" pl="20px">
                      {[
                        'Professional tyre removal and fitting',
                        'Wheel balancing (essential for smooth driving)',
                        'Valve replacement (new rubber valve with each tyre)',
                        'Torque setting to manufacturer specifications',
                        'Safety check and tyre pressure adjustment',
                        'Old tyre disposal (environmentally compliant)',
                      ].map((item) => (
                        <Text key={item} fontSize="15px" color={colors.textSecondary} lineHeight="1.7" style={{ fontFamily: 'var(--font-body)' }}>
                          • {item}
                        </Text>
                      ))}
                    </Flex>
                  </Box>
                </Flex>
              }
              relatedQuestions={[
                'How much does mobile tyre fitting cost in Glasgow?',
                'Can you fit tyres at night or on weekends?',
                'Do mobile fitters have all tyre sizes in stock?',
                'Is mobile tyre fitting more expensive than a garage?',
              ]}
            />

            <AIOptimizedSection
              question="How Much Does Mobile Tyre Fitting Cost?"
              directAnswer={`Mobile tyre fitting in Glasgow costs the price of the tyre plus the job. The job, fitting and travel to you, starts at ${gbp(PUBLIC_PRICES.mobileJobFrom)} for one tyre: fitting is ${gbp(PUBLIC_PRICES.fittingPerTyre)} per tyre and travel starts at ${gbp(PUBLIC_PRICES.travelFrom)} and rises with distance. Fitting at our Glasgow shop is ${gbp(PUBLIC_PRICES.fittingPerTyre)} per tyre with no travel charge. An emergency callout starts at ${gbp(PUBLIC_PRICES.emergencyJobFrom)} plus the tyre. You see the tyre price and the total online before you enter your details or pay.`}
              entityType="pricing"
              detailedAnswer={
                <Flex direction="column" gap="30px">
                  <Box overflowX="auto">
                    <Text as="h3" fontSize={{ base: '20px', md: '24px' }} fontWeight="700" color={colors.textPrimary} mb="16px" style={{ fontFamily: 'var(--font-body)' }}>
                      What the Job Costs, Before the Tyre
                    </Text>
                    <Box as="table" width="100%" css={{ borderCollapse: 'collapse' }}>
                      <Box as="thead">
                        <Box as="tr">
                          {['Where', 'Fitting', 'Travel', 'One tyre, from'].map((h) => (
                            <Box key={h} as="th" bg={colors.surface} color={colors.textPrimary} fontWeight="600" fontSize="13px" textTransform="uppercase" letterSpacing="0.05em" p="12px" borderBottom="1px solid" borderColor={colors.border} textAlign="left">
                              {h}
                            </Box>
                          ))}
                        </Box>
                      </Box>
                      <Box as="tbody">
                        {[
                          ['At our Glasgow shop', `${gbp(PUBLIC_PRICES.fittingPerTyre)} per tyre`, 'None', gbp(PUBLIC_PRICES.fittingPerTyre)],
                          ['At your address, booked ahead', `${gbp(PUBLIC_PRICES.fittingPerTyre)} per tyre`, `From ${gbp(PUBLIC_PRICES.travelFrom)}`, gbp(PUBLIC_PRICES.mobileJobFrom)],
                          ['Emergency callout', `${gbp(PUBLIC_PRICES.emergencyFittingPerTyre)} per tyre`, `From ${gbp(PUBLIC_PRICES.emergencyTravelFrom)}`, `${gbp(PUBLIC_PRICES.emergencyJobFrom)}, with the ${gbp(PUBLIC_PRICES.emergencyPriorityFee)} priority fee`],
                        ].map((row) => (
                          <Box as="tr" key={row[0]}>
                            {row.map((cell, ci) => (
                              <Box key={ci} as="td" color={colors.textSecondary} fontSize="14px" p="12px" borderBottom="1px solid" borderColor={colors.border}>
                                {cell}
                              </Box>
                            ))}
                          </Box>
                        ))}
                      </Box>
                    </Box>
                  </Box>
                  <Box>
                    <Text as="h3" fontSize={{ base: '20px', md: '24px' }} fontWeight="700" color={colors.textPrimary} mb="16px" style={{ fontFamily: 'var(--font-body)' }}>
                      What Affects the Price?
                    </Text>
                    <Flex direction="column" gap="10px" pl="20px">
                      {[
                        'Tyre size — larger wheels (17"+) cost more',
                        'Brand — Michelin/Continental cost more than budget alternatives',
                        `Distance — travel to you starts at ${gbp(PUBLIC_PRICES.travelFrom)} and rises with each mile; fitting at our shop has no travel charge`,
                        `Emergency vs scheduled — an emergency callout adds a ${gbp(PUBLIC_PRICES.emergencyPriorityFee)} priority fee, and fitting and travel cost more`,
                        'Day, weather and traffic — weekends, bank holidays, rain or snow and slow traffic add to a visit',
                        'Number of tyres — fitting 4 tyres is cheaper per-unit than fitting 1',
                        'Run-flat tyres — typically 20–30% more than standard tyres',
                      ].map((item) => (
                        <Text key={item} fontSize="15px" color={colors.textSecondary} lineHeight="1.7" style={{ fontFamily: 'var(--font-body)' }}>
                          • {item}
                        </Text>
                      ))}
                    </Flex>
                  </Box>
                </Flex>
              }
              relatedQuestions={[
                'Do you offer free quotes before fitting?',
                'Are there any hidden charges?',
                'Is it cheaper to go to a garage instead?',
                'Do you offer payment plans?',
              ]}
            />
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: FAQ
        ═══════════════════════════════════════════════════ */}
        <Box id="faq" bg={colors.surface} py="120px">
          <Container maxW="4xl">
            <AnimatedSection>
              <Text
                fontSize="11px"
                color={colors.accent}
                letterSpacing="0.2em"
                mb={4}
                style={{ fontFamily: 'var(--font-body)' }}
              >
                COMMON QUESTIONS
              </Text>
              <Text
                as="h2"
                fontSize={{ base: '36px', md: '64px', lg: '80px' }}
                color={colors.textPrimary}
                lineHeight="1"
                mb="60px"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                FAQ
              </Text>
            </AnimatedSection>

            <AnimatedSection delay={0.2}>
              {homepageFAQItems.map((faq, index) => (
                <FAQItem key={faq.id} index={index} question={faq.question} answer={faq.answer} />
              ))}
            </AnimatedSection>
          </Container>
        </Box>

        {/* ═══════════════════════════════════════════════════
            SECTION: CTA
        ═══════════════════════════════════════════════════ */}
        <AnimatedSection>
        <Box bg={colors.accent} py="80px">
          <Container maxW="4xl" textAlign="center">
            <Text
              color={colors.bg}
              lineHeight="0.9"
              mb={6}
              style={{
                fontFamily: 'var(--font-display)',
                fontSize: 'clamp(48px, 8vw, 100px)',
              }}
            >
              STRANDED?
              <br />
              CALL NOW.
            </Text>
            <ChakraLink
              href={`tel:${PHONE_NUMBER.replace(/\s/g, '')}`}
              onClick={() => trackCallClick('home_bottom_cta_phone')}
              display="inline-block"
              color={colors.bg}
              mb={4}
              _hover={{ opacity: 0.7 }}
              transition="opacity 0.2s"
              fontSize={{ base: '32px', md: '56px' }}
              style={{
                fontFamily: 'var(--font-display)',
              }}
            >
              {PHONE_NUMBER}
            </ChakraLink>
            <Text
              fontSize="16px"
              color="rgba(0,0,0,0.6)"
              mb={8}
              style={{ fontFamily: 'var(--font-body)' }}
            >
              Or book online in under 3 minutes
            </Text>
            <Flex direction={{ base: 'column', sm: 'row' }} gap={4} justify="center">
              <ChakraLink
                href={`tel:${PHONE_NUMBER.replace(/\s/g, '')}`}
                onClick={() => trackCallClick('home_bottom_cta_button')}
                px={8}
                py={4}
                bg={colors.bg}
                color={colors.accent}
                fontSize="20px"
                letterSpacing="0.05em"
                borderRadius="4px"
                transition="all 0.2s"
                _hover={{ opacity: 0.9 }}
                _active={{ transform: 'scale(0.98)' }}
                textAlign="center"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                CALL {PHONE_NUMBER}
              </ChakraLink>
              <ChakraLink
                asChild
                px={8}
                py={4}
                bg="transparent"
                color={colors.bg}
                fontSize="20px"
                letterSpacing="0.05em"
                borderRadius="4px"
                borderWidth="2px"
                borderColor={colors.bg}
                transition="all 0.2s"
                _hover={{ bg: 'rgba(10,10,10,0.1)' }}
                _active={{ transform: 'scale(0.98)' }}
                textAlign="center"
                style={{ fontFamily: 'var(--font-display)' }}
              >
                <Link href="/book">BOOK ONLINE</Link>
              </ChakraLink>
            </Flex>
          </Container>
        </Box>
        </AnimatedSection>
      </Box>

      <Footer />
    </Box>
  );
}
