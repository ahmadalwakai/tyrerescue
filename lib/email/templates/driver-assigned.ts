import { baseEmailTemplate } from './base';
import { escapeHtml } from '@/lib/html-escape';
import { getMessageBrand, getMessageSender, type BrandedEmail } from '@/lib/config/message-brand';
import { emailGreetingName } from '@/lib/customer-greeting';

export interface DriverAssignedData {
  customerName: string;
  refNumber: string;
  driverName: string;
  driverPhone: string;
  etaMinutes?: number;
  /**
   * Appointment time of a scheduled booking, already formatted for the
   * customer. A driver can be assigned days ahead, so the email must not say
   * they are on the way.
   */
  scheduledFor?: string;
  trackingUrl: string;
  /** The booking's source app. Decides the brand the email speaks as; omitted means Tyre Rescue. */
  sourceApp?: string | null;
}

export function driverAssigned(data: DriverAssignedData): BrandedEmail {
  const brand = getMessageBrand(data.sourceApp);
  const {
    customerName,
    refNumber,
    driverName,
    driverPhone,
    etaMinutes,
    scheduledFor,
    trackingUrl,
  } = data;

  const arrivalLine = scheduledFor
    ? `A driver has been assigned to your booking and will attend at your booked time: <strong>${escapeHtml(scheduledFor)}</strong>.`
    : 'Great news! A driver has been assigned to your booking and will be with you shortly.';
  const trackingLine = scheduledFor
    ? 'On the day you can follow your driver in real time using the link above. Please ensure you are at the service location when the driver arrives.'
    : 'You can track your driver in real-time using the link above. Please ensure you are at the service location when the driver arrives.';

  const etaSection = etaMinutes
    ? `
        <div style="font-size: 48px; font-weight: bold; color: #1a1a1a;">${etaMinutes}</div>
        <div style="font-size: 14px; color: #666666;">minutes estimated arrival</div>
      `
    : '';

  const content = `
    <h1>Your Driver Has Been Assigned</h1>
    <p>Hi ${escapeHtml(emailGreetingName(customerName))},</p>
    <p>${arrivalLine}</p>
    
    <div class="info-box">
      <div style="text-align: center;">
        <div style="font-size: 12px; color: #666666; text-transform: uppercase; letter-spacing: 1px;">Reference</div>
        <div style="font-size: 20px; font-weight: bold; margin-bottom: 16px;">${escapeHtml(refNumber)}</div>
        ${etaSection}
      </div>
    </div>

    <h2>Your Driver</h2>
    <div class="info-box">
      <div class="info-row">
        <span class="label">Name</span>
        <span class="value">${escapeHtml(driverName)}</span>
      </div>
      <div class="info-row">
        <span class="label">Direct Phone</span>
        <span class="value"><a href="tel:${escapeHtml(driverPhone)}" style="color: #1a1a1a; font-weight: 600;">${escapeHtml(driverPhone)}</a></span>
      </div>
    </div>

    <div style="text-align: center; margin: 32px 0;">
      <a href="${trackingUrl}" class="button">Track Live Location</a>
    </div>

    <p style="font-size: 14px; color: #666666;">${trackingLine}</p>
  `;

  return {
    subject: `Your Driver Has Been Assigned - ${refNumber}`,
    html: baseEmailTemplate({
      preheader: scheduledFor
        ? `${driverName} will attend your booking on ${scheduledFor}`
        : etaMinutes
          ? `Your driver ${driverName} is on the way - ETA ${etaMinutes} minutes`
          : `Your driver ${driverName} is on the way`,
      content,
      brand,
    }),
    sender: getMessageSender(data.sourceApp),
  };
}
