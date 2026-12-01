import { auth } from '@/lib/auth';
import { redirect, notFound } from 'next/navigation';
import { db } from '@/lib/db';
import { bookings, bookingTyres, bookingStatusHistory, tyreProducts } from '@/lib/db/schema';
import { eq, and, desc } from 'drizzle-orm';
import { Box, Heading, Text, VStack, HStack, SimpleGrid, Flex, Badge } from '@chakra-ui/react';
import NextLink from 'next/link';
import { colorTokens as c } from '@/lib/design-tokens';
import { CustomerChatSection } from './CustomerChatSection';
import {
  normaliseTyreDetailsFromDb,
  isRepairOrAssessService,
  formatGBP,
} from '@/lib/bookings/normalise-tyre-details';
import {
  getBookingPaymentSummary,
  isPaymentFullySettledForInvoice,
} from '@/lib/payments/payment-summary';

export default async function CustomerBookingDetailPage(
  props: { params: Promise<{ ref: string }> }
) {
  const session = await auth();
  if (!session) redirect('/login');

  const { ref } = await props.params;

  const [booking] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.refNumber, ref), eq(bookings.userId, session.user.id)))
    .limit(1);

  if (!booking) notFound();

  const tyreRows = await db
    .select({
      brand: tyreProducts.brand,
      pattern: tyreProducts.pattern,
      sizeDisplay: tyreProducts.sizeDisplay,
      width: tyreProducts.width,
      aspect: tyreProducts.aspect,
      rim: tyreProducts.rim,
      quantity: bookingTyres.quantity,
      unitPrice: bookingTyres.unitPrice,
      service: bookingTyres.service,
    })
    .from(bookingTyres)
    .leftJoin(tyreProducts, eq(bookingTyres.tyreId, tyreProducts.id))
    .where(eq(bookingTyres.bookingId, booking.id));

  const tyreDetails = normaliseTyreDetailsFromDb(
    {
      tyreSizeDisplay: booking.tyreSizeDisplay,
      quantity: booking.quantity,
      priceSnapshot: booking.priceSnapshot,
      lockingNutStatus: booking.lockingNutStatus,
      serviceType: booking.serviceType,
      notes: booking.notes,
    },
    tyreRows.map((r) => ({ ...r, unitPrice: r.unitPrice.toString() })),
  );

  const statusHistory = await db
    .select()
    .from(bookingStatusHistory)
    .where(eq(bookingStatusHistory.bookingId, booking.id))
    .orderBy(desc(bookingStatusHistory.createdAt));
  const paymentSummary = await getBookingPaymentSummary({
    id: booking.id,
    refNumber: booking.refNumber,
    status: booking.status,
    paymentType: booking.paymentType,
    totalAmount: booking.totalAmount.toString(),
    subtotal: booking.subtotal.toString(),
    vatAmount: booking.vatAmount.toString(),
    depositAmountPence: booking.depositAmountPence,
    remainingBalancePence: booking.remainingBalancePence,
    depositPaidAt: booking.depositPaidAt,
    stripePiId: booking.stripePiId,
    stripeDepositPiId: booking.stripeDepositPiId,
  });

  const showTracking = ['driver_assigned', 'en_route', 'arrived', 'in_progress'].includes(booking.status);
  const showInvoice = isPaymentFullySettledForInvoice(paymentSummary, booking.status);
  const canCancel = ['draft', 'awaiting_payment'].includes(booking.status);

  return (
    <VStack align="stretch" gap={6}>
      <HStack justify="space-between" align="start" style={{ animation: 'fadeUp 0.5s cubic-bezier(0.16,1,0.3,1) both' }}>
        <Box>
          <Text fontSize="sm" color={c.muted}>Booking Reference</Text>
          <Heading size="lg" color={c.text}>{booking.refNumber}</Heading>
        </Box>
        <Box>
          <Text
            fontSize="sm"
            fontWeight="600"
            px={3}
            py={1}
            borderRadius="md"
            bg="rgba(249,115,22,0.1)"
            color={c.accent}
            textTransform="capitalize"
          >
            {booking.status.replace(/_/g, ' ')}
          </Text>
        </Box>
      </HStack>

      <SimpleGrid columns={{ base: 1, md: 2 }} gap={6}>
        {/* Booking Summary */}
        <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={{ animation: 'fadeUp 0.4s cubic-bezier(0.16,1,0.3,1) 0.1s both' }}>
          <Text fontWeight="600" color={c.text} mb={4}>Booking Details</Text>
          <VStack align="stretch" gap={3}>
            <HStack justify="space-between">
              <Text fontSize="sm" color={c.muted}>Type</Text>
              <Text fontSize="sm" color={c.text} textTransform="capitalize">{booking.bookingType}</Text>
            </HStack>
            <HStack justify="space-between">
              <Text fontSize="sm" color={c.muted}>Service</Text>
              <Text fontSize="sm" color={c.text} textTransform="capitalize">{booking.serviceType}</Text>
            </HStack>
            <HStack justify="space-between">
              <Text fontSize="sm" color={c.muted}>Location</Text>
              <Text fontSize="sm" color={c.text} textAlign="right" maxW="200px">{booking.addressLine}</Text>
            </HStack>
            {booking.scheduledAt && (
              <HStack justify="space-between">
                <Text fontSize="sm" color={c.muted}>Scheduled</Text>
                <Text fontSize="sm" color={c.text}>
                  {new Date(booking.scheduledAt).toLocaleString('en-GB', {
                    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
                    timeZone: 'Europe/London',
                  })}
                </Text>
              </HStack>
            )}
            {booking.vehicleReg && (
              <HStack justify="space-between">
                <Text fontSize="sm" color={c.muted}>Vehicle</Text>
                <Text fontSize="sm" color={c.text}>{booking.vehicleReg}</Text>
              </HStack>
            )}
          </VStack>
        </Box>

        {/* Pricing */}
        <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={{ animation: 'fadeUp 0.4s cubic-bezier(0.16,1,0.3,1) 0.2s both' }}>
          <Text fontWeight="600" color={c.text} mb={4}>Pricing</Text>
          <VStack align="stretch" gap={3}>
            <HStack justify="space-between">
              <Text fontSize="sm" color={c.muted}>Subtotal</Text>
              <Text fontSize="sm" color={c.text}>{formatGBP(booking.subtotal)}</Text>
            </HStack>
            {Number(booking.vatAmount) > 0 && (
              <HStack justify="space-between">
                <Text fontSize="sm" color={c.muted}>VAT</Text>
                <Text fontSize="sm" color={c.text}>{formatGBP(booking.vatAmount)}</Text>
              </HStack>
            )}
            <Box borderTopWidth="1px" borderColor={c.border} pt={3}>
              <HStack justify="space-between">
                <Text fontWeight="600" color={c.text}>Total</Text>
                <Text fontWeight="700" fontSize="lg" color={c.accent}>{formatGBP(booking.totalAmount)}</Text>
              </HStack>
            </Box>

            {/* Deposit payment info */}
            {booking.paymentType === 'deposit' && booking.depositPaidAt && (
              <Box bg="rgba(34, 197, 94, 0.1)" p={3} borderRadius="md" mt={2}>
                <HStack justify="space-between" mb={1}>
                  <Text fontSize="sm" color="#22C55E" fontWeight="600">Deposit paid</Text>
                  <Text fontSize="sm" color="#22C55E" fontWeight="700">
                    {formatGBP((booking.depositAmountPence ?? 0) / 100)}
                  </Text>
                </HStack>
                <HStack justify="space-between">
                  <Text fontSize="sm" color={c.text}>Balance due on-site</Text>
                  <Text fontSize="sm" color={c.accent} fontWeight="700">
                    {formatGBP((booking.remainingBalancePence ?? 0) / 100)}
                  </Text>
                </HStack>
              </Box>
            )}
          </VStack>
        </Box>
      </SimpleGrid>

      {/* Tyres */}
      <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={{ animation: 'fadeUp 0.4s cubic-bezier(0.16,1,0.3,1) 0.3s both' }}>
        <Text fontWeight="600" color={c.text} mb={4}>Tyre Details</Text>
        {tyreDetails.quantity > 0 && (
          <Text fontSize="sm" color={c.muted} mb={2}>
            Total Quantity: {tyreDetails.quantity}
          </Text>
        )}
        {tyreDetails.items.length > 0 ? (
          <VStack align="stretch" gap={3}>
            {tyreDetails.items.map((item, i) => (
              <HStack
                key={i}
                justify="space-between"
                py={2}
                borderBottomWidth={i < tyreDetails.items.length - 1 ? '1px' : '0'}
                borderColor={c.border}
                flexWrap="wrap"
                gap={2}
              >
                <Box minW={0} flex={1}>
                  <Text fontSize="sm" color={c.text}>
                    {item.label || [item.brand, item.model].filter(Boolean).join(' ') || item.service}
                  </Text>
                  {!item.label && (item.size ?? tyreDetails.size) && (
                    <Text fontSize="xs" color={c.muted}>
                      {item.size ?? tyreDetails.size}
                      {item.service ? ` / ${item.service}` : ''}
                    </Text>
                  )}
                </Box>
                {item.price !== undefined && (
                  <Text fontSize="sm" color={c.text} flexShrink={0}>
                    {item.quantity}× {formatGBP(item.price)}
                  </Text>
                )}
              </HStack>
            ))}
          </VStack>
        ) : isRepairOrAssessService(booking.serviceType) ? (
          <Box p={3} bg="rgba(59,130,246,0.08)" borderRadius="md" borderWidth="1px" borderColor="rgba(59,130,246,0.3)">
            <Text fontWeight="600" color="blue.400" fontSize="sm">Repair inspection requested</Text>
            {tyreDetails.size && (
              <Text fontSize="xs" color={c.muted} mt={1}>Tyre size: {tyreDetails.size}</Text>
            )}
          </Box>
        ) : (
          <Box p={3} bg="rgba(239,68,68,0.08)" borderRadius="md" borderWidth="1px" borderColor="rgba(239,68,68,0.3)">
            <Badge colorPalette="red" mb={2}>Tyre details missing</Badge>
            <Text fontSize="sm" color={c.muted}>
              Please contact us if you have any questions about your booking.
            </Text>
          </Box>
        )}
      </Box>

      {/* Status History */}
      <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={{ animation: 'fadeUp 0.4s cubic-bezier(0.16,1,0.3,1) 0.35s both' }}>
        <Text fontWeight="600" color={c.text} mb={4}>Status History</Text>
        <VStack align="stretch" gap={2}>
          {statusHistory.map((sh) => (
            <HStack key={sh.id} justify="space-between" py={2} borderBottomWidth="1px" borderColor={c.border}>
              <Text fontSize="sm" color={c.text} textTransform="capitalize">
                {sh.toStatus.replace(/_/g, ' ')}
              </Text>
              <Text fontSize="xs" color={c.muted}>
                {new Date(sh.createdAt!).toLocaleString('en-GB')}
              </Text>
            </HStack>
          ))}
        </VStack>
      </Box>

      {/* Actions */}
      <Flex gap={3} direction={{ base: 'column', sm: 'row' }} style={{ animation: 'fadeUp 0.4s cubic-bezier(0.16,1,0.3,1) 0.4s both' }}>
        {showTracking && (
          <Box asChild>
            <NextLink href={`/tracking/${booking.refNumber}`} style={{
              display: 'inline-block', padding: '12px 24px',
              background: c.accent, color: c.bg, borderRadius: 6,
              fontWeight: 600, textDecoration: 'none', fontSize: 14,
              textAlign: 'center', minHeight: 48,
            }}>
              Track Driver
            </NextLink>
          </Box>
        )}
        {showInvoice && (
          <Box asChild>
            <a href={`/api/dashboard/invoices/${booking.refNumber}`} style={{
              display: 'inline-block', padding: '12px 24px',
              background: c.card, color: c.text, borderRadius: 6,
              fontWeight: 600, textDecoration: 'none', fontSize: 14,
              border: `1px solid ${c.border}`, textAlign: 'center', minHeight: 48,
            }}>
              Download Invoice
            </a>
          </Box>
        )}
        <Box asChild>
          <NextLink href="/dashboard/bookings" style={{
            display: 'inline-block', padding: '12px 24px',
            background: c.card, color: c.text, borderRadius: 6,
            fontWeight: 600, textDecoration: 'none', fontSize: 14,
            border: `1px solid ${c.border}`, textAlign: 'center', minHeight: 48,
          }}>
            Back to Bookings
          </NextLink>
        </Box>
      </Flex>

      {/* Chat */}
      <CustomerChatSection
        bookingId={booking.id}
        bookingRef={booking.refNumber}
        currentUserId={session.user.id}
        hasDriver={!!booking.driverId}
      />
    </VStack>
  );
}
