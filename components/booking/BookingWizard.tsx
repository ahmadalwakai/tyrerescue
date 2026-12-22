'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import {
  Box,
  Container,
  Flex,
  VStack,
  HStack,
  Text,
} from '@chakra-ui/react';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import {
  WizardState,
  WizardStep,
  initialWizardState,
  getStepsForBookingType,
  type StepConfig,
} from './types';
import { StepServiceType } from './StepServiceType';
import { StepLocation } from './StepLocation';
import { StepEligibility } from './StepEligibility';
import { StepTyreDetails } from './StepTyreDetails';
import { StepTyreSelection } from './StepTyreSelection';
import { StepSchedule } from './StepSchedule';
import { StepPricing } from './StepPricing';
import { StepCustomerDetails } from './StepCustomerDetails';
import type { StepPaymentProps } from './StepPayment';
import { BookingHelpLine } from './BookingHelpLine';
import { QuoteLoadingScreen, useQuoteLoader } from './QuoteLoadingScreen';

const noopOnQuoteLoaderReady = () => {};
import { colorTokens as c } from '@/lib/design-tokens';
import { trackBookingStart, trackBookingStepError, trackBookingStepView, trackCallClick } from '@/lib/analytics/gtag';
import { getBrandBySourceApp, type CustomerBrandConfig } from '@/lib/config/site';
import { BOOKING_DRAFT_KEY } from '@/lib/booking/draft-key';

const StepPayment = dynamic<StepPaymentProps>(
  () => import('./StepPayment').then((mod) => mod.StepPayment),
  { ssr: false },
);

// ── Draft persistence ────────────────────────────────────
// localStorage key for durable cross-session persistence.
// Schema is versioned so stale drafts are safely discarded.
export { BOOKING_DRAFT_KEY };
const DRAFT_VERSION = 1;

/** Fields that must NEVER be persisted (secrets, transient IDs) */
const SENSITIVE_KEYS: (keyof WizardState)[] = [
  'stripeClientSecret',
];

const bookingNavLinks = [
  { label: 'Home', href: '/' },
  { label: 'Emergency', href: '/emergency' },
  { label: 'Track', href: '/tracking' },
  { label: 'Tyres', href: '/tyres' },
  { label: 'Contact', href: '/contact' },
];

export interface DraftEnvelope {
  version: number;
  state: WizardState;
  currentStep: WizardStep;
  updatedAt: number; // epoch ms
}

function saveDraft(storageKey: string, state: WizardState, currentStep: WizardStep) {
  try {
    const safe = { ...state };
    for (const key of SENSITIVE_KEYS) {
      (safe as Record<string, unknown>)[key] = null;
    }
    const envelope: DraftEnvelope = {
      version: DRAFT_VERSION,
      state: safe,
      currentStep,
      updatedAt: Date.now(),
    };
    localStorage.setItem(storageKey, JSON.stringify(envelope));
  } catch {
    // Storage full or unavailable — non-fatal
  }
}

export function loadDraft(storageKey: string): DraftEnvelope | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DraftEnvelope;
    if (parsed.version !== DRAFT_VERSION) {
      localStorage.removeItem(storageKey);
      return null;
    }
    // Discard drafts older than 24 hours
    if (Date.now() - parsed.updatedAt > 24 * 60 * 60 * 1000) {
      localStorage.removeItem(storageKey);
      return null;
    }
    return parsed;
  } catch {
    localStorage.removeItem(storageKey);
    return null;
  }
}

export function clearBookingDraft(storageKey = BOOKING_DRAFT_KEY) {
  try { localStorage.removeItem(storageKey); } catch { /* noop */ }
  try { sessionStorage.removeItem('tyrerescue_booking_wizard'); } catch { /* noop */ }
}

// ── Draft resume ─────────────────────────────────────────

/**
 * What the wizard does with a saved draft when it opens.
 * - true: carry on with it (plain /book).
 * - false: ignore it, because the link carries its own details.
 * - 'same-booking-type': carry on with it only if it is the kind of booking
 *   the link asks for. The emergency "Book online" link uses this, so a
 *   customer who comes back keeps what they typed.
 */
export type DraftResumeMode = boolean | 'same-booking-type';

/** A draft saved this recently reopens at the step the customer left. */
export const RESUME_AT_SAVED_STEP_MS = 30 * 60 * 1000;

