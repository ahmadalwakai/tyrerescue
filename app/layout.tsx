import type { Metadata } from 'next';
import { Inter, Bebas_Neue } from 'next/font/google';
import { headers } from 'next/headers';
import { Providers } from '@/components/providers';
import { CookieBanner } from '@/components/ui/CookieBanner';
import { AnalyticsProvider } from '@/components/ui/AnalyticsProvider';
import { CallMeBack } from '@/components/ui/CallMeBack';
import { BookingReminder } from '@/components/ui/BookingReminder';
import { FloatingContactBar } from '@/components/ui/FloatingContactBar';
import { VisitorTracker } from '@/components/VisitorTracker';
import { PageviewTracker } from '@/components/analytics/PageviewTracker';
import { JsonLd } from '@/components/seo/JsonLd';
import { getSiteGraphSchema } from '@/lib/seo/schemas';
import { DEFAULT_OG_IMAGE, SITE_NAME } from '@/lib/seo/metadata';
import { getSiteUrl, resolveBrandFromHeaders } from '@/lib/config/site';
import { GA_MEASUREMENT_ID, ADS_CONVERSION_IDS } from '@/lib/analytics/gtag';
import { GOOGLE_CONSENT_DEFAULT } from '@/lib/analytics/consent';
import { getGoogleAdsWebsiteCallConfig } from '@/lib/analytics/website-calls';
import Script from 'next/script';
import { analyticsPrivacyBootstrap } from '@/lib/analytics/private-urls';
import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-body',
});

const bebasNeue = Bebas_Neue({
  weight: '400',
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-display',
});

// Root defaults only. There is deliberately no canonical, og:url or social
// title here: Next merges metadata shallowly, so values set at the root were
// inherited by every page that did not override them, which pointed their
// canonical and share previews at the homepage. Pages set their own through
// `buildPageMetadata` (lib/seo/metadata.ts); a page without its own social
// title falls back to its <title> and description.
export const metadata: Metadata = {
  title: {
    default: 'Mobile Tyre Fitting Scotland | 24/7 | Tyre Rescue',
    template: '%s | Tyre Rescue',
  },
  description:
    'Mobile tyre fitting, emergency tyre replacement and puncture repair across Scotland, 24/7 in Glasgow and the Central Belt. We come to you. Call 0131 287 7618.',
  applicationName: 'Tyre Rescue',
  authors: [{ name: 'Tyre Rescue' }],
  creator: 'Tyre Rescue',
  publisher: 'Tyre Rescue',
  formatDetection: {
    email: false,
    address: false,
    telephone: false,
  },
  metadataBase: new URL(getSiteUrl()),
  openGraph: {
    siteName: SITE_NAME,
    locale: 'en_GB',
    type: 'website',
    images: [{ ...DEFAULT_OG_IMAGE }],
  },
  twitter: {
    card: 'summary_large_image',
    images: [{ url: DEFAULT_OG_IMAGE.url, alt: DEFAULT_OG_IMAGE.alt }],
  },
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '48x48' },
      { url: '/icon-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icon-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
    shortcut: '/favicon.ico',
    apple: [
      { url: '/apple-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
  manifest: '/manifest.webmanifest',
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-video-preview': -1,
      'max-image-preview': 'large',
      'max-snippet': -1,
    },
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const brand = resolveBrandFromHeaders(await headers());
  const isDukeStreet = brand.key === 'duke_street_tyres';
  const websiteCallConfig = isDukeStreet ? null : getGoogleAdsWebsiteCallConfig(brand.phoneDisplay);
  const gtagInitScript = [
    'window.dataLayer=window.dataLayer||[];',
    analyticsPrivacyBootstrap(),
    'window.gtag=gtag;',
    `window.__TR_WEBSITE_CALL_CONFIG=${JSON.stringify(websiteCallConfig)};`,
    `gtag('consent','default',${JSON.stringify(GOOGLE_CONSENT_DEFAULT)});`,
    // Without ad_storage consent, carry ad-click info in internal link URLs so
    // conversions from visitors who decline cookies can still be measured.
    "gtag('set','url_passthrough',true);",
    'gtag(\'js\',new Date());',
    `gtag('config',${JSON.stringify(GA_MEASUREMENT_ID)},{send_page_view:false});`,
    ...ADS_CONVERSION_IDS.map((id) => `gtag('config',${JSON.stringify(id)});`),
  ].join('');

  return (
    <html lang="en-GB" className={`${inter.variable} ${bebasNeue.variable}`} suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://www.googletagmanager.com" crossOrigin="" />
        <link rel="dns-prefetch" href="https://www.google-analytics.com" />
        <link rel="dns-prefetch" href="https://widget.trustpilot.com" />
        {!isDukeStreet ? <JsonLd data={getSiteGraphSchema()} /> : null}
        {/* Consent default must be set before gtag.js loads. Inline & minimal. */}
        <script
          dangerouslySetInnerHTML={{
            __html: gtagInitScript,
          }}
        />
        <Script
          src={`https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`}
          strategy="afterInteractive"
        />
      </head>
      <body className={inter.className} suppressHydrationWarning>
        <Script
          src="https://widget.trustpilot.com/bootstrap/v5/tp.widget.bootstrap.min.js"
          strategy="lazyOnload"
        />
        <a
          href="#main-content"
          className="skip-nav"
        >
          Skip to main content
        </a>
        <Providers>
          {children}
          <CookieBanner />
          <AnalyticsProvider />
          <PageviewTracker />
          {!isDukeStreet ? <CallMeBack /> : null}
          {!isDukeStreet ? <BookingReminder /> : null}
          {!isDukeStreet ? <FloatingContactBar /> : null}
          <VisitorTracker />
        </Providers>
      </body>
    </html>
  );
}
