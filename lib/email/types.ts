/**
 * Provider-agnostic email contract.
 * All providers and the orchestrator conform to these types.
 */

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface EmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  notificationId?: string;
  attachments?: EmailAttachment[];
  /** Sender name and, when the brand has its own verified address, the address. Omitted: the provider default. */
  sender?: { name: string; address?: string };
}

export interface EmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export type EmailProviderName = 'zeptomail';

export interface EmailProviderResult extends EmailResult {
  provider: EmailProviderName;
  statusCode?: number;
  retryAfterMs?: number;
  /** Whether another immediate attempt may help without risking a duplicate. */
  retriable?: boolean;
}

export interface EmailSender {
  send(options: EmailOptions): Promise<EmailProviderResult>;
}