export interface DraftResumePlan {
  /** State to start from, or null to keep the state the page gave. */
  state: WizardState | null;
  /** Step to open, or null to keep the step the page gave. */
  step: WizardStep | null;
}

const KEEP_PAGE_ENTRY: DraftResumePlan = { state: null, step: null };

// The Stripe client secret is never saved, so a restored payment step has
// nothing to show. Reopen the details step instead: Continue there resumes
// the same booking and payment.
function reopenableStep(step: WizardStep): WizardStep {
  return step === 'payment' ? 'customer-details' : step;
}

/**
 * Decides, as the wizard opens, whether to carry on with a saved draft and at
 * which step. `draft` is what loadDraft returned, so a draft of another
 * version or more than 24 hours old has already become null.
 */
export function planDraftResume({
  mode,
  entryState,
  entryStep,
  draft,
  now,
}: {
  mode: DraftResumeMode;
  /** The state and step the page asked for, from the link's parameters. */
  entryState?: Partial<WizardState>;
  entryStep?: WizardStep;
  draft: DraftEnvelope | null;
  /** Epoch ms. */
  now: number;
}): DraftResumePlan {
  if (!mode || !draft) return KEEP_PAGE_ENTRY;

  if (mode === true) {
    // If the caller passed explicit initialState (e.g. bookingType), those
    // fields take priority over the stale draft so that entry intent is
    // never hijacked by an old session.
    const state = { ...initialWizardState, ...draft.state, ...entryState };

    // Only restore the draft's currentStep when:
    // 1. No explicit initialStep was given by the page, AND
    // 2. The draft's booking intent is compatible with this entry:
    //    - If the page declared a bookingType → draft must match it
    //    - If no bookingType declared (e.g. /book) → draft must NOT be
    //      emergency (prevents stale emergency sessions from hijacking
    //      the scheduled entry).
    const draftTypeMatchesEntry = entryState?.bookingType
      ? draft.state.bookingType === entryState.bookingType
      : draft.state.bookingType !== 'emergency';
    const restoreStep = !entryStep && draft.currentStep && draftTypeMatchesEntry;
    return { state, step: restoreStep ? reopenableStep(draft.currentStep) : null };
  }

  // A link that also carries an address, a registration, a tyre size or a
  // quantity is a new request. The page never sends one here; if it did, it
  // would start afresh as such links always have.
  const wantedType = entryState?.bookingType;
  const linkOnlyChoosesService = Object.keys(entryState ?? {}).every(
    (key) => key === 'bookingType' || key === 'serviceType',
  );
  if (!wantedType || !linkOnlyChoosesService || draft.state?.bookingType !== wantedType) {
    return KEEP_PAGE_ENTRY;
  }

  // The customer's own answers win over the link's defaults (its service type).
  const state: WizardState = { ...initialWizardState, ...entryState, ...draft.state };
  // Going back to the link's step drops the old quote and its tyre: that tyre
  // may have sold since, and an emergency customer has no list to swap it in.
  const atLinkStep: DraftResumePlan = {
    state: { ...state, selectedTyres: [], quoteId: null, breakdown: null, quoteExpiresAt: null },
    step: entryStep ?? null,
  };

  // An older draft keeps its answers but starts again where the link opens,
  // so the availability check and the price are worked out afresh.
  const savedRecently = now - draft.updatedAt <= RESUME_AT_SAVED_STEP_MS;
  if (!savedRecently) return atLinkStep;

  const route = getStepsForBookingType(state.bookingType, state.serviceType).map((step) => step.key);
  const saved = route.indexOf(reopenableStep(draft.currentStep));
  // The link has already answered the steps before its own, and a step that is
  // not on this route (index -1) has no way forward.
  if (saved <= (entryStep ? route.indexOf(entryStep) : -1)) return atLinkStep;
  // Every step after the address needs the customer's position: without it the
  // availability check never starts and no price can be worked out.
  if (saved > route.indexOf('location') && !(state.lat && state.lng)) return atLinkStep;

  return { state, step: route[saved] };
}

// ── Step Indicator ───────────────────────────────────────

interface StepIndicatorProps {
  steps: StepConfig[];
  currentStep: WizardStep;
}

