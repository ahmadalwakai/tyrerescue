'use client';

import { useState } from 'react';
import {
  Box,
  VStack,
  HStack,
  Text,
  Button,
  Spinner,
} from '@chakra-ui/react';
import {
  Elements,
  PaymentElement,
  useStripe,
  useElements,
} from '@stripe/react-stripe-js';
import { loadStripe, type StripeElementsOptions } from '@stripe/stripe-js';
import { formatPrice, PricingBreakdown } from '@/lib/pricing-engine';
import { trackBookingConversion } from '@/lib/analytics/gtag';
import { colorTokens as c } from '@/lib/design-tokens';
import type { SelectedTyre } from './types';
import { BookingHelpLine } from './BookingHelpLine';

// Load Stripe outside of component to avoid recreating on every render
const stripePromise = loadStripe(
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!
);

export interface StepPaymentProps {
  clientSecret: string;
  bookingId: string;
  refNumber: string;
  breakdown: PricingBreakdown;
  selectedTyres?: SelectedTyre[];
  customerEmail?: string;
  onSuccess: (refNumber: string) => void;
  onError: (error: string) => void;
}

function readServerConversion(value: unknown): { transactionId: string; value: number; email?: string; sourceApp?: string } | null {
  if (!value || typeof value !== 'object') return null;
  const conversion = (value as { conversion?: unknown }).conversion;
  if (!conversion || typeof conversion !== 'object') return null;

  const payload = conversion as {
    transactionId?: unknown;
    value?: unknown;
    currency?: unknown;
    email?: unknown;
    sourceApp?: unknown;
  };
  if (typeof payload.transactionId !== 'string' || !payload.transactionId.trim()) return null;
  if (payload.currency !== 'GBP') return null;
  if (typeof payload.value !== 'number' || !Number.isFinite(payload.value) || payload.value <= 0) {
    return null;
  }

  return {
    transactionId: payload.transactionId,
    value: payload.value,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    sourceApp: typeof payload.sourceApp === 'string' ? payload.sourceApp : undefined,
  };
}

/**
 * Inner component that has access to Stripe hooks
 */
