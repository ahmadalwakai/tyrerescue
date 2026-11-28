import { createHash } from 'crypto';
import { NextResponse } from 'next/server';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { SignJWT, jwtVerify } from 'jose';

import { getOutboundUrl } from '@/lib/config/site';
import { db } from '@/lib/db';
import { bookings, users } from '@/lib/db/schema';
import { issueAccountRecoveryToken } from '@/lib/auth/account-recovery';
import { createNotificationAndSend } from '@/lib/email/resend';
import { verifyEmail, welcome } from '@/lib/email/templates';
import { authMobile, signMobileToken } from '@/lib/auth';
import { serverSigningSecret } from '@/lib/auth/mobile-token';
import { getBookingPaymentSummary, isPaymentFullySettledForInvoice } from '@/lib/payments/payment-summary';
import {
  formatTyreDisplayLine,
  resolveBookingTyreDisplay,
  totalTyreLineQuantity,
} from '@/lib/bookings/tyre-line-display';

const CUSTOMER_BOOKING_STATUSES = [
  'paid',
  'driver_assigned',
  'en_route',
  'arrived',
  'in_progress',
  'completed',
  'awaiting_payment',
  'payment_failed',
  'cancelled',
] as const;

const INVOICEABLE_BOOKING_STATUSES = [
  'paid',
  'driver_assigned',
  'en_route',
  'arrived',
  'in_progress',
  'completed',
] as const;


export interface CustomerMobileUser {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  role: string;
  emailVerified?: boolean | null;
  customerSessionVersion?: number;
}

export interface CustomerMobileBooking {
  bookingId: string;
  refNumber: string;
  status: string;
  bookingType: string;
  serviceType: string;
  addressLine: string;
  totalAmount: number;
  tyreSizeDisplay: string | null;
  tyreLines: string[];
  tyreQuantity: number | null;
  vehicleReg: string | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  scheduledAt: string | null;
  createdAt: string | null;
  invoiceDownloadToken: string | null;
}

export async function getCustomerMobileUser(request: Request): Promise<CustomerMobileUser | null> {
  const session = await authMobile(request);
  if (!session?.user?.id || session.user.role !== 'customer') return null;

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      phone: users.phone,
      role: users.role,
      emailVerified: users.emailVerified,
      customerSessionVersion: users.customerSessionVersion,
    })
    .from(users)
    .where(and(eq(users.id, session.user.id), eq(users.role, 'customer'),
      isNull(users.customerSuspendedAt), eq(users.customerSessionVersion, session.user.sessionVersion ?? 0)))
    .limit(1);

  return user ?? null;
}

export function unauthorizedResponse() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

export async function buildCustomerSessionPayload(user: CustomerMobileUser) {
  const token = await signMobileToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: 'customer',
    sessionVersion: user.customerSessionVersion ?? 0,
  });

  return {
    token,
    profile: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      emailVerified: user.emailVerified === true,
    },
    bookings: await listCustomerMobileBookings(user.id),
  };
}

export async function listCustomerMobileBookings(userId: string): Promise<CustomerMobileBooking[]> {
  const rows = await db
    .select({
      id: bookings.id,
      refNumber: bookings.refNumber,
      customerEmail: bookings.customerEmail,
      status: bookings.status,
      bookingType: bookings.bookingType,
      serviceType: bookings.serviceType,
      addressLine: bookings.addressLine,
      totalAmount: bookings.totalAmount,
      subtotal: bookings.subtotal,
      vatAmount: bookings.vatAmount,
      paymentType: bookings.paymentType,
      depositAmountPence: bookings.depositAmountPence,
      remainingBalancePence: bookings.remainingBalancePence,
      depositPaidAt: bookings.depositPaidAt,
      stripePiId: bookings.stripePiId,
      stripeDepositPiId: bookings.stripeDepositPiId,
      tyreSizeDisplay: bookings.tyreSizeDisplay,
      quantity: bookings.quantity,
      priceSnapshot: bookings.priceSnapshot,
      vehicleReg: bookings.vehicleReg,
      vehicleMake: bookings.vehicleMake,
      vehicleModel: bookings.vehicleModel,
      scheduledAt: bookings.scheduledAt,
      createdAt: bookings.createdAt,
    })
    .from(bookings)
    .where(eq(bookings.userId, userId))
    .orderBy(desc(bookings.createdAt));

  return Promise.all(
    rows.map(async (row) => {
      const paymentSummary = await getBookingPaymentSummary({
        id: row.id,
        refNumber: row.refNumber,
        status: row.status,
        paymentType: row.paymentType,
        totalAmount: row.totalAmount.toString(),
        subtotal: row.subtotal.toString(),
        vatAmount: row.vatAmount.toString(),
        depositAmountPence: row.depositAmountPence,
        remainingBalancePence: row.remainingBalancePence,
        depositPaidAt: row.depositPaidAt,
        stripePiId: row.stripePiId,
        stripeDepositPiId: row.stripeDepositPiId,
      });
      const canDownloadInvoice =
        isInvoiceableBookingStatus(row.status) &&
        isPaymentFullySettledForInvoice(paymentSummary, row.status);
      const tyreDisplay = resolveBookingTyreDisplay({
        priceSnapshot: row.priceSnapshot,
        tyreSizeDisplay: row.tyreSizeDisplay,
        quantity: row.quantity,
      });
      const tyreQuantity = totalTyreLineQuantity(tyreDisplay.lines) || row.quantity || null;

      return {
        bookingId: row.id,
        refNumber: row.refNumber,
        status: row.status,
        bookingType: row.bookingType,
        serviceType: row.serviceType,
        addressLine: row.addressLine,
        totalAmount: Number(row.totalAmount),
        tyreSizeDisplay: tyreDisplay.lines[0]?.size ?? row.tyreSizeDisplay,
        tyreLines: tyreDisplay.lines.map(formatTyreDisplayLine),
        tyreQuantity,
        vehicleReg: row.vehicleReg,
        vehicleMake: row.vehicleMake,
        vehicleModel: row.vehicleModel,
        scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
        createdAt: row.createdAt ? row.createdAt.toISOString() : null,
        invoiceDownloadToken: canDownloadInvoice
          ? await signCustomerInvoiceToken({
              bookingId: row.id,
              refNumber: row.refNumber,
              email: row.customerEmail,
            })
          : null,
      };
    }),
  );
}