function StepIndicator({ steps, currentStep }: StepIndicatorProps) {
  const currentIndex = steps.findIndex(s => s.key === currentStep);
  const progress = steps.length > 1 ? (currentIndex / (steps.length - 1)) * 100 : 0;

  return (
    <Box
      bg={c.surface}
      borderRadius="md"
      p={{ base: 3, md: 4 }}
      mb={{ base: 4, md: 6 }}
      borderWidth="1px"
      borderColor={c.border}
      role="navigation"
      aria-label="Booking progress"
    >
      {/* Animated progress bar */}
      <Box
        h="2px"
        bg={c.border}
        borderRadius="full"
        mb={4}
        overflow="hidden"
        position="relative"
      >
        <Box
          h="full"
          bg={c.accent}
          borderRadius="full"
          style={{
            width: `${progress}%`,
            transition: 'width 0.5s cubic-bezier(0.16,1,0.3,1)',
          }}
        />
      </Box>

      {/* Phones: one line instead of an 8-step grid that wraps to 3 rows */}
      <Text display={{ base: 'block', md: 'none' }} fontSize="sm" color={c.text}>
        <Text as="span" color={c.muted}>Step {currentIndex + 1} of {steps.length} · </Text>
        <Text as="span" fontWeight="600">{steps[currentIndex]?.name}</Text>
      </Text>

      <HStack gap={0} justify="space-between" wrap="wrap" display={{ base: 'none', md: 'flex' }}>
        {steps.map((step, index) => {
          const isActive = step.key === currentStep;
          const isCompleted = index < currentIndex;

          return (
            <Box
              key={step.key}
              flex="1"
              minW="80px"
              textAlign="center"
              position="relative"
            >
              {/* Step number — always 1-based from resolved flow */}
              <Box
                position="relative"
                zIndex={1}
                w="24px"
                h="24px"
                borderRadius="full"
                bg={isActive ? c.accent : isCompleted ? c.accent : c.border}
                color={c.bg}
                fontSize="xs"
                fontWeight="600"
                display="flex"
                alignItems="center"
                justifyContent="center"
                mx="auto"
                mb={1}
                aria-current={isActive ? 'step' : undefined}
                _motionSafe={isActive ? { animation: 'indicatorPulse 2s ease-in-out infinite' } : undefined}
                style={{
                  transition: 'background 0.3s ease, transform 0.3s ease',
                  transform: isActive ? 'scale(1.15)' : 'scale(1)',
                }}
              >
                {isCompleted ? '\u2713' : step.number}
              </Box>

              {/* Step name */}
              <Text
                fontSize="xs"
                fontWeight={isActive ? '600' : '400'}
                color={isActive ? c.accent : isCompleted ? c.text : c.muted}
                whiteSpace="nowrap"
                style={{ transition: 'color 0.3s ease' }}
              >
                {step.name}
              </Text>
            </Box>
          );
        })}
      </HStack>
    </Box>
  );
}

interface BookingTopBarProps {
  onBack: () => void;
  brand: CustomerBrandConfig;
}

function HeaderIcon({ name }: { name: 'back' | 'menu' | 'close' | 'phone' }) {
  const paths = {
    back: <path d="M15 18L9 12L15 6M10 12H21" />,
    menu: <path d="M4 7H20M4 12H20M4 17H20" />,
    close: <path d="M6 6L18 18M18 6L6 18" />,
    phone: <path d="M8.5 5.5L10.5 9.5L8.6 10.8C9.6 12.9 11.1 14.4 13.2 15.4L14.5 13.5L18.5 15.5V18.5C18.5 19.3 17.8 20 17 20C9.8 20 4 14.2 4 7C4 6.2 4.7 5.5 5.5 5.5H8.5Z" />,
  };

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ width: 18, height: 18, flex: '0 0 auto' }}
    >
      {paths[name]}
    </svg>
  );
}

