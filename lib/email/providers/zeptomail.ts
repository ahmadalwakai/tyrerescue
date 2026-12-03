import { emailConfig } from '../config';
import type { EmailOptions, EmailProviderResult, EmailSender } from '../types';

function readField(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function providerCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Z]{2,8}_\d{2,6}$/.test(value)
    ? value
    : undefined;
}

function formatRejection(status: number, payload: unknown): string {
  const error = readField(payload, 'error');
  const details = readField(error, 'details');
  const codes = [
    providerCode(readField(error, 'code')),
    providerCode(readField(readField(payload, 'data'), 'error_code')),
    ...(Array.isArray(details) ? details.slice(0, 3).map((detail) => providerCode(readField(detail, 'code'))) : []),
  ].filter(Boolean);

  // Provider messages can echo recipient data. Record only machine-readable codes.
  return `ZeptoMail error ${status}${codes.length ? ` (${[...new Set(codes)].join(', ')})` : ''}`;
}

function readRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const delay = value.trim();
  const milliseconds = /^\d+$/.test(delay)
    ? Number(delay) * 1000
    : /\bGMT$/i.test(delay)
      ? Date.parse(delay) - Date.now()
      : NaN;
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : undefined;
}

/**
 * ZeptoMail provider — fetch-based, no SDK dependency.
 * API docs: https://www.zoho.com/zeptomail/help/api/email-sending.html
 */
export class ZeptoMailProvider implements EmailSender {
  private apiKey: string;
  private fromEmail: string;
  private apiUrl: string;

  constructor() {
    // The env value may or may not include the "Zoho-enczapikey " prefix;
    // strip it so we don't double it in the Authorization header.
    const rawKey = emailConfig.zeptomail.apiKey.trim();
    this.apiKey = rawKey.replace(/^Zoho-enczapikey\s+/i, '');
    this.fromEmail = emailConfig.zeptomail.fromEmail;
    this.apiUrl = emailConfig.zeptomail.apiUrl;
  }

  async send(options: EmailOptions): Promise<EmailProviderResult> {
    if (!this.apiKey) {
      return {
        success: false,
        provider: 'zeptomail',
        error: 'ZeptoMail API key not configured',
      };
    }

    const toAddresses = (
      Array.isArray(options.to) ? options.to : [options.to]
    ).map((email) => ({ email_address: { address: email } }));

    const body: Record<string, unknown> = {
      from: {
        address: options.sender?.address || this.fromEmail,
        name: options.sender?.name || 'Tyre Rescue',
      },
      to: toAddresses,
      subject: options.subject,
      htmlbody: options.html,
    };

    if (options.text) {
      body.textbody = options.text;
    }

    if (options.attachments?.length) {
      body.attachments = options.attachments.map((a) => ({
        name: a.filename,
        content: a.content.toString('base64'),
        mime_type: a.contentType,
      }));
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await fetch(this.apiUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Zoho-enczapikey ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      // 2xx = email accepted by ZeptoMail — treat as success even if
      // the response body is unparseable, to avoid duplicate sends.
      if (response.ok) {
        let messageId: string | undefined;
        try {
          const json = (await response.json()) as Record<string, unknown>;
          messageId =
            typeof json.request_id === 'string' ? json.request_id : undefined;
        } catch {
          // Body parse failed but email was accepted — still success
        }
        return {
          success: true,
          provider: 'zeptomail',
          messageId,
          statusCode: response.status,
        };
      }

      const payload: unknown = await response.json().catch(() => undefined);
      const retryAfterMs = readRetryAfterMs(response.headers?.get('Retry-After') ?? null);
      return {
        success: false,
        provider: 'zeptomail',
        statusCode: response.status,
        error: formatRejection(response.status, payload),
        retryAfterMs,
        retriable: response.status >= 500 || (response.status === 429 && retryAfterMs !== undefined),
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      const message = isAbort
        ? 'ZeptoMail request timed out'
        : err instanceof Error
          ? err.message
          : 'Unknown ZeptoMail error';
      return {
        success: false,
        provider: 'zeptomail',
        error: message,
        // Timeout is ambiguous — server may have accepted the email.
        // Do NOT fall back to avoid duplicate sends.
        retriable: !isAbort,
        mayHaveSent: isAbort,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
