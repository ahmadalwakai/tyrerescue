import { NextResponse } from 'next/server';
import { adSourceLabel, isRouteDate, isSpecialOrder, londonDayRange } from '@/lib/routes/day-routes';
import { getBookingPaymentSummaryMap } from '@/lib/payments/payment-summary';
import { and, asc, desc, eq, exists, gte, ilike, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { db, bookings, bookingTyres, tyreProducts, drivers, users, quickBookings } from '@/lib/db';
import { getMobileAdminUser, parsePageParams, unauthorizedResponse } from '@/app/api/mobile/admin/_lib';
import { haversineDistanceMiles } from '@/lib/mapbox';
import { GARAGE_LOCATION } from '@/lib/garage';
import {
  calculateDriverSituation,
  estimateUrbanDriveMinutesFromMiles,
} from '@/lib/admin/driverSituation';
import { extractCanonicalTyreLines, totalTyreLineQuantity } from '@/lib/bookings/tyre-line-display';
import { normalizeProjectSourceApp } from '@/lib/integrations/project-sources';

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function bookingOriginFromQuickBreakdown(value: unknown): 'customer' | 'admin_quick_book' | 'assisted_chat' {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const pricingContext = (value as { pricingContext?: unknown }).pricingContext;
    if (pricingContext === 'assisted_chat') return 'assisted_chat';
  }
  return 'admin_quick_book';
}

function tyreCountFromSnapshot(priceSnapshot: unknown, fallback: number | null | undefined): number | null {
  return (totalTyreLineQuantity(extractCanonicalTyreLines(priceSnapshot)) || fallback) ?? null;
}

