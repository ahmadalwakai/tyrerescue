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
  sender?: {
    name: string;
    address?: string;
    /** Set for a brand whose mail may go through Resend when ZeptoMail cannot send it. */
    backup?: { address: string; replyTo?: string };
  };
}

export interface EmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export type EmailProviderName = 'zeptomail' | 'resend';

export interface EmailProviderResult extends EmailResult {
  provider: EmailProviderName;
  statusCode?: number;
  retryAfterMs?: number;
  /** Whether another immediate attempt may help without risking a duplicate. */
  retriable?: boolean;
  /** The provider may have accepted the message, so no other provider may send it. */
  mayHaveSent?: boolean;
}

export interface EmailSender {
  send(options: EmailOptions): Promise<EmailProviderResult>;
}
