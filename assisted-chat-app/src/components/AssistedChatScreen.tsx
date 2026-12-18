import { HeaderBookingsButton } from './HeaderBookingsButton';
import { DriverJourneysAlert } from './alerts/DriverJourneysAlert';
import { MoreSheet } from './MoreSheet';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { useNow } from '@/hooks/useNow';
import { useIncomingPhoneCall } from '@/hooks/useIncomingPhoneCall';
import { usePhoneLineCaller } from '@/hooks/usePhoneLineCaller';
import { usePhoneLineSummary } from '@/hooks/usePhoneLineSummary';
import { useIncomingCallerHistory } from '@/hooks/useIncomingCallerHistory';
import { useBonlineCallAttribution } from '@/hooks/useBonlineCallAttribution';
import { useBonlineResource } from '@/hooks/useBonlineResource';
import { useLatestRef } from '@/hooks/useLatestRef';
import { recommendLocationSend } from '@/lib/location-send-recommendation';
import {
  addWaitingCallers, nextWaitingCallerExpiry, pruneWaitingCallers, waitingCallerTime, waitingCallersFor, withoutWaitingCaller,
  type WaitingCaller,
} from '@/lib/waiting-callers';
import { canAutofillIncomingPhone, type IncomingPhoneCall } from '@/lib/incoming-phone-call';
import { QuickEntryComposer } from './QuickEntryComposer';
import type { QuickEntryBindings } from '@/hooks/useQuickEntry';
import { BookingScheduleCard } from './BookingScheduleCard';
import { buildBookingSchedulePatch, formatBookingSchedule, getBookingScheduleError } from '@/lib/booking-schedule';
import { getQuickEntryBlockedReason } from '@/lib/quick-entry-draft';
import { getDraftMissingFields, getQuickEntryStepAttention, type DraftMissingField } from '@/lib/quick-entry-fields';
import { isUnusableCustomerEmail, isUnusableCustomerPhone } from '@/lib/optional-customer-fields';
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { EMPTY_DRAFT, useAssistedChatDraft } from '@/hooks/useAssistedChatDraft';
import { useChatOutboxWorker } from '@/hooks/useDurableChatOutbox';
import { useAssistedChatPrice } from '@/hooks/useAssistedChatPrice';
import { useAssistedChatDispatch } from '@/hooks/useAssistedChatDispatch';
import { useAdminPaymentLink } from '@/hooks/useAdminPaymentLink';
import { useAssistedChatLocationShare } from '@/hooks/useAssistedChatLocationShare';
import { useAssistedChatQuoteActions } from '@/hooks/useAssistedChatQuoteActions';
import { useTodayBookings, type TodayBookingItem } from '@/hooks/useTodayBookings';
import { useRecentCustomers } from '@/hooks/useRecentCustomers';
import { useDuplicateBookingWarning } from '@/hooks/useDuplicateBookingWarning';
import { useNewCustomerBookingAlert } from '@/hooks/useNewCustomerBookingAlert';
import { useDriverJourneys } from '@/hooks/useDriverJourneys';
import { usePriceConfirmations } from '@/hooks/usePriceConfirmations';
import { priceConfirmationIdFrom } from '@/types/price-confirmations';
import { completeManualLogout } from '@/lib/manual-logout';
import { ModalPresentationController } from '@/lib/modal-presentation';
import { DriverJourneysModal } from './alerts/DriverJourneysModal';
import { PriceConfirmModal } from './alerts/PriceConfirmModal';
import { useBookingTracking } from '@/hooks/useBookingTracking';
import { useActiveJobs, type ActiveJobItem } from '@/hooks/useActiveJobs';
import { useLiveVisitorCount, type LiveVisitorCountState } from '@/hooks/useLiveVisitorCount';
import { HeaderLiveVisitorCounter } from './HeaderLiveVisitorCounter';
import { HeaderIncomingCallPopup } from './HeaderIncomingCallPopup';
import { IncomingCallerHistoryCard } from './IncomingCallerHistoryCard';
import { BookingTrackingCard } from './tracking/BookingTrackingCard';
import { DriverLocationShareActions } from './tracking/DriverLocationShareActions';
import { DriverAssignSection } from './tracking/DriverAssignSection';
import type {
  AssistedChatDraft,
  AssistedChatPaymentChoice,
  AssistedChatQuoteBreakdown,
  RecentCustomer,
  StripePaymentLinkState,
} from '@/types/assisted-chat';
import type { AdminQuote, AdminQuotePaymentOption, AdminQuoteStatus } from '@/types/admin-quotes';
import { TyreSelectionSection } from './TyreSelectionSection';
import { LockingWheelNutSection } from './LockingWheelNutSection';
import { PriceSummary } from './PriceSummary';
import { CompactQuoteCard, type CompactQuoteStatus } from './quote/CompactQuoteCard';
import { EditQuotePriceModal } from './quote/EditQuotePriceModal';
import { TodayBookingsModal } from './TodayBookingsModal';
import { RecentCustomersModal } from './RecentCustomersModal';
import { ReturningCustomerCard } from './ReturningCustomerCard';
import { useReturningCustomer } from '@/hooks/useReturningCustomer';
import { fillEmptyFromMatch, incomingCallerDetailsBlockReason } from '@/lib/returning-customer';
import type { ReturningCustomerMatch } from '@/types/assisted-chat';
import { DuplicateBookingWarning } from './DuplicateBookingWarning';
import { AdminQuotesModal } from './AdminQuotesModal';
import { AdminBookingsModal } from './AdminBookingsModal';
import { AdminVisitorsModal } from './AdminVisitorsModal';
import { CustomerAudienceCard } from './CustomerAudienceCard';
import { AdminCustomersModal } from './AdminCustomersModal';
import { AdminInvoicesModal } from './AdminInvoicesModal';
import { ProjectSourcesModal } from './ProjectSourcesModal';
import { AddAdminModal } from './AddAdminModal';
import { useRouter } from 'expo-router';
import { MessageSenderModal } from './MessageSenderModal';
import { AdminTrafficModal } from './AdminTrafficModal';
import { SlipVaultModal } from './SlipVaultModal';
import { AdminCallbacksModal } from './AdminCallbacksModal';
import { BonlineCallManagementModal } from './BonlineCallManagementModal';
import { HeaderTodayTakings } from './HeaderTodayTakings';
import { DailyCallersModal } from './DailyCallersModal';
import type { PhoneCallEvent } from '../../modules/tr-phone';
import type { PhoneLineSummary } from '@/lib/phone-wheel';
import { PhoneLineModal } from './PhoneLineModal';
import { WhatsAppModal } from './WhatsAppModal';
import { parseWhatsAppNotification } from '@/lib/whatsapp-presentation';
import { PhoneLineHero } from './PhoneLineHero';
import { MoreCardModal } from './MoreCardModal';
import { forgetPhoneLineDevice } from '@/lib/phone-line';
import { useTodayPayments } from '@/hooks/useTodayPayments';
import { BonlineCallButton } from './BonlineCallButton';
import { AdminRevenueModal } from './AdminRevenueModal';
import { AdminContactsModal } from './AdminContactsModal';
import { AdminDemandModal } from './AdminDemandModal';
import { AdminDevicesModal } from './AdminDevicesModal';
import { AdminAccountModal } from './AdminAccountModal';
import { CopyAddressButton } from './CopyAddressButton';
import type { VirtualLandlineDraftPrefill } from './VirtualLandlineModal';
import { SectionCard, FieldLabel, InlineNotice, AppButton, StatusBanner } from './ui';
import { colors, fontSize, radius, space } from './theme';
import { usePressScale, useOnChangeFadeSlide, useReducedMotion } from './motion';
import { AppIcon, type AppIconName } from './icons/AppIcon';
import { api, getAdminToken, getApiContextRevision } from '@/lib/api';
import { getAdminSessionRevision } from '@/hooks/useAdminSession';
import { downloadInvoicePdfToDevice } from '@/lib/invoice-download';
import {
  getPaymentLinkStatusLabel,
  getStripeCheckButtonLabel,
  type PaymentLinkLiveStatus,
} from '@/lib/payment-link-status';
import { buildCustomerMessage, buildWhatsAppUrl } from '@/lib/customer-message';
import { copyToClipboard } from '@/lib/clipboard';
import {
  formatGbp,
  isValidUkPhone,
  getEmailDomainSuggestions,
  normalizeContactPhone,
  normalizeEmailAddress,
  normalizePhoneForDial,
  normalizePhoneForWhatsApp,
} from '@/lib/money';
import {
  clearAdminBadge,
  unregisterAdminPushNotifications,
  consumePendingOpenBookings,
  getDismissedUrgentBookingId,
  setDismissedUrgentBookingId,
  addAdminNotificationResponseListener,
  addAdminNotificationReceivedListener,
  getLastAdminNotificationResponseData,
  getUrgentBookingNotificationOpenRequest,
  getDriverJourneyNotificationOpenRequest,
  type NotificationSubscription,
} from '@/lib/notifications';
import { isNotificationStartupDisabled } from '@/lib/notification-startup-config';
import { callbackNotificationDisposition, parseCallbackNotificationOpenRequest, parseChatNotificationOpenRequest, parsePaymentFollowUpNotificationOpenRequest,
  type ChatNotificationChannel, type PendingCallbackNotification } from '@/lib/notification-safety';
import {
  ensureUrgentAlertsArmed,
  type UrgentAlertsReadinessState,
  showLocalUrgentBookingAlert,
  clearTopicSubscriptionFlag,
} from '@/lib/urgent-alerts';
import { NotificationReliabilityCard } from './alerts/NotificationReliabilityCard';
import {
  buildBookingTyreLinePayload,
  createBookingTyreLine,
  formatAssistedChatServiceType,
  getAssistedChatWorkflow,
  getManualLocationBlockedReason,
  hasAssistedChatTyre,
  isAssistedChatServiceOnly,
  primaryBookingTyreLine,
  summarizeBookingTyreLines,
  totalBookingTyreQuantity,
  type AssistedChatStage,
} from '@/lib/assisted-chat-workflow';
import {
  deriveOperatorWorkflowSteps,
  stageForStepId,
} from '@/lib/operator-workflow-state';
import {
  ASSISTED_CHAT_HEADER_INFO_MIN_WIDTH,
  ASSISTED_CHAT_HEADER_MIN_BUTTON_HEIGHT,
} from '@/lib/header-layout';
import {
  formatHeaderNotificationBadge,
  getHeaderNotificationAccessibilityLabel,
  type HeaderNotificationVisualState,
} from '@/lib/header-notifications';
import {
  logStartupCheckpoint,
  logStartupModuleCompleted,
  logStartupModuleFailed,
  logStartupModuleStarted,
} from '@/lib/startup-logging';
import { OperatorStepProgress } from './workflow/OperatorStepProgress';

logStartupModuleStarted('Assisted Chat module');

let cachedStartupNotificationResponse: Promise<unknown | null> | null = null;
let startupNotificationResponseHandled = false;

interface AssistedChatScreenProps {
  user?: { name: string; email: string } | null;
  onLogout?: () => void | Promise<void>;
  activeProjectId?: string | null;
  workspaceSourceApp?: string | null;
  workspaceLabel?: string;
}

interface SheetAction {
  id: string;
  label: string;
  icon?: AppIconName;
  description?: string;
  disabledReason?: string | null;
  destructive?: boolean;
  onPress: () => void | Promise<void>;
}

interface ActionNotice {
  kind: 'ok' | 'err' | 'info' | 'warn';
  text: string;
}

const startupImportsLogged = new Set<string>();

function requireStartupModule<T>(label: string, load: () => T): T {
  if (startupImportsLogged.has(label)) return load();
  logStartupModuleStarted(label);
  try {
    const mod = load();
    startupImportsLogged.add(label);
    logStartupModuleCompleted(label);
    return mod;
  } catch (error) {
    logStartupModuleFailed(label, error);
    throw error;
  }
}

const DEPOSIT_PERCENT = 20;
const DRIVER_NEARBY_ALERT_MINUTES = 5;

const CLEAR_DRAFT_TITLE = 'Clear this draft?';
const CLEAR_DRAFT_MESSAGE = 'Customer details, location, tyres, price and notes on this screen will be removed. Saved quotes and bookings are not affected.';

/** Clearing wipes the whole operator workflow, so it always asks first. */
function confirmClearDraft(): Promise<boolean> {
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    return Promise.resolve(window.confirm(`${CLEAR_DRAFT_TITLE}\n\n${CLEAR_DRAFT_MESSAGE}`));
  }
  return new Promise((resolve) => {
    Alert.alert(CLEAR_DRAFT_TITLE, CLEAR_DRAFT_MESSAGE, [
      { text: 'Keep draft', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Clear draft', style: 'destructive', onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) });
  });
}

/** Recording a payment is a financial record, so it always asks first. */
function confirmManualPayment(kind: 'full' | 'deposit', amountText: string, stripeLinkSent: boolean): Promise<boolean> {
  const title = kind === 'deposit' ? 'Mark deposit as paid?' : 'Mark as fully paid?';
  const message = `Record ${amountText} as paid outside Tyre Rescue's Stripe links (another payment link or bank transfer). This is saved on the booking with your name.${stripeLinkSent ? ' The Stripe link already sent stays open: tell the customer not to use it.' : ''}`;
  if (Platform.OS === 'web' && typeof window !== 'undefined') return Promise.resolve(window.confirm(`${title}\n\n${message}`));
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
      { text: kind === 'deposit' ? 'Mark deposit paid' : 'Mark paid', onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) });
  });
}

function DeferredVirtualLandlineModal(props: {
  visible: boolean;
  onClose: () => void;
  onCreateDraft: (draft: VirtualLandlineDraftPrefill) => Promise<boolean>;
}) {
  if (!props.visible) return null;
  const { VirtualLandlineModal } = requireStartupModule(
    'Virtual Landline import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./VirtualLandlineModal') as typeof import('./VirtualLandlineModal'),
  );
  return <VirtualLandlineModal {...props} />;
}

function DeferredChatHubModal(props: {
  visible: boolean;
  initialConversationId?: string | null;
  initialConversationChannel?: ChatNotificationChannel;
  initialConversationNonce?: number;
  onOpenBooking?: (bookingRef: string) => void;
  onClose: () => void;
  onDismiss: () => void;
}) {
  const [hasOpened, setHasOpened] = useState(props.visible);
  if (props.visible && !hasOpened) setHasOpened(true);
  if (!hasOpened && !props.visible) return null;
  const { ChatHubModal } = requireStartupModule(
    'Chat Hub import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./ChatHubModal') as typeof import('./ChatHubModal'),
  );
  return <ChatHubModal {...props} />;
}

function DeferredDriverChatModal(props: {
  visible: boolean;
  bookingId: string | null;
  bookingRef: string | null;
  onClose: () => void;
  onDismiss: () => void;
}) {
  const [hasOpened, setHasOpened] = useState(props.visible);
  if (props.visible && !hasOpened) setHasOpened(true);
  if (!hasOpened && !props.visible) return null;
  const { DriverChatModal } = requireStartupModule(
    'Driver Chat import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./DriverChatModal') as typeof import('./DriverChatModal'),
  );
  return <DriverChatModal {...props} />;
}

function RetainedAdminAccountModal(props: ComponentProps<typeof AdminAccountModal>) {
  const [hasOpened, setHasOpened] = useState(props.visible);
  if (props.visible && !hasOpened) setHasOpened(true);
  return hasOpened || props.visible ? <AdminAccountModal {...props} /> : null;
}

function DeferredUrgentBookingPopup(props: ComponentProps<typeof import('./alerts/UrgentBookingPopup')['UrgentBookingPopup']>) {
  if (!props.visible) return null;
  const { UrgentBookingPopup } = requireStartupModule(
    'Urgent Booking Popup import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./alerts/UrgentBookingPopup') as typeof import('./alerts/UrgentBookingPopup'),
  );
  return <UrgentBookingPopup {...props} />;
}

function DeferredAdminStockModal(props: ComponentProps<typeof import('./AdminStockModal')['AdminStockModal']>) {
  if (!props.visible) return null;
  const { AdminStockModal } = requireStartupModule(
    'Admin Stock import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./AdminStockModal') as typeof import('./AdminStockModal'),
  );
  return <AdminStockModal {...props} />;
}

function DeferredGarageModal(props: ComponentProps<typeof import('./GarageModal')['GarageModal']>) {
  if (!props.visible) return null;
  const { GarageModal } = requireStartupModule(
    'Garage import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./GarageModal') as typeof import('./GarageModal'),
  );
  return <GarageModal {...props} />;
}

function DeferredActiveJobsModal(props: ComponentProps<typeof import('./ActiveJobsModal')['ActiveJobsModal']>) {
  if (!props.visible) return null;
  const { ActiveJobsModal } = requireStartupModule(
    'Active Jobs import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./ActiveJobsModal') as typeof import('./ActiveJobsModal'),
  );
  return <ActiveJobsModal {...props} />;
}

function DeferredRoutesModal(props: ComponentProps<typeof import('./RoutesModal')['RoutesModal']>) {
  if (!props.visible) return null;
  const { RoutesModal } = requireStartupModule(
    'Routes import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./RoutesModal') as typeof import('./RoutesModal'),
  );
  return <RoutesModal {...props} />;
}

function DeferredActiveJobMapModal(props: ComponentProps<typeof import('./ActiveJobsModal')['ActiveJobMapModal']>) {
  if (!props.visible) return null;
  const { ActiveJobMapModal } = requireStartupModule(
    'Active Job Map import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./ActiveJobsModal') as typeof import('./ActiveJobsModal'),
  );
  return <ActiveJobMapModal {...props} />;
}

function DeferredTrackingModal(props: ComponentProps<typeof import('./TrackingModal')['TrackingModal']>) {
  if (!props.visible) return null;
  const { TrackingModal } = requireStartupModule(
    'Tracking Modal import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native modal loading until opened to protect iOS startup.
    () => require('./TrackingModal') as typeof import('./TrackingModal'),
  );
  return <TrackingModal {...props} />;
}

function DeferredLocationSection(props: ComponentProps<typeof import('./LocationSection')['LocationSection']>) {
  const { LocationSection } = requireStartupModule(
    'Location Section import',
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Defer native location loading until this section is rendered to protect iOS startup.
    () => require('./LocationSection') as typeof import('./LocationSection'),
  );
  return <LocationSection {...props} />;
}

const PAYMENT_OPTIONS: ReadonlyArray<{ value: AdminQuotePaymentOption; label: string; description: string }> = [
  { value: 'FULL_PAYMENT', label: 'Full payment', description: 'Customer completes the full Stripe payment.' },
  { value: 'DEPOSIT_20', label: 'Deposit 20%', description: 'Customer pays 20% now and the balance on arrival.' },
  { value: 'CASH_ON_ARRIVAL', label: 'Cash on arrival', description: 'Driver collects cash when the job is complete.' },
  { value: 'PAYMENT_LINK', label: 'Send payment link', description: 'Send a secure payment link before dispatch.' },
];

const CONFIRMED_QUOTE_STATUSES: readonly AdminQuoteStatus[] = [
  'CONFIRMED_BY_PHONE',
  'PAYMENT_PENDING',
  'PAID',
];

const ALERT_ARM_RETRY_DELAYS_MS = [3000, 10000, 30000, 30000, 30000, 30000];
/** How long a caller whose number went into no booking stays offered. */
const CALLER_OFFER_WINDOW_MS = 5 * 60_000;

type PremiumTone = 'orange' | 'blue' | 'green' | 'red' | 'neutral' | 'warn';

/** The colour of the step panel. The big title above it gave way to the phone line (owner, 17 Dec 2026). */
function heroToneForStage(stage: AssistedChatStage): PremiumTone {
  switch (stage) {
    case 'CUSTOMER':
    case 'LOCATION':
      return 'orange';
    case 'TYRE':
    case 'PAYMENT':
      return 'blue';
    case 'READY_TO_DISPATCH':
      return 'warn';
    case 'PRICE':
    case 'QUOTE':
    case 'CONFIRMATION':
    case 'DISPATCHED':
      return 'green';
  }
}

function activePanelCopyForStage(stage: AssistedChatStage): { title: string; helper: string; icon: AppIconName } {
  switch (stage) {
    case 'CUSTOMER':
      return { title: 'Customer', helper: 'Capture reliable contact details for the job.', icon: 'user' };
    case 'LOCATION':
      return { title: 'Location', helper: 'Find the customer and send a location link if needed.', icon: 'map-marker' };
    case 'TYRE':
      return { title: 'Tyre', helper: 'Record service type, tyre details, and locking nut status.', icon: 'life-ring' };
    case 'PRICE':
      return { title: 'Quote', helper: 'Calculate and save the agreed customer price.', icon: 'file-text-o' };
    case 'QUOTE':
    case 'CONFIRMATION':
      return { title: 'Quote check', helper: 'Review the agreed total before moving to payment.', icon: 'check-circle' };
    case 'PAYMENT':
      return { title: 'Payment', helper: 'Select payment method and create the booking.', icon: 'credit-card' };
    case 'READY_TO_DISPATCH':
      return { title: 'Dispatch review', helper: 'Final check before sending to the driver.', icon: 'road' };
    case 'DISPATCHED':
      return { title: 'Live dispatch', helper: 'Manage driver assignment, tracking, and payment follow-up.', icon: 'truck' };
  }
}

function formatPence(pence: number): string {
  if (!Number.isFinite(pence)) return formatGbp(0);
  return formatGbp(pence / 100);
}

function getQuotePricingDistanceMiles(
  quote: AssistedChatQuoteBreakdown | null | undefined,
): number | null {
  if (!quote) return null;
  if (quote.distanceMiles != null && Number.isFinite(quote.distanceMiles)) return quote.distanceMiles;
  if (quote.distanceKm != null && Number.isFinite(quote.distanceKm)) return quote.distanceKm * 0.621371;
  return null;
}

function getDepositSummary(priceAmountPence: number): { depositAmountPence: number; remainingBalancePence: number } {
  const depositAmountPence = Math.round((priceAmountPence * DEPOSIT_PERCENT) / 100);
  return { depositAmountPence, remainingBalancePence: priceAmountPence - depositAmountPence };
}

function isQuoteConfirmed(quote: AdminQuote | null): boolean {
  if (!quote) return false;
  return Boolean(
    quote.confirmedAt ||
      quote.selectedPaymentOption ||
      CONFIRMED_QUOTE_STATUSES.includes(quote.quoteStatus),
  );
}

function computeCompactQuoteStatus(args: {
  activeQuote: AdminQuote | null;
  savedQuoteRef: string | null;
  quoteConfirmed: boolean;
  paymentLink: StripePaymentLinkState | null;
}): CompactQuoteStatus {
  const { activeQuote, savedQuoteRef, quoteConfirmed, paymentLink } = args;
  if (activeQuote?.quoteStatus === 'PAID') return 'PAYMENT_CONFIRMED';
  if (paymentLink) return 'PAYMENT_LINK_SENT';
  if (quoteConfirmed) return 'CONFIRMED';
  if (savedQuoteRef) return 'SAVED';
  return 'NOT_SAVED';
}

function formatQuoteDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatQuoteExpiryStatus(quote: AdminQuote | null, hasSavedQuote: boolean): string | null {
  if (!hasSavedQuote) return null;
  if (!quote) return 'Valid until unknown';
  if (quote.isExpired) return 'Expired';
  const expiresAt = new Date(quote.expiresAt);
  const remainingMs = expiresAt.getTime() - Date.now();
  if (!Number.isFinite(remainingMs) || Number.isNaN(expiresAt.getTime())) return 'Valid until unknown';
  if (remainingMs <= 0) return 'Expired';
  const remainingMinutes = Math.max(1, Math.round(remainingMs / 60000));
  if (remainingMinutes < 120) {
    const hours = Math.floor(remainingMinutes / 60);
    const minutes = remainingMinutes % 60;
    return hours > 0 ? `Expires in ${hours}h ${minutes}m` : `Expires in ${minutes}m`;
  }
  return `Valid until ${formatQuoteDateTime(quote.expiresAt)}`;
}

function paymentOptionLabel(option: AdminQuotePaymentOption | null | undefined): string {
  if (!option) return 'Not selected';
  if (option === 'DEPOSIT_15') return 'Deposit 20%';
  return PAYMENT_OPTIONS.find((item) => item.value === option)?.label ?? option;
}

function paymentChoiceLabel(choice: AssistedChatPaymentChoice | null): string {
  if (choice === 'deposit') return 'Deposit 20%';
  if (choice === 'cash') return 'Cash on arrival';
  if (choice === 'full') return 'Full payment link';
  return 'Not selected';
}

function hasDraftContent(draft: AssistedChatDraft): boolean {
  return Boolean(
    draft.customer.phone ||
      draft.customer.name ||
      draft.customer.email ||
      draft.location.address ||
      draft.location.lat != null ||
      buildBookingTyreLinePayload(draft.tyreLines).length > 0 ||
      draft.note ||
      draft.bookingType === 'scheduled' ||
      draft.quote ||
      draft.dispatchedRefNumber,
  );
}

function buildCustomerDetails(draft: AssistedChatDraft): string {
  const lines: string[] = ['Customer details', formatBookingSchedule(draft)];
  lines.push(`Name: ${draft.customer.name.trim() || 'New customer'}`);
  if (draft.customer.phone.trim()) lines.push(`Phone: ${draft.customer.phone.trim()}`);
  if (draft.customer.email.trim()) lines.push(`Email: ${draft.customer.email.trim()}`);
  return lines.join('\n');
}

function buildJobDetails(
  draft: AssistedChatDraft,
  effectiveTotal: number,
  lockingNutCharge: number,
  selectedPaymentOption: AdminQuotePaymentOption,
): string {
  const lines: string[] = ['Tyre Rescue Assisted Chat draft'];
  lines.push(`Service: ${formatAssistedChatServiceType(draft.serviceType)}`);
  lines.push(formatBookingSchedule(draft));
  if (draft.customer.name.trim()) lines.push(`Customer: ${draft.customer.name.trim()}`);
  if (draft.customer.phone.trim()) lines.push(`Phone: ${draft.customer.phone.trim()}`);
  if (draft.location.address.trim()) lines.push(`Address: ${draft.location.address.trim()}`);
  if (draft.location.lat != null && draft.location.lng != null) {
    lines.push(`Coordinates: ${draft.location.lat.toFixed(6)}, ${draft.location.lng.toFixed(6)}`);
  }
  const serviceOnly = isAssistedChatServiceOnly(draft.serviceType);
  const tyreSummary = serviceOnly ? [] : summarizeBookingTyreLines(draft.tyreLines);
  if (draft.serviceType === 'locking_nut') {
    lines.push('No tyre replacement or repair is included.');
  } else if (draft.serviceType === 'assess') {
    lines.push('Final tyre cost will be confirmed after inspection.');
  } else if (tyreSummary.length > 0) {
    lines.push('Tyres:');
    tyreSummary.forEach((line) => lines.push(`- ${line}`));
  }
  if (!serviceOnly) {
    lines.push(
      `Locking wheel nut: ${
        draft.lockingNut.answer === 'yes'
          ? 'Customer has it'
          : draft.lockingNut.answer === 'no'
          ? 'Customer does not have it'
          : 'Not asked / optional'
      }`,
    );
  }
  if (!serviceOnly && lockingNutCharge > 0) lines.push(`Locking wheel nut removal: ${formatGbp(lockingNutCharge)}`);
  if (draft.note.trim()) lines.push(`Driver note: ${draft.note.trim()}`);
  if (draft.quote) {
    lines.push(`Total: ${formatGbp(effectiveTotal)}`);
  }
  if (draft.savedQuoteRef) lines.push(`Quote ref: ${draft.savedQuoteRef}`);
  lines.push(`Payment option: ${paymentOptionLabel(selectedPaymentOption)}`);
  if (draft.paymentLink) {
    lines.push(`Payment link: ${draft.paymentLink.paymentUrl}`);
    lines.push(`Payment link amount: ${formatPence(draft.paymentLink.amountPence)}`);
    if (draft.paymentLink.remainingBalancePence != null) {
      lines.push(`Balance on arrival: ${formatPence(draft.paymentLink.remainingBalancePence)}`);
    }
  }
  if (draft.dispatchedRefNumber) lines.push(`Booking ref: ${draft.dispatchedRefNumber}`);
  return lines.join('\n');
}

function buildPaymentMessage(paymentLink: StripePaymentLinkState, draft: AssistedChatDraft, effectiveTotal: number): string {
  const bookingReady = Boolean(draft.dispatchedRefNumber || draft.dispatchedBookingId);
  const recordLabel = bookingReady ? 'booking' : 'quote';
  const referenceLabel = bookingReady ? 'Booking ref' : 'Quote ref';
  const reference = bookingReady
    ? draft.dispatchedRefNumber ?? paymentLink.refNumber
    : draft.savedQuoteRef ?? paymentLink.refNumber;
  const lines: string[] = [];
  lines.push('Hi, this is Tyre Rescue.');
  lines.push(
    paymentLink.kind === 'deposit'
      ? `Your ${recordLabel} is ready. Please pay the 20% deposit using this secure payment link:`
      : `Your ${recordLabel} is ready. Please complete the full payment using this secure payment link:`,
  );
  lines.push(paymentLink.paymentUrl);
  lines.push('');
  lines.push(`${referenceLabel}: ${reference}`);
  lines.push(`Service: ${formatAssistedChatServiceType(draft.serviceType)}`);
  lines.push(formatBookingSchedule(draft));
  lines.push(paymentLink.kind === 'deposit' ? `Deposit due now: ${formatPence(paymentLink.amountPence)}` : `Amount due: ${formatPence(paymentLink.amountPence)}`);
  if (paymentLink.remainingBalancePence != null) lines.push(`Balance due on-site: ${formatPence(paymentLink.remainingBalancePence)}`);
  lines.push(`${bookingReady ? 'Total to pay' : 'Quote total'}: ${formatGbp(effectiveTotal)}`);
  if (draft.location.address) lines.push(`Address: ${draft.location.address}`);
  const serviceOnly = isAssistedChatServiceOnly(draft.serviceType);
  const tyreSummary = serviceOnly ? [] : summarizeBookingTyreLines(draft.tyreLines);
  if (draft.serviceType === 'locking_nut') {
    lines.push('No tyre replacement or repair is included.');
  } else if (draft.serviceType === 'assess') {
    lines.push('Final tyre cost will be confirmed after inspection.');
  } else if (tyreSummary.length > 0) {
    lines.push('Tyres:');
    tyreSummary.forEach((line) => lines.push(`- ${line}`));
  }
  return lines.join('\n');
}

function genericWhatsAppUrl(message: string): string {
  return `https://wa.me/?text=${encodeURIComponent(message)}`;
}

function StageContainer({ stageKey, children }: { stageKey: string; children: import('react').ReactNode }) {
  const style = useOnChangeFadeSlide(stageKey, { distance: 14, duration: 230 });
  return <Animated.View style={style}>{children}</Animated.View>;
}

