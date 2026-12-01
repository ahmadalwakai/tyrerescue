'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import {
  Box,
  Grid,
  GridItem,
  VStack,
  HStack,
  Text,
  Heading,
  Image,
  Input,
  Textarea,
  Button,
  Badge,
  Spinner,
  NativeSelect,
  Flex,
} from '@chakra-ui/react';
import { colorTokens as c, inputProps, textareaProps } from '@/lib/design-tokens';
import { anim } from '@/lib/animations';
import { ChatWidget } from '@/components/chat/ChatWidget';
import { getDriverPresenceState, PRESENCE_LABELS, PRESENCE_COLORS } from '@/lib/driver-presence';
import { AdminTrackingMap } from '@/components/admin/AdminTrackingMap';
import { DriverSituationBadge, DriverSituationSummary } from '@/components/admin/DriverSituationBadge';
import {
  type NormalisedTyreDetails,
  isRepairOrAssessService,
  formatGBP,
} from '@/lib/bookings/normalise-tyre-details';
import type { PaymentSummary } from '@/lib/payments/payment-summary';
import type { DriverSituation } from '@/lib/admin/driverSituation';
import type { BookingInformation } from '@/lib/bookings/booking-audit';

interface RankedDriver {
  driverId: string;
  name: string;
  score: number;
  reason: string;
  distanceToCustomer: number;
  activeJobsToday: number;
}

interface Booking {
  id: string;
  refNumber: string;
  status: string;
  bookingType: string;
  serviceType: string;
  addressLine: string;
  lat: string;
  lng: string;
  distanceMiles: string | null;
  distanceSource: string | null;
  quantity: number;
  tyreSizeDisplay: string | null;
  vehicleReg: string | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  tyrePhotoUrl: string | null;
  lockingNutStatus: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  scheduledAt: string | null;
  priceSnapshot: Record<string, unknown>;
  subtotal: string;
  vatAmount: string;
  totalAmount: string;
  stripePiId: string | null;
  notes: string | null;
  // UTM attribution
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  gclid: string | null;
  landingPage: string | null;
  referrer: string | null;
  createdAt: string | null;
  assignedAt: string | null;
  acceptedAt: string | null;
  acceptanceDeadline: string | null;
  enRouteAt: string | null;
  arrivedAt: string | null;
  inProgressAt: string | null;
  completedAt: string | null;
  wheelNutConsentRequiredAt: string | null;
  wheelNutConsentReason: string | null;
}

interface WheelNutConsentEvidence {
  id: string;
  customerName: string;
  vehicleReg: string | null;
  driverName: string | null;
  declarationAccepted: boolean;
  signatureUrl: string;
  pdfUrl: string;
  gpsLat: string | null;
  gpsLng: string | null;
  gpsAccuracy: number | null;
  deviceId: string | null;
  deviceLabel: string | null;
  emailStatus: string;
  emailSentAt: string | null;
  emailError: string | null;
  createdAt: string | null;
}

interface StatusHistoryItem {
  id: string;
  fromStatus: string | null;
  toStatus: string;
  actorUserId: string | null;
  actorRole: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  actorDisplayName: string;
  action: string;
  description: string | null;
  note: string | null;
  createdAt: string | null;
}

interface Driver {
  id: string;
  name: string;
  email?: string;
  phone?: string | null;
  isOnline?: boolean | null;
  status?: string | null;
  currentLat?: string | null;
  currentLng?: string | null;
  locationAt?: string | null;
}

interface Props {
  booking: Booking;
  tyreDetails: NormalisedTyreDetails;
  bookingInformation: BookingInformation;
  statusHistory: StatusHistoryItem[];
  assignedDriver: Driver | null;
  availableDrivers: Driver[];
  currentUserId: string;
  currentUserRole: 'admin' | 'driver' | 'customer';
  payment: PaymentSummary;
  driverSituation: DriverSituation;
  wheelNutConsent: WheelNutConsentEvidence | null;
}

const PAYMENT_STATUS_LABELS: Record<string, string> = {
  paid: 'Paid',
  deposit_paid: 'Deposit Paid',
  balance_due: 'Balance Due',
  cash_to_collect: 'Cash to Collect',
  pending: 'Payment Pending',
  needs_checking: 'Needs Checking',
  failed: 'Payment Failed',
  unknown: 'Unknown',
};

const PAYMENT_STATUS_COLORS: Record<string, string> = {
  paid: 'green',
  deposit_paid: '#3B82F6',
  balance_due: '#F97316',
  cash_to_collect: '#F97316',
  pending: '#EAB308',
  needs_checking: '#F97316',
  failed: 'red',
  unknown: '#6B7280',
};

const STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  pricing_ready: 'Pricing Ready',
  awaiting_payment: 'Awaiting Payment',
  paid: 'Paid',
  payment_failed: 'Payment Failed',
  driver_assigned: 'Driver Assigned',
  en_route: 'En Route',
  arrived: 'Arrived',
  in_progress: 'In Progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
  cancelled_refund_pending: 'Refund Pending',
  refunded: 'Refunded',
  refunded_partial: 'Partially Refunded',
};

const STATUS_COLORS: Record<string, string> = {
  draft: c.muted,
  pricing_ready: c.muted,
  awaiting_payment: '#EAB308',
  paid: 'green',
  payment_failed: 'red',
  driver_assigned: '#3B82F6',
  en_route: '#8B5CF6',
  arrived: '#06B6D4',
  in_progress: c.accent,
  completed: 'green',
  cancelled: 'red',
  cancelled_refund_pending: 'red',
  refunded: 'red',
  refunded_partial: 'red',
};

const SERVICE_LABELS: Record<string, string> = {
  tyre_replacement: 'Tyre Replacement',
  puncture_repair: 'Puncture Repair',
  locking_nut_removal: 'Locking Nut Removal',
};

// Valid forward transitions per status (mirrors state-machine.ts + admin cancel)
const ADMIN_TRANSITIONS: Record<string, string[]> = {
  draft: ['pricing_ready', 'cancelled'],
  pricing_ready: ['awaiting_payment', 'cancelled'],
  awaiting_payment: ['paid', 'deposit_paid', 'driver_assigned', 'cancelled'],
  payment_failed: ['awaiting_payment', 'cancelled'],
  deposit_paid: ['driver_assigned', 'cancelled'],
  paid: ['driver_assigned', 'cancelled'],
  driver_assigned: ['en_route', 'cancelled'],
  en_route: ['arrived', 'cancelled'],
  arrived: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  // For a cash or bank-transfer job refunded outside Stripe. On a card-paid
  // booking the server refuses these and points to the refund panel.
  completed: ['refunded_partial'],
  cancelled: [],
  cancelled_refund_pending: ['refunded'],
  refunded: [],
  refunded_partial: [],
};