function CheckoutForm({
  refNumber,
  breakdown,
  customerEmail,
  onSuccess,
  onError,
}: Omit<StepPaymentProps, 'clientSecret' | 'bookingId' | 'selectedTyres'>) {
  const stripe = useStripe();
  const elements = useElements();
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (!stripe || !elements) {
      return;
    }

    setIsProcessing(true);
    setErrorMessage(null);

    const { error, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: {
        return_url: `${window.location.origin}/success/${refNumber}`,
      },
      redirect: 'if_required',
    });

    if (error) {
      // Payment failed or cancelled by user
      setErrorMessage(error.message || 'Payment failed. Please try again.');
      setIsProcessing(false);
      onError(error.message || 'Payment failed');
    } else if (paymentIntent && paymentIntent.status === 'succeeded') {
      // Payment succeeded without redirect — confirm server-side before navigating
      let serverConversion: ReturnType<typeof readServerConversion> = null;
      try {
        const res = await fetch('/api/bookings/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookingId: refNumber,
            paymentIntentId: paymentIntent.id,
          }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.paymentConfirmed === true) {
          serverConversion = readServerConversion(data);
        }
      } catch {
        // Non-blocking — webhook will handle it if this fails
      }
      if (serverConversion) {
        trackBookingConversion(serverConversion.transactionId, serverConversion.value, serverConversion.email ?? customerEmail, serverConversion.sourceApp);
      }
      onSuccess(refNumber);
    } else if (paymentIntent && paymentIntent.status === 'processing') {
      // Payment still processing (e.g. bank debits) — navigate to success page
      // which will show awaiting-confirmation state
      onSuccess(refNumber);
    } else {
      // Payment not succeeded (cancelled, requires_action, requires_payment_method, etc.)
      const statusMsg = paymentIntent?.status
        ? `Payment not completed (status: ${paymentIntent.status}). Please try again.`
        : 'Payment was not completed. Please try again.';
      setErrorMessage(statusMsg);
      setIsProcessing(false);
      onError(statusMsg);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <VStack gap={6} align="stretch">
        {/* Order Summary */}
        <Box>
          <Text fontWeight="600" fontSize="lg" mb={4}>
            Order Summary
          </Text>
          <Box
            bg={c.surface}
            borderRadius="md"
            p={4}
            borderWidth="1px"
            borderColor={c.border}
          >
            <HStack justify="space-between">
              <Text fontWeight="700" fontSize="lg" color={c.text}>
                Total
              </Text>
              <Text fontWeight="700" fontSize="xl" color={c.accent}>
                {formatPrice(breakdown.total)}
              </Text>
            </HStack>
          </Box>
        </Box>

        {/* Payment Element */}
        <Box>
          <Text fontWeight="600" fontSize="lg" mb={4}>
            Payment Details
          </Text>
          <Box
            bg={c.surface}
            borderRadius="md"
            p={4}
            borderWidth="1px"
            borderColor={c.border}
          >
            <PaymentElement
              options={{
                layout: 'accordion',
                wallets: {
                  applePay: 'auto',
                  googlePay: 'auto',
                },
              }}
            />
          </Box>
        </Box>

        {/* Error Message */}
        {errorMessage && (
          <Box
            bg="rgba(239,68,68,0.1)"
            borderWidth="1px"
            borderColor="rgba(239,68,68,0.3)"
            borderRadius="md"
            p={4}
          >
            <Text color="red.400" fontSize="sm">
              {errorMessage}
            </Text>
            {/* The lead does not say whether money was taken: a failed confirmation can also be a lost connection, where the outcome is unknown. */}
            <Box mt={2}>
              <BookingHelpLine step="payment" lead="Payment not going through?" />
            </Box>
          </Box>
        )}

        {/* Submit Button */}
        <Button
          type="submit"
          size="lg"
          colorPalette="red"
          disabled={!stripe || !elements || isProcessing}
          width="full"
        >
          {isProcessing ? (
            <HStack gap={2}>
              <Spinner size="sm" />
              <Text>Processing payment...</Text>
            </HStack>
          ) : (
            `Pay ${formatPrice(breakdown.total)}`
          )}
        </Button>

        {/* Security Notice */}
        <Text fontSize="xs" color={c.muted} textAlign="center">
          Your payment is secured by Stripe. We never store your card details.
        </Text>
      </VStack>
    </form>
  );
}

/**
 * Step Payment Component
 * 
 * Wraps the checkout form in Stripe Elements provider.
 * Displays order summary alongside the payment form.
 * 
 * Design rules:
 * - No icons, no emojis, no decorative characters
 * - Typography and spacing carry hierarchy
 * - Professional, clean layout
 */
export function StepPayment({
  clientSecret,
  refNumber,
  breakdown,
  customerEmail,
  onSuccess,
  onError,
}: StepPaymentProps) {
  const options: StripeElementsOptions = {
    clientSecret,
    appearance: {
      theme: 'night',
      variables: {
        colorPrimary: c.accent,
        colorBackground: c.surface,
        colorText: c.text,
        colorDanger: '#ef4444',
        fontFamily: 'system-ui, sans-serif',
        spacingUnit: '4px',
        borderRadius: '6px',
      },
    },
  };

  if (!clientSecret) {
    return (
      <Box py={12} textAlign="center">
        <Spinner size="lg" />
        <Text mt={4} color={c.muted}>
          Preparing secure payment...
        </Text>
      </Box>
    );
  }

  return (
    <Elements stripe={stripePromise} options={options}>
      <CheckoutForm
        refNumber={refNumber}
        breakdown={breakdown}
        customerEmail={customerEmail}
        onSuccess={onSuccess}
        onError={onError}
      />
    </Elements>
  );
}
