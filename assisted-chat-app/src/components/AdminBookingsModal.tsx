import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { api, getApiContextRevision } from '@/lib/api';
import { downloadInvoicePdfToDevice } from '@/lib/invoice-download';
import { AppButton, StatusBanner } from './ui';
import { colors, fontSize, radius, sectionTones, space } from './theme';
import { DriverLocationShareActions } from '@/components/tracking/DriverLocationShareActions';
import { CopyAddressButton } from './CopyAddressButton';
import { copyToClipboard } from '@/lib/clipboard';
import { FlashOverlay } from './ui/FlashOverlay';
import { LoadingSpinner } from './ui/LoadingSpinner';
import { BookingOperationsCard } from './BookingOperationsCard';
import { formatBookingSchedule } from '@/lib/booking-schedule';
import { CopyCoordinatesButton } from './CopyCoordinatesButton';
import { formatBookingCoordinatesForCopy } from '@/lib/booking-coordinates';
import { InvoicePresentationEditor, type InvoicePresentationEditorHandle } from './invoices/InvoicePresentationEditor';
import { ModalSafeAreaView } from './layout/ModalSafeAreaView';
import { BookingTypeTag, bookingTypeEdge, isLiveBookingStatus } from './ui/BookingTypeTag';
import { londonToday, shiftDate } from '@/lib/routes';
import { amountDueAtCompletion, completionPaymentRequest, type CompletionPaymentAnswer } from '@/lib/complete-job-payment';
import { customerDisplayName, isPlaceholderCustomerName, PLACEHOLDER_CUSTOMER_NAME } from '@/lib/optional-customer-fields';

// ── Types ──────────────────────────────────────────────────────────────────

interface MobileListItem {
  id: string;
  refNumber: string;
  sourceApp: string;
  sourceLabel: string;
  externalReference: string | null;
  status: string;
  bookingType: string;
  serviceType: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  scheduledAt: string | null;
  totalAmount: string;
  createdAt: string | null;
  driverId: string | null;
  driverName: string | null;
  utmMedium?: string | null;
  gclid?: string | null;
  utmCampaign?: string | null;
  /** Present once the server carries the route-planning release. */
  specialOrder?: boolean;
  adSource?: string | null;
  paymentLabel?: string;
  paymentTone?: 'success' | 'warning' | 'danger' | 'neutral';
}

interface MobileListResponse {
  items: MobileListItem[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
}

interface MobileTyre {
  id: string;
  quantity: number;
  unitPrice: string;
  service: string;
  brand: string | null;
  pattern: string | null;
  sizeDisplay: string | null;
}

interface MobileStatusHistoryEntry {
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

interface MobileBookingInformation {
  createdBy: string;
  createdByUserId: string | null;
  createdAt: string | null;
  lastUpdatedBy: string;
  lastUpdatedByUserId: string | null;
  lastUpdatedAt: string | null;
  currentAssignedAdmin?: string | null;
}

interface MobileAssignedDriver {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  status: string | null;
  isOnline: boolean | null;
}

interface MobileAvailableDriver {
  id: string;
  name: string;
  isOnline: boolean | null;
  status: string | null;
}

interface MobileBooking {
  id: string;
  refNumber: string;
  sourceApp: string;
  sourceLabel: string;
  externalReference: string | null;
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
  tyreDisplayLines?: string[];
  tyreLineSource?: string;
  vehicleReg: string | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  lockingNutStatus: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  scheduledAt: string | null;
  subtotal: string;
  vatAmount: string;
  totalAmount: string;
  stripePiId: string | null;
  paymentType: string | null;
  notes: string | null;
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
  enRouteAt: string | null;
  arrivedAt: string | null;
  inProgressAt: string | null;
  completedAt: string | null;
}

interface MobileDetailResponse {
  booking: MobileBooking;
  bookingInformation: MobileBookingInformation;
  tyres: MobileTyre[];
  statusHistory: MobileStatusHistoryEntry[];
  assignedDriver: MobileAssignedDriver | null;
  availableDrivers: MobileAvailableDriver[];
  validNextStatuses: string[];
  paymentSummary?: {
    state: string;
    label: string;
    methodLabel: string;
    paidVia: string | null;
    paidPence: number | null;
    totalPence: number | null;
    isFullyPaid?: boolean;
  };
  invoice: {
    id: string;
    invoiceNumber: string;
    status: string;
    totalAmount: string | null;
  } | null;
}

interface RankedDriver {
  driverId: string;
  name: string;
  score: number;
  reason: string;
  distanceToCustomer: number;
  activeJobsToday: number;
}

interface Props {
  visible: boolean;
  onClose: () => void;
  initialRefNumber?: string | null;
  initialSourceApp?: string | null;
}

// ── Constants ──────────────────────────────────────────────────────────────

const TERMINAL_STATUSES = new Set([
  'completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending',
]);

const DRIVER_LOCATION_SHARE_STATUSES = new Set([
  'assigned', 'driver_assigned', 'en_route', 'arrived', 'on_site', 'in_progress',
]);

const ONE_STEP_COMPLETE_STATUSES = new Set([
  'paid',
  'deposit_paid',
  'driver_assigned',
  'en_route',
  'arrived',
  'in_progress',
]);

const STATUS_OPTIONS = [
  { value: 'all', label: 'All statuses' },
  { value: 'awaiting_payment', label: 'Awaiting Payment' },
  { value: 'draft', label: 'Draft' },
  { value: 'pending_payment', label: 'Pending Payment' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'assigned', label: 'Assigned' },
  { value: 'driver_assigned', label: 'Driver Assigned' },
  { value: 'en_route', label: 'En Route' },
  { value: 'arrived', label: 'Arrived' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'refunded', label: 'Refunded' },
];

const STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  pending_payment: 'Pending Payment',
  awaiting_payment: 'Awaiting Payment',
  pricing_ready: 'Pricing Ready',
  paid: 'Paid',
  payment_failed: 'Payment Failed',
  confirmed: 'Confirmed',
  assigned: 'Assigned',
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
  draft: colors.muted,
  pending_payment: colors.warning,
  awaiting_payment: colors.warning,
  pricing_ready: colors.muted,
  paid: colors.success,
  payment_failed: colors.danger,
  confirmed: '#FDBA74',
  assigned: '#C4B5FD',
  driver_assigned: '#FDBA74',
  en_route: '#FDBA74',
  arrived: '#FDBA74',
  in_progress: colors.accent,
  completed: colors.success,
  cancelled: colors.danger,
  cancelled_refund_pending: colors.danger,
  refunded: colors.danger,
  refunded_partial: colors.danger,
};

const SERVICE_LABELS: Record<string, string> = {
  tyre_replacement: 'Tyre Replacement',
  puncture_repair: 'Puncture Repair',
  locking_nut_removal: 'Locking Nut Removal',
};

const SERVICE_OPTIONS = [
  { value: 'tyre_replacement', label: 'Tyre Replacement' },
  { value: 'puncture_repair', label: 'Puncture Repair' },
  { value: 'locking_nut_removal', label: 'Locking Nut Removal' },
];

const BOOKING_TYPE_OPTIONS = [
  { value: 'emergency', label: 'Emergency' },
  { value: 'scheduled', label: 'Scheduled' },
];

const LOCKING_NUT_OPTIONS = [
  { value: 'standard', label: 'Standard (N/A)' },
  { value: 'has_key', label: 'Has Key' },
  { value: 'no_key', label: 'No Key' },
];

const SOURCE_OPTIONS = [
  { value: 'all', label: 'All projects' },
  { value: 'tyre_rescue', label: 'Tyre Rescue' },
  { value: 'tyrerepair_uk', label: 'TyreRepair UK' },
  { value: 'fitmytyre', label: 'FitMyTyre' },
  { value: 'duke_street_tyres', label: 'Duke Street Tyres' },
  { value: 'tyrehawk_mobile', label: 'TyreHawk Mobile' },
  { value: 'tyresos', label: 'TyreSOS' },
  { value: 'edinburgh_tyre_fitting', label: 'Edinburgh Tyre Fitting' },
  { value: '247_mobile_tyres_glasgow', label: '247 Mobile Tyres Glasgow' },
  { value: 'kerbside_tyres', label: 'Kerbside Tyres' },
];

const TYPE_OPTIONS = [
  { value: 'all', label: 'All types' },
  { value: 'emergency', label: 'Emergency' },
  { value: 'scheduled', label: 'Scheduled' },
];

// Filters on the day of the visit, not the day the booking was made.
const VISIT_OPTIONS = [
  { value: 'any', label: 'Any visit day' },
  { value: 'today', label: 'Visit today' },
  { value: 'tomorrow', label: 'Visit tomorrow' },
  { value: 'week', label: 'Visit in 7 days' },
];

interface ExtraFilters {
  bookingType: string;
  visitDay: string;
}

const NO_EXTRA_FILTERS: ExtraFilters = { bookingType: 'all', visitDay: 'any' };

const PAYMENT_TONE_COLOR: Record<string, string> = {
  success: colors.success,
  warning: colors.warning,
  danger: colors.danger,
  neutral: colors.muted,
};

const DATE_FMT = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Europe/London',
});

// ── Helpers ────────────────────────────────────────────────────────────────

function formatDate(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return DATE_FMT.format(d);
}

function formatCurrency(amount: string): string {
  const n = parseFloat(amount);
  if (!Number.isFinite(n)) return amount;
  return `£${n.toFixed(2)}`;
}

function getTrafficChannel(item: Pick<MobileListItem, 'gclid' | 'utmMedium' | 'utmCampaign'>): { label: string; color: string } | null {
  if (item.gclid || (item.utmMedium ?? '').toLowerCase() === 'cpc') return { label: '📢 Google Ads', color: '#FBBC04' };
  if ((item.utmMedium ?? '').toLowerCase() === 'paid') return { label: '💰 Paid', color: '#FBBC04' };
  if (item.utmCampaign) return { label: '📣 Campaign', color: colors.accent };
  return null;
}

