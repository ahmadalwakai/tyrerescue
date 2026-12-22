'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  Box,
  VStack,
  HStack,
  Text,
  Button,
  Spinner,
  Badge,
} from '@chakra-ui/react';
import {
  WizardState,
  SelectedTyre,
  PricingBreakdown,
  addToCart,
  updateCartQuantity,
  cartItemCount,
  cartTotal,
} from './types';
import { formatPrice } from '@/lib/pricing-engine';
import { CartSummary } from './CartSummary';
import { isVanTyre } from './StepPricing';
import { colorTokens as c, outlineButtonProps } from '@/lib/design-tokens';
import { trackCallClick } from '@/lib/analytics/gtag';
import { anim } from '@/lib/animations';
import { API } from '@/lib/api-endpoints';

interface TyreProduct {
  id: string;
  brand: string;
  pattern: string;
  sizeDisplay: string;
  season: string;
  tier: string;
  speedRating: string | null;
  loadIndex: number | null;
  wetGrip: string | null;
  fuelEfficiency: string | null;
  priceNew: number | null;
  stockNew: number;
  stockOrdered: number | null;
  isLocalStock: boolean | null;
  availableNew: boolean;
  isDirectSale: boolean;
  isOrderOnly: boolean;
  orderType: 'immediate' | 'special_order';
  leadTimeLabel: string | null;
}

interface StepTyreSelectionProps {
  state: WizardState;
  updateState: (updates: Partial<WizardState>) => void;
  goToNext: () => void;
  goToPrev: () => void;
}

