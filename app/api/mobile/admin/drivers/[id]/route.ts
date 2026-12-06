import { NextResponse } from 'next/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, users, drivers, bookings } from '@/lib/db';
import { deleteDriverWithoutHistory, DRIVER_HAS_HISTORY_MESSAGE } from '@/lib/admin/driver-removal';
import { getMobileAdminUser, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { haversineDistanceMiles } from '@/lib/mapbox';
import { GARAGE_LOCATION } from '@/lib/garage';
import {
  ACTIVE_DRIVER_SITUATION_STATUSES,
  calculateDriverSituation,
  estimateUrbanDriveMinutesFromMiles,
} from '@/lib/admin/driverSituation';
import { extractCanonicalTyreLines, totalTyreLineQuantity } from '@/lib/bookings/tyre-line-display';

interface Props {
  params: Promise<{ id: string }>;
}

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function tyreCountFromSnapshot(priceSnapshot: unknown, fallback: number | null | undefined): number | null {
  return (totalTyreLineQuantity(extractCanonicalTyreLines(priceSnapshot)) || fallback) ?? null;
}

export async function GET(request: Request, { params }: Props) {
  const admin = await getMobileAdminUser(request);
  if (!admin) return unauthorizedResponse();

  const { id } = await params;

  const [driver] = await db
    .select({
      id: drivers.id,
      userId: users.id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      isOnline: drivers.isOnline,
      status: drivers.status,
      currentLat: drivers.currentLat,
      currentLng: drivers.currentLng,
      locationAt: drivers.locationAt,
      createdAt: drivers.createdAt,
      suspendedAt: users.staffSuspendedAt,
      suspensionReason: users.staffSuspensionReason,
    })
    .from(drivers)
    .innerJoin(users, eq(drivers.userId, users.id))
    .where(eq(drivers.id, id))
    .limit(1);

  if (!driver) {
    return NextResponse.json({ error: 'Driver not found' }, { status: 404 });
  }

  const [stats] = await db
    .select({
      totalJobs: sql<number>`count(*)::int`,
      completedJobs: sql<number>`count(*) filter (where ${bookings.status} = 'completed')::int`,
      activeJobs: sql<number>`count(*) filter (where ${bookings.status} not in ('completed', 'cancelled', 'refunded', 'refunded_partial', 'draft'))::int`,
    })
    .from(bookings)
    .where(eq(bookings.driverId, id));

  const [activeBooking] = await db
    .select({
      refNumber: bookings.refNumber,
      status: bookings.status,
      serviceType: bookings.serviceType,
      quantity: bookings.quantity,
      priceSnapshot: bookings.priceSnapshot,
      paymentType: bookings.paymentType,
      customerLat: bookings.lat,
      customerLng: bookings.lng,
    })
    .from(bookings)
    .where(and(eq(bookings.driverId, id), inArray(bookings.status, [...ACTIVE_DRIVER_SITUATION_STATUSES])))
    .limit(1);

  const customerLat = toNumber(activeBooking?.customerLat);
  const customerLng = toNumber(activeBooking?.customerLng);
  const driverLat = toNumber(driver.currentLat);
  const driverLng = toNumber(driver.currentLng);
  const outboundMinutes =
    activeBooking && customerLat != null && customerLng != null && driverLat != null && driverLng != null
      ? estimateUrbanDriveMinutesFromMiles(
          haversineDistanceMiles(
            { lat: driverLat, lng: driverLng },
            { lat: customerLat, lng: customerLng },
          ),
        )
      : null;
  const returnMinutes =
    activeBooking && customerLat != null && customerLng != null
      ? estimateUrbanDriveMinutesFromMiles(
          haversineDistanceMiles(
            { lat: customerLat, lng: customerLng },
            { lat: GARAGE_LOCATION.lat, lng: GARAGE_LOCATION.lng },
          ),
        )
      : null;
  const tyreCount = activeBooking
    ? tyreCountFromSnapshot(activeBooking.priceSnapshot, activeBooking.quantity)
    : null;

  return NextResponse.json({
    ...driver,
    currentLat: driver.currentLat?.toString() ?? null,
    currentLng: driver.currentLng?.toString() ?? null,
    locationAt: driver.locationAt?.toISOString() ?? null,
    createdAt: driver.createdAt?.toISOString() ?? null,
    suspendedAt: driver.suspendedAt?.toISOString() ?? null,
    totalJobs: Number(stats?.totalJobs || 0),
    completedJobs: Number(stats?.completedJobs || 0),
    activeJobs: Number(stats?.activeJobs || 0),
    activeJobRef: activeBooking?.refNumber ?? null,
    driverSituation: activeBooking
      ? calculateDriverSituation({
          jobRef: activeBooking.refNumber,
          driverId: driver.id,
          bookingStatus: activeBooking.status,
          driverIsOnline: driver.isOnline ?? false,
          driverStatus: driver.status ?? null,
          lastLocationAt: driver.locationAt ?? null,
          outboundMinutes,
          returnMinutes,
          serviceType: activeBooking.serviceType,
          tyreCount,
          paymentStatus: activeBooking.paymentType,
          returnEstimateAvailable: returnMinutes != null,
          routeAvailable: outboundMinutes != null,
          garageConfigured: true,
        })
      : null,
  });
}

export async function PUT(request: Request, { params }: Props) {
  const admin = await getMobileAdminUser(request);
  if (!admin) return unauthorizedResponse();

  const { id } = await params;
  const body = await request.json();

  const [driver] = await db.select({ id: drivers.id, userId: drivers.userId, suspendedAt: users.staffSuspendedAt })
    .from(drivers).innerJoin(users, eq(drivers.userId, users.id)).where(eq(drivers.id, id)).limit(1);
  if (!driver || !driver.userId) {
    return NextResponse.json({ error: 'Driver not found' }, { status: 404 });
  }
  if (driver.suspendedAt && body.status !== undefined && String(body.status) !== 'offline') {
    return NextResponse.json({ error: 'This driver is suspended. Reactivate them before changing their status.' }, { status: 409 });
  }

  const userUpdates: Record<string, unknown> = {};
  if (body.name !== undefined) userUpdates.name = String(body.name).trim();
  if (body.email !== undefined) {
    const email = String(body.email).toLowerCase().trim();
    if (!email.includes('@')) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }
    const [dup] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, email), sql`${users.id} != ${driver.userId}`))
      .limit(1);
    if (dup) {
      return NextResponse.json({ error: 'Email already in use' }, { status: 409 });
    }
    userUpdates.email = email;
  }
  if (body.phone !== undefined) userUpdates.phone = body.phone ? String(body.phone).trim() : null;

  if (Object.keys(userUpdates).length > 0) {
    userUpdates.updatedAt = new Date();
    await db.update(users).set(userUpdates).where(eq(users.id, driver.userId));
  }

  const driverUpdates: Record<string, unknown> = {};
  if (body.status !== undefined) {
    const status = String(body.status);
    if (!['offline', 'available', 'en_route', 'arrived', 'in_progress'].includes(status)) {
      return NextResponse.json({ error: 'Invalid status' }, { status: 400 });
    }
    driverUpdates.status = status;
    driverUpdates.isOnline = status !== 'offline';
  }

  if (Object.keys(driverUpdates).length > 0) {
    await db.update(drivers).set(driverUpdates).where(eq(drivers.id, id));
  }

  return NextResponse.json({ success: true });
}

export async function DELETE(request: Request, { params }: Props) {
  const admin = await getMobileAdminUser(request);
  if (!admin) return unauthorizedResponse();

  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ error: 'Driver not found' }, { status: 404 });
  }

  // Only a driver with no job history can be deleted, in a single step;
  // anyone else is suspended instead so bookings never lose their driver.
  const outcome = await deleteDriverWithoutHistory(id);
  if (outcome === 'not_found') {
    return NextResponse.json({ error: 'Driver not found' }, { status: 404 });
  }
  if (outcome === 'has_history') {
    return NextResponse.json({ error: DRIVER_HAS_HISTORY_MESSAGE, code: 'DRIVER_HAS_HISTORY' }, { status: 409 });
  }

  return NextResponse.json({ success: true });
}
