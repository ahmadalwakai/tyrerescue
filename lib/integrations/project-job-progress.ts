import { and, asc, eq, inArray, min, or } from 'drizzle-orm';
import {
  db,
  bookings,
  bookingStatusHistory,
  drivers,
  inventoryMovements,
  notifications,
  paymentEvents,
  users,
} from '@/lib/db';
import { signCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import type { ProjectSource } from './project-sources';

/**
 * Read model for a sibling site's own "your booking is being built" and tracking screens.
 * Every timestamp is a fact already recorded by the normal booking flow; nothing is derived
 * from timers. Scoped to the caller's own source_app.
 */
export interface ProjectJobProgress {
  refNumber: string;
  externalReference: string | null;
  sourceApp: string;
  status: string;
  bookingType: string;
  serviceType: string;
  fittingLocation: 'shop' | 'mobile' | null;
  scheduledAt: string | null;
  addressLine: string;
  lat: string;
  lng: string;
  quantity: number;
  tyreSizeDisplay: string | null;
  totalAmount: string;
  hasPreOrderItems: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  progress: {
    paymentConfirmedAt: string | null;
    stockCommittedAt: string | null;
    confirmationSentAt: string | null;
  };
  statusHistory: Array<{ fromStatus: string | null; toStatus: string; at: string | null }>;
  driver: { firstName: string | null; lat: string | null; lng: string | null; locationAt: string | null } | null;
  timestamps: {
    assignedAt: string | null;
    acceptedAt: string | null;
    enRouteAt: string | null;
    arrivedAt: string | null;
    inProgressAt: string | null;
    completedAt: string | null;
  };
  /** Capability for GET /api/tracking/[ref] (ETA and route) for this one booking. */
  customerAccessToken: string | null;
}

const PAID_EVENT_TYPES = ['payment_succeeded', 'deposit_succeeded', 'cash_confirmed', 'manual_paid'];
const HISTORY_LIMIT = 50;

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

function readFittingLocation(priceSnapshot: unknown): 'shop' | 'mobile' | null {
  if (!priceSnapshot || typeof priceSnapshot !== 'object') return null;
  const mode = (priceSnapshot as { mode?: unknown }).mode;
  if (mode === 'scheduled_shop') return 'shop';
  if (mode === 'scheduled_mobile' || mode === 'emergency_mobile') return 'mobile';
  return null;
}

async function signAccessToken(bookingId: string, refNumber: string): Promise<string | null> {
  try {
    return await signCustomerBookingAccessToken({ bookingId, refNumber });
  } catch (error) {
    // A missing signing secret must not break status polling; the sibling just gets no ETA.
    console.error('[project-job-progress] access token unavailable:', error);
    return null;
  }
}

export async function loadProjectJobProgress(source: ProjectSource, ref: string): Promise<ProjectJobProgress | null> {
  const trimmedRef = ref.trim();
  if (!trimmedRef) return null;

  const [row] = await db
    .select({
      id: bookings.id,
      refNumber: bookings.refNumber,
      externalReference: bookings.externalReference,
      sourceApp: bookings.sourceApp,
      status: bookings.status,
      bookingType: bookings.bookingType,
      serviceType: bookings.serviceType,
      priceSnapshot: bookings.priceSnapshot,
      scheduledAt: bookings.scheduledAt,
      addressLine: bookings.addressLine,
      lat: bookings.lat,
      lng: bookings.lng,
      quantity: bookings.quantity,
      tyreSizeDisplay: bookings.tyreSizeDisplay,
      totalAmount: bookings.totalAmount,
      hasPreOrderItems: bookings.hasPreOrderItems,
      createdAt: bookings.createdAt,
      updatedAt: bookings.updatedAt,
      driverId: bookings.driverId,
      assignedAt: bookings.assignedAt,
      acceptedAt: bookings.acceptedAt,
      enRouteAt: bookings.enRouteAt,
      arrivedAt: bookings.arrivedAt,
      inProgressAt: bookings.inProgressAt,
      completedAt: bookings.completedAt,
      driverName: users.name,
      driverLat: drivers.currentLat,
      driverLng: drivers.currentLng,
      driverLocationAt: drivers.locationAt,
    })
    .from(bookings)
    .leftJoin(drivers, eq(bookings.driverId, drivers.id))
    .leftJoin(users, eq(drivers.userId, users.id))
    .where(
      and(
        eq(bookings.sourceApp, source.app),
        or(eq(bookings.refNumber, trimmedRef.toUpperCase()), eq(bookings.externalReference, trimmedRef)),
      ),
    )
    .limit(1);

  if (!row) return null;

  const [paid, sold, confirmed, history, customerAccessToken] = await Promise.all([
    db
      .select({ at: min(paymentEvents.createdAt) })
      .from(paymentEvents)
      .where(and(eq(paymentEvents.bookingId, row.id), inArray(paymentEvents.eventType, PAID_EVENT_TYPES))),
    db
      .select({ at: min(inventoryMovements.createdAt) })
      .from(inventoryMovements)
      .where(and(eq(inventoryMovements.bookingId, row.id), eq(inventoryMovements.movementType, 'sale'))),
    db
      .select({ at: min(notifications.sentAt) })
      .from(notifications)
      .where(
        and(
          eq(notifications.bookingId, row.id),
          eq(notifications.type, 'booking-confirmed'),
          eq(notifications.status, 'sent'),
        ),
      ),
    db
      .select({
        fromStatus: bookingStatusHistory.fromStatus,
        toStatus: bookingStatusHistory.toStatus,
        createdAt: bookingStatusHistory.createdAt,
      })
      .from(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, row.id))
      .orderBy(asc(bookingStatusHistory.createdAt))
      .limit(HISTORY_LIMIT),
    signAccessToken(row.id, row.refNumber),
  ]);

  return {
    refNumber: row.refNumber,
    externalReference: row.externalReference,
    sourceApp: row.sourceApp,
    status: row.status,
    bookingType: row.bookingType,
    serviceType: row.serviceType,
    fittingLocation: readFittingLocation(row.priceSnapshot),
    scheduledAt: iso(row.scheduledAt),
    addressLine: row.addressLine,
    lat: row.lat,
    lng: row.lng,
    quantity: row.quantity,
    tyreSizeDisplay: row.tyreSizeDisplay,
    totalAmount: row.totalAmount,
    hasPreOrderItems: Boolean(row.hasPreOrderItems),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    progress: {
      paymentConfirmedAt: iso(paid[0]?.at),
      stockCommittedAt: iso(sold[0]?.at),
      confirmationSentAt: iso(confirmed[0]?.at),
    },
    // Rows where the status did not change are source/audit notes, not transitions.
    statusHistory: history
      .filter((entry) => entry.fromStatus !== entry.toStatus)
      .map((entry) => ({ fromStatus: entry.fromStatus, toStatus: entry.toStatus, at: iso(entry.createdAt) })),
    driver: row.driverId
      ? {
          // First name only: a sibling's public tracking page never needs the surname or phone.
          firstName: row.driverName?.trim().split(/\s+/)[0] ?? null,
          lat: row.driverLat?.toString() ?? null,
          lng: row.driverLng?.toString() ?? null,
          locationAt: iso(row.driverLocationAt),
        }
      : null,
    timestamps: {
      assignedAt: iso(row.assignedAt),
      acceptedAt: iso(row.acceptedAt),
      enRouteAt: iso(row.enRouteAt),
      arrivedAt: iso(row.arrivedAt),
      inProgressAt: iso(row.inProgressAt),
      completedAt: iso(row.completedAt),
    },
    customerAccessToken,
  };
}
