/**
 * Email facade — backward-compatible API surface.
 *
 * All 16+ call sites import from '@/lib/email/resend'.
 * This module keeps those imports working while routing through
 * the provider-agnostic orchestrator (sender.ts).
 *
 * Re-exports canonical types from types.ts for convenience.
 */

import { db } from '@/lib/db';
import { notifications } from '@/lib/db/schema';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { sendWithFallback } from './sender';
import type {
  EmailOptions as CanonicalEmailOptions,
  EmailResult as CanonicalEmailResult,
} from './types';

// Re-export the canonical types so existing `import { EmailOptions } from '@/lib/email/resend'` still works
export type EmailOptions = CanonicalEmailOptions;
export type EmailResult = CanonicalEmailResult;

/**
 * Send an email via the provider orchestrator (ZeptoMail).
 * On success: updates notifications table status to sent, records sent_at
 * On failure: increments attempts counter, records last_error, keeps status as failed
 * No real address (a phone booking's placeholder): recorded as skipped, since
 * nothing could have been sent and a retry cannot help.
 */
export async function sendEmail(options: EmailOptions): Promise<EmailResult> {
  const result = await sendWithFallback(options);

  // Update notification record if one was attached
  if (options.notificationId) {
    const [existing] = await db
      .select({ attempts: notifications.attempts })
      .from(notifications)
      .where(eq(notifications.id, options.notificationId))
      .limit(1);

    if (result.success) {
      await db
        .update(notifications)
        .set({
          status: 'sent',
          sentAt: new Date(),
          lastError: null,
          attempts: (existing?.attempts ?? 0) + 1,
        })
        .where(eq(notifications.id, options.notificationId));
    } else {
      await db
        .update(notifications)
        .set({
          status: result.recipientBlocked ? 'skipped' : 'failed',
          lastError: result.error ?? 'Unknown error',
          attempts: (existing?.attempts ?? 0) + 1,
        })
        .where(eq(notifications.id, options.notificationId));
    }
  }

  return {
    success: result.success,
    messageId: result.messageId,
    error: result.error,
    mayHaveSent: result.mayHaveSent,
  };
}

export interface CreateNotificationAndSendOptions {
  to: string;
  subject: string;
  html: string;
  type: string;
  userId?: string | null;
  bookingId?: string | null;
  text?: string;
  attachments?: EmailOptions['attachments'];
  /** The brand the email goes out as. Omitted: Tyre Rescue. */
  sender?: EmailOptions['sender'];
}

/**
 * Create a notification record and send the email
 * Used for all booking-related emails so every send attempt is logged
 */
export async function createNotificationAndSend(
  options: CreateNotificationAndSendOptions
): Promise<EmailResult & { notificationId: string }> {
  // Insert notification with pending status
  const [notification] = await db
    .insert(notifications)
    .values({
      userId: options.userId || null,
      bookingId: options.bookingId || null,
      type: options.type,
      channel: 'email',
      status: 'pending',
      attempts: 0,
    })
    .returning({ id: notifications.id });

  // Send the email with notification tracking
  const result = await sendEmail({
    to: options.to,
    subject: options.subject,
    html: options.html,
    text: options.text,
    notificationId: notification.id,
    attachments: options.attachments,
    sender: options.sender,
  });

  return {
    ...result,
    notificationId: notification.id,
  };
}

/** A pending claim older than this is treated as a crashed worker. */
const EMAIL_CLAIM_STALE_MS = 10 * 60 * 1000;

/**
 * Send a booking-related email at most once per (bookingId, type).
 *
 * Used by the confirm route, the Stripe webhook and payment recovery, which
 * can run at the same moment for one booking.
 *
 * Idempotency model (claim, then send):
 *   1. Insert a `pending` notification row: this worker's claim.
 *   2. Look at the other live rows for (bookingId, type). Any `sent` row, or
 *      a fresh `pending` row created earlier (ties broken by id), wins.
 *   3. A losing claim is marked `skipped`; only the winner sends.
 * Every worker sees the same rows once its own claim is written, so exactly
 * one of two concurrent workers sends. A failed send leaves `failed`, which
 * does not block a later retry.
 */
export async function sendBookingEmailOnce(
  options: CreateNotificationAndSendOptions & { bookingId: string },
): Promise<
  | (EmailResult & { notificationId: string; skipped: false })
  | { success: true; skipped: true; reason: string }
> {
  const [claim] = await db
    .insert(notifications)
    .values({
      userId: options.userId || null,
      bookingId: options.bookingId,
      type: options.type,
      channel: 'email',
      status: 'pending',
      attempts: 0,
    })
    .returning({ id: notifications.id, createdAt: notifications.createdAt });

  const others = await db
    .select({ id: notifications.id, status: notifications.status, createdAt: notifications.createdAt })
    .from(notifications)
    .where(
      and(
        eq(notifications.bookingId, options.bookingId),
        eq(notifications.type, options.type),
        inArray(notifications.status, ['pending', 'sent']),
        ne(notifications.id, claim.id),
      ),
    );

  const claimTime = claim.createdAt?.getTime() ?? Date.now();
  const winner = others.find((row) => {
    if (row.status === 'sent') return true;
    const rowTime = row.createdAt?.getTime() ?? 0;
    if (Date.now() - rowTime > EMAIL_CLAIM_STALE_MS) return false;
    return rowTime < claimTime || (rowTime === claimTime && row.id < claim.id);
  });

  if (winner) {
    await db.update(notifications).set({ status: 'skipped' }).where(eq(notifications.id, claim.id));
    console.log(
      `[email] Skipping ${options.type} for booking ${options.bookingId} — handled by notification ${winner.id}`,
    );
    return { success: true, skipped: true, reason: winner.status === 'sent' ? 'already-sent' : 'in-progress' };
  }

  const result = await sendEmail({
    to: options.to,
    subject: options.subject,
    html: options.html,
    text: options.text,
    notificationId: claim.id,
    attachments: options.attachments,
    sender: options.sender,
  });

  if (result.success) {
    console.log(
      `[email] Sent ${options.type} for booking ${options.bookingId} (notification ${claim.id}, messageId ${result.messageId ?? 'n/a'})`,
    );
  } else {
    console.error(
      `[email] Failed to send ${options.type} for booking ${options.bookingId} (notification ${claim.id}): ${result.error ?? 'unknown error'}`,
    );
  }

  return { ...result, notificationId: claim.id, skipped: false };
}

export async function sendEmailWithRetry(
  options: EmailOptions,
  maxAttempts: number = 3
): Promise<EmailResult & { attempts: number }> {
  let attempts = 0;
  let lastError: string | undefined;

  while (attempts < maxAttempts) {
    attempts++;

    const result = await sendEmail(options);

    if (result.success) {
      return { ...result, attempts };
    }

    lastError = result.error;

    // Don't retry on the last attempt
    if (attempts < maxAttempts) {
      // Exponential backoff: 1s, 2s, 4s...
      const delay = Math.pow(2, attempts - 1) * 1000;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  return {
    success: false,
    error: lastError || 'Max retry attempts reached',
    attempts,
  };
}
