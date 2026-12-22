import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typescript: {
    tsconfigPath: 'tsconfig.next.json',
  },
  // Google's text-to-speech client (the phone receptionist's voice) loads its gRPC
  // definitions from files at run time: Node requires it as it is, unbundled.
  // The passkey (WebAuthn) verifier is security code: it runs from node_modules exactly as the tests run it, not rebundled.
  serverExternalPackages: ['@google-cloud/text-to-speech', '@simplewebauthn/server'],
  // Allow the Expo web dev apps (assisted-chat, driver-app, customer app) to call the Next.js
  // dev server cross-origin. This only applies in development; production CORS
  // is handled by the proxy function.
  allowedDevOrigins: [
    'http://localhost:8081',
    'http://localhost:8082',
    'http://localhost:8083',
    'http://localhost:8084',
    'http://localhost:8095',
    'http://localhost:8096',
    'http://127.0.0.1:8081',
    'http://127.0.0.1:8082',
    'http://127.0.0.1:8083',
    'http://127.0.0.1:8084',
    'http://127.0.0.1:8095',
    'http://127.0.0.1:8096',
    // LAN IP for Expo web on device (matches EXPO_PUBLIC_API_BASE_URL host in .env.local).
    // Update if the dev machine IP changes.
    'http://192.168.1.161:8081',
    'http://192.168.1.161:8082',
    'http://192.168.1.161:8083',
    'http://192.168.1.161:8084',
    'http://192.168.1.161:8095',
    'http://192.168.1.161:8096',
  ],
  images: {
    // Prefer AVIF then WebP — both ~30-50% smaller than the JPEG/PNG fallback.
    formats: ['image/avif', 'image/webp'],
    // Cache optimized images for 30 days at the CDN edge (default is 60s).
    minimumCacheTTL: 60 * 60 * 24 * 30,
    // Next.js 16 restricts qualities to [75] by default. Allow the values we
    // actually use across the app (HomeImageShowcase uses 60).
    qualities: [60, 75],
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'api.mapbox.com',
      },
      {
        protocol: 'https',
        hostname: '*.blob.vercel-storage.com',
      },
      {
        protocol: 'https',
        hostname: 'tile.openstreetmap.org',
      },
    ],
  },
  async headers() {
    return [
      {
        // Long-cache hero / static images that rarely change.
        source: '/images/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)' },
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              // Scripts: Stripe, Mapbox, Google Tag Manager (gtag.js loader), GA4, Google Ads, Clarity, Facebook Pixel, Trustpilot.
              "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com https://api.mapbox.com https://www.googletagmanager.com https://www.google-analytics.com https://www.googleadservices.com https://www.clarity.ms https://connect.facebook.net https://widget.trustpilot.com",
              "style-src 'self' 'unsafe-inline' https://api.mapbox.com https://fonts.googleapis.com",
              // Images / pixels: GA4, GTM, Google Ads conversion pixels (googleadservices, doubleclick, google.com cross-domain ping), Facebook Pixel.
              "img-src 'self' data: blob: https://api.mapbox.com https://*.blob.vercel-storage.com https://tile.openstreetmap.org https://www.google-analytics.com https://www.googletagmanager.com https://www.googleadservices.com https://googleads.g.doubleclick.net https://stats.g.doubleclick.net https://www.google.com https://www.google.co.uk https://www.facebook.com https://pagead2.googlesyndication.com",
              "font-src 'self' https://fonts.gstatic.com",
              // XHR/beacon: GA4 collect, GTM container, Google Ads conversion (googleadservices + doubleclick + td.doubleclick.net for conversion linker), analytics.google.com, Stripe API, Mapbox, Clarity, Facebook, Trustpilot.
              "connect-src 'self' https://api.mapbox.com https://*.mapbox.com https://api.stripe.com https://events.mapbox.com https://www.google-analytics.com https://region1.google-analytics.com https://analytics.google.com https://www.googletagmanager.com https://www.googleadservices.com https://googleads.g.doubleclick.net https://stats.g.doubleclick.net https://td.doubleclick.net https://www.google.com https://www.google.co.uk https://www.clarity.ms https://www.facebook.com https://pagead2.googlesyndication.com https://widget.trustpilot.com",
              // Frames: Stripe checkout, Trustpilot widget, Google Ads conversion iframe, and Google Maps embeds.
              "frame-src https://js.stripe.com https://hooks.stripe.com https://widget.trustpilot.com https://td.doubleclick.net https://bid.g.doubleclick.net https://www.google.com https://www.google.co.uk https://maps.google.com",
              "worker-src 'self' blob:",
              "object-src 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
          },
        ],
      },
    ];
  },
  async redirects() {
    return [
      { source: '/home', destination: '/', permanent: true },
      { source: '/emergency/tyre-help', destination: '/emergency', permanent: true },
      { source: '/emergency-tyre-fitting', destination: '/emergency', permanent: true },
      { source: '/book-tyre-fitting', destination: '/book', permanent: true },
      // Short legal URLs were linked from checkout and otherwise fell through to /login.
      { source: '/terms', destination: '/terms-of-service', permanent: true },
      { source: '/privacy', destination: '/privacy-policy', permanent: true },
      { source: '/services/:city', destination: '/mobile-tyre-fitting/:city', permanent: true },
      // Tyre repair and tyre fitting were duplicates of puncture repair and
      // mobile tyre fitting, competing for the same searches. Their old pages
      // go straight to the page that now covers them, never through a chain.
      { source: '/tyre-repair/:city', destination: '/puncture-repair/:city', permanent: true },
      { source: '/tyre-repair/:city/:area', destination: '/puncture-repair/:city/:area', permanent: true },
      { source: '/tyre-fitting/:city', destination: '/mobile-tyre-fitting/:city', permanent: true },
      { source: '/tyre-fitting/:city/:area', destination: '/mobile-tyre-fitting/:city/:area', permanent: true },
      {
        source: '/mobile-tyre-fitting-price/:city',
        destination: '/mobile-tyre-fitting-:city-price',
        permanent: true,
      },
      // Blog articles linked to these two addresses until December 2026, but no
      // article ever lived there. They go to the article on the same subject.
      {
        source: '/blog/ev-tyre-fitting-scotland',
        destination: '/blog/electric-vehicle-tyres-scotland',
        permanent: true,
      },
      {
        source: '/blog/mobile-tyre-fitting-stirling-central-scotland',
        destination: '/blog/mobile-tyre-fitting-stirling-falkirk',
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/mobile-tyre-fitting-:city-price',
        destination: '/mobile-tyre-fitting-price/:city',
      },
    ];
  },
};

export default nextConfig;
