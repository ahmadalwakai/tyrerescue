'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Box,
  VStack,
  HStack,
  Text,
  Input,
  Button,
  Checkbox,
  Fieldset,
  Field,
  Spinner,
} from '@chakra-ui/react';
import { useSession } from 'next-auth/react';
import { SLOT_TAKEN_NOTICE, WizardState, WizardStep } from './types';
import { BookingHelpLine } from './BookingHelpLine';
import { colorTokens as c, inputProps, outlineButtonProps } from '@/lib/design-tokens';
import { API } from '@/lib/api-endpoints';
import { EMAIL_REGEX, PHONE_DISPLAY_REGEX } from '@/lib/utils';
import { getAdUserDataConsent, getStoredUtm } from '@/lib/hooks/useUtmCapture';
import { trackBookingStepError } from '@/lib/analytics/gtag';
import { formatPrice } from '@/lib/pricing-engine';

interface StepCustomerDetailsProps {
  state: WizardState;
  sourceApp?: string;
  updateState: (updates: Partial<WizardState>) => void;
  goToNext: () => void;
  goToPrev: () => void;
  goToStep?: (step: WizardStep) => void;
}

/** "205/55R16" from the wizard's size fields ("195/75R16C" for a van size), or undefined when incomplete. */
function formatTyreSize(size: WizardState['tyreSize']): string | undefined {
  const width = size.width.trim();
  const aspect = size.aspect.trim();
  const rim = size.rim.trim();
  if (!width || !aspect || !rim) return undefined;
  return `${width}/${aspect}R${rim}${size.commercial === true ? 'C' : ''}`.slice(0, 20);
}

