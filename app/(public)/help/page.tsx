import { Metadata } from 'next';
import { HelpContent } from './HelpContent';
import { buildPageMetadata } from '@/lib/seo/metadata';

export const metadata: Metadata = buildPageMetadata({
  title: 'Help Centre | Bookings, Payments & Refunds',
  description:
    'Get help with Tyre Rescue bookings, mobile tyre fitting across Scotland, payments, cancellations, refunds and account support. Call 0333 015 2519 or email our team.',
  path: '/help',
});

export default function HelpPage() {
  return <HelpContent />;
}