function BookingTopBar({ onBack, brand }: BookingTopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [menuOpen]);

  return (
    <Box
      as="header"
      position="sticky"
      top={0}
      zIndex={60}
      bg="rgba(9,9,11,0.94)"
      backdropFilter="blur(18px)"
      borderBottomWidth="1px"
      borderColor={c.border}
    >
      <Container maxW="7xl" px={{ base: 3, sm: 4, md: 6 }}>
        <Flex h="68px" align="center" justify="space-between" gap={3}>
          <HStack gap={3} minW={0}>
            <Box
              as="button"
              onClick={onBack}
              aria-label="Go back"
              color={c.text}
              bg={c.surface}
              border={`1px solid ${c.border}`}
              borderRadius="6px"
              h="40px"
              px={3}
              fontSize="14px"
              fontWeight="600"
              cursor="pointer"
              display="inline-flex"
              alignItems="center"
              justifyContent="center"
              gap={2}
              _hover={{ borderColor: c.accent, color: c.accent }}
            >
              <HeaderIcon name="back" />
              <Text as="span">Back</Text>
            </Box>
            <Link href="/" aria-label={`${brand.name} home`} style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}>
              {brand.key === 'tyre_rescue' ? (
                <Image
                  src="/logo.svg"
                  alt={brand.name}
                  width={160}
                  height={42}
                  priority
                  style={{ height: 'clamp(28px, 8vw, 42px)', width: 'auto', objectFit: 'contain' }}
                />
              ) : (
                <Text
                  as="span"
                  color={c.text}
                  fontFamily="var(--font-display), sans-serif"
                  fontSize={{ base: '24px', md: '32px' }}
                  lineHeight={1}
                  letterSpacing={0}
                  whiteSpace="nowrap"
                >
                  {brand.name}
                </Text>
              )}
            </Link>
          </HStack>

          <HStack as="nav" aria-label="Booking navigation" gap={6} display={{ base: 'none', md: 'flex' }}>
            {bookingNavLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                style={{
                  color: link.href === '/book' ? c.accent : c.muted,
                  fontSize: 13,
                  textDecoration: 'none',
                  fontFamily: 'var(--font-body)',
                }}
              >
                {link.label}
              </Link>
            ))}
          </HStack>

          <HStack gap={2}>
            <Box display={{ base: 'none', lg: 'block' }}>
              <a
                href={`tel:${brand.phoneTel}`}
                onClick={() => trackCallClick('booking_topbar_desktop')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  minHeight: 40,
                  padding: '0 14px',
                  borderRadius: 6,
                  background: c.accent,
                  color: c.bg,
                  fontSize: 14,
                  fontWeight: 700,
                  textDecoration: 'none',
                  fontFamily: 'var(--font-body)',
                }}
              >
                <HeaderIcon name="phone" />
                {brand.phoneDisplay}
              </a>
            </Box>
            <Box
              as="button"
              display={{ base: 'inline-flex', md: 'none' }}
              alignItems="center"
              justifyContent="center"
              gap={2}
              h="40px"
              px={3}
              color={c.text}
              bg={c.surface}
              border={`1px solid ${c.border}`}
              borderRadius="6px"
              fontSize="13px"
              fontWeight="700"
              letterSpacing={0}
              cursor="pointer"
              aria-expanded={menuOpen}
              aria-controls="booking-mobile-menu"
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <HeaderIcon name={menuOpen ? 'close' : 'menu'} />
              {menuOpen ? 'Close' : 'Menu'}
            </Box>
          </HStack>
        </Flex>
      </Container>

      {menuOpen && (
        <Box
          id="booking-mobile-menu"
          role="dialog"
          aria-modal="true"
          aria-label="Booking menu"
          display={{ base: 'block', md: 'none' }}
          position="fixed"
          top="68px"
          left={0}
          right={0}
          minH="calc(100vh - 68px)"
          borderTopWidth="1px"
          borderColor={c.border}
          bg="rgba(9,9,11,0.98)"
          backdropFilter="blur(18px)"
        >
          <Container maxW="7xl" px={{ base: 4, sm: 6 }} py={6}>
            <VStack align="stretch" gap={1}>
              {bookingNavLinks.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  onClick={() => setMenuOpen(false)}
                  style={{
                    color: c.text,
                    textDecoration: 'none',
                    padding: '14px 4px',
                    fontSize: 28,
                    fontWeight: 500,
                    letterSpacing: 0,
                    fontFamily: 'var(--font-display)',
                  }}
                >
                  {link.label}
                </Link>
              ))}
              <a
                href={`tel:${brand.phoneTel}`}
                onClick={() => trackCallClick('booking_topbar_mobile')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  minHeight: 48,
                  marginTop: 18,
                  borderRadius: 6,
                  background: c.accent,
                  color: c.bg,
                  fontSize: 16,
                  fontWeight: 800,
                  textDecoration: 'none',
                  fontFamily: 'var(--font-body)',
                }}
              >
                <HeaderIcon name="phone" />
                {brand.phoneDisplay}
              </a>
            </VStack>
          </Container>
        </Box>
      )}
    </Box>
  );
}

