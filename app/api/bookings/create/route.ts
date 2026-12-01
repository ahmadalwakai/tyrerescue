import { after, NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthorizedProjectCaller } from '@/lib/integrations/project-auth';
import { createAdminNotification } from '@/lib/notifications';
import { sendUrgentBookingTopicPush } from '@/lib/notifications/urgent-booking-push';
import {
  bookings,
  bookingTyres,
  bookingStatusHistory,
  tyreProducts,
} from '@/lib/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { createPaymentIntent, StripePaymentConflict } from '@/lib/stripe';
import { generateRefNumber } from '@/lib/utils';
import { authMobile } from '@/lib/auth';
import { getCustomerBookingAccessToken, setCustomerBookingAccessCookie, signCustomerBookingAccessToken, verifyCustomerBookingAccessToken } from '@/lib/customer-booking-access';
import { v4 as uuidv4 } from 'uuid';
import type { PricingBreakdown } from '@/lib/pricing-engine';
import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import {
  parseQuoteTyreSelectionsSnapshot,
} from '@/lib/quote-snapshot';
import { validateScheduledSlotForBooking } from '@/lib/availability';
import {
  checkRateLimit,
  getClientIp,
  logSecurityRejection,
  RATE_LIMITS,
  rateLimitedResponse,
} from '@/lib/security';
import { recordPaymentEvent } from '@/lib/payments/payment-summary';
import { expireUnpaidCheckout } from '@/lib/bookings/expire-unpaid-checkout';
import { UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES } from '@/lib/bookings/unpaid-checkout';
import { getSourceAppForRequest } from '@/lib/config/site';
import {
  formatProjectReference,
  getProjectSource,
  TYRE_RESCUE_SOURCE_APP,
} from '@/lib/integrations/project-sources';

export const maxDuration = 60;

// Input validation schema
const createBookingSchema = z.object({
  quoteId: z.string().uuid(),
  customerName: z.string().min(1).max(255),
  customerEmail: z.string().email().max(255),
  customerPhone: z.string().min(10).max(20),
  tyrePhotoUrl: z.string().url().optional(),
  vehicleReg: z.string().max(10).optional(),
  vehicleMake: z.string().max(100).optional(),
  vehicleModel: z.string().max(100).optional(),
  tyreSizeDisplay: z.string().max(20).optional(),
  lockingNutStatus: z.enum(['has_key', 'no_key', 'standard']).optional(),
  notes: z.string().max(1000).optional(),
  createAccount: z.boolean().optional(),
  fulfillmentOption: z.enum(['delivery', 'fitting']).optional().nullable(),
  // UTM / attribution
  sourceApp: z.string().max(60).optional(),
  externalReference: z.string().max(120).optional(),
  externalRef: z.string().max(120).optional(),
  utm_source: z.string().max(100).optional(),
  utm_medium: z.string().max(100).optional(),
  utm_campaign: z.string().max(255).optional(),
  utm_term: z.string().max(255).optional(),
  utm_content: z.string().max(255).optional(),
  gclid: z.string().max(255).optional(),
  gbraid: z.string().max(255).optional(),
  wbraid: z.string().max(255).optional(),
  adUserDataConsent: z.enum(['granted', 'denied']).optional(),
  landing_page: z.string().max(500).optional(),
  referrer: z.string().max(500).optional(),
  paymentFlow: z.enum(['payment_intent', 'external_checkout']).optional().default('payment_intent'),
});

type CreateBookingRequest = z.infer<typeof createBookingSchema>;

interface CreateBookingResponse {
  bookingId: string;
  refNumber: string;
  stripeClientSecret: string | null;
  total: number;
  bookingAccessToken: string;
}

interface ErrorResponse {
  ok?: false;
  error: string;
  code: string;
  message?: string;
  details?: unknown;
  /** Set with BOOKING_ALREADY_PAID so the client can open the receipt. */
  refNumber?: string;
}

const SLOT_UNAVAILABLE_MESSAGE =
  'This time slot is no longer available. Please choose another time.';