function exportBookingsToCSV(items: MobileListItem[]): string {
  const headers = ['Ref', 'Status', 'Customer', 'Phone', 'Service', 'Type', 'Amount', 'Driver', 'Source', 'Channel', 'Created'];
  const rows = items.map((it) => {
    const ch = getTrafficChannel(it);
    return [
      it.refNumber,
      it.status,
      it.customerName,
      it.customerPhone,
      it.serviceType,
      it.bookingType,
      it.totalAmount,
      it.driverName ?? '',
      it.sourceLabel,
      ch?.label.replace(/[^\w\s]/g, '') ?? 'Direct',
      it.createdAt ?? '',
    ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',');
  });
  return [headers.join(','), ...rows].join('\n');
}

function isExternalSource(sourceApp?: string | null, externalReference?: string | null): boolean {
  return Boolean(externalReference?.trim()) || Boolean(sourceApp && sourceApp !== 'tyre_rescue');
}

function formatSourceReference(sourceLabel?: string | null, externalReference?: string | null): string | null {
  if (!externalReference?.trim()) return null;
  const label = sourceLabel?.trim() || 'External app';
  return `${label} reference ${externalReference.trim()}`;
}

function buildListPath(
  page: number,
  status: string,
  sourceApp: string,
  search: string,
  dateFrom: string,
  dateTo: string,
  extra: ExtraFilters = NO_EXTRA_FILTERS,
  day: string | null = null,
): string {
  const params = new URLSearchParams({ page: String(page) });
  if (day) {
    // Today's tab: made today or visited today, the whole day on one page.
    params.set('day', day);
    params.set('perPage', '100');
  }
  if (status && status !== 'all') params.set('status', status);
  if (sourceApp && sourceApp !== 'all') params.set('sourceApp', sourceApp);
  if (search.trim()) params.set('search', search.trim());
  if (dateFrom) params.set('dateFrom', dateFrom);
  if (dateTo) params.set('dateTo', dateTo);
  if (extra.bookingType !== 'all') params.set('bookingType', extra.bookingType);
  if (extra.visitDay !== 'any') {
    const today = londonToday();
    const from = extra.visitDay === 'tomorrow' ? shiftDate(today, 1) : today;
    params.set('scheduledFrom', from);
    params.set('scheduledTo', extra.visitDay === 'week' ? shiftDate(today, 6) : from);
  }
  return `/api/mobile/admin/bookings?${params.toString()}`;
}

// ── Sub-components ─────────────────────────────────────────────────────────

function StatusBadge({ status }: { status: string }) {
  const color = STATUS_COLORS[status] ?? colors.muted;
  return (
    <View style={[styles.badge, { borderColor: color }]}>
      <Text style={[styles.badgeText, { color }]} numberOfLines={1}>
        {STATUS_LABELS[status] ?? status}
      </Text>
    </View>
  );
}

function DetailRow({ label, value, selectable = false }: { label: string; value: string | null | undefined; selectable?: boolean }) {
  if (!value) return null;
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text selectable={selectable} style={styles.detailValue}>{value}</Text>
    </View>
  );
}

/** Payment state → traffic-light colour for the key-facts tile. */
export function paymentFactColor(state?: string | null, isFullyPaid?: boolean): string {
  if (isFullyPaid || state === 'paid') return colors.success;
  if (state === 'failed') return colors.danger;
  if (state === 'unknown' || !state) return colors.muted;
  return colors.warning;
}

