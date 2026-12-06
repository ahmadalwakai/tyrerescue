import { Metadata } from 'next';
import Link from 'next/link';
import { JsonLd } from '@/components/seo/JsonLd';
import { getFAQSchema, getBreadcrumbSchema } from '@/lib/seo/schemas';
import { parsePricingRules, type PricingRules } from '@/lib/pricing-engine';
import { buildPricingFaqs } from '@/lib/pricing-faq';
import { buildPageMetadata } from '@/lib/seo/metadata';

// The answers are written from the live pricing rules. Re-read them hourly.
export const revalidate = 3600;

export const metadata: Metadata = buildPageMetadata({
  title: 'Tyre Fitting Pricing FAQ',
  description:
    'Common questions about our mobile tyre fitting prices: what fitting, travel, weekends, weather and emergency callouts cost, and how your quote is made up.',
  path: '/pricing-faq',
});

/**
 * The same rules the quote endpoint reads. If the database cannot be reached
 * (a preview build, an outage) the engine's own defaults are used, which is
 * also what a quote falls back to for any rule the table does not hold.
 */
async function loadPricingRules(): Promise<PricingRules> {
  try {
    const [{ db }, { pricingRules }] = await Promise.all([
      import('@/lib/db'),
      import('@/lib/db/schema'),
    ]);
    const rows = await db.select().from(pricingRules);
    return parsePricingRules(rows.map((r) => ({ key: r.key, value: r.value })));
  } catch {
    return parsePricingRules([]);
  }
}

export default async function PricingFAQPage() {
  const faqs = buildPricingFaqs(await loadPricingRules());

  return (
    <>
      <JsonLd data={getFAQSchema(faqs)} />
      <JsonLd
        data={getBreadcrumbSchema([
          { name: 'Home', path: '/' },
          { name: 'Pricing FAQ', path: '/pricing-faq' },
        ])}
      />

      <main style={{ maxWidth: 760, margin: '0 auto', padding: '2rem 1rem' }}>
        <h1>Tyre Fitting Pricing FAQ</h1>
        <p style={{ fontSize: '1.125rem', lineHeight: 1.7, marginBottom: '2rem' }}>
          Straightforward answers about how we price mobile tyre fitting across all of Scotland — Glasgow, Edinburgh, Aberdeen, Inverness, Highlands and Islands.
        </p>

        <dl>
          {faqs.map((faq, i) => (
            <div key={i} style={{ marginBottom: '1.5rem' }}>
              <dt style={{ fontWeight: 700, fontSize: '1.05rem', marginBottom: '0.35rem' }}>
                {faq.question}
              </dt>
              <dd style={{ margin: 0, lineHeight: 1.7 }}>{faq.answer}</dd>
            </div>
          ))}
        </dl>

        <nav
          aria-label="Related pages"
          style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginTop: '2rem' }}
        >
          <Link href="/book" style={{ fontWeight: 600 }}>
            Get an Instant Quote →
          </Link>
        </nav>
      </main>
    </>
  );
}
