import { hasZeptoMail, hasResend, getPrimaryProvider } from './config';
import { ZeptoMailProvider } from './providers/zeptomail';
import { ResendProvider } from './providers/resend';
import { validateRecipientEmail } from './validate-recipient';
import type { EmailOptions, EmailProviderResult, EmailProviderName, EmailSender } from './types';

/**
 * Email sender: ZeptoMail, with Resend as the backup for senders that ask for it.
 * No database writes — callers handle notification tracking.
 */

// Lazy singletons — only created when first needed
let zeptoMailProvider: ZeptoMailProvider | null = null;
let resendProvider: ResendProvider | null = null;

function getZeptoMail(): ZeptoMailProvider {
  if (!zeptoMailProvider) zeptoMailProvider = new ZeptoMailProvider();
  return zeptoMailProvider;
}

function getResend(): ResendProvider {
  if (!resendProvider) resendProvider = new ResendProvider();
  return resendProvider;
}

/** @internal Reset cached provider singletons (for tests only) */
export function _resetProviders() {
  zeptoMailProvider = null;
  resendProvider = null;
}

export interface FallbackEmailResult extends EmailProviderResult {
  attemptedProviders: EmailProviderName[];
  fallbackUsed: boolean;
  /** No provider was asked: the address is a placeholder or not an address. */
  recipientBlocked?: boolean;
}

// Retry policy for transient failures, with a bounded wait for provider throttling.
// Tuned to recover from brief upstream blips without delaying API responses too long.
const MAX_RETRIES = 2; // total attempts = 1 + MAX_RETRIES = 3
const RETRY_BACKOFF_MS = [500, 1500] as const;
const MAX_INLINE_RETRY_DELAY_MS = 2000;

async function sendWithRetry(
  provider: EmailSender,
  label: string,
  options: EmailOptions,
): Promise<EmailProviderResult> {
  let result = await provider.send(options);
  let attempt = 0;

  while (!result.success && result.retriable && attempt < MAX_RETRIES) {
    const wait = Math.max(RETRY_BACKOFF_MS[attempt] ?? 1500, result.retryAfterMs ?? 0);
    if (wait > MAX_INLINE_RETRY_DELAY_MS) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    attempt++;
    console.warn(
      `[email] ${label} send failed (attempt ${attempt}/${MAX_RETRIES + 1}), retrying: ${result.error}`,
    );
    result = await provider.send(options);
  }

  return result;
}

/**
 * Send email via ZeptoMail with retry on transient failures.
 *
 * Resend takes over only when the sender has a backup address, RESEND_API_KEY is
 * set, and ZeptoMail is known not to have sent the message: it rejected it, could
 * not be reached or is not configured. After a timeout the message may already be
 * on its way, so it is not sent a second time.
 *
 * يتحقق من صحة جميع عناوين المستلمين قبل أي طلب إلى مزوّد البريد.
 * إذا كان أي عنوان غير صالح (فارغ، وهمي، أو غير مُنسَّق)، يُرفض الإرسال فوراً.
 */
export async function sendWithFallback(
  options: EmailOptions
): Promise<FallbackEmailResult> {
  // التحقق من جميع عناوين المستلمين قبل الاتصال بمزوّد البريد
  const recipients = Array.isArray(options.to) ? options.to : [options.to];
  for (const addr of recipients) {
    const check = validateRecipientEmail(addr);
    if (!check.ok) {
      console.warn(`[email] Blocked send to invalid recipient: ${check.reason}`);
      return {
        success: false,
        provider: 'zeptomail',
        error: `Recipient email blocked: ${check.reason}`,
        attemptedProviders: [],
        fallbackUsed: false,
        recipientBlocked: true,
      };
    }
  }

  const zeptoMailAvailable = Boolean(getPrimaryProvider()) && hasZeptoMail;
  const backupAvailable = Boolean(options.sender?.backup) && hasResend;
  const attemptedProviders: EmailProviderName[] = [];
  let primaryError: string | undefined;

  if (zeptoMailAvailable) {
    attemptedProviders.push('zeptomail');
    const result = await sendWithRetry(getZeptoMail(), 'ZeptoMail', options);
    if (result.success || result.mayHaveSent || !backupAvailable) {
      return { ...result, attemptedProviders, fallbackUsed: false };
    }
    primaryError = result.error;
  } else if (!backupAvailable) {
    return {
      success: false,
      provider: 'zeptomail',
      error: 'No email provider configured (ZeptoMail API key not set)',
      attemptedProviders,
      fallbackUsed: false,
    };
  }

  console.warn(
    `[email] ZeptoMail did not send (${primaryError ?? 'not configured'}), using the Resend backup`,
  );
  attemptedProviders.push('resend');
  const result = await sendWithRetry(getResend(), 'Resend', options);

  return {
    ...result,
    // Keep both reasons, so the notification record shows why each provider failed.
    error: result.success ? undefined : [primaryError, result.error].filter(Boolean).join('; '),
    attemptedProviders,
    fallbackUsed: true,
  };
}