export function StepTyreSelection({
  state,
  updateState,
  goToNext,
  goToPrev,
}: StepTyreSelectionProps) {
  const [tyres, setTyres] = useState<TyreProduct[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isQuoting, setIsQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [orderPrompt, setOrderPrompt] = useState<{
    tyre: TyreProduct;
    step: 'confirm' | 'fulfillment';
  } | null>(null);

  const cart = state.selectedTyres;
  const totalItems = cartItemCount(cart);

  const setCart = useCallback(
    (next: SelectedTyre[]) => updateState({ selectedTyres: next }),
    [updateState],
  );

  // Fetch tyres matching the size
  useEffect(() => {
    async function fetchTyres() {
      setIsLoading(true);
      setError(null);

      try {
        const { width, aspect, rim } = state.tyreSize;
        const res = await fetch(
          `${API.TYRES}?width=${width}&aspect=${aspect}&rim=${rim}${state.tyreSize.commercial === true ? '&limit=100' : ''}`
        );
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || 'Failed to load tyres');
        }

        const listed: TyreProduct[] = data.tyres || [];
        // A van (C) size lists van tyres only: a car tyre of the same numbers must not go on a van.
        setTyres(state.tyreSize.commercial === true ? listed.filter((tyre) => isVanTyre(tyre)) : listed);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to load tyres';
        setError(message);
      } finally {
        setIsLoading(false);
      }
    }

    if (state.tyreSize.width && state.tyreSize.aspect && state.tyreSize.rim) {
      fetchTyres();
    }
  }, [state.tyreSize]);

  const handleAddToCart = (tyre: TyreProduct) => {
    if (!tyre.priceNew) return;

    // Non-budget tyres require explicit order confirmation
    if (tyre.isOrderOnly) {
      // Emergency flow blocks non-budget entirely
      if (state.bookingType === 'emergency') {
        setQuoteError(
          'Only budget tyres are available for emergency callout. Please select a budget tyre or switch to a scheduled booking.',
        );
        return;
      }
      setOrderPrompt({ tyre, step: 'confirm' });
      return;
    }

    // Budget tyre — add directly
    const service = state.conditionAssessment === 'repair' ? 'repair' as const : 'fit' as const;
    const inStock = tyre.availableNew && tyre.stockNew >= 1;
    setCart(
      addToCart(cart, {
        tyreId: tyre.id,
        brand: tyre.brand,
        pattern: tyre.pattern,
        sizeDisplay: tyre.sizeDisplay,
        unitPrice: tyre.priceNew,
        service,
        isPreOrder: !inStock,
      }),
    );
    setQuoteError(null);
  };

  const handleConfirmSpecialOrder = (fulfillment: 'delivery' | 'fitting') => {
    if (!orderPrompt) return;
    const tyre = orderPrompt.tyre;
    const service = state.conditionAssessment === 'repair' ? 'repair' as const : 'fit' as const;
    setCart(
      addToCart(cart, {
        tyreId: tyre.id,
        brand: tyre.brand,
        pattern: tyre.pattern,
        sizeDisplay: tyre.sizeDisplay,
        unitPrice: tyre.priceNew!,
        service,
        isPreOrder: true,
        orderConfirmed: true,
      }),
    );
    updateState({ fulfillmentOption: fulfillment });
    setOrderPrompt(null);
    setQuoteError(null);
  };

  const handleRequestQuote = async () => {
    if (cart.length === 0) return;

    // Scheduled bookings must pick a slot before requesting a quote.
    if (state.bookingType === 'scheduled') {
      goToNext();
      return;
    }

    setIsQuoting(true);
    setQuoteError(null);

    try {
      const visitCount = typeof localStorage !== 'undefined' ? localStorage.getItem('tr_visit_count') || '1' : '1';
      const res = await fetch(API.BOOKINGS_QUOTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-visit-count': visitCount },
        body: JSON.stringify({
          lat: state.lat,
          lng: state.lng,
          addressLine: state.address,
          bookingType: state.bookingType,
          serviceType: state.conditionAssessment === 'repair' ? 'repair' : 'fit',
          fittingLocation: state.fittingLocation ?? undefined,
          tyreSelections: cart.map((t) => ({
            tyreId: t.tyreId,
            quantity: t.quantity,
            service: t.service,
            requiresTpms: t.requiresTpms ?? false,
            isPreOrder: t.isPreOrder ?? false,
          })),
          scheduledAt:
            state.scheduledDate && state.scheduledTime
              ? new Date(`${state.scheduledDate}T${state.scheduledTime}`).toISOString()
              : undefined,
          fulfillmentOption: state.fulfillmentOption ?? null,
          replacesQuoteId: state.lastQuoteId ?? undefined,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Failed to get quote');
      }

      updateState({
        quoteId: data.quoteId, lastQuoteId: data.quoteId,
        breakdown: data.breakdown as PricingBreakdown,
        quoteExpiresAt: data.expiresAt,
      });

      goToNext();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to get quote';
      setQuoteError(message);
    } finally {
      setIsQuoting(false);
    }
  };

  // Loading state
  if (isLoading) {
    return (
      <VStack gap={4} py={12}>
        <Spinner size="lg" />
        <Text color={c.muted}>
          Loading available tyres...
        </Text>
      </VStack>
    );
  }

  return (
    <VStack gap={6} align="stretch">
      <Box style={anim.fadeUp('0.5s')}>
        <Text fontSize="2xl" fontWeight="700" mb={2} color={c.text}>
          Choose your tyres
        </Text>
        <Text color={c.muted}>
          Size: {state.tyreSize.width}/{state.tyreSize.aspect}/R{state.tyreSize.rim}{state.tyreSize.commercial === true ? 'C' : ''}
          {' '} &mdash; Select up to 4 tyres
        </Text>
        <Text color={c.muted} fontSize="sm" mt={1}>
          Prices are per tyre. Fitting is added in your quote, before you pay.
        </Text>
      </Box>

      {error && (
        <Box p={4} bg="rgba(239,68,68,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(239,68,68,0.3)">
          <Text color="red.400">{error}</Text>
        </Box>
      )}

      {tyres.length === 0 && !error && (
        <Box p={6} textAlign="center" bg={c.surface} borderRadius="md">
          <Text fontWeight="500" mb={2} color={c.text}>
            No tyres available for this size
          </Text>
          <Text color={c.muted} fontSize="sm" mb={4}>
            We can still help! Call us and we will source the right tyres for you.
          </Text>
          <a href="tel:01312877618" style={{ textDecoration: 'none' }} onClick={() => trackCallClick('booking_step_tyre_selection_no_tyres')}>
            <Button colorPalette="red" size="sm">
              Call 0131 287 7618
            </Button>
          </a>
        </Box>
      )}

      {/* Two-panel: tyre list + cart sidebar on desktop */}
      {tyres.length > 0 && (
        <Box
          display={{ base: 'flex', lg: 'flex' }}
          flexDir={{ base: 'column', lg: 'row' }}
          gap={6}
        >
          {/* Left: Tyre cards */}
          <Box flex="1">
            <VStack gap={4}>
              {tyres.map((tyre, i) => {
                const inStock = tyre.availableNew && tyre.priceNew !== null && tyre.stockNew >= 1;
                // A tyre we hold cannot be ordered in a larger quantity than is
                // on the shelf; the quote would only reject it two steps later.
                const stockCap = inStock && tyre.isLocalStock !== false && !tyre.isOrderOnly
                  ? Math.min(4, tyre.stockNew)
                  : 4;
                const cartItem = cart.find((t) => t.tyreId === tyre.id);
                const isInCart = !!cartItem;
                const seasonColor = tyre.season === 'summer' ? 'red' : tyre.season === 'winter' ? 'blue' : 'gray';
                const tierColor = tyre.tier === 'premium' ? 'red' : tyre.tier === 'budget' ? 'gray' : 'cyan';
                const canAdd = totalItems < 4 && tyre.priceNew !== null;

                return (
                  <Box
                    key={tyre.id}
                    w="full"
                    p={4}
                    borderWidth="2px"
                    borderColor={isInCart ? c.accent : c.border}
                    borderRadius="lg"
                    bg={isInCart ? 'rgba(225,29,46,0.1)' : c.card}
                    transition="all 0.2s"
                    style={anim.stagger('fadeUp', i, '0.4s', 0.1, 0.05)}
                  >
                    <HStack justify="space-between" align="start" flexDir={{ base: 'column', md: 'row' }} gap={3}>
                      <Box>
                        <Text fontWeight="600" fontSize="lg" color={c.text}>
                          {tyre.brand}
                        </Text>
                        <Text color={c.muted} fontSize="sm">{tyre.pattern}</Text>
                        <Text fontFamily="var(--font-display)" fontSize="md" color={c.text} mt={1}>
                          {tyre.sizeDisplay}
                        </Text>
                        {tyre.priceNew !== null && (
                          <Text fontWeight="700" fontSize="lg" color={c.text} mt={1}>
                            {formatPrice(tyre.priceNew)}{' '}
                            <Text as="span" fontSize="xs" fontWeight="400" color={c.muted}>
                              per tyre
                            </Text>
                          </Text>
                        )}
                        <HStack gap={2} mt={2} flexWrap="wrap">
                          <Badge colorPalette={seasonColor} size="sm">{tyre.season}</Badge>
                          <Badge colorPalette={tierColor} size="sm">{tyre.tier}</Badge>
                          {tyre.speedRating && <Text fontSize="xs" color={c.muted}>Speed: {tyre.speedRating}</Text>}
                          {tyre.loadIndex && <Text fontSize="xs" color={c.muted}>Load: {tyre.loadIndex}</Text>}
                          {tyre.wetGrip && <Text fontSize="xs" color={c.muted}>Grip: {tyre.wetGrip}</Text>}
                        </HStack>
                      </Box>

                      <VStack align="end" gap={2} minW="120px">
                        {tyre.isOrderOnly ? (
                          <Badge colorPalette="red" size="sm">
                            Special order {'\u2013'} 2{'\u2013'}3 working days
                          </Badge>
                        ) : inStock && tyre.isLocalStock !== false ? (
                          <Badge colorPalette="green" size="sm">
                            Available for fitting
                          </Badge>
                        ) : tyre.priceNew ? (
                          <Badge colorPalette="gray" size="sm">
                            Out of stock
                          </Badge>
                        ) : (
                          <Badge colorPalette="gray" size="sm">Unavailable</Badge>
                        )}

                        {isInCart ? (
                          <HStack gap={1}>
                            <Box
                              as="button"
                              w="36px"
                              h="36px"
                              display="flex"
                              alignItems="center"
                              justifyContent="center"
                              borderWidth="1px"
                              borderColor={c.border}
                              borderRadius="md"
                              bg={c.card}
                              color={c.text}
                              _hover={{ borderColor: c.accent }}
                              onClick={() =>
                                setCart(updateCartQuantity(cart, tyre.id, cartItem!.quantity - 1))
                              }
                            >
                              -
                            </Box>
                            <Text w="28px" textAlign="center" fontWeight="600" color={c.text} fontSize="sm">
                              {cartItem!.quantity}
                            </Text>
                            <Box
                              as="button"
                              w="36px"
                              h="36px"
                              display="flex"
                              alignItems="center"
                              justifyContent="center"
                              borderWidth="1px"
                              borderColor={c.border}
                              borderRadius="md"
                              bg={c.card}
                              color={c.text}
                              _hover={{ borderColor: c.accent }}
                              aria-label="Add one more"
                              aria-disabled={cartItem!.quantity >= stockCap}
                              opacity={cartItem!.quantity >= stockCap ? 0.4 : 1}
                              onClick={() =>
                                setCart(updateCartQuantity(cart, tyre.id, Math.min(cartItem!.quantity + 1, stockCap)))
                              }
                            >
                              +
                            </Box>
                          </HStack>
                        ) : (
                          <Button
                            size="sm"
                            colorPalette="red"
                            disabled={!canAdd}
                            onClick={() => handleAddToCart(tyre)}
                            minH="36px"
                          >
                            Add to cart
                          </Button>
                        )}
                      </VStack>
                    </HStack>
                  </Box>
                );
              })}
            </VStack>
          </Box>

          {/* Right: Cart sidebar (desktop) */}
          <Box
            display={{ base: 'none', lg: 'block' }}
            w="320px"
            flexShrink={0}
            position="sticky"
            top="100px"
            alignSelf="flex-start"
          >
            <CartSummary cart={cart} onChange={setCart} />
          </Box>
        </Box>
      )}

      {quoteError && (
        <Box p={4} bg="rgba(239,68,68,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(239,68,68,0.3)">
          <Text color="red.400">{quoteError}</Text>
        </Box>
      )}

      {/* Navigation */}
      <HStack gap={4} pt={4}>
        <Button
          {...outlineButtonProps}
          onClick={goToPrev}
          flex="1"
          disabled={isQuoting}
        >
          Back
        </Button>
        <Button
          colorPalette="red"
          onClick={handleRequestQuote}
          disabled={cart.length === 0 || isQuoting}
          flex="1"
        >
          {isQuoting ? (
            <HStack gap={2}>
              <Spinner size="sm" />
              <Text>Getting quote...</Text>
            </HStack>
          ) : (
            state.bookingType === 'scheduled'
              ? `Continue (${totalItems} tyre${totalItems !== 1 ? 's' : ''})`
              : `Get Quote (${totalItems} tyre${totalItems !== 1 ? 's' : ''})`
          )}
        </Button>
      </HStack>

      {/* Mobile sticky cart bar */}
      {cart.length > 0 && (
        <Box
          display={{ base: 'block', lg: 'none' }}
          position="fixed"
          // Sits on top of the fixed Call / WhatsApp bar, like the Continue
          // button on the first step; at bottom 0 it is hidden behind it.
          bottom="calc(env(safe-area-inset-bottom, 0px) + 72px + var(--tr-cookie-h, 0px))"
          left={0}
          right={0}
          zIndex={50}
          bg={c.surface}
          borderTopWidth="1px"
          borderColor={c.border}
          p={3}
          boxShadow="0 -4px 20px rgba(0,0,0,0.4)"
        >
          <HStack justify="space-between">
            <Box>
              <Text fontSize="sm" color={c.muted}>
                {totalItems} tyre{totalItems !== 1 ? 's' : ''} &middot; {formatPrice(cartTotal(cart))}
              </Text>
              <Text fontSize="xs" color={c.muted}>
                before fitting
              </Text>
            </Box>
            <Button
              colorPalette="red"
              size="sm"
              onClick={handleRequestQuote}
              disabled={isQuoting}
              minH="48px"
              px={6}
            >
              {isQuoting ? <Spinner size="sm" /> : (state.bookingType === 'scheduled' ? 'Continue' : 'Get Quote')}
            </Button>
          </HStack>
        </Box>
      )}

      {/* Special order confirmation overlay */}
      {orderPrompt && orderPrompt.step === 'confirm' && (
        <Box
          position="fixed"
          inset="0"
          bg="rgba(0,0,0,0.7)"
          zIndex={100}
          display="flex"
          alignItems="center"
          justifyContent="center"
          p={4}
        >
          <Box
            bg={c.card}
            p={6}
            borderRadius="lg"
            borderWidth="1px"
            borderColor={c.border}
            maxW="440px"
            w="full"
          >
            <VStack gap={4} align="stretch">
              <Text fontSize="lg" fontWeight="700" color={c.text}>
                This tyre is not available for immediate fitting
              </Text>
              <Text fontSize="sm" color={c.muted}>
                <strong style={{ color: c.text }}>
                  {orderPrompt.tyre.brand} {orderPrompt.tyre.pattern}
                </strong>{' '}
                ({orderPrompt.tyre.sizeDisplay}) is a special-order item.
              </Text>
              <Box
                p={3}
                bg={c.surface}
                borderRadius="md"
                borderWidth="1px"
                borderColor={c.border}
              >
                <Text fontSize="sm" fontWeight="600" color={c.accent}>
                  Estimated delivery: 2–3 working days
                </Text>
              </Box>
              <Text fontSize="sm" color={c.muted}>
                Do you want to order it, or choose a budget alternative available now?
              </Text>
              <VStack gap={2}>
                <Button
                  colorPalette="red"
                  w="full"
                  onClick={() => setOrderPrompt({ ...orderPrompt, step: 'fulfillment' })}
                >
                  Order this tyre
                </Button>
                <Button
                  variant="outline"
                  w="full"
                  borderColor={c.border}
                  color={c.text}
                  onClick={() => setOrderPrompt(null)}
                >
                  Choose budget alternative
                </Button>
              </VStack>
            </VStack>
          </Box>
        </Box>
      )}

      {/* Fulfillment choice overlay */}
      {orderPrompt && orderPrompt.step === 'fulfillment' && (
        <Box
          position="fixed"
          inset="0"
          bg="rgba(0,0,0,0.7)"
          zIndex={100}
          display="flex"
          alignItems="center"
          justifyContent="center"
          p={4}
        >
          <Box
            bg={c.card}
            p={6}
            borderRadius="lg"
            borderWidth="1px"
            borderColor={c.border}
            maxW="440px"
            w="full"
          >
            <VStack gap={4} align="stretch">
              <Text fontSize="lg" fontWeight="700" color={c.text}>
                How would you like to receive this tyre?
              </Text>
              <Text fontSize="sm" color={c.muted}>
                {orderPrompt.tyre.brand} {orderPrompt.tyre.pattern} {"\u2013"} 2{"\u2013"}3 working days
              </Text>
              <VStack gap={2}>
                <Button
                  colorPalette="red"
                  w="full"
                  onClick={() => handleConfirmSpecialOrder('delivery')}
                >
                  Delivery only
                </Button>
                <Button
                  colorPalette="red"
                  variant="outline"
                  w="full"
                  borderColor={c.accent}
                  color={c.text}
                  onClick={() => handleConfirmSpecialOrder('fitting')}
                >
                  Fitting appointment after arrival
                </Button>
                <Button
                  variant="ghost"
                  w="full"
                  color={c.muted}
                  onClick={() => setOrderPrompt(null)}
                >
                  Cancel
                </Button>
              </VStack>
            </VStack>
          </Box>
        </Box>
      )}
    </VStack>
  );
}
