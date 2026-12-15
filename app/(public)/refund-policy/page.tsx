import { Metadata } from 'next';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { RefundContent } from './RefundContent';

export const metadata: Metadata = buildPageMetadata({
  title: 'Refund Policy',
  description:
    'Our refund policy for Tyre Rescue mobile tyre fitting services. Learn how cancellations and refunds work.',
  path: '/refund-policy',
});

export default function RefundPolicyPage() {
  return <RefundContent />;
}
