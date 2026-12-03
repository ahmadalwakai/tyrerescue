/**
 * Centralized email configuration.
 * Reads env vars and determines if ZeptoMail and the Resend backup are available.
 */

export const emailConfig = {
  zeptomail: {
    apiKey: process.env.ZEPTOMAIL_API_KEY ?? '',
    fromEmail: process.env.ZEPTOMAIL_FROM_EMAIL ?? 'noreply@tyrerescue.uk',
    apiUrl: process.env.ZEPTOMAIL_API_URL ?? 'https://api.zeptomail.eu/v1.1/email',
  },
  /** Backup only: used for senders that carry a `backup` address, never as the primary. */
  resend: {
    apiKey: process.env.RESEND_API_KEY ?? '',
    apiUrl: 'https://api.resend.com/emails',
  },
} as const;

export const hasZeptoMail = emailConfig.zeptomail.apiKey.length > 0;
export const hasResend = emailConfig.resend.apiKey.trim().length > 0;

export type PrimaryProvider = 'zeptomail' | null;

export function getPrimaryProvider(): PrimaryProvider {
  if (hasZeptoMail) return 'zeptomail';
  return null;
}