// ── Booking Wizard ───────────────────────────────────────

export interface BookingWizardProps {
  initialStep?: WizardStep;
  initialState?: Partial<WizardState>;
  resumeDraft?: DraftResumeMode;
  sourceApp?: string;
  headingLevel?: 1 | 2;
}

export function BookingWizard({
  initialStep,
  initialState,
  resumeDraft = true,
  sourceApp,
  headingLevel = 1,
}: BookingWizardProps) {
  const router = useRouter();
  const brand = getBrandBySourceApp(sourceApp);
  const bookingDraftKey = brand.bookingDraftKey;
  const [state, setState] = useState<WizardState>({ ...initialWizardState, ...initialState });
  const [currentStep, setCurrentStep] = useState<WizardStep>(initialStep || 'service-type');
  const [isHydrated, setIsHydrated] = useState(false);
  // Loader stays up while the pricing step fetches the quote behind it, and
  // closes when the request settles (minimum 1.4s, 8s safety cap).
  const quoteLoader = useQuoteLoader(noopOnQuoteLoaderReady);
  const startQuoteLoader = quoteLoader.start;
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const saveTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stable ref so the hydration effect runs only on mount
  const initialStateRef = useRef(initialState);
  const resumeDraftRef = useRef(resumeDraft);

  // Restore state from localStorage on mount (fall back to sessionStorage for migration)
  useEffect(() => {
    const entry = initialStateRef.current;
    const resumeMode = resumeDraftRef.current;
    const draft = resumeMode ? loadDraft(bookingDraftKey) : null;
    const plan = planDraftResume({
      mode: resumeMode,
      entryState: entry,
      entryStep: initialStep,
      draft,
      now: Date.now(),
    });
    if (plan.state) setState(plan.state);
    if (plan.step) setCurrentStep(plan.step);

    if (!draft && resumeMode === true) {
      // One-time migration: check old sessionStorage key
      try {
        const old = sessionStorage.getItem('tyrerescue_booking_wizard');
        if (old) {
          const parsed = JSON.parse(old);
          if (parsed.state) setState({ ...initialWizardState, ...parsed.state, ...entry });
          if (!initialStep && parsed.currentStep) setCurrentStep(parsed.currentStep);
          sessionStorage.removeItem('tyrerescue_booking_wizard');
        }
      } catch { /* ignore */ }
    }
    setIsHydrated(true);
  }, [initialStep, bookingDraftKey]);

  // Debounced save to localStorage (300ms)
  useEffect(() => {
    if (!isHydrated) return;
    if (saveTimeout.current) clearTimeout(saveTimeout.current);
    saveTimeout.current = setTimeout(() => {
      saveDraft(bookingDraftKey, state, currentStep);
    }, 300);
    return () => { if (saveTimeout.current) clearTimeout(saveTimeout.current); };
  }, [state, currentStep, isHydrated, bookingDraftKey]);

  // Funnel: one view per step reached (including going back), after the
  // draft has been restored so a resumed step is reported, not step 1.
  const lastTrackedStepRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isHydrated) return;
    // Keyed on the step alone: choosing a service on step 1 must not count
    // step 1 again.
    if (lastTrackedStepRef.current === currentStep) return;
    lastTrackedStepRef.current = currentStep;
    const flow = getStepsForBookingType(state.bookingType, state.serviceType);
    const stepNumber = flow.findIndex((step) => step.key === currentStep) + 1;
    trackBookingStepView(currentStep, stepNumber, state.bookingType);
  }, [isHydrated, currentStep, state.bookingType, state.serviceType]);

  // A step that is not part of the current route (a saved draft left on the
  // tyre list of what is now a repair, for example) has no number and no way
  // forward. Put the customer back on the step that leads into the route.
  useEffect(() => {
    if (!isHydrated) return;
    const flow = getStepsForBookingType(state.bookingType, state.serviceType);
    if (flow.some((step) => step.key === currentStep)) return;
    setCurrentStep(currentStep === 'tyre-selection' ? 'tyre-details' : flow[0].key);
  }, [isHydrated, state.bookingType, state.serviceType, currentStep]);

  // Steps call updateState() and goToNext() in the same click. The route
  // through the wizard depends on what was just chosen (a repair skips tyre
  // selection), so navigation reads the choices from this ref, which is
  // current at once, not from the render that has not happened yet. Read from
  // state alone, a first-time "puncture repair" was sent to the tyre list.
  const flowRef = useRef({ bookingType: state.bookingType, serviceType: state.serviceType });
  useEffect(() => {
    flowRef.current = { bookingType: state.bookingType, serviceType: state.serviceType };
  }, [state.bookingType, state.serviceType]);

  const updateState = useCallback((updates: Partial<WizardState>) => {
    if ('bookingType' in updates || 'serviceType' in updates) {
      flowRef.current = {
        bookingType: 'bookingType' in updates ? updates.bookingType ?? null : flowRef.current.bookingType,
        serviceType: 'serviceType' in updates ? updates.serviceType ?? null : flowRef.current.serviceType,
      };
    }
    setState(prev => ({ ...prev, ...updates }));
  }, []);

  const goToStep = useCallback((step: WizardStep) => {
    setCurrentStep(step);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  // The emergency link opens past the service chooser. This takes a customer
  // who is not in a hurry back to it, with their address and answers kept.
  const switchToScheduled = useCallback(() => {
    goToStep('service-type');
  }, [goToStep]);

  const goToNext = useCallback(() => {
    const steps = getStepsForBookingType(flowRef.current.bookingType, flowRef.current.serviceType);
    const currentIndex = steps.findIndex(s => s.key === currentStep);
    if (currentIndex < steps.length - 1) {
      if (currentStep === 'service-type') trackBookingStart();
      const nextStep = steps[currentIndex + 1].key;
      if (nextStep === 'pricing') {
        // Mount the pricing step at once so its quote request starts now.
        startQuoteLoader();
      }
      goToStep(nextStep);
    }
  }, [currentStep, goToStep, startQuoteLoader]);

  const goToPrev = useCallback(() => {
    const steps = getStepsForBookingType(flowRef.current.bookingType, flowRef.current.serviceType);
    const currentIndex = steps.findIndex(s => s.key === currentStep);
    if (currentIndex > 0) {
      goToStep(steps[currentIndex - 1].key);
    }
  }, [state.bookingType, state.serviceType, currentStep, goToStep]);

  const handleTopBarBack = useCallback(() => {
    const steps = getStepsForBookingType(state.bookingType, state.serviceType);
    const currentIndex = steps.findIndex(s => s.key === currentStep);
    if (currentIndex > 0) {
      goToPrev();
      return;
    }

    if (window.history.length > 1) {
      router.back();
      return;
    }

    router.push('/');
  }, [currentStep, goToPrev, router, state.bookingType, state.serviceType]);

  const resetWizard = useCallback(() => {
    setState(initialWizardState);
    setCurrentStep('service-type');
    clearBookingDraft(bookingDraftKey);
    setShowResetConfirm(false);
  }, [bookingDraftKey]);

  const handleStartOverClick = useCallback(() => {
    // If the user has progressed past service-type, confirm first
    if (currentStep !== 'service-type') {
      setShowResetConfirm(true);
    } else {
      resetWizard();
    }
  }, [currentStep, resetWizard]);

  const handlePaymentSuccess = useCallback((refNumber: string) => {
    clearBookingDraft(bookingDraftKey);
    router.push(`/success/${refNumber}`);
  }, [bookingDraftKey, router]);

  const handlePaymentError = useCallback(() => {
    // Stay on payment step to allow retry
    trackBookingStepError('payment', 'PAYMENT_NOT_COMPLETED', state.bookingType);
  }, [state.bookingType]);

  // A quote that is already valid needs no request, so release the loader.
  const quoteLoaderVisible = quoteLoader.showLoader;
  const markQuoteSettled = quoteLoader.apiDone;
  useEffect(() => {
    if (quoteLoaderVisible && state.quoteId && state.breakdown) markQuoteSettled();
  }, [quoteLoaderVisible, state.quoteId, state.breakdown, markQuoteSettled]);

  const steps = getStepsForBookingType(state.bookingType, state.serviceType);
  const onSwitchToScheduled = state.bookingType === 'emergency' ? switchToScheduled : undefined;

  const renderStep = () => {
    switch (currentStep) {
      case 'service-type':
        return (
          <StepServiceType
            headingLevel={headingLevel}
            state={state}
            updateState={updateState}
            goToNext={goToNext}
          />
        );

      case 'location':
        return (
          <StepLocation
            state={state}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
            onSwitchToScheduled={onSwitchToScheduled}
          />
        );

      case 'eligibility':
        return (
          <StepEligibility
            state={state}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
          />
        );

      case 'tyre-details':
        return (
          <StepTyreDetails
            state={state}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
          />
        );

      case 'tyre-selection':
        return (
          <StepTyreSelection
            state={state}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
          />
        );

      case 'schedule':
        return (
          <StepSchedule
            state={state}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
          />
        );

      case 'pricing':
        return (
          <StepPricing
            state={state}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
            goToStep={goToStep}
            onQuoteSettled={quoteLoader.apiDone}
            onSwitchToScheduled={onSwitchToScheduled}
          />
        );

      case 'customer-details':
        return (
          <StepCustomerDetails
            state={state}
            sourceApp={brand.sourceApp}
            updateState={updateState}
            goToNext={goToNext}
            goToPrev={goToPrev}
            goToStep={goToStep}
          />
        );

      case 'payment':
        if (!state.stripeClientSecret || !state.bookingId || !state.refNumber || !state.breakdown) {
          return (
            <Box textAlign="center" py={8}>
              <Text color="red.400">
                Missing payment information. Please go back and try again.
              </Text>
              <Box mt={3}>
                <BookingHelpLine step="payment" />
              </Box>
            </Box>
          );
        }
        return (
          <StepPayment
            clientSecret={state.stripeClientSecret}
            bookingId={state.bookingId}
            refNumber={state.refNumber}
            breakdown={state.breakdown}
            selectedTyres={state.selectedTyres}
            customerEmail={state.customerEmail}
            onSuccess={handlePaymentSuccess}
            onError={handlePaymentError}
          />
        );

      default:
        return null;
    }
  };

  return (
    <ErrorBoundary>
      <BookingTopBar onBack={handleTopBarBack} brand={brand} />

      {currentStep === 'service-type' ? (
        renderStep()
      ) : (
        <Container maxW="container.md" py={{ base: 5, md: 8 }}>
          <VStack gap={6} align="stretch">
            {/* Only show step indicator after service type is selected */}
            {state.bookingType && (
              <StepIndicator steps={steps} currentStep={currentStep} />
            )}

            {/* Current step content */}
            <Box
              key={currentStep}
              bg={c.card}
              borderRadius="lg"
              p={{ base: 4, md: 6 }}
              borderWidth="1px"
              borderColor={c.border}
              aria-live="polite"
              // No entrance animation and no transform here. A fade hides a step
              // that is already on the page, and a transform makes this card the
              // containing block for the cart bar and the special-order dialog
              // (position: fixed), which were then drawn inside the card.
            >
              {renderStep()}
            </Box>

            {/* Reset link with confirmation */}
            {currentStep !== 'payment' && (
              <>
                {showResetConfirm ? (
                  <HStack justify="center" gap={3}>
                    <Text fontSize="sm" color={c.muted}>
                      Discard your progress?
                    </Text>
                    <Text
                      as="button"
                      fontSize="sm"
                      color="red.400"
                      cursor="pointer"
                      fontWeight="600"
                      bg="transparent"
                      border="none"
                      _hover={{ textDecoration: 'underline' }}
                      onClick={resetWizard}
                    >
                      Yes, start over
                    </Text>
                    <Text
                      as="button"
                      fontSize="sm"
                      color={c.accent}
                      cursor="pointer"
                      fontWeight="600"
                      bg="transparent"
                      border="none"
                      _hover={{ textDecoration: 'underline' }}
                      onClick={() => setShowResetConfirm(false)}
                    >
                      Cancel
                    </Text>
                  </HStack>
                ) : (
                  <Text
                    fontSize="sm"
                    color={c.muted}
                    textAlign="center"
                    cursor="pointer"
                    _hover={{ color: c.text }}
                    onClick={handleStartOverClick}
                  >
                    Start over
                  </Text>
                )}
              </>
            )}
          </VStack>
        </Container>
      )}

      <QuoteLoadingScreen
        isVisible={quoteLoader.showLoader}
        onComplete={quoteLoader.handleComplete}
        bookingType={state.bookingType || 'scheduled'}
      />
    </ErrorBoundary>
  );
}
