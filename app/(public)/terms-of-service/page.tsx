import { Metadata } from 'next';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { TermsContent } from './TermsContent';

export const metadata: Metadata = buildPageMetadata({
  title: 'Terms of Service',
  description:
    'Terms and conditions for using Tyre Rescue mobile tyre fitting services.',
  path: '/terms-of-service',
});

export default function TermsOfServicePage() {
  return <TermsContent />;
}