export async function GET(request: Request) {
  const user = await getMobileAdminUser(request);
  if (!user) return unauthorizedResponse();

  const url = new URL(request.url);
  const { page, perPage, offset } = parsePageParams(url, { page: 1, perPage: 25, maxPerPage: 100 });

  const status = url.searchParams.get('status') || '';
  const search = url.searchParams.get('search') || '';
  const sourceApp = normalizeProjectSourceApp(url.searchParams.get('sourceApp'));
  const dateFrom = url.searchParams.get('dateFrom') || '';
  const dateTo = url.searchParams.get('dateTo') || '';
  // Type and visit-day filters. The visit day is a London calendar day (YYYY-MM-DD).
  const bookingType = url.searchParams.get('bookingType') || '';
  const scheduledFrom = url.searchParams.get('scheduledFrom') || '';
  const scheduledTo = url.searchParams.get('scheduledTo') || '';
  if ((scheduledFrom && !isRouteDate(scheduledFrom)) || (scheduledTo && !isRouteDate(scheduledTo))) {
    return NextResponse.json({ error: 'scheduledFrom and scheduledTo must be YYYY-MM-DD' }, { status: 400 });
  }
  const byVisitDay = Boolean(scheduledFrom || scheduledTo);
  // "Today" in the app: made on this London day, or with the visit on it.
  const day = url.searchParams.get('day') || '';
  if (day && !isRouteDate(day)) {
    return NextResponse.json({ error: 'day must be YYYY-MM-DD' }, { status: 400 });
  }

  const conditions = [];

  if (status && status !== 'all') {
    conditions.push(eq(bookings.status, status));
  }

  if (sourceApp && sourceApp !== 'all') {
    conditions.push(eq(bookings.sourceApp, sourceApp));
  }

  if (search) {
    const term = `%${search}%`;
    // Only a search that looks like a phone number (not a ref like TYR-2026-…):
    // its last 9 digits match 07700 900123, +447700900123 and 447700900123 alike.
    const searchDigits = /^[+\d\s().-]+$/.test(search.trim()) ? search.replace(/[^0-9]/g, '').slice(-9) : '';
    conditions.push(
      or(
        ilike(bookings.refNumber, term),
        ilike(bookings.externalReference, term),
        ilike(bookings.sourceLabel, term),
        ilike(bookings.customerName, term),
        ilike(bookings.customerEmail, term),
        ilike(bookings.customerPhone, term),
        // A number typed any way (07…, +44 7…, with spaces) finds the booking.
        ...(searchDigits.length >= 6
          ? [sql`regexp_replace(${bookings.customerPhone}, '[^0-9]', '', 'g') LIKE ${`%${searchDigits}%`}`]
          : []),
        exists(
          db
            .select({ one: sql`1` })
            .from(bookingTyres)
            .innerJoin(tyreProducts, eq(bookingTyres.tyreId, tyreProducts.id))
            .where(and(eq(bookingTyres.bookingId, bookings.id), ilike(tyreProducts.sizeDisplay, term))),
        ),
      ),
    );
  }

  if (dateFrom) {
    conditions.push(gte(bookings.createdAt, new Date(dateFrom)));
  }

  if (dateTo) {
    const end = new Date(dateTo);
    end.setHours(23, 59, 59, 999);
    conditions.push(lte(bookings.createdAt, end));
  }

  if (bookingType === 'emergency' || bookingType === 'scheduled') conditions.push(eq(bookings.bookingType, bookingType));
  if (scheduledFrom) conditions.push(gte(bookings.scheduledAt, londonDayRange(scheduledFrom).from));
  if (scheduledTo) conditions.push(lt(bookings.scheduledAt, londonDayRange(scheduledTo).to));
  if (day) {
    const range = londonDayRange(day);
    conditions.push(or(
      and(gte(bookings.createdAt, range.from), lt(bookings.createdAt, range.to)),
      and(gte(bookings.scheduledAt, range.from), lt(bookings.scheduledAt, range.to)),
      // A job made late the day before and still under way stays on the list past midnight.
      and(
        inArray(bookings.status, ['assigned', 'driver_assigned', 'en_route', 'arrived', 'on_site', 'in_progress']),
        gte(bookings.createdAt, new Date(range.from.getTime() - 24 * 60 * 60 * 1000)),
        lt(bookings.createdAt, range.to),
      ),
    ));
  }
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, countRows] = await Promise.all([
    db
      .select({
        id: bookings.id,
        refNumber: bookings.refNumber,
        sourceApp: bookings.sourceApp,
        sourceLabel: bookings.sourceLabel,
        externalReference: bookings.externalReference,
        status: bookings.status,
        bookingType: bookings.bookingType,
        serviceType: bookings.serviceType,
        customerName: bookings.customerName,
        customerPhone: bookings.customerPhone,
        customerEmail: bookings.customerEmail,
        scheduledAt: bookings.scheduledAt,
        totalAmount: bookings.totalAmount,
        createdAt: bookings.createdAt,
        driverId: bookings.driverId,
        quantity: bookings.quantity,
        priceSnapshot: bookings.priceSnapshot,
        customerLat: bookings.lat,
        customerLng: bookings.lng,
        driverName: users.name,
        driverLat: drivers.currentLat,
        driverLng: drivers.currentLng,
        driverIsOnline: drivers.isOnline,
        driverStatus: drivers.status,
        driverLocationAt: drivers.locationAt,
        quickBookingId: quickBookings.id,
        quickBookingPriceBreakdown: quickBookings.priceBreakdown,
        utmMedium: bookings.utmMedium,
        gclid: bookings.gclid,
        utmCampaign: bookings.utmCampaign,
        notes: bookings.notes,
        hasPreOrderItems: bookings.hasPreOrderItems,
        paymentType: bookings.paymentType,
        subtotal: bookings.subtotal,
        vatAmount: bookings.vatAmount,
        depositAmountPence: bookings.depositAmountPence,
        remainingBalancePence: bookings.remainingBalancePence,
        depositPaidAt: bookings.depositPaidAt,
        stripePiId: bookings.stripePiId,
        stripeDepositPiId: bookings.stripeDepositPiId,
      })
      .from(bookings)
      .leftJoin(drivers, eq(bookings.driverId, drivers.id))
      .leftJoin(users, eq(drivers.userId, users.id))
      .leftJoin(quickBookings, eq(quickBookings.bookingId, bookings.id))
      .where(whereClause)
      .orderBy(...(day
        // Jobs still going first, finished ones after; each in the order of the day.
        ? [
            asc(sql`CASE WHEN ${bookings.status} IN ('completed', 'cancelled', 'refunded', 'refunded_partial', 'cancelled_refund_pending') THEN 1 ELSE 0 END`),
            asc(sql`coalesce(${bookings.scheduledAt}, ${bookings.createdAt})`),
            asc(bookings.refNumber),
          ]
        : byVisitDay ? [asc(bookings.scheduledAt), asc(bookings.refNumber)] : [desc(bookings.createdAt)]))
      .limit(perPage)
      .offset(offset),
    db.select({ count: sql<number>`count(*)::int` }).from(bookings).where(whereClause),
  ]);

  const totalCount = Number(countRows[0]?.count || 0);
  const payments = await getBookingPaymentSummaryMap(
    rows.map((booking) => ({
      id: booking.id,
      refNumber: booking.refNumber,
      status: booking.status,
      paymentType: booking.paymentType,
      totalAmount: booking.totalAmount?.toString() ?? null,
      subtotal: booking.subtotal?.toString() ?? null,
      vatAmount: booking.vatAmount?.toString() ?? null,
      depositAmountPence: booking.depositAmountPence,
      remainingBalancePence: booking.remainingBalancePence,
      depositPaidAt: booking.depositPaidAt,
      stripePiId: booking.stripePiId,
      stripeDepositPiId: booking.stripeDepositPiId,
    })),
  );

  return NextResponse.json({
    items: rows.map((booking) => {
      const customerLat = toNumber(booking.customerLat);
      const customerLng = toNumber(booking.customerLng);
      const driverLat = toNumber(booking.driverLat);
      const driverLng = toNumber(booking.driverLng);
      const outboundMinutes =
        customerLat != null && customerLng != null && driverLat != null && driverLng != null
          ? estimateUrbanDriveMinutesFromMiles(
              haversineDistanceMiles(
                { lat: driverLat, lng: driverLng },
                { lat: customerLat, lng: customerLng },
              ),
            )
          : null;
      const returnMinutes =
        customerLat != null && customerLng != null
          ? estimateUrbanDriveMinutesFromMiles(
              haversineDistanceMiles(
                { lat: customerLat, lng: customerLng },
                { lat: GARAGE_LOCATION.lat, lng: GARAGE_LOCATION.lng },
              ),
            )
          : null;
      const bookingOrigin = booking.quickBookingId
        ? bookingOriginFromQuickBreakdown(booking.quickBookingPriceBreakdown)
        : 'customer';
      const tyreCount = tyreCountFromSnapshot(booking.priceSnapshot, booking.quantity);

      return {
        id: booking.id,
        refNumber: booking.refNumber,
        sourceApp: booking.sourceApp,
        sourceLabel: booking.sourceLabel,
        externalReference: booking.externalReference,
        status: booking.status,
        bookingType: booking.bookingType,
        serviceType: booking.serviceType,
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        customerEmail: booking.customerEmail,
        scheduledAt: booking.scheduledAt?.toISOString() ?? null,
        totalAmount: booking.totalAmount.toString(),
        createdAt: booking.createdAt?.toISOString() ?? null,
        driverId: booking.driverId,
        driverName: booking.driverName ?? null,
        utmMedium: booking.utmMedium ?? null,
        gclid: booking.gclid ?? null,
        utmCampaign: booking.utmCampaign ?? null,
        specialOrder: isSpecialOrder(booking),
        adSource: adSourceLabel({ gclid: booking.gclid, utmMedium: booking.utmMedium, utmCampaign: booking.utmCampaign, notes: booking.notes }),
        paymentState: payments.get(booking.id)?.state ?? null,
        paymentLabel: payments.get(booking.id)?.label ?? null,
        paymentTone: payments.get(booking.id)?.tone ?? null,
        bookingOrigin,
        isCustomerOriginated: bookingOrigin === 'customer',
        driverSituation: calculateDriverSituation({
          jobRef: booking.refNumber,
          driverId: booking.driverId ?? null,
          bookingStatus: booking.status,
          driverIsOnline: booking.driverIsOnline ?? false,
          driverStatus: booking.driverStatus ?? null,
          lastLocationAt: booking.driverLocationAt ?? null,
          outboundMinutes,
          returnMinutes,
          serviceType: booking.serviceType,
          tyreCount,
          paymentStatus: null,
          returnEstimateAvailable: returnMinutes != null,
          routeAvailable: outboundMinutes != null,
          garageConfigured: true,
        }),
      };
    }),
    page,
    perPage,
    totalCount,
    totalPages: Math.ceil(totalCount / perPage),
  });
}