function KeyFact({ testID, label, value, color, wide = false, flash = false, detail }: {
  testID: string;
  label: string;
  value: string;
  color: string;
  wide?: boolean;
  /** Pulses the tile so an urgent booking cannot be missed. */
  flash?: boolean;
  detail?: string | null;
}) {
  const [status, setStatus] = useState<'ok' | 'err' | null>(null);
  useEffect(() => { setStatus(null); }, [value]);
  useEffect(() => {
    if (!status) return undefined;
    const timer = setTimeout(() => setStatus(null), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    try { setStatus((await copyToClipboard(value)) ? 'ok' : 'err'); } catch { setStatus('err'); }
  };
  return (
    <Pressable
      testID={testID}
      onPress={() => { void copy(); }}
      accessibilityRole="button"
      accessibilityLabel={`Copy ${label.toLowerCase()}`}
      accessibilityHint="Copies this value."
      style={({ pressed }) => [styles.keyFact, wide && styles.keyFactWide, { borderColor: `${color}66`, backgroundColor: `${color}${pressed ? '33' : '1A'}` }]}
    >
      {flash ? <FlashOverlay color={color} /> : null}
      <View style={[styles.keyFactBar, { backgroundColor: color }]} />
      <View style={styles.keyFactBody}>
        <View style={styles.keyFactHead}>
          <Text style={[styles.keyFactLabel, { color }]} numberOfLines={1}>{label}</Text>
          <Text style={[styles.keyFactCopy, { color: status === 'err' ? colors.danger : color }]}>
            {status === 'ok' ? 'Copied ✓' : status === 'err' ? 'Copy failed' : 'Tap to copy'}
          </Text>
        </View>
        <Text style={styles.keyFactValue}>{value}</Text>
        {detail ? <Text style={[styles.keyFactDetail, { color }]}>{detail}</Text> : null}
      </View>
    </Pressable>
  );
}

function KeyFacts({ booking, paymentSummary }: { booking: MobileBooking; paymentSummary: MobileDetailResponse['paymentSummary'] }) {
  const sizes = (booking.tyreDisplayLines ?? []).length > 0
    ? (booking.tyreDisplayLines ?? []).join('\n')
    : booking.tyreSizeDisplay;
  const external = isExternalSource(booking.sourceApp, booking.externalReference);
  const source = external ? (booking.sourceLabel || 'External app') : 'Tyre Rescue';
  const sourceValue = external && booking.externalReference?.trim() ? `${source} · ${booking.externalReference.trim()}` : source;
  const paymentText = paymentSummary?.label ?? booking.paymentType ?? 'Unknown';
  const emergency = booking.bookingType !== 'scheduled';
  const scheduleText = emergency ? null : formatBookingSchedule({ bookingType: 'scheduled', scheduledAt: booking.scheduledAt });
  const quantity = booking.quantity > 0 ? ` × ${booking.quantity}` : '';
  return (
    <View style={styles.keyFacts} testID="booking-key-facts">
      <KeyFact
        testID="booking-key-type"
        label="BOOKING TYPE"
        wide
        flash={emergency && isLiveBookingStatus(booking.status)}
        color={emergency ? colors.danger : sectionTones.people}
        value={emergency ? 'URGENT · Emergency call-out' : 'SCHEDULED · Booked visit'}
        detail={emergency ? 'Needs a driver as soon as possible' : (scheduleText ? `Visit: ${scheduleText}` : 'Visit time not set')}
      />
      <KeyFact testID="booking-key-tyre" label="TYRE SIZE" value={sizes ? `${sizes}${(booking.tyreDisplayLines ?? []).length > 0 ? '' : quantity}` : 'Not given'} color={sectionTones.insights} />
      <KeyFact
        testID="booking-key-payment"
        label="PAYMENT"
        value={paymentSummary?.methodLabel ? `${paymentText} · ${paymentSummary.methodLabel}` : paymentText}
        color={paymentFactColor(paymentSummary?.state, paymentSummary?.isFullyPaid)}
      />
      <KeyFact testID="booking-key-source" label="BOOKING SOURCE" value={sourceValue} color={external ? sectionTones.dispatch : sectionTones.job} />
      <KeyFact testID="booking-key-address" label="ADDRESS" value={booking.addressLine || 'No address'} color={sectionTones.people} wide />
    </View>
  );
}

function SectionTitle({ title }: { title: string }) {
  return <Text style={styles.sectionTitle}>{title}</Text>;
}

function OptionPicker({
  value,
  options,
  onChange,
  disabled = false,
}: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value) ?? options[0];
  return (
    <>
      <Pressable
        onPress={() => {
          if (!disabled) setOpen(true);
        }}
        style={({ pressed }) => [
          styles.pickerButton,
          pressed && !disabled && styles.pickerButtonPressed,
          disabled && styles.pickerButtonDisabled,
        ]}
      >
        <Text style={styles.pickerText} numberOfLines={1}>{current?.label ?? value}</Text>
        <Text style={styles.pickerChevron}>▾</Text>
      </Pressable>
      <Modal visible={open && !disabled} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.pickerBackdrop} onPress={() => setOpen(false)}>
          <View style={styles.pickerSheet}>
            <ScrollView>
              {options.map((opt) => (
                <Pressable
                  key={opt.value}
                  onPress={() => { onChange(opt.value); setOpen(false); }}
                  style={({ pressed }) => [
                    styles.pickerOption,
                    opt.value === value && styles.pickerOptionSelected,
                    pressed && styles.pickerOptionPressed,
                  ]}
                >
                  <Text style={[styles.pickerOptionText, opt.value === value && styles.pickerOptionTextSelected]}>
                    {opt.label}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>
    </>
  );
}

// ── Detail View ────────────────────────────────────────────────────────────

type ActionMode = null | 'status' | 'edit' | 'assign' | 'refund' | 'invoice';

function BookingDetailView({
  refNumber,
  onBack,
  invoiceEditorRef,
}: {
  refNumber: string;
  onBack: () => void;
  invoiceEditorRef: RefObject<InvoicePresentationEditorHandle | null>;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<MobileDetailResponse | null>(null);
  const [action, setAction] = useState<ActionMode>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [invoiceLoading, setInvoiceLoading] = useState(false);

  // Status change
  const [statusNote, setStatusNote] = useState('');

  // Edit fields
  const [editName, setEditName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editVehicleReg, setEditVehicleReg] = useState('');
  const [editVehicleMake, setEditVehicleMake] = useState('');
  const [editVehicleModel, setEditVehicleModel] = useState('');
  const [editServiceType, setEditServiceType] = useState('tyre_replacement');
  const [editBookingType, setEditBookingType] = useState('emergency');
  const [editTyreSize, setEditTyreSize] = useState('');
  const [editQty, setEditQty] = useState('');
  const [editLockingNut, setEditLockingNut] = useState('standard');
  const [editScheduledAt, setEditScheduledAt] = useState('');
  const [editSubtotal, setEditSubtotal] = useState('');
  const [editVat, setEditVat] = useState('');
  const [editTotal, setEditTotal] = useState('');

  // Assign fields
  const [rankedDrivers, setRankedDrivers] = useState<RankedDriver[]>([]);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [selectedDriverId, setSelectedDriverId] = useState('');

  // Refund fields
  const [refundReason, setRefundReason] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setAction(null);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await api.get<MobileDetailResponse>(
        `/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}`,
      );
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load booking.');
    } finally {
      setLoading(false);
    }
  }, [refNumber]);

  useEffect(() => { void load(); }, [load]);

  function openEdit() {
    if (!data) return;
    const b = data.booking;
    // An empty box, not "Walk-in customer", when no name was taken.
    setEditName(isPlaceholderCustomerName(b.customerName) ? '' : b.customerName);
    setEditEmail(b.customerEmail);
    setEditPhone(b.customerPhone);
    setEditAddress(b.addressLine);
    setEditNotes(b.notes ?? '');
    setEditVehicleReg((b.vehicleReg ?? '').toUpperCase());
    setEditVehicleMake(b.vehicleMake ?? '');
    setEditVehicleModel(b.vehicleModel ?? '');
    setEditServiceType(b.serviceType);
    setEditBookingType(b.bookingType);
    setEditTyreSize(b.tyreSizeDisplay ?? '');
    setEditQty(String(b.quantity));
    setEditLockingNut(b.lockingNutStatus ?? 'standard');
    setEditScheduledAt(b.scheduledAt ? new Date(b.scheduledAt).toISOString().slice(0, 16) : '');
    setEditSubtotal(b.subtotal);
    setEditVat(b.vatAmount);
    setEditTotal(b.totalAmount);
    setAction('edit');
    setActionError(null);
    setActionSuccess(null);
  }

  async function openAssign() {
    setAction('assign');
    setActionError(null);
    setSelectedDriverId(data?.assignedDriver?.id ?? '');
    if (!data) return;
    setSuggestLoading(true);
    try {
      const res = await api.get<{ rankedDrivers: RankedDriver[] }>(
        `/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/suggest-driver`,
      );
      setRankedDrivers(res.rankedDrivers ?? []);
      if ((res.rankedDrivers?.length ?? 0) > 0 && !data.assignedDriver) {
        setSelectedDriverId(res.rankedDrivers[0].driverId);
      }
    } catch {
      setRankedDrivers([]);
    } finally {
      setSuggestLoading(false);
    }
  }

  async function handleStatusChange(
    newStatus: string,
    noteOverride?: string,
    extra?: { unpaidAtCompletion?: true },
  ): Promise<boolean> {
    setActionLoading(true);
    setActionError(null);
    try {
      await api.patch(`/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}`, {
        status: newStatus,
        note: noteOverride ?? (statusNote.trim() || undefined),
        ...extra,
      });
      setStatusNote('');
      setActionSuccess(`Status changed to "${STATUS_LABELS[newStatus] ?? newStatus}"`);
      void load();
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to change status.');
      return false;
    } finally {
      setActionLoading(false);
    }
  }

  /** Records how the customer paid (or that they have not), then completes the job. */
  async function completeWithPayment(answer: CompletionPaymentAnswer) {
    if (!data) return;
    const ref = data.booking.refNumber;
    const request = completionPaymentRequest(answer);
    if (request) {
      setActionLoading(true);
      setActionError(null);
      try {
        await api.post(`/api/mobile/admin/bookings/${encodeURIComponent(ref)}/manual-payment`, request);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not record the payment. The job is not completed.');
        setActionLoading(false);
        return;
      }
      setActionLoading(false);
    }
    const ok = await handleStatusChange(
      'completed',
      'Marked completed in one step by mobile admin app',
      request ? undefined : { unpaidAtCompletion: true },
    );
    if (ok) Alert.alert('Job Completed', `${ref} is now completed.`);
  }

  function handleCompleteOneStep() {
    if (!data || actionLoading) return;
    const due = amountDueAtCompletion(data.paymentSummary);
    if (due != null) {
      Alert.alert(
        'How did the customer pay?',
        `${data.booking.refNumber} has no payment recorded (£${(due / 100).toFixed(2)} due). Choose before completing the job.`,
        [
          { text: 'Cash', onPress: () => { void completeWithPayment('cash'); } },
          { text: 'Card or bank transfer', onPress: () => { void completeWithPayment('other'); } },
          { text: 'Not paid yet', style: 'destructive', onPress: () => { void completeWithPayment('not_paid'); } },
          { text: 'Cancel', style: 'cancel' },
        ],
      );
      return;
    }
    Alert.alert(
      'Complete Job',
      `Mark ${data.booking.refNumber} as completed now?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Complete',
          onPress: () => {
            void (async () => {
              const ok = await handleStatusChange('completed', 'Marked completed in one step by mobile admin app');
              if (ok) Alert.alert('Job Completed', `${data.booking.refNumber} is now completed.`);
            })();
          },
        },
      ],
    );
  }

  async function handleEdit() {
    if (!data) return;
    const b = data.booking;
    const payload: Record<string, unknown> = {};
    const savedName = isPlaceholderCustomerName(b.customerName) ? '' : b.customerName;
    if (editName.trim() !== savedName.trim()) payload.customerName = editName.trim() || PLACEHOLDER_CUSTOMER_NAME;
    if (editEmail !== b.customerEmail) payload.customerEmail = editEmail;
    if (editPhone !== b.customerPhone) payload.customerPhone = editPhone;
    if (editAddress !== b.addressLine) payload.addressLine = editAddress;
    if (editNotes !== (b.notes ?? '')) payload.notes = editNotes || null;
    if (editVehicleReg !== (b.vehicleReg ?? '')) payload.vehicleReg = editVehicleReg.trim().toUpperCase() || null;
    if (editVehicleMake !== (b.vehicleMake ?? '')) payload.vehicleMake = editVehicleMake || null;
    if (editVehicleModel !== (b.vehicleModel ?? '')) payload.vehicleModel = editVehicleModel || null;
    if (editLockingNut !== (b.lockingNutStatus ?? 'standard')) payload.lockingNutStatus = editLockingNut;

    if (Object.keys(payload).length === 0) {
      setActionError('No changes to save.');
      return;
    }
    setActionLoading(true);
    setActionError(null);
    try {
      await api.put(`/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}`, payload);
      setActionSuccess('Booking updated.');
      void load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save.');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleAssign() {
    if (!selectedDriverId) { setActionError('Select a driver first.'); return; }
    setActionLoading(true);
    setActionError(null);
    try {
      await api.patch(`/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/assign`, {
        driverId: selectedDriverId,
      });
      setActionSuccess('Driver assigned.');
      void load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to assign driver.');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleRemoveDriver() {
    setActionLoading(true);
    setActionError(null);
    try {
      await api.del(`/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/assign`);
      setActionSuccess('Driver removed.');
      void load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to remove driver.');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleRefund() {
    if (!refundReason.trim()) { setActionError('Refund reason is required.'); return; }
    setActionLoading(true);
    setActionError(null);
    try {
      await api.post(`/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/refund`, {
        reason: refundReason.trim(),
      });
      setRefundReason('');
      setActionSuccess('Refund processed.');
      void load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to process refund.');
    } finally {
      setActionLoading(false);
    }
  }

  const isTerminal = data ? TERMINAL_STATUSES.has(data.booking.status) : false;
  const canCompleteOneStep = data ? ONE_STEP_COMPLETE_STATUSES.has(data.booking.status) : false;
  const canRefund = data
    ? !!data.booking.stripePiId && ['paid', 'driver_assigned', 'completed'].includes(data.booking.status)
    : false;
  const canDownloadInvoice = Boolean(data);

  async function handleDownloadInvoice() {
    if (!data || invoiceLoading) return;
    setInvoiceLoading(true);
    setActionError(null);
    try {
      const result = await api.post<{ invoice: { id: string; invoiceNumber: string } }>(
        `/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/invoice`,
        {},
      );
      await downloadInvoicePdfToDevice({
        invoiceId: result.invoice.id,
        invoiceNumber: result.invoice.invoiceNumber,
      });
      void load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to download invoice.');
    } finally {
      setInvoiceLoading(false);
    }
  }

  function handleCallCustomer() {
    const phone = data?.booking.customerPhone?.trim();
    if (!phone) return;
    void Linking.openURL(`tel:${phone}`).catch(() => {
      setActionError('Could not start the call.');
    });
  }

  // ── Action sub-views ──────────────────────────────────────────────────────

  function renderStatusAction() {
    if (!data) return null;
    const nextStatuses = (data.validNextStatuses ?? []).filter((s) => s !== 'cancelled');
    return (
      <ScrollView contentContainerStyle={styles.actionScroll}>
        <Text style={styles.actionPanelTitle}>Change Status</Text>
        <Text style={styles.fieldLabel}>Optional note</Text>
        <TextInput
          value={statusNote}
          onChangeText={setStatusNote}
          placeholder="Note (optional)…"
          placeholderTextColor={colors.subtle}
          style={[styles.actionInput, styles.actionInputMulti]}
          multiline
        />
        {nextStatuses.map((s) => {
          const col = STATUS_COLORS[s] ?? colors.accent;
          return (
            <Pressable
              key={s}
              onPress={() => !actionLoading && handleStatusChange(s)}
              disabled={actionLoading}
              style={({ pressed }) => [styles.statusTransBtn, { borderColor: col }, pressed && styles.statusTransBtnPressed]}
            >
              <View style={[styles.statusTransDot, { backgroundColor: col }]} />
              <Text style={[styles.statusTransText, { color: col }]}>
                {actionLoading ? '…' : `Move to: ${STATUS_LABELS[s] ?? s}`}
              </Text>
            </Pressable>
          );
        })}
        <Pressable
          onPress={() => {
            if (!actionLoading) {
              Alert.alert(
                'Cancel Booking',
                'Are you sure you want to cancel this booking?',
                [
                  { text: 'No', style: 'cancel' },
                  { text: 'Yes, Cancel', style: 'destructive', onPress: () => handleStatusChange('cancelled') },
                ],
              );
            }
          }}
          disabled={actionLoading}
          style={({ pressed }) => [styles.statusTransBtn, { borderColor: colors.danger, marginTop: 8 }, pressed && styles.statusTransBtnPressed]}
        >
          <View style={[styles.statusTransDot, { backgroundColor: colors.danger }]} />
          <Text style={[styles.statusTransText, { color: colors.danger }]}>Cancel Booking</Text>
        </Pressable>
        {actionError ? <StatusBanner kind="err" message={actionError} /> : null}
        {actionSuccess ? <Text style={styles.actionSuccessText}>{actionSuccess}</Text> : null}
        <AppButton label="Close" variant="danger" onPress={() => setAction(null)} style={styles.actionCloseBtn} />
        <View style={{ height: 32 }} />
      </ScrollView>
    );
  }

  function renderEditAction() {
    return (
      <ScrollView contentContainerStyle={styles.actionScroll} keyboardShouldPersistTaps="handled">
        <Text style={styles.actionPanelTitle}>Edit Booking</Text>

        <Text style={styles.fieldGroup}>Contact</Text>
        <Text style={styles.fieldLabel}>Name</Text>
        <TextInput value={editName} onChangeText={setEditName} style={styles.actionInput} autoCapitalize="words" />
        <Text style={styles.fieldLabel}>Email</Text>
        <TextInput value={editEmail} onChangeText={setEditEmail} style={styles.actionInput} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} />
        <Text style={styles.fieldLabel}>Phone</Text>
        <TextInput value={editPhone} onChangeText={setEditPhone} style={styles.actionInput} keyboardType="phone-pad" />

        <Text style={styles.fieldGroup}>Vehicle</Text>
        <Text style={styles.fieldLabel}>Registration</Text>
        <TextInput value={editVehicleReg} onChangeText={(value) => setEditVehicleReg(value.toUpperCase())} style={styles.actionInput} autoCapitalize="characters" />
        <Text style={styles.fieldLabel}>Make</Text>
        <TextInput value={editVehicleMake} onChangeText={setEditVehicleMake} style={styles.actionInput} autoCapitalize="words" />
        <Text style={styles.fieldLabel}>Model</Text>
        <TextInput value={editVehicleModel} onChangeText={setEditVehicleModel} style={styles.actionInput} autoCapitalize="words" />

        <Text style={styles.fieldGroup}>Booking</Text>
        <Text style={styles.fieldLabel}>Service Type</Text>
        <OptionPicker value={editServiceType} options={SERVICE_OPTIONS} onChange={setEditServiceType} disabled />
        <Text style={styles.fieldLabel}>Booking Type</Text>
        <OptionPicker value={editBookingType} options={BOOKING_TYPE_OPTIONS} onChange={setEditBookingType} disabled />
        <Text style={styles.fieldLabel}>Tyre Size</Text>
        <TextInput value={editTyreSize} onChangeText={setEditTyreSize} style={[styles.actionInput, styles.actionInputDisabled]} editable={false} placeholder="e.g. 225/45R17" placeholderTextColor={colors.subtle} autoCapitalize="none" />
        <Text style={styles.fieldLabel}>Quantity</Text>
        <TextInput value={editQty} onChangeText={setEditQty} style={[styles.actionInput, styles.actionInputDisabled]} editable={false} keyboardType="number-pad" />
        <Text style={styles.fieldLabel}>Locking Nut</Text>
        <OptionPicker value={editLockingNut} options={LOCKING_NUT_OPTIONS} onChange={setEditLockingNut} />
        <Text style={styles.fieldLabel}>Scheduled At (YYYY-MM-DDTHH:MM)</Text>
        <TextInput value={editScheduledAt} onChangeText={setEditScheduledAt} style={[styles.actionInput, styles.actionInputDisabled]} editable={false} placeholder="2026-05-20T10:00" placeholderTextColor={colors.subtle} autoCapitalize="none" autoCorrect={false} />

        <Text style={styles.fieldGroup}>Location</Text>
        <Text style={styles.fieldLabel}>Address</Text>
        <TextInput value={editAddress} onChangeText={setEditAddress} style={[styles.actionInput, styles.actionInputMulti]} multiline />
        <CopyAddressButton address={editAddress} contextKey={data?.booking.id} />
        {data ? (
          <>
            <Text style={styles.fieldLabel}>Saved coordinates</Text>
            <Text selectable style={styles.detailValue}>{formatBookingCoordinatesForCopy(data.booking.lat, data.booking.lng) || 'Unavailable'}</Text>
            {editAddress !== data.booking.addressLine ? <Text style={styles.fieldLabel}>These coordinates belong to the saved booking location.</Text> : null}
            <CopyCoordinatesButton lat={data.booking.lat} lng={data.booking.lng} contextKey={`${data.booking.sourceApp}:${data.booking.id}`} />
          </>
        ) : null}

        <Text style={styles.fieldGroup}>Pricing</Text>
        <Text style={styles.fieldLabel}>Subtotal (£)</Text>
        <TextInput value={editSubtotal} onChangeText={setEditSubtotal} style={[styles.actionInput, styles.actionInputDisabled]} editable={false} keyboardType="decimal-pad" />
        <Text style={styles.fieldLabel}>VAT (£)</Text>
        <TextInput value={editVat} onChangeText={setEditVat} style={[styles.actionInput, styles.actionInputDisabled]} editable={false} keyboardType="decimal-pad" />
        <Text style={styles.fieldLabel}>Total (£)</Text>
        <TextInput value={editTotal} onChangeText={setEditTotal} style={[styles.actionInput, styles.actionInputDisabled]} editable={false} keyboardType="decimal-pad" />

        <Text style={styles.fieldGroup}>Notes</Text>
        <TextInput value={editNotes} onChangeText={setEditNotes} style={[styles.actionInput, styles.actionInputMulti]} multiline placeholder="Internal notes…" placeholderTextColor={colors.subtle} />

        {actionError ? <StatusBanner kind="err" message={actionError} /> : null}
        {actionSuccess ? <Text style={styles.actionSuccessText}>{actionSuccess}</Text> : null}
        <AppButton label={actionLoading ? 'Saving…' : 'Save Changes'} variant="primary" onPress={handleEdit} style={styles.actionSaveBtn} />
        <AppButton label="Discard" variant="ghost" onPress={() => setAction(null)} style={styles.actionCloseBtn} />
        <View style={{ height: 40 }} />
      </ScrollView>
    );
  }

  function renderAssignAction() {
    if (!data) return null;
    const driverOpts = data.availableDrivers.map((d) => ({
      value: d.id,
      label: `${d.name}${d.isOnline ? ' (online)' : ''}`,
    }));
    return (
      <ScrollView contentContainerStyle={styles.actionScroll}>
        <Text style={styles.actionPanelTitle}>Assign Driver</Text>

        {data.assignedDriver ? (
          <View style={styles.assignedCard}>
            <Text style={styles.assignedCardLabel}>Currently assigned</Text>
            <Text style={styles.assignedCardName}>{data.assignedDriver.name}</Text>
            <Text style={styles.assignedCardMeta}>{data.assignedDriver.isOnline ? '● Online' : '○ Offline'}</Text>
            <Pressable
              onPress={() => {
                Alert.alert('Remove Driver', 'Remove the assigned driver and revert to Paid status?', [
                  { text: 'Cancel', style: 'cancel' },
                  { text: 'Remove', style: 'destructive', onPress: handleRemoveDriver },
                ]);
              }}
              disabled={actionLoading}
              style={({ pressed }) => [styles.removeDriverBtn, pressed && styles.removeDriverBtnPressed]}
            >
              <Text style={styles.removeDriverBtnText}>Remove Driver</Text>
            </Pressable>
          </View>
        ) : null}

        {suggestLoading ? (
          <LoadingSpinner size={32} style={{ marginVertical: 12 }} />
        ) : rankedDrivers.length > 0 ? (
          <>
            <Text style={styles.fieldLabel}>AI Suggestions (proximity + workload)</Text>
            {rankedDrivers.map((d) => (
              <Pressable
                key={d.driverId}
                onPress={() => setSelectedDriverId(d.driverId)}
                style={({ pressed }) => [
                  styles.driverSuggestCard,
                  selectedDriverId === d.driverId && styles.driverSuggestCardSel,
                  pressed && styles.driverSuggestCardPressed,
                ]}
              >
                <Text style={[styles.driverSuggestName, selectedDriverId === d.driverId && styles.driverSuggestNameSel]}>
                  {d.name}
                </Text>
                <Text style={styles.driverSuggestMeta}>{d.reason}  ·  score {d.score}</Text>
              </Pressable>
            ))}
          </>
        ) : null}

        {driverOpts.length > 0 ? (
          <>
            <Text style={styles.fieldLabel}>All available drivers</Text>
            <OptionPicker value={selectedDriverId} options={driverOpts} onChange={setSelectedDriverId} />
          </>
        ) : (
          <Text style={styles.emptyText}>No drivers available</Text>
        )}

        {actionError ? <StatusBanner kind="err" message={actionError} /> : null}
        {actionSuccess ? <Text style={styles.actionSuccessText}>{actionSuccess}</Text> : null}
        <AppButton label={actionLoading ? 'Assigning…' : 'Assign Driver'} variant="primary" onPress={handleAssign} style={styles.actionSaveBtn} />
        <AppButton label="Cancel" variant="ghost" onPress={() => setAction(null)} style={styles.actionCloseBtn} />
        <View style={{ height: 40 }} />
      </ScrollView>
    );
  }

  function renderRefundAction() {
    return (
      <ScrollView contentContainerStyle={styles.actionScroll}>
        <Text style={styles.actionPanelTitle}>Process Refund</Text>
        <Text style={styles.fieldLabel}>Reason (required)</Text>
        <TextInput
          value={refundReason}
          onChangeText={setRefundReason}
          style={[styles.actionInput, styles.actionInputMulti]}
          multiline
          placeholder="Reason for refund…"
          placeholderTextColor={colors.subtle}
        />
        {actionError ? <StatusBanner kind="err" message={actionError} /> : null}
        {actionSuccess ? <Text style={styles.actionSuccessText}>{actionSuccess}</Text> : null}
        <AppButton
          label={actionLoading ? 'Processing…' : 'Confirm Refund'}
          variant="primary"
          onPress={handleRefund}
          style={styles.actionSaveBtn}
        />
        <AppButton label="Cancel" variant="ghost" onPress={() => setAction(null)} style={styles.actionCloseBtn} />
        <View style={{ height: 32 }} />
      </ScrollView>
    );
  }

  function renderActionBar() {
    if (!data) return null;
    if (isTerminal) return null;
    return (
      <View style={styles.actionBar}>
        {canCompleteOneStep ? (
          <Pressable
            onPress={handleCompleteOneStep}
            disabled={actionLoading}
            style={({ pressed }) => [
              styles.actionChip,
              styles.actionChipComplete,
              pressed && styles.actionChipCompletePressed,
              actionLoading && styles.actionChipDisabled,
            ]}
          >
            <Text style={[styles.actionChipText, styles.actionChipCompleteText]}>
              {actionLoading ? 'Completing...' : 'Complete Job'}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          onPress={() => { setStatusNote(''); setActionError(null); setActionSuccess(null); setAction('status'); }}
          style={({ pressed }) => [styles.actionChip, pressed && styles.actionChipPressed]}
        >
          <Text style={styles.actionChipText}>Change Status</Text>
        </Pressable>
        <Pressable
          onPress={openEdit}
          style={({ pressed }) => [styles.actionChip, pressed && styles.actionChipPressed]}
        >
          <Text style={styles.actionChipText}>Edit</Text>
        </Pressable>
        <Pressable
          onPress={openAssign}
          style={({ pressed }) => [styles.actionChip, pressed && styles.actionChipPressed]}
        >
          <Text style={styles.actionChipText}>{data.assignedDriver ? 'Reassign Driver' : 'Assign Driver'}</Text>
        </Pressable>
        {canRefund ? (
          <Pressable
            onPress={() => { setRefundReason(''); setActionError(null); setActionSuccess(null); setAction('refund'); }}
            style={({ pressed }) => [styles.actionChip, pressed && styles.actionChipPressed]}
          >
            <Text style={styles.actionChipText}>Refund</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.keyboardAvoider}
      behavior={Platform.OS === 'web' ? undefined : Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={0}
    >
      <View style={styles.fullScreen}>
        {/* Header */}
        <View style={styles.sheetHeader}>
          <Pressable
            onPress={() => { if (action === 'invoice' && invoiceEditorRef.current) { invoiceEditorRef.current.requestClose(); } else if (action) { setAction(null); } else { onBack(); } }}
            style={styles.backBtn}
          >
            <Text style={styles.backBtnText}>{action ? '← Back' : '← Back'}</Text>
          </Pressable>
          <Text style={styles.sheetTitle} numberOfLines={1}>{refNumber}</Text>
          <View style={styles.headerSpacer} />
        </View>

      {loading ? (
        <View style={styles.centeredMessage}>
          <LoadingSpinner size={44} />
        </View>
      ) : error ? (
        <View style={styles.centeredMessage}>
          <StatusBanner kind="err" message={error} />
          <AppButton label="Retry" variant="secondary" onPress={load} style={styles.retryBtn} />
        </View>
      ) : data ? (
        <>
          {action === 'status' && renderStatusAction()}
          {action === 'edit' && renderEditAction()}
          {action === 'assign' && renderAssignAction()}
          {action === 'refund' && renderRefundAction()}
          {action === 'invoice' && <InvoicePresentationEditor ref={invoiceEditorRef} bookingRef={refNumber} onClose={() => { setAction(null); void load(); }} />}
          {action === null && (
            <ScrollView contentContainerStyle={styles.detailScroll}>
              {/* Status + type */}
              <View style={styles.detailStatusRow}>
                <StatusBadge status={data.booking.status} />
                <BookingTypeTag bookingType={data.booking.bookingType} live={isLiveBookingStatus(data.booking.status)} />
              </View>

              <KeyFacts booking={data.booking} paymentSummary={data.paymentSummary} />

              {/* Action bar */}
              {renderActionBar()}
              <BookingOperationsCard key={refNumber} refNumber={refNumber} />
              {actionError && action === null ? <StatusBanner kind="err" message={actionError} /> : null}

              {/* Booking Information */}
              <SectionTitle title="Booking Information" />
              <View style={styles.card}>
                <DetailRow label="Created by" value={data.bookingInformation.createdBy} />
                <DetailRow label="Created at" value={formatDate(data.bookingInformation.createdAt)} />
                <DetailRow label="Last updated by" value={data.bookingInformation.lastUpdatedBy} />
                <DetailRow label="Last updated at" value={formatDate(data.bookingInformation.lastUpdatedAt)} />
              </View>

              {/* Customer */}
              <SectionTitle title="Customer" />
              <View style={styles.card}>
                <DetailRow label="Name" value={isPlaceholderCustomerName(data.booking.customerName) ? 'Not given' : data.booking.customerName} />
                <DetailRow label="Email" value={data.booking.customerEmail} />
                <DetailRow label="Phone" value={data.booking.customerPhone} />
                {(data.booking.customerPhone || canDownloadInvoice) ? (
                  <View style={styles.customerActionRow}>
                    {data.booking.customerPhone ? (
                      <Pressable
                        onPress={handleCallCustomer}
                        style={({ pressed }) => [styles.customerActionBtn, pressed && styles.customerActionBtnPressed]}
                      >
                        <Text style={styles.customerActionText}>Call</Text>
                      </Pressable>
                    ) : null}
                    {canDownloadInvoice ? (
                      <Pressable
                        onPress={handleDownloadInvoice}
                        disabled={invoiceLoading}
                        style={({ pressed }) => [
                          styles.customerActionBtn,
                          styles.customerActionBtnPrimary,
                          pressed && styles.customerActionBtnPrimaryPressed,
                          invoiceLoading && styles.actionChipDisabled,
                        ]}
                      >
                        <Text style={[styles.customerActionText, styles.customerActionTextPrimary]}>
                          {invoiceLoading ? 'Preparing...' : 'Download Invoice'}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>

              {/* Booking */}
              <SectionTitle title="Booking" />
              <View style={styles.card}>
                <DetailRow label="Reference" value={data.booking.refNumber} />
                {isExternalSource(data.booking.sourceApp, data.booking.externalReference) ? (
                  <>
                    <DetailRow label="Source" value={data.booking.sourceLabel} />
                    <DetailRow
                      label={`${data.booking.sourceLabel || 'External'} reference`}
                      value={data.booking.externalReference}
                    />
                  </>
                ) : null}
                <DetailRow label="Service" value={SERVICE_LABELS[data.booking.serviceType] ?? data.booking.serviceType} />
                <DetailRow label="Type" value={data.booking.bookingType} />
                <DetailRow
                  label="Scheduled Service Time"
                  value={data.booking.bookingType === 'scheduled' ? formatBookingSchedule({ bookingType: 'scheduled', scheduledAt: data.booking.scheduledAt }) : null}
                />
                <DetailRow label="Created" value={formatDate(data.booking.createdAt)} />
                <DetailRow label="Assigned at" value={formatDate(data.booking.assignedAt)} />
                <DetailRow label="Accepted at" value={formatDate(data.booking.acceptedAt)} />
                <DetailRow label="En route at" value={formatDate(data.booking.enRouteAt)} />
                <DetailRow label="Arrived at" value={formatDate(data.booking.arrivedAt)} />
                <DetailRow label="In progress at" value={formatDate(data.booking.inProgressAt)} />
                <DetailRow label="Completed at" value={formatDate(data.booking.completedAt)} />
              </View>

              {/* Location */}
              <SectionTitle title="Location" />
              <View style={styles.card}>
                <DetailRow label="Address" value={data.booking.addressLine} />
                <CopyAddressButton address={data.booking.addressLine} contextKey={data.booking.id} />
                <DetailRow
                  label="Coordinates"
                  value={formatBookingCoordinatesForCopy(data.booking.lat, data.booking.lng)}
                  selectable
                />
                <CopyCoordinatesButton lat={data.booking.lat} lng={data.booking.lng} contextKey={`${data.booking.sourceApp}:${data.booking.id}`} />
                <DetailRow
                  label="Distance"
                  value={data.booking.distanceMiles ? `${parseFloat(data.booking.distanceMiles).toFixed(1)} miles` : null}
                />
                <DetailRow label="Distance source" value={data.booking.distanceSource} />
              </View>

              {/* Vehicle */}
              {(data.booking.vehicleReg || data.booking.vehicleMake || data.booking.vehicleModel) ? (
                <>
                  <SectionTitle title="Vehicle" />
                  <View style={styles.card}>
                    <DetailRow label="Registration" value={data.booking.vehicleReg} />
                    <DetailRow label="Make" value={data.booking.vehicleMake} />
                    <DetailRow label="Model" value={data.booking.vehicleModel} />
                  </View>
                </>
              ) : null}

              {/* Tyres */}
              <SectionTitle title="Tyres" />
              <View style={styles.card}>
                {(data.booking.tyreDisplayLines ?? []).length > 0 ? (
                  <>
                    {(data.booking.tyreDisplayLines ?? []).map((line, index) => (
                      <DetailRow key={`${line}-${index}`} label={index === 0 ? 'Required' : `Line ${index + 1}`} value={line} />
                    ))}
                    <DetailRow label="Total quantity" value={String(data.booking.quantity)} />
                  </>
                ) : (
                  <>
                    <DetailRow label="Size" value={data.booking.tyreSizeDisplay} />
                    <DetailRow label="Quantity" value={String(data.booking.quantity)} />
                  </>
                )}
                <DetailRow label="Locking nut" value={data.booking.lockingNutStatus} />
              </View>
              {data.tyres.length > 0 && (
                <View style={[styles.card, styles.cardTop0]}>
                  {data.tyres.map((tyre) => (
                    <View key={tyre.id} style={styles.tyreRow}>
                      <Text style={styles.tyreLabel}>
                        {tyre.brand ?? 'Unknown'} {tyre.pattern ?? ''}  {tyre.sizeDisplay ?? ''}
                      </Text>
                      <Text style={styles.tyreDetail}>
                        {tyre.quantity} × {formatCurrency(tyre.unitPrice)} — {tyre.service}
                      </Text>
                    </View>
                  ))}
                </View>
              )}

              {/* Pricing */}
              <SectionTitle title="Pricing" />
              <View style={styles.card}>
                <DetailRow label="Subtotal" value={formatCurrency(data.booking.subtotal)} />
                <DetailRow label="VAT" value={formatCurrency(data.booking.vatAmount)} />
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>Total</Text>
                  <Text style={styles.totalValue}>{formatCurrency(data.booking.totalAmount)}</Text>
                </View>
                <DetailRow label="Payment status" value={data.paymentSummary?.label ?? data.booking.paymentType} />
                <DetailRow label="Payment method" value={data.paymentSummary?.methodLabel} />
                <DetailRow label="Invoice" value={data.invoice?.invoiceNumber ?? (canDownloadInvoice ? 'Ready to generate' : null)} />
                <AppButton label="Invoice options" variant="secondary" onPress={() => { setActionError(null); setAction('invoice'); }} fullWidth />
                <DetailRow label="Stripe PI" value={data.booking.stripePiId} />
              </View>

              {/* Assigned Driver */}
              {data.assignedDriver ? (
                <>
                  <SectionTitle title="Assigned Driver" />
                  <View style={styles.card}>
                    <DetailRow label="Name" value={data.assignedDriver.name} />
                    <DetailRow label="Email" value={data.assignedDriver.email} />
                    <DetailRow label="Phone" value={data.assignedDriver.phone} />
                    <DetailRow
                      label="Status"
                      value={`${data.assignedDriver.isOnline ? 'Online' : 'Offline'}${data.assignedDriver.status ? ` — ${data.assignedDriver.status}` : ''}`}
                    />
                    {DRIVER_LOCATION_SHARE_STATUSES.has(data.booking.status) ? (
                      <DriverLocationShareActions
                        bookingRef={data.booking.refNumber}
                        bookingId={data.booking.id}
                        customerPhone={data.booking.customerPhone}
                      />
                    ) : null}
                  </View>
                </>
              ) : null}

              {/* Notes */}
              {data.booking.notes ? (
                <>
                  <SectionTitle title="Notes" />
                  <View style={styles.card}>
                    <Text style={styles.notesText}>{data.booking.notes}</Text>
                  </View>
                </>
              ) : null}

              {/* Booking Timeline */}
              {data.statusHistory.length > 0 ? (
                <>
                  <SectionTitle title="Booking Timeline" />
                  <View style={styles.card}>
                    {data.statusHistory.map((h) => (
                      <View key={h.id} style={styles.historyRow}>
                        <View style={styles.historyLeft}>
                          <Text style={styles.historyTransition}>{h.action}</Text>
                          {h.description ? <Text style={styles.historyNote}>{h.description}</Text> : null}
                          {h.actorDisplayName ? <Text style={styles.historyActor}>{h.actorDisplayName}</Text> : null}
                        </View>
                        <Text style={styles.historyDate}>{formatDate(h.createdAt)}</Text>
                      </View>
                    ))}
                  </View>
                </>
              ) : null}

              {/* Attribution */}
              {(data.booking.utmSource || data.booking.gclid || data.booking.landingPage || data.booking.referrer) ? (
                <>
                  <SectionTitle title="Attribution" />
                  <View style={styles.card}>
                    <DetailRow label="UTM Source" value={data.booking.utmSource} />
                    <DetailRow label="UTM Medium" value={data.booking.utmMedium} />
                    <DetailRow label="UTM Campaign" value={data.booking.utmCampaign} />
                    <DetailRow label="UTM Term" value={data.booking.utmTerm} />
                    <DetailRow label="UTM Content" value={data.booking.utmContent} />
                    <DetailRow label="GCLID" value={data.booking.gclid} />
                    <DetailRow label="Landing page" value={data.booking.landingPage} />
                    <DetailRow label="Referrer" value={data.booking.referrer} />
                  </View>
                </>
              ) : null}

              <View style={styles.detailBottom} />
            </ScrollView>
          )}
        </>
      ) : null}
      </View>
    </KeyboardAvoidingView>
  );
}

// ── Status filter picker ────────────────────────────────────────────────────

function StatusPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return <OptionPicker value={value} options={STATUS_OPTIONS} onChange={onChange} />;
}

function SourcePicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return <OptionPicker value={value} options={SOURCE_OPTIONS} onChange={onChange} />;
}

// ── Main modal ─────────────────────────────────────────────────────────────

type BookingsView = 'today' | 'all';

/** "Wed 16 Dec" for the Today tab's heading. */
export function todayHeading(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
}

function activeFilterCount(status: string, extra: ExtraFilters, dateFrom: string, dateTo: string): number {
  return [status !== 'all', extra.bookingType !== 'all', extra.visitDay !== 'any', Boolean(dateFrom), Boolean(dateTo)]
    .filter(Boolean).length;
}

export function AdminBookingsModal({ visible, onClose, initialRefNumber = null, initialSourceApp = null }: Props) {
  const invoiceEditorRef = useRef<InvoicePresentationEditorHandle | null>(null);
  const [items, setItems] = useState<MobileListItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sourceFilter, setSourceFilter] = useState(initialSourceApp ?? 'all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [extraFilters, setExtraFilters] = useState<ExtraFilters>(NO_EXTRA_FILTERS);

  const [appliedSearch, setAppliedSearch] = useState('');
  const [appliedStatus, setAppliedStatus] = useState('all');
  const [appliedSource, setAppliedSource] = useState(initialSourceApp ?? 'all');
  const [appliedDateFrom, setAppliedDateFrom] = useState('');
  const [appliedDateTo, setAppliedDateTo] = useState('');
  const [appliedExtra, setAppliedExtra] = useState<ExtraFilters>(NO_EXTRA_FILTERS);

  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  // Owner's rule (16 Dec 2026): the list opens on today's bookings.
  const [view, setView] = useState<BookingsView>('today');
  const [loadedDay, setLoadedDay] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const requestRef = useRef(0);

  const loadItems = useCallback(async (p: number, s: string, st: string, source: string, df: string, dt: string, extra: ExtraFilters = NO_EXTRA_FILTERS, day: string | null = null) => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<MobileListResponse>(buildListPath(p, st, source, s, df, dt, extra, day));
      // A slower answer for the other tab never replaces the one on screen.
      if (request !== requestRef.current) return;
      setLoadedDay(day);
      setItems(res.items);
      setPage(res.page);
      setTotalPages(res.totalPages);
      setTotalCount(res.totalCount);
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load bookings.');
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);

  // Today follows the workspace it was opened for, never a source picked under All.
  const todaySource = initialSourceApp ?? 'all';
  const loadToday = useCallback((source: string) => {
    void loadItems(1, '', 'all', source, '', '', NO_EXTRA_FILTERS, londonToday());
  }, [loadItems]);

  useEffect(() => {
    if (visible) {
      const nextSource = initialSourceApp ?? 'all';
      setSourceFilter(nextSource);
      setAppliedSource(nextSource);
      setSelectedRef(initialRefNumber);
      setView('today');
      loadToday(nextSource);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, initialRefNumber, initialSourceApp]);

  // Today's tab moves to the new day at London midnight, and when the app comes back.
  useEffect(() => {
    if (!visible || view !== 'today' || selectedRef) return undefined;
    const check = () => {
      if (loadedDay && loadedDay !== londonToday()) loadToday(todaySource);
    };
    const timer = setInterval(check, 60_000);
    // Back from a call or another app: only a new day reloads (no spinner, no page reset otherwise).
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') check();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [visible, view, selectedRef, loadedDay, todaySource, loadToday]);

  const switchView = useCallback((next: BookingsView) => {
    if (next === view) return;
    setView(next);
    if (next === 'today') loadToday(todaySource);
    else void loadItems(1, appliedSearch, appliedStatus, appliedSource, appliedDateFrom, appliedDateTo, appliedExtra);
  }, [view, loadToday, loadItems, todaySource, appliedSource, appliedSearch, appliedStatus, appliedDateFrom, appliedDateTo, appliedExtra]);

  const applyFilters = useCallback(() => {
    setAppliedSearch(search);
    setAppliedStatus(statusFilter);
    setAppliedSource(sourceFilter);
    setAppliedDateFrom(dateFrom);
    setAppliedDateTo(dateTo);
    setAppliedExtra(extraFilters);
    void loadItems(1, search, statusFilter, sourceFilter, dateFrom, dateTo, extraFilters);
  }, [search, statusFilter, sourceFilter, dateFrom, dateTo, extraFilters, loadItems]);

  const clearFilters = useCallback(() => {
    setSearch('');
    setStatusFilter('all');
    setSourceFilter('all');
    setDateFrom('');
    setDateTo('');
    setAppliedSearch('');
    setAppliedStatus('all');
    setAppliedSource('all');
    setAppliedDateFrom('');
    setAppliedDateTo('');
    setExtraFilters(NO_EXTRA_FILTERS);
    setAppliedExtra(NO_EXTRA_FILTERS);
    void loadItems(1, '', 'all', 'all', '', '');
  }, [loadItems]);

  const goToPage = useCallback(
    (p: number) => {
      if (view === 'today') {
        void loadItems(p, '', 'all', todaySource, '', '', NO_EXTRA_FILTERS, loadedDay ?? londonToday());
        return;
      }
      void loadItems(p, appliedSearch, appliedStatus, appliedSource, appliedDateFrom, appliedDateTo, appliedExtra);
    },
    [view, loadedDay, todaySource, loadItems, appliedSearch, appliedStatus, appliedSource, appliedDateFrom, appliedDateTo, appliedExtra],
  );
  const liveToday = items.filter((item) => !TERMINAL_STATUSES.has(item.status)).length;
  const filterCount = activeFilterCount(appliedStatus, appliedExtra, appliedDateFrom, appliedDateTo)
    + (appliedSource !== 'all' && appliedSource !== (initialSourceApp ?? 'all') ? 1 : 0);

  const handleClose = useCallback(() => {
    setSelectedRef(null);
    onClose();
  }, [onClose]);

  // Detail view
  if (selectedRef) {
    return (
      <Modal visible={visible} animationType="slide" statusBarTranslucent onRequestClose={() => { if (invoiceEditorRef.current) invoiceEditorRef.current.requestClose(); else setSelectedRef(null); }}>
        <ModalSafeAreaView style={styles.safe} edges={['top', 'left', 'right', 'bottom']}>
          <BookingDetailView
            key={`${getApiContextRevision()}:${selectedRef}`}
            refNumber={selectedRef}
            invoiceEditorRef={invoiceEditorRef}
            onBack={() => setSelectedRef(null)}
          />
        </ModalSafeAreaView>
      </Modal>
    );
  }

  return (
    <Modal visible={visible} animationType="slide" statusBarTranslucent onRequestClose={handleClose}>
      {/* Real device insets instead of a fixed 52pt top: clear of the Dynamic Island and the home indicator. */}
      <ModalSafeAreaView style={styles.safe} edges={['top', 'left', 'right', 'bottom']}>
      <KeyboardAvoidingView
        style={styles.keyboardAvoider}
        behavior={Platform.OS === 'web' ? undefined : Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
      >
        <View style={styles.fullScreen}>
          {/* Header */}
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>Bookings</Text>
            <Pressable onPress={handleClose} style={styles.closeBtn} accessibilityRole="button" accessibilityLabel="Close bookings">
              <Text style={styles.closeBtnText}>Close</Text>
            </Pressable>
          </View>

        {/* Today (default) or every booking */}
        <View style={styles.viewTabs} accessibilityRole="tablist">
          {([['today', 'Today'], ['all', 'All bookings']] as const).map(([key, label]) => {
            const active = view === key;
            return (
              <Pressable
                key={key}
                onPress={() => switchView(key)}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                testID={`admin-bookings-view-${key}`}
                style={({ pressed }) => [styles.viewTab, active && styles.viewTabActive, pressed && !active && styles.viewTabPressed]}
              >
                <Text style={[styles.viewTabText, active && styles.viewTabTextActive]}>{label}</Text>
              </Pressable>
            );
          })}
        </View>

        {/* Filters: every booking only */}
        {view === 'all' ? (
        <View style={styles.filterBox}>
          <TextInput
            value={search}
            onChangeText={setSearch}
            onSubmitEditing={applyFilters}
            returnKeyType="search"
            placeholder="Ref, name, phone, or email..."
            placeholderTextColor={colors.subtle}
            style={styles.searchInput}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {filtersOpen ? (
          <View style={styles.filterRow}>
            <View style={styles.filterStatusWrap}>
              <StatusPicker value={statusFilter} onChange={setStatusFilter} />
            </View>
            <View style={styles.filterStatusWrap}>
              <SourcePicker value={sourceFilter} onChange={setSourceFilter} />
            </View>
            <View style={styles.filterStatusWrap}>
              <OptionPicker value={extraFilters.bookingType} options={TYPE_OPTIONS} onChange={(bookingType) => setExtraFilters((current) => ({ ...current, bookingType }))} />
            </View>
            <View style={styles.filterStatusWrap}>
              <OptionPicker value={extraFilters.visitDay} options={VISIT_OPTIONS} onChange={(visitDay) => setExtraFilters((current) => ({ ...current, visitDay }))} />
            </View>
            <TextInput
              value={dateFrom}
              onChangeText={setDateFrom}
              placeholder="From YYYY-MM-DD"
              placeholderTextColor={colors.subtle}
              style={styles.dateInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TextInput
              value={dateTo}
              onChangeText={setDateTo}
              placeholder="To YYYY-MM-DD"
              placeholderTextColor={colors.subtle}
              style={styles.dateInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          ) : null}
          <View style={styles.filterActions}>
            <AppButton
              label={filtersOpen ? 'Fewer filters' : filterCount > 0 ? `Filters (${filterCount})` : 'Filters'}
              variant="secondary"
              onPress={() => setFiltersOpen((open) => !open)}
              style={styles.filterBtn}
            />
            <AppButton label="Search" variant="primary" onPress={applyFilters} style={styles.filterBtn} />
            <AppButton label="Clear" variant="ghost" onPress={clearFilters} style={styles.filterBtn} />
          </View>
        </View>
        ) : null}

        {/* Count + Export */}
        <View style={styles.countRow}>
          <Text style={styles.countText}>
            {view === 'today' ? `${todayHeading(loadedDay ?? londonToday())} · ` : ''}
            {totalCount} booking{totalCount !== 1 ? 's' : ''}
            {view === 'today' && liveToday > 0 ? ` · ${liveToday} still going` : ''}
          </Text>
          {items.length > 0 && (
            <Pressable
              style={styles.exportBtn}
              onPress={() => {
                const csv = exportBookingsToCSV(items);
                void Share.share({ message: csv, title: 'Bookings Export' });
              }}
            >
              <Text style={styles.exportBtnTxt}>⬆ Export CSV</Text>
            </Pressable>
          )}
        </View>

        {loading ? (
          <View style={styles.centeredMessage}>
            <LoadingSpinner size={44} />
          </View>
        ) : error ? (
          <View style={styles.centeredMessage}>
            <StatusBanner kind="err" message={error} />
            <AppButton
              label="Retry"
              variant="secondary"
              onPress={() => goToPage(page)}
              style={styles.retryBtn}
            />
          </View>
        ) : (
          <ScrollView contentContainerStyle={styles.listContent}>
            {items.length === 0 ? (
              <Text style={styles.emptyText}>{view === 'today' ? 'No bookings made or due today yet' : 'No bookings found'}</Text>
            ) : (
              items.map((item) => (
                <Pressable
                  key={item.id}
                  onPress={() => setSelectedRef(item.refNumber)}
                  style={({ pressed }) => [styles.bookingCard, bookingTypeEdge(item.bookingType), pressed && styles.bookingCardPressed]}
                >
                  <View style={styles.bookingCardTop}>
                    <View style={styles.bookingRefBlock}>
                      <Text style={styles.bookingRef}>{item.refNumber}</Text>
                      {isExternalSource(item.sourceApp, item.externalReference) ? (
                        <Text style={styles.bookingSourceRef} numberOfLines={1}>
                          {formatSourceReference(item.sourceLabel, item.externalReference) ?? item.sourceLabel}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.bookingTopRight}>
                      <StatusBadge status={item.status} />
                      <LoadingSpinner
                        size={28}
                        color={STATUS_COLORS[item.status] ?? colors.muted}
                        label={`${STATUS_LABELS[item.status] ?? item.status} booking`}
                      />
                    </View>
                  </View>
                  <Text style={styles.bookingCustomer} numberOfLines={1}>
                    {customerDisplayName(item.customerName, item.customerPhone)}
                  </Text>
                  <View style={styles.bookingBadgeRow}>
                    <BookingTypeTag bookingType={item.bookingType} live={isLiveBookingStatus(item.status)} />
                    {item.paymentLabel ? (
                      <Text style={[styles.bookingBadge, { color: PAYMENT_TONE_COLOR[item.paymentTone ?? 'neutral'] ?? colors.muted }]}>{item.paymentLabel}</Text>
                    ) : null}
                    {item.specialOrder ? <Text style={[styles.bookingBadge, { color: colors.purple }]}>Special order</Text> : null}
                    {item.adSource ? <Text style={[styles.bookingBadge, { color: colors.cyan }]}>{item.adSource}</Text> : null}
                  </View>
                  {(() => {
                    const ch = item.adSource ? null : getTrafficChannel(item);
                    return ch ? (
                      <Text style={[styles.channelBadge, { color: ch.color }]}>{ch.label}</Text>
                    ) : null;
                  })()}
                  <View style={styles.bookingMeta}>
                    <Text style={styles.bookingMetaText} numberOfLines={1}>
                      {SERVICE_LABELS[item.serviceType] ?? item.serviceType}
                      {' · '}
                      {item.bookingType === 'scheduled' ? 'Scheduled' : 'Emergency'}
                    </Text>
                    <Text style={styles.bookingTotal}>{formatCurrency(item.totalAmount)}</Text>
                  </View>
                  {item.bookingType === 'scheduled' && item.scheduledAt ? (
                    <Text style={styles.bookingScheduled} numberOfLines={1}>
                      Service time: {formatBookingSchedule({ bookingType: 'scheduled', scheduledAt: item.scheduledAt })}
                    </Text>
                  ) : null}
                  {item.driverName ? (
                    <Text style={styles.bookingDriverName} numberOfLines={1}>
                      Driver: {item.driverName}
                    </Text>
                  ) : null}
                  <Text style={styles.bookingCreated} numberOfLines={1}>
                    Created: {formatDate(item.createdAt)}
                  </Text>
                </Pressable>
              ))
            )}

            {/* Pagination */}
            {totalPages > 1 && (
              <View style={styles.pagination}>
                <Pressable
                  onPress={() => goToPage(page - 1)}
                  disabled={page <= 1}
                  style={({ pressed }) => [
                    styles.pageBtn,
                    page <= 1 && styles.pageBtnDisabled,
                    pressed && page > 1 && styles.pageBtnPressed,
                  ]}
                >
                  <Text style={[styles.pageBtnText, page <= 1 && styles.pageBtnTextDisabled]}>
                    Previous
                  </Text>
                </Pressable>
                <Text style={styles.pageInfo}>
                  Page {page} of {totalPages}
                </Text>
                <Pressable
                  onPress={() => goToPage(page + 1)}
                  disabled={page >= totalPages}
                  style={({ pressed }) => [
                    styles.pageBtn,
                    page >= totalPages && styles.pageBtnDisabled,
                    pressed && page < totalPages && styles.pageBtnPressed,
                  ]}
                >
                  <Text style={[styles.pageBtnText, page >= totalPages && styles.pageBtnTextDisabled]}>
                    Next
                  </Text>
                </Pressable>
              </View>
            )}

            <View style={styles.listBottom} />
          </ScrollView>
        )}
        </View>
      </KeyboardAvoidingView>
      </ModalSafeAreaView>
    </Modal>
  );
}

// ── Styles ─────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  keyboardAvoider: {
    flex: 1,
  },
  fullScreen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.bg,
  },
  sheetTitle: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: '900',
  },
  closeBtn: {
    minHeight: 44,
    minWidth: 76,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    borderRadius: radius.md,
    backgroundColor: colors.dangerBg,
    paddingHorizontal: space.md,
  },
  closeBtnText: {
    color: colors.danger,
    fontSize: fontSize.sm,
    fontWeight: '900',
  },
  backBtn: {
    minHeight: 44,
    minWidth: 64,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
  },
  backBtnText: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  headerSpacer: {
    minWidth: 64,
  },
  viewTabs: {
    flexDirection: 'row',
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.sm,
  },
  viewTab: {
    flex: 1,
    minHeight: 44,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  viewTabActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  viewTabPressed: {
    backgroundColor: colors.accentMuted,
  },
  viewTabText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '800',
  },
  viewTabTextActive: {
    color: colors.accentText,
  },
  filterBox: {
    padding: space.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
    gap: space.sm,
  },
  searchInput: {
    height: 48,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    fontSize: fontSize.md,
    color: colors.text,
    backgroundColor: colors.inputBg,
  },
  filterRow: {
    flexDirection: 'row',
    gap: space.sm,
    flexWrap: 'wrap',
  },
  filterStatusWrap: {
    flex: 1,
    minWidth: 130,
  },
  dateInput: {
    flex: 1,
    height: 44,
    minWidth: 130,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: space.sm,
    fontSize: fontSize.xs,
    color: colors.text,
    backgroundColor: colors.inputBg,
  },
  filterActions: {
    flexDirection: 'row',
    gap: space.sm,
  },
  filterBtn: {
    flex: 1,
    minHeight: 44,
  },
  countRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
  countText: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  exportBtn: {
    paddingHorizontal: space.sm,
    paddingVertical: 4,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.glassStrong,
  },
  exportBtnTxt: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  channelBadge: {
    fontSize: 10,
    fontWeight: '800',
    marginTop: 2,
  },
  centeredMessage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.xl,
    gap: space.md,
  },
  retryBtn: {
    minWidth: 120,
  },
  listContent: {
    padding: space.md,
    gap: space.sm,
  },
  listBottom: {
    height: space.xl,
  },
  emptyText: {
    color: colors.muted,
    fontSize: fontSize.md,
    textAlign: 'center',
    paddingVertical: space.xxl,
  },
  bookingCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    padding: space.md,
    gap: 5,
  },
  bookingCardPressed: {
    backgroundColor: colors.card,
  },
  bookingBadgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  bookingBadge: {
    fontSize: fontSize.xs,
    fontWeight: '800',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  bookingCardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: space.sm,
  },
  bookingTopRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bookingRefBlock: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  bookingRef: {
    color: colors.accent,
    fontSize: fontSize.md,
    fontWeight: '800',
  },
  bookingSourceRef: {
    color: colors.warning,
    fontSize: fontSize.xs,
    fontWeight: '800',
  },
  bookingCustomer: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '700',
  },
  bookingMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: space.sm,
  },
  bookingMetaText: {
    color: colors.muted,
    fontSize: fontSize.xs,
    flex: 1,
  },
  bookingTotal: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '800',
  },
  bookingScheduled: {
    color: colors.muted,
    fontSize: fontSize.xs,
  },
  bookingDriverName: {
    color: colors.accent,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  bookingCreated: {
    color: colors.subtle,
    fontSize: fontSize.xs,
  },
  badge: {
    borderWidth: 1,
    borderRadius: 100,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  pagination: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.lg,
    paddingVertical: space.lg,
  },
  pageBtn: {
    minHeight: 44,
    paddingHorizontal: space.lg,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pageBtnDisabled: {
    opacity: 0.38,
  },
  pageBtnPressed: {
    backgroundColor: colors.card,
  },
  pageBtnText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  pageBtnTextDisabled: {
    color: colors.muted,
  },
  pageInfo: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  // Detail view
  detailContainer: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  detailScroll: {
    padding: space.md,
    gap: space.sm,
  },
  detailBottom: {
    height: space.xxl,
  },
  detailStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    marginBottom: space.xs,
  },
  detailType: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  card: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: 6,
  },
  cardTop0: {
    marginTop: -4,
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    borderTopWidth: 0,
  },
  sectionTitle: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '800',
    letterSpacing: 0,
    textTransform: 'uppercase',
    marginTop: space.sm,
    marginBottom: 2,
    paddingHorizontal: 2,
  },
  keyFacts: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  keyFact: {
    flexGrow: 1,
    flexBasis: '45%',
    minWidth: 140,
    flexDirection: 'row',
    borderWidth: 1,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  keyFactWide: { flexBasis: '100%' },
  keyFactBar: { width: 5 },
  keyFactBody: { flex: 1, paddingVertical: 9, paddingHorizontal: 11, gap: 3 },
  keyFactDetail: { fontSize: fontSize.xs, fontWeight: '700' },
  keyFactHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  keyFactCopy: { fontSize: 10, fontWeight: '700', letterSpacing: 0, opacity: 0.85 },
  keyFactLabel: { fontSize: 10, fontWeight: '800', letterSpacing: 0 },
  keyFactValue: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: space.md,
    paddingVertical: 4,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  detailLabel: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '700',
    flex: 1,
  },
  detailValue: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
    flex: 1.5,
    textAlign: 'right',
  },
  customerActionRow: {
    flexDirection: 'row',
    gap: space.sm,
    paddingTop: space.sm,
  },
  customerActionBtn: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.inputBg,
    paddingHorizontal: space.sm,
  },
  customerActionBtnPressed: {
    backgroundColor: colors.card,
  },
  customerActionBtnPrimary: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  customerActionBtnPrimaryPressed: {
    opacity: 0.86,
  },
  customerActionText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '800',
    textAlign: 'center',
  },
  customerActionTextPrimary: {
    color: colors.bg,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: space.md,
    paddingVertical: 6,
  },
  totalLabel: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '800',
    flex: 1,
  },
  totalValue: {
    color: colors.accent,
    fontSize: fontSize.lg,
    fontWeight: '900',
    flex: 1.5,
    textAlign: 'right',
  },
  tyreRow: {
    paddingVertical: 5,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    gap: 2,
  },
  tyreLabel: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  tyreDetail: {
    color: colors.muted,
    fontSize: fontSize.xs,
  },
  notesText: {
    color: colors.text,
    fontSize: fontSize.sm,
    lineHeight: 20,
  },
  historyRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: space.md,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  historyLeft: {
    flex: 1,
    gap: 2,
  },
  historyTransition: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  historyNote: {
    color: colors.muted,
    fontSize: fontSize.xs,
  },
  historyActor: {
    color: colors.subtle,
    fontSize: fontSize.xs,
  },
  historyDate: {
    color: colors.muted,
    fontSize: fontSize.xs,
    textAlign: 'right',
  },
  // Status picker
  pickerButton: {
    height: 44,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.inputBg,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: space.md,
    gap: 6,
  },
  pickerButtonPressed: {
    backgroundColor: colors.card,
  },
  pickerButtonDisabled: {
    opacity: 0.62,
  },
  pickerText: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.sm,
  },
  pickerChevron: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '800',
  },
  pickerBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.62)',
    justifyContent: 'flex-end',
  },
  pickerSheet: {
    maxHeight: '60%',
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    padding: space.lg,
  },
  pickerSheetTitle: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: '900',
    marginBottom: space.md,
  },
  pickerOption: {
    minHeight: 48,
    justifyContent: 'center',
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    paddingVertical: space.sm,
  },
  pickerOptionSelected: {
    backgroundColor: 'rgba(249,115,22,0.10)',
  },
  pickerOptionPressed: {
    backgroundColor: colors.card,
  },
  pickerOptionText: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '600',
  },
  pickerOptionTextSelected: {
    color: colors.accent,
    fontWeight: '800',
  },
  // ── Action bar ──────────────────────────────────────────────────────────
  actionBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  actionChip: {
    borderWidth: 1,
    borderColor: colors.accent,
    borderRadius: 100,
    paddingHorizontal: space.md,
    paddingVertical: 6,
  },
  actionChipPressed: {
    backgroundColor: 'rgba(249,115,22,0.12)',
  },
  actionChipComplete: {
    backgroundColor: colors.successBg,
    borderColor: colors.successBorder,
  },
  actionChipCompletePressed: {
    backgroundColor: 'rgba(52,199,89,0.22)',
  },
  actionChipDisabled: {
    opacity: 0.58,
  },
  actionChipText: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  actionChipCompleteText: {
    color: colors.success,
  },
  // ── Action sub-view scaffold ──────────────────────────────────────────────
  actionScroll: {
    padding: space.md,
    gap: space.sm,
  },
  actionPanelTitle: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: '900',
    marginBottom: space.sm,
  },
  // ── Edit form ─────────────────────────────────────────────────────────────
  fieldGroup: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '800',
    letterSpacing: 0,
    textTransform: 'uppercase',
    marginTop: space.md,
    marginBottom: 2,
  },
  fieldLabel: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '700',
    marginTop: space.sm,
    marginBottom: 2,
  },
  actionInput: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    fontSize: fontSize.md,
    color: colors.text,
    backgroundColor: colors.inputBg,
  },
  actionInputDisabled: {
    opacity: 0.62,
  },
  actionInputMulti: {
    minHeight: 80,
    textAlignVertical: 'top',
  },
  actionSaveBtn: {
    marginTop: space.lg,
  },
  actionCloseBtn: {
    marginTop: space.sm,
  },
  actionSuccessText: {
    color: colors.success,
    fontSize: fontSize.sm,
    fontWeight: '700',
    marginTop: space.sm,
  },
  // ── Status transition buttons ─────────────────────────────────────────────
  statusTransBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingVertical: 12,
    marginTop: space.sm,
  },
  statusTransBtnPressed: {
    opacity: 0.7,
  },
  statusTransDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  statusTransText: {
    fontSize: fontSize.sm,
    fontWeight: '700',
    flex: 1,
  },
  // ── Assign driver ─────────────────────────────────────────────────────────
  assignedCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    padding: space.md,
    gap: 4,
    marginBottom: space.sm,
  },
  assignedCardLabel: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  assignedCardName: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '800',
  },
  assignedCardMeta: {
    color: colors.muted,
    fontSize: fontSize.xs,
    marginBottom: space.sm,
  },
  removeDriverBtn: {
    borderWidth: 1,
    borderColor: colors.danger,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingVertical: 8,
    alignSelf: 'flex-start',
  },
  removeDriverBtnPressed: {
    opacity: 0.7,
  },
  removeDriverBtnText: {
    color: colors.danger,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  driverSuggestCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    padding: space.md,
    gap: 3,
    marginTop: space.sm,
  },
  driverSuggestCardSel: {
    borderColor: colors.accent,
    backgroundColor: 'rgba(249,115,22,0.08)',
  },
  driverSuggestCardPressed: {
    opacity: 0.8,
  },
  driverSuggestName: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  driverSuggestNameSel: {
    color: colors.accent,
  },
  driverSuggestMeta: {
    color: colors.muted,
    fontSize: fontSize.xs,
  },
});