export function StepCustomerDetails({
  state,
  sourceApp,
  updateState,
  goToNext,
  goToPrev,
  goToStep,
}: StepCustomerDetailsProps) {
  const { data: session } = useSession();
  const router = useRouter();
  
  const [name, setName] = useState(state.customerName || '');
  const [email, setEmail] = useState(state.customerEmail || '');
  const [phone, setPhone] = useState(state.customerPhone || '');
  const [createAccount, setCreateAccount] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [domainSuggestions, setDomainSuggestions] = useState<string[]>([]);

  const COMMON_DOMAINS = [
    'gmail.com', 'yahoo.co.uk', 'hotmail.com', 'hotmail.co.uk',
    'outlook.com', 'icloud.com', 'aol.com', 'live.co.uk',
    'btinternet.com', 'sky.com', 'virginmedia.com',
  ];
  const sessionName = session?.user?.name;
  const sessionEmail = session?.user?.email;

  // Pre-fill from session if logged in
  useEffect(() => {
    if (sessionName) setName((current) => current || sessionName);
    if (sessionEmail) setEmail((current) => current || sessionEmail);
  }, [sessionEmail, sessionName]);

  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};

    if (!name.trim()) {
      newErrors.name = 'Name is required';
    }

    if (!email.trim()) {
      newErrors.email = 'Email is required';
    } else if (!EMAIL_REGEX.test(email)) {
      newErrors.email = 'Please enter a valid email';
    }

    if (!phone.trim()) {
      newErrors.phone = 'Phone number is required';
    } else if (!PHONE_DISPLAY_REGEX.test(phone.replace(/\s/g, ''))) {
      newErrors.phone = 'Please enter a valid phone number';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleContinue = async () => {
    if (!validateForm()) return;

    setIsSubmitting(true);
    setSubmitError(null);

    // Update local state first
    const customerDetails = {
      customerName: name.trim(),
      customerEmail: email.trim(),
      customerPhone: phone.trim(),
      createAccount,
    };
    updateState(customerDetails);

    try {
      // Create the booking
      const utm = getStoredUtm();
      const res = await fetch(API.BOOKINGS_CREATE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quoteId: state.quoteId,
          customerName: customerDetails.customerName,
          customerEmail: customerDetails.customerEmail,
          customerPhone: customerDetails.customerPhone,
          vehicleReg: state.vehicleReg || undefined,
          vehicleMake: state.vehicleMake?.trim().slice(0, 100) || undefined,
          vehicleModel: state.vehicleModel?.trim().slice(0, 100) || undefined,
          tyreSizeDisplay: formatTyreSize(state.tyreSize),
          tyrePhotoUrl: state.tyrePhotoUrl || undefined,
          lockingNutStatus: state.lockingNutStatus || undefined,
          // Delivery-only or delivery-and-fitting for a special-order tyre.
          // It was chosen in the wizard but never sent, so staff never saw it.
          fulfillmentOption: state.fulfillmentOption ?? undefined,
          notes: undefined,
          ...(utm || {}),
          adUserDataConsent: getAdUserDataConsent(),
          // Persist brand attribution with the booking; return-page params cannot confirm it.
          sourceApp,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        trackBookingStepError('customer-details', String(data?.code ?? res.status), state.bookingType);
        if (data?.code === 'BOOKING_ALREADY_PAID' && typeof data.refNumber === 'string') {
          // The earlier checkout for this quote was paid after all.
          router.push(`/success/${encodeURIComponent(data.refNumber)}`);
          return;
        }
        if (data?.code === 'PAYMENT_REQUIRES_CHECK' && state.refNumber) {
          // A payment for this booking is being confirmed; show its status
          // page, which updates by itself, instead of a bare error.
          router.push(`/success/${encodeURIComponent(state.refNumber)}`);
          return;
        }
        if (data?.code === 'QUOTE_EXPIRED') {
          // Fetch a fresh price instead of leaving the customer at an error.
          updateState({
            quoteId: null,
            breakdown: null,
            quoteExpiresAt: null,
            bookingId: null,
            refNumber: null,
            stripeClientSecret: null,
            quoteNotice: 'Your quote expired, so we have refreshed the price. Please check it and continue.',
          });
          goToStep?.('pricing');
          return;
        }
        if (data?.code === 'SLOT_UNAVAILABLE') {
          updateState({
            scheduledDate: null,
            scheduledTime: null,
            quoteId: null,
            breakdown: null,
            quoteExpiresAt: null,
            scheduleNotice: SLOT_TAKEN_NOTICE,
          });
          goToStep?.('schedule');
          return;
        }
        throw new Error(data.message || data.error || 'Failed to create booking');
      }

      // Update state with booking details and Stripe client secret
      updateState({
        bookingId: data.bookingId,
        refNumber: data.refNumber,
        stripeClientSecret: data.stripeClientSecret,
      });

      goToNext();
    } catch (error) {
      setSubmitError(
        error instanceof Error ? error.message : 'Failed to create booking'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const isLoggedIn = !!session?.user;
  return (
    <VStack gap={6} align="stretch">
      <Box>
        <Text fontSize="2xl" fontWeight="700" mb={2} color={c.text}>
          Your details
        </Text>
        <Text color={c.muted}>
          We&apos;ll use this to contact you about your booking.
        </Text>
      </Box>

      {/* Compact order summary */}
      {state.breakdown && (
        <Box p={4} bg={c.surface} borderRadius="md" borderWidth="1px" borderColor={c.border}>
          <HStack justify="space-between">
            <Text fontWeight="600" color={c.text}>
              Total
            </Text>
            <Text fontWeight="700" color={c.accent}>{formatPrice(state.breakdown.total)}</Text>
          </HStack>
        </Box>
      )}

      {isLoggedIn && (
        <Box p={3} bg="rgba(34,197,94,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(34,197,94,0.3)">
          <Text color="green.400" fontSize="sm">
            Logged in as {session.user.email}
          </Text>
        </Box>
      )}

      <Fieldset.Root disabled={isSubmitting}>
        <Fieldset.Content>
          {/* Name */}
          <Field.Root invalid={!!errors.name}>
            <Field.Label fontWeight="500">
              Full name
              <Text as="span" color="red.500" ml={1}>*</Text>
            </Field.Label>
            <Box>
            <Input {...inputProps}
              placeholder="John Smith"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="name"
              size="lg"
            />
            </Box>
            {errors.name && (
              <Field.ErrorText>{errors.name}</Field.ErrorText>
            )}
          </Field.Root>

          {/* Email */}
          <Field.Root invalid={!!errors.email}>
            <Field.Label fontWeight="500">
              Email address
              <Text as="span" color="red.500" ml={1}>*</Text>
            </Field.Label>
            <Box position="relative">
            <Input {...inputProps}
              type="email"
              placeholder="john@example.com"
              value={email}
              onChange={(e) => {
                const val = e.target.value;
                setEmail(val);
                const atIndex = val.indexOf('@');
                if (atIndex > 0) {
                  const partial = val.slice(atIndex + 1).toLowerCase();
                  if (partial && !partial.includes('.') || (partial.includes('.') && !COMMON_DOMAINS.includes(partial))) {
                    setDomainSuggestions(
                      COMMON_DOMAINS.filter(d => d.startsWith(partial)).slice(0, 4)
                    );
                  } else {
                    setDomainSuggestions([]);
                  }
                } else {
                  setDomainSuggestions([]);
                }
              }}
              onBlur={() => setTimeout(() => setDomainSuggestions([]), 150)}
              autoComplete="email"
              size="lg"
            />
            {domainSuggestions.length > 0 && (
              <Box
                position="absolute"
                top="100%"
                left={0}
                right={0}
                mt={1}
                bg={c.surface}
                border={`1px solid ${c.border}`}
                borderRadius="8px"
                overflow="hidden"
                zIndex={10}
                boxShadow="lg"
              >
                {domainSuggestions.map((domain) => {
                  const localPart = email.split('@')[0];
                  const suggestion = `${localPart}@${domain}`;
                  return (
                    <Box
                      key={domain}
                      px={3}
                      py={2}
                      cursor="pointer"
                      fontSize="14px"
                      color={c.text}
                      _hover={{ bg: c.border }}
                      onClick={() => {
                        setEmail(suggestion);
                        setDomainSuggestions([]);
                      }}
                      style={{ fontFamily: 'var(--font-body)' }}
                    >
                      {localPart}@<Text as="span" color={c.accent} fontWeight="600">{domain}</Text>
                    </Box>
                  );
                })}
              </Box>
            )}
            </Box>
            {errors.email && (
              <Field.ErrorText>{errors.email}</Field.ErrorText>
            )}
            <Field.HelperText>
              We&apos;ll send booking confirmation here
            </Field.HelperText>
          </Field.Root>

          {/* Phone */}
          <Field.Root invalid={!!errors.phone}>
            <Field.Label fontWeight="500">
              Phone number
              <Text as="span" color="red.500" ml={1}>*</Text>
            </Field.Label>
            <Box>
            <Input {...inputProps}
              type="tel"
              placeholder="07123 456789"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              autoComplete="tel"
              size="lg"
            />
            </Box>
            {errors.phone && (
              <Field.ErrorText>{errors.phone}</Field.ErrorText>
            )}
            <Field.HelperText>
              The driver will call this number when arriving
            </Field.HelperText>
          </Field.Root>

          {/* Create Account Checkbox */}
          {!isLoggedIn && (
            <Box pt={2}>
              <Checkbox.Root
                checked={createAccount}
                onCheckedChange={(e) => setCreateAccount(!!e.checked)}
                colorPalette="red"
              >
                <Checkbox.HiddenInput />
                <Checkbox.Control
                  borderColor={c.input.border}
                  bg="transparent"
                />
                <Checkbox.Label color={c.text}>
                  <VStack align="start" gap={0}>
                    <Text fontWeight="500">Create an account</Text>
                    <Text fontSize="sm" color={c.muted}>
                      Track your bookings and get faster checkout next time
                    </Text>
                  </VStack>
                </Checkbox.Label>
              </Checkbox.Root>
            </Box>
          )}
        </Fieldset.Content>
      </Fieldset.Root>

      {/* Terms Notice */}
      <Box fontSize="sm" color={c.muted} pt={2}>
        By continuing, you agree to our{' '}
        <Link href="/terms-of-service" style={{ textDecoration: 'underline' }}>
          Terms of Service
        </Link>{' '}
        and{' '}
        <Link href="/privacy-policy" style={{ textDecoration: 'underline' }}>
          Privacy Policy
        </Link>
        .
      </Box>

      {/* Submit Error */}
      {submitError && (
        <Box p={4} bg="rgba(239,68,68,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(239,68,68,0.3)">
          <Text color="red.400">{submitError}</Text>
          <Box mt={2}>
            <BookingHelpLine step="customer_details" />
          </Box>
        </Box>
      )}

      {/* Navigation */}
      <HStack gap={4} pt={4}>
        <Button {...outlineButtonProps} onClick={goToPrev} flex="1" disabled={isSubmitting}>
          Back
        </Button>
        <Button
          colorPalette="red"
          onClick={handleContinue}
          flex="1"
          disabled={isSubmitting}
        >
          {isSubmitting ? (
            <HStack gap={2}>
              <Spinner size="sm" />
              <Text>Creating booking...</Text>
            </HStack>
          ) : (
            'Continue to payment'
          )}
        </Button>
      </HStack>
    </VStack>
  );
}
