import { baseEmailTemplate } from './base';
import { getMessageBrand, getMessageSender, type BrandedEmail } from '@/lib/config/message-brand';
import { escapeHtml } from '@/lib/html-escape';
import { emailGreetingName } from '@/lib/customer-greeting';

export interface BookingRescheduledData {
  customerName: string;
  refNumber: string;
  /** Already formatted for the customer (UK time). */
  previousTime: string | null;
  newTime: string;
  trackingUrl?: string | null;
  /** The booking's source app. Decides the brand the email speaks as; omitted means Tyre Rescue. */
  sourceApp?: string | null;
}

export function bookingRescheduled(data: BookingRescheduledData): BrandedEmail {
  const brand = getMessageBrand(data.sourceApp);
  const { customerName, refNumber, previousTime, newTime, trackingUrl } = data;

  const content = `
    <h1>Your Appointment Time Has Changed</h1>
    <p>Hi ${escapeHtml(emailGreetingName(customerName))},</p>
    <p>The time of your ${brand.name} booking has been changed. Your new appointment is below.</p>

    <div class="info-box">
      <div class="info-row">
        <span class="label">Booking Reference</span>
        <span class="value">${escapeHtml(refNumber)}</span>
      </div>
      <div class="info-row">
        <span class="label">New Time</span>
        <span class="value"><strong>${escapeHtml(newTime)}</strong></span>
      </div>
      ${previousTime ? `
      <div class="info-row">
        <span class="label">Was</span>
        <span class="value">${escapeHtml(previousTime)}</span>
      </div>` : ''}
    </div>

    ${trackingUrl ? `
    <div style="text-align: center; margin: 32px 0;">
      <a href="${trackingUrl}" class="button">View Your Booking</a>
    </div>` : ''}

    <p style="font-size: 14px; color: #666666;">If this time does not suit you, call us on ${brand.phoneDisplay} and we will arrange another.</p>
  `;

  return {
    subject: `Your booking time has changed - ${refNumber}`,
    html: baseEmailTemplate({
      preheader: `Your booking ${refNumber} is now ${newTime}`,
      content,
      brand,
    }),
    sender: getMessageSender(data.sourceApp),
  };
}