export function AssistedChatScreen({ onLogout, activeProjectId, workspaceSourceApp = null, workspaceLabel = 'All workspaces' }: AssistedChatScreenProps = {}) {
  useChatOutboxWorker(`${getAdminSessionRevision()}:${getApiContextRevision()}`);
  const driverJourneys = useDriverJourneys(activeProjectId);
  const openDriverJourney = driverJourneys.open;
  // Customers' prices from the location link, waiting for staff to confirm.
  const priceConfirmations = usePriceConfirmations();
  const openPriceConfirmation = priceConfirmations.open;
  const driverJourneyUnread = driverJourneys.unreadCount;
  const router = useRouter();
  const { draft, hydrated, update, replace, clear } = useAssistedChatDraft();
  const draftRef = useLatestRef(draft);
  const [noteInput, setNoteInput] = useState('');
  const [noteSynced, setNoteSynced] = useState(false);
  const [callDraftGeneration, setCallDraftGeneration] = useState(0);
  const callAssistApiRevision = getApiContextRevision();
  const callAssistSessionRevision = getAdminSessionRevision();
  const callAssistKeyPrefix = `${activeProjectId ?? 'tyrerescue'}:${callAssistApiRevision}:${callAssistSessionRevision}`;
  const callAssistKey = `${callAssistKeyPrefix}:${callDraftGeneration}`;
  // Quick entry text carried into the draft that 'New draft' starts; only the
  // composer mounted under that exact key reads it.
  const [quickEntrySeed, setQuickEntrySeed] = useState<{ key: string; text: string } | null>(null);
  // The draft (callAssistKey) in which Quick entry last wrote a patch. Missing
  // booking fields turn yellow only there, so a fresh draft never starts yellow
  // and New draft or an account switch clears it without a reset.
  const [quickEntryAttentionKey, setQuickEntryAttentionKey] = useState<string | null>(null);
  const callAssistKeyRef = useLatestRef(callAssistKey);
  const paymentActionScope = useLatestRef({ key: callAssistKey, draft });
  const paymentUiMounted = useRef(true);
  useEffect(() => {
    paymentUiMounted.current = true;
    return () => { paymentUiMounted.current = false; };
  }, []);
  const isPaymentActionCurrent = useCallback(() => paymentUiMounted.current && api.hasAdminToken
    && paymentActionScope.current.key === callAssistKey && paymentActionScope.current.draft === draft
    && getApiContextRevision() === callAssistApiRevision && getAdminSessionRevision() === callAssistSessionRevision,
  [callAssistApiRevision, callAssistKey, callAssistSessionRevision, draft, paymentActionScope]);
  const [phoneInput, setPhoneInput] = useState(draft.customer.phone);
  // Which contact box has focus: its 'will not be saved' hint waits until the
  // admin leaves it, so typing a number or an email is not flagged half-way.
  const [contactFocus, setContactFocus] = useState<'phone' | 'email' | null>(null);
  const phoneInputRef = useLatestRef(phoneInput);
  const phoneFocusedRef = useRef(false);
  const [pendingIncomingCall, setPendingIncomingCall] = useState<IncomingPhoneCall | null>(null);
  // Other callers whose number went into no booking: kept, not dropped, when
  // a second customer rings or several ring together.
  const [waitingCallers, setWaitingCallers] = useState<WaitingCaller[]>([]);
  const [incomingCallPopup, setIncomingCallPopup] = useState<IncomingPhoneCall | null>(null);
  const [dismissedCallerHistoryPopupKey, setDismissedCallerHistoryPopupKey] = useState<string | null>(null);
  const incomingCallerScope = `${activeProjectId ?? 'tyrerescue'}:${getApiContextRevision()}:${getAdminSessionRevision()}`;
  const bonlineProjectEnabled = !activeProjectId || activeProjectId === 'tyrerescue';
  const callAttributionError = useBonlineCallAttribution(draft, incomingCallerScope, hydrated && bonlineProjectEnabled);
  const followUpQueue = useBonlineResource<{ enabled: boolean; summary?: { openFollowUps: number; overdueFollowUps: number } }>(
    hydrated && bonlineProjectEnabled && api.hasAdminToken, '/api/mobile/admin/phone/calls?followUp=open&limit=1');
  const [incomingCaller, setIncomingCaller] = useState<{ call: IncomingPhoneCall; scope: string } | null>(null);
  const incomingCallerRef = useLatestRef(incomingCaller);
  const activeIncomingCaller = incomingCaller?.scope === incomingCallerScope ? incomingCaller.call : null;
  const [phoneSynced, setPhoneSynced] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [quotesOpen, setQuotesOpen] = useState(false);
  const [bookingsOpen, setBookingsOpen] = useState(false);
  const [bookingInitialRef, setBookingInitialRef] = useState<string | null>(null);
  const [bookingInitialSource, setBookingInitialSource] = useState<string | null>(workspaceSourceApp);
  const [projectSourcesOpen, setProjectSourcesOpen] = useState(false);
  const [visitorsOpen, setVisitorsOpen] = useState(false);
  const [customersScope, setCustomersScope] = useState<string | null>(null);
  const [customersDismissing, setCustomersDismissing] = useState(false);
  const [customerManagementRevision, setCustomerManagementRevision] = useState(0);
  const customersScopeKey = `${activeProjectId ?? 'tyrerescue'}:${getApiContextRevision()}:${getAdminSessionRevision()}`;
  const customersOpen = api.hasAdminToken && customersScope === customersScopeKey;
  const [invoicesOpen, setInvoicesOpen] = useState(false);
  const [stockOpen, setStockOpen] = useState(false);
  const [garageOpen, setGarageOpen] = useState(false);
  const [trafficOpen, setTrafficOpen] = useState(false);
  const [slipVaultOpen, setSlipVaultOpen] = useState(false);
  const [callbacksOpen, setCallbacksOpen] = useState(false);
  const [bonlineCallsOpen, setBonlineCallsOpen] = useState(false);
  const [dailyCallersOpen, setDailyCallersOpen] = useState(false);
  const [dailyCallersDismissing, setDailyCallersDismissing] = useState(false);
  const [phoneLineOpen, setPhoneLineOpen] = useState(false);
  const [phoneLineFilter, setPhoneLineFilter] = useState<'all' | 'missed'>('all');
  // WhatsApp on our line (owner, 18 Dec 2026). tap: one number per push tap, so a second push from the same customer opens them again.
  const [whatsAppOpen, setWhatsAppOpen] = useState(false);
  const [whatsAppContact, setWhatsAppContact] = useState<{ contact: string; tap: number } | null>(null);
  const [pendingWhatsApp, setPendingWhatsApp] = useState<{ contact: string; apiRevision: number; sessionRevision: number; tap: number } | null>(null);
  const whatsAppTapRef = useRef(0);
  // The location step's send sheet, opened by the phone line's Send link.
  const [locationSendOpen, setLocationSendOpen] = useState(false);
  // Owner (17 Dec 2026): Quick entry and Workspace moved off the home screen into More.
  const [quickEntryOpen, setQuickEntryOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceDismissing, setWorkspaceDismissing] = useState(false);
  /** iOS presents one screen at a time: Manage customers opens once Workspace has gone. */
  const afterWorkspaceClose = useRef<(() => void) | null>(null);
  // iOS cannot present Bookings (or a dialog) over the calls list: act once the list has gone.
  const afterCallersRef = useRef<{ kind: 'booking'; refNumber: string } | { kind: 'new'; phone: string } | null>(null);
  const [bonlineCallsDismissing, setBonlineCallsDismissing] = useState(false);
  const [callbacksDismissing, setCallbacksDismissing] = useState(false);
  const [pendingCallbackNotification, setPendingCallbackNotification] = useState<PendingCallbackNotification | null>(null);
  const lastCallbackNotificationRef = useRef<string | null>(null);
  const [revenueOpen, setRevenueOpen] = useState(false);
  const [contactsOpen, setContactsOpen] = useState(false);
  const [demandOpen, setDemandOpen] = useState(false);
  const [addAdminOpen, setAddAdminOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [modalPresentation] = useState(() => new ModalPresentationController());
  const primaryPresentation = useSyncExternalStore(modalPresentation.subscribe, modalPresentation.getState, modalPresentation.getState);
  const [activeJobsOpen, setActiveJobsOpen] = useState(false);
  const [routesOpen, setRoutesOpen] = useState(false);
  const [activeJobsInitialSource, setActiveJobsInitialSource] = useState<string | null>(workspaceSourceApp);
  const [driverTrackingOpen, setDriverTrackingOpen] = useState(false);
  const [chatHubOpen, setChatHubOpen] = useState(false);
  // tap: one number per notification tap, so tapping a second push for the same thread opens it again.
  const [chatNotificationTarget, setChatNotificationTarget] = useState<{ conversationId: string; channel: ChatNotificationChannel; apiRevision: number; sessionRevision: number; tap: number } | null>(null);
  const [pendingChatNotification, setPendingChatNotification] = useState<{ conversationId: string; channel: ChatNotificationChannel; apiRevision: number; sessionRevision: number; tap: number } | null>(null);
  const chatNotificationTapRef = useRef(0);
  const [messageSenderOpen, setMessageSenderOpen] = useState(false);
  const [virtualLandlineOpen, setVirtualLandlineOpen] = useState(false);
  const [trackingMapOpen, setTrackingMapOpen] = useState(false);
  const [duplicateAck, setDuplicateAck] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreDismissing, setMoreDismissing] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [editingStage, setEditingStage] = useState<AssistedChatStage | null>(null);
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [headerInvoiceLoading, setHeaderInvoiceLoading] = useState(false);
  const [manualPaymentBusy, setManualPaymentBusy] = useState<'full' | 'deposit' | null>(null);
  const [editPriceOpen, setEditPriceOpen] = useState(false);
  const [breakdownVisible, setBreakdownVisible] = useState(false);
  const [notifSetupOpen, setNotifSetupOpen] = useState(false);
  const [alertReadinessState, setAlertReadinessState] = useState<UrgentAlertsReadinessState>('checking');
  const [armingCycle, setArmingCycle] = useState(0);
  const notificationsStartupStarted = useRef(false);
  const notificationsStartupCompleted = useRef(false);
  const liveVisitors = useLiveVisitorCount(api.hasAdminToken);
  // Same scope as the Bookings button: one workspace, or all of them.
  const todayTakingsPence = useTodayPayments(api.hasAdminToken, workspaceSourceApp);
  const openBookingsInApp = useCallback((refNumber: string | null = null, sourceApp: string | null = workspaceSourceApp) => {
    setBookingInitialRef(refNumber);
    setBookingInitialSource(sourceApp);
    setBookingsOpen(true);
  }, [workspaceSourceApp]);
  const closeBookingsInApp = useCallback(() => {
    setBookingsOpen(false);
    setBookingInitialRef(null);
    setBookingInitialSource(workspaceSourceApp);
  }, [workspaceSourceApp]);
  const openActiveJobsInApp = useCallback((sourceApp: string | null = workspaceSourceApp) => {
    setActiveJobsInitialSource(sourceApp);
    setActiveJobsOpen(true);
  }, [workspaceSourceApp]);
  const closeActiveJobsInApp = useCallback(() => {
    setActiveJobsOpen(false);
    setActiveJobsInitialSource(workspaceSourceApp);
  }, [workspaceSourceApp]);
  const handleNotificationOpenData = useCallback((data: unknown) => {
    const priceConfirmationId = priceConfirmationIdFrom(data);
    if (priceConfirmationId) {
      if (!api.hasAdminToken) return;
      void openPriceConfirmation(priceConfirmationId);
      return;
    }
    const callbackRequest = parseCallbackNotificationOpenRequest(data);
    if (callbackRequest) {
      if (!api.hasAdminToken) return;
      const request = { ...callbackRequest, apiRevision: getApiContextRevision(), sessionRevision: getAdminSessionRevision() };
      if (lastCallbackNotificationRef.current !== `${request.apiRevision}:${request.sessionRevision}:${request.callbackId}`) setPendingCallbackNotification(request);
      return;
    }
    const chatRequest = parseChatNotificationOpenRequest(data);
    if (chatRequest) {
      if (!api.hasAdminToken) return;
      setPendingChatNotification({ ...chatRequest, apiRevision: getApiContextRevision(), sessionRevision: getAdminSessionRevision(), tap: ++chatNotificationTapRef.current });
      return;
    }
    const journeyRequest = getDriverJourneyNotificationOpenRequest(data);
    if (journeyRequest) {
      void openDriverJourney(journeyRequest.eventId);
      return;
    }
    const followUpRequest = parsePaymentFollowUpNotificationOpenRequest(data);
    if (followUpRequest) {
      if (!api.hasAdminToken) return;
      openBookingsInApp(followUpRequest.refNumber, null);
      return;
    }
    const whatsAppRequest = parseWhatsAppNotification(data);
    if (whatsAppRequest) {
      if (!api.hasAdminToken) return;
      setPendingWhatsApp({ contact: whatsAppRequest, apiRevision: getApiContextRevision(), sessionRevision: getAdminSessionRevision(), tap: ++whatsAppTapRef.current });
      return;
    }
    const request = getUrgentBookingNotificationOpenRequest(data);
    if (!request) {
      logStartupCheckpoint('notifications.open-request.ignored', {
        reason: 'missing-route-or-booking-id',
      });
      return;
    }
    openBookingsInApp(request.refNumber, null);
    void clearAdminBadge().catch((error) => {
      logStartupModuleFailed('notifications.open-request.clear-badge.failed', error);
    });
  }, [openBookingsInApp, openDriverJourney, openPriceConfirmation]);

  const insets = useSafeAreaInsets();
  const bottomBarPaddingBottom = Math.max(insets.bottom + 8, 16);
  const scrollPaddingBottom = 132 + bottomBarPaddingBottom;

  useEffect(() => {
    logStartupModuleStarted('Assisted Chat screen');
    logStartupCheckpoint('protected.screen.mounted', { screen: 'AssistedChatScreen' });
    logStartupCheckpoint('Assisted Chat mounted');
    logStartupModuleCompleted('Assisted Chat screen');
  }, []);

  // ── Push Notifications ─────────────────────────────────────────────────────

  // Register and confirm urgent alert readiness after login/app startup.
  // We keep retrying while the app is open so the operator gets an explicit
  // armed/not-armed state instead of assuming alerts are active.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (isNotificationStartupDisabled()) {
      logStartupCheckpoint('notifications.startup.skipped', { reason: 'startup-disabled' });
      setAlertReadinessState('not_armed');
      return;
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const markNotificationsStarted = () => {
      if (notificationsStartupStarted.current) return;
      notificationsStartupStarted.current = true;
      logStartupModuleStarted('postLogin.initialization', { service: 'notifications' });
      logStartupCheckpoint('postLogin.initialization.started', { service: 'notifications' });
      logStartupModuleStarted('Notifications initialization');
      logStartupCheckpoint('Notifications initialization started');
      logStartupCheckpoint('NOTIFICATIONS_INIT_START');
    };

    const markNotificationsCompleted = (details: Record<string, unknown>) => {
      if (notificationsStartupCompleted.current) return;
      notificationsStartupCompleted.current = true;
      logStartupCheckpoint('Notifications initialization completed', details);
      logStartupCheckpoint('NOTIFICATIONS_INIT_COMPLETE', details);
      logStartupModuleCompleted('Notifications initialization', details);
      logStartupCheckpoint('postLogin.initialization.completed', {
        service: 'notifications',
        ...details,
      });
      logStartupModuleCompleted('postLogin.initialization', {
        service: 'notifications',
        ...details,
      });
    };

    const scheduleRetry = (attempt: number) => {
      const retryIndex = Math.min(attempt, ALERT_ARM_RETRY_DELAYS_MS.length - 1);
      const delay = ALERT_ARM_RETRY_DELAYS_MS[retryIndex];
      retryTimer = setTimeout(() => {
        void runAttempt(attempt + 1).catch((error) => {
          logStartupModuleFailed('notifications.retry.failed', error);
        });
      }, delay);
    };

    const runAttempt = async (attempt: number) => {
      if (cancelled) return;
      markNotificationsStarted();
      try {
        if (cancelled) return;
        setAlertReadinessState('checking');
        const result = await ensureUrgentAlertsArmed();
        if (cancelled) return;

        markNotificationsCompleted({
          armed: result.armed,
          fullScreenIntentGranted: result.fullScreenIntentGranted,
          watcherStarted: result.watcherStarted,
        });


        if (result.armed) {
          setAlertReadinessState('armed');
          if (__DEV__ && result.snapshot.tokenSuffix) {
            console.log(
              `[urgent-alerts] ALERT_SYSTEM_ARMED tokenSuffix=${result.snapshot.tokenSuffix}`,
            );
          }
          return;
        }

        setAlertReadinessState('not_armed');
        scheduleRetry(attempt);
      } catch (error) {
        logStartupModuleFailed('notifications.initialization.failed', error);
        logStartupModuleFailed('postLogin.initialization.failed', error, { service: 'notifications' });
        if (!cancelled) setAlertReadinessState('not_armed');
        markNotificationsCompleted({ failed: true });
      }
    };

    if (!api.hasAdminToken) {
      markNotificationsStarted();
      setAlertReadinessState('not_armed');
      markNotificationsCompleted({ skipped: 'missing-admin-token' });
      return () => {
        cancelled = true;
        if (retryTimer) clearTimeout(retryTimer);
      };
    }

    void runAttempt(0).catch((error) => {
      logStartupModuleFailed('notifications.initial-attempt.failed', error);
    });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [armingCycle]);

  // Open the bookings modal when the admin taps a notification.
  // For urgent_booking payloads we also persist a pending flag so that if
  // the tap arrives before this component is fully mounted (cold start),
  // the modal still opens on first render via the consumePendingOpenBookings
  // effect below.
  const notifResponseRef = useRef<NotificationSubscription | null>(null);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (isNotificationStartupDisabled()) return;
    let cancelled = false;
    notifResponseRef.current = addAdminNotificationResponseListener((data) => {
      if (cancelled) return;
      handleNotificationOpenData(data);
    });
    const journeyReceived = addAdminNotificationReceivedListener((data) => {
      if (!cancelled && getDriverJourneyNotificationOpenRequest(data)) handleNotificationOpenData(data);
    });
    if (!startupNotificationResponseHandled) {
      const pending = cachedStartupNotificationResponse ?? getLastAdminNotificationResponseData();
      cachedStartupNotificationResponse = pending;
      void pending.then((data) => {
        if (cancelled || startupNotificationResponseHandled) return;
        // Changing workspace remounts this screen. Expo's cached launch tap
        // is consumed once while live response listeners remain independent.
        startupNotificationResponseHandled = true;
        cachedStartupNotificationResponse = null;
        if (data) handleNotificationOpenData(data);
      }).catch((error) => {
        if (cachedStartupNotificationResponse === pending) cachedStartupNotificationResponse = null;
        logStartupModuleFailed('notifications.last-response.effect.failed', error);
      });
    }
    return () => {
      cancelled = true;
      notifResponseRef.current?.remove();
      notifResponseRef.current = null;
      journeyReceived?.remove();
    };
  }, [handleNotificationOpenData]);

  // Cold-start path: if a push notification tap stored the pending flag
  // before this screen mounted, open the bookings modal once.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (isNotificationStartupDisabled()) return;
    let cancelled = false;
    void (async () => {
      try {
        const pending = await consumePendingOpenBookings();
        if (cancelled || !pending) return;
        openBookingsInApp(null, null);
        void clearAdminBadge().catch((error) => {
          logStartupModuleFailed('notifications.pending-open.clear-badge.failed', error);
        });
      } catch (error) {
        logStartupModuleFailed('notifications.pending-open.effect.failed', error);
      }
    })().catch((error) => {
      logStartupModuleFailed('notifications.pending-open.effect.rejected', error);
    });
    return () => {
      cancelled = true;
    };
  }, [openBookingsInApp]);

  const {
    hasNewCustomerBooking,
    latestNewBooking,
    markBookingsSeen,
    triggerForegroundUrgentAlert,
  } = useNewCustomerBookingAlert();

  // New-booking popup state — separate from the persistent bell/shimmer.
  const [urgentPopupOpen, setUrgentPopupOpen] = useState(false);
  const dismissedUrgentBookingIdRef = useRef<string | null>(null);
  // Hydrated from AsyncStorage on mount so a previously acknowledged
  // urgent booking does not re-trigger the popup + sound after the
  // operator closes and reopens the app.
  const [dismissedHydrated, setDismissedHydrated] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const saved = await getDismissedUrgentBookingId();
        if (cancelled) return;
        dismissedUrgentBookingIdRef.current = saved;
        setDismissedHydrated(true);
      } catch (error) {
        logStartupModuleFailed('notifications.dismissed-booking.effect.failed', error);
        if (!cancelled) setDismissedHydrated(true);
      }
    })().catch((error) => {
      logStartupModuleFailed('notifications.dismissed-booking.effect.rejected', error);
      if (!cancelled) setDismissedHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const urgentBookingId = latestNewBooking?.id ?? null;
  const urgentBookingIsUrgent = Boolean(latestNewBooking?.isUrgent);

  // Show the popup for both emergency and scheduled customer bookings,
  // unless the operator has already dismissed THIS booking id or the
  // bookings modal is already open.
  useEffect(() => {
    if (!dismissedHydrated) return;
    if (!hasNewCustomerBooking) return;
    if (!urgentBookingId) return;
    if (bookingsOpen) return;
    if (dismissedUrgentBookingIdRef.current === urgentBookingId) return;
    setUrgentPopupOpen(true);
    void triggerForegroundUrgentAlert().catch((error) => {
      logStartupModuleFailed('notifications.foreground-alert.failed', error);
    });
  }, [
    dismissedHydrated,
    hasNewCustomerBooking,
    urgentBookingId,
    bookingsOpen,
    triggerForegroundUrgentAlert,
  ]);

  // While the popup is visible and the booking is unresolved, fire a
  // reminder alert at most every 60s (the hook itself enforces the
  // cooldown — this interval just gives it the opportunity).
  useEffect(() => {
    if (!urgentPopupOpen || !urgentBookingIsUrgent) return;
    const id = setInterval(() => {
      void triggerForegroundUrgentAlert().catch((error) => {
        logStartupModuleFailed('notifications.foreground-alert.reminder.failed', error);
      });
    }, 60_000);
    return () => clearInterval(id);
  }, [urgentPopupOpen, urgentBookingIsUrgent, triggerForegroundUrgentAlert]);

  // Clear the badge whenever the bookings modal is opened.
  useEffect(() => {
    if (bookingsOpen) {
      void clearAdminBadge().catch((error) => {
        logStartupModuleFailed('notifications.bookings-open.clear-badge.failed', error);
      });
      setUrgentPopupOpen(false);
      // Persist this booking id as acknowledged so reopening the app
      // does not bring the popup back. We keep the local ref in sync.
      if (urgentBookingId) {
        dismissedUrgentBookingIdRef.current = urgentBookingId;
        void setDismissedUrgentBookingId(urgentBookingId).catch((error) => {
          logStartupModuleFailed('notifications.bookings-open.dismissed.persist.failed', error);
        });
      }
      // Also clear the visual "new booking" alert on the toolbar button
      // regardless of how the modal was opened (push tap, More-actions, etc.).
      void markBookingsSeen().catch((error) => {
        logStartupModuleFailed('notifications.bookings-open.mark-seen.failed', error);
      });
    }
  }, [bookingsOpen, markBookingsSeen, urgentBookingId]);

  const handleUrgentOpenBookings = useCallback(() => {
    setUrgentPopupOpen(false);
    if (urgentBookingId) {
      dismissedUrgentBookingIdRef.current = urgentBookingId;
      void setDismissedUrgentBookingId(urgentBookingId).catch((error) => {
        logStartupModuleFailed('notifications.urgent-open.dismissed.persist.failed', error);
      });
    }
    void markBookingsSeen().catch((error) => {
      logStartupModuleFailed('notifications.urgent-open.mark-seen.failed', error);
    });
    openBookingsInApp(latestNewBooking?.refNumber ?? null, latestNewBooking?.sourceApp ?? null);
  }, [latestNewBooking, markBookingsSeen, openBookingsInApp, urgentBookingId]);

  const handleUrgentDismiss = useCallback(() => {
    // Close the popup but keep the All-bookings red shimmer active until
    // the operator actually opens the bookings list. Persist so the
    // popup + sound do not return when the app is reopened.
    setUrgentPopupOpen(false);
    if (urgentBookingId) {
      dismissedUrgentBookingIdRef.current = urgentBookingId;
      void setDismissedUrgentBookingId(urgentBookingId).catch((error) => {
        logStartupModuleFailed('notifications.urgent-dismiss.persist.failed', error);
      });
    }
  }, [urgentBookingId]);

  const handleOpenHeaderNotifications = useCallback(() => {
    setMoreOpen(false);
    if (hasNewCustomerBooking) {
      void markBookingsSeen().catch((error) => {
        logStartupModuleFailed('notifications.header-open.mark-seen.failed', error);
      });
      openBookingsInApp(latestNewBooking?.refNumber ?? null, latestNewBooking?.sourceApp ?? null);
      return;
    }
    setNotifSetupOpen(true);
  }, [hasNewCustomerBooking, latestNewBooking, markBookingsSeen, openBookingsInApp]);

  const handleOpenHeaderChatHub = useCallback(() => {
    if (!modalPresentation.open('chat')) return;
    setMoreOpen(false);
    setChatNotificationTarget(null);
    setChatHubOpen(true);
  }, [modalPresentation]);
  const handleCloseChatHub = useCallback(() => {
    if (modalPresentation.close('chat', Platform.OS === 'ios')) setChatHubOpen(false);
  }, [modalPresentation]);
  // iOS cannot present the bookings screen over the chat hub: close the hub
  // and open the booking once its dismissal has finished.
  const bookingAfterChatRef = useRef<string | null>(null);
  const handleOpenBookingFromChat = useCallback((refNumber: string) => {
    bookingAfterChatRef.current = refNumber;
    if (!modalPresentation.close('chat', Platform.OS === 'ios')) { bookingAfterChatRef.current = null; return; }
    setChatHubOpen(false);
    if (Platform.OS !== 'ios') {
      bookingAfterChatRef.current = null;
      openBookingsInApp(refNumber, null);
    }
  }, [modalPresentation, openBookingsInApp]);
  const handleChatHubDismissed = useCallback(() => {
    modalPresentation.didDismiss('chat');
    const refNumber = bookingAfterChatRef.current;
    bookingAfterChatRef.current = null;
    if (refNumber) openBookingsInApp(refNumber, null);
  }, [modalPresentation, openBookingsInApp]);
  const handleOpenProfile = useCallback(() => {
    if (!modalPresentation.open('account')) return;
    setMoreOpen(false);
    setAccountOpen(true);
  }, [modalPresentation]);
  const handleCloseProfile = useCallback(() => {
    if (modalPresentation.close('account', Platform.OS === 'ios')) setAccountOpen(false);
  }, [modalPresentation]);

  // Refresh iOS readiness after returning from Settings/background as well
  // as clearing the badge. A transition check prevents an arming loop.
  useEffect(() => {
    let previousState = AppState.currentState;
    const sub = AppState.addEventListener('change', (state) => {
      const returnedToForeground = state === 'active'
        && (previousState === 'inactive' || previousState === 'background');
      previousState = state;
      if (state === 'active') {
        void clearAdminBadge().catch((error) => {
          logStartupModuleFailed('notifications.app-active.clear-badge.failed', error);
        });
      }
      if (returnedToForeground && Platform.OS === 'ios' && api.hasAdminToken && !isNotificationStartupDisabled()) {
        setArmingCycle((value) => value + 1);
      }
    });
    return () => sub.remove();
  }, []);

  // Unregister on logout.
  const logoutInFlight = useRef<Promise<void> | null>(null);
  const handleLogout = useCallback(async () => {
    if (logoutInFlight.current) return logoutInFlight.current;
    const revision = getAdminSessionRevision();
    const adminToken = getAdminToken();
    const baseUrl = api.baseUrl;
    const isCurrent = () => getAdminSessionRevision() === revision && getAdminToken() === adminToken && api.baseUrl === baseUrl;
    const operation = completeManualLogout(async () => {
      await Promise.allSettled([unregisterAdminPushNotifications(), clearTopicSubscriptionFlag(isCurrent), forgetPhoneLineDevice()]);
    }, async () => {
      setAlertReadinessState('not_armed');
      await onLogout?.();
    }, 8_000, isCurrent);
    logoutInFlight.current = operation;
    try { await operation; }
    finally { if (logoutInFlight.current === operation) logoutInFlight.current = null; }
  }, [onLogout]);

  // ──────────────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!hydrated || noteSynced) return;
    setNoteSynced(true);
    setNoteInput(typeof draft.note === 'string' ? draft.note : '');
  }, [draft.note, hydrated, noteSynced]);

  useEffect(() => {
    if (!hydrated || phoneSynced) return;
    setPhoneSynced(true);
    setPhoneInput(typeof draft.customer?.phone === 'string' ? draft.customer.phone : '');
  }, [draft.customer?.phone, hydrated, phoneSynced]);

  const lockingNutCharge =
    !isAssistedChatServiceOnly(draft.serviceType) &&
    draft.lockingNut.answer === 'no' &&
    draft.lockingNut.chargeGbp != null
      ? draft.lockingNut.chargeGbp
      : 0;
  const baseTotal = draft.quote?.total ?? 0;
  const backendBaseTotal = Math.round(
    (baseTotal -
      (
        typeof draft.quote?.adminAdjustmentAmount === 'number' &&
        Number.isFinite(draft.quote.adminAdjustmentAmount)
          ? draft.quote.adminAdjustmentAmount
          : 0
      )) * 100,
  ) / 100;
  const engineEffectiveTotal = baseTotal;
  const originalCalculatedPriceGbp = backendBaseTotal;
  // When the operator has typed a manual final price, that overrides the
  // backend total everywhere the customer-facing price is used. The override
  // is stored as a backend admin adjustment before save/finalize.
  const effectiveTotal = draft.manualPriceGbp != null ? draft.manualPriceGbp : engineEffectiveTotal;

  const price = useAssistedChatPrice({ draft, update });
  // The notice setter: flashNotice is declared further down this component.
  const locationShare = useAssistedChatLocationShare({ draft, update, onNotice: setActionNotice, priceLoading: price.loading });
  const quoteActions = useAssistedChatQuoteActions({ draft, update, effectiveTotal, lockingNutCharge });
  const todayBookings = useTodayBookings();
  const recentCustomers = useRecentCustomers();
  const activeJobsForNearbyAlert = useActiveJobs(api.hasAdminToken);
  const nearbyAlertedBookingRefs = useRef<Set<string>>(new Set());
  const duplicateMatch = useDuplicateBookingWarning({
    draft,
    todayBookings: todayBookings.items,
    recentCustomers: recentCustomers.items,
  });

  const activeQuote = draft.savedQuoteId && quoteActions.currentQuote?.id === draft.savedQuoteId
    ? quoteActions.currentQuote
    : null;
  const savedQuoteRef = activeQuote?.quoteRef ?? draft.savedQuoteRef;
  const quoteConfirmed = isQuoteConfirmed(activeQuote);
  const selectedPaymentOption = activeQuote?.selectedPaymentOption ?? quoteActions.selectedPaymentOption;
  const quoteExpiryStatus = formatQuoteExpiryStatus(activeQuote, Boolean(savedQuoteRef));

  const handleBookingCreated = useCallback(
    ({
      response,
      paymentChoice,
      effectiveTotal: total,
      paymentLink,
      bookingTimingNeedsReview,
    }: {
      response: { bookingId: string; refNumber: string; bookingType?: 'emergency' | 'scheduled'; scheduledAt?: string | null };
      paymentChoice: AssistedChatPaymentChoice;
      effectiveTotal: number;
      paymentLink: StripePaymentLinkState | null;
      bookingTimingNeedsReview: boolean;
    }) => {
      if (!response.refNumber) return;
      const primaryTyre = primaryBookingTyreLine(draft);
      const tyreLines = buildBookingTyreLinePayload(draft.tyreLines);
      const item: TodayBookingItem = {
        bookingReference: response.refNumber,
        bookingId: response.bookingId,
        createdAtIso: new Date().toISOString(),
        bookingType: response.bookingType ?? (bookingTimingNeedsReview ? undefined : draft.bookingType),
        scheduledAt: response.bookingType ? response.scheduledAt ?? null : bookingTimingNeedsReview ? null : draft.scheduledAt,
        bookingTimingNeedsReview,
        paymentChoice,
        totalPence: Number.isFinite(total) ? Math.round(total * 100) : undefined,
        paymentLink: paymentLink?.paymentUrl,
        serviceType: draft.serviceType,
        customerPhone: draft.customer.phone || undefined,
        customerAddress: draft.location.address || undefined,
        tyreSize: primaryTyre.size || undefined,
        quantity: totalBookingTyreQuantity(draft.tyreLines) || primaryTyre.quantity,
      };
      todayBookings.addBooking(item);
      recentCustomers.saveCustomer({
        customerPhone: draft.customer.phone || undefined,
        customerName: draft.customer.name || undefined,
        customerEmail: draft.customer.email || undefined,
        customerAddress: draft.location.address || undefined,
        serviceType: draft.serviceType,
        lat: draft.location.lat,
        lng: draft.location.lng,
        postcode: draft.location.postcode,
        tyreSize: primaryTyre.size || undefined,
        quantity: totalBookingTyreQuantity(draft.tyreLines) || primaryTyre.quantity,
        tyreLines,
        note: draft.note || undefined,
        lastUsedAtIso: new Date().toISOString(),
        lastBookingReference: response.refNumber,
      });
    },
    [draft, recentCustomers, todayBookings],
  );

  const dispatch = useAssistedChatDispatch({
    draft,
    update,
    lockingNutCharge,
    onBookingCreated: handleBookingCreated,
  });

  // A saved booking may still need its payment link retried. Reveal the saved
  // booking and recovery action instead of leaving a disabled review sheet up.
  useEffect(() => {
    if (!dispatch.busy && (draft.dispatchedBookingId || draft.dispatchedRefNumber)) setReviewOpen(false);
  }, [dispatch.busy, draft.dispatchedBookingId, draft.dispatchedRefNumber]);

  // Live tracking session for the dispatched booking. Hook is a no-op when
  // dispatchedBookingId is null; auto-ensures (idempotent) the first time we
  // see a booking id, then polls /tracking every 8s.
  const bookingTracking = useBookingTracking({ bookingId: draft.bookingTimingNeedsReview || draft.bookingType === 'scheduled' ? null : draft.dispatchedBookingId });

  // Whether the dispatched booking has both customer coordinates and a fresh
  // driver location fix — the prerequisites for the live tracking map.
  const trackingDriverLat = bookingTracking.data?.state.driverLat ?? null;
  const trackingDriverLng = bookingTracking.data?.state.driverLng ?? null;
  const trackingLastUpdatedAt = bookingTracking.data?.state.lastUpdatedAt ?? null;
  const trackingHasCustomerCoords =
    draft.location.lat != null && draft.location.lng != null;
  const trackingHasDriverLocation =
    trackingDriverLat != null && trackingDriverLng != null;
  // The live map can be opened whenever we have the booking ref + customer
  // location, even before the driver's first fix — the cockpit then shows the
  // customer marker and a "waiting for driver location" state.
  const canTrackDriver =
    !draft.bookingTimingNeedsReview &&
    draft.bookingType !== 'scheduled' &&
    trackingHasCustomerCoords &&
    draft.dispatchedRefNumber != null &&
    draft.dispatchedBookingId != null;
  // Driver fix older than 3 minutes (matching the backend stale window) reads stale.
  // Ticks only while a driver fix is shown, so the stale label appears on
  // time even when no other update re-renders the screen.
  const trackingNow = useNow(30_000, trackingHasDriverLocation && trackingLastUpdatedAt != null);
  const trackingIsStale =
    trackingHasDriverLocation &&
    trackingLastUpdatedAt != null &&
    trackingNow - new Date(trackingLastUpdatedAt).getTime() > 180_000;
  const trackDriverHint = !trackingHasCustomerCoords
    ? 'Customer location unavailable'
    : !trackingHasDriverLocation
      ? 'Waiting for driver location'
      : trackingIsStale
        ? 'Tracking stale'
        : 'Live tracking available';

  // Stable ActiveJobItem for the dispatched booking so the live map modal can
  // reuse the existing /api/admin/active-jobs/[ref]/route endpoint. Driver
  // position is provided live by that endpoint, so it is intentionally kept
  // out of this memo to avoid resetting the map on every tracking poll.
  const trackingJob: ActiveJobItem | null = useMemo(() => {
    const ref = draft.dispatchedRefNumber;
    const id = draft.dispatchedBookingId;
    if (!ref || !id) return null;
    return {
      bookingRef: ref,
      sourceApp: workspaceSourceApp ?? 'tyre_rescue',
      sourceLabel: workspaceSourceApp ? workspaceLabel : 'Tyre Rescue',
      externalReference: null,
      bookingId: id,
      status: 'driver_assigned',
      scheduledAt: draft.scheduledAt,
      assignedAt: null,
      acceptedAt: null,
      customer: {
        name: draft.customer.name.trim() || 'Customer',
        phone: draft.customer.phone.trim() || null,
        address: draft.location.address || '',
        lat: draft.location.lat,
        lng: draft.location.lng,
      },
      driver: {
        id: '',
        name: 'Driver',
        phone: null,
        lat: null,
        lng: null,
        locationAt: null,
        locationSource: null,
        isStale: false,
      },
      paymentSummary: null,
      payment: null,
      distanceMiles: null,
      etaMinutes: null,
      driverSituation: {
        jobRef: ref,
        driverId: null,
        status: 'unavailable',
        label: 'Unavailable',
        dueBackAt: null,
        availableAfter: null,
        totalMinutes: null,
        delayMinutes: 0,
        reasons: ['route_unavailable'],
        reasonLabels: ['Route unavailable'],
        lastLocationAt: null,
        gpsState: null,
      },
    };
  }, [
    draft.dispatchedRefNumber,
    draft.dispatchedBookingId,
    draft.scheduledAt,
    draft.customer.name,
    draft.customer.phone,
    draft.location.address,
    draft.location.lat,
    draft.location.lng,
    workspaceSourceApp,
    workspaceLabel,
  ]);

  const currentActiveJob = useMemo(() => {
    return activeJobsForNearbyAlert.items.find((job) => {
      if (draft.dispatchedBookingId && job.bookingId === draft.dispatchedBookingId) return true;
      if (draft.dispatchedRefNumber && job.bookingRef === draft.dispatchedRefNumber) return true;
      return false;
    }) ?? null;
  }, [activeJobsForNearbyAlert.items, draft.dispatchedBookingId, draft.dispatchedRefNumber]);

  // Phone of the driver selected by the operator in DriverAssignSection.
  // Tracked only so the assign section can highlight the current pick.
  const [, setSelectedDriverPhone] = useState<string | null>(null);

  // Driver chat (admin_driver channel) stays inside the assisted-chat app.
  const [driverChatOpen, setDriverChatOpen] = useState(false);
  const handleOpenDriverChat = useCallback(() => {
    const bookingId = draft.dispatchedBookingId;
    if (!bookingId || !modalPresentation.open('driver-chat')) return;
    setDriverChatOpen(true);
  }, [draft.dispatchedBookingId, modalPresentation]);
  const handleCloseDriverChat = useCallback(() => {
    if (modalPresentation.close('driver-chat', Platform.OS === 'ios')) setDriverChatOpen(false);
  }, [modalPresentation]);

  const workflow = useMemo(
    () => getAssistedChatWorkflow({
      draft,
      quoteStatus: activeQuote?.quoteStatus ?? null,
      quoteConfirmedAt: activeQuote?.confirmedAt ?? null,
      quoteSelectedPaymentOption: activeQuote?.selectedPaymentOption ?? null,
      quoteExpired: activeQuote?.isExpired ?? false,
      quoteBusy: quoteActions.busy !== null,
      priceLoading: price.loading,
      dispatchBusy: dispatch.busy,
      canUseApi: api.hasAdminToken,
    }),
    [activeQuote, dispatch.busy, draft, price.loading, quoteActions.busy],
  );

  const activeStage = editingStage ?? workflow.currentStage;
  // The phone line's Send link opens this step's sheet; leaving the step closes it, so it never pops up later.
  if (locationSendOpen && activeStage !== 'LOCATION') setLocationSendOpen(false);
  // The contact boxes live only on the Customer step. A box that unmounts while
  // focused may never fire onBlur on iOS, which would hide its warning hint and
  // keep the caller-ID guard on for good, so leaving the step clears both.
  const contactFieldsShown = activeStage === 'CUSTOMER' && !draft.bookingTimingNeedsReview;
  const [contactFieldsWereShown, setContactFieldsWereShown] = useState(contactFieldsShown);
  if (contactFieldsWereShown !== contactFieldsShown) {
    setContactFieldsWereShown(contactFieldsShown);
    if (!contactFieldsShown) setContactFocus(null);
  }
  useEffect(() => {
    if (contactFieldsShown) return;
    phoneFocusedRef.current = false;
  }, [contactFieldsShown]);
  const isManualLocationEditing = activeStage === 'LOCATION' && draft.location.method === 'address';
  const manualLocationBlockedReason = isManualLocationEditing ? getManualLocationBlockedReason(draft.location) : null;
  const setDispatchError = dispatch.setError;
  const handleActiveStageUpdate = useCallback((patch: Partial<AssistedChatDraft>) => {
    // Keep the address editor open after selecting a suggestion until the
    // operator explicitly finishes. Coordinate selection still updates the draft.
    if (activeStage === 'LOCATION' && patch.location?.method === 'address') setEditingStage('LOCATION');
    if (activeStage === 'PAYMENT' && patch.paymentChoice !== undefined) {
      if (dispatch.busy || draft.dispatchedRefNumber || draft.dispatchedBookingId || draft.paymentLink || activeQuote?.quoteStatus === 'PAID') return;
      setEditingStage('PAYMENT');
      setDispatchError(null);
    }
    update(patch);
  }, [activeStage, activeQuote?.quoteStatus, dispatch.busy, draft.dispatchedBookingId, draft.dispatchedRefNumber, draft.paymentLink, setDispatchError, update]);
  const paymentAutoCheckActive = !draft.bookingTimingNeedsReview && (activeStage === 'PAYMENT' || activeStage === 'DISPATCHED');
  // Admin-created Stripe payment links are verified by the backend checker.
  // Auto-checking runs only while the payment surface is visible.
  const paymentLinkActions = useAdminPaymentLink({
    draft,
    update,
    autoCheckActive: paymentAutoCheckActive,
  });
  const hasLocation = draft.location.lat != null && draft.location.lng != null;
  const hasTyre = hasAssistedChatTyre(draft);
  const customerName = draft.customer.name.trim() || 'New customer';
  const customerPhone = draft.customer.phone.trim();
  const customerMessage = buildCustomerMessage({ draft, effectiveTotal, paymentChoice: draft.paymentChoice });
  const draftHasContent = hasDraftContent(draft);

  const flashNotice = useCallback((notice: ActionNotice) => {
    setActionNotice(notice);
  }, []);
  // Each notice gets its own 2.2 s timer, cancelled when a newer notice replaces it,
  // so an older timeout can no longer clear a newer notice early.
  useEffect(() => {
    if (!actionNotice) return undefined;
    const timer = setTimeout(() => setActionNotice(null), 2200);
    return () => clearTimeout(timer);
  }, [actionNotice]);

  const handleBookingTimingChange = useCallback((bookingType: 'emergency' | 'scheduled', scheduledAt: string | null): string | null => {
    if (!hydrated || !api.hasAdminToken || callAssistApiRevision !== getApiContextRevision()
      || callAssistSessionRevision !== getAdminSessionRevision()) return 'Reopen the booking after signing in.';
    if (price.loading || dispatch.busy || quoteActions.busy || locationShare.busy) return 'Wait for the current booking action to finish.';
    try {
      update(buildBookingSchedulePatch(draft, bookingType, scheduledAt));
      setEditingStage(null);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not change the appointment.';
    }
  }, [callAssistApiRevision, callAssistSessionRevision, dispatch.busy, draft, hydrated, locationShare.busy, price.loading, quoteActions.busy, update]);

  const playDriverNearbyAlertSound = useCallback(() => {
    // Keep native launch isolated from native audio playback. The visual warning remains;
    // sound can be restored after TestFlight confirms this crash path is gone.
  }, []);

  useEffect(() => {
    if (!api.hasAdminToken) {
      nearbyAlertedBookingRefs.current.clear();
      return;
    }

    const jobs = activeJobsForNearbyAlert.items;
    const liveKeys = new Set(jobs.map((job) => job.bookingId || job.bookingRef));
    for (const key of Array.from(nearbyAlertedBookingRefs.current)) {
      if (!liveKeys.has(key)) nearbyAlertedBookingRefs.current.delete(key);
    }

    const nearbyJob = jobs.find((job) => {
      const eta = job.etaMinutes;
      if (eta == null || eta < 0 || eta > DRIVER_NEARBY_ALERT_MINUTES) return false;
      if (!job.driver.id || job.driver.isStale) return false;
      if (!['driver_assigned', 'en_route', 'arrived'].includes(job.status)) return false;
      const key = job.bookingId || job.bookingRef;
      return !nearbyAlertedBookingRefs.current.has(key);
    });

    if (!nearbyJob) return;

    const key = nearbyJob.bookingId || nearbyJob.bookingRef;
    nearbyAlertedBookingRefs.current.add(key);
    playDriverNearbyAlertSound();
    const eta = Math.max(0, Math.round(nearbyJob.etaMinutes ?? DRIVER_NEARBY_ALERT_MINUTES));
    flashNotice({
      kind: 'warn',
      text: `Driver is about ${eta} min away for ${nearbyJob.bookingRef}.`,
    });
  }, [activeJobsForNearbyAlert.items, flashNotice, playDriverNearbyAlertSound]);

  const handleClear = useCallback(() => {
    clear();
    setNoteInput('');
    setCallDraftGeneration((value) => value + 1);
    setNoteSynced(false);
    phoneInputRef.current = '';
    setPhoneInput('');
    setPhoneSynced(false);
    setDuplicateAck(false);
    setEditingStage(null);
    quoteActions.setMessage(null);
    locationShare.setMessage(null);
  }, [clear, locationShare, phoneInputRef, quoteActions]);

  const handleConfirmClear = useCallback(async () => {
    if (await confirmClearDraft()) handleClear();
  }, [handleClear]);

  const handleQuickEntryNewDraft = useCallback(async (text: string) => {
    if (!(await confirmClearDraft())) return;
    setQuickEntrySeed(text ? { key: `${callAssistKeyPrefix}:${callDraftGeneration + 1}`, text } : null);
    handleClear();
  }, [callAssistKeyPrefix, callDraftGeneration, handleClear]);

  const handleCreateVirtualLandlineDraft = useCallback(
    async (prefill: VirtualLandlineDraftPrefill) => {
      // The form may hold another customer's booking: never replace it unasked.
      if (hasDraftContent(draftRef.current) && !(await confirmClearDraft())) return false;
      const matched = prefill.matchedCustomer;
      const phone = matched?.phone?.trim() || prefill.phone;
      const nextDraft: AssistedChatDraft = {
        ...EMPTY_DRAFT,
        customer: {
          phone,
          name: matched?.name?.trim() || '',
          email: matched?.email?.trim() || '',
        },
        virtualLandlineInteractionId: prefill.interactionId,
      };
      replace(nextDraft);
      setPhoneInput(phone);
      setPhoneSynced(true);
      setNoteInput('');
      setCallDraftGeneration((value) => value + 1);
      setDuplicateAck(false);
      setEditingStage('CUSTOMER');
      flashNotice({ kind: 'ok', text: 'Virtual Landline call loaded into a new draft.' });
      return true;
    },
    [draftRef, flashNotice, replace],
  );

  /**
   * A caller from Today's calls with no booking yet: a new booking with their
   * number. The form may hold another customer's booking, so it asks first.
   */
  const handleStartBookingForCaller = useCallback(async (phone: string) => {
    if (!api.hasAdminToken) return;
    const current = draftRef.current;
    const key = (value: string | null | undefined) => (value ?? '').replace(/\D/g, '').slice(-10);
    if (key(phone).length >= 7 && key(current.customer.phone) === key(phone)) {
      setEditingStage('CUSTOMER');
      flashNotice({ kind: 'ok', text: `No saved booking for ${phone} yet: it is the booking on screen.` });
      return;
    }
    if (hasDraftContent(current) && !(await confirmClearDraft())) return;
    replace({ ...EMPTY_DRAFT, customer: { phone, name: '', email: '' } });
    phoneInputRef.current = phone;
    setPhoneInput(phone);
    setPhoneSynced(true);
    setNoteInput('');
    setCallDraftGeneration((value) => value + 1);
    setDuplicateAck(false);
    setEditingStage('CUSTOMER');
    flashNotice({ kind: 'ok', text: `No booking for ${phone} yet: new booking started with this number.` });
  }, [draftRef, flashNotice, phoneInputRef, replace]);

  const handlePhoneBlur = useCallback(() => {
    phoneFocusedRef.current = false;
    setContactFocus(null);
    const phone = normalizeContactPhone(phoneInput);
    phoneInputRef.current = phone;
    setPhoneInput(phone);
    update({ customer: { ...draft.customer, phone } });
  }, [draft.customer, phoneInput, phoneInputRef, update]);

  const handlePhoneFocus = useCallback(() => {
    phoneFocusedRef.current = true;
    setContactFocus('phone');
  }, []);

  const handlePhoneChange = useCallback(
    (phone: string) => {
      // Guard an incoming response in the same event loop before React commits
      // this keystroke, so it cannot replace manual typing with caller ID.
      phoneInputRef.current = phone;
      setPhoneInput(phone);
      update({ customer: { ...draft.customer, phone } });
    },
    [draft.customer, phoneInputRef, update],
  );

  // Server-side customer history for the typed number. Matches are only shown;
  // nothing is copied until the operator chooses, and then only into empty fields.
  const incomingCallerHistory = useIncomingCallerHistory({
    call: activeIncomingCaller,
    enabled: hydrated && api.hasAdminToken && (!activeProjectId || activeProjectId === 'tyrerescue'),
    scopeKey: incomingCallerScope,
  });
  const returningCustomer = useReturningCustomer({
    phone: draft.customer.phone,
    confirmedAddress: draft.location.status === 'received' && draft.location.lat !== null && draft.location.lng !== null
      ? draft.location.address : null,
    tyreSize: draft.tyreLines[0]?.size ?? '',
    enabled: api.hasAdminToken && !draft.dispatchedRefNumber && !activeIncomingCaller,
    scopeKey: `${getAdminSessionRevision()}:${getApiContextRevision()}`,
  });
  const [dismissedMatches, setDismissedMatches] = useState<{ phone: string | null; keys: string[] }>({ phone: null, keys: [] });
  const visibleMatches = useMemo(() => returningCustomer.matches.filter((match) => (
    dismissedMatches.phone !== returningCustomer.phone || !dismissedMatches.keys.includes(match.key)
  )), [dismissedMatches, returningCustomer.matches, returningCustomer.phone]);
  const handleUseMatch = useCallback((match: ReturningCustomerMatch) => {
    const { patch, filled } = fillEmptyFromMatch(draftRef.current, match);
    if (filled.length === 0) {
      flashNotice({ kind: 'ok', text: 'Nothing was changed: those fields already have details.' });
      return;
    }
    if (patch.customer) {
      phoneInputRef.current = patch.customer.phone;
      setPhoneInput(patch.customer.phone);
      setPhoneSynced(true);
    }
    update(patch);
    flashNotice({ kind: 'ok', text: `Filled ${filled.join(', ')} from customer history. Check before continuing.` });
  }, [draftRef, flashNotice, phoneInputRef, update]);
  const handleDismissMatch = useCallback((match: ReturningCustomerMatch) => {
    setDismissedMatches((current) => ({
      phone: returningCustomer.phone,
      keys: current.phone === returningCustomer.phone ? [...current.keys, match.key] : [match.key],
    }));
  }, [returningCustomer.phone]);

  const handleEmailFocus = useCallback(() => setContactFocus('email'), []);

  const handleEmailBlur = useCallback(() => {
    setContactFocus(null);
    const email = normalizeEmailAddress(draft.customer.email);
    if (email !== draft.customer.email) {
      update({ customer: { ...draft.customer, email } });
    }
  }, [draft.customer, update]);

  const customerWhatsAppNumber = useMemo(() => {
    return normalizePhoneForWhatsApp(draft.customer.phone ?? '');
  }, [draft.customer.phone]);

  const customerDialNumber = useMemo(() => {
    return normalizePhoneForDial(draft.customer.phone ?? '');
  }, [draft.customer.phone]);

  const handleOpenWhatsApp = useCallback(async () => {
    if (!customerWhatsAppNumber) return;
    const url = buildWhatsAppUrl(draft.customer.phone, customerMessage) ?? `https://wa.me/${customerWhatsAppNumber}`;
    try {
      await Linking.openURL(url);
    } catch {
      flashNotice({ kind: 'err', text: 'Could not open WhatsApp.' });
    }
  }, [customerMessage, customerWhatsAppNumber, draft.customer.phone, flashNotice]);

  const handleCallCustomer = useCallback(async () => {
    if (!customerDialNumber) return;
    try {
      await Linking.openURL(`tel:${customerDialNumber}`);
    } catch {
      flashNotice({ kind: 'err', text: 'Could not start the call.' });
    }
  }, [customerDialNumber, flashNotice]);

  const handleDownloadHeaderInvoice = useCallback(async () => {
    const refNumber = draft.dispatchedRefNumber;
    if (!refNumber || headerInvoiceLoading) return;

    setHeaderInvoiceLoading(true);
    try {
      const result = await api.post<{ invoice: { id: string; invoiceNumber: string } }>(
        `/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/invoice`,
        {},
      );
      const download = await downloadInvoicePdfToDevice({
        invoiceId: result.invoice.id,
        invoiceNumber: result.invoice.invoiceNumber,
      });
      flashNotice({
        kind: 'ok',
        text: download.openedSaveSheet
          ? `Invoice ${download.filename} ready to save.`
          : `Invoice ${download.filename} downloaded.`,
      });
    } catch (error) {
      flashNotice({
        kind: 'err',
        text: error instanceof Error ? error.message : 'Could not download invoice.',
      });
    } finally {
      setHeaderInvoiceLoading(false);
    }
  }, [draft.dispatchedRefNumber, flashNotice, headerInvoiceLoading]);

  const handleUseRecent = useCallback(
    (item: RecentCustomer) => {
      setCallDraftGeneration((value) => value + 1);
      update({
        customer: {
          phone: item.customerPhone ?? '',
          name: item.customerName ?? '',
          email: item.customerEmail ?? '',
        },
        location: {
          method: 'address',
          address: item.customerAddress ?? '',
          lat: item.lat ?? null,
          lng: item.lng ?? null,
          postcode: item.postcode ?? null,
          link: null,
          whatsappLink: null,
          status: item.lat != null && item.lng != null ? 'received' : 'idle',
        },
        bookingType: 'emergency',
        scheduledAt: null,
        bookingTimingNeedsReview: false,
        serviceType: item.serviceType ?? 'fit',
        tyreLines: item.tyreLines?.length
          ? item.tyreLines
          : [createBookingTyreLine({ id: 'tyre-1', size: item.tyreSize ?? '', quantity: item.quantity ?? 1 })],
        note: item.note ?? '',
        quickBookingId: null,
        quote: null,
        priceNeedsRefresh: false,
        savedQuoteId: null,
        savedQuoteRef: null,
        paymentChoice: null,
        paymentLink: null,
        dispatchedRefNumber: null,
        dispatchedBookingId: null,
      });
      setPhoneInput(item.customerPhone ?? '');
      setNoteInput(item.note ?? '');
      setRecentOpen(false);
      setDuplicateAck(false);
      setEditingStage(null);
    },
    [update],
  );

  const handleUseQuote = useCallback(
    (quote: AdminQuote) => {
      setCallDraftGeneration((value) => value + 1);
      const total = quote.priceAmount / 100;
      update({
        bookingType: quote.bookingType ?? 'emergency',
        scheduledAt: quote.scheduledAt ?? null,
        bookingTimingNeedsReview: false,
        customer: {
          phone: quote.customerPhone ?? '',
          name: quote.customerName ?? '',
          email: draft.customer.email,
        },
        location: {
          method: 'address',
          address: quote.address ?? '',
          lat: quote.latitude,
          lng: quote.longitude,
          postcode: quote.postcode,
          link: null,
          whatsappLink: null,
          status: quote.latitude != null && quote.longitude != null ? 'received' : 'idle',
        },
        tyreLines: [
          createBookingTyreLine({
            id: 'tyre-1',
            size: quote.tyreSize ?? '',
            quantity: quote.quantity,
          }),
        ],
        lockingNut: {
          answer:
            quote.lockingWheelNutStatus === 'yes' || quote.lockingWheelNutStatus === 'no'
              ? quote.lockingWheelNutStatus
              : 'unknown',
          chargeGbp: quote.lockingWheelNutChargePence ? quote.lockingWheelNutChargePence / 100 : null,
        },
        quickBookingId: quote.quickBookingId,
        incomingCallSource: null,
        savedQuoteId: quote.id,
        savedQuoteRef: quote.quoteRef,
        note: quote.internalNotes ?? '',
        quote: {
          subtotal: total,
          vatAmount: 0,
          total,
          lineItems: [{ label: `Saved quote ${quote.quoteRef}`, amount: total, type: 'quote' }],
          distanceKm: null,
          serviceOrigin: null,
        },
        priceNeedsRefresh: quote.isExpired,
        paymentChoice: null,
        paymentLink: null,
        dispatchedRefNumber: null,
        dispatchedBookingId: null,
      });
      quoteActions.acceptExternalQuote(quote);
      setPhoneInput(quote.customerPhone ?? '');
      setNoteInput(quote.internalNotes ?? '');
      setQuotesOpen(false);
      setDuplicateAck(false);
      setEditingStage(null);
    },
    [draft.customer.email, quoteActions, update],
  );

  // Quick entry writes ONE local patch; pricing goes through price.priceDraft.
  // Nothing here saves, sends, confirms, dispatches or creates a payment link.
  const handleQuickEntryPatch = useCallback((patch: Partial<AssistedChatDraft>) => {
    if (Object.keys(patch).length > 0) {
      update(patch);
      if (patch.customer && patch.customer.phone !== phoneInputRef.current) {
        phoneInputRef.current = patch.customer.phone;
        setPhoneInput(patch.customer.phone);
        setPhoneSynced(true);
      }
      if (patch.note !== undefined) setNoteInput(patch.note);
      setDuplicateAck(false);
    }
    setEditingStage(null);
  }, [phoneInputRef, update]);

  const quickEntryBusyReason = !hydrated
    ? 'Loading the saved draft…'
    : price.loading || dispatch.busy || quoteActions.busy || locationShare.busy || paymentLinkActions.busy || manualPaymentBusy
    ? 'Wait for the current booking action to finish.'
    : null;
  const quickEntryBusyRef = useLatestRef(quickEntryBusyReason);
  const quickEntryBindings = useMemo<QuickEntryBindings>(() => ({
    getDraft: () => draftRef.current,
    getBusyReason: () => quickEntryBusyRef.current,
    getScope: () => `${callAssistKeyRef.current}|${getApiContextRevision()}|${getAdminSessionRevision()}|${api.hasAdminToken ? 1 : 0}`,
    applyPatch: (patch) => {
      setQuickEntryAttentionKey(callAssistKeyRef.current);
      handleQuickEntryPatch(patch);
    },
    priceDraft: price.priceDraft,
  }), [callAssistKeyRef, draftRef, handleQuickEntryPatch, price.priceDraft, quickEntryBusyRef]);
  const quickEntryMissing = useMemo(
    () => (quickEntryAttentionKey === callAssistKey ? getDraftMissingFields(draft) : null),
    [callAssistKey, draft, quickEntryAttentionKey],
  );
  const quickEntryStepAttention = useMemo(
    () => (quickEntryMissing ? getQuickEntryStepAttention(draft, quickEntryMissing) : null),
    [draft, quickEntryMissing],
  );

  const handleCopyCustomerDetails = useCallback(async () => {
    const ok = await copyToClipboard(buildCustomerDetails(draft));
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Customer details copied.' : 'Could not copy customer details.' });
  }, [draft, flashNotice]);

  // Copies what the customer needs to pay: the Stripe link once it exists,
  // otherwise the quote reference, total and the chosen payment split.
  const handleCopyPaymentDetails = useCallback(async () => {
    if (!isPaymentActionCurrent()) return;
    const totalPence = Math.max(0, Math.round(effectiveTotal * 100));
    const deposit = getDepositSummary(totalPence);
    const reference = draft.dispatchedRefNumber ? `booking ${draft.dispatchedRefNumber}` : savedQuoteRef ? `quote ${savedQuoteRef}` : null;
    const lines = [`Tyre Rescue${reference ? ` ${reference}` : ''}: total ${formatPence(totalPence)}.`];
    if (draft.paymentChoice === 'deposit') lines.push(`Deposit ${formatPence(deposit.depositAmountPence)} now, ${formatPence(deposit.remainingBalancePence)} on arrival.`);
    if (draft.paymentChoice === 'cash') lines.push('Payment on arrival.');
    if (draft.paymentLink) lines.push(`Pay securely here: ${draft.paymentLink.paymentUrl}`);
    const ok = await copyToClipboard(lines.join('\n'));
    if (!isPaymentActionCurrent()) return;
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? (draft.paymentLink ? 'Payment link and amount copied.' : 'Payment details copied.') : 'Could not copy payment details.' });
  }, [draft.dispatchedRefNumber, draft.paymentChoice, draft.paymentLink, effectiveTotal, flashNotice, isPaymentActionCurrent, savedQuoteRef]);

  const handleMarkPaid = useCallback(async (kind: 'full' | 'deposit') => {
    const refNumber = draft.dispatchedRefNumber;
    if (!isPaymentActionCurrent() || !refNumber || manualPaymentBusy) return;
    const totalPence = Math.max(0, Math.round(effectiveTotal * 100));
    const amountText = kind === 'deposit' ? formatPence(getDepositSummary(totalPence).depositAmountPence)
      : draft.manualPaymentRecorded === 'deposit' || draft.paymentChoice === 'deposit' ? 'the remaining balance' : formatPence(totalPence);
    if (!await confirmManualPayment(kind, amountText, Boolean(draft.paymentLink))) return;
    if (!isPaymentActionCurrent()) return;
    setManualPaymentBusy(kind);
    try {
      const result = await api.post<{ status: string; amountPence?: number }>(
        `/api/mobile/admin/bookings/${encodeURIComponent(refNumber)}/manual-payment`, { kind },
      );
      if (!isPaymentActionCurrent()) return;
      update({ manualPaymentRecorded: kind, externalPayment: null });
      flashNotice({ kind: 'ok', text: result.status === 'already_recorded'
        ? 'Already recorded as paid. Nothing was added.'
        : `${kind === 'deposit' ? 'Deposit' : 'Payment'} marked as paid${typeof result.amountPence === 'number' ? ` (${formatPence(result.amountPence)})` : ''}.` });
    } catch (error) {
      if (!isPaymentActionCurrent()) return;
      flashNotice({ kind: 'err', text: error instanceof Error ? error.message : 'Could not mark it as paid.' });
    } finally {
      // A draft update may invalidate this action while the same screen stays
      // mounted. Always release its local busy state after the request settles.
      if (paymentUiMounted.current) setManualPaymentBusy(null);
    }
  }, [draft.dispatchedRefNumber, draft.manualPaymentRecorded, draft.paymentChoice, draft.paymentLink, effectiveTotal, flashNotice, isPaymentActionCurrent, manualPaymentBusy, update]);

  const handleCopyJobDetails = useCallback(async () => {
    const ok = await copyToClipboard(buildJobDetails(draft, effectiveTotal, lockingNutCharge, selectedPaymentOption));
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Job details copied.' : 'Could not copy job details.' });
  }, [draft, effectiveTotal, flashNotice, lockingNutCharge, selectedPaymentOption]);

  const handleCopyReferenceNumber = useCallback(async () => {
    const refNumber = draft.dispatchedRefNumber?.trim();
    if (!refNumber) {
      flashNotice({ kind: 'info', text: 'No booking reference to copy yet.' });
      return;
    }
    const ok = await copyToClipboard(refNumber);
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? `Reference ${refNumber} copied.` : 'Could not copy reference.' });
  }, [draft.dispatchedRefNumber, flashNotice]);

  const handleCopyCustomerMessage = useCallback(async () => {
    const ok = await copyToClipboard(customerMessage);
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Customer message copied.' : 'Could not copy customer message.' });
  }, [customerMessage, flashNotice]);

  const handleCopyPaymentLink = useCallback(async () => {
    if (!isPaymentActionCurrent() || !draft.paymentLink || draft.bookingTimingNeedsReview) return;
    const ok = await copyToClipboard(draft.paymentLink.paymentUrl);
    if (!isPaymentActionCurrent()) return;
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Payment link copied.' : 'Could not copy payment link.' });
  }, [draft.bookingTimingNeedsReview, draft.paymentLink, flashNotice, isPaymentActionCurrent]);

  const handleOpenPaymentLink = useCallback(async () => {
    if (!draft.paymentLink || draft.bookingTimingNeedsReview) return;
    try {
      await Linking.openURL(draft.paymentLink.paymentUrl);
    } catch {
      flashNotice({ kind: 'err', text: 'Could not open payment link.' });
    }
  }, [draft.bookingTimingNeedsReview, draft.paymentLink, flashNotice]);

  const handleWhatsAppPaymentLink = useCallback(async () => {
    if (!draft.paymentLink || draft.bookingTimingNeedsReview) return;
    const message = buildPaymentMessage(draft.paymentLink, draft, effectiveTotal);
    const url = buildWhatsAppUrl(draft.customer.phone, message) ?? genericWhatsAppUrl(message);
    try {
      await Linking.openURL(url);
    } catch {
      const ok = await copyToClipboard(message);
      flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Payment message copied.' : 'Could not open WhatsApp.' });
    }
  }, [draft, effectiveTotal, flashNotice]);

  const handleOpenMaps = useCallback(async () => {
    if (draft.location.lat == null || draft.location.lng == null) return;
    await Linking.openURL(`https://www.google.com/maps?q=${draft.location.lat},${draft.location.lng}`);
  }, [draft.location.lat, draft.location.lng]);

  const handleOpenDirections = useCallback(async () => {
    if (draft.location.lat == null || draft.location.lng == null) return;
    await Linking.openURL(
      `https://www.google.com/maps/dir/?api=1&origin=55.8547,-4.2206&destination=${draft.location.lat},${draft.location.lng}&travelmode=driving`,
    );
  }, [draft.location.lat, draft.location.lng]);

  const handleOpenWaze = useCallback(async () => {
    if (draft.location.lat == null || draft.location.lng == null) return;
    await Linking.openURL(`https://waze.com/ul?ll=${draft.location.lat},${draft.location.lng}&navigate=yes`);
  }, [draft.location.lat, draft.location.lng]);

  const handleCopyRoute = useCallback(async () => {
    if (draft.location.lat == null || draft.location.lng == null) return;
    const routeUrl = `https://www.google.com/maps/dir/?api=1&origin=55.8547,-4.2206&destination=${draft.location.lat},${draft.location.lng}&travelmode=driving`;
    const ok = await copyToClipboard(routeUrl);
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Route link copied.' : 'Could not copy route link.' });
  }, [draft.location.lat, draft.location.lng, flashNotice]);

  const handleCopyCoords = useCallback(async () => {
    if (draft.location.lat == null || draft.location.lng == null) return;
    const ok = await copyToClipboard(`${draft.location.lat.toFixed(6)}, ${draft.location.lng.toFixed(6)}`);
    flashNotice({ kind: ok ? 'ok' : 'err', text: ok ? 'Coordinates copied.' : 'Could not copy coordinates.' });
  }, [draft.location.lat, draft.location.lng, flashNotice]);

  const handleReviewDispatch = useCallback(() => {
    const scheduleError = getBookingScheduleError(draft);
    if (scheduleError) { flashNotice({ kind: 'warn', text: scheduleError }); return; }
    setReviewOpen(true);
  }, [draft, flashNotice]);

  const handleSendToDriver = useCallback(async () => {
    if (!draft.paymentChoice) return;
    const sent = await dispatch.choosePaymentAndDispatch(draft.paymentChoice);
    if (sent) setReviewOpen(false);
  }, [dispatch, draft.paymentChoice]);

  const paymentBookingExists = Boolean(draft.dispatchedBookingId || draft.dispatchedRefNumber);
  const paymentAlreadyConfirmed = activeQuote?.quoteStatus === 'PAID' || paymentLinkActions.liveStatus === 'paid';
  const paymentHasStripeChoice = !draft.externalPayment && !draft.manualPaymentRecorded
    && (draft.paymentChoice === 'full' || draft.paymentChoice === 'deposit');
  const paymentCanContinue = Boolean(draft.paymentLink || (paymentBookingExists && (draft.paymentChoice === 'cash' || paymentAlreadyConfirmed || draft.manualPaymentRecorded)));
  const paymentNeedsBookingReview = Boolean(draft.bookingTimingNeedsReview
    || (paymentAlreadyConfirmed && !paymentBookingExists)
    || (paymentBookingExists && !paymentCanContinue && !dispatch.canRetryPaymentLink));
  const paymentCreationBlockedReason = !api.hasAdminToken ? 'Sign in before creating a payment link.'
    : draft.bookingTimingNeedsReview ? 'Review the saved appointment in Bookings before taking payment.'
    : !paymentBookingExists && (!draft.quickBookingId || !draft.quote || draft.priceNeedsRefresh) ? 'Get a current price before creating a payment link.'
    : !paymentBookingExists && (!savedQuoteRef || !quoteConfirmed) ? 'Save and confirm the quote before creating a payment link.'
    : !paymentBookingExists && activeQuote?.isExpired ? 'Refresh and confirm the expired quote before creating a payment link.'
    : !paymentBookingExists && (price.loading || quoteActions.busy) ? 'Wait for the quote update to finish.'
    : !paymentBookingExists && workflow.currentStage !== 'READY_TO_DISPATCH' ? 'Complete the booking details and confirm the quote before creating a payment link.'
    : !paymentBookingExists && workflow.primaryActionDisabled ? workflow.primaryActionDisabledReason ?? 'Complete the booking details before creating a payment link.'
    : null;

  const handleCreatePaymentLink = useCallback(async () => {
    if (!isPaymentActionCurrent() || dispatch.busy || paymentLinkActions.busy) return;
    if (draft.bookingTimingNeedsReview) { openBookingsInApp(draft.dispatchedRefNumber); return; }
    if (draft.paymentLink || paymentAlreadyConfirmed || draft.externalPayment || draft.manualPaymentRecorded) return;
    if (paymentCreationBlockedReason) { flashNotice({ kind: 'warn', text: paymentCreationBlockedReason }); return; }
    if (paymentBookingExists && !dispatch.canRetryPaymentLink) { openBookingsInApp(draft.dispatchedRefNumber); return; }
    if (!dispatch.canRetryPaymentLink && !paymentHasStripeChoice) return;
    Keyboard.dismiss();
    // Keep the payment tools visible even when the server saves the booking
    // before its checkout request completes. Never advance on an async result.
    setEditingStage('PAYMENT');
    if (dispatch.canRetryPaymentLink) await dispatch.retryPaymentLink();
    else if (draft.paymentChoice === 'full' || draft.paymentChoice === 'deposit') await dispatch.createPaymentLink(draft.paymentChoice);
  }, [dispatch, draft.bookingTimingNeedsReview, draft.dispatchedRefNumber, draft.externalPayment, draft.manualPaymentRecorded, draft.paymentChoice, draft.paymentLink, flashNotice, isPaymentActionCurrent,
    openBookingsInApp, paymentAlreadyConfirmed, paymentBookingExists, paymentCreationBlockedReason, paymentHasStripeChoice, paymentLinkActions.busy]);

  const handlePrimaryAction = useCallback(async () => {
    if (draft.bookingTimingNeedsReview) {
      openBookingsInApp(draft.dispatchedRefNumber);
      return;
    }
    if (activeStage === 'LOCATION' && draft.location.method === 'address') {
      const blockedReason = getManualLocationBlockedReason(draft.location);
      if (blockedReason) { flashNotice({ kind: 'info', text: blockedReason }); return; }
      Keyboard.dismiss();
      setEditingStage(null);
      return;
    }
    if (activeStage === 'PAYMENT') {
      if (!isPaymentActionCurrent() || dispatch.busy || paymentLinkActions.busy) return;
      if (paymentNeedsBookingReview) { openBookingsInApp(draft.dispatchedRefNumber); return; }
      if (!paymentCanContinue && (paymentHasStripeChoice || dispatch.canRetryPaymentLink)) { await handleCreatePaymentLink(); return; }
      if (paymentCanContinue) { Keyboard.dismiss(); setEditingStage(null); return; }
      if (!draft.paymentChoice) { flashNotice({ kind: 'info', text: 'Choose a payment method before continuing.' }); return; }
      Keyboard.dismiss();
      setEditingStage(null);
      return;
    }
    if (editingStage === 'LOCATION') {
      const { method } = recommendLocationSend({
        phone: draft.customer.phone,
        email: draft.customer.email,
        incomingCallPhone: draft.incomingCallSource?.phone,
      });
      await locationShare.requestLink(method);
      return;
    }

    if (editingStage) {
      setEditingStage(null);
      return;
    }

    if (workflow.primaryActionDisabled) return;

    if (workflow.currentStage === 'CUSTOMER') {
      setEditingStage('LOCATION');
      return;
    }

    if (workflow.currentStage === 'LOCATION') {
      const { method } = recommendLocationSend({
        phone: draft.customer.phone,
        email: draft.customer.email,
        incomingCallPhone: draft.incomingCallSource?.phone,
      });
      await locationShare.requestLink(method);
      return;
    }

    if (workflow.currentStage === 'PRICE') {
      await price.getPrice();
      return;
    }

    if (workflow.currentStage === 'QUOTE') {
      await quoteActions.saveQuote();
      return;
    }

    if (workflow.currentStage === 'CONFIRMATION') {
      await quoteActions.confirmQuote();
      return;
    }

    if (workflow.currentStage === 'PAYMENT') {
      setEditingStage('PAYMENT');
      return;
    }

    if (workflow.currentStage === 'READY_TO_DISPATCH') {
      handleReviewDispatch();
      return;
    }

    if (workflow.currentStage === 'DISPATCHED' && draft.dispatchedRefNumber) {
      openBookingsInApp(draft.dispatchedRefNumber);
    }
  }, [activeStage, dispatch.busy, dispatch.canRetryPaymentLink, draft, editingStage, flashNotice, handleCreatePaymentLink, handleReviewDispatch, isPaymentActionCurrent,
    locationShare, openBookingsInApp, paymentCanContinue, paymentHasStripeChoice, paymentLinkActions.busy, paymentNeedsBookingReview, price, quoteActions, workflow]);

  const sheetActions = useMemo<SheetAction[]>(() => {
    const actions: SheetAction[] = [];
    const locationShareRelevant = !hasLocation || draft.location.status === 'pending' || Boolean(draft.location.link);
    const noToken = api.hasAdminToken ? null : 'Unable to verify this session. Please retry.';

    // Owner (17 Dec 2026): these two cards left the home screen for More.
    actions.push(
      {
        id: 'quick-entry',
        label: 'Quick entry',
        description: 'Type the booking details, then get the engine price and ETA.',
        onPress: () => setQuickEntryOpen(true),
      },
      {
        id: 'workspace',
        label: 'Workspace',
        description: `${workspaceLabel}: customers, new this week and downloads.`,
        onPress: () => setWorkspaceOpen(true),
      },
    );

    actions.push(
      {
        id: 'today-bookings',
        label: `Today bookings (${todayBookings.count})`,
        description: 'Open bookings saved during this shift.',
        onPress: () => setHistoryOpen(true),
      },
      {
        id: 'recent-customers',
        label: 'Recent customers',
        description: 'Use details from a previous customer.',
        onPress: () => setRecentOpen(true),
      },
      {
        id: 'active-jobs',
        label: 'Active jobs',
        description: 'See jobs that are currently in progress.',
        disabledReason: noToken,
        onPress: () => openActiveJobsInApp(),
      },
      {
        id: 'virtual-landline',
        label: 'Virtual Landline',
        icon: 'phone',
        description: 'Import and review Virtual Landline call history.',
        disabledReason: noToken,
        onPress: () => setVirtualLandlineOpen(true),
      },
      {
        id: 'driver-tracking',
        label: 'Tracking hub',
        description: 'Live map for all drivers and dispatch jobs.',
        disabledReason: noToken,
        onPress: () => setDriverTrackingOpen(true),
      },
      {
        id: 'driver-journeys',
        label: driverJourneyUnread ? `Driver journeys (${driverJourneyUnread})` : 'Driver journeys',
        description: 'Stops, arrivals and journeys waiting for your yes or no.',
        disabledReason: noToken,
        onPress: () => { void openDriverJourney(); },
      },
      {
        id: 'chat-hub',
        label: 'Chat hub',
        description: 'All customer and driver conversations in one place.',
        disabledReason: noToken,
        onPress: handleOpenHeaderChatHub,
      },
      {
        id: 'message-sender',
        label: 'Message sender',
        description: 'Send customer links and strong update templates.',
        onPress: () => setMessageSenderOpen(true),
      },
      {
        id: 'saved-quotes',
        label: 'Quotes',
        description: 'Find and reuse saved quotes.',
        disabledReason: noToken,
        onPress: () => setQuotesOpen(true),
      },
    );

    if (locationShareRelevant) {
      actions.push(
        {
          id: 'copy-location-link',
          label: 'Copy location link',
          description: 'Generate or copy the customer location request.',
          disabledReason: noToken,
          onPress: () => locationShare.requestLink('copy'),
        },
        {
          id: 'location-whatsapp',
          label: 'Send via WhatsApp',
          description: 'Open WhatsApp with the location request.',
          disabledReason: noToken ?? (!draft.customer.phone.trim() ? 'Add a customer phone number first.' : null),
          onPress: () => locationShare.requestLink('whatsapp'),
        },
        {
          id: 'location-sms',
          label: 'Send via SMS',
          description: 'Send the location request by SMS.',
          disabledReason: noToken ?? (!isValidUkPhone(draft.customer.phone) ? 'Add a valid UK mobile number first.' : null),
          onPress: () => locationShare.requestLink('sms'),
        },
        {
          id: 'location-email',
          label: 'Send via Email',
          description: 'Email the location request to the customer.',
          disabledReason: noToken ?? (!draft.customer.email.trim() ? 'Add a customer email first.' : null),
          onPress: () => locationShare.requestLink('email'),
        },
      );
    }

    if (hasLocation) {
      actions.push(
        { id: 'open-maps', label: 'Open Google Maps', description: 'Open the customer pin.', onPress: handleOpenMaps },
        { id: 'open-directions', label: 'Open Directions', description: 'Open garage to customer directions.', onPress: handleOpenDirections },
        { id: 'open-waze', label: 'Open Waze', description: 'Open Waze navigation.', onPress: handleOpenWaze },
        { id: 'copy-route', label: 'Copy route link', description: 'Copy a Google Maps directions link.', onPress: handleCopyRoute },
        { id: 'copy-coords', label: 'Copy coordinates', description: 'Copy the customer coordinates.', onPress: handleCopyCoords },
      );
    }

    actions.push(
      {
        id: 'copy-quote-message',
        label: 'Copy quote message',
        description: 'Copy the saved quote or confirmation message.',
        disabledReason: draft.quote ? null : 'Get a price before copying a quote message.',
        onPress: quoteActions.copyConfirmedMessage,
      },
      {
        id: 'send-quote',
        label: 'Send quote',
        description: 'Save if needed, then open WhatsApp and copy the quote.',
        disabledReason: draft.quote ? null : 'Get a price before sending a quote.',
        onPress: quoteActions.sendQuote,
      },
      {
        id: 'copy-customer-message',
        label: 'Copy customer message',
        description: 'Copy the current booking message.',
        disabledReason: draft.quote || draft.dispatchedRefNumber ? null : 'Get a price before copying the customer message.',
        onPress: handleCopyCustomerMessage,
      },
      {
        id: 'send-customer-whatsapp',
        label: 'Send customer WhatsApp',
        description: 'Open WhatsApp with the current booking message.',
        disabledReason: draft.customer.phone.trim() ? null : 'Add a customer phone number first.',
        onPress: handleOpenWhatsApp,
      },
      {
        id: 'copy-job-details',
        label: 'Copy job details',
        description: 'Copy customer, tyre, price, payment, and note details.',
        disabledReason: draftHasContent ? null : 'There is no draft to copy yet.',
        onPress: handleCopyJobDetails,
      },
    );

    if (quoteActions.selectedPaymentOption === 'PAYMENT_LINK' || quoteActions.confirmResult?.paymentInstruction) {
      actions.push({
        id: 'copy-payment-instructions',
        label: 'Copy payment instructions',
        description: 'Copy the saved quote payment instruction.',
        disabledReason: draft.quote ? null : 'Get a price before copying payment instructions.',
        onPress: quoteActions.copyPaymentInstruction,
      });
    }

    const paymentLinkActionIndex = actions.length;
    if (draft.paymentLink && !draft.bookingTimingNeedsReview) {
      actions.push(
        { id: 'open-payment-link', label: 'Open payment link', description: 'Open the Stripe payment link.', onPress: handleOpenPaymentLink },
        { id: 'whatsapp-payment-link', label: 'WhatsApp payment link', description: 'Send the payment link to the customer.', onPress: handleWhatsAppPaymentLink },
      );
    }

    if (!activeProjectId || activeProjectId === 'tyrerescue') {
      actions.push({
        id: 'project-sources',
        label: 'Projects',
        description: 'Combined control for all project bookings inside Assisted Chat.',
        disabledReason: noToken,
        onPress: () => setProjectSourcesOpen(true),
      });
      actions.push({
        id: 'slipvault-app',
        label: 'SlipVault app',
        description: 'Release status of our receipt scanner app.',
        onPress: () => setSlipVaultOpen(true),
      });
    }

    actions.push({
      id: 'admin-bookings',
      label: workspaceSourceApp ? 'Workspace bookings' : 'All bookings',
      description: workspaceSourceApp ? `Browse and search bookings for ${workspaceLabel}.` : 'Browse, search, and filter all admin bookings.',
      disabledReason: noToken,
      onPress: () => openBookingsInApp(),
    });

    actions.push({
      id: 'admin-routes',
      label: 'Routes',
      description: 'Plan scheduled jobs by day, order the stops and assign a route to a driver.',
      disabledReason: noToken,
      onPress: () => setRoutesOpen(true),
    });

    actions.push({
      id: 'admin-visitors',
      label: 'Visitors',
      description: 'Real-time visitor analytics and live feed.',
      disabledReason: noToken,
      onPress: () => setVisitorsOpen(true),
    });

    actions.push({
      id: 'admin-traffic',
      label: 'Traffic Attribution',
      description: 'SEO vs Google Ads — where bookings come from.',
      disabledReason: noToken,
      onPress: () => setTrafficOpen(true),
    });

    actions.push({
      id: 'admin-revenue',
      label: 'Revenue',
      description: 'Revenue analytics by day, source, and status.',
      disabledReason: noToken,
      onPress: () => setRevenueOpen(true),
    });

    actions.push({
      id: 'admin-demand',
      label: 'Demand Intelligence',
      description: 'Hourly demand signals — page views, calls, and bookings.',
      disabledReason: noToken,
      onPress: () => setDemandOpen(true),
    });

    actions.push({
      id: 'admin-callbacks',
      label: 'Call Me Back',
      description: 'View and resolve customer callback requests.',
      disabledReason: noToken,
      onPress: () => setCallbacksOpen(true),
    });

    // Owner (17 Dec 2026): the new line rings this iPhone like a real call.
    if (!activeProjectId || activeProjectId === 'tyrerescue') actions.push({
      id: 'phone-line',
      label: 'Phone line',
      description: 'Calls to 0131 287 7618 ring this iPhone. Test it and call back from our number.',
      disabledReason: noToken,
      onPress: () => setPhoneLineOpen(true),
    });

    if (!activeProjectId || activeProjectId === 'tyrerescue') actions.push({
      id: 'whatsapp-inbox',
      label: 'WhatsApp',
      description: 'Messages to 0131 287 7618 on WhatsApp. Read and reply here.',
      disabledReason: noToken,
      onPress: () => {
        setWhatsAppContact(null);
        setWhatsAppOpen(true);
      },
    });

    if (!activeProjectId || activeProjectId === 'tyrerescue') actions.push({
      id: 'bonline-calls',
      label: 'bOnline Calls',
      description: 'Missed-call follow-ups, caller activity and booking conversion.',
      disabledReason: noToken,
      onPress: () => setBonlineCallsOpen(true),
    });

    actions.push({
      id: 'admin-contacts',
      label: 'Contact Messages',
      description: 'Read and manage contact form submissions.',
      disabledReason: noToken,
      onPress: () => setContactsOpen(true),
    });

    actions.push({
      id: 'admin-invoices',
      label: 'Invoices',
      description: 'Browse, send, and manage customer invoices.',
      disabledReason: noToken,
      onPress: () => setInvoicesOpen(true),
    });

    actions.push({
      id: 'garage',
      label: 'Garage',
      description: 'Shared across workspaces: city stock, driver reductions, additions, missing tyres and shifts.',
      disabledReason: noToken,
      onPress: () => setGarageOpen(true),
    });

    actions.push({
      id: 'admin-stock',
      label: 'Stock',
      description: 'Shared across workspaces: tyre stock levels, prices and availability.',
      disabledReason: noToken,
      onPress: () => setStockOpen(true),
    });

    actions.push({
      id: 'tax-payroll',
      label: 'Tax & Payroll',
      description: 'Manage company tax registration and payroll settings.',
      disabledReason: noToken,
      onPress: () => {
        setMoreOpen(false);
        router.push('/tax-payroll');
      },
    });

    actions.push({
      id: 'admin-devices',
      label: 'Devices & sessions',
      icon: 'desktop',
      description: 'View your signed-in devices, activity and remove sessions.',
      disabledReason: noToken,
      onPress: () => { setMoreOpen(false); setDevicesOpen(true); },
    });

    actions.push({
      id: 'add-admin',
      label: 'Add Admin',
      icon: 'lock',
      description: 'Owner-protected admin account creation.',
      disabledReason: noToken,
      onPress: () => setAddAdminOpen(true),
    });

    actions.push({
      id: 'notification-setup',
      label: 'Notification setup',
      description: 'Check urgent alert status and open notification settings.',
      onPress: () => { setMoreOpen(false); setNotifSetupOpen(true); },
    });

    if (__DEV__ && urgentBookingId) {
      actions.push({
        id: 'test-urgent-alert',
        label: 'Test urgent alert (dev)',
        description: 'Trigger a local urgent booking alert for the current booking.',
        onPress: () => {
          void showLocalUrgentBookingAlert({ bookingId: urgentBookingId }).catch((error) => {
            logStartupModuleFailed('notifications.dev-test-alert.failed', error);
          });
        },
      });
    }

    // Slice the plain actions before adding scoped callbacks. Those callbacks
    // only read their refs after the operator presses a menu action.
    const orderedActions = draft.paymentLink && !draft.bookingTimingNeedsReview
      ? [
          ...actions.slice(0, paymentLinkActionIndex),
          { id: 'copy-payment-link', label: 'Copy payment link', description: 'Copy the Stripe payment link.', onPress: handleCopyPaymentLink },
          ...actions.slice(paymentLinkActionIndex),
        ]
      : actions;
    const actionsWithClear = [
      ...orderedActions,
      {
        id: 'clear-draft',
        label: 'Clear draft',
        description: 'Reset this operator workflow.',
        disabledReason: draftHasContent ? null : 'Draft is already empty.',
        destructive: true,
        onPress: () => { void handleConfirmClear(); },
      },
    ];
    return onLogout
      ? [
          ...actionsWithClear,
          {
            id: 'logout',
            label: 'Log out',
            description: 'End this admin session.',
            onPress: () => {
              void handleLogout();
            },
          },
        ]
      : actionsWithClear;
  }, [
    driverJourneyUnread,
    openDriverJourney,
    activeProjectId,
    workspaceSourceApp,
    workspaceLabel,
    draft,
    draftHasContent,
    handleConfirmClear,
    handleCopyCoords,
    handleCopyCustomerMessage,
    handleCopyJobDetails,
    handleCopyPaymentLink,
    handleCopyRoute,
    handleOpenDirections,
    handleOpenMaps,
    handleOpenPaymentLink,
    handleOpenWaze,
    handleOpenWhatsApp,
    handleWhatsAppPaymentLink,
    hasLocation,
    locationShare,
    handleLogout,
    handleOpenHeaderChatHub,
    onLogout,
    openActiveJobsInApp,
    openBookingsInApp,
    quoteActions,
    router,
    todayBookings.count,
    urgentBookingId,
  ]);

  const paymentStepPrimaryLabel = paymentNeedsBookingReview ? 'Review in Bookings'
    : paymentCanContinue ? draft.bookingType === 'scheduled' ? 'Continue to booking' : 'Continue to driver assignment'
    : dispatch.canRetryPaymentLink ? draft.paymentChoice === 'deposit' ? 'Retry deposit payment link' : 'Retry payment link'
    : paymentHasStripeChoice ? draft.paymentChoice === 'deposit' ? 'Create deposit payment link' : 'Create payment link'
    : 'Done Editing';
  const paymentStepPrimaryDisabledReason = paymentNeedsBookingReview || paymentCanContinue ? null
    : paymentHasStripeChoice || dispatch.canRetryPaymentLink ? paymentCreationBlockedReason
    : draft.paymentChoice ? null : 'Choose a payment method before continuing.';
  const paymentStepPrimaryDisabled = dispatch.busy || paymentLinkActions.busy || Boolean(paymentStepPrimaryDisabledReason);
  const primaryLabel = draft.bookingTimingNeedsReview ? 'Review in Bookings' : activeStage === 'PAYMENT' ? paymentStepPrimaryLabel : isManualLocationEditing ? 'Done Editing' : editingStage === 'LOCATION' ? 'Send Location Link' : editingStage ? 'Done Editing' : workflow.primaryActionLabel;
  const primaryDisabled = draft.bookingTimingNeedsReview ? false : isManualLocationEditing ? Boolean(manualLocationBlockedReason) : activeStage === 'PAYMENT' ? paymentStepPrimaryDisabled : editingStage === 'LOCATION' ? Boolean(locationShare.busy) : editingStage ? false : workflow.primaryActionDisabled;
  const primaryDisabledReason = draft.bookingTimingNeedsReview ? null : isManualLocationEditing ? manualLocationBlockedReason : activeStage === 'PAYMENT' ? paymentStepPrimaryDisabledReason : editingStage ? null : workflow.primaryActionDisabledReason;
  const hasCustomerSummary = Boolean(
    draft.customer.name.trim() || draft.customer.phone.trim() || draft.customer.email.trim(),
  );
  // Operator workflow projection: shared progress/next-action state derived
  // from the existing draft + workflow + quote/dispatch flags without
  // changing any backend behaviour.
  const hasPrice = Boolean(draft.quote && !draft.priceNeedsRefresh);
  const hasSavedQuote = Boolean(savedQuoteRef);
  const operatorSteps = useMemo(
    () => deriveOperatorWorkflowSteps({
      draft,
      activeStage,
      hasLocation,
      hasTyre,
      hasPrice,
      priceLoading: price.loading,
      hasSavedQuote,
      quoteConfirmed,
      dispatchBusy: dispatch.busy,
      locationPolling: locationShare.isPolling,
      hasDispatched: Boolean(draft.dispatchedRefNumber),
      hasPaymentLink: Boolean(draft.paymentLink),
    }),
    [
      activeStage,
      draft,
      hasLocation,
      hasTyre,
      hasPrice,
      hasSavedQuote,
      quoteConfirmed,
      price.loading,
      dispatch.busy,
      locationShare.isPolling,
    ],
  );
  const activeOperatorStepId = useMemo(() => {
    // Reuse the same mapping the chip uses for the active stage so the
    // highlighted chip always matches the open SectionCard.
    switch (activeStage) {
      case 'CUSTOMER':
        return 'customer' as const;
      case 'LOCATION':
        return 'location' as const;
      case 'TYRE':
        return 'tyre' as const;
      case 'PRICE':
      case 'QUOTE':
      case 'CONFIRMATION':
        return 'quote' as const;
      case 'PAYMENT':
        return 'payment' as const;
      case 'READY_TO_DISPATCH':
      case 'DISPATCHED':
        return 'dispatch' as const;
    }
  }, [activeStage]);
  const handleSelectOperatorStep = useCallback(
    (stepId: typeof operatorSteps[number]['id']) => {
      if (activeStage === 'PAYMENT' && (dispatch.busy || paymentLinkActions.busy)) return;
      if (draft.bookingTimingNeedsReview) {
        openBookingsInApp(draft.dispatchedRefNumber);
        return;
      }
      const targetStage = stageForStepId(stepId, {
        quoteConfirmed,
        hasPrice,
        hasSavedQuote,
      });
      const blockedReason = blockedReasonForStage(targetStage, {
        hasCustomerDetails: Boolean(
          draft.customer.name.trim() || draft.customer.phone.trim() || draft.customer.email.trim(),
        ),
        hasLocation,
        hasTyre,
        hasPrice,
        hasSavedQuote,
        quoteConfirmed,
        hasPaymentChoice: Boolean(draft.paymentChoice),
      });
      setEditingStage(targetStage);
      if (blockedReason) {
        flashNotice({ kind: 'info', text: blockedReason });
      } else {
        setActionNotice(null);
      }
    },
    [activeStage, dispatch.busy, draft, flashNotice, hasLocation, hasPrice, hasSavedQuote, hasTyre, openBookingsInApp, paymentLinkActions.busy, quoteConfirmed],
  );
  const hasHeaderInvoiceRef = Boolean(draft.dispatchedRefNumber);
  const headerInvoiceBusy = headerInvoiceLoading;
  const headerNotificationUnreadCount = hasNewCustomerBooking ? 1 : 0;
  const headerNotificationVisualState: HeaderNotificationVisualState =
    alertReadinessState === 'checking'
      ? 'loading'
      : alertReadinessState === 'not_armed'
      ? 'offline'
      : 'ready';
  const heroStage = hasCustomerSummary ? activeStage : 'CUSTOMER';
  const heroTone = heroToneForStage(heroStage);
  const defaultPanelCopy = activePanelCopyForStage(activeStage);
  const activePanelCopy = draft.bookingTimingNeedsReview
    ? { ...defaultPanelCopy, title: 'Booking needs review', helper: 'Open Bookings before taking payment or assigning a driver.' }
    : draft.bookingType === 'scheduled' && ['READY_TO_DISPATCH', 'DISPATCHED'].includes(activeStage)
    ? { ...defaultPanelCopy, title: activeStage === 'DISPATCHED' ? 'Scheduled booking' : 'Booking review', helper: formatBookingSchedule(draft) }
    : defaultPanelCopy;
  // Background feeds keep their unread state, but never present another UIKit
  // controller over a screen the operator is opening, using or dismissing.
  const operatorModalActive = Boolean(primaryPresentation.owner || historyOpen || recentOpen || quotesOpen || bookingsOpen
    || projectSourcesOpen || visitorsOpen || customersOpen || customersDismissing || invoicesOpen || stockOpen || garageOpen || trafficOpen || slipVaultOpen || callbacksOpen || callbacksDismissing
    || bonlineCallsOpen || bonlineCallsDismissing || dailyCallersOpen || dailyCallersDismissing || phoneLineOpen || quickEntryOpen || workspaceOpen || workspaceDismissing || whatsAppOpen
    || revenueOpen || contactsOpen || demandOpen || addAdminOpen || devicesOpen || activeJobsOpen || routesOpen || driverTrackingOpen
    || messageSenderOpen || virtualLandlineOpen || trackingMapOpen || moreOpen || moreDismissing || reviewOpen || editPriceOpen || notifSetupOpen);
  const incomingCallHasSavedBooking = Boolean(draft.quickBookingId || draft.savedQuoteId || draft.savedQuoteRef
    || draft.paymentLink || draft.dispatchedBookingId || draft.dispatchedRefNumber);
  const incomingCallNoticesVisible = hydrated && !operatorModalActive
    && !urgentPopupOpen && !driverJourneys.visible;
  const callerHistoryPopupKey = activeIncomingCaller ? `${incomingCallerScope}:${activeIncomingCaller.callId}` : null;
  const handleDismissIncomingCallPopup = useCallback((callId: string) => {
    setIncomingCallPopup((current) => current?.callId === callId ? null : current);
  }, []);
  const handleDismissCallerHistoryPopup = useCallback((callId: string) => {
    setDismissedCallerHistoryPopupKey(`${incomingCallerScope}:${callId}`);
  }, [incomingCallerScope]);
  const handleDismissIncomingCaller = useCallback(() => {
    incomingCallerRef.current = null;
    setIncomingCaller(null);
    setIncomingCallPopup(null);
    setPendingIncomingCall(null);
  }, [incomingCallerRef]);
  /** Signed out, or another account or workspace: nothing of the last one's callers stays. */
  const handleResetIncomingCallers = useCallback(() => {
    handleDismissIncomingCaller();
    setWaitingCallers([]);
  }, [handleDismissIncomingCaller]);
  const callerDetailsBlockReason = activeIncomingCaller ? incomingCallerDetailsBlockReason({
    callerPhone: activeIncomingCaller.phone,
    phoneInput,
    customerPhone: draft.customer.phone,
    hasSavedBooking: incomingCallHasSavedBooking,
  }) : null;
  const handleUseCallerMatch = useCallback((match: ReturningCustomerMatch) => {
    const currentCaller = incomingCallerRef.current;
    const liveScope = `${activeProjectId ?? 'tyrerescue'}:${getApiContextRevision()}:${getAdminSessionRevision()}`;
    if (!api.hasAdminToken || !activeIncomingCaller || currentCaller?.call.callId !== activeIncomingCaller.callId
      || currentCaller.scope !== liveScope || incomingCallerHistory.status !== 'found'
      || !incomingCallerHistory.matches.some((candidate) => candidate === match)) return;
    const currentDraft = draftRef.current;
    const blocked = incomingCallerDetailsBlockReason({
      callerPhone: currentCaller.call.phone,
      phoneInput: phoneInputRef.current,
      customerPhone: currentDraft.customer.phone,
      hasSavedBooking: Boolean(currentDraft.quickBookingId || currentDraft.savedQuoteId || currentDraft.savedQuoteRef
        || currentDraft.paymentLink || currentDraft.dispatchedBookingId || currentDraft.dispatchedRefNumber),
    });
    if (blocked) {
      flashNotice({ kind: 'info', text: blocked });
      return;
    }
    handleUseMatch(match);
  }, [activeIncomingCaller, activeProjectId, draftRef, flashNotice, handleUseMatch, incomingCallerHistory.matches,
    incomingCallerHistory.status, incomingCallerRef, phoneInputRef]);
  const handleIncomingCall = useCallback((call: IncomingPhoneCall) => {
    // The caller offered before this one is not dropped: it waits in the list.
    const previousOffer = pendingIncomingCall;
    setWaitingCallers((list) => addWaitingCallers(
      withoutWaitingCaller(list, call.phone),
      previousOffer && normalizePhoneForWhatsApp(previousOffer.phone) !== normalizePhoneForWhatsApp(call.phone) ? [previousOffer] : [],
      incomingCallerScope,
      Date.now(),
    ));
    const caller = { call, scope: incomingCallerScope };
    incomingCallerRef.current = caller;
    setIncomingCaller(caller);
    setIncomingCallPopup(call);
    setPendingIncomingCall(null);
    // An empty booking takes the caller's number on any step, also behind an
    // open screen: bookings start on Location since customer details became
    // optional, so waiting for the Customer step meant it never filled. A
    // booking with anything in it may be another customer's, so the number is
    // only offered there (the incoming-call-offer banner).
    if (draftHasContent || !canAutofillIncomingPhone({
      phoneInput: phoneInputRef.current,
      customerPhone: draft.customer.phone,
      phoneFocused: phoneFocusedRef.current,
      hasSavedBooking: incomingCallHasSavedBooking,
    })) {
      if (normalizePhoneForWhatsApp(phoneInputRef.current) !== normalizePhoneForWhatsApp(call.phone)) {
        setPendingIncomingCall(call);
      }
      return;
    }
    phoneInputRef.current = call.phone;
    setPhoneInput(call.phone);
    setPhoneSynced(true);
    update({ customer: { ...draft.customer, phone: call.phone },
      incomingCallSource: call.ledgerId ? { ledgerId: call.ledgerId, phone: call.phone, scope: incomingCallerScope } : null });
    setPendingIncomingCall(null);
    flashNotice({ kind: 'ok', text: `Caller number added: ${call.phone}` });
  }, [draft.customer, draftHasContent, flashNotice, incomingCallHasSavedBooking, incomingCallerRef, incomingCallerScope, pendingIncomingCall,
    phoneInputRef, update]);
  /** Customers who rang in the same moment as the one handled above. */
  const handleMoreIncomingCalls = useCallback((calls: IncomingPhoneCall[]) => {
    setWaitingCallers((list) => addWaitingCallers(list, calls, incomingCallerScope, Date.now()));
  }, [incomingCallerScope]);
  /** Bring a waiting caller into the offer (the one there now joins the list). */
  const handleShowWaitingCaller = useCallback((callId: string) => {
    const liveScope = `${activeProjectId ?? 'tyrerescue'}:${getApiContextRevision()}:${getAdminSessionRevision()}`;
    const entry = waitingCallers.find((item) => item.call.callId === callId && item.scope === liveScope);
    if (!entry || !api.hasAdminToken) return;
    const previousOffer = pendingIncomingCall;
    setWaitingCallers((list) => addWaitingCallers(
      withoutWaitingCaller(list, entry.call.phone),
      previousOffer && normalizePhoneForWhatsApp(previousOffer.phone) !== normalizePhoneForWhatsApp(entry.call.phone) ? [previousOffer] : [],
      liveScope,
      Date.now(),
    ));
    const caller = { call: entry.call, scope: liveScope };
    incomingCallerRef.current = caller;
    setIncomingCaller(caller);
    setPendingIncomingCall(entry.call);
  }, [activeProjectId, incomingCallerRef, pendingIncomingCall, waitingCallers]);
  const handleDismissWaitingCaller = useCallback((callId: string) => {
    setWaitingCallers((list) => list.filter((item) => item.call.callId !== callId));
  }, []);
  const visibleWaitingCallers = useMemo(() => waitingCallersFor(waitingCallers, incomingCallerScope), [incomingCallerScope, waitingCallers]);
  useEffect(() => {
    const wait = nextWaitingCallerExpiry(waitingCallers, Date.now(), CALLER_OFFER_WINDOW_MS);
    if (wait === null) return undefined;
    const timer = setTimeout(() => {
      setWaitingCallers((list) => pruneWaitingCallers(list, Date.now(), CALLER_OFFER_WINDOW_MS));
    }, wait + 50);
    return () => clearTimeout(timer);
  }, [waitingCallers]);
  useIncomingPhoneCall({
    // Listen across booking steps; only an empty, unsaved booking is filled.
    enabled: hydrated && (!activeProjectId || activeProjectId === 'tyrerescue'),
    projectId: activeProjectId,
    onCall: handleIncomingCall,
    onMoreCalls: handleMoreIncomingCalls,
    onReset: handleResetIncomingCallers,
  });
  // Owner (17 Dec 2026): a customer calling the phone line fills the number
  // like a bOnline caller, and the home screen shows the call on this iPhone.
  const phoneLineEnabled = api.hasAdminToken && (!activeProjectId || activeProjectId === 'tyrerescue');
  const phoneLineLive = usePhoneLineCaller({ enabled: hydrated && phoneLineEnabled, onCall: handleIncomingCall });
  const phoneLineSummary = usePhoneLineSummary({ enabled: hydrated && phoneLineEnabled, live: phoneLineLive });
  const openPhoneLine = useCallback((filter: 'all' | 'missed') => {
    setPhoneLineFilter(filter);
    setPhoneLineOpen(true);
  }, []);
  // Send link while the caller is on the line: their number is already in the booking.
  const sendLinkToCaller = useCallback(() => {
    Keyboard.dismiss();
    setEditingStage('LOCATION');
    setLocationSendOpen(true);
  }, []);
  const openCustomersFromWorkspace = useCallback(() => {
    Keyboard.dismiss();
    const open = () => setCustomersScope(customersScopeKey);
    setWorkspaceOpen(false);
    if (Platform.OS === 'ios') {
      afterWorkspaceClose.current = open;
      setWorkspaceDismissing(true);
    } else {
      open();
    }
  }, [customersScopeKey]);
  useEffect(() => {
    if (!pendingIncomingCall) return undefined;
    const timer = setTimeout(() => setPendingIncomingCall(null), CALLER_OFFER_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [pendingIncomingCall]);
  const handleUseIncomingNumber = useCallback(() => {
    const caller = incomingCallerRef.current;
    const liveScope = `${activeProjectId ?? 'tyrerescue'}:${getApiContextRevision()}:${getAdminSessionRevision()}`;
    const currentDraft = draftRef.current;
    if (!api.hasAdminToken || !pendingIncomingCall
      || caller?.call.callId !== pendingIncomingCall.callId || caller.scope !== liveScope
      || currentDraft.quickBookingId || currentDraft.savedQuoteId || currentDraft.savedQuoteRef
      || currentDraft.paymentLink || currentDraft.dispatchedBookingId || currentDraft.dispatchedRefNumber) return;
    phoneInputRef.current = pendingIncomingCall.phone;
    setPhoneInput(pendingIncomingCall.phone);
    setPhoneSynced(true);
    update({ customer: { ...currentDraft.customer, phone: pendingIncomingCall.phone },
      incomingCallSource: pendingIncomingCall.ledgerId
        ? { ledgerId: pendingIncomingCall.ledgerId, phone: pendingIncomingCall.phone, scope: liveScope } : null });
    setPendingIncomingCall(null);
    flashNotice({ kind: 'ok', text: `Caller number added: ${pendingIncomingCall.phone}` });
  }, [activeProjectId, draftRef, flashNotice, incomingCallerRef, pendingIncomingCall, phoneInputRef, update]);
  /** Clear the booking on screen (after the usual confirmation) and start one with this caller's number. */
  const handleNewBookingForCaller = useCallback(async () => {
    const offered = pendingIncomingCall;
    if (!offered || !(await confirmClearDraft())) return;
    // Checked after the dialog: another call may have arrived, or the account changed.
    const caller = incomingCallerRef.current;
    const liveScope = `${activeProjectId ?? 'tyrerescue'}:${getApiContextRevision()}:${getAdminSessionRevision()}`;
    if (!api.hasAdminToken || caller?.call.callId !== offered.callId || caller.scope !== liveScope) return;
    handleClear();
    phoneInputRef.current = offered.phone;
    setPhoneInput(offered.phone);
    setPhoneSynced(true);
    update({ customer: { ...EMPTY_DRAFT.customer, phone: offered.phone },
      incomingCallSource: offered.ledgerId ? { ledgerId: offered.ledgerId, phone: offered.phone, scope: liveScope } : null });
    setPendingIncomingCall(null);
    flashNotice({ kind: 'ok', text: `New booking for caller ${offered.phone}` });
  }, [activeProjectId, flashNotice, handleClear, incomingCallerRef, pendingIncomingCall, phoneInputRef, update]);
  useEffect(() => {
    if (!pendingChatNotification) return;
    if (!api.hasAdminToken || pendingChatNotification.apiRevision !== getApiContextRevision() || pendingChatNotification.sessionRevision !== getAdminSessionRevision()) {
      setPendingChatNotification(null);
      return;
    }
    if (!hydrated || urgentPopupOpen || driverJourneys.visible) return;
    if (chatHubOpen) {
      // The hub is already on screen: open the tapped thread in it now, instead of
      // doing nothing and reopening the hub on that thread after it is closed.
      setChatNotificationTarget(pendingChatNotification);
      setPendingChatNotification(null);
      return;
    }
    if (operatorModalActive) return;
    if (!modalPresentation.open('chat')) return;
    setChatNotificationTarget(pendingChatNotification);
    setPendingChatNotification(null);
    setChatHubOpen(true);
  }, [activeProjectId, chatHubOpen, driverJourneys.visible, hydrated, modalPresentation, operatorModalActive, pendingChatNotification, urgentPopupOpen]);
  useEffect(() => {
    if (!pendingCallbackNotification) return;
    const disposition = callbackNotificationDisposition(pendingCallbackNotification, {
      authenticated: api.hasAdminToken,
      apiRevision: getApiContextRevision(), sessionRevision: getAdminSessionRevision(), ready: hydrated,
      // Chat's effect can claim the presenter earlier in this same effect flush.
      busy: operatorModalActive || Boolean(modalPresentation.getState().owner) || urgentPopupOpen || driverJourneys.visible,
    });
    if (disposition === 'wait') return;
    setPendingCallbackNotification(null);
    if (disposition === 'discard') return;
    lastCallbackNotificationRef.current = `${pendingCallbackNotification.apiRevision}:${pendingCallbackNotification.sessionRevision}:${pendingCallbackNotification.callbackId}`;
    setCallbacksOpen(true);
  }, [activeProjectId, driverJourneys.visible, hydrated, modalPresentation, operatorModalActive, pendingCallbackNotification, urgentPopupOpen]);
  // A WhatsApp push opens that customer's chat once nothing else is on screen (UIKit presents one screen at a time).
  useEffect(() => {
    if (!pendingWhatsApp) return;
    if (!api.hasAdminToken || pendingWhatsApp.apiRevision !== getApiContextRevision() || pendingWhatsApp.sessionRevision !== getAdminSessionRevision()) {
      setPendingWhatsApp(null);
      return;
    }
    const target = { contact: pendingWhatsApp.contact, tap: pendingWhatsApp.tap };
    if (whatsAppOpen) {
      // Already on screen: switch to the customer now.
      setWhatsAppContact(target);
      setPendingWhatsApp(null);
      return;
    }
    if (!hydrated || operatorModalActive || Boolean(modalPresentation.getState().owner) || urgentPopupOpen || driverJourneys.visible) return;
    setWhatsAppContact(target);
    setWhatsAppOpen(true);
    setPendingWhatsApp(null);
  }, [activeProjectId, driverJourneys.visible, hydrated, modalPresentation, operatorModalActive, pendingWhatsApp, urgentPopupOpen, whatsAppOpen]);
  if (!hydrated) {
    return (
      <SafeAreaView style={styles.loading}>
        <ActivityIndicator color={colors.accent} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
      <KeyboardAvoidingView
        style={styles.keyboardAvoider}
        behavior={Platform.OS === 'web' ? undefined : Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
      >
        <ScrollView
          contentContainerStyle={[styles.scroll, { paddingBottom: scrollPaddingBottom }]}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          bounces={false}
          alwaysBounceVertical={false}
          overScrollMode="never"
        >
          <PremiumAppHeader
            customerName={customerName}
            customerPhone={customerPhone}
            phoneLine={phoneLineEnabled ? {
              live: phoneLineLive,
              summary: phoneLineSummary.summary,
              lineNumber: phoneLineSummary.lineNumber,
              onPress: () => openPhoneLine('all'),
              onOpenMissed: () => openPhoneLine('missed'),
              onSendLink: sendLinkToCaller,
            } : undefined}
            onMore={() => setMoreOpen(true)}
            onOpenChatHub={handleOpenHeaderChatHub}
            onOpenNotifications={handleOpenHeaderNotifications}
            onOpenProfile={handleOpenProfile}
            onOpenBookings={api.hasAdminToken ? () => openBookingsInApp() : undefined}
            bookingsLabel={workspaceSourceApp ? 'Bookings' : 'All bookings'}
            liveVisitors={liveVisitors}
            todayTakingsPence={todayTakingsPence}
            onOpenTodaysCalls={api.hasAdminToken ? () => setDailyCallersOpen(true) : undefined}
            notificationUnreadCount={headerNotificationUnreadCount}
            notificationState={headerNotificationVisualState}
            onCall={customerDialNumber ? handleCallCustomer : undefined}
            onWhatsApp={customerWhatsAppNumber ? handleOpenWhatsApp : undefined}
            onClearDraft={() => { void handleConfirmClear(); }}
            clearDraftDisabled={!draftHasContent}
            onDownloadInvoice={hasHeaderInvoiceRef ? handleDownloadHeaderInvoice : undefined}
            invoiceBusy={headerInvoiceBusy}
          />

          {!api.hasAdminToken ? <InlineNotice kind="warn">No admin token. Log in to enable API calls.</InlineNotice> : null}
          {actionNotice ? <StatusBanner kind={actionNotice.kind} message={actionNotice.text} /> : null}
          {/* A caller whose number went into no booking: shown on every step. */}
          {pendingIncomingCall ? (
            <View style={styles.stepStack} testID="incoming-call-offer">
              <StatusBanner kind="info" message={`Caller ${pendingIncomingCall.phone} was not added to this booking.`} />
              {incomingCallHasSavedBooking ? null
                : <AppButton label="Use caller number in this booking" variant="secondary" onPress={handleUseIncomingNumber} />}
              <AppButton label="New booking for this caller" variant="secondary" onPress={() => { void handleNewBookingForCaller(); }} />
              <AppButton label="Dismiss" variant="secondary" onPress={() => setPendingIncomingCall(null)} />
            </View>
          ) : null}
          {/* More callers not in any booking: none is lost when several ring. */}
          {visibleWaitingCallers.length > 0 ? (
            <View style={styles.stepStack} testID="waiting-callers">
              <StatusBanner kind="info" message={visibleWaitingCallers.length === 1
                ? '1 more caller is waiting for a booking.'
                : `${visibleWaitingCallers.length} more callers are waiting for a booking.`} />
              {visibleWaitingCallers.map((entry) => {
                const time = waitingCallerTime(entry.call);
                return (
                  <View key={entry.call.callId} style={styles.waitingCallerRow}>
                    <Text style={styles.waitingCallerText} numberOfLines={1}>
                      {entry.call.phone}{time ? ` · ${time}` : ''}
                    </Text>
                    <AppButton label="Show" variant="secondary" onPress={() => handleShowWaitingCaller(entry.call.callId)} />
                    <AppButton label="Dismiss" variant="ghost" onPress={() => handleDismissWaitingCaller(entry.call.callId)} />
                  </View>
                );
              })}
            </View>
          ) : null}
          {callAttributionError ? <InlineNotice kind="warn">{callAttributionError}</InlineNotice> : null}
          {followUpQueue.data?.enabled && (followUpQueue.data.summary?.openFollowUps ?? 0) > 0 ? (
            <AppButton label={`${followUpQueue.data.summary!.openFollowUps} missed-call follow-ups${followUpQueue.data.summary!.overdueFollowUps
              ? ` · ${followUpQueue.data.summary!.overdueFollowUps} overdue` : ''}`}
              variant={followUpQueue.data.summary!.overdueFollowUps ? 'primary' : 'secondary'}
              onPress={() => setBonlineCallsOpen(true)} fullWidth />
          ) : null}
          {quoteActions.message ? <StatusBanner kind={quoteActions.message.kind === 'ok' ? 'ok' : quoteActions.message.kind === 'err' ? 'err' : 'info'} message={quoteActions.message.text} /> : null}
          {dispatch.error ? <StatusBanner kind="err" message={dispatch.error} /> : null}
          {dispatch.canRetryPaymentLink ? (
            <SectionCard title="Booking saved · payment link pending">
              <Text style={styles.bodyText}>
                {draft.dispatchedRefNumber ? `Booking ${draft.dispatchedRefNumber} is saved. ` : 'Your booking is saved. '}
                Retry the payment link for this booking. Payment is confirmed only after the server verifies it.
              </Text>
              <AppButton
                label={draft.paymentChoice === 'deposit' ? 'Retry deposit payment link' : 'Retry payment link'}
                variant="primary"
                disabled={dispatch.busy || paymentLinkActions.busy}
                onPress={() => { void dispatch.retryPaymentLink(); }}
                fullWidth
              />
            </SectionCard>
          ) : null}

          <PrimaryActionDeck
            canCall={Boolean(customerDialNumber)}
            canWhatsApp={Boolean(customerWhatsAppNumber)}
            clearDraftDisabled={!draftHasContent}
            invoiceAvailable={hasHeaderInvoiceRef}
            invoiceBusy={headerInvoiceBusy}
            referenceAvailable={hasHeaderInvoiceRef}
            onCall={handleCallCustomer}
            onWhatsApp={handleOpenWhatsApp}
            onCopyReference={handleCopyReferenceNumber}
            onClearDraft={() => { void handleConfirmClear(); }}
            onDownloadInvoice={handleDownloadHeaderInvoice}
          />
          <DriverJourneysAlert items={driverJourneys.items} onOpen={(eventId) => { void driverJourneys.open(eventId); }} />

          {bonlineProjectEnabled && customerDialNumber ? <BonlineCallButton
            phone={customerDialNumber}
            bookingId={draft.dispatchedBookingId || draft.paymentLink?.bookingId || undefined}
            callId={activeIncomingCaller && normalizePhoneForWhatsApp(activeIncomingCaller.phone) === normalizePhoneForWhatsApp(customerDialNumber)
              ? activeIncomingCaller.callId : undefined}
            visible={hydrated && api.hasAdminToken && !operatorModalActive && !urgentPopupOpen && !driverJourneys.visible}
          /> : null}
          <View style={quickEntryMissing?.has('slot') ? styles.missingBlock : null} testID={quickEntryMissing?.has('slot') ? 'booking-time-missing' : undefined}>
            <BookingScheduleCard
              key={callAssistKey}
              draft={draft}
              busy={!hydrated || price.loading || dispatch.busy || Boolean(quoteActions.busy) || Boolean(locationShare.busy)}
              projectId={activeProjectId}
              onChange={handleBookingTimingChange}
            />
            {quickEntryMissing?.has('slot') ? (
              <Text style={styles.missingFieldText} accessibilityRole="alert">Missing – pick an available booking time.</Text>
            ) : null}
          </View>

          <OperatorStepProgress
            steps={operatorSteps}
            activeStepId={activeOperatorStepId}
            onStepPress={handleSelectOperatorStep}
            attention={quickEntryStepAttention}
          />

          <StageContainer stageKey={activeStage}>
          <ActiveWorkflowPanel
            icon={activePanelCopy.icon}
            title={activePanelCopy.title}
            helper={activePanelCopy.helper}
            tone={heroTone}
            plain={activeStage === 'LOCATION'}
          >
            <ActiveStageContent {...{
              activeStage,
              locationSendOpen,
              setLocationSendOpen,
              draft,
              update: handleActiveStageUpdate,
              phoneInput,
              setPhoneInput,
              handlePhoneChange,
              handlePhoneBlur,
              handlePhoneFocus,
              handleEmailBlur,
              handleEmailFocus,
              contactFocus,
              noteInput,
              setNoteInput,
              locationShare,
              price,
              lockingNutCharge,
              effectiveTotal,
              duplicateMatch,
              duplicateAck,
              setDuplicateAck,
              setHistoryOpen,
              quoteActions,
              activeQuote,
              savedQuoteRef,
              quoteConfirmed,
              quoteExpiryStatus,
              dispatch,
              handleCopyCustomerDetails,
              handleCopyReferenceNumber,
              handleCreatePaymentLink,
              handleCopyPaymentLink,
              paymentCreationBlockedReason,
              originalCalculatedPriceGbp,
              setEditPriceOpen,
              breakdownVisible,
              setBreakdownVisible,
              openPaymentStage: () => setEditingStage('PAYMENT'),
              paymentLinkActions,
              handleMarkPaid,
              manualPaymentBusy,
              handleCopyPaymentDetails,
              quickEntryMissing,
              returningCustomerCard: activeIncomingCaller ? (
                <IncomingCallerHistoryCard
                  key={activeIncomingCaller.callId}
                  call={activeIncomingCaller}
                  history={incomingCallerHistory}
                  useDisabledReason={callerDetailsBlockReason}
                  onUse={handleUseCallerMatch}
                  onDismiss={handleDismissIncomingCaller}
                  onRetry={incomingCallerHistory.retry}
                />
              ) : (
                <ReturningCustomerCard
                  matches={visibleMatches}
                  loading={returningCustomer.loading}
                  onUse={handleUseMatch}
                  onDismiss={handleDismissMatch}
                />
              ),
            }} />
            {activeStage === 'DISPATCHED' && draft.dispatchedBookingId ? (
              <View style={styles.dispatchedStack}>
                {draft.bookingTimingNeedsReview ? (
                  <AppButton label="Open Bookings to review appointment" variant="primary" onPress={() => openBookingsInApp(draft.dispatchedRefNumber)} fullWidth />
                ) : <>
                {draft.bookingType === 'scheduled' ? (
                  <SectionCard title="Scheduled booking saved">
                    <Text style={styles.bodyText}>{formatBookingSchedule(draft)}</Text>
                    <Text style={styles.bodyText}>No driver has been sent by creating this appointment. Manage assignment from Bookings when appropriate.</Text>
                    <AppButton label="Open Bookings" variant="secondary" onPress={() => openBookingsInApp(draft.dispatchedRefNumber)} fullWidth />
                  </SectionCard>
                ) : (
                  <>
                <DriverAssignSection
                  bookingRef={draft.dispatchedRefNumber}
                  trackingData={bookingTracking.data}
                  customerLat={draft.location.lat}
                  customerLng={draft.location.lng}
                  onSelectDriver={(phone) => setSelectedDriverPhone(phone)}
                  onAssigned={() => { void bookingTracking.refresh(); }}
                />
                <DriverLocationShareActions
                  bookingRef={draft.dispatchedRefNumber}
                  bookingId={draft.dispatchedBookingId}
                />
                <BookingTrackingCard
                  data={bookingTracking.data}
                  ensureFailed={bookingTracking.ensureFailed}
                  busy={bookingTracking.busy}
                  customerPhone={draft.customer.phone.trim() || null}
                  onRetryEnsure={() => { void bookingTracking.ensure(); }}
                  onRefresh={() => { void bookingTracking.refresh(); }}
                  onTrackDriver={() => setTrackingMapOpen(true)}
                  canTrackDriver={canTrackDriver}
                  trackDriverHint={trackDriverHint}
                />
                <AppButton
                  label="Chat with driver"
                  variant="secondary"
                  onPress={handleOpenDriverChat}
                  disabled={!draft.dispatchedBookingId}
                  fullWidth
                />
                  </>
                )}

                <SectionCard title="Payment">
                  {draft.paymentLink ? (
                    <>
                      <Text style={styles.paymentLinkAmount}>
                        Payment link created · {formatPence(draft.paymentLink.amountPence)}
                      </Text>
                      <View style={[
                        styles.paymentStatusBadge,
                        paymentLinkStatusBadgeStyle(paymentLinkActions.liveStatus),
                      ]}>
                        <Text style={[styles.paymentLinkStatus, { color: paymentLinkStatusColor(paymentLinkActions.liveStatus) }]}>
                          {getPaymentLinkStatusLabel(paymentLinkActions.liveStatus)}
                        </Text>
                      </View>
                      {paymentLinkActions.autoCheckMessage ? (
                        <Text style={styles.paymentAutoCheckText}>
                          {paymentLinkActions.autoCheckMessage}
                        </Text>
                      ) : null}
                      <AppButton
                        label="Copy payment link"
                        variant="secondary"
                        onPress={() => { void handleCopyPaymentLink(); }}
                        fullWidth
                      />
                      <AppButton
                        label="Send payment link"
                        variant="primary"
                        onPress={() => { void handleWhatsAppPaymentLink(); }}
                        fullWidth
                      />
                      <AppButton
                        label={paymentLinkActions.checking ? 'Checking Stripe...' : getStripeCheckButtonLabel(paymentLinkActions.liveStatus)}
                        variant="secondary"
                        onPress={() => { void paymentLinkActions.checkNow(); }}
                        loading={paymentLinkActions.checking}
                        disabled={paymentLinkActions.checking || paymentLinkActions.liveStatus === 'paid'}
                        fullWidth
                      />
                      {['failed', 'cancelled', 'expired'].includes(paymentLinkActions.liveStatus ?? '') ? (
                        <AppButton
                          label="Refresh payment link"
                          variant="secondary"
                          onPress={() => { void paymentLinkActions.createForDispatchedBooking(); }}
                          loading={paymentLinkActions.busy}
                          disabled={paymentLinkActions.busy}
                          fullWidth
                        />
                      ) : null}
                    </>
                  ) : (
                    <>
                      <Text style={styles.paymentLinkHint}>
                        Create a Stripe link for the outstanding balance and send it to the customer.
                      </Text>
                      <AppButton
                        label="Create payment link"
                        variant="primary"
                        onPress={() => { void paymentLinkActions.createForDispatchedBooking(); }}
                        loading={paymentLinkActions.busy}
                        disabled={paymentLinkActions.busy}
                        fullWidth
                      />
                    </>
                  )}
                  {paymentLinkActions.error ? (
                    <StatusBanner kind="err" message={paymentLinkActions.error} />
                  ) : null}
                </SectionCard>
                </>}
              </View>
            ) : null}
          </ActiveWorkflowPanel>
          </StageContainer>

          <View style={styles.bottomSpacer} />
        </ScrollView>

        <View style={[styles.bottomBar, { paddingBottom: bottomBarPaddingBottom }]}>
          <Pressable
            onPress={editingStage ? () => setEditingStage(null) : () => setMoreOpen(true)}
            disabled={activeStage === 'PAYMENT' && (dispatch.busy || paymentLinkActions.busy)}
            accessibilityState={{ disabled: activeStage === 'PAYMENT' && (dispatch.busy || paymentLinkActions.busy) }}
            accessibilityRole="button"
            accessibilityLabel={editingStage ? 'Back' : 'Open quick actions'}
            style={({ pressed }) => [styles.bottomUtilityButton, pressed && styles.contactButtonPressed]}
          >
            <AppIcon name="bolt" size={26} color={colors.text} />
          </Pressable>
          <View style={styles.primaryWrap}>
            <PremiumBottomAction
              label={primaryLabel}
              icon={isManualLocationEditing || activeStage === 'PAYMENT' ? 'check' : 'paper-plane'}
              multilineLabel={isManualLocationEditing || activeStage === 'PAYMENT'}
              helper={isManualLocationEditing ? 'Confirm this address and continue to the next step' : activeStage === 'PAYMENT' ? paymentCanContinue ? 'Your booking is saved. Continue when you are ready.' : paymentHasStripeChoice || dispatch.canRetryPaymentLink ? 'Create the link here, then copy it for the customer' : 'Review your payment selection and continue' : activeStage === 'LOCATION' ? 'Customer will receive the location link for confirmation' : 'Continue the assisted workflow'}
              onPress={() => {
                void handlePrimaryAction();
              }}
              loading={activeStage === 'PAYMENT' ? dispatch.busy || paymentLinkActions.busy : !isManualLocationEditing && ((editingStage === 'LOCATION' && Boolean(locationShare.busy)) || (!editingStage && (price.loading || quoteActions.busy === 'save' || quoteActions.busy === 'confirm' || dispatch.busy)))}
              disabled={primaryDisabled}
            />
            {primaryDisabledReason ? (
              <View style={styles.primaryReasonRow} accessibilityLiveRegion="polite">
                <AppIcon name="info-circle" size={13} color={colors.warning} />
                <Text style={styles.primaryReason}>{primaryDisabledReason}</Text>
              </View>
            ) : null}
          </View>
        </View>
      </KeyboardAvoidingView>

      <View
        pointerEvents="none"
        testID="incoming-call-notification-layer"
        style={[styles.incomingCallNotificationLayer, { top: insets.top + 64, left: insets.left + 16, right: insets.right + 16 }]}
      >
        {incomingCallPopup && activeIncomingCaller?.callId === incomingCallPopup.callId ? (
          <HeaderIncomingCallPopup
            key={`${incomingCallerScope}:${incomingCallPopup.callId}:call`}
            call={incomingCallPopup}
            history={incomingCallerHistory}
            visible={incomingCallNoticesVisible}
            onDismiss={handleDismissIncomingCallPopup}
          />
        ) : null}
        {activeIncomingCaller && callerHistoryPopupKey !== dismissedCallerHistoryPopupKey
          && ['found', 'not_found', 'unavailable'].includes(incomingCallerHistory.status) ? (
          <HeaderIncomingCallPopup
            key={`${callerHistoryPopupKey}:history`}
            variant="history"
            call={activeIncomingCaller}
            history={incomingCallerHistory}
            visible={incomingCallNoticesVisible}
            onDismiss={handleDismissCallerHistoryPopup}
          />
        ) : null}
      </View>

      <MoreSheet visible={moreOpen} actions={sheetActions} iconFor={iconForSheetAction}
        onClose={() => { setMoreOpen(false); setMoreDismissing(Platform.OS === 'ios'); }}
        onDismiss={() => setMoreDismissing(false)} />
      <DispatchReviewSheet
        visible={reviewOpen}
        draft={draft}
        activeQuote={activeQuote}
        selectedPaymentOption={selectedPaymentOption}
        effectiveTotal={effectiveTotal}
        quoteConfirmed={quoteConfirmed}
        dispatchBusy={dispatch.busy}
        dispatchError={dispatch.error}
        onClose={() => setReviewOpen(false)}
        onEditPayment={() => { setReviewOpen(false); setEditingStage('PAYMENT'); }}
        onSend={handleSendToDriver}
      />
      <TodayBookingsModal visible={historyOpen} items={todayBookings.items} onClose={() => setHistoryOpen(false)} />
      <RecentCustomersModal
        visible={recentOpen}
        items={recentCustomers.items}
        draftHasContent={draftHasContent}
        onClose={() => setRecentOpen(false)}
        onUseCustomer={handleUseRecent}
      />
      <AdminQuotesModal visible={quotesOpen} onClose={() => setQuotesOpen(false)} onUseQuote={handleUseQuote} />
      <AdminBookingsModal
        visible={bookingsOpen}
        onClose={closeBookingsInApp}
        initialRefNumber={bookingInitialRef}
        initialSourceApp={bookingInitialSource}
      />
      <ProjectSourcesModal
        visible={projectSourcesOpen}
        onClose={() => setProjectSourcesOpen(false)}
        onOpenBookings={(sourceApp) => {
          setProjectSourcesOpen(false);
          openBookingsInApp(null, sourceApp);
        }}
        onOpenActiveJobs={(sourceApp) => {
          setProjectSourcesOpen(false);
          openActiveJobsInApp(sourceApp);
        }}
        onOpenStock={() => {
          setProjectSourcesOpen(false);
          setStockOpen(true);
        }}
        onOpenGarage={() => {
          setProjectSourcesOpen(false);
          setGarageOpen(true);
        }}
      />
      <DeferredUrgentBookingPopup
        visible={urgentPopupOpen && !operatorModalActive}
        booking={latestNewBooking}
        onOpenBookings={handleUrgentOpenBookings}
        onDismiss={handleUrgentDismiss}
      />
      {/* One pop-up at a time: a customer waiting for their price comes first. */}
      <DriverJourneysModal journeys={{ ...driverJourneys, visible: driverJourneys.visible && !urgentPopupOpen && !operatorModalActive && !priceConfirmations.visible }} />
      <PriceConfirmModal prices={{ ...priceConfirmations, visible: priceConfirmations.visible && !urgentPopupOpen && !operatorModalActive }} />
      <AdminVisitorsModal visible={visitorsOpen} onClose={() => setVisitorsOpen(false)} />
      <AdminCustomersModal visible={customersOpen} projectId={activeProjectId}
        onCustomerUpdated={() => setCustomerManagementRevision((value) => value + 1)}
        onClose={() => { setCustomersScope(null); setCustomersDismissing(Platform.OS === 'ios'); }}
        onDismiss={() => setCustomersDismissing(false)} />
      <AdminInvoicesModal visible={invoicesOpen} onClose={() => setInvoicesOpen(false)} />
      <AdminTrafficModal visible={trafficOpen} onClose={() => setTrafficOpen(false)} />
      <SlipVaultModal visible={slipVaultOpen} onClose={() => setSlipVaultOpen(false)} />
      <AdminCallbacksModal visible={callbacksOpen}
        onClose={() => { setCallbacksOpen(false); setCallbacksDismissing(Platform.OS === 'ios'); }}
        onDismiss={() => setCallbacksDismissing(false)} />
      <BonlineCallManagementModal visible={bonlineCallsOpen && bonlineProjectEnabled}
        onClose={() => { setBonlineCallsOpen(false); setBonlineCallsDismissing(Platform.OS === 'ios'); }}
        onDismiss={() => setBonlineCallsDismissing(false)}
        attributionContext={{ phone: draft.customer.phone,
          quoteId: draft.savedQuoteId || undefined,
          bookingId: draft.dispatchedBookingId || draft.paymentLink?.bookingId || undefined }} />
      <PhoneLineModal visible={phoneLineOpen} initialFilter={phoneLineFilter} onClose={() => setPhoneLineOpen(false)} />
      <WhatsAppModal visible={whatsAppOpen} initialContact={whatsAppContact?.contact ?? null} openRequest={whatsAppContact?.tap ?? 0}
        onClose={() => { setWhatsAppOpen(false); setWhatsAppContact(null); }} />
      <MoreCardModal visible={quickEntryOpen} area="job" title="Quick entry" subtitle="Type the booking details, then get the engine price and ETA."
        onClose={() => setQuickEntryOpen(false)} testID="quick-entry-screen">
        <QuickEntryComposer
          key={`quick-entry:${callAssistKey}`}
          draft={draft}
          bindings={quickEntryBindings}
          lockedReason={!api.hasAdminToken ? 'Log in to use Quick entry.' : getQuickEntryBlockedReason(draft)}
          busyReason={quickEntryBusyReason}
          // Quick entry saves no quote, so the hook's last stage ('Saving quote') is never shown here.
          priceStageLabel={price.loading && price.stageIdx >= 0 ? price.stageLabels[Math.min(price.stageIdx, 1)] : null}
          initialText={quickEntrySeed?.key === callAssistKey ? quickEntrySeed.text : undefined}
          onNewDraft={(text) => { void handleQuickEntryNewDraft(text); }}
        />
      </MoreCardModal>
      <MoreCardModal visible={workspaceOpen} area="people" title="Workspace" subtitle={workspaceLabel}
        onClose={() => { setWorkspaceOpen(false); setWorkspaceDismissing(Platform.OS === 'ios'); }}
        onDismiss={() => {
          setWorkspaceDismissing(false);
          const next = afterWorkspaceClose.current;
          afterWorkspaceClose.current = null;
          next?.();
        }}
        testID="workspace-screen">
        {/* Prefixed: the schedule card on the home screen has a key of the same shape. */}
        <CustomerAudienceCard key={`customers:${customersScopeKey}:${customerManagementRevision}`} enabled={api.hasAdminToken} projectId={activeProjectId}
          workspaceLabel={workspaceLabel} workspaceScoped={Boolean(workspaceSourceApp)}
          onManageCustomers={openCustomersFromWorkspace} />
      </MoreCardModal>
      <DailyCallersModal visible={dailyCallersOpen}
        onClose={() => { setDailyCallersOpen(false); setDailyCallersDismissing(Platform.OS === 'ios'); }}
        onDismiss={() => {
          setDailyCallersDismissing(false);
          const next = afterCallersRef.current;
          afterCallersRef.current = null;
          if (next?.kind === 'booking') openBookingsInApp(next.refNumber, null);
          if (next?.kind === 'new') void handleStartBookingForCaller(next.phone);
        }}
        onOpenBooking={(refNumber) => {
          setDailyCallersOpen(false);
          if (Platform.OS === 'ios') {
            afterCallersRef.current = { kind: 'booking', refNumber };
            setDailyCallersDismissing(true);
          } else {
            openBookingsInApp(refNumber, null);
          }
        }}
        onStartBooking={(phone) => {
          setDailyCallersOpen(false);
          if (Platform.OS === 'ios') {
            afterCallersRef.current = { kind: 'new', phone };
            setDailyCallersDismissing(true);
          } else {
            void handleStartBookingForCaller(phone);
          }
        }} />
      <AdminRevenueModal visible={revenueOpen} onClose={() => setRevenueOpen(false)} />
      <AdminContactsModal visible={contactsOpen} onClose={() => setContactsOpen(false)} />
      <AdminDemandModal visible={demandOpen} onClose={() => setDemandOpen(false)} />
      {devicesOpen ? <AdminDevicesModal
        visible={devicesOpen}
        onClose={() => setDevicesOpen(false)}
        onCurrentDeviceRemoved={async () => {
          setDevicesOpen(false);
          const revision = getAdminSessionRevision();
          const adminToken = getAdminToken();
          const baseUrl = api.baseUrl;
          void clearTopicSubscriptionFlag(() => getAdminSessionRevision() === revision
            && getAdminToken() === adminToken && api.baseUrl === baseUrl).catch(() => undefined);
          await onLogout?.();
        }}
      /> : null}
      <RetainedAdminAccountModal
        visible={accountOpen}
        onClose={handleCloseProfile}
        onDismiss={() => modalPresentation.didDismiss('account')}
        onLogout={handleLogout}
        onNotificationsChanged={() => setArmingCycle((value) => value + 1)}
      />
      <DeferredGarageModal visible={garageOpen} onClose={() => setGarageOpen(false)} />
      <DeferredAdminStockModal visible={stockOpen} onClose={() => setStockOpen(false)} />
      <DeferredVirtualLandlineModal
        visible={virtualLandlineOpen}
        onClose={() => setVirtualLandlineOpen(false)}
        onCreateDraft={handleCreateVirtualLandlineDraft}
      />
      <AddAdminModal visible={addAdminOpen} onClose={() => setAddAdminOpen(false)} />
      <DeferredActiveJobsModal
        visible={activeJobsOpen}
        onClose={closeActiveJobsInApp}
        initialSourceApp={activeJobsInitialSource}
      />
      <DeferredRoutesModal visible={routesOpen} onClose={() => setRoutesOpen(false)} />
      <DeferredTrackingModal visible={driverTrackingOpen} onClose={() => setDriverTrackingOpen(false)} />
      <DeferredChatHubModal visible={chatHubOpen}
        initialConversationId={chatNotificationTarget?.apiRevision === getApiContextRevision() && chatNotificationTarget.sessionRevision === getAdminSessionRevision() ? chatNotificationTarget.conversationId : null}
        initialConversationChannel={chatNotificationTarget?.channel}
        initialConversationNonce={chatNotificationTarget?.tap}
        onOpenBooking={handleOpenBookingFromChat}
        onClose={handleCloseChatHub} onDismiss={handleChatHubDismissed} />
      <MessageSenderModal
        visible={messageSenderOpen}
        draft={draft}
        effectiveTotal={effectiveTotal}
        trackingUrl={bookingTracking.data?.customerUrl ?? null}
        driverName={currentActiveJob?.driver.name ?? null}
        etaMinutes={currentActiveJob?.etaMinutes ?? draft.quote?.serviceOrigin?.etaMinutes ?? null}
        delayMinutes={currentActiveJob?.driverSituation.delayMinutes ?? null}
        locationBusy={locationShare.busy}
        canCreateLocationLink={api.hasAdminToken}
        onClose={() => setMessageSenderOpen(false)}
        onRequestLocation={locationShare.requestLink}
        onSaveCustomerContact={({ phone, email }) => {
          update({
            customer: {
              ...draft.customer,
              phone,
              email,
            },
          });
          setPhoneInput(phone);
        }}
        onNotice={flashNotice}
      />
      <DeferredActiveJobMapModal
        visible={trackingMapOpen}
        job={trackingJob}
        onClose={() => setTrackingMapOpen(false)}
      />
      <DeferredDriverChatModal
        visible={driverChatOpen}
        bookingId={draft.dispatchedBookingId}
        bookingRef={draft.dispatchedRefNumber}
        onClose={handleCloseDriverChat}
        onDismiss={() => modalPresentation.didDismiss('driver-chat')}
      />
      <Modal
        visible={notifSetupOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setNotifSetupOpen(false)}
        accessibilityViewIsModal
      >
        <View style={styles.notifSetupOverlay}>
          <View style={styles.notifSetupSheet}>
            <NotificationReliabilityCard onSetupChanged={() => setArmingCycle((value) => value + 1)} />
            <Pressable
              onPress={() => setNotifSetupOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Close notification setup"
              style={({ pressed }) => [styles.notifSetupClose, pressed && styles.notifSetupClosePressed]}
            >
              <Text style={styles.notifSetupCloseLabel}>Close</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <EditQuotePriceModal
        visible={editPriceOpen}
        currentPriceGbp={effectiveTotal}
        engineBaseTotal={backendBaseTotal}
        quickBookingId={draft.quickBookingId}
        onClose={() => setEditPriceOpen(false)}
        onSaved={(newPrice, quote) =>
          update({
            manualPriceGbp: newPrice,
            ...(quote ? { quote, priceNeedsRefresh: false } : {}),
          })
        }
      />
    </SafeAreaView>
  );
}

interface RenderActiveStageArgs {
  activeStage: AssistedChatStage;
  locationSendOpen: boolean;
  setLocationSendOpen: (open: boolean) => void;
  draft: AssistedChatDraft;
  update: (patch: Partial<AssistedChatDraft>) => void;
  phoneInput: string;
  setPhoneInput: (value: string) => void;
  handlePhoneChange: (value: string) => void;
  handlePhoneBlur: () => void;
  handlePhoneFocus: () => void;
  handleEmailBlur: () => void;
  handleEmailFocus: () => void;
  contactFocus: 'phone' | 'email' | null;
  noteInput: string;
  setNoteInput: (value: string) => void;
  locationShare: ReturnType<typeof useAssistedChatLocationShare>;
  price: ReturnType<typeof useAssistedChatPrice>;
  lockingNutCharge: number;
  effectiveTotal: number;
  duplicateMatch: ReturnType<typeof useDuplicateBookingWarning>;
  duplicateAck: boolean;
  setDuplicateAck: (value: boolean) => void;
  setHistoryOpen: (value: boolean) => void;
  quoteActions: ReturnType<typeof useAssistedChatQuoteActions>;
  activeQuote: AdminQuote | null;
  savedQuoteRef: string | null;
  quoteConfirmed: boolean;
  quoteExpiryStatus: string | null;
  dispatch: ReturnType<typeof useAssistedChatDispatch>;
  handleCopyCustomerDetails: () => void | Promise<void>;
  handleCopyReferenceNumber: () => void | Promise<void>;
  handleCreatePaymentLink: () => Promise<void>;
  handleCopyPaymentLink: () => Promise<void>;
  paymentCreationBlockedReason: string | null;
  originalCalculatedPriceGbp: number;
  setEditPriceOpen: (value: boolean) => void;
  breakdownVisible: boolean;
  setBreakdownVisible: (value: boolean) => void;
  openPaymentStage: () => void;
  paymentLinkActions: ReturnType<typeof useAdminPaymentLink>;
  returningCustomerCard: ReactNode;
  handleMarkPaid: (kind: 'full' | 'deposit') => Promise<void>;
  manualPaymentBusy: 'full' | 'deposit' | null;
  handleCopyPaymentDetails: () => Promise<void>;
  /** Set after a Quick entry run in this draft: required fields still missing (yellow). */
  quickEntryMissing?: ReadonlySet<DraftMissingField> | null;
}

function ActiveStageContent(args: RenderActiveStageArgs) {
  const {
    activeStage,
    locationSendOpen,
    setLocationSendOpen,
    draft,
    update,
    phoneInput,
    handlePhoneChange,
    handlePhoneBlur,
    handlePhoneFocus,
    handleEmailBlur,
    handleEmailFocus,
    contactFocus,
    noteInput,
    setNoteInput,
    locationShare,
    price,
    lockingNutCharge,
    effectiveTotal,
    duplicateMatch,
    duplicateAck,
    setDuplicateAck,
    setHistoryOpen,
    quoteActions,
    activeQuote,
    savedQuoteRef,
    quoteConfirmed,
    quoteExpiryStatus,
    dispatch,
    handleCopyCustomerDetails,
    handleCopyReferenceNumber,
    handleCreatePaymentLink,
    handleCopyPaymentLink,
    paymentCreationBlockedReason,
    originalCalculatedPriceGbp,
    setEditPriceOpen,
    breakdownVisible,
    setBreakdownVisible,
    openPaymentStage,
    paymentLinkActions,
    returningCustomerCard,
    handleMarkPaid,
    manualPaymentBusy,
    handleCopyPaymentDetails,
    quickEntryMissing = null,
  } = args;
  const lockedQuoteReason = dispatch.busy ? 'The booking is being saved. Please wait.'
    : draft.dispatchedBookingId || draft.dispatchedRefNumber || draft.paymentLink ? 'This booking is saved. Manage price changes from Bookings.'
    : activeQuote?.quoteStatus === 'PAID' ? 'Payment is confirmed. The paid quote is locked.' : null;

  if (draft.bookingTimingNeedsReview) {
    return (
      <SectionCard title="Booking needs review">
        <StatusBanner kind="err" message="The saved appointment could not be verified against the time you selected. Review it in Bookings before taking payment or assigning a driver." />
        {draft.dispatchedRefNumber ? <DetailRow label="Reference" value={draft.dispatchedRefNumber} /> : null}
      </SectionCard>
    );
  }

  if (activeStage === 'CUSTOMER') {
    const emailSuggestions = getEmailDomainSuggestions(draft.customer.email);

    return (
      <View style={styles.stepStack}>
        <Pressable onLongPress={handleCopyCustomerDetails} delayLongPress={350}>
          <SectionCard title="Customer">
            <FieldLabel>Customer name (optional)</FieldLabel>
            <TextInput
              value={draft.customer.name}
              onChangeText={(name) => update({ customer: { ...draft.customer, name } })}
              placeholder="Name"
              placeholderTextColor={colors.subtle}
              accessibilityLabel="Customer name, optional"
              testID="customer-name-input"
              style={styles.input}
            />
            <View style={styles.fieldGap} />
            <FieldLabel>Customer phone (optional)</FieldLabel>
            <TextInput
              value={phoneInput}
              onChangeText={handlePhoneChange}
              onBlur={handlePhoneBlur}
              onFocus={handlePhoneFocus}
              placeholder="07... or 0141..."
              placeholderTextColor={colors.subtle}
              keyboardType="phone-pad"
              accessibilityLabel="Customer phone, optional"
              testID="customer-phone-input"
              style={styles.input}
            />
            {contactFocus !== 'phone' && isUnusableCustomerPhone(draft.customer.phone) ? (
              <Text style={styles.missingFieldText} testID="customer-phone-unusable" accessibilityRole="alert">
                This number looks incomplete, so it won’t be saved. Fix it or clear it.
              </Text>
            ) : null}
            <View style={styles.fieldGap} />
            <FieldLabel>
              {draft.customerEmailMode === 'send_customer_confirmation'
                ? 'Customer email *'
                : 'Customer email (optional)'}
            </FieldLabel>
            <TextInput
              value={draft.customer.email}
              onChangeText={(email) => update({ customer: { ...draft.customer, email } })}
              onBlur={handleEmailBlur}
              onFocus={handleEmailFocus}
              placeholder="you@example.com"
              placeholderTextColor={colors.subtle}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.input}
            />
            {contactFocus !== 'email' && isUnusableCustomerEmail(draft.customer.email) ? (
              <Text style={styles.missingFieldText} testID="customer-email-unusable" accessibilityRole="alert">
                {draft.customerEmailMode === 'send_customer_confirmation'
                  ? 'This email looks incomplete. Fix it to send the confirmation.'
                  : 'This email looks incomplete, so it won’t be saved. Fix it or clear it.'}
              </Text>
            ) : null}
            {emailSuggestions.length > 0 ? (
              <View style={styles.emailSuggestionRow}>
                {emailSuggestions.map((email) => (
                  <Pressable
                    key={email}
                    onPress={() => update({ customer: { ...draft.customer, email } })}
                    style={({ pressed }) => [
                      styles.emailSuggestionChip,
                      pressed && styles.emailSuggestionChipPressed,
                    ]}
                  >
                    <Text style={styles.emailSuggestionText} numberOfLines={1}>
                      {email}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            <View style={styles.fieldGap} />
            {/* زر تبديل وضع البريد الإلكتروني */}
            <View style={styles.emailModeRow}>
              {(['walk_in_customer', 'send_customer_confirmation'] as const).map((mode) => (
                <Pressable
                  key={mode}
                  onPress={() => update({ customerEmailMode: mode })}
                  style={[
                    styles.emailModeBtn,
                    draft.customerEmailMode === mode && styles.emailModeBtnActive,
                  ]}
                >
                  <Text style={[
                    styles.emailModeBtnText,
                    draft.customerEmailMode === mode && styles.emailModeBtnTextActive,
                  ]}>
                    {mode === 'walk_in_customer' ? 'Walk-in — no email' : 'Send confirmation'}
                  </Text>
                </Pressable>
              ))}
            </View>
          </SectionCard>
        </Pressable>
        {returningCustomerCard}
      </View>
    );
  }

  if (activeStage === 'LOCATION') {
    return (
      <View>
        <DeferredLocationSection
          draft={draft}
          update={update}
          locationShare={locationShare}
          showInlineActions={false}
          missing={Boolean(quickEntryMissing?.has('location'))}
          onCustomerPhoneChange={handlePhoneChange}
          sendOptionsOpen={locationSendOpen}
          onSendOptionsOpenChange={setLocationSendOpen}
        />
        {/* A confirmed address can match history too; filling never replaces this location. */}
        {returningCustomerCard}
      </View>
    );
  }

  if (activeStage === 'TYRE') {
    return (
      <View style={styles.stepStack}>
        <TyreSelectionSection draft={draft} update={update} missing={Boolean(quickEntryMissing?.has('tyre'))} />
        {!isAssistedChatServiceOnly(draft.serviceType) ? (
          <View style={quickEntryMissing?.has('lockingNutCharge') ? styles.missingBlock : null} testID={quickEntryMissing?.has('lockingNutCharge') ? 'locking-nut-charge-missing' : undefined}>
            <LockingWheelNutSection draft={draft} update={update} />
            {quickEntryMissing?.has('lockingNutCharge') ? (
              <Text style={styles.missingFieldText} accessibilityRole="alert">Missing – enter the nut removal charge.</Text>
            ) : null}
          </View>
        ) : null}
        <SectionCard title="Driver note">
          <FieldLabel>Admin note</FieldLabel>
          <TextInput
            value={noteInput}
            onChangeText={setNoteInput}
            onBlur={() => update({ note: noteInput })}
            placeholder="Anything the driver should know"
            placeholderTextColor={colors.subtle}
            style={styles.note}
            multiline
            textAlignVertical="top"
          />
        </SectionCard>
      </View>
    );
  }

  if (activeStage === 'PRICE') {
    const hasLocation = draft.location.lat != null && draft.location.lng != null;
    const hasTyre = hasAssistedChatTyre(draft);
    const pricingDisabledReason = !hasLocation
      ? 'Price is locked until the customer location is confirmed.'
      : !hasTyre
      ? 'Enter a tyre size or choose a service-only job before getting the price.'
      : null;
    const status = computeCompactQuoteStatus({
      activeQuote,
      savedQuoteRef,
      quoteConfirmed,
      paymentLink: draft.paymentLink,
    });
    return (
      <View style={styles.stepStack}>
        {pricingDisabledReason ? (
          <View style={styles.inlineNoticeWrap}>
            <InlineNotice kind="info">{pricingDisabledReason}</InlineNotice>
          </View>
        ) : null}
        <DuplicateBookingWarning
          match={duplicateMatch}
          acknowledged={duplicateAck}
          onReview={() => setHistoryOpen(true)}
          onContinueAnyway={() => setDuplicateAck(true)}
        />
        <CompactQuoteCard
          lockedReason={lockedQuoteReason}
          displayedPriceGbp={effectiveTotal}
          isManualPrice={draft.manualPriceGbp != null}
          originalCalculatedPriceGbp={originalCalculatedPriceGbp}
          status={status}
          savedQuoteRef={savedQuoteRef}
          expiryText={quoteExpiryStatus}
          priceNeedsRefresh={draft.priceNeedsRefresh}
          priceLoading={price.loading}
          missingQuickBooking={!draft.quickBookingId || !draft.quote}
          saveBusy={quoteActions.busy === 'save'}
          payBusy={false}
          payLabel="Choose payment"
          showPayAction={quoteConfirmed}
          onEditPrice={() => setEditPriceOpen(true)}
          onSaveQuote={() => { void quoteActions.saveQuote(); }}
          onPay={openPaymentStage}
          onToggleBreakdown={() => setBreakdownVisible(!breakdownVisible)}
          breakdownVisible={breakdownVisible}
        />
        {breakdownVisible ? (
          <PriceSummary
            quote={draft.quote}
            lockingNutCharge={lockingNutCharge}
            loading={price.loading}
            stageIdx={price.stageIdx}
            stageLabels={price.stageLabels}
            error={price.error}
            onGetPrice={price.getPrice}
            onChoosePayment={(choice) => update({ paymentChoice: choice })}
            paymentChoice={draft.paymentChoice}
            paymentBusy={dispatch.busy}
            paymentError={dispatch.error}
            paymentLink={draft.paymentLink}
            dispatchedRefNumber={draft.dispatchedRefNumber}
            pricingBlocked={!hasLocation || !hasTyre}
            priceNeedsRefresh={draft.priceNeedsRefresh}
            manualPriceGbp={draft.manualPriceGbp}
            serviceType={draft.serviceType}
            showGetPriceAction={false}
            showPaymentOptions={false}
          />
        ) : null}
        {dispatch.error ? <StatusBanner kind="err" message={dispatch.error} /> : null}
        {draft.paymentLink ? (
          <PaymentLinkInline
            link={draft.paymentLink}
            isManualPrice={draft.manualPriceGbp != null}
            liveStatus={paymentLinkActions.liveStatus}
            checking={paymentLinkActions.checking}
            error={paymentLinkActions.error}
            autoCheckMessage={paymentLinkActions.autoCheckMessage}
            onCopy={handleCopyPaymentLink}
            onCheck={paymentLinkActions.checkNow}
            onRetry={paymentLinkActions.createForDispatchedBooking}
            retrying={paymentLinkActions.busy}
          />
        ) : null}
      </View>
    );
  }

  if (activeStage === 'QUOTE') {
    const status = computeCompactQuoteStatus({
      activeQuote,
      savedQuoteRef,
      quoteConfirmed,
      paymentLink: draft.paymentLink,
    });
    return (
      <View style={styles.stepStack}>
        <CompactQuoteCard
          lockedReason={lockedQuoteReason}
          displayedPriceGbp={effectiveTotal}
          isManualPrice={draft.manualPriceGbp != null}
          originalCalculatedPriceGbp={originalCalculatedPriceGbp}
          status={status}
          savedQuoteRef={savedQuoteRef}
          expiryText={quoteExpiryStatus}
          priceNeedsRefresh={draft.priceNeedsRefresh}
          priceLoading={price.loading}
          missingQuickBooking={!draft.quickBookingId || !draft.quote}
          saveBusy={quoteActions.busy === 'save'}
          payBusy={false}
          payLabel="Choose payment"
          showPayAction={quoteConfirmed}
          onEditPrice={() => setEditPriceOpen(true)}
          onSaveQuote={() => { void quoteActions.saveQuote(); }}
          onPay={openPaymentStage}
          onToggleBreakdown={() => setBreakdownVisible(!breakdownVisible)}
          breakdownVisible={breakdownVisible}
        />
        {breakdownVisible && draft.quote ? (
          <PriceSummary
            quote={draft.quote}
            lockingNutCharge={lockingNutCharge}
            loading={price.loading}
            stageIdx={price.stageIdx}
            stageLabels={price.stageLabels}
            error={price.error}
            onGetPrice={price.getPrice}
            onChoosePayment={(choice) => update({ paymentChoice: choice })}
            paymentChoice={draft.paymentChoice}
            paymentBusy={dispatch.busy}
            paymentError={dispatch.error}
            paymentLink={draft.paymentLink}
            dispatchedRefNumber={draft.dispatchedRefNumber}
            pricingBlocked={false}
            priceNeedsRefresh={draft.priceNeedsRefresh}
            manualPriceGbp={draft.manualPriceGbp}
            serviceType={draft.serviceType}
            showGetPriceAction={false}
            showPaymentOptions={false}
          />
        ) : null}
        {quoteActions.message ? <StatusBanner kind={quoteActions.message.kind} message={quoteActions.message.text} /> : null}
        {dispatch.error ? <StatusBanner kind="err" message={dispatch.error} /> : null}
        {draft.paymentLink ? (
          <PaymentLinkInline
            link={draft.paymentLink}
            isManualPrice={draft.manualPriceGbp != null}
            liveStatus={paymentLinkActions.liveStatus}
            checking={paymentLinkActions.checking}
            error={paymentLinkActions.error}
            autoCheckMessage={paymentLinkActions.autoCheckMessage}
            onCopy={handleCopyPaymentLink}
            onCheck={paymentLinkActions.checkNow}
            onRetry={paymentLinkActions.createForDispatchedBooking}
            retrying={paymentLinkActions.busy}
          />
        ) : null}
      </View>
    );
  }

  if (activeStage === 'CONFIRMATION') {
    const status = computeCompactQuoteStatus({
      activeQuote,
      savedQuoteRef,
      quoteConfirmed,
      paymentLink: draft.paymentLink,
    });
    return (
      <View style={styles.stepStack}>
        <CompactQuoteCard
          lockedReason={lockedQuoteReason}
          displayedPriceGbp={effectiveTotal}
          isManualPrice={draft.manualPriceGbp != null}
          originalCalculatedPriceGbp={originalCalculatedPriceGbp}
          status={status}
          savedQuoteRef={savedQuoteRef}
          expiryText={quoteExpiryStatus}
          priceNeedsRefresh={draft.priceNeedsRefresh}
          priceLoading={price.loading}
          missingQuickBooking={!draft.quickBookingId || !draft.quote}
          saveBusy={quoteActions.busy === 'save'}
          payBusy={false}
          payLabel="Choose payment"
          showPayAction={quoteConfirmed}
          onEditPrice={() => setEditPriceOpen(true)}
          onSaveQuote={() => { void quoteActions.saveQuote(); }}
          onPay={openPaymentStage}
          onToggleBreakdown={() => setBreakdownVisible(!breakdownVisible)}
          breakdownVisible={breakdownVisible}
        />
        {breakdownVisible && draft.quote ? (
          <PriceSummary
            quote={draft.quote}
            lockingNutCharge={lockingNutCharge}
            loading={price.loading}
            stageIdx={price.stageIdx}
            stageLabels={price.stageLabels}
            error={price.error}
            onGetPrice={price.getPrice}
            onChoosePayment={(choice) => update({ paymentChoice: choice })}
            paymentChoice={draft.paymentChoice}
            paymentBusy={dispatch.busy}
            paymentError={dispatch.error}
            paymentLink={draft.paymentLink}
            dispatchedRefNumber={draft.dispatchedRefNumber}
            pricingBlocked={false}
            priceNeedsRefresh={draft.priceNeedsRefresh}
            manualPriceGbp={draft.manualPriceGbp}
            serviceType={draft.serviceType}
            showGetPriceAction={false}
            showPaymentOptions={false}
          />
        ) : null}
        {quoteActions.message ? <StatusBanner kind={quoteActions.message.kind} message={quoteActions.message.text} /> : null}
        {dispatch.error ? <StatusBanner kind="err" message={dispatch.error} /> : null}
        {draft.paymentLink ? (
          <PaymentLinkInline
            link={draft.paymentLink}
            isManualPrice={draft.manualPriceGbp != null}
            liveStatus={paymentLinkActions.liveStatus}
            checking={paymentLinkActions.checking}
            error={paymentLinkActions.error}
            autoCheckMessage={paymentLinkActions.autoCheckMessage}
            onCopy={handleCopyPaymentLink}
            onCheck={paymentLinkActions.checkNow}
            onRetry={paymentLinkActions.createForDispatchedBooking}
            retrying={paymentLinkActions.busy}
          />
        ) : null}
      </View>
    );
  }

  if (activeStage === 'PAYMENT') {
    const status = computeCompactQuoteStatus({
      activeQuote,
      savedQuoteRef,
      quoteConfirmed,
      paymentLink: draft.paymentLink,
    });
    return (
      <View style={styles.stepStack}>
        {draft.paymentLink ? (
          <PaymentLinkInline
            link={draft.paymentLink}
            isManualPrice={draft.manualPriceGbp != null}
            liveStatus={paymentLinkActions.liveStatus}
            checking={paymentLinkActions.checking}
            error={paymentLinkActions.error}
            autoCheckMessage={paymentLinkActions.autoCheckMessage}
            onCopy={handleCopyPaymentLink}
            onCheck={paymentLinkActions.checkNow}
            onRetry={paymentLinkActions.createForDispatchedBooking}
            retrying={paymentLinkActions.busy}
          />
        ) : null}
        <CompactQuoteCard
          lockedReason={lockedQuoteReason}
          displayedPriceGbp={effectiveTotal}
          isManualPrice={draft.manualPriceGbp != null}
          originalCalculatedPriceGbp={originalCalculatedPriceGbp}
          status={status}
          savedQuoteRef={savedQuoteRef}
          expiryText={quoteExpiryStatus}
          priceNeedsRefresh={draft.priceNeedsRefresh}
          priceLoading={price.loading}
          missingQuickBooking={!draft.quickBookingId || !draft.quote}
          saveBusy={quoteActions.busy === 'save'}
          payBusy={false}
          showPayAction={false}
          onEditPrice={() => setEditPriceOpen(true)}
          onSaveQuote={() => { void quoteActions.saveQuote(); }}
          onPay={() => {}}
          onToggleBreakdown={() => setBreakdownVisible(!breakdownVisible)}
          breakdownVisible={breakdownVisible}
        />
        <PaymentDispatchPanel
          effectiveTotal={effectiveTotal}
          selectedChoice={draft.paymentChoice}
          busy={dispatch.busy}
          paymentLink={draft.paymentLink}
          dispatchedRefNumber={draft.dispatchedRefNumber}
          dispatchedBookingId={draft.dispatchedBookingId}
          paymentConfirmed={activeQuote?.quoteStatus === 'PAID' || paymentLinkActions.liveStatus === 'paid'}
          onChoose={(choice) => update({ paymentChoice: choice, externalPayment: null })}
          externalPayment={draft.externalPayment ?? null}
          manualPaymentRecorded={draft.manualPaymentRecorded ?? null}
          onToggleExternalPayment={(kind) => update({ externalPayment: kind })}
          onMarkPaid={(kind) => { void handleMarkPaid(kind); }}
          markPaidBusy={manualPaymentBusy}
          onCopyPaymentDetails={() => { void handleCopyPaymentDetails(); }}
          onCreatePaymentLink={handleCreatePaymentLink}
          canRetryPaymentLink={dispatch.canRetryPaymentLink}
          linkBusy={paymentLinkActions.busy}
          createBlockedReason={paymentCreationBlockedReason}
        />
        {breakdownVisible && draft.quote ? (
          <PriceSummary
            quote={draft.quote}
            lockingNutCharge={lockingNutCharge}
            loading={price.loading}
            stageIdx={price.stageIdx}
            stageLabels={price.stageLabels}
            error={price.error}
            onGetPrice={price.getPrice}
            onChoosePayment={(choice) => update({ paymentChoice: choice })}
            paymentChoice={draft.paymentChoice}
            paymentBusy={dispatch.busy}
            paymentError={dispatch.error}
            paymentLink={draft.paymentLink}
            dispatchedRefNumber={draft.dispatchedRefNumber}
            pricingBlocked={false}
            priceNeedsRefresh={draft.priceNeedsRefresh}
            manualPriceGbp={draft.manualPriceGbp}
            serviceType={draft.serviceType}
            showGetPriceAction={false}
            showPaymentOptions={false}
          />
        ) : null}
        {quoteActions.message ? <StatusBanner kind={quoteActions.message.kind} message={quoteActions.message.text} /> : null}
        {dispatch.error ? <StatusBanner kind="err" message={dispatch.error} /> : null}
      </View>
    );
  }

  if (activeStage === 'READY_TO_DISPATCH') {
    return (
      <SectionCard title={draft.bookingType === 'scheduled' ? 'Ready to book' : 'Ready to dispatch'}>
        <Text style={styles.bodyText}>{draft.bookingType === 'scheduled' ? 'Review the appointment before creating the scheduled booking.' : 'Review the job before sending it to the driver.'}</Text>
        <DetailRow label="Booking time" value={formatBookingSchedule(draft)} />
        <View style={styles.readySummary}>
          <DetailRow label="Payment" value={paymentChoiceLabel(draft.paymentChoice)} />
          <DetailRow label="Quote" value={savedQuoteRef ? `Quote ${savedQuoteRef}` : 'Saved quote unavailable'} />
          <DetailRow label="Total" value={formatGbp(effectiveTotal)} />
        </View>
        <AppButton label="Change payment method" variant="secondary" onPress={openPaymentStage}
          disabled={dispatch.busy || Boolean(draft.dispatchedBookingId || draft.paymentLink) || activeQuote?.quoteStatus === 'PAID'} fullWidth />
      </SectionCard>
    );
  }

  return (
    <SectionCard title={draft.bookingType === 'scheduled' ? 'Booking created' : 'Dispatched'}>
      <Text style={styles.bodyText}>Booking {draft.dispatchedRefNumber ?? 'created'} is ready.</Text>
      {draft.dispatchedRefNumber ? (
        <View style={styles.referenceActions}>
          <DetailRow label="Reference" value={draft.dispatchedRefNumber} />
          <AppButton
            label="Copy reference"
            variant="secondary"
            onPress={handleCopyReferenceNumber}
            fullWidth
          />
        </View>
      ) : null}
      {draft.paymentLink ? (
        <View style={styles.paymentLinkSummary}>
          <Text style={styles.paymentLinkTitle}>{draft.paymentLink.kind === 'deposit' ? 'Deposit payment link' : 'Full payment link'}</Text>
          <View style={styles.paymentAmountTile}>
            <Text style={styles.paymentAmountLabel}>Amount</Text>
            <Text style={styles.paymentAmountValue}>{formatPence(draft.paymentLink.amountPence)}</Text>
          </View>
          {draft.paymentLink.remainingBalancePence != null ? (
            <View style={styles.paymentAmountTile}>
              <Text style={styles.paymentAmountLabel}>Balance on arrival</Text>
              <Text style={styles.paymentAmountValue}>{formatPence(draft.paymentLink.remainingBalancePence)}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </SectionCard>
  );
}

function blockedReasonForStage(
  stage: AssistedChatStage,
  ctx: {
    hasCustomerDetails: boolean;
    hasLocation: boolean;
    hasTyre: boolean;
    hasPrice: boolean;
    hasSavedQuote: boolean;
    quoteConfirmed: boolean;
    hasPaymentChoice: boolean;
  },
): string | null {
  switch (stage) {
    case 'CUSTOMER':
    case 'LOCATION':
      return null;
    case 'TYRE':
      if (!ctx.hasLocation) return 'Confirm location before adding tyre details.';
      return null;
    case 'PRICE':
      if (!ctx.hasLocation) return 'Complete location before pricing.';
      if (!ctx.hasTyre) return 'Add tyre details or choose Unknown / inspection required before pricing.';
      return null;
    case 'QUOTE':
    case 'CONFIRMATION':
      if (!ctx.hasPrice) return 'Get a price before saving a quote.';
      return null;
    case 'PAYMENT':
      if (!ctx.hasSavedQuote) return 'Save a quote before choosing payment.';
      return null;
    case 'READY_TO_DISPATCH':
    case 'DISPATCHED':
      if (!ctx.quoteConfirmed) return 'Approve the quote before dispatch.';
      if (!ctx.hasPaymentChoice) return 'Choose a payment option before dispatch.';
      return null;
  }
}

function tonePalette(tone: PremiumTone): {
  border: string;
  surface: string;
  soft: string;
  fg: string;
  shadow: string;
} {
  switch (tone) {
    case 'blue':
      return { border: colors.infoBorder, surface: colors.infoBg, soft: colors.blueBg, fg: colors.blue, shadow: colors.shadowCool };
    case 'green':
      return { border: colors.successBorder, surface: colors.successBg, soft: colors.successBg, fg: colors.success, shadow: colors.success };
    case 'red':
      return { border: colors.dangerBorder, surface: colors.dangerBg, soft: colors.dangerBg, fg: colors.danger, shadow: colors.danger };
    case 'warn':
      return { border: colors.warningBorder, surface: colors.warningBg, soft: colors.warningBg, fg: colors.warning, shadow: colors.warning };
    case 'neutral':
      return { border: colors.borderStrong, surface: colors.glass, soft: colors.panelSoft, fg: colors.muted, shadow: colors.shadowCool };
    case 'orange':
    default:
      return { border: colors.glowBorder, surface: colors.accentMuted, soft: colors.accentSoft, fg: colors.accent, shadow: colors.shadowWarm };
  }
}

function IconBadge({
  name,
  tone = 'orange',
  size = 'md',
}: {
  name: AppIconName;
  tone?: PremiumTone;
  size?: 'sm' | 'md' | 'lg';
}) {
  const palette = tonePalette(tone);
  const iconSize = size === 'lg' ? 24 : size === 'sm' ? 15 : 20;
  return (
    <View
      style={[
        styles.iconBadge,
        size === 'sm' && styles.iconBadgeSm,
        size === 'lg' && styles.iconBadgeLg,
        { borderColor: palette.border, backgroundColor: palette.surface },
      ]}
    >
      <AppIcon name={name} size={iconSize} color={palette.fg} />
    </View>
  );
}

function PremiumAppHeader({
  customerName,
  customerPhone,
  phoneLine,
  onMore,
  onOpenChatHub,
  onOpenNotifications,
  onOpenProfile,
  onOpenBookings,
  bookingsLabel,
  liveVisitors,
  todayTakingsPence,
  onOpenTodaysCalls,
  notificationUnreadCount,
  notificationState,
}: {
  customerName: string;
  /** Empty when the booking has no number yet: nothing shows. */
  customerPhone: string;
  /** The phone line as a wheel where "New Customer" used to be (owner, 17 Dec 2026); absent off the Tyre Rescue service. */
  phoneLine?: {
    live: PhoneCallEvent | null;
    summary: PhoneLineSummary | null;
    lineNumber: string;
    onPress: () => void;
    onOpenMissed: () => void;
    onSendLink: () => void;
  };
  onMore: () => void;
  onOpenChatHub: () => void;
  onOpenNotifications: () => void;
  onOpenProfile: () => void;
  /** Absent while signed out. */
  onOpenBookings?: () => void;
  bookingsLabel: string;
  liveVisitors: LiveVisitorCountState;
  /** Money received today, in pence; null until the first answer. */
  todayTakingsPence: number | null;
  /** Opens today's callers, first to last (under the red figure). */
  onOpenTodaysCalls?: () => void;
  notificationUnreadCount: number;
  notificationState: HeaderNotificationVisualState;
  onCall?: () => void;
  onWhatsApp?: () => void;
  onClearDraft: () => void;
  clearDraftDisabled: boolean;
  onDownloadInvoice?: () => void;
  invoiceBusy: boolean;
}) {
  const showCustomerMeta = customerName.trim().toLowerCase() !== 'new customer';
  return (
    <View style={styles.header} testID="assisted-chat-header">
      <View style={styles.headerTopRow}>
        <View style={styles.headerIdentityRow}>
          <Pressable
            onPress={onMore}
            accessibilityRole="button"
            accessibilityLabel="Open menu"
            testID="assisted-chat-header-more-button"
            style={({ pressed }) => [styles.headerIconButton, pressed && styles.contactButtonPressed]}
          >
            <AppIcon name="bars" size={24} color={colors.text} />
          </Pressable>
          <View style={styles.headerTextBlock} testID="assisted-chat-header-info">
            <View style={styles.headerBrandRow}>
              <Pressable
                onPress={onOpenChatHub}
                accessibilityRole="button"
                accessibilityLabel="Open chat hub"
                // The 34px brand mark keeps its size; hitSlop gives it a 44px touch target.
                hitSlop={5}
                testID="assisted-chat-header-chat-hub-button"
                style={({ pressed }) => [styles.assistedChatMarkButton, pressed && styles.contactButtonPressed]}
              >
                <View style={styles.assistedChatMark}>
                  <AppIcon name="comments-o" size={18} color={colors.accent} />
                </View>
              </Pressable>
              <Text style={styles.headerTitle} numberOfLines={1} testID="assisted-chat-header-title">Assisted Chat</Text>
            </View>
            <HeaderLiveVisitorCounter state={liveVisitors} />
            {showCustomerMeta ? (
              <>
                <Text style={styles.headerCustomer} numberOfLines={1} ellipsizeMode="tail" testID="assisted-chat-header-customer">{customerName}</Text>
                {customerPhone ? (
                  <Text style={styles.headerPhone} numberOfLines={1} ellipsizeMode="tail" testID="assisted-chat-header-phone">{customerPhone}</Text>
                ) : null}
              </>
            ) : null}
          </View>
        </View>
        <View style={styles.headerUtilityRow}>
          <HeaderNotificationButton
            unreadCount={notificationUnreadCount}
            state={notificationState}
            onPress={onOpenNotifications}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="My account and settings"
            testID="assisted-chat-header-profile-button"
            onPress={onOpenProfile}
            style={({ pressed }) => [styles.headerIconButton, pressed && styles.contactButtonPressed]}
          >
            <IconBadge name="user-circle" tone="blue" size="sm" />
          </Pressable>
        </View>
      </View>
      {phoneLine ? (
        <PhoneLineHero
          live={phoneLine.live}
          summary={phoneLine.summary}
          lineNumber={phoneLine.lineNumber}
          onOpenLine={phoneLine.onPress}
          onOpenMissed={phoneLine.onOpenMissed}
          onOpenTodaysCalls={onOpenTodaysCalls}
          onSendLink={phoneLine.onSendLink}
        />
      ) : null}
      {/* Under the wheel (owner, 17 Dec 2026): today's money in red, and Bookings. */}
      {todayTakingsPence !== null || onOpenBookings || (!phoneLine && onOpenTodaysCalls) ? (
        <View style={styles.headerStatsRow}>
          <View style={styles.headerStatsTakings}>
            {todayTakingsPence !== null ? (
              <>
                <HeaderTodayTakings pence={todayTakingsPence} size="hero" />
                <Text style={styles.headerStatsLabel}>Taken today</Text>
              </>
            ) : null}
          </View>
          {!phoneLine && onOpenTodaysCalls ? (
            <Pressable
              onPress={onOpenTodaysCalls}
              accessibilityRole="button"
              accessibilityLabel="Today's calls"
              testID="assisted-chat-header-todays-calls"
              style={({ pressed }) => [styles.headerCallsButton, pressed && styles.contactButtonPressed]}
            >
              <AppIcon name="list-ol" size={13} color={colors.accent} />
              <Text style={styles.headerCallsText} numberOfLines={1}>Today&apos;s calls</Text>
            </Pressable>
          ) : null}
          {onOpenBookings ? <HeaderBookingsButton label={bookingsLabel} onPress={onOpenBookings} /> : null}
        </View>
      ) : null}
    </View>
  );
}

function HeaderNotificationButton({
  unreadCount,
  state,
  onPress,
}: {
  unreadCount: number;
  state: HeaderNotificationVisualState;
  onPress: () => void;
}) {
  const badgeLabel = formatHeaderNotificationBadge(unreadCount, state);
  const accessibilityLabel = getHeaderNotificationAccessibilityLabel(unreadCount, state);
  const isLoading = state === 'loading';
  const isOffline = state === 'offline';

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ busy: isLoading }}
      testID="assisted-chat-header-notifications-button"
      style={({ pressed }) => [
        styles.headerNotificationButton,
        isOffline && styles.headerNotificationButtonOffline,
        pressed && !isOffline && styles.headerNotificationButtonPressed,
      ]}
    >
      <View style={styles.notificationBellGlow} />
      {isLoading ? (
        <ActivityIndicator color={colors.accent} />
      ) : (
        <AppIcon name="bell-o" size={21} color={isOffline ? colors.disabledText : colors.text} />
      )}
      {badgeLabel ? (
        <View style={styles.notificationBadge} testID="assisted-chat-header-notification-badge">
          <Text style={styles.notificationBadgeText}>{badgeLabel}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function PrimaryActionDeck({
  canCall,
  canWhatsApp,
  clearDraftDisabled,
  invoiceAvailable,
  invoiceBusy,
  referenceAvailable,
  onCall,
  onWhatsApp,
  onCopyReference,
  onClearDraft,
  onDownloadInvoice,
}: {
  canCall: boolean;
  canWhatsApp: boolean;
  clearDraftDisabled: boolean;
  invoiceAvailable: boolean;
  invoiceBusy: boolean;
  referenceAvailable: boolean;
  onCall: () => void;
  onWhatsApp: () => void;
  onCopyReference: () => void;
  onClearDraft: () => void;
  onDownloadInvoice: () => void;
}) {
  return (
    <View style={styles.headerActionsRow} testID="assisted-chat-header-actions">
      <PrimaryActionCard
        icon="phone"
        tone="blue"
        disabled={!canCall}
        onPress={onCall}
        accessibilityLabel="Call customer"
        testID="assisted-chat-header-call-button"
        label="Call"
      />
      <PrimaryActionCard
        icon="whatsapp"
        tone="green"
        disabled={!canWhatsApp}
        onPress={onWhatsApp}
        accessibilityLabel="Send via WhatsApp"
        testID="assisted-chat-header-whatsapp-button"
        label="WhatsApp"
      />
      {invoiceAvailable ? (
        <PrimaryActionCard
          icon="file-pdf-o"
          tone="blue"
          loading={invoiceBusy}
          disabled={invoiceBusy}
          onPress={onDownloadInvoice}
          accessibilityLabel="Download invoice"
          testID="assisted-chat-header-invoice-button"
          label="Invoice"
        />
      ) : null}
      {referenceAvailable ? (
        <PrimaryActionCard
          icon="clipboard"
          tone="green"
          onPress={onCopyReference}
          accessibilityLabel="Copy booking reference"
          testID="assisted-chat-header-copy-reference-button"
          label="Copy ref"
        />
      ) : null}
      <PrimaryActionCard
        icon="trash"
        tone="red"
        disabled={clearDraftDisabled}
        onPress={onClearDraft}
        accessibilityLabel="Clear draft"
        testID="assisted-chat-header-clear-draft-button"
        label="Clear"
      />
    </View>
  );
}

function PrimaryActionCard({
  icon,
  label,
  tone,
  disabled,
  loading,
  onPress,
  accessibilityLabel,
  testID,
}: {
  icon: AppIconName;
  /** Short visible caption; icons alone were ambiguous. */
  label: string;
  tone: PremiumTone;
  disabled?: boolean;
  loading?: boolean;
  onPress: () => void;
  accessibilityLabel: string;
  testID: string;
}) {
  const isDisabled = Boolean(disabled || loading);
  const palette = tonePalette(tone);
  const { pressScaleStyle, pressIn, pressOut } = usePressScale(isDisabled, 0.975);
  const reducedMotion = useReducedMotion();
  const [glow] = useState(() => new Animated.Value(0));

  // One gentle highlight when an action becomes available, then rest. A
  // permanent loop on every card competed with the current task for
  // attention and kept animating in the background.
  useEffect(() => {
    if (isDisabled || reducedMotion) {
      glow.stopAnimation();
      glow.setValue(0);
      return;
    }
    glow.setValue(0);
    const sweep = Animated.timing(glow, {
      toValue: 1,
      duration: 900,
      useNativeDriver: Platform.OS !== 'web',
    });
    sweep.start();
    return () => sweep.stop();
  }, [glow, isDisabled, reducedMotion]);

  const ringStyle = {
    opacity: glow.interpolate({
      inputRange: [0, 0.5, 1],
      outputRange: [0.14, 0.36, 0.14],
    }),
    transform: [
      {
        scale: glow.interpolate({
          inputRange: [0, 1],
          outputRange: [0.94, 1],
        }),
      },
    ],
  };
  const iconLiftStyle = {
    transform: [
      {
        translateY: glow.interpolate({
          inputRange: [0, 0.5, 1],
          outputRange: [0, -1.5, 0],
        }),
      },
    ],
  };
  const shineStyle = {
    opacity: glow.interpolate({
      inputRange: [0, 0.24, 0.52, 1],
      outputRange: [0, 0.2, 0.5, 0],
    }),
    transform: [
      {
        translateX: glow.interpolate({
          inputRange: [0, 1],
          outputRange: [-30, 30],
        }),
      },
      { rotate: '-18deg' },
    ],
  };

  return (
    <Pressable
      onPress={isDisabled ? undefined : onPress}
      onPressIn={pressIn}
      onPressOut={pressOut}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: isDisabled, busy: Boolean(loading) }}
      testID={testID}
      style={({ pressed }) => [
        styles.actionCard,
        { borderColor: palette.border, backgroundColor: palette.surface },
        disabled && styles.actionCardDisabled,
        pressed && !isDisabled && styles.actionCardPressed,
      ]}
    >
      <Animated.View style={[styles.actionCardInner, pressScaleStyle]}>
        <View style={styles.actionGlyphFrame}>
          <Animated.View
            style={[
              styles.actionGlyphRing,
              {
                borderColor: palette.border,
                backgroundColor: palette.soft,
              },
              ringStyle,
            ]}
          />
          <Animated.View
            style={[
              styles.actionGlyph,
              {
                borderColor: palette.border,
                backgroundColor: palette.surface,
              },
              iconLiftStyle,
            ]}
          >
            <View style={[styles.actionGlyphCore, { backgroundColor: palette.soft }]}>
              <AppIcon name={icon} size={20} color={palette.fg} />
            </View>
            <Animated.View style={[styles.actionGlyphShine, shineStyle]} />
          </Animated.View>
          {loading ? <ActivityIndicator color={palette.fg} style={styles.actionCardLoader} /> : null}
        </View>
        <Text style={[styles.actionCardLabel, { color: disabled ? colors.disabledText : colors.text }]} numberOfLines={1}>
          {label}
        </Text>
      </Animated.View>
    </Pressable>
  );
}

function ActiveWorkflowPanel({
  icon,
  title,
  helper,
  tone,
  plain = false,
  children,
}: {
  icon: AppIconName;
  title: string;
  helper: string;
  tone: PremiumTone;
  plain?: boolean;
  children: ReactNode;
}) {
  const palette = tonePalette(tone);
  if (plain) {
    return <View style={styles.activePanelPlain}>{children}</View>;
  }
  return (
    <View style={[styles.activeStepBlock, { borderColor: palette.border }]}>
      <View style={styles.activePanelHeader}>
        <IconBadge name={icon} tone={tone} size="lg" />
        <View style={styles.activePanelCopy}>
          <Text style={styles.activePanelTitle} numberOfLines={1}>{title}</Text>
          <Text style={styles.activePanelHelper} numberOfLines={2}>{helper}</Text>
        </View>
      </View>
      <View style={styles.activePanelBody}>{children}</View>
    </View>
  );
}

function PremiumBottomAction({
  label,
  icon = 'paper-plane',
  multilineLabel = false,
  helper,
  loading,
  disabled,
  onPress,
}: {
  label: string;
  icon?: AppIconName;
  multilineLabel?: boolean;
  helper: string;
  loading: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { pressScaleStyle, pressIn, pressOut } = usePressScale(disabled || loading, 0.985);
  return (
    <Pressable
      onPress={disabled || loading ? undefined : onPress}
      onPressIn={pressIn}
      onPressOut={pressOut}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, busy: loading }}
      style={({ pressed }) => [
        styles.premiumCta,
        disabled && styles.premiumCtaDisabled,
        pressed && !disabled && !loading && styles.premiumCtaPressed,
      ]}
    >
      <Animated.View style={[styles.premiumCtaInner, pressScaleStyle]}>
        <View style={[styles.premiumCtaIcon, disabled && styles.premiumCtaIconDisabled]}>
          {loading ? <ActivityIndicator color={colors.text} /> : <AppIcon name={icon} size={22} color={disabled ? colors.disabledText : colors.text} />}
        </View>
        <View style={styles.premiumCtaCopy}>
          <Text style={[styles.premiumCtaLabel, disabled && styles.premiumCtaLabelDisabled]} numberOfLines={multilineLabel ? 2 : 1}>{label}</Text>
          <Text style={[styles.premiumCtaHelper, disabled && styles.premiumCtaHelperDisabled]} numberOfLines={1}>{helper}</Text>
        </View>
        <AppIcon name="chevron-right" size={20} color={disabled ? colors.disabledText : colors.accentText} />
      </Animated.View>
    </Pressable>
  );
}

function paymentLinkStatusColor(status: PaymentLinkLiveStatus | null): string {
  switch (status) {
    case 'paid':
      return colors.success;
    case 'failed':
    case 'cancelled':
    case 'refunded':
      return colors.danger;
    case 'expired':
    case 'partial':
    case 'checking':
      return colors.warning;
    case 'awaiting':
    default:
      return colors.warning;
  }
}

function paymentLinkStatusBadgeStyle(status: PaymentLinkLiveStatus | null): ViewStyle | null {
  switch (status) {
    case 'paid':
      return styles.paymentStatusBadgePaid;
    case 'failed':
    case 'cancelled':
    case 'refunded':
      return styles.paymentStatusBadgeFailed;
    case 'expired':
    case 'partial':
    case 'checking':
      return styles.paymentStatusBadgeChecking;
    case 'awaiting':
    default:
      return null;
  }
}

function PaymentLinkInline({
  link,
  isManualPrice = false,
  liveStatus,
  checking,
  error,
  autoCheckMessage,
  onCopy,
  onCheck,
  onRetry,
  retrying,
}: {
  link: StripePaymentLinkState;
  isManualPrice?: boolean;
  liveStatus: PaymentLinkLiveStatus | null;
  checking: boolean;
  error: string | null;
  autoCheckMessage: string | null;
  onCopy: () => Promise<void>;
  onCheck: () => Promise<PaymentLinkLiveStatus | null>;
  onRetry: () => Promise<StripePaymentLinkState | null>;
  retrying: boolean;
}) {
  const kindLabel = link.kind === 'deposit' ? 'Deposit payment link' : 'Full payment link';
  const statusLabel = getPaymentLinkStatusLabel(liveStatus);
  const checkLabel = checking ? 'Checking Stripe...' : getStripeCheckButtonLabel(liveStatus);
  const checkDisabled = checking || liveStatus === 'paid';
  return (
    <SectionCard title={kindLabel}>
      <View style={styles.paymentLinkHero}>
        <View style={styles.paymentLinkHeroIcon}>
          <AppIcon name="credit-card" size={22} color={colors.success} />
        </View>
        <View style={styles.paymentLinkHeroCopy}>
          <Text style={styles.paymentLinkHeroLabel}>
            {link.kind === 'deposit' ? 'Deposit amount' : 'Payment amount'}
          </Text>
          <Text style={styles.paymentLinkHeroAmount}>{formatPence(link.amountPence)}</Text>
        </View>
      </View>
      {link.remainingBalancePence != null ? (
        <View style={styles.paymentAmountTile}>
          <Text style={styles.paymentAmountLabel}>Balance on arrival</Text>
          <Text style={styles.paymentAmountValue}>{formatPence(link.remainingBalancePence)}</Text>
        </View>
      ) : null}
      {isManualPrice ? (
        <Text style={styles.paymentLinkMeta}>Manual price used for payment</Text>
      ) : null}
      <View style={[styles.paymentStatusBadge, paymentLinkStatusBadgeStyle(liveStatus)]}>
        <Text style={[styles.paymentLinkStatus, { color: paymentLinkStatusColor(liveStatus) }]}>
          {statusLabel}
        </Text>
      </View>
      {autoCheckMessage ? (
        <Text style={styles.paymentAutoCheckText}>{autoCheckMessage}</Text>
      ) : null}
      <View style={styles.paymentLinkActions}>
        <AppButton label="Copy payment link" variant="primary" onPress={() => { void onCopy(); }} fullWidth testID="copy-payment-link" />
        <AppButton
          label={checkLabel}
          variant="secondary"
          onPress={() => { void onCheck(); }}
          loading={checking}
          disabled={checkDisabled}
          fullWidth
        />
        {['failed', 'cancelled', 'expired'].includes(liveStatus ?? '') ? (
          <AppButton
            label="Refresh payment link"
            variant="secondary"
            onPress={() => { void onRetry(); }}
            loading={retrying}
            disabled={retrying}
            fullWidth
          />
        ) : null}
      </View>
      {error ? <StatusBanner kind="err" message={error} /> : null}
    </SectionCard>
  );
}

const SHEET_ACTION_ICONS: Record<string, AppIconName> = {
  'today-bookings': 'calendar-check-o',
  'recent-customers': 'users',
  'active-jobs': 'briefcase',
  'driver-tracking': 'map',
  'driver-journeys': 'truck',
  'chat-hub': 'comments-o',
  'message-sender': 'paper-plane',
  'saved-quotes': 'file-text-o',
  'copy-location-link': 'link',
  'location-whatsapp': 'whatsapp',
  'location-sms': 'mobile',
  'location-email': 'envelope-o',
  'open-maps': 'map-marker',
  'open-directions': 'location-arrow',
  'open-waze': 'road',
  'copy-route': 'copy',
  'copy-coords': 'crosshairs',
  'copy-quote-message': 'quote-left',
  'send-quote': 'send',
  'copy-customer-message': 'commenting-o',
  'send-customer-whatsapp': 'whatsapp',
  'copy-job-details': 'clipboard',
  'copy-payment-instructions': 'credit-card',
  'copy-payment-link': 'link',
  'open-payment-link': 'external-link',
  'whatsapp-payment-link': 'whatsapp',
  'project-sources': 'sitemap',
  'slipvault-app': 'file-text',
  'admin-bookings': 'list-alt',
  'admin-routes': 'road',
  'admin-traffic': 'bar-chart',
  'admin-revenue': 'gbp',
  'admin-demand': 'fire',
  'admin-callbacks': 'phone-square',
  'bonline-calls': 'volume-control-phone',
  'phone-line': 'phone-square',
  'whatsapp-inbox': 'whatsapp',
  'quick-entry': 'commenting-o',
  'workspace': 'building-o',
  'admin-contacts': 'address-book-o',
  'tax-payroll': 'calculator',
  'admin-devices': 'tablet',
  'virtual-landline': 'phone',
  'admin-visitors': 'line-chart',
  'admin-invoices': 'file-pdf-o',
  garage: 'wrench',
  'admin-stock': 'cubes',
  'add-admin': 'lock',
  'notification-setup': 'bell-o',
  'test-urgent-alert': 'exclamation-triangle',
  'clear-draft': 'trash',
  logout: 'sign-out',
};

function iconForSheetAction(action: { id: string; icon?: AppIconName }): AppIconName {
  return action.icon ?? SHEET_ACTION_ICONS[action.id] ?? 'circle-o';
}

function PaymentDispatchPanel({
  effectiveTotal,
  selectedChoice,
  busy,
  paymentLink,
  dispatchedRefNumber,
  dispatchedBookingId,
  paymentConfirmed = false,
  onChoose,
  externalPayment,
  manualPaymentRecorded,
  onToggleExternalPayment,
  onMarkPaid,
  markPaidBusy,
  onCopyPaymentDetails,
  onCreatePaymentLink,
  canRetryPaymentLink = false,
  linkBusy = false,
  createBlockedReason = null,
}: {
  effectiveTotal: number;
  selectedChoice: AssistedChatPaymentChoice | null;
  busy: boolean;
  paymentLink: StripePaymentLinkState | null;
  dispatchedRefNumber: string | null;
  dispatchedBookingId: string | null;
  paymentConfirmed?: boolean;
  onChoose: (choice: AssistedChatPaymentChoice) => void;
  externalPayment: 'full' | 'deposit' | null;
  manualPaymentRecorded: 'full' | 'deposit' | null;
  onToggleExternalPayment: (kind: 'full' | 'deposit' | null) => void;
  onMarkPaid: (kind: 'full' | 'deposit') => void;
  markPaidBusy: 'full' | 'deposit' | null;
  onCopyPaymentDetails: () => void;
  onCreatePaymentLink?: () => Promise<void>;
  canRetryPaymentLink?: boolean;
  linkBusy?: boolean;
  createBlockedReason?: string | null;
}) {
  const totalPence = Math.max(0, Math.round(effectiveTotal * 100));
  const deposit = getDepositSummary(totalPence);
  const finalized = Boolean(dispatchedRefNumber || dispatchedBookingId || paymentLink);
  const disabled = busy || linkBusy || finalized || paymentConfirmed;
  const doneMessage = paymentConfirmed
    ? 'Payment is already confirmed. Its recorded method is locked.'
    : finalized
    ? paymentLink
      ? `${paymentLink.kind === 'deposit' ? '20% deposit' : 'Full payment'} link ready${dispatchedRefNumber ? ` for ${dispatchedRefNumber}` : ''}.`
      : canRetryPaymentLink ? `Booking${dispatchedRefNumber ? ` ${dispatchedRefNumber}` : ''} is saved. Retry its payment link below.`
      : `Booking${dispatchedRefNumber ? ` ${dispatchedRefNumber}` : ''} already created. Review its payment details in Bookings.`
    : null;
  const options: Array<{ choice: AssistedChatPaymentChoice; label: string; detail: string }> = [
    { choice: 'full', label: 'Full payment link', detail: `Stripe link for ${formatPence(totalPence)}.` },
    {
      choice: 'deposit',
      label: 'Deposit 20%',
      detail: `${formatPence(deposit.depositAmountPence)} now. ${formatPence(deposit.remainingBalancePence)} balance on arrival.`,
    },
    { choice: 'cash', label: 'Cash on arrival', detail: `Driver collects ${formatPence(totalPence)} from the customer.` },
  ];

  return (
    <SectionCard title="Payment">
      {!finalized && !paymentConfirmed ? <Text style={styles.bodyText}>You can change your selection before confirming the booking.</Text> : null}
      <View style={styles.readySummary}>
        <DetailRow label="Quote total" value={formatPence(totalPence)} />
      </View>
      <View style={styles.paymentList}>
        {options.map((option) => {
          const selected = selectedChoice === option.choice;
          return (
            <Pressable
              key={option.choice}
              accessibilityRole="button"
              accessibilityLabel={option.label}
              accessibilityState={{ selected, disabled }}
              disabled={disabled}
              onPress={disabled ? undefined : () => onChoose(option.choice)}
              style={({ pressed }) => [
                styles.paymentOption,
                selected && styles.paymentOptionSelected,
                pressed && !disabled && styles.paymentOptionPressed,
                disabled && styles.paymentOptionDisabled,
              ]}
            >
              <View style={[styles.radioOuter, selected && styles.radioOuterSelected]}>
                {busy && selected ? (
                  <ActivityIndicator color={colors.success} size="small" />
                ) : selected ? (
                  <AppIcon name="check" size={13} color={colors.success} />
                ) : null}
              </View>
              <View style={styles.paymentCopy}>
                <Text style={[styles.paymentLabel, selected && styles.paymentLabelSelected]}>{option.label}</Text>
                <Text style={[styles.paymentDetail, selected && styles.paymentDetailSelected]}>{option.detail}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      {doneMessage ? <StatusBanner kind="ok" message={doneMessage} /> : null}
      {/* Before the booking exists: say it was already paid elsewhere, so no Stripe link is created. */}
      {!finalized && !paymentConfirmed && (selectedChoice === 'full' || selectedChoice === 'deposit') ? (
        <View style={styles.paidElsewhereRow}>
          <View style={styles.paidElsewhereCopy}>
            <Text style={styles.paymentLabel}>{selectedChoice === 'deposit' ? 'Deposit already paid' : 'Already paid in full'}</Text>
            <Text style={styles.paymentDetail}>Paid via another link or bank transfer. No Stripe link will be sent; it is recorded as paid when the booking is created.</Text>
          </View>
          <Switch
            value={externalPayment === selectedChoice}
            onValueChange={(on) => onToggleExternalPayment(on ? selectedChoice : null)}
            disabled={busy}
            accessibilityLabel={selectedChoice === 'deposit' ? 'Deposit already paid via another link' : 'Already paid in full via another link'}
            trackColor={{ true: colors.success, false: colors.border }}
          />
        </View>
      ) : null}
      {/* After the booking exists: record a payment made outside Stripe. */}
      {finalized && dispatchedRefNumber ? (
        manualPaymentRecorded === 'full' || paymentConfirmed ? (
          <StatusBanner kind="ok" message={manualPaymentRecorded === 'full' ? 'Marked as fully paid.' : 'Payment is confirmed.'} />
        ) : (
          <View style={styles.markPaidActions}>
            {manualPaymentRecorded === 'deposit' ? <StatusBanner kind="ok" message="Deposit marked as paid." /> : null}
            {selectedChoice === 'deposit' && manualPaymentRecorded !== 'deposit' ? (
              <AppButton
                label="Mark deposit paid (other link)"
                variant="secondary"
                onPress={() => onMarkPaid('deposit')}
                loading={markPaidBusy === 'deposit'}
                disabled={Boolean(markPaidBusy)}
                fullWidth
              />
            ) : null}
            <AppButton
              label={manualPaymentRecorded === 'deposit' || selectedChoice === 'deposit' ? 'Mark balance paid (other link)' : 'Mark paid (other link)'}
              variant="secondary"
              onPress={() => onMarkPaid('full')}
              loading={markPaidBusy === 'full'}
              disabled={Boolean(markPaidBusy)}
              fullWidth
            />
          </View>
        )
      ) : null}
      <AppButton
        label={paymentLink ? 'Copy payment link' : 'Copy payment details'}
        variant="secondary"
        onPress={onCopyPaymentDetails}
        fullWidth
      />
      {onCreatePaymentLink && !paymentLink && !paymentConfirmed && !externalPayment && !manualPaymentRecorded && (canRetryPaymentLink || (!finalized && (selectedChoice === 'full' || selectedChoice === 'deposit'))) ? (
        <View style={styles.stepStack}>
          <Text style={styles.bodyText}>{canRetryPaymentLink ? 'Use the saved booking to recover its payment link.' : 'Create the secure payment link now. You can copy it here before assigning a driver.'}</Text>
          <AppButton
            label={canRetryPaymentLink ? selectedChoice === 'deposit' ? 'Retry deposit payment link' : 'Retry payment link' : selectedChoice === 'deposit' ? 'Create deposit payment link' : 'Create payment link'}
            onPress={() => { void onCreatePaymentLink(); }}
            loading={busy || linkBusy}
            disabled={busy || linkBusy || Boolean(createBlockedReason)}
            fullWidth testID="create-payment-link"
          />
          {createBlockedReason ? <Text style={styles.bodyText} accessibilityRole="alert">{createBlockedReason}</Text> : null}
        </View>
      ) : null}
    </SectionCard>
  );
}

function DispatchReviewSheet({
  visible,
  draft,
  activeQuote,
  selectedPaymentOption,
  effectiveTotal,
  quoteConfirmed,
  dispatchBusy,
  dispatchError,
  onClose,
  onEditPayment,
  onSend,
}: {
  visible: boolean;
  draft: AssistedChatDraft;
  activeQuote: AdminQuote | null;
  selectedPaymentOption: AdminQuotePaymentOption;
  effectiveTotal: number;
  quoteConfirmed: boolean;
  dispatchBusy: boolean;
  dispatchError: string | null;
  onClose: () => void;
  onEditPayment: () => void;
  onSend: () => void;
}) {
  const distanceMiles = getQuotePricingDistanceMiles(draft.quote);
  const driveTime = draft.quote?.serviceOrigin?.etaMinutes ?? null;
  const stripeCharge =
    draft.paymentChoice === 'deposit'
      ? effectiveTotal * 0.20
      : draft.paymentChoice === 'full'
      ? effectiveTotal
      : null;
  const stripeAmountTooLow = stripeCharge != null && stripeCharge < 0.30;
  const bookingAlreadyCreated = Boolean(draft.dispatchedRefNumber || draft.dispatchedBookingId || draft.paymentLink);
  const paymentAlreadyConfirmed = activeQuote?.quoteStatus === 'PAID';
  const scheduleError = getBookingScheduleError(draft);
  const canSend = Boolean(draft.paymentChoice && draft.quote && draft.quickBookingId && quoteConfirmed && !bookingAlreadyCreated && !paymentAlreadyConfirmed && !stripeAmountTooLow && !scheduleError);
  const disabledReason = scheduleError ?? (bookingAlreadyCreated
    ? `Booking already created${draft.dispatchedRefNumber ? ` as ${draft.dispatchedRefNumber}` : ''}. Open it from Bookings to review payment.`
    : paymentAlreadyConfirmed
    ? 'Payment is already confirmed. Review the recorded payment before creating another booking.'
    : !draft.quote
    ? 'Get a price before dispatching.'
    : !draft.quickBookingId
    ? 'Get a current quick booking before dispatching.'
    : !quoteConfirmed
    ? 'Confirm the saved quote before dispatching.'
    : !draft.paymentChoice
    ? 'Choose a payment option before dispatching.'
    : stripeAmountTooLow && stripeCharge != null
    ? `Payment link cannot be sent for ${formatGbp(stripeCharge)}. Stripe minimum is £0.30. Edit the quote price or choose cash.`
    : null);

  return (
    <Modal visible={visible} animationType="slide" transparent statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.reviewBackdrop}>
        <View style={styles.reviewSheet}>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>{draft.bookingType === 'scheduled' ? 'Review scheduled booking' : 'Review dispatch'}</Text>
            <AppButton label="Close" variant="danger" onPress={onClose} style={styles.sheetCloseButton} />
          </View>
          <ScrollView contentContainerStyle={styles.reviewContent}>
            <DetailRow label="Customer" value={draft.customer.name.trim() || 'New customer'} />
            <DetailRow label="Phone" value={draft.customer.phone.trim() || 'Not set'} />
            <DetailRow label="Service" value={formatAssistedChatServiceType(draft.serviceType)} />
            <DetailRow label="Booking time" value={formatBookingSchedule(draft)} />
            <DetailRow
              label="Tyres"
              value={
                isAssistedChatServiceOnly(draft.serviceType)
                  ? 'Not required'
                  : summarizeBookingTyreLines(draft.tyreLines).join('\n') || 'Not set'
              }
            />
            <DetailRow label="Address/location" value={draft.location.address.trim() || draft.location.status} />
            <CopyAddressButton address={draft.location.address} postcode={draft.location.postcode} />
            <DetailRow label="Price" value={formatGbp(effectiveTotal)} />
            <DetailRow label="Quote ref" value={activeQuote?.quoteRef ?? draft.savedQuoteRef ?? 'Not saved'} />
            <DetailRow label="Selected payment" value={draft.paymentChoice ? paymentChoiceLabel(draft.paymentChoice) : paymentOptionLabel(selectedPaymentOption)} />
            <AppButton label="Change payment method" variant="secondary" onPress={onEditPayment}
              disabled={dispatchBusy || Boolean(draft.dispatchedRefNumber || draft.dispatchedBookingId || draft.paymentLink) || activeQuote?.quoteStatus === 'PAID'} fullWidth />
            <DetailRow label="Payment status" value={draft.paymentLink ? 'Payment link ready' : draft.paymentChoice ? paymentChoiceLabel(draft.paymentChoice) : 'Not selected'} />
            <DetailRow label="Distance" value={distanceMiles != null ? `${distanceMiles.toFixed(1)} miles` : 'Not available'} />
            <DetailRow label="Drive time" value={driveTime != null ? `${driveTime} minutes` : 'Not available'} />
            <DetailRow label="Driver/admin note" value={draft.note.trim() || 'None'} />
            {disabledReason ? <StatusBanner kind="warn" message={disabledReason} /> : null}
            {dispatchError ? <StatusBanner kind="err" message={dispatchError} /> : null}
          </ScrollView>
          <View style={styles.reviewActions}>
            <AppButton
              label={draft.bookingType === 'scheduled' ? 'Create scheduled booking' : 'Send to Driver'}
              variant={canSend ? 'primary' : 'secondary'}
              onPress={onSend}
              disabled={!canSend || dispatchBusy}
              loading={dispatchBusy}
              style={styles.reviewPrimary}
              fullWidth
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue}>{value}</Text>
    </View>
  );
}

const baseInput: TextStyle = {
  minHeight: 50,
  borderColor: colors.borderStrong,
  borderWidth: 1,
  borderRadius: radius.md,
  paddingHorizontal: 14,
  paddingVertical: 12,
  fontSize: fontSize.md,
  color: colors.text,
  backgroundColor: colors.inputBg,
};

const premiumPanelShadow = (
  Platform.OS === 'web'
    ? { boxShadow: '0 18px 42px rgba(0,0,0,0.42)' }
    : {
        shadowColor: colors.shadow,
        shadowOpacity: 0.36,
        shadowRadius: 24,
        shadowOffset: { width: 0, height: 14 },
        elevation: 6,
      }
) as ViewStyle;

const compactCardShadow = (
  Platform.OS === 'web'
    ? { boxShadow: '0 12px 28px rgba(0,0,0,0.32)' }
    : {
        shadowColor: colors.shadow,
        shadowOpacity: 0.28,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 9 },
        elevation: 4,
      }
) as ViewStyle;

const warmActionShadow = (
  Platform.OS === 'web'
    ? { boxShadow: '0 12px 28px rgba(255,122,24,0.32), 0 0 22px rgba(255,122,24,0.20)' }
    : {
        shadowColor: colors.shadowWarm,
        shadowOpacity: 0.32,
        shadowRadius: 18,
        shadowOffset: { width: 0, height: 10 },
        elevation: 5,
      }
) as ViewStyle;

const coolActionShadow = (
  Platform.OS === 'web'
    ? { boxShadow: '0 12px 28px rgba(92,167,255,0.22)' }
    : {
        shadowColor: colors.shadowCool,
        shadowOpacity: 0.22,
        shadowRadius: 18,
        shadowOffset: { width: 0, height: 10 },
        elevation: 4,
      }
) as ViewStyle;

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg, overflow: 'hidden' },
  keyboardAvoider: { flex: 1, zIndex: 1, backgroundColor: colors.bg },
  // Screen-level notifications stay below the top utility/call-banner area even
  // when the booking form is scrolled. Native modals pause their visible time.
  incomingCallNotificationLayer: { position: 'absolute', zIndex: 20, elevation: 20, gap: 8 },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  header: {
    // Aligns with the page gutter like the cards below (a second inset left
    // too little room for the title beside the brand mark at 360px).
    paddingHorizontal: 0,
    paddingTop: 12,
    paddingBottom: 4,
    borderBottomWidth: 0,
    // Same colour as the page: a black block here showed as a box with hard edges.
    backgroundColor: 'transparent',
    position: 'relative',
    borderRadius: 0,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    flexWrap: 'nowrap',
    minHeight: 46,
    zIndex: 4,
  },
  headerIdentityRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    maxWidth: '100%',
    paddingRight: 112,
  },
  headerTextBlock: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: ASSISTED_CHAT_HEADER_INFO_MIN_WIDTH,
    minWidth: 0,
    maxWidth: '100%',
  },
  headerBrandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  assistedChatMarkButton: {
    borderRadius: 15,
  },
  assistedChatMark: {
    width: 34,
    height: 34,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: 'rgba(255,122,24,0.13)',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  headerTitle: {
    color: colors.text,
    fontSize: 18,
    fontWeight: '900',
    letterSpacing: 0,
    flexShrink: 1,
    minWidth: 0,
  },
  headerCustomer: { color: colors.text, fontSize: fontSize.sm, fontWeight: '900', marginTop: 3, minWidth: 0 },
  headerPhone: { color: colors.muted, fontSize: 11, marginTop: 1, fontWeight: '800', minWidth: 0 },
  headerUtilityRow: {
    position: 'absolute',
    top: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 10,
    flexShrink: 0,
    zIndex: 5,
  },
  headerStatsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 18,
    paddingHorizontal: 4,
  },
  headerStatsTakings: { flexShrink: 1, minWidth: 0 },
  headerStatsLabel: { color: colors.muted, fontSize: 13, fontWeight: '700', marginTop: 4 },
  headerCallsButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    maxWidth: 124,
    paddingHorizontal: 9,
    borderWidth: 1,
    borderColor: colors.borderSoft,
    borderRadius: 10,
    backgroundColor: colors.card,
  },
  headerCallsText: {
    color: colors.text,
    fontSize: 12,
    fontWeight: '800',
    flexShrink: 1,
  },
  headerIconButton: {
    minWidth: 46,
    minHeight: 46,
    borderWidth: 1,
    borderColor: colors.borderSoft,
    borderRadius: 14,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerNotificationButton: {
    minWidth: 46,
    minHeight: 46,
    borderWidth: 1,
    borderColor: colors.borderSoft,
    borderRadius: 14,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    overflow: 'visible',
  },
  headerNotificationButtonPressed: {
    opacity: 0.84,
  },
  headerNotificationButtonOffline: {
    borderColor: colors.borderStrong,
    backgroundColor: colors.glassStrong,
    opacity: 0.72,
  },
  notificationBellGlow: {
    position: 'absolute',
    width: 31,
    height: 31,
    borderRadius: 16,
    backgroundColor: 'transparent',
  },
  notificationBadge: {
    position: 'absolute',
    right: -3,
    top: -5,
    minWidth: 21,
    height: 21,
    borderRadius: 11,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: colors.bg,
    paddingHorizontal: 4,
  },
  notificationBadgeText: { color: colors.text, fontSize: 10, fontWeight: '900' },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderColor: colors.successBorder,
    borderRadius: radius.pill,
    backgroundColor: colors.successBg,
    paddingHorizontal: 6,
    paddingVertical: 3,
    flexShrink: 0,
  },
  liveDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: colors.success,
  },
  liveText: {
    color: colors.success,
    fontSize: 10,
    fontWeight: '900',
  },
  headerActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'stretch',
    gap: 10,
  },
  compactContactButton: {
    minHeight: ASSISTED_CHAT_HEADER_MIN_BUTTON_HEIGHT,
    flexGrow: 0,
    flexShrink: 0,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    paddingHorizontal: 10,
    ...(warmActionShadow ?? {}),
  },
  callButton: { backgroundColor: colors.accent, borderColor: colors.accent },
  whatsappButton: { backgroundColor: '#25D366', borderColor: '#1FB855' },
  compactContactLabel: { color: '#FFFFFF', fontSize: fontSize.sm, fontWeight: '800' },
  headerInvoiceButton: {
    minHeight: ASSISTED_CHAT_HEADER_MIN_BUTTON_HEIGHT,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 132,
    minWidth: 0,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.infoBorder,
    backgroundColor: colors.infoBg,
    paddingHorizontal: 12,
    ...(coolActionShadow ?? {}),
  },
  headerInvoiceButtonDisabled: {
    opacity: 0.62,
  },
  headerInvoiceLabel: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '900',
    textAlign: 'center',
  },
  headerWhatsAppButton: {
    minHeight: ASSISTED_CHAT_HEADER_MIN_BUTTON_HEIGHT,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 94,
    minWidth: 0,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#1FB855',
    backgroundColor: '#25D366',
    paddingHorizontal: 12,
    ...(compactCardShadow ?? {}),
  },
  headerWhatsAppButtonDisabled: {
    borderColor: colors.border,
    backgroundColor: colors.card,
    opacity: 0.72,
  },
  headerWhatsAppLabel: {
    color: '#052E16',
    fontSize: fontSize.sm,
    fontWeight: '900',
    textAlign: 'center',
  },
  headerWhatsAppLabelDisabled: { color: colors.muted },
  headerClearDraftButton: {
    minHeight: ASSISTED_CHAT_HEADER_MIN_BUTTON_HEIGHT,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 108,
    minWidth: 0,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerBg,
    paddingHorizontal: 12,
    ...(compactCardShadow ?? {}),
  },
  headerClearDraftButtonDisabled: {
    borderColor: colors.border,
    backgroundColor: colors.card,
    opacity: 0.58,
  },
  headerClearDraftLabel: {
    color: colors.danger,
    fontSize: fontSize.sm,
    fontWeight: '900',
    textAlign: 'center',
  },
  headerClearDraftLabelDisabled: { color: colors.muted },
  contactButtonPressed: { opacity: 0.82 },
  scroll: { paddingHorizontal: 14, paddingTop: 0, gap: 10, paddingBottom: 148 },
  iconBadge: {
    width: 44,
    height: 44,
    borderRadius: 16,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBadgeSm: { width: 26, height: 26, borderRadius: 10 },
  iconBadgeLg: { width: 56, height: 56, borderRadius: 20 },
  heroPanel: {
    minHeight: 212,
    borderWidth: 1,
    borderRadius: radius.lg,
    backgroundColor: colors.hero,
    overflow: 'hidden',
    position: 'relative',
    flexDirection: 'row',
    padding: space.lg,
    ...(premiumPanelShadow ?? {}),
  },
  heroContent: {
    flex: 1,
    minWidth: 0,
    zIndex: 2,
    justifyContent: 'flex-end',
    paddingRight: 86,
  },
  heroStatusBadge: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginBottom: space.sm,
  },
  heroStatusDot: { width: 8, height: 8, borderRadius: 4 },
  heroStatusText: { fontSize: fontSize.xs, fontWeight: '900' },
  actionCard: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    minHeight: 72,
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    ...(compactCardShadow ?? {}),
  },
  actionCardInner: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minWidth: 0,
    maxWidth: '100%',
  },
  actionCardLabel: {
    fontSize: fontSize.xs,
    fontWeight: '800',
    textAlign: 'center',
    maxWidth: '100%',
  },
  actionCardPressed: { opacity: 0.84 },
  actionCardDisabled: { opacity: 0.56 },
  actionCardLoader: { position: 'absolute' },
  actionGlyphFrame: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  actionGlyphRing: {
    position: 'absolute',
    width: 44,
    height: 44,
    borderRadius: 17,
    borderWidth: 1,
  },
  actionGlyph: {
    width: 40,
    height: 40,
    borderRadius: 15,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    position: 'relative',
    ...(Platform.OS === 'web'
      ? { boxShadow: '0 10px 22px rgba(0,0,0,0.34)' }
      : {
          shadowColor: colors.shadow,
          shadowOpacity: 0.28,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 7 },
          elevation: 4,
        }),
  },
  actionGlyphCore: {
    width: 30,
    height: 30,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  actionGlyphShine: {
    position: 'absolute',
    top: -8,
    bottom: -8,
    width: 18,
    backgroundColor: 'rgba(255,255,255,0.34)',
    zIndex: 3,
  },
  activePanelPlain: { gap: 0 },
  priorityBookingButton: { minHeight: 48 },
  summaryStack: { gap: 10 },
  summaryCard: {
    minHeight: 70,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    backgroundColor: colors.glassStrong,
    padding: 12,
    overflow: 'hidden',
    position: 'relative',
    ...(compactCardShadow ?? {}),
  },
  summaryCardDone: { borderColor: colors.successBorder, backgroundColor: colors.successBg },
  summaryCardActive: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  summaryCardPressed: { backgroundColor: colors.panel },
  summaryMarker: {
    width: 10,
    alignSelf: 'stretch',
    borderRadius: radius.sm,
    backgroundColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryMarkerDone: { backgroundColor: colors.success },
  summaryMarkerActive: { backgroundColor: colors.accent },
  summaryMarkerDot: {
    width: 4,
    height: 18,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.55)',
  },
  summaryMain: { flex: 1, minWidth: 0 },
  summaryMainButton: { flex: 1, minWidth: 0, minHeight: 48, justifyContent: 'center', borderRadius: radius.sm },
  summaryTitle: { color: colors.muted, fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 0 },
  summaryValue: { color: colors.text, fontSize: fontSize.md, fontWeight: '800', marginTop: 2 },
  summaryDetail: { color: colors.subtle, fontSize: fontSize.xs, marginTop: 2, lineHeight: 16 },
  summaryRightButton: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassStrong,
  },
  summaryRightText: { color: colors.text, fontSize: fontSize.xs, fontWeight: '800' },
  activeStepBlock: {
    gap: space.lg,
    borderWidth: 1,
    borderRadius: radius.lg,
    backgroundColor: colors.glass,
    padding: space.lg,
    ...(premiumPanelShadow ?? {}),
  },
  activePanelHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  activePanelCopy: { flex: 1, minWidth: 0 },
  activePanelTitle: { color: colors.text, fontSize: fontSize.xxl, fontWeight: '900', letterSpacing: 0 },
  activePanelHelper: { color: colors.muted, fontSize: fontSize.sm, marginTop: 3, lineHeight: 19 },
  activePanelBody: { gap: space.md },
  dispatchedStack: { gap: space.md },
  stepStack: { gap: 12 },
  waitingCallerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  waitingCallerText: { flex: 1, minWidth: 0, color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  input: baseInput,
  missingFieldText: { marginTop: space.xxs, fontSize: fontSize.xs, fontWeight: '700', color: colors.warning },
  // A whole section still missing after Quick entry (nut removal charge, booking time).
  missingBlock: { borderWidth: 1, borderColor: colors.warningBorder, backgroundColor: colors.warningBg, borderRadius: radius.lg, padding: space.xs },
  fieldGap: { height: 10 },
  emailSuggestionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 8,
  },
  emailSuggestionChip: {
    maxWidth: '100%',
    minHeight: 32,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.sm,
    backgroundColor: colors.glassStrong,
    paddingHorizontal: 10,
    paddingVertical: 7,
    justifyContent: 'center',
  },
  emailSuggestionChipPressed: {
    borderColor: colors.accent,
    backgroundColor: colors.ripple,
  },
  emailSuggestionText: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '800',
  },
  emailModeRow: { flexDirection: 'row', gap: 8 },
  emailModeBtn: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center' as const,
    backgroundColor: colors.glass,
  },
  emailModeBtnActive: { borderColor: colors.accent, backgroundColor: colors.ripple },
  emailModeBtnText: { fontSize: 11, fontWeight: '600' as const, color: colors.subtle, textAlign: 'center' as const },
  emailModeBtnTextActive: { color: colors.accent },
  note: { ...baseInput, minHeight: 96, textAlignVertical: 'top' },
  flexActionButton: { flexGrow: 1, flexBasis: 130 },
  inlineNoticeTop: { marginTop: 10 },
  inlineNoticeWrap: { marginBottom: 10 },
  quoteHeaderBox: {
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    backgroundColor: colors.glassStrong,
    padding: 12,
    gap: 4,
    ...(compactCardShadow ?? {}),
  },
  quoteTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  quoteTotal: { color: colors.accent, fontSize: fontSize.xl, fontWeight: '900' },
  detailRows: { marginTop: 10, gap: 8 },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    paddingBottom: 8,
  },
  detailLabel: { color: colors.muted, fontSize: fontSize.xs, fontWeight: '700', flex: 1 },
  detailValue: { color: colors.text, fontSize: fontSize.sm, fontWeight: '700', flex: 1.35, textAlign: 'right' },
  paymentList: { gap: 8 },
  paymentOption: {
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    backgroundColor: colors.glassStrong,
    paddingHorizontal: 12,
    paddingVertical: 10,
    ...(compactCardShadow ?? {}),
  },
  paymentOptionSelected: { borderColor: colors.successBorder, backgroundColor: colors.successBg },
  paymentOptionPressed: { borderColor: colors.glowBorder, backgroundColor: colors.panel },
  paymentOptionDisabled: { opacity: 0.62 },
  radioOuter: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOuterSelected: {
    borderColor: colors.success,
    backgroundColor: 'rgba(56,240,109,0.12)',
  },
  paymentCopy: { flex: 1, minWidth: 0 },
  paymentLabel: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  paymentLabelSelected: { color: colors.success },
  paymentDetail: { color: colors.muted, fontSize: fontSize.xs, marginTop: 3, lineHeight: 16 },
  paymentDetailSelected: { color: colors.text },
  paidElsewhereRow: {
    flexDirection: 'row', alignItems: 'center', gap: space.sm, marginTop: space.sm, padding: space.sm,
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.cardMuted, minHeight: 44,
  },
  paidElsewhereCopy: { flex: 1, minWidth: 0, gap: 2 },
  markPaidActions: { gap: space.sm, marginTop: space.sm },
  bodyText: { color: colors.text, fontSize: fontSize.sm, lineHeight: 20, marginBottom: 10 },
  readySummary: { gap: 8, marginBottom: 12 },
  referenceActions: { gap: 8, marginBottom: 12 },
  paymentLinkSummary: {
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    backgroundColor: colors.glassStrong,
    padding: 12,
    gap: 5,
    ...(compactCardShadow ?? {}),
  },
  paymentLinkTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '800' },
  paymentLinkMeta: { color: colors.muted, fontSize: fontSize.xs, lineHeight: 17 },
  paymentLinkHero: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderColor: colors.successBorder,
    borderRadius: radius.md,
    backgroundColor: colors.successBg,
    padding: 12,
  },
  paymentLinkHeroIcon: {
    width: 48,
    height: 48,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.successBorder,
    backgroundColor: 'rgba(56,240,109,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  paymentLinkHeroCopy: { flex: 1, minWidth: 0 },
  paymentLinkHeroLabel: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  paymentLinkHeroAmount: {
    color: colors.success,
    fontSize: 28,
    fontWeight: '900',
    marginTop: 2,
  },
  paymentAmountTile: {
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    backgroundColor: colors.inputBg,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 3,
  },
  paymentAmountLabel: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  paymentAmountValue: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: '900',
  },
  paymentAutoCheckText: { color: colors.subtle, fontSize: fontSize.xs, lineHeight: 17 },
  paymentLinkActions: { gap: 10, marginTop: 6 },
  paymentStatusBadge: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: colors.warningBorder,
    borderRadius: radius.sm,
    backgroundColor: colors.warningBg,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  paymentStatusBadgePaid: {
    borderColor: colors.successBorder,
    backgroundColor: colors.successBg,
  },
  paymentStatusBadgeFailed: {
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerBg,
  },
  paymentStatusBadgeChecking: {
    borderColor: colors.warningBorder,
    backgroundColor: colors.warningBg,
  },
  bottomSpacer: { height: 4 },
  bottomBar: {
    position: 'absolute',
    left: 10,
    right: 10,
    bottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
    paddingTop: 12,
    paddingBottom: 12,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 22,
    backgroundColor: 'rgba(6,10,24,0.96)',
    ...(premiumPanelShadow ?? {}),
  },
  backButton: { minWidth: 76, minHeight: 66 },
  bottomUtilityButton: {
    width: 58,
    minHeight: 70,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.glassStrong,
    alignItems: 'center',
    justifyContent: 'center',
    ...(compactCardShadow ?? {}),
  },
  primaryWrap: { flex: 1, minWidth: 0 },
  premiumCta: {
    minHeight: 70,
    borderRadius: 20,
    backgroundColor: colors.accent,
    borderWidth: 1,
    borderColor: colors.accentHover,
    justifyContent: 'center',
    paddingHorizontal: space.sm,
    ...(warmActionShadow ?? {}),
  },
  premiumCtaInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minWidth: 0,
  },
  premiumCtaDisabled: {
    backgroundColor: colors.panel,
    borderColor: colors.borderStrong,
  },
  premiumCtaIconDisabled: {
    backgroundColor: colors.cardMuted,
    borderColor: colors.border,
  },
  premiumCtaLabelDisabled: { color: colors.muted },
  premiumCtaHelperDisabled: { color: colors.subtle },
  premiumCtaPressed: { opacity: 0.86 },
  premiumCtaIcon: {
    width: 54,
    height: 46,
    borderRadius: 18,
    backgroundColor: 'rgba(8,11,18,0.22)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.30)',
  },
  premiumCtaCopy: { flex: 1, minWidth: 0 },
  premiumCtaLabel: { color: colors.accentText, fontSize: 18, lineHeight: 22, fontWeight: '900' },
  premiumCtaHelper: { color: 'rgba(8,11,18,0.72)', fontSize: fontSize.xs, fontWeight: '800', marginTop: 2 },
  premiumCtaArrow: { color: colors.accentText, fontSize: 24, fontWeight: '900', paddingHorizontal: 4 },
  primaryReasonRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: 6 },
  primaryReason: { flex: 1, minWidth: 0, color: colors.warning, fontSize: fontSize.xs, fontWeight: '700', lineHeight: 16 },
  paymentLinkHint: { color: colors.muted, fontSize: fontSize.sm, marginBottom: 8 },
  paymentLinkAmount: { color: colors.text, fontSize: fontSize.md, fontWeight: '700', marginBottom: 2 },
  paymentLinkStatus: { color: colors.warning, fontSize: fontSize.sm, fontWeight: '700' },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    paddingBottom: 10,
  },
  sheetTitle: { flex: 1, color: colors.text, fontSize: fontSize.lg, fontWeight: '900' },
  sheetCloseButton: { minWidth: 96 },
  reviewBackdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'flex-end' },
  reviewSheet: {
    maxHeight: '88%',
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceOverlay,
    padding: 16,
    ...(premiumPanelShadow ?? {}),
  },
  reviewContent: { gap: 8, paddingBottom: 12 },
  reviewActions: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10 },
  reviewPrimary: { minHeight: 56 },
  notifSetupOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  notifSetupSheet: {
    backgroundColor: colors.surfaceOverlay,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space.lg,
    gap: space.md,
    ...(premiumPanelShadow ?? {}),
  },
  notifSetupClose: {
    alignItems: 'center',
    paddingVertical: 14,
    borderRadius: radius.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  notifSetupClosePressed: { opacity: 0.76, backgroundColor: 'rgba(255,77,99,0.22)' },
  notifSetupCloseLabel: { color: colors.danger, fontSize: fontSize.md, fontWeight: '900' },
});

logStartupModuleCompleted('Assisted Chat module');
