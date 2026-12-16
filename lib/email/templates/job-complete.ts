import { baseEmailTemplate } from './base';
import { escapeHtml } from '@/lib/html-escape';
import { getMessageBrand, getMessageSender, type BrandedEmail } from '@/lib/config/message-brand';
import { emailGreetingName } from '@/lib/customer-greeting';

export interface JobCompleteData {
  customerName: string;
  refNumber: string;
  reviewUrl: string;
  /** The booking's source app. Decides the brand the email speaks as; omitted means Tyre Rescue. */
  sourceApp?: string | null;
}

export function jobComplete(data: JobCompleteData): BrandedEmail {
  const brand = getMessageBrand(data.sourceApp);
  const { customerName, refNumber, reviewUrl } = data;

  const content = `
    <h1>Job Complete</h1>
    <p>Hi ${escapeHtml(emailGreetingName(customerName))},</p>
    <p>Thank you for choosing ${brand.name}. Your job has been completed successfully.</p>
    
    <div class="info-box">
      <div style="text-align: center;">
        <div style="font-size: 12px; color: #666666; text-transform: uppercase; letter-spacing: 1px;">Reference</div>
        <div style="font-size: 24px; font-weight: bold;">${escapeHtml(refNumber)}</div>
      </div>
    </div>

    <h2>We Value Your Feedback</h2>
    <p>Your feedback helps us improve our service and helps other customers make informed decisions. We would greatly appreciate it if you could take a moment to share your experience.</p>

    <div style="text-align: center; margin: 32px 0;">
      <a href="${reviewUrl}" class="button">Leave a Review</a>
    </div>

    <p>Thank you again for your business. We look forward to serving you in the future.</p>

    <p style="font-size: 14px; color: #666666;">If you have any questions or concerns about the service you received, please do not hesitate to contact us on ${brand.phoneDisplay}.</p>
  `;

  return {
    subject: 'Job Complete - Thank You',
    html: baseEmailTemplate({
      preheader: `Your job ${refNumber} has been completed`,
      content,
      brand,
    }),
    sender: getMessageSender(data.sourceApp),
  };
}
