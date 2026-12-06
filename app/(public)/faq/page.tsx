import { Metadata } from 'next';
import { FAQContent } from './FAQContent';
import { faqItems, buildFAQPageJsonLd } from '@/lib/content/faq';
import { JsonLd } from '@/components/seo/JsonLd';
import { PUBLIC_PRICES as P, gbp } from '@/lib/pricing';
import { buildPageMetadata } from '@/lib/seo/metadata';

export const metadata: Metadata = buildPageMetadata({
  title: 'Mobile Tyre Fitting FAQ | Scotland',
  description:
    `Answers to common questions about mobile tyre fitting in Scotland — coverage, response times, visits from ${gbp(P.mobileJobFrom)} plus the tyre, emergency callouts and booking.`,
  path: '/faq',
});

export default function FAQPage() {
  const jsonLd = buildFAQPageJsonLd(faqItems);

  return (
    <>
      <JsonLd data={jsonLd} />
      <FAQContent />
    </>
  );
}
