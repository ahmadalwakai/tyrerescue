import { baseEmailTemplate } from './base';
import { escapeHtml } from '@/lib/html-escape';

export interface JobAssignedData {
  driverName: string;
  refNumber: string;
  customerAddress: string;
  customerLat: number;
  customerLng: number;
  tyreSizeDisplay: string;
  quantity: number;
  tyreLines?: string[];
  totalTyreQuantity?: number;
  serviceType: string;
  customerPhone: string;
  tyrePhotoUrl?: string;
  lockingNutStatus?: string | null;
}

function tyreDetailRows(input: { tyreSizeDisplay: string; quantity: number; tyreLines?: string[]; totalTyreQuantity?: number }): string {
  const lines = (input.tyreLines ?? []).map((line) => line.trim()).filter(Boolean);
  const detailLines = lines.length > 0 ? lines : [input.tyreSizeDisplay].filter(Boolean);
  const quantity = input.totalTyreQuantity ?? input.quantity;

  return `
      ${detailLines.map((line, index) => `
      <div class="info-row">
        <span class="label">${index === 0 ? 'Tyres' : ''}</span>
        <span class="value">${escapeHtml(line)}</span>
      </div>
      `).join('')}
      <div class="info-row">
        <span class="label">Total Quantity</span>
        <span class="value">${quantity}</span>
      </div>
  `;
}

export function jobAssigned(data: JobAssignedData): { subject: string; html: string } {
  const {
    driverName,
    refNumber,
    customerAddress,
    customerLat,
    customerLng,
    tyreSizeDisplay,
    quantity,
    tyreLines,
    totalTyreQuantity,
    serviceType,
    customerPhone,
    tyrePhotoUrl,
    lockingNutStatus,
  } = data;

  const mapUrl = `https://www.google.com/maps/dir/?api=1&destination=${customerLat},${customerLng}`;

  const content = `
    <h1>New Job Assigned</h1>
    <p>Hi ${escapeHtml(driverName)},</p>
    <p>You have been assigned a new job. Please review the details below and proceed to the customer location.</p>
    
    <div class="info-box">
      <div style="text-align: center;">
        <div style="font-size: 12px; color: #666666; text-transform: uppercase; letter-spacing: 1px;">Booking Reference</div>
        <div style="font-size: 28px; font-weight: bold; letter-spacing: 2px;">${escapeHtml(refNumber)}</div>
      </div>
    </div>

    <h2>Customer Location</h2>
    <div class="info-box">
      <p style="margin: 0 0 12px 0;">${escapeHtml(customerAddress)}</p>
      <a href="${mapUrl}" style="color: #1a1a1a; font-weight: 600;">Open in Google Maps</a>
    </div>

    <h2>Service Details</h2>
    <div class="info-box">
      <div class="info-row">
        <span class="label">Service Type</span>
        <span class="value">${escapeHtml(serviceType)}</span>
      </div>
      ${tyreDetailRows({ tyreSizeDisplay, quantity, tyreLines, totalTyreQuantity })}
    </div>

    <h2>Customer Contact</h2>
    <div class="info-box">
      <p style="margin: 0;">
        <a href="tel:${escapeHtml(customerPhone)}" style="font-size: 20px; font-weight: bold; color: #1a1a1a;">${escapeHtml(customerPhone)}</a>
      </p>
    </div>

    ${tyrePhotoUrl ? `
    <h2>Tyre Photo</h2>
    <div class="info-box">
      <p style="margin: 0;">
        <a href="${escapeHtml(tyrePhotoUrl)}" style="color: #1a1a1a; font-weight: 600;">View Customer's Tyre Photo</a>
      </p>
    </div>
    ` : ''}

    ${lockingNutStatus === 'no_key' ? `
    <div style="background: #fef2f2; border: 2px solid #ef4444; border-radius: 8px; padding: 16px; margin-top: 16px;">
      <h2 style="color: #dc2626; margin: 0 0 8px 0; font-size: 18px;">⚠ LOCKING NUT WARNING</h2>
      <p style="color: #dc2626; margin: 0; font-weight: 600;">Customer does NOT have the locking wheel nut key. You may not be able to remove the wheels. Contact the customer before departing to discuss.</p>
    </div>
    ` : lockingNutStatus === 'has_key' ? `
    <div class="info-box">
      <div class="info-row">
        <span class="label">Locking Nuts</span>
        <span class="value">✓ Customer has the key</span>
      </div>
    </div>
    ` : ''}

    <p style="font-size: 14px; color: #666666; margin-top: 24px;">Update your job status in the driver portal as you progress through the job.</p>
  `;

  return {
    subject: `New Job Assigned - ${refNumber}`,
    html: baseEmailTemplate({
      preheader: `New job assigned: ${refNumber} - ${serviceType}`,
      content,
    }),
  };
}
