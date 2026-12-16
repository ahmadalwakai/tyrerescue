import { baseEmailTemplate } from './base';
import { getMessageBrand, getMessageSender, type BrandedEmail } from '@/lib/config/message-brand';
import { escapeHtml } from '@/lib/html-escape';

export interface BookingAccountClaimData {
  /** 'new': no account uses the email yet; 'existing': one does. */
  variant: 'new' | 'existing';
  /** The address was typed, not the booking's: finishing needs the booking's mobile number. */
  needsPhone?: boolean;
  refNumber: string;
  claimUrl: string;
  /** Name of the site the account lives on (Tyre Rescue, Duke Street Tyres). */
  accountSiteName: string;
  /** The booking's source app. Decides the brand the email speaks as; omitted means Tyre Rescue. */
  sourceApp?: string | null;
}

/**
 * The link that puts a booking made without an account into one. It goes to
 * the address the customer typed, which may be a typo, so it shows the
 * reference only: no address, no price.
 */
export function bookingAccountClaim(data: BookingAccountClaimData): BrandedEmail {
  const brand = getMessageBrand(data.sourceApp);
  const ref = escapeHtml(data.refNumber);
  const site = escapeHtml(data.accountSiteName);
  const url = escapeHtml(data.claimUrl);
  const isNew = data.variant === 'new';

  const heading = isNew ? `Finish your ${site} account` : `Add booking ${ref} to your account`;
  const lead = isNew
    ? `Set a password to see booking <strong>${ref}</strong>, your invoice and future bookings.`
    : `Sign in to add booking <strong>${ref}</strong> to your ${site} account. You will then see it, and its invoice, with your other bookings.`;
  const button = isNew ? 'Set my password' : 'Sign in and add booking';

  const content = `
    <h1>${heading}</h1>
    <p>${lead}</p>

    <div style="text-align: center; margin: 32px 0;">
      <a href="${url}" class="button">${button}</a>
    </div>

    <div class="info-box">
      <ul style="margin: 0; padding-left: 20px; color: #666666; font-size: 14px;">
        <li>This link works for 7 days.</li>${data.needsPhone ? `
        <li>You will need the mobile number you gave us for this booking.</li>` : ''}
        <li>If you did not ask for this, ignore this email. Nothing changes until the link is used.</li>
      </ul>
    </div>

    <p style="font-size: 14px; color: #666666;">If the button does not work, copy this link into your browser:</p>
    <p style="font-size: 12px; word-break: break-all; color: #666666;">${url}</p>

    <p style="font-size: 14px; color: #666666;">Questions? Call us on ${escapeHtml(brand.phoneDisplay)}.</p>
  `;

  return {
    subject: isNew
      ? `Finish your ${data.accountSiteName} account - ${data.refNumber}`
      : `Add booking ${data.refNumber} to your ${data.accountSiteName} account`,
    html: baseEmailTemplate({
      preheader: isNew
        ? `Set a password to see booking ${data.refNumber}`
        : `Sign in to add booking ${data.refNumber} to your account`,
      content,
      brand,
    }),
    sender: getMessageSender(data.sourceApp),
  };
}