export function BookingDetailClient({
  booking,
  tyreDetails,
  bookingInformation,
  statusHistory,
  assignedDriver,
  availableDrivers,
  currentUserId,
  currentUserRole,
  payment,
  driverSituation,
  wheelNutConsent,
}: Props) {
  const router = useRouter();
  const primaryTyreSize = tyreDetails.items[0]?.size ?? tyreDetails.size ?? booking.tyreSizeDisplay ?? '';
  const primaryTyreQuantity = tyreDetails.items[0]?.quantity ?? tyreDetails.quantity ?? booking.quantity;

  // ── Driver assignment ──
  const [selectedDriverId, setSelectedDriverId] = useState(assignedDriver?.id || '');
  const [assignLoading, setAssignLoading] = useState(false);
  const [assignError, setAssignError] = useState('');
  const [rankedDrivers, setRankedDrivers] = useState<RankedDriver[]>([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiPowered, setAiPowered] = useState(false);
  const [recommendation, setRecommendation] = useState('');
  const [driverViewMode, setDriverViewMode] = useState<'ai' | 'manual'>('ai');

  const isTerminalStatus = ['completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending'].includes(booking.status);
  const canAssign = !isTerminalStatus;

  const fetchSuggestions = useCallback(async () => {
    setAiLoading(true);
    try {
      const res = await fetch(`/api/admin/bookings/${booking.refNumber}/suggest-driver`);
      if (res.ok) {
        const data = await res.json();
        setRankedDrivers(data.rankedDrivers || []);
        setAiPowered(data.aiPowered || false);
        setRecommendation(data.recommendation || '');
        if (data.rankedDrivers?.length > 0 && !selectedDriverId) {
          setSelectedDriverId(data.rankedDrivers[0].driverId);
        }
      }
    } catch {
      // Silently fail
    } finally {
      setAiLoading(false);
    }
  }, [booking.refNumber, selectedDriverId]);

  useEffect(() => {
    if (canAssign && availableDrivers.length > 0) {
      fetchSuggestions();
    }
  }, [canAssign, availableDrivers.length, fetchSuggestions]);

  // ── Refund ──
  const [refundReason, setRefundReason] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  // Identifies this refund to the server. Kept across retries (a lost reply,
  // a part failure) so pressing again finishes the same refund instead of
  // sending the amount a second time; replaced once a refund succeeds or the
  // amount is changed.
  const [refundRequestId, setRefundRequestId] = useState(() => crypto.randomUUID());
  const [refundLoading, setRefundLoading] = useState(false);
  const [refundError, setRefundError] = useState('');

  // ── Edit mode ──
  const [editing, setEditing] = useState(false);
  const [editData, setEditData] = useState({
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    customerPhone: booking.customerPhone,
    vehicleReg: (booking.vehicleReg || '').toUpperCase(),
    vehicleMake: booking.vehicleMake || '',
    vehicleModel: booking.vehicleModel || '',
    addressLine: booking.addressLine,
    scheduledAt: booking.scheduledAt ? booking.scheduledAt.slice(0, 16) : '',
    notes: booking.notes || '',
    serviceType: booking.serviceType,
    bookingType: booking.bookingType,
    tyreSizeDisplay: primaryTyreSize,
    quantity: String(primaryTyreQuantity),
    lockingNutStatus: booking.lockingNutStatus || 'standard',
    subtotal: booking.subtotal,
    vatAmount: booking.vatAmount,
    totalAmount: booking.totalAmount,
  });
  const [editLoading, setEditLoading] = useState(false);
  const [editError, setEditError] = useState('');
  const [editSuccess, setEditSuccess] = useState('');
  const [editConfirmRestricted, setEditConfirmRestricted] = useState(false);
  const [pendingPayload, setPendingPayload] = useState<Record<string, unknown> | null>(null);

  // ── Status change ──
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [statusNote, setStatusNote] = useState('');

  // ── Cancel ──
  const [showCancel, setShowCancel] = useState(false);

  // ── Remove driver ──
  const [removeDriverLoading, setRemoveDriverLoading] = useState(false);

  const driverAccepted = !!booking.acceptedAt;
  const driverActive = ['en_route', 'arrived', 'in_progress'].includes(booking.status);

  const isTerminal = isTerminalStatus;
  const nextStatuses = ADMIN_TRANSITIONS[booking.status] || [];
  // The server finds every card payment on the booking (deposit, balance,
  // extra links) and says so plainly when there is none, so this no longer
  // depends on one payment column being filled.
  const refundCancelsJob = ['paid', 'deposit_paid', 'driver_assigned', 'en_route', 'arrived', 'in_progress'].includes(booking.status);
  const canRefund = refundCancelsJob
    || ['completed', 'cancelled_refund_pending', 'refunded_partial', 'refunded'].includes(booking.status);
  const wheelNutConsentRequired = Boolean(
    booking.wheelNutConsentRequiredAt ||
      booking.lockingNutStatus === 'no_key' ||
      booking.serviceType === 'locking_nut' ||
      booking.serviceType === 'locking_nut_removal',
  );

  // ── Handlers ──
  async function handleAssignDriver() {
    if (!selectedDriverId) return;
    setAssignLoading(true);
    setAssignError('');
    try {
      const res = await fetch(`/api/admin/bookings/${booking.refNumber}/assign`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ driverId: selectedDriverId }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to assign driver');
      }
      router.refresh();
    } catch (err) {
      setAssignError(err instanceof Error ? err.message : 'Failed to assign driver');
    } finally {
      setAssignLoading(false);
    }
  }

  async function handleRefund() {
    if (!refundReason.trim()) { setRefundError('Provide a reason'); return; }
    setRefundLoading(true);
    setRefundError('');
    try {
      const res = await fetch(`/api/admin/bookings/${booking.refNumber}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: refundReason,
          amount: refundAmount.trim() || undefined,
          requestId: refundRequestId,
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to process refund');
      }
      setRefundAmount('');
      setRefundRequestId(crypto.randomUUID());
      router.refresh();
    } catch (err) {
      setRefundError(err instanceof Error ? err.message : 'Failed to process refund');
    } finally {
      setRefundLoading(false);
    }
  }

  async function handleEdit(confirmRestricted = false) {
    setEditLoading(true);
    setEditError('');
    setEditSuccess('');
    try {
      const payload: Record<string, unknown> = confirmRestricted && pendingPayload ? { ...pendingPayload } : {};

      if (!confirmRestricted) {
        if (editData.customerName !== booking.customerName) payload.customerName = editData.customerName;
        if (editData.customerEmail !== booking.customerEmail) payload.customerEmail = editData.customerEmail;
        if (editData.customerPhone !== booking.customerPhone) payload.customerPhone = editData.customerPhone;
        if (editData.vehicleReg !== (booking.vehicleReg || '')) payload.vehicleReg = editData.vehicleReg.trim().toUpperCase() || null;
        if (editData.vehicleMake !== (booking.vehicleMake || '')) payload.vehicleMake = editData.vehicleMake || null;
        if (editData.vehicleModel !== (booking.vehicleModel || '')) payload.vehicleModel = editData.vehicleModel || null;
        if (editData.addressLine !== booking.addressLine) payload.addressLine = editData.addressLine;
        if (editData.notes !== (booking.notes || '')) payload.notes = editData.notes || null;
        if (editData.serviceType !== booking.serviceType) payload.serviceType = editData.serviceType;
        if (editData.bookingType !== booking.bookingType) payload.bookingType = editData.bookingType;
        if (editData.tyreSizeDisplay !== primaryTyreSize) payload.tyreSizeDisplay = editData.tyreSizeDisplay || null;
        if (editData.quantity !== String(primaryTyreQuantity)) payload.quantity = editData.quantity;
        if (editData.lockingNutStatus !== (booking.lockingNutStatus || 'standard')) payload.lockingNutStatus = editData.lockingNutStatus;
        if (editData.subtotal !== booking.subtotal) payload.subtotal = editData.subtotal;
        if (editData.vatAmount !== booking.vatAmount) payload.vatAmount = editData.vatAmount;
        if (editData.totalAmount !== booking.totalAmount) payload.totalAmount = editData.totalAmount;

        const origScheduled = booking.scheduledAt ? booking.scheduledAt.slice(0, 16) : '';
        if (editData.scheduledAt !== origScheduled) {
          payload.scheduledAt = editData.scheduledAt ? new Date(editData.scheduledAt).toISOString() : null;
        }
      }

      if (Object.keys(payload).length === 0) {
        setEditError('No changes to save');
        setEditLoading(false);
        return;
      }

      if (confirmRestricted) {
        payload.confirmRestricted = true;
      }

      const res = await fetch(`/api/admin/bookings/${booking.refNumber}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (res.status === 409) {
        const data = await res.json();
        setPendingPayload(payload);
        setEditConfirmRestricted(true);
        setEditError(data.error);
        setEditLoading(false);
        return;
      }

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to update');
      }
      setEditSuccess('Booking updated — driver notified');
      setEditing(false);
      setEditConfirmRestricted(false);
      setPendingPayload(null);
      router.refresh();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to update');
    } finally {
      setEditLoading(false);
    }
  }

  async function handleStatusChange(newStatus: string) {
    setStatusLoading(true);
    setStatusError('');
    try {
      const res = await fetch(`/api/admin/bookings/${booking.refNumber}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus, note: statusNote || undefined }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to change status');
      }
      setStatusNote('');
      setShowCancel(false);
      router.refresh();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed to change status');
    } finally {
      setStatusLoading(false);
    }
  }

  async function handleRemoveDriver() {
    setRemoveDriverLoading(true);
    setAssignError('');
    try {
      const res = await fetch(`/api/admin/bookings/${booking.refNumber}/assign`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to remove driver');
      }
      router.refresh();
    } catch (err) {
      setAssignError(err instanceof Error ? err.message : 'Failed to remove driver');
    } finally {
      setRemoveDriverLoading(false);
    }
  }

  function formatDate(dateStr: string | null): string {
    if (!dateStr) return '-';
    return new Date(dateStr).toLocaleDateString('en-GB', {
      timeZone: 'Europe/London',
      day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  }

  function formatCurrency(amount: string | number): string {
    return formatGBP(amount);
  }

  function ed(field: keyof typeof editData, value: string) {
    setEditData((p) => ({ ...p, [field]: field === 'vehicleReg' ? value.toUpperCase() : value }));
  }

  function formatRelative(dateStr: string): string {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.round(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ${mins % 60}m ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  }

  function formatDuration(from: string, to: string): string {
    const diff = new Date(to).getTime() - new Date(from).getTime();
    const mins = Math.round(diff / 60000);
    if (mins < 1) return '<1 min';
    if (mins < 60) return `${mins} min`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  }

  function TimelineRow({
    label,
    time,
    prev,
    active,
  }: {
    label: string;
    time: string | null;
    prev?: string | null;
    active?: boolean;
  }) {
    const done = !!time || !!active;
    return (
      <HStack gap={3} py={2}>
        <Box w="10px" h="10px" borderRadius="full" bg={done ? 'green.400' : c.border} flexShrink={0} />
        <Box flex={1}>
          <Text fontSize="sm" fontWeight={done ? '600' : '400'} color={done ? c.text : c.muted}>{label}</Text>
          {done && <Text fontSize="xs" color={c.muted}>{formatDate(time)}</Text>}
          {done && prev && (
            <Text fontSize="xs" color={c.accent}>{formatDuration(prev, time!)} from previous</Text>
          )}
        </Box>
      </HStack>
    );
  }

  return (
    <>
    <Grid templateColumns={{ base: '1fr', lg: '2fr 1fr' }} gap={6}>
      {/* ═══ LEFT: Info & Edit ═══ */}
      <GridItem>
        <VStack align="stretch" gap={6}>
          {/* Status bar + edit toggle */}
          <Box bg={c.card} p={{ base: 4, md: 6 }} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.fadeUp('0.4s')}>
            <Flex justify="space-between" align="center" mb={4}>
              <HStack gap={3}>
                <Box w="12px" h="12px" borderRadius="full" bg={STATUS_COLORS[booking.status] || c.muted} />
                <Text fontSize="xl" fontWeight="bold" color={STATUS_COLORS[booking.status] || c.text}>
                  {STATUS_LABELS[booking.status] || booking.status}
                </Text>
              </HStack>
              {!isTerminal && (
                <Button
                  size="sm"
                  variant={editing ? 'solid' : 'outline'}
                  bg={editing ? c.accent : undefined}
                  color={editing ? '#09090B' : c.muted}
                  borderColor={c.border}
                  _hover={{ borderColor: c.accent, color: editing ? '#09090B' : c.accent }}
                  onClick={() => { setEditing(!editing); setEditError(''); setEditSuccess(''); }}
                >
                  {editing ? 'Cancel Edit' : 'Edit Booking'}
                </Button>
              )}
            </Flex>
            {editSuccess && <Text fontSize="sm" color="green.400" mb={3}>{editSuccess}</Text>}

            <Grid templateColumns={{ base: '1fr', sm: 'repeat(2, 1fr)' }} gap={4}>
              <Box>
                <Text fontSize="sm" color={c.muted}>Type</Text>
                {editing ? (
                  <NativeSelect.Root size="sm" mt={1}>
                    <NativeSelect.Field bg={c.surface} color={c.text} borderColor={c.border} value={editData.bookingType} onChange={(e) => ed('bookingType', e.target.value)}>
                      <option value="emergency">Emergency</option>
                      <option value="scheduled">Scheduled</option>
                    </NativeSelect.Field>
                  </NativeSelect.Root>
                ) : (
                  <Text fontSize="lg" fontWeight="medium" textTransform="capitalize" color={c.text}>{booking.bookingType}</Text>
                )}
              </Box>
              <Box>
                <Text fontSize="sm" color={c.muted}>Service</Text>
                {editing ? (
                  <NativeSelect.Root size="sm" mt={1}>
                    <NativeSelect.Field bg={c.surface} color={c.text} borderColor={c.border} value={editData.serviceType} onChange={(e) => ed('serviceType', e.target.value)}>
                      <option value="tyre_replacement">Tyre Replacement</option>
                      <option value="puncture_repair">Puncture Repair</option>
                      <option value="locking_nut_removal">Locking Nut Removal</option>
                    </NativeSelect.Field>
                  </NativeSelect.Root>
                ) : (
                  <Text fontSize="lg" fontWeight="medium" color={c.text}>{SERVICE_LABELS[booking.serviceType] || booking.serviceType}</Text>
                )}
              </Box>
              <Box>
                <Text fontSize="sm" color={c.muted}>Created</Text>
                <Text fontSize="lg" fontWeight="medium" color={c.text}>{formatDate(booking.createdAt)}</Text>
              </Box>
              <Box>
                <Text fontSize="sm" color={c.muted}>Scheduled Service Time</Text>
                {editing ? (
                  <Input {...inputProps} type="datetime-local" size="sm" mt={1} height="36px" value={editData.scheduledAt} onChange={(e) => ed('scheduledAt', e.target.value)} />
                ) : (
                  <Text fontSize="lg" fontWeight="medium" color={c.text}>{booking.scheduledAt ? formatDate(booking.scheduledAt) : '-'}</Text>
                )}
              </Box>
            </Grid>
          </Box>

          {/* Booking ownership and audit summary */}
          <Box bg={c.card} p={{ base: 4, md: 5 }} borderRadius="md" borderWidth="1px" borderColor={c.border}>
            <Heading size="sm" mb={3} color={c.text}>Booking Information</Heading>
            <Grid templateColumns={{ base: '1fr', sm: 'repeat(2, 1fr)' }} gap={4}>
              <Box>
                <Text fontSize="xs" color={c.muted} fontWeight="600">Created by</Text>
                <Text fontWeight="medium" color={c.text}>{bookingInformation.createdBy}</Text>
              </Box>
              <Box>
                <Text fontSize="xs" color={c.muted} fontWeight="600">Created at</Text>
                <Text fontWeight="medium" color={c.text}>{formatDate(bookingInformation.createdAt)}</Text>
              </Box>
              <Box>
                <Text fontSize="xs" color={c.muted} fontWeight="600">Last updated by</Text>
                <Text fontWeight="medium" color={c.text}>{bookingInformation.lastUpdatedBy}</Text>
              </Box>
              <Box>
                <Text fontSize="xs" color={c.muted} fontWeight="600">Last updated at</Text>
                <Text fontWeight="medium" color={c.text}>{formatDate(bookingInformation.lastUpdatedAt)}</Text>
              </Box>
              {bookingInformation.currentAssignedAdmin ? (
                <Box>
                  <Text fontSize="xs" color={c.muted} fontWeight="600">Current assigned admin</Text>
                  <Text fontWeight="medium" color={c.text}>{bookingInformation.currentAssignedAdmin}</Text>
                </Box>
              ) : null}
            </Grid>
          </Box>

          {/* Customer details */}
          <Box bg={c.card} p={{ base: 4, md: 6 }} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.fadeUp('0.4s', '0.1s')}>
            <Heading size="md" mb={4} color={c.text}>Customer Details</Heading>
            <Grid templateColumns={{ base: '1fr', sm: 'repeat(2, 1fr)' }} gap={4}>
              <Box>
                <Text fontSize="sm" color={c.muted}>Name</Text>
                {editing ? (
                  <Input {...inputProps} size="sm" mt={1} height="36px" value={editData.customerName} onChange={(e) => ed('customerName', e.target.value)} />
                ) : (
                  <Text fontWeight="medium" color={c.text}>{booking.customerName}</Text>
                )}
              </Box>
              <Box>
                <Text fontSize="sm" color={c.muted}>Email</Text>
                {editing ? (
                  <Input {...inputProps} size="sm" mt={1} height="36px" type="email" value={editData.customerEmail} onChange={(e) => ed('customerEmail', e.target.value)} />
                ) : (
                  <Text fontWeight="medium" color={c.text}>{booking.customerEmail}</Text>
                )}
              </Box>
              <Box>
                <Text fontSize="sm" color={c.muted}>Phone</Text>
                {editing ? (
                  <Input {...inputProps} size="sm" mt={1} height="36px" value={editData.customerPhone} onChange={(e) => ed('customerPhone', e.target.value)} />
                ) : (
                  <Text fontWeight="medium" color={c.text}>{booking.customerPhone}</Text>
                )}
              </Box>
              <Box>
                <Text fontSize="sm" color={c.muted}>Vehicle Reg</Text>
                {editing ? (
                  <Input {...inputProps} size="sm" mt={1} height="36px" value={editData.vehicleReg} onChange={(e) => ed('vehicleReg', e.target.value)} />
                ) : (
                  <Text fontWeight="medium" color={c.text}>
                    {booking.vehicleReg || '-'}
                    {booking.vehicleMake && ` - ${booking.vehicleMake}`}
                    {booking.vehicleModel && ` ${booking.vehicleModel}`}
                  </Text>
                )}
              </Box>
              {editing && (
                <>
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Vehicle Make</Text>
                    <Input {...inputProps} size="sm" mt={1} height="36px" value={editData.vehicleMake} onChange={(e) => ed('vehicleMake', e.target.value)} />
                  </Box>
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Vehicle Model</Text>
                    <Input {...inputProps} size="sm" mt={1} height="36px" value={editData.vehicleModel} onChange={(e) => ed('vehicleModel', e.target.value)} />
                  </Box>
                </>
              )}
            </Grid>
          </Box>

          {/* Location */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.fadeUp('0.4s', '0.2s')}>
            <Heading size="md" mb={4} color={c.text}>Location</Heading>
            {editing ? (
              <Input {...inputProps} size="sm" height="36px" mb={4} value={editData.addressLine} onChange={(e) => ed('addressLine', e.target.value)} />
            ) : (
              <Text mb={4} color={c.text}>{booking.addressLine}</Text>
            )}
            {booking.distanceMiles && (
              <Text fontSize="sm" color={c.muted} mb={4}>
                {Number(booking.distanceMiles) < 0.1 ? '< 0.1' : booking.distanceMiles} miles from{' '}
                {booking.distanceSource === 'driver' ? 'nearest driver' : 'garage'}
              </Text>
            )}
          </Box>

          {/* Tracking Map — upgraded dispatch map */}
          <AdminTrackingMap
            bookingRef={booking.refNumber}
            bookingStatus={booking.status}
            customerLat={booking.lat}
            customerLng={booking.lng}
            customerAddress={booking.addressLine}
            assignedDriver={assignedDriver}
          />

          {/* Edit save/cancel bar */}
          {editing && (
            <Box bg={c.card} p={4} borderRadius="md" borderWidth="1px" borderColor={editConfirmRestricted ? 'orange.400' : c.accent} style={anim.scaleIn('0.2s')}>
              {driverActive && <Text fontSize="xs" color="orange.300" mb={2}>Driver is {booking.status.replace('_', ' ')} — changes to address, service, or pricing will notify the driver and require confirmation.</Text>}
              {editError && <Text color="red.400" fontSize="sm" mb={2}>{editError}</Text>}
              {editConfirmRestricted ? (
                <VStack align="stretch" gap={2}>
                  <Text fontWeight="600" color="orange.300" fontSize="sm">The driver is active. Are you sure you want to update these restricted fields?</Text>
                  <HStack>
                    <Button bg="orange.500" color="white" _hover={{ bg: 'orange.600' }} onClick={() => handleEdit(true)} disabled={editLoading} flex={1} minH="44px">
                      {editLoading ? <Spinner size="sm" /> : 'Yes, Save & Notify Driver'}
                    </Button>
                    <Button variant="outline" borderColor={c.border} color={c.muted} onClick={() => { setEditConfirmRestricted(false); setPendingPayload(null); setEditError(''); }} flex={1} minH="44px">
                      Cancel
                    </Button>
                  </HStack>
                </VStack>
              ) : (
                <HStack>
                  <Button bg={c.accent} color="#09090B" _hover={{ bg: c.accentHover }} onClick={() => handleEdit()} disabled={editLoading} flex={1} minH="44px">
                    {editLoading ? <Spinner size="sm" /> : 'Save Changes'}
                  </Button>
                  <Button variant="outline" borderColor={c.border} color={c.muted} onClick={() => { setEditing(false); setEditError(''); setEditConfirmRestricted(false); setPendingPayload(null); }} flex={1} minH="44px">
                    Discard
                  </Button>
                </HStack>
              )}
            </Box>
          )}

          {/* Tyre details */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.fadeUp('0.4s', '0.3s')}>
            <Heading size="md" mb={4} color={c.text}>Tyre Details</Heading>
            {editing ? (
              <Grid templateColumns={{ base: '1fr', sm: 'repeat(2, 1fr)' }} gap={4} mb={4}>
                <Box>
                  <Text fontSize="sm" color={c.muted} mb={1}>Primary Tyre Size</Text>
                  <Input {...inputProps} size="sm" height="36px" value={editData.tyreSizeDisplay} onChange={(e) => ed('tyreSizeDisplay', e.target.value)} placeholder="e.g. 225/40R18" />
                </Box>
                <Box>
                  <Text fontSize="sm" color={c.muted} mb={1}>Primary Quantity</Text>
                  <Input {...inputProps} size="sm" height="36px" type="number" min={1} max={20} value={editData.quantity} onChange={(e) => ed('quantity', e.target.value)} />
                </Box>
                <Box>
                  <Text fontSize="sm" color={c.muted} mb={1}>Locking Nut</Text>
                  <NativeSelect.Root size="sm">
                    <NativeSelect.Field bg={c.surface} color={c.text} borderColor={c.border} value={editData.lockingNutStatus} onChange={(e) => ed('lockingNutStatus', e.target.value)}>
                      <option value="standard">Standard (N/A)</option>
                      <option value="has_key">Has Key</option>
                      <option value="no_key">No Key</option>
                    </NativeSelect.Field>
                  </NativeSelect.Root>
                </Box>
              </Grid>
            ) : (
              <VStack align="stretch" gap={3} mb={tyreDetails.items.length > 0 || booking.tyrePhotoUrl ? 4 : 0}>
                {/* Tyre items */}
                {tyreDetails.items.length > 0 ? (
                  <>
                    <Text color={c.text}>Total Quantity: {tyreDetails.quantity}</Text>
                    <VStack align="stretch" gap={3}>
                      {tyreDetails.items.map((item, idx) => (
                        <Box key={idx} p={3} bg={c.surface} borderRadius="md">
                          <HStack justify="space-between" flexWrap="wrap" gap={2}>
                            <Box minW={0} flex={1}>
                              <Text fontWeight="medium" color={c.text} lineClamp={2}>
                                {item.label ?? ([item.brand, item.model, item.size].filter(Boolean).join(' ') || item.service || 'Tyre')}
                              </Text>
                              {(item.brand || item.model || item.service) && (item.size ?? tyreDetails.size) && (
                                <Text fontSize="sm" color={c.muted}>
                                  {item.size ?? tyreDetails.size}
                                  {item.service ? ` - ${item.service}` : ''}
                                </Text>
                              )}
                            </Box>
                            {item.price !== undefined && (
                              <Text fontWeight="medium" color={c.text} flexShrink={0}>
                                {formatCurrency(item.price)} × {item.quantity}
                              </Text>
                            )}
                          </HStack>
                        </Box>
                      ))}
                    </VStack>
                  </>
                ) : isRepairOrAssessService(booking.serviceType) ? (
                  /* Repair/assess booking — no product sold, this is expected */
                  <Box p={3} bg="rgba(59,130,246,0.08)" borderRadius="md" borderWidth="1px" borderColor="rgba(59,130,246,0.3)">
                    <Text fontWeight="600" color="blue.400">Repair inspection requested</Text>
                    {tyreDetails.size && (
                      <Text fontSize="sm" color={c.muted} mt={1}>Tyre size: {tyreDetails.size}</Text>
                    )}
                  </Box>
                ) : (
                  /* Tyre data should exist but doesn't — flag it clearly */
                  <Box p={3} bg="rgba(239,68,68,0.08)" borderRadius="md" borderWidth="1px" borderColor="rgba(239,68,68,0.3)">
                    <Badge colorPalette="red" mb={2}>Tyre details missing</Badge>
                    <Text fontSize="sm" color={c.muted}>
                      This booking was created without tyre details. Edit booking to add them.
                    </Text>
                  </Box>
                )}

                {/* Locking nut status */}
                {tyreDetails.hasLockingNutKey !== null && (
                  <Box
                    p={3}
                    bg={tyreDetails.hasLockingNutKey ? 'rgba(34,197,94,0.1)' : 'rgba(239,68,68,0.1)'}
                    borderRadius="md"
                  >
                    <Text fontWeight="600" color={tyreDetails.hasLockingNutKey ? 'green.400' : 'red.400'}>
                      {tyreDetails.hasLockingNutKey
                        ? '✓ Customer has locking nut key'
                        : '⚠ Customer does NOT have locking nut key'}
                    </Text>
                  </Box>
                )}
              </VStack>
            )}
            {booking.tyrePhotoUrl && (
              <Box mt={editing ? 4 : 0}>
                <Text fontSize="sm" color={c.muted} mb={2}>Customer Photo</Text>
                <Image src={booking.tyrePhotoUrl} alt="Tyre photo" borderRadius="md" maxH="200px" />
              </Box>
            )}
          </Box>

          {/* Pricing */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.fadeUp('0.4s', '0.4s')}>
            <Heading size="md" mb={4} color={c.text}>Pricing</Heading>
            {editing ? (
              <VStack align="stretch" gap={3}>
                <Box>
                  <Text fontSize="sm" color={c.muted} mb={1}>Subtotal (£)</Text>
                  <Input {...inputProps} size="sm" height="36px" type="number" step="0.01" min={0} value={editData.subtotal} onChange={(e) => ed('subtotal', e.target.value)} />
                </Box>
                <Box>
                  <Text fontSize="sm" color={c.muted} mb={1}>VAT (£)</Text>
                  <Input {...inputProps} size="sm" height="36px" type="number" step="0.01" min={0} value={editData.vatAmount} onChange={(e) => ed('vatAmount', e.target.value)} />
                </Box>
                <Box>
                  <Text fontSize="sm" color={c.muted} mb={1}>Total (£)</Text>
                  <Input {...inputProps} size="sm" height="36px" type="number" step="0.01" min={0} value={editData.totalAmount} onChange={(e) => ed('totalAmount', e.target.value)} />
                </Box>
                <Text fontSize="xs" color={c.muted}>Pricing override — changes are logged in status history</Text>
              </VStack>
            ) : (
              <VStack align="stretch" gap={2}>
                <HStack justify="space-between">
                  <Text color={c.muted}>Subtotal</Text>
                  <Text color={c.text}>{formatCurrency(booking.subtotal)}</Text>
                </HStack>
                {Number(booking.vatAmount) > 0 && (
                  <HStack justify="space-between">
                    <Text color={c.muted}>VAT</Text>
                    <Text color={c.text}>{formatCurrency(booking.vatAmount)}</Text>
                  </HStack>
                )}
                <Box pt={2} borderTop="1px solid" borderColor={c.border}>
                  <HStack justify="space-between">
                    <Text fontWeight="semibold" color={c.text}>Total</Text>
                    <Text fontWeight="semibold" fontSize="lg" color={c.text}>{formatCurrency(booking.totalAmount)}</Text>
                  </HStack>
                </Box>
                {booking.stripePiId && (
                  <Text fontSize="sm" color={c.muted} mt={2} wordBreak="break-all">
                    Stripe PI: {booking.stripePiId}
                  </Text>
                )}
                <Box pt={2} mt={1} borderTop="1px dashed" borderColor={c.border}>
                  <HStack justify="space-between" align="center">
                    <Text fontSize="sm" color={c.muted}>Payment state (evidence-based)</Text>
                    <Badge colorPalette="gray" style={{ backgroundColor: PAYMENT_STATUS_COLORS[payment.state] ?? c.muted, color: '#fff', fontSize: '0.75rem', padding: '2px 8px', borderRadius: '4px' }}>
                      {PAYMENT_STATUS_LABELS[payment.state] ?? payment.label}
                    </Badge>
                  </HStack>
                  {payment.amountToCollectPence != null && payment.amountToCollectPence > 0 && (
                    <Text fontSize="xs" color={c.muted} mt={1}>
                      Amount to collect: {formatCurrency(payment.amountToCollectPence / 100)}
                    </Text>
                  )}
                  {payment.paidPence != null && payment.paidPence > 0 && (
                    <Text fontSize="xs" color="green.400" mt={1}>
                      Confirmed paid: {formatCurrency(payment.paidPence / 100)}
                    </Text>
                  )}
                  <Text fontSize="xs" color={c.muted} mt={1}>
                    {payment.methodLabel} · {payment.instruction}
                  </Text>
                  {payment.linkStatus !== 'not_sent' && (
                    <Text fontSize="xs" color={c.muted} mt={1}>
                      Link status: {payment.linkStatus.replace(/_/g, ' ')}
                    </Text>
                  )}
                </Box>
              </VStack>
            )}
          </Box>

          {/* Notes */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border}>
            <Heading size="md" mb={4} color={c.text}>Notes</Heading>
            {editing ? (
              <Textarea {...textareaProps} rows={4} value={editData.notes} onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => ed('notes', e.target.value)} placeholder="Add internal notes…" />
            ) : (
              <Text whiteSpace="pre-wrap" color={booking.notes ? c.text : c.muted}>{booking.notes || 'No notes'}</Text>
            )}
          </Box>

          {/* Attribution / UTM */}
          {(booking.utmSource || booking.gclid || booking.referrer) && (
            <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border}>
              <Heading size="md" mb={4} color={c.text}>Attribution</Heading>
              <Grid templateColumns={{ base: '1fr', sm: 'repeat(2, 1fr)' }} gap={4}>
                {booking.utmSource && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Source</Text>
                    <Text fontWeight="medium" color={c.text}>{booking.utmSource}</Text>
                  </Box>
                )}
                {booking.utmMedium && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Medium</Text>
                    <Text fontWeight="medium" color={c.text}>{booking.utmMedium}</Text>
                  </Box>
                )}
                {booking.utmCampaign && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Campaign</Text>
                    <Text fontWeight="medium" color={c.text}>{booking.utmCampaign}</Text>
                  </Box>
                )}
                {booking.utmTerm && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Keyword</Text>
                    <Text fontWeight="medium" color={c.text}>{booking.utmTerm}</Text>
                  </Box>
                )}
                {booking.utmContent && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Content</Text>
                    <Text fontWeight="medium" color={c.text}>{booking.utmContent}</Text>
                  </Box>
                )}
                {booking.gclid && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Google Ads</Text>
                    <Badge colorPalette="green" size="sm">Google Ads Click</Badge>
                  </Box>
                )}
                {booking.landingPage && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Landing Page</Text>
                    <Text fontWeight="medium" color={c.text} fontSize="sm">{booking.landingPage}</Text>
                  </Box>
                )}
                {booking.referrer && (
                  <Box>
                    <Text fontSize="sm" color={c.muted}>Referrer</Text>
                    <Text fontWeight="medium" color={c.text} fontSize="sm">{booking.referrer}</Text>
                  </Box>
                )}
              </Grid>
            </Box>
          )}
        </VStack>
      </GridItem>

      {/* ═══ RIGHT: Actions ═══ */}
      <GridItem>
        <VStack align="stretch" gap={6}>
          {/* Status control */}
          {!isTerminal && nextStatuses.length > 0 && (
            <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.slideInRight('0.5s')}>
              <Heading size="md" mb={4} color={c.text}>Change Status</Heading>
              <VStack align="stretch" gap={2}>
                <Input
                  {...inputProps}
                  size="sm"
                  height="36px"
                  placeholder="Optional note…"
                  value={statusNote}
                  onChange={(e) => setStatusNote(e.target.value)}
                  mb={1}
                />
                {nextStatuses.filter((s) => s !== 'cancelled').map((status) => (
                  <Button
                    key={status}
                    size="sm"
                    variant="outline"
                    borderColor={c.border}
                    color={c.text}
                    _hover={{ borderColor: STATUS_COLORS[status] || c.accent, color: STATUS_COLORS[status] || c.accent }}
                    onClick={() => handleStatusChange(status)}
                    disabled={statusLoading}
                    width="100%"
                    minH="40px"
                    justifyContent="flex-start"
                    gap={2}
                  >
                    <Box w="8px" h="8px" borderRadius="full" bg={STATUS_COLORS[status] || c.muted} />
                    {statusLoading ? <Spinner size="xs" /> : `Move to ${STATUS_LABELS[status] || status}`}
                  </Button>
                ))}
                {statusError && <Text color="red.400" fontSize="sm">{statusError}</Text>}
              </VStack>

              {/* Cancel button — separate with confirmation */}
              {nextStatuses.includes('cancelled') && (
                <Box mt={4} pt={4} borderTop="1px solid" borderColor={c.border}>
                  {!showCancel ? (
                    <Button
                      size="sm"
                      variant="outline"
                      borderColor="red.500"
                      color="red.400"
                      _hover={{ bg: 'rgba(239,68,68,0.1)' }}
                      onClick={() => setShowCancel(true)}
                      width="100%"
                      minH="40px"
                    >
                      Cancel Booking
                    </Button>
                  ) : (
                    <VStack align="stretch" gap={2}>
                      <Text color="red.400" fontSize="sm" fontWeight="600">Are you sure? This cannot be undone.</Text>
                      {assignedDriver && <Text color="orange.300" fontSize="xs">The assigned driver will be notified of this cancellation.</Text>}
                      <Input
                        {...inputProps}
                        size="sm"
                        height="36px"
                        placeholder="Cancellation reason (required)…"
                        value={statusNote}
                        onChange={(e) => setStatusNote(e.target.value)}
                      />
                      <HStack>
                        <Button size="sm" bg="red.500" color="white" _hover={{ bg: 'red.600' }} onClick={() => handleStatusChange('cancelled')} disabled={statusLoading || !statusNote.trim()} flex={1}>
                          {statusLoading ? <Spinner size="xs" /> : 'Yes, Cancel'}
                        </Button>
                        <Button size="sm" variant="outline" borderColor={c.border} color={c.muted} onClick={() => setShowCancel(false)} flex={1}>
                          No, Go Back
                        </Button>
                      </HStack>
                    </VStack>
                  )}
                </Box>
              )}
            </Box>
          )}

          {(wheelNutConsentRequired || wheelNutConsent) && (
            <Box
              bg={c.card}
              p={6}
              borderRadius="md"
              borderWidth="1px"
              borderColor={wheelNutConsent ? 'rgba(34,197,94,0.45)' : 'rgba(249,115,22,0.45)'}
              style={anim.slideInRight('0.55s', '0.05s')}
            >
              <HStack justify="space-between" mb={3} align="start">
                <Box>
                  <Heading size="md" color={c.text}>Wheel Nut Consent</Heading>
                  <Text fontSize="sm" color={c.muted}>Wheel damage and locking nut extraction evidence</Text>
                </Box>
                <Badge colorPalette={wheelNutConsent ? 'green' : 'orange'}>
                  {wheelNutConsent ? 'Signed' : 'Required'}
                </Badge>
              </HStack>

              {wheelNutConsent ? (
                <VStack align="stretch" gap={3}>
                  <Box p={3} bg="rgba(34,197,94,0.1)" borderRadius="md">
                    <Text fontWeight="600" color="green.400">Customer declaration accepted</Text>
                    <Text fontSize="xs" color={c.muted}>
                      Signed {formatDate(wheelNutConsent.createdAt)} by {wheelNutConsent.customerName}
                    </Text>
                  </Box>
                  <VStack align="stretch" gap={2}>
                    <HStack justify="space-between">
                      <Text fontSize="sm" color={c.muted}>Vehicle</Text>
                      <Text fontSize="sm" fontWeight="600" color={c.text}>{wheelNutConsent.vehicleReg || booking.vehicleReg || '-'}</Text>
                    </HStack>
                    <HStack justify="space-between">
                      <Text fontSize="sm" color={c.muted}>Driver</Text>
                      <Text fontSize="sm" fontWeight="600" color={c.text}>{wheelNutConsent.driverName || assignedDriver?.name || '-'}</Text>
                    </HStack>
                    <HStack justify="space-between" align="start">
                      <Text fontSize="sm" color={c.muted}>GPS</Text>
                      <Text fontSize="sm" fontWeight="600" color={c.text} textAlign="right">
                        {wheelNutConsent.gpsLat && wheelNutConsent.gpsLng
                          ? `${Number(wheelNutConsent.gpsLat).toFixed(5)}, ${Number(wheelNutConsent.gpsLng).toFixed(5)}`
                          : '-'}
                      </Text>
                    </HStack>
                    <HStack justify="space-between">
                      <Text fontSize="sm" color={c.muted}>Email</Text>
                      <Text fontSize="sm" fontWeight="600" color={c.text}>{wheelNutConsent.emailStatus.replace(/_/g, ' ')}</Text>
                    </HStack>
                  </VStack>
                  <Button asChild bg={c.accent} color="#09090B" _hover={{ bg: c.accentHover }} minH="42px">
                    <a href={wheelNutConsent.pdfUrl} target="_blank" rel="noopener noreferrer">
                      Download PDF
                    </a>
                  </Button>
                  {wheelNutConsent.signatureUrl && (
                    <Button asChild variant="outline" borderColor={c.border} color={c.text} minH="38px">
                      <a href={wheelNutConsent.signatureUrl} target="_blank" rel="noopener noreferrer">
                        View Signature PNG
                      </a>
                    </Button>
                  )}
                  {wheelNutConsent.emailError && (
                    <Text fontSize="xs" color="red.400">{wheelNutConsent.emailError}</Text>
                  )}
                </VStack>
              ) : (
                <VStack align="stretch" gap={3}>
                  <Box p={3} bg="rgba(249,115,22,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(249,115,22,0.35)">
                    <Text fontWeight="600" color="orange.300">Awaiting customer signature</Text>
                    <Text fontSize="xs" color={c.muted}>
                      Complete Job should remain blocked in the driver app until a valid signature is recorded.
                    </Text>
                  </Box>
                  {booking.wheelNutConsentRequiredAt && (
                    <Text fontSize="xs" color={c.muted}>
                      Required {formatDate(booking.wheelNutConsentRequiredAt)}
                      {booking.wheelNutConsentReason ? ` - ${booking.wheelNutConsentReason.replace(/_/g, ' ')}` : ''}
                    </Text>
                  )}
                </VStack>
              )}
            </Box>
          )}

          {/* Driver assignment */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.slideInRight('0.6s', '0.1s')}>
            <Heading size="md" mb={4} color={c.text}>Driver Assignment</Heading>
            {assignedDriver ? (
              <Box mb={4} p={3} bg="rgba(34,197,94,0.1)" borderRadius="md">
                <HStack justify="space-between" align="start">
                  <Box>
                    <Text fontWeight="medium" color={c.text}>{assignedDriver.name}</Text>
                    {assignedDriver.email && <Text fontSize="sm" color={c.muted}>{assignedDriver.email}</Text>}
                    {assignedDriver.phone && <Text fontSize="sm" color={c.muted}>{assignedDriver.phone}</Text>}
                  </Box>
                  {canAssign && !driverActive && (
                    <Button
                      size="xs"
                      variant="outline"
                      borderColor="red.500"
                      color="red.400"
                      _hover={{ bg: 'rgba(239,68,68,0.1)' }}
                      onClick={() => {
                        if (driverAccepted && !confirm('This driver has already ACCEPTED the job. Are you sure you want to remove them?')) return;
                        handleRemoveDriver();
                      }}
                      disabled={removeDriverLoading}
                    >
                      {removeDriverLoading ? <Spinner size="xs" /> : 'Remove'}
                    </Button>
                  )}
                </HStack>
                {driverAccepted && <Badge colorPalette="green" size="sm" mt={2}>Accepted</Badge>}
                {!driverAccepted && booking.status === 'driver_assigned' && <Badge colorPalette="yellow" size="sm" mt={2}>Awaiting Acceptance</Badge>}
                <Box mt={2}>
                  <DriverSituationBadge situation={driverSituation} showReason />
                </Box>
              </Box>
            ) : (
              <Text color={c.muted} mb={4}>No driver assigned</Text>
            )}

            {/* Mode toggle: AI / Manual */}
            <HStack gap={2} mb={4}>
              <Button
                size="sm"
                flex={1}
                variant={driverViewMode === 'ai' ? 'solid' : 'outline'}
                bg={driverViewMode === 'ai' ? c.accent : 'transparent'}
                color={driverViewMode === 'ai' ? '#09090B' : c.muted}
                borderColor={c.border}
                _hover={{ bg: driverViewMode === 'ai' ? c.accentHover : c.surface }}
                onClick={() => setDriverViewMode('ai')}
              >
                AI Recommended
              </Button>
              <Button
                size="sm"
                flex={1}
                variant={driverViewMode === 'manual' ? 'solid' : 'outline'}
                bg={driverViewMode === 'manual' ? c.accent : 'transparent'}
                color={driverViewMode === 'manual' ? '#09090B' : c.muted}
                borderColor={c.border}
                _hover={{ bg: driverViewMode === 'manual' ? c.accentHover : c.surface }}
                onClick={() => setDriverViewMode('manual')}
              >
                All Drivers
              </Button>
            </HStack>

            {/* AI Recommended view */}
            {driverViewMode === 'ai' && (
              <>
                {aiLoading ? (
                  <HStack justify="center" py={4}>
                    <Spinner size="sm" color={c.accent} />
                    <Text fontSize="sm" color={c.muted}>AI analysing drivers...</Text>
                  </HStack>
                ) : rankedDrivers.length > 0 ? (
                  <VStack align="stretch" gap={3} mb={3}>
                    {recommendation && <Text fontSize="sm" color={c.accent} fontWeight="600">{recommendation}</Text>}
                    {rankedDrivers.map((driver, idx) => {
                      const isSelected = selectedDriverId === driver.driverId;
                      const scoreColor = driver.score > 70 ? 'green' : driver.score >= 40 ? 'orange' : 'gray';
                      return (
                        <Box
                          key={driver.driverId}
                          p={3}
                          bg={isSelected ? 'rgba(249,115,22,0.1)' : c.surface}
                          borderRadius="md"
                          borderWidth="2px"
                          borderColor={isSelected ? c.accent : c.border}
                          cursor={canAssign ? 'pointer' : 'default'}
                          onClick={() => canAssign && setSelectedDriverId(driver.driverId)}
                          _hover={canAssign ? { borderColor: c.accent } : {}}
                        >
                          <HStack justify="space-between" mb={1}>
                            <HStack gap={2}>
                              <Text fontWeight="600" color={c.text}>{driver.name}</Text>
                              {idx === 0 && <Badge colorPalette="orange" size="sm">RECOMMENDED</Badge>}
                            </HStack>
                            <Badge colorPalette={scoreColor} size="sm" variant="solid">{driver.score}/100</Badge>
                          </HStack>
                          <Text fontSize="xs" color={c.muted}>{driver.reason}</Text>
                          <HStack gap={4} mt={1}>
                            <Text fontSize="xs" color={c.muted}>{driver.distanceToCustomer} mi away</Text>
                            <Text fontSize="xs" color={c.muted}>{driver.activeJobsToday} jobs today</Text>
                          </HStack>
                        </Box>
                      );
                    })}
                    {aiPowered && <Text fontSize="xs" color={c.muted} textAlign="center">Ranked by Groq AI</Text>}
                  </VStack>
                ) : (
                  <Text fontSize="sm" color={c.muted} mb={3}>No AI suggestions available</Text>
                )}
              </>
            )}

            {/* Manual / All Drivers view */}
            {driverViewMode === 'manual' && (
              <VStack align="stretch" gap={2} mb={3}>
                {availableDrivers.length > 0 ? (
                  availableDrivers.map((driver) => {
                    const isSelected = selectedDriverId === driver.id;
                    const aiMatch = rankedDrivers.find((r) => r.driverId === driver.id);
                    return (
                      <Box
                        key={driver.id}
                        p={3}
                        bg={isSelected ? 'rgba(249,115,22,0.1)' : c.surface}
                        borderRadius="md"
                        borderWidth="2px"
                        borderColor={isSelected ? c.accent : c.border}
                        cursor={canAssign ? 'pointer' : 'default'}
                        onClick={() => canAssign && setSelectedDriverId(driver.id)}
                        _hover={canAssign ? { borderColor: c.accent } : {}}
                      >
                        <HStack justify="space-between">
                          <Box>
                            <Text fontWeight="600" color={c.text}>{driver.name}</Text>
                            {driver.email && <Text fontSize="xs" color={c.muted}>{driver.email}</Text>}
                            {driver.phone && <Text fontSize="xs" color={c.muted}>{driver.phone}</Text>}
                          </Box>
                          <VStack gap={1} align="end">
                            {driver.isOnline != null && (() => {
                              const p = getDriverPresenceState(
                                { isOnline: driver.isOnline ?? false, locationAt: driver.locationAt ?? null, status: driver.status ?? null },
                                null,
                              );
                              return (
                                <Badge colorPalette={PRESENCE_COLORS[p]} size="sm">
                                  {PRESENCE_LABELS[p]}
                                </Badge>
                              );
                            })()}
                            {aiMatch && (
                              <Badge colorPalette={aiMatch.score > 70 ? 'green' : aiMatch.score >= 40 ? 'orange' : 'gray'} size="sm" variant="outline">
                                AI {aiMatch.score}/100
                              </Badge>
                            )}
                          </VStack>
                        </HStack>
                      </Box>
                    );
                  })
                ) : (
                  <Text fontSize="sm" color={c.muted}>No drivers registered</Text>
                )}
              </VStack>
            )}

            {/* Assign button — only when assignment is allowed */}
            {canAssign && (
              <>
                <Button onClick={handleAssignDriver} disabled={!selectedDriverId || assignLoading} width="100%" minH="48px" bg={c.accent} color="#09090B" _hover={{ bg: c.accentHover }}>
                  {assignLoading ? <HStack gap={2}><Spinner size="sm" /><Text>Assigning…</Text></HStack> : (assignedDriver ? 'Reassign Driver' : 'Assign Driver')}
                </Button>
                {assignError && <Text color="red.400" fontSize="sm" mt={2}>{assignError}</Text>}
              </>
            )}
          </Box>

          {/* Job Management — lifecycle timeline + driver tracking */}
          {booking.assignedAt && (
            <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border}>
              <Heading size="md" mb={4} color={c.text}>Job Management</Heading>

              {/* Driver tracking info */}
              {assignedDriver && (
                <Box mb={4} p={3} bg={c.surface} borderRadius="md">
                  <HStack justify="space-between" mb={2}>
                    <Text fontSize="sm" fontWeight="600" color={c.text}>Driver Status</Text>
                  {assignedDriver && (() => {
                    const p = getDriverPresenceState(
                      { isOnline: assignedDriver.isOnline ?? false, locationAt: assignedDriver.locationAt ?? null, status: assignedDriver.status ?? null },
                      // If the booking is active, pass it as context
                      ['driver_assigned', 'en_route', 'arrived', 'in_progress'].includes(booking.status) ? { status: booking.status } : null,
                    );
                    return (
                      <Badge colorPalette={PRESENCE_COLORS[p]} size="sm">
                        {PRESENCE_LABELS[p]}
                      </Badge>
                    );
                  })()}
                  </HStack>
                  {assignedDriver.currentLat && assignedDriver.currentLng && (
                    <Text fontSize="xs" color={c.muted}>
                      Last GPS: {Number(assignedDriver.currentLat).toFixed(4)}, {Number(assignedDriver.currentLng).toFixed(4)}
                      {assignedDriver.locationAt && ` (${formatRelative(assignedDriver.locationAt)})`}
                    </Text>
                  )}
                  <DriverSituationSummary situation={driverSituation} />
                </Box>
              )}

              {/* Acceptance status */}
              {booking.status === 'driver_assigned' && !booking.acceptedAt && (
                <Box mb={4} p={3} bg="rgba(234,179,8,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(234,179,8,0.3)">
                  <Text fontSize="sm" fontWeight="600" color="#EAB308">Awaiting Driver Acceptance</Text>
                  {booking.acceptanceDeadline && (
                    <Text fontSize="xs" color={c.muted}>
                      Deadline: {formatDate(booking.acceptanceDeadline)}
                      {new Date(booking.acceptanceDeadline) < new Date() && (
                        <Text as="span" color="red.400" fontWeight="bold"> — OVERDUE</Text>
                      )}
                    </Text>
                  )}
                </Box>
              )}
              {booking.acceptedAt && (
                <Box mb={4} p={3} bg="rgba(34,197,94,0.1)" borderRadius="md" borderWidth="1px" borderColor="rgba(34,197,94,0.3)">
                  <Text fontSize="sm" fontWeight="600" color="green.400">Driver Accepted</Text>
                  <Text fontSize="xs" color={c.muted}>
                    Accepted {formatDate(booking.acceptedAt)}
                    {booking.assignedAt && ` (${formatDuration(booking.assignedAt, booking.acceptedAt)} after assignment)`}
                  </Text>
                </Box>
              )}

              {/* Lifecycle timeline */}
              <VStack align="stretch" gap={0} mt={2}>
                <TimelineRow label="Assigned" time={booking.assignedAt} active />
                <TimelineRow label="Accepted" time={booking.acceptedAt} prev={booking.assignedAt} />
                <TimelineRow label="En Route" time={booking.enRouteAt} prev={booking.acceptedAt || booking.assignedAt} />
                <TimelineRow label="Arrived" time={booking.arrivedAt} prev={booking.enRouteAt} />
                <TimelineRow label="In Progress" time={booking.inProgressAt} prev={booking.arrivedAt} />
                <TimelineRow label="Completed" time={booking.completedAt} prev={booking.inProgressAt} />
              </VStack>

              {/* Total journey duration */}
              {booking.completedAt && booking.assignedAt && (
                <Box mt={4} pt={3} borderTop="1px solid" borderColor={c.border}>
                  <HStack justify="space-between">
                    <Text fontSize="sm" fontWeight="600" color={c.text}>Total Duration</Text>
                    <Text fontSize="sm" fontWeight="bold" color={c.accent}>
                      {formatDuration(booking.assignedAt, booking.completedAt)}
                    </Text>
                  </HStack>
                  {booking.enRouteAt && booking.arrivedAt && (
                    <HStack justify="space-between" mt={1}>
                      <Text fontSize="xs" color={c.muted}>Travel Time</Text>
                      <Text fontSize="xs" color={c.muted}>{formatDuration(booking.enRouteAt, booking.arrivedAt)}</Text>
                    </HStack>
                  )}
                  {booking.inProgressAt && booking.completedAt && (
                    <HStack justify="space-between" mt={1}>
                      <Text fontSize="xs" color={c.muted}>Work Time</Text>
                      <Text fontSize="xs" color={c.muted}>{formatDuration(booking.inProgressAt, booking.completedAt)}</Text>
                    </HStack>
                  )}
                </Box>
              )}
            </Box>
          )}

          {/* Refund */}
          {canRefund && (
            <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border}>
              <Heading size="md" mb={2} color={c.text}>Process Refund</Heading>
              <Text fontSize="sm" color={c.muted} mb={4}>
                {booking.status === 'cancelled_refund_pending'
                  ? 'This booking is waiting for its refund. Run it again to finish.'
                  : refundCancelsJob
                    ? 'Refunds the card payments (including any deposit) and cancels this booking. The customer and any assigned driver are told.'
                    : booking.status === 'completed'
                      ? 'Refunds the card payments on this completed job. The job stays on record as completed.'
                      : 'Refunds whatever is still held on this booking\'s card payments.'}
              </Text>
              <Input
                {...inputProps}
                type="number"
                step="0.01"
                min={0}
                inputMode="decimal"
                placeholder="Amount in £ (leave blank to refund everything)"
                aria-label="Refund amount in pounds"
                value={refundAmount}
                onChange={(e) => { setRefundAmount(e.target.value); setRefundRequestId(crypto.randomUUID()); }}
                mb={3}
              />
              <Textarea {...textareaProps} placeholder="Reason for refund…" value={refundReason} onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setRefundReason(e.target.value)} mb={3} rows={3} />
              <Button colorPalette="red" onClick={handleRefund} disabled={refundLoading} width="100%" minH="48px">
                {refundLoading
                  ? <HStack gap={2}><Spinner size="sm" /><Text>Processing…</Text></HStack>
                  : refundAmount.trim() ? `Refund £${refundAmount.trim()}` : 'Refund Everything Paid by Card'}
              </Button>
              {refundError && <Text color="red.400" fontSize="sm" mt={2}>{refundError}</Text>}
            </Box>
          )}

          {/* Booking timeline */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border}>
            <Heading size="md" mb={4} color={c.text}>Booking Timeline</Heading>
            {statusHistory.length > 0 ? (
              <VStack align="stretch" gap={3}>
                {statusHistory.map((item) => (
                  <Box key={item.id} pl={4} borderLeft="2px solid" borderColor={STATUS_COLORS[item.toStatus] || c.border}>
                    <Text fontWeight="medium" color={c.text}>{item.action}</Text>
                    <Text fontSize="sm" color={c.muted}>
                      {formatDate(item.createdAt)}
                      {item.actorDisplayName && ` by ${item.actorDisplayName}`}
                    </Text>
                    {item.description && <Text fontSize="sm" color={c.muted} mt={1}>{item.description}</Text>}
                  </Box>
                ))}
              </VStack>
            ) : (
              <Text color={c.muted}>No booking timeline</Text>
            )}
          </Box>
        </VStack>
      </GridItem>
    </Grid>

    {/* ═══ Admin ↔ Driver Chat ═══ */}
    {assignedDriver && (
      <Box mt={4}>
        <ChatWidget
          bookingId={booking.id}
          bookingRef={booking.refNumber}
          channel="admin_driver"
          currentUserId={currentUserId}
          currentUserRole={currentUserRole}
          showAdminControls
          defaultCollapsed
        />
      </Box>
    )}

    {/* ═══ Customer ↔ Admin Chat ═══ */}
    <Box mt={4}>
      <ChatWidget
        bookingId={booking.id}
        bookingRef={booking.refNumber}
        channel="customer_admin"
        currentUserId={currentUserId}
        currentUserRole={currentUserRole}
        showAdminControls
        defaultCollapsed
      />
    </Box>
    </>
  );
}