export async function linkUnclaimedBookingsForEmail(userId: string, email: string, sessionVersion?: number) {
  const normalizedEmail = email.trim().toLowerCase();

  const [verifiedUser] = await db.select({ id: users.id }).from(users).where(and(
    eq(users.id, userId), eq(users.role, 'customer'), eq(users.emailVerified, true),
    isNull(users.customerSuspendedAt),
    sessionVersion === undefined ? undefined : eq(users.customerSessionVersion, sessionVersion),
    sql`lower(${users.email}) = ${normalizedEmail}`,
  )).limit(1);
  if (!verifiedUser) return;

  await db
    .update(bookings)
    .set({ userId, updatedAt: new Date() })
    .where(
      and(
        isNull(bookings.userId),
        sql`lower(${bookings.customerEmail}) = ${normalizedEmail}`,
        // Re-check verification in the update itself so registration, stale
        // sessions and a concurrently changed email can never claim history.
        sql`exists (select 1 from ${users} where ${users.id} = ${userId}
          and ${users.role} = 'customer' and ${users.emailVerified} = true
          and ${users.customerSuspendedAt} IS NULL
          ${sessionVersion === undefined ? sql`` : sql`and ${users.customerSessionVersion} = ${sessionVersion}`}
          and lower(${users.email}) = ${normalizedEmail})`,
      ),
    );
}

export async function sendCustomerVerification(
  user: { id: string; name: string; email: string },
  options: { includeWelcome?: boolean } = {},
): Promise<boolean> {
  const verifyToken = uuidv4();
  const tokenHash = createHash('sha256').update(verifyToken).digest('hex');
  const tokenOwner = await issueAccountRecoveryToken('verification', user.id, user.email, tokenHash);
  if (!tokenOwner) return false;

  const verifyUrl = `${getOutboundUrl()}/verify-email/${verifyToken}`;

  if (options.includeWelcome !== false) try {
    const welcomeEmail = welcome({
      name: user.name || 'Customer',
      verifyUrl,
    });

    await createNotificationAndSend({
      to: user.email,
      subject: welcomeEmail.subject,
      html: welcomeEmail.html,
      type: 'welcome',
      userId: user.id,
    });
  } catch (err) {
    console.error('[mobile-customer] welcome email failed:', err);
  }

  try {
    const verifyEmailContent = verifyEmail({
      name: user.name || 'Customer',
      verifyUrl,
    });

    const result = await createNotificationAndSend({
      to: user.email,
      subject: verifyEmailContent.subject,
      html: verifyEmailContent.html,
      type: 'verify-email',
      userId: user.id,
    });
    return result.success;
  } catch {
    console.error('[mobile-customer] verification email failed');
    return false;
  }
}

export function isCustomerVisibleBookingStatus(status: string) {
  return CUSTOMER_BOOKING_STATUSES.includes(status as (typeof CUSTOMER_BOOKING_STATUSES)[number]);
}

export function isInvoiceableBookingStatus(status: string) {
  return INVOICEABLE_BOOKING_STATUSES.includes(status as (typeof INVOICEABLE_BOOKING_STATUSES)[number]);
}

export async function signCustomerInvoiceToken(input: {
  bookingId: string;
  refNumber: string;
  email: string;
}) {
  return new SignJWT({
    purpose: 'customer_invoice',
    bookingId: input.bookingId,
    refNumber: input.refNumber,
    email: input.email.toLowerCase(),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('2h')
    .setSubject(input.bookingId)
    .sign(serverSigningSecret());
}

export async function verifyCustomerInvoiceToken(token: string) {
  const { payload } = await jwtVerify(token, serverSigningSecret(), { algorithms: ['HS256'] });
  if (payload.purpose !== 'customer_invoice') {
    throw new Error('Invalid token purpose');
  }
  return payload as {
    purpose: 'customer_invoice';
    bookingId: string;
    refNumber: string;
    email: string;
    sub: string;
  };
}
