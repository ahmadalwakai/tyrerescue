'use client';

import {
  trackEmergencyBookingClick,
  trackEmergencyCallClick,
  type EmergencyConversionSource,
} from '@/lib/analytics/conversions';
import { EMERGENCY_BOOKING_HREF } from '@/lib/booking/emergency-link';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import styles from './StickyMobileEmergencyBar.module.css';

export type StickyMobileEmergencyBarProps = {
  /** Analytics label of both buttons. */
  readonly source?: EmergencyConversionSource;
  /** Which action is orange and first. */
  readonly lead?: 'book' | 'call';
  readonly bookHref?: string;
  readonly phoneDisplay?: string;
  readonly phoneHref?: string;
};

function CalendarIcon() {
  return (
    <svg
      className={styles.icon}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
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
      className={styles.icon}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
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

export function StickyMobileEmergencyBar({
  source = 'emergency_sticky_mobile',
  lead = 'book',
  bookHref = EMERGENCY_BOOKING_HREF,
  phoneDisplay = BUSINESS_PHONE_DISPLAY,
  phoneHref = `tel:${BUSINESS_PHONE_TEL}`,
}: StickyMobileEmergencyBarProps) {
  const role = (action: 'book' | 'call') => (action === lead ? styles.lead : styles.second);

  // A plain anchor, not the Next.js Link component: the full page load lets Google's
  // url_passthrough carry the ad click into the booking, which a client-side route change
  // would drop.
  const book = (
    <a
      className={`${styles.button} ${role('book')}`}
      href={bookHref}
      onClick={() => trackEmergencyBookingClick(source)}
      aria-label="Book emergency tyre help online"
    >
      <CalendarIcon />
      <span className={styles.label}>Book online</span>
    </a>
  );

  // The number keeps a span of its own: Google's call tracking only swaps digits in an
  // element whose single child is that text. No aria-label: it would go on announcing the
  // old number after a swap, so the link is named by the text inside it.
  const call = (
    <a
      className={`${styles.button} ${styles.call} ${role('call')}`}
      href={phoneHref}
      onClick={() => trackEmergencyCallClick(source)}
    >
      <PhoneIcon />
      <span className={styles.text}>
        <span className={styles.label}>Call now</span>
        <span className={styles.number}>{phoneDisplay}</span>
      </span>
    </a>
  );

  // sticky-cta-bar is the global class that hides bottom bars while the app-install prompt is open.
  return (
    <div
      className={`${styles.bar} sticky-cta-bar`}
      role="region"
      aria-label="Emergency contact"
      data-lead={lead}
    >
      <div className={styles.row}>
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
    </div>
  );
}
