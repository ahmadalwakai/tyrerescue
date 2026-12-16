import { baseEmailTemplate } from './base';
import { escapeHtml } from '@/lib/html-escape';
import { getMessageBrand, getMessageSender, type BrandedEmail } from '@/lib/config/message-brand';
import { emailGreetingName } from '@/lib/customer-greeting';

export interface BookingConfirmedData {
  customerName: string;
  refNumber: string;
  bookingType: 'emergency' | 'scheduled';
  serviceType: string;
  scheduledAt?: Date;
  address: string;
  tyreSummary: string;
  quantity: number;
  tyreLines?: string[];
  totalTyreQuantity?: number;
  trackingUrl: string;
  /** The booking's source app. Decides the brand the email speaks as; omitted means Tyre Rescue. */
  sourceApp?: string | null;
}

function tyreDetailRows(input: { tyreSummary: string; quantity: number; tyreLines?: string[]; totalTyreQuantity?: number }): string {
  const lines = (input.tyreLines ?? []).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) {
    return `
      <div class="info-row">
        <span class="label">${escapeHtml(input.tyreSummary)}</span>
        <span class="value">x${input.quantity}</span>
      </div>
    `;
  }

  return `
      ${lines.map((line, index) => `
      <div class="info-row">
        <span class="label">${index === 0 ? 'Tyres' : ''}</span>
        <span class="value">${escapeHtml(line)}</span>
      </div>
      `).join('')}
      <div class="info-row">
        <span class="label">Total Quantity</span>
        <span class="value">${input.totalTyreQuantity ?? input.quantity}</span>
      </div>
  `;
}

export function bookingConfirmed(data: BookingConfirmedData): BrandedEmail {
  const brand = getMessageBrand(data.sourceApp);
  const {
    customerName,
    refNumber,
    bookingType,
    serviceType,
    scheduledAt,
    address,
    tyreSummary,
    quantity,
    tyreLines,
    totalTyreQuantity,
    trackingUrl,
  } = data;

  const scheduledDateStr = scheduledAt
    ? new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(scheduledAt)
    : null;

  const content = `
    <h1>Booking Confirmed</h1>
    <p>Hi ${escapeHtml(emailGreetingName(customerName))},</p>
    <p>Thank you for your booking. Your ${bookingType === 'emergency' ? 'emergency callout' : 'scheduled appointment'} has been confirmed.</p>
    
    <div class="info-box">
      <div style="text-align: center; margin-bottom: 16px;">
        <div style="font-size: 12px; color: #666666; text-transform: uppercase; letter-spacing: 1px;">Reference Number</div>
        <div style="font-size: 32px; font-weight: bold; letter-spacing: 2px;">${escapeHtml(refNumber)}</div>
      </div>
    </div>

    <h2>Service Details</h2>
    <div class="info-box">
      <div class="info-row">
        <span class="label">Service Type</span>
        <span class="value">${escapeHtml(serviceType)}</span>
      </div>
      ${bookingType === 'scheduled' && scheduledDateStr ? `
      <div class="info-row">
        <span class="label">Date and Time</span>
        <span class="value">${scheduledDateStr}</span>
      </div>
      ` : ''}
    </div>

    ${bookingType === 'emergency' ? `
    <div class="info-box">
      <p style="margin: 0; text-align: center;"><strong>A driver will be assigned shortly.</strong></p>
      <p style="margin: 8px 0 0 0; text-align: center; font-size: 14px; color: #666666;">We will send you another email when a driver is on the way.</p>
    </div>
    ` : ''}

    <h2>Service Location</h2>
    <div class="info-box">
      <p style="margin: 0;">${escapeHtml(address)}</p>
    </div>

    <h2>Tyre Details</h2>
    <div class="info-box">
      ${tyreDetailRows({ tyreSummary, quantity, tyreLines, totalTyreQuantity })}
    </div>

    <div style="text-align: center; margin: 32px 0;">
      <a href="${trackingUrl}" class="button">Track Your Booking</a>
    </div>

    <p style="font-size: 14px; color: #666666;">If you have any questions, please call us on ${brand.phoneDisplay}.</p>
  `;

  return {
    subject: `Booking Confirmed - ${refNumber}`,
    html: baseEmailTemplate({
      preheader: `Your booking ${refNumber} has been confirmed.`,
      content,
      brand,
    }),
    sender: getMessageSender(data.sourceApp),
  };
}
