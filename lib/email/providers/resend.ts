import { emailConfig } from '../config';
import type { EmailOptions, EmailProviderResult, EmailSender } from '../types';

/** Resend error names are machine codes such as `validation_error`. */
function errorName(payload: unknown): string | undefined {
  const name =
    payload !== null && typeof payload === 'object'
      ? (payload as Record<string, unknown>).name
      : undefined;
  return typeof name === 'string' && /^[a-z_]{3,60}$/.test(name) ? name : undefined;
}

/**
 * Resend provider — the backup for senders that carry a `backup` address.
 * Fetch-based, no SDK dependency. https://resend.com/docs/api-reference/emails/send-email
 */
export class ResendProvider implements EmailSender {
  async send(options: EmailOptions): Promise<EmailProviderResult> {
    const { apiKey, apiUrl } = emailConfig.resend;
    const backup = options.sender?.backup;

    if (!apiKey.trim() || !backup) {
      return {
        success: false,
        provider: 'resend',
        error: 'Resend is not configured for this sender',
      };
    }

    const body: Record<string, unknown> = {
      from: `${options.sender!.name} <${backup.address}>`,
      to: Array.isArray(options.to) ? options.to : [options.to],
      subject: options.subject,
      html: options.html,
    };

    if (backup.replyTo) body.reply_to = backup.replyTo;
    if (options.text) body.text = options.text;
    if (options.attachments?.length) {
      body.attachments = options.attachments.map((a) => ({
        filename: a.filename,
        content: a.content.toString('base64'),
        content_type: a.contentType,
      }));
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const payload: unknown = await response.json().catch(() => undefined);

      if (response.ok) {
        const id = (payload as { id?: unknown } | undefined)?.id;
        return {
          success: true,
          provider: 'resend',
          messageId: typeof id === 'string' ? id : undefined,
          statusCode: response.status,
        };
      }

      const name = errorName(payload);
      const retryAfter = Number(response.headers?.get('Retry-After') ?? NaN);
      const retryAfterMs = Number.isFinite(retryAfter) ? Math.max(0, retryAfter * 1000) : undefined;
      return {
        success: false,
        provider: 'resend',
        statusCode: response.status,
        // Provider messages can echo recipient data. Record only the status and error name.
        error: `Resend error ${response.status}${name ? ` (${name})` : ''}`,
        retryAfterMs,
        // Only a throttled request is known not to have been sent.
        retriable: response.status === 429 && retryAfterMs !== undefined,
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        success: false,
        provider: 'resend',
        error: isAbort
          ? 'Resend request timed out'
          : err instanceof Error
            ? err.message
            : 'Unknown Resend error',
        retriable: false,
        mayHaveSent: isAbort,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