function slotUnavailableResponse() {
  const body: ErrorResponse = {
    ok: false,
    error: SLOT_UNAVAILABLE_MESSAGE,
    code: 'SLOT_UNAVAILABLE',
    message: SLOT_UNAVAILABLE_MESSAGE,
  };
  return NextResponse.json(body, { status: 409 });
}

export async function POST(
  request: NextRequest
): Promise<NextResponse<CreateBookingResponse | ErrorResponse>> {
  // Per-IP rate limit. Booking creation triggers Stripe PaymentIntent creation
  // and DB writes — strictest limit applied here.
  const clientIp = getClientIp(request);
  const projectCaller = getAuthorizedProjectCaller(request);
  const rl = projectCaller
    ? await checkRateLimit(`booking-create:project:${projectCaller.app}`, RATE_LIMITS.projectBookingCreate)
    : await checkRateLimit(`booking-create:${clientIp}`, RATE_LIMITS.bookingCreate);
  if (!rl.ok) {
    logSecurityRejection({
      req: request,
      reason: 'rate_limited',
      route: '/api/bookings/create',
      status: 429,
      routeKey: 'booking-create',
    });
    return rateLimitedResponse(rl) as NextResponse<ErrorResponse>;
  }
  try {
    // Check for authenticated user (optional)
    const session = await authMobile(request);
    const userId = session?.user?.id;

    // Parse and validate request body
    const body = await request.json();
    const validation = createBookingSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        {
          error: 'Invalid request body',
          code: 'VALIDATION_ERROR',
          details: validation.error.flatten(),
        },
        { status: 400 }
      );
    }

    const data: CreateBookingRequest = validation.data;
    const explicitProjectSource =
      getProjectSource(data.sourceApp) ?? getProjectSource(data.utm_source);
    const requestProjectSource = getProjectSource(getSourceAppForRequest(request));
    const projectSource = explicitProjectSource ?? requestProjectSource;
    const externalReference =
      (data.externalReference ?? data.externalRef ?? '').trim() || null;
    const isProjectBooking =
      Boolean(projectSource) && projectSource?.app !== TYRE_RESCUE_SOURCE_APP;
    const sourceDisplay =
      projectSource && externalReference
        ? formatProjectReference(projectSource.label, externalReference)
        : null;

    // Retrieve quote from database with FOR UPDATE to prevent double-use
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const tx = drizzle(client);

      // Lock the quote row and check if it's valid
      const quoteResult = await client.query(
        `SELECT * FROM quotes WHERE id = $1 FOR UPDATE`,
        [data.quoteId]
      );

      if (quoteResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return NextResponse.json(
          {
            error: 'Quote not found. Please create a new quote.',
            code: 'QUOTE_EXPIRED',
          },
          { status: 400 }
        );
      }

      const quote = quoteResult.rows[0];

      // The quote is the idempotency token for public checkout. Repeating the
      // same request resumes its saved booking, price and inventory instead
      // of creating a second booking/payment after a canceled checkout.
      if (quote.used && typeof quote.metadata?.bookingId === 'string') {
        let [existing] = await tx.select().from(bookings)
          .where(eq(bookings.id, quote.metadata.bookingId)).limit(1);
        // This quote's booking is already paid: send the same customer to
        // their receipt. Answering "quote already used" here made the wizard
        // fetch a fresh price and let them pay for the same job twice.
        if (existing && existing.customerEmail.toLowerCase() === data.customerEmail.toLowerCase() &&
            existing.customerPhone === data.customerPhone &&
            ['paid', 'deposit_paid', 'driver_assigned', 'en_route', 'arrived', 'in_progress', 'completed'].includes(existing.status)) {
          await client.query('ROLLBACK');
          return NextResponse.json({ error: 'This booking is already paid.', code: 'BOOKING_ALREADY_PAID',
            refNumber: existing.refNumber }, { status: 409 });
        }
        if (existing && existing.customerEmail.toLowerCase() === data.customerEmail.toLowerCase() &&
            existing.customerPhone === data.customerPhone &&
            ['awaiting_payment', 'payment_failed'].includes(existing.status)) {
          const capability = getCustomerBookingAccessToken(request, existing.refNumber);
          if (existing.userId && existing.userId !== userId &&
            !(capability && await verifyCustomerBookingAccessToken(capability, existing))) {
            await client.query('ROLLBACK');
            return NextResponse.json({ error: 'This booking belongs to another account.', code: 'BOOKING_ACCESS_DENIED' }, { status: 403 });
          }
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`tyrerescue:payment:${existing.id}`]);
          [existing] = await tx.select().from(bookings).where(eq(bookings.id, existing.id)).limit(1);
          if (!existing || !['awaiting_payment', 'payment_failed'].includes(existing.status)) {
            await client.query('ROLLBACK');
            return NextResponse.json({ error: 'Payment is already being confirmed.', code: 'PAYMENT_REQUIRES_CHECK' }, { status: 409 });
          }
          // An expired quote's slot and stock hold may already belong to
          // someone else, so its checkout is never resumed. Close it safely
          // (Stripe first) and let the customer take a fresh quote.
          if (new Date() > new Date(quote.expires_at)) {
            await client.query('ROLLBACK');
            const outcome = await expireUnpaidCheckout(pool, {
              id: existing.id, ref_number: existing.refNumber, stripe_pi_id: existing.stripePiId,
            }, 'Quote expired before payment; customer asked for a fresh quote');
            if (outcome === 'recovered') {
              return NextResponse.json({ error: 'This booking is already paid.', code: 'BOOKING_ALREADY_PAID',
                refNumber: existing.refNumber }, { status: 409 });
            }
            if (outcome === 'inFlight') {
              return NextResponse.json({ error: 'Payment is already being confirmed.', code: 'PAYMENT_REQUIRES_CHECK' }, { status: 409 });
            }
            return NextResponse.json({ error: 'Quote has expired. Please create a new quote.', code: 'QUOTE_EXPIRED' }, { status: 400 });
          }
          let secret: string | null = null;
          let resumedIntent: { paymentIntentId: string; amountInPence: number } | null = null;
          if (data.paymentFlow === 'payment_intent') {
            const intent = await createPaymentIntent(Number(existing.totalAmount), {
              bookingId: existing.id, refNumber: existing.refNumber,
              customerEmail: existing.customerEmail, source: 'website',
            }, { existingStripeRef: existing.stripePiId });
            secret = intent.clientSecret;
            resumedIntent = intent;
            await tx.update(bookings).set({ stripePiId: intent.paymentIntentId, updatedAt: new Date() })
              .where(eq(bookings.id, existing.id));
          }
          const bookingAccessToken = await signCustomerBookingAccessToken({ bookingId: existing.id, refNumber: existing.refNumber });
          await client.query('COMMIT');
          if (resumedIntent) {
            // Mark it as a website checkout (deduplicated per intent), so the
            // unpaid-checkout expiry also covers a booking whose first payment
            // setup failed after commit.
            try {
              await recordPaymentEvent({
                bookingId: existing.id, bookingRef: existing.refNumber, eventType: 'link_created',
                paymentMethod: 'card_link', linkStatus: 'created', amountPence: resumedIntent.amountInPence,
                currency: 'gbp', stripePaymentIntentId: resumedIntent.paymentIntentId, source: 'public_booking',
                status: 'pending', metadata: { kind: 'public_booking_payment_intent', type: 'full', resumed: true },
              });
            } catch {
              // Ledger marker only; the booking and payment are already saved.
            }
          }
          return setCustomerBookingAccessCookie(NextResponse.json({ bookingId: existing.id, refNumber: existing.refNumber,
            stripeClientSecret: secret, total: Number(existing.totalAmount), bookingAccessToken }), existing.refNumber, bookingAccessToken);
        }
      }

      if (quote.booking_type === 'scheduled') {
        if (!quote.scheduled_at) {
          await client.query('ROLLBACK');
          return NextResponse.json(
            {
              error: 'Scheduled booking is missing a scheduled service time.',
              code: 'SCHEDULED_TIME_REQUIRED',
            },
            { status: 409 },
          );
        }

        const scheduledAt = new Date(quote.scheduled_at);
        let slotValidation = await validateScheduledSlotForBooking(scheduledAt);
        if (!slotValidation.ok) {
          await client.query('ROLLBACK');
          return slotUnavailableResponse();
        }

        // Serialize booking creation for this slot, then re-check live
        // occupancy so concurrent checkout attempts cannot oversubscribe it.
        await client.query(
          `SELECT id FROM availability_slots WHERE id = $1::uuid FOR UPDATE`,
          [slotValidation.slot.id],
        );

        slotValidation = await validateScheduledSlotForBooking(scheduledAt);
        if (!slotValidation.ok) {
          await client.query('ROLLBACK');
          return slotUnavailableResponse();
        }
      }

      // Check if quote has already been used
      if (quote.used) {
        await client.query('ROLLBACK');
        return NextResponse.json(
          {
            error: 'This quote has already been used. Please create a new quote.',
            code: 'QUOTE_EXPIRED',
          },
          { status: 400 }
        );
      }

      // Check if quote has expired
      const now = new Date();
      const expiresAt = new Date(quote.expires_at);

      if (now > expiresAt) {
        // Release the reservations and restore stock
        const parsedSnapshot = parseQuoteTyreSelectionsSnapshot(quote.tyre_selections);
        if (!parsedSnapshot.ok) {
          await client.query('ROLLBACK');
          return NextResponse.json(
            {
              error: 'Quote snapshot is invalid. Please request a new quote.',
              code: 'QUOTE_SNAPSHOT_INVALID',
              details: parsedSnapshot.error,
            },
            { status: 409 }
          );
        }

        await releaseQuoteReservations(client, quote.metadata?.reservationIds);

        // Mark quote as used (expired)
        await client.query(
          `UPDATE quotes SET used = true WHERE id = $1`,
          [data.quoteId]
        );

        await client.query('COMMIT');
        return NextResponse.json(
          {
            error: 'Quote has expired. Please create a new quote.',
            code: 'QUOTE_EXPIRED',
          },
          { status: 400 }
        );
      }

      // Parse quote data
      const parsedSnapshot = parseQuoteTyreSelectionsSnapshot(quote.tyre_selections);
      if (!parsedSnapshot.ok) {
        await client.query('ROLLBACK');
        return NextResponse.json(
          {
            error: 'Quote snapshot is invalid. Please request a new quote.',
            code: 'QUOTE_SNAPSHOT_INVALID',
            details: parsedSnapshot.error,
          },
          { status: 409 }
        );
      }

      const tyreSelections = parsedSnapshot.data!;
      const breakdown: PricingBreakdown = quote.breakdown;
      const fittingLocation =
        quote.metadata?.fittingLocation === 'shop'
          ? 'shop'
          : quote.metadata?.fittingLocation === 'mobile'
            ? 'mobile'
            : null;
      const hasPreOrderItems = tyreSelections.some(
        (s) => Boolean(s.isPreOrder),
      );

      // Verify stock is still available (double-check against race conditions)
      const tyreIds = tyreSelections.map((s) => s.tyreId);
      const tyres = await tx
        .select()
        .from(tyreProducts)
        .where(inArray(tyreProducts.id, tyreIds)).for('update');

      const tyreMap = new Map(tyres.map((t) => [t.id, t]));
      const stockErrors: string[] = [];

      for (const selection of tyreSelections) {
        const tyre = tyreMap.get(selection.tyreId);

        if (!tyre) {
          stockErrors.push(`Tyre no longer exists: ${selection.tyreId}`);
          continue;
        }

        if (selection.isPreOrder) continue;

        // Stock model: physical stock is unchanged at quote time.
        // Available = physical - active reservations (excluding ours).
        // Our quote already holds an unreleased reservation row (linked or unlinked
        // until the update later in this transaction), so the only safe check here
        // is that physical stock can still cover our requested quantity.
        const physical = tyre.stockNew ?? 0;
        if (physical < selection.quantity) {
          stockErrors.push(
            `${tyre.brand} ${tyre.pattern} is no longer available`
          );
        }
      }

      if (stockErrors.length > 0) {
        // Release reservations and restore stock
        await releaseQuoteReservations(client, quote.metadata?.reservationIds);

        // Mark quote as used
        await client.query(
          `UPDATE quotes SET used = true WHERE id = $1`,
          [data.quoteId]
        );

        await client.query('COMMIT');
        return NextResponse.json(
          {
            error: 'Some tyres are no longer available',
            code: 'STOCK_NO_LONGER_AVAILABLE',
            details: stockErrors,
          },
          { status: 400 }
        );
      }

      // Generate a booking reference that is not already taken. A clash
      // would otherwise abort the whole checkout with a unique-key error.
      let refNumber = generateRefNumber();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const taken = await client.query('SELECT 1 FROM bookings WHERE ref_number = $1 LIMIT 1', [refNumber]);
        if (taken.rows.length === 0) break;
        refNumber = generateRefNumber();
      }

      // Create the booking
      const bookingId = uuidv4();
      const totalQuantity = tyreSelections.reduce(
        (sum, s) => sum + s.quantity,
        0
      );
      const normalizedDistanceSource =
        quote.metadata?.distanceSource === 'driver'
          ? 'driver'
          : quote.metadata?.distanceSource
            ? 'garage'
            : null;

      await tx.insert(bookings).values({
        id: bookingId,
        refNumber,
        sourceApp: projectSource?.app ?? TYRE_RESCUE_SOURCE_APP,
        sourceLabel: projectSource?.label ?? 'Tyre Rescue',
        externalReference,
        userId: userId || null,
        status: 'awaiting_payment',
        bookingType: quote.booking_type,
        serviceType: quote.service_type,
        addressLine: quote.address_line,
        lat: quote.lat.toString(),
        lng: quote.lng.toString(),
        distanceMiles: quote.distance_miles.toString(),
        distanceSource: normalizedDistanceSource,
        quantity: totalQuantity,
        tyreSizeDisplay: data.tyreSizeDisplay || null,
        vehicleReg: data.vehicleReg || null,
        vehicleMake: data.vehicleMake || null,
        vehicleModel: data.vehicleModel || null,
        tyrePhotoUrl: data.tyrePhotoUrl || null,
        lockingNutStatus: data.lockingNutStatus || null,
        customerName: data.customerName,
        customerEmail: data.customerEmail.toLowerCase(),
        customerPhone: data.customerPhone,
        scheduledAt: quote.scheduled_at ? new Date(quote.scheduled_at) : null,
        priceSnapshot: breakdown,
        subtotal: breakdown.subtotal.toString(),
        vatAmount: breakdown.vatAmount.toString(),
        totalAmount: breakdown.total.toString(),
        quoteExpiresAt: expiresAt,
        notes: [sourceDisplay, data.notes || null, fittingLocation ? `Fitting location: ${fittingLocation}` : null]
          .filter(Boolean)
          .join('\n') || null,
        hasPreOrderItems,
        fulfillmentOption: data.fulfillmentOption ?? null,
        // UTM attribution
        utmSource: data.utm_source || projectSource?.app || null,
        utmMedium: data.utm_medium || (isProjectBooking ? 'integration' : null),
        utmCampaign: data.utm_campaign || (isProjectBooking ? projectSource?.campaign : null),
        utmTerm: data.utm_term || null,
        utmContent: data.utm_content || null,
        gclid: data.gclid || null,
        gbraid: data.gbraid || null,
        wbraid: data.wbraid || null,
        adUserDataConsent: data.adUserDataConsent ?? null,
        landingPage: data.landing_page || (isProjectBooking ? projectSource?.origin : null),
        referrer: data.referrer || (isProjectBooking ? projectSource?.origin : null),
      });

      // Create booking tyres entries
      for (const selection of tyreSelections) {
        const tyre = tyreMap.get(selection.tyreId);
        if (!tyre) {
          await client.query('ROLLBACK');
          return NextResponse.json(
            {
              error: `Tyre no longer exists: ${selection.tyreId}`,
              code: 'STOCK_NO_LONGER_AVAILABLE',
            },
            { status: 409 }
          );
        }

        await tx.insert(bookingTyres).values({
          id: uuidv4(),
          bookingId,
          tyreId: selection.tyreId,
          quantity: selection.quantity,
          unitPrice: selection.unitPrice.toFixed(2),
          service: selection.service,
        });
      }

      // Link this quote's reservations to the booking. Only target reservations
      // that are still unlinked (booking_id IS NULL) so we don't accidentally
      // grab reservations that belong to another in-flight quote/booking for
      // the same tyre.
      for (const selection of tyreSelections) {
        if (selection.isPreOrder) continue;
        // Claim only this quote's reservations. Legacy quotes did not store
        // IDs, so claim at most one exact tyre/quantity/expiry match.
        const ids = quote.metadata?.reservationIds;
        if (Array.isArray(ids) && ids.every((value: unknown) => typeof value === 'string')) {
          await client.query(`UPDATE inventory_reservations SET booking_id = $1
            WHERE id = ANY($2::uuid[]) AND tyre_id = $3 AND booking_id IS NULL AND released = false`,
            [bookingId, ids, selection.tyreId]);
        } else {
          await client.query(`UPDATE inventory_reservations SET booking_id = $1 WHERE id IN (
            SELECT id FROM inventory_reservations WHERE tyre_id = $2 AND quantity = $3
              AND expires_at = $4 AND booking_id IS NULL AND released = false LIMIT 1 FOR UPDATE)`,
            [bookingId, selection.tyreId, selection.quantity, expiresAt]);
        }
      }

      // The quote held the stock for 15 minutes, but this checkout stays
      // payable until the expiry cron closes it. Hold the tyres for that whole
      // window, or a second customer can be sold the same last tyre while the
      // first is still on the payment step.
      await client.query(
        `UPDATE inventory_reservations
            SET expires_at = GREATEST(expires_at, NOW() + make_interval(mins => $2::int))
          WHERE booking_id = $1 AND released = false`,
        [bookingId, UNPAID_CHECKOUT_EXPIRE_AFTER_MINUTES + 10],
      );

      // Record status history
      await tx.insert(bookingStatusHistory).values({
        id: uuidv4(),
        bookingId,
        fromStatus: null,
        toStatus: 'awaiting_payment',
        actorUserId: userId || null,
        actorRole: userId ? 'customer' : 'system',
        note: 'Booking created, awaiting payment',
      });

      // Mark quote as used
      await client.query(
        `UPDATE quotes SET used = true, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('bookingId', $2::text) WHERE id = $1`,
        [data.quoteId, bookingId]
      );

      const bookingAccessToken = await signCustomerBookingAccessToken({ bookingId, refNumber });
      await client.query('COMMIT');

      // Notify once for the newly committed booking, before payment. A resumed
      // quote returns above and does not schedule another alert. after() keeps
      // both notification promises within the serverless request lifetime.
      const bookingType = quote.booking_type === 'emergency' ? 'emergency' : 'scheduled';
      const scheduledAt = quote.scheduled_at ? new Date(quote.scheduled_at).toISOString() : null;
      after(async () => {
        const results = await Promise.allSettled([
          sendUrgentBookingTopicPush({
            bookingId,
            refNumber,
            bookingType,
            scheduledAt,
            sourceApp: projectSource?.app ?? TYRE_RESCUE_SOURCE_APP,
            urgent: isProjectBooking || bookingType === 'emergency',
            customerPhone: data.customerPhone,
            createdAt: new Date().toISOString(),
            title: isProjectBooking
              ? 'New project booking received'
              : bookingType === 'emergency'
                ? 'Emergency booking received'
                : 'Scheduled booking received',
            body: isProjectBooking
              ? sourceDisplay
                ? `${sourceDisplay} — ${data.customerName}`
                : `${projectSource?.label ?? 'Project'} booking — ${data.customerName}`
              : `${data.customerName} — ${refNumber} — awaiting payment`,
          }),
          createAdminNotification({
            type: 'booking.created',
            title: isProjectBooking ? 'New Booking' : bookingType === 'emergency' ? 'New Emergency Booking' : 'New Scheduled Booking',
            body: `Booking ${refNumber} — ${data.customerName} — ${data.customerPhone}`,
            entityType: 'booking',
            entityId: bookingId,
            link: `/admin/bookings/${refNumber}`,
            severity: 'info',
            createdBy: 'system',
            metadata: {
              refNumber,
              bookingType: String(quote.booking_type || ''),
              serviceType: String(quote.service_type || ''),
              scheduledAt,
              customerName: data.customerName,
              customerPhone: data.customerPhone,
              important: true,
              updateType: 'created',
              adminPath: `/admin/bookings/${refNumber}`,
            },
          }),
        ]);
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            console.error('[booking:create] notification failed', {
              bookingId,
              channel: index === 0 ? 'mobile_push' : 'internal',
            });
          }
        });
      });

      // The payment is created only after the booking is committed, so no
      // database locks are held during the Stripe call. If Stripe fails here
      // the booking stays awaiting payment and a retry of the same quote
      // resumes it and creates the payment.
      let clientSecret: string | null = null;
      let amountInPence: number | null = null;
      let stripePaymentIntentId: string | null = null;

      if (data.paymentFlow === 'payment_intent') {
        const paymentIntent = await createPaymentIntent(
          breakdown.total,
          {
            bookingId,
            refNumber,
            customerEmail: data.customerEmail,
            source: 'website',
          }
        );
        const expectedAmountPence = Math.round(Number(breakdown.total) * 100);
        if (paymentIntent.amountInPence !== expectedAmountPence) {
          return NextResponse.json(
            {
              error: 'Payment amount mismatch',
              code: 'PAYMENT_AMOUNT_MISMATCH',
            },
            { status: 500 },
          );
        }
        clientSecret = paymentIntent.clientSecret;
        amountInPence = paymentIntent.amountInPence;
        stripePaymentIntentId = paymentIntent.paymentIntentId;

        await tx
          .update(bookings)
          .set({ stripePiId: paymentIntent.paymentIntentId })
          .where(eq(bookings.id, bookingId));
      }

      if (data.paymentFlow === 'payment_intent' && amountInPence != null) {
        await recordPaymentEvent({
          bookingId,
          bookingRef: refNumber,
          eventType: 'link_created',
          paymentMethod: 'card_link',
          linkStatus: 'created',
          amountPence: amountInPence,
          currency: 'gbp',
          stripePaymentIntentId,
          source: 'public_booking',
          status: 'pending',
          metadata: { kind: 'public_booking_payment_intent', type: 'full' },
        });
      }

      return setCustomerBookingAccessCookie(NextResponse.json({
        bookingId,
        refNumber,
        stripeClientSecret: clientSecret,
        total: breakdown.total,
        bookingAccessToken,
      }), refNumber, bookingAccessToken);
    } catch (txError) {
      await client.query('ROLLBACK');
      throw txError;
    } finally {
      client.release();
      await pool.end();
    }
  } catch (error) {
    if (error instanceof StripePaymentConflict) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    console.error('Booking creation error:', error);
    return NextResponse.json(
      {
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      },
      { status: 500 }
    );
  }
}

/**
 * Release inventory reservations for an unused/expired quote.
 *
 * Quote-level reservations never deduct physical stock, so releasing them
 * just marks the reservation rows as released. No stock restoration here —
 * that only applies to paid bookings (see restoreBookingStock).
 */
async function releaseQuoteReservations(
  client: {
    query: (queryText: string, values?: unknown[]) => Promise<unknown>;
  },
  reservationIds: unknown,
) {
  if (Array.isArray(reservationIds) && reservationIds.length > 0 &&
      reservationIds.every((value) => typeof value === 'string')) {
    await client.query(
      `UPDATE inventory_reservations
          SET released = true
        WHERE id = ANY($1::uuid[])
          AND booking_id IS NULL
          AND released = false`,
      [reservationIds]
    );
  }
}
