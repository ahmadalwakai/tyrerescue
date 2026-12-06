import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { TrackingLookup } from './TrackingLookup';
import { resolveBrandFromHeaders } from '@/lib/config/site';
import { buildPageMetadata } from '@/lib/seo/metadata';

export async function generateMetadata(): Promise<Metadata> {
  const brand = resolveBrandFromHeaders(await headers());
  const description =
    'Track your mobile tyre fitting booking in real-time. Enter your booking reference to see live driver location and status updates.';

  if (brand.key !== 'duke_street_tyres') {
    return buildPageMetadata({ title: 'Track Your Booking', description, path: '/tracking' });
  }

  return {
    title: { absolute: 'Track Your Booking | Duke Street Tyres' },
    description,
    alternates: { canonical: `${brand.productionUrl}/tracking` },
    authors: [{ name: brand.name }],
    creator: brand.name,
    publisher: brand.name,
    metadataBase: new URL(brand.productionUrl),
    robots: { index: true, follow: true },
  };
}

export default async function TrackingPage() {
  const brand = resolveBrandFromHeaders(await headers());
  return <TrackingLookup brand={brand} />;
}
