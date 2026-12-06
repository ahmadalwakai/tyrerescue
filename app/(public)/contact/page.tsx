import type { Metadata } from 'next';
import { ContactContent } from './ContactContent';
import { JsonLd } from '@/components/seo/JsonLd';
import { getBreadcrumbSchema, getBusinessId, getWebSiteId } from '@/lib/seo/schemas';
import { absoluteUrl, buildPageMetadata } from '@/lib/seo/metadata';

export const metadata: Metadata = buildPageMetadata({
  title: 'Contact Tyre Rescue | 24/7 | 0333 015 2519',
  absoluteTitle: true,
  description:
    'Contact Tyre Rescue for emergency tyre fitting, booking help, payments, cancellations and refunds. Call 0333 015 2519 — available 24/7 across all of Scotland.',
  path: '/contact',
  socialTitle: 'Contact Tyre Rescue | 0333 015 2519',
  socialDescription:
    'Call or message Tyre Rescue for emergency tyre fitting and booking support across all of Scotland.',
});

// The business itself is described once, site-wide, in the root layout graph.
// This page only says that it is the contact page for that business.
const jsonLd = [
  getBreadcrumbSchema([
    { name: 'Home', path: '/' },
    { name: 'Contact', path: '/contact' },
  ]),
  {
    '@context': 'https://schema.org',
    '@type': 'ContactPage',
    '@id': `${absoluteUrl('/contact')}#webpage`,
    url: absoluteUrl('/contact'),
    name: 'Contact Tyre Rescue',
    inLanguage: 'en-GB',
    isPartOf: { '@id': getWebSiteId() },
    about: { '@id': getBusinessId() },
  },
];

export default function ContactPage() {
  return (
    <>
      <JsonLd data={jsonLd} />
      <ContactContent />
    </>
  );
}
