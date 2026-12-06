import { Metadata } from 'next';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { PrivacyContent } from './PrivacyContent';

export const metadata: Metadata = buildPageMetadata({
  title: 'Privacy Policy',
  description:
    'Read our privacy policy to understand how Tyre Rescue collects, uses and protects your personal data.',
  path: '/privacy-policy',
});

export default function PrivacyPolicyPage() {
  return <PrivacyContent />;
}
