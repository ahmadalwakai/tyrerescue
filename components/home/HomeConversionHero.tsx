'use client';

import Link from 'next/link';
import { event, trackCallClick } from '@/lib/analytics/gtag';
import styles from './HomeConversionHero.module.css';

const PHONE_NUMBER = '0333 015 2519';
const PHONE_HREF = 'tel:03330152519';
const IOS_APP_URL = 'https://apps.apple.com/gb/app/tyre-rescue/id6782555222';

type IconName = 'phone' | 'calendar' | 'smartphone' | 'clock' | 'location' | 'shield' | 'tracking';

function HeroIcon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {name === 'phone' && (
        <>
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.94.35 1.86.7 2.75a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.33-1.27a2 2 0 0 1 2.11-.45c.89.35 1.81.57 2.75.7A2 2 0 0 1 22 16.92z" />
          <path d="M15 3a6 6 0 0 1 6 6M15 7a2 2 0 0 1 2 2" />
        </>
      )}
      {name === 'calendar' && (
        <>
          <rect x="3" y="4" width="18" height="17" rx="3" />
          <path d="M8 2v4M16 2v4M3 10h18m-13 5 2 2 5-5" />
        </>
      )}
      {name === 'smartphone' && (
        <>
          <rect x="6" y="2" width="12" height="20" rx="2" />
          <path d="M10 5h4M11 19h2" />
        </>
      )}
      {name === 'clock' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </>
      )}
      {name === 'location' && (
        <>
          <path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z" />
          <circle cx="12" cy="10" r="2.5" />
        </>
      )}
      {name === 'shield' && (
        <>
          <path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z" />
          <path d="m8 12 3 3 5-6" />
        </>
      )}
      {name === 'tracking' && (
        <>
          <rect x="5" y="3" width="14" height="18" rx="2" />
          <path d="M9 8h6M9 12h6m-6 4 1 1 2-2" />
        </>
      )}
    </svg>
  );
}

export function HomeConversionHero() {
  return (
    <section className={styles.section} aria-labelledby="home-hero-title">
      <div className={styles.container}>
        <div className={styles.content}>
          <p className={styles.eyebrow}>Emergency mobile tyre fitting · Scotland</p>
          <h1 id="home-hero-title" className={styles.title}>
            Flat tyre?<br />
            <span>Let’s get you moving.</span>
          </h1>
          <p className={styles.subtitle}>
            At home, work or roadside. Book online, call our team or arrange your rescue in the iPhone app.
          </p>

          <p className={styles.sharedLabel}>
            <HeroIcon name="clock" size={16} />
            <span>24/7 emergency tyre help — choose how to book</span>
          </p>

          <div className={styles.mainActions}>
            <Link
              className={`${styles.route} ${styles.book}`}
              href="/book"
              onClick={() => event({ action: 'home_hero_booking_click', category: 'engagement', label: 'home_hero_online_card' })}
              aria-label="Book emergency tyre help online"
            >
              <span className={styles.routeTop}>
                <span className={styles.iconBox}><HeroIcon name="calendar" /></span>
                <span className={styles.availability}>Emergency booking</span>
              </span>
              <span className={styles.routeMain}>
                <span className={styles.routeTitle}>Book Online</span>
                <span className={styles.routeValue}>See your price. Book your rescue.</span>
              </span>
              <span className={styles.routeBottom}>Book · Pay · Track</span>
            </Link>

            <a
              id="home-hero-call-card"
              className={`${styles.route} ${styles.call}`}
              href={PHONE_HREF}
              onClick={() => trackCallClick('home_hero_primary_card')}
              aria-label={`Call now on ${PHONE_NUMBER} to book emergency tyre help`}
            >
              <span className={styles.routeTop}>
                <span className={styles.iconBox}><HeroIcon name="phone" /></span>
                <span className={styles.availability}>Available 24/7</span>
              </span>
              <span className={styles.routeMain}>
                <span className={styles.routeTitle}>Call Now</span>
                <span className={styles.routeValue}>{PHONE_NUMBER}</span>
              </span>
              <span className={styles.routeBottom}>Book with our rescue team</span>
            </a>
          </div>

          <a
            className={styles.app}
            href={IOS_APP_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => event({ action: 'home_hero_ios_click', category: 'engagement', label: 'home_hero_ios_card' })}
            aria-label="Download the Tyre Rescue iPhone app for emergency booking, payment and tracking"
          >
            <span className={styles.appIcon}><HeroIcon name="smartphone" size={22} /></span>
            <span className={styles.appBody}>
              <span className={styles.appTitle}>Your rescue. In your pocket.</span>
              <span className={styles.appDescription}>Emergency booking, payment and tracking on iPhone.</span>
            </span>
            <span className={styles.appLink}>Get the iPhone app</span>
          </a>

          <ul className={styles.benefits} aria-label="Tyre Rescue service benefits">
            <li><HeroIcon name="location" size={16} />We come to you</li>
            <li><HeroIcon name="shield" size={16} />Secure payment</li>
            <li><HeroIcon name="tracking" size={16} />Follow your booking</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
