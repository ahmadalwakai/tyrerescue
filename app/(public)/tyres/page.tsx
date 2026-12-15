import { Suspense } from 'react';
import { Metadata } from 'next';
import { TyresContent, TyresPageFallback } from './TyresContent';
import { buildPageMetadata } from '@/lib/seo/metadata';

export const metadata: Metadata = buildPageMetadata({
  title: 'Buy Tyres Online Scotland | Mobile Fitting',
  description:
    'Browse budget, mid-range and premium tyres online, fitted at your home, work or roadside across Scotland — Glasgow, Edinburgh, Aberdeen, Inverness and beyond.',
  path: '/tyres',
  socialDescription:
    'Browse and buy tyres online. Mobile fitting to your location across all of Scotland, or fitting at our Glasgow shop. Prices are shown per tyre. Call 0333 015 2519.',
});

export default function TyresPage() {
  return (
    // The catalogue reads the URL's filters on the client, so it renders after
    // hydration; the fallback keeps the heading and intro in the server HTML.
    <Suspense fallback={<TyresPageFallback />}>
      <TyresContent />
    </Suspense>
  );
}
