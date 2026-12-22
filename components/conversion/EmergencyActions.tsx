'use client';

import {
  trackEmergencyBookingClick,
  trackEmergencyCallClick,
  trackEmergencyWhatsAppClick,
  type EmergencyConversionSource,
} from '@/lib/analytics/conversions';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';
import styles from './EmergencyActions.module.css';

export type EmergencyActionsProps = {
  /** Analytics label of the Call button, and of the other links unless they are given their own. */
  readonly source: EmergencyConversionSource;
  readonly bookSource?: EmergencyConversionSource;
  /** Which action is orange and first. */
  readonly lead?: 'book' | 'call';
  readonly bookHref?: string;
  readonly phoneDisplay?: string;
  readonly phoneHref?: string;
  readonly bookTitle?: string;
  readonly bookNote?: string;
  readonly callTitle?: string;
  readonly callNote?: string;
  /** When given, a WhatsApp text link with this prefilled message is shown under the pair. */
  readonly whatsappMessage?: string;
  readonly whatsappSource?: EmergencyConversionSource;
  readonly size?: 'hero' | 'compact';
  readonly className?: string;
};

function CalendarCheckIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="4" width="18" height="17" rx="3" />
      <path d="M8 2v4M16 2v4M3 10h18m-13 5 2 2 5-5" />
    </svg>
  );
}

function PhoneIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.94.35 1.86.7 2.75a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.33-1.27a2 2 0 0 1 2.11-.45c.89.35 1.81.57 2.75.7A2 2 0 0 1 22 16.92z" />
      <path d="M15 3a6 6 0 0 1 6 6M15 7a2 2 0 0 1 2 2" />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  );
}

export function EmergencyActions({
  source,
  bookSource,
  lead = 'book',
  bookHref = EMERGENCY_BOOKING_HREF,
  phoneDisplay = BUSINESS_PHONE_DISPLAY,
  phoneHref = `tel:${BUSINESS_PHONE_TEL}`,
  bookTitle = 'Book online',
  bookNote = 'See your price first. Pay securely.',
  callTitle = 'Call now',
  callNote = 'Phone line open 24/7',
  whatsappMessage,
  whatsappSource,
  size = 'hero',
  className,
}: EmergencyActionsProps) {
  const role = (action: 'book' | 'call') => (action === lead ? styles.lead : styles.second);

  // A plain anchor, not the Next.js Link component: the full page load lets Google's
  // url_passthrough carry the ad click into the booking, which a client-side route change
  // would drop.
  const book = (
    <a
      className={`${styles.action} ${role('book')}`}
      href={bookHref}
      onClick={() => trackEmergencyBookingClick(bookSource ?? source)}
      aria-label="Book emergency tyre help online"
    >
      <span className={styles.iconBox}>
        <CalendarCheckIcon />
      </span>
      <span className={styles.body}>
        <span className={styles.title}>{bookTitle}</span>
        <span className={styles.note}>{bookNote}</span>
      </span>
      <span className={styles.arrow}>
        <ArrowIcon />
      </span>
    </a>
  );

  // The number keeps a span of its own: Google's call tracking only swaps digits in an
  // element whose single child is that text. No aria-label: it would go on announcing the
  // old number after a swap, so the link is named by the text inside it.
  const call = (
    <a
      className={`${styles.action} ${styles.call} ${role('call')}`}
      href={phoneHref}
      onClick={() => trackEmergencyCallClick(source)}
    >
      <span className={styles.iconBox}>
        <PhoneIcon />
      </span>
      <span className={styles.body}>
        <span className={styles.title}>{callTitle}</span>
        <span className={styles.number}>{phoneDisplay}</span>
        <span className={styles.note}>{callNote}</span>
      </span>
    </a>
  );

  return (
    <div
      className={className ? `${styles.actions} ${className}` : styles.actions}
      data-lead={lead}
      data-size={size}
    >
      <div className={styles.pair}>
        {lead === 'call' ? (
          <>
            {call}
            {book}
          </>
        ) : (
          <>
            {book}
            {call}
          </>
        )}
      </div>
      {whatsappMessage ? (
        <a
          className={styles.whatsapp}
          href={buildWhatsAppHref(whatsappMessage)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => trackEmergencyWhatsAppClick(whatsappSource ?? source)}
        >
          Or message us on WhatsApp
        </a>
      ) : null}
    </div>
  );
}
