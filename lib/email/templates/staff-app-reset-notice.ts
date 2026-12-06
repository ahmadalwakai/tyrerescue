import { baseEmailTemplate } from './base';
import { escapeHtml } from '@/lib/html-escape';

export interface StaffAppResetNoticeData {
  name: string;
  /** The website's forgot-password page, where a staff password is reset. */
  forgotPasswordUrl: string;
}

/** Sent instead of a reset link when a staff or driver address asks for one in
 * a customer app: those apps cannot sign them in whatever the password. */
export function staffAppResetNotice(data: StaffAppResetNoticeData): { subject: string; html: string } {
  const name = escapeHtml(data.name);
  const url = escapeHtml(data.forgotPasswordUrl);

  const content = `
    <h1>This is a staff account</h1>
    <p>Hi ${name},</p>
    <p>We received a request to reset the password for this email in a Tyre Rescue customer app, such as SlipVault or the Tyre Rescue app.</p>
    <p>This email is used for a Tyre Rescue staff account. Staff accounts cannot sign in to the customer apps, so your password has not been changed. To use those apps, create an account there with a different email.</p>
    <p>If you want to change your staff password, use the website:</p>

    <div style="text-align: center; margin: 32px 0;">
      <a href="${url}" class="button">Reset Staff Password</a>
    </div>

    <p style="font-size: 12px; word-break: break-all; color: #666666;">${url}</p>

    <p>If you did not make this request, you can ignore this email. Nothing has changed.</p>
  `;

  return {
    subject: 'Your password reset request',
    html: baseEmailTemplate({
      preheader: 'Staff accounts cannot sign in to the customer apps',
      content,
    }),
  };
}
