import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { HomePage } from './HomePage';
import { DukeHomePage } from '@/components/duke/DukeHomePage';
import { db, homepageMedia } from '@/lib/db';
import { eq, asc } from 'drizzle-orm';
import { JsonLd } from '@/components/seo/JsonLd';
import { getFAQSchema } from '@/lib/seo/schemas';
import { homepageFAQItems } from '@/lib/content/faq';
import { resolveBrandFromHeaders } from '@/lib/config/site';
import { PUBLIC_PRICES as P, gbp } from '@/lib/pricing';
import { absoluteUrl, buildPageMetadata } from '@/lib/seo/metadata';

export async function generateMetadata(): Promise<Metadata> {
  const brand = resolveBrandFromHeaders(await headers());

  if (brand.key === 'duke_street_tyres') {
    return {
      title: {
        absolute: 'Duke Street Tyres | Mobile Tyre Fitting Glasgow, Edinburgh & Dundee',
      },
      description:
        'Book emergency call-out or scheduled mobile tyre fitting with Duke Street Tyres across Glasgow, Edinburgh and Dundee using the shared live dispatch platform.',
      keywords: [
        'Duke Street Tyres',
        'mobile tyre fitting Glasgow',
        'mobile tyre fitting Edinburgh',
        'mobile tyre fitting Dundee',
        'emergency tyre fitting Glasgow',
        'tyres Glasgow',
        'puncture repair Glasgow',
        'roadside tyre fitting Scotland',
      ].join(', '),
      alternates: {
        canonical: brand.productionUrl,
      },
      authors: [{ name: brand.name }],
      creator: brand.name,
      publisher: brand.name,
      metadataBase: new URL(brand.productionUrl),
      openGraph: {
        title: 'Duke Street Tyres | Mobile Tyre Fitting',
        description:
          'Book mobile tyre fitting through the same live dispatch platform used by the Tyre Rescue operations team.',
        url: brand.productionUrl,
        siteName: brand.name,
        images: [
          {
            url: '/duke-street-tyres-van.webp',
            width: 1200,
            height: 630,
            alt: 'Duke Street Tyres mobile tyre fitting',
          },
        ],
      },
      twitter: {
        card: 'summary_large_image',
        title: 'Duke Street Tyres | Mobile Tyre Fitting',
        description:
          'Book emergency call-out or scheduled mobile tyre fitting with Duke Street Tyres across Glasgow, Edinburgh and Dundee.',
        images: ['/duke-street-tyres-van.webp'],
      },
    };
  }

  // No database work here: this page renders per request (brand by host), so
  // slow metadata would be streamed after <head> instead of sitting in it.
  return buildPageMetadata({
    title: 'Mobile Tyre Fitting Scotland | Glasgow & Edinburgh | Tyre Rescue',
    absoluteTitle: true,
    description:
      `Mobile tyre fitting across Scotland — Glasgow, Edinburgh, Aberdeen, Inverness and beyond. Flat tyre? We come to you. Visits from ${gbp(P.mobileJobFrom)} + tyre. Call 0333 015 2519.`,
    path: '/',
    socialTitle: 'Mobile Tyre Fitting Scotland | Tyre Rescue',
    socialDescription:
      `Flat tyre anywhere in Scotland? We come to you — Glasgow, Edinburgh, Aberdeen, Inverness, Highlands and Islands. Fitting visit from ${gbp(P.mobileJobFrom)} + tyre. Call 0333 015 2519.`,
  });
}


// Cap the number of hero slides to limit JS hydration cost and image bytes.
const MAX_HERO_SLIDES = 5;
const HERO_BACKGROUND_SRC = '/images/home/hero-roadside-rescue.jpg';

export default async function Page() {
  const brand = resolveBrandFromHeaders(await headers());

  if (brand.key === 'duke_street_tyres') {
    return <DukeHomePage />;
  }

  // Fetch active hero slides from DB (cap to MAX_HERO_SLIDES)
  const dbSlides = await db
    .select({
      id: homepageMedia.id,
      src: homepageMedia.src,
      alt: homepageMedia.alt,
      eyebrow: homepageMedia.eyebrow,
      title: homepageMedia.title,
      caption: homepageMedia.caption,
      objectPosition: homepageMedia.objectPosition,
      animationStyle: homepageMedia.animationStyle,
    })
    .from(homepageMedia)
    .where(eq(homepageMedia.isActive, true))
    .orderBy(asc(homepageMedia.sortOrder))
    .limit(MAX_HERO_SLIDES);

  return (
    <>
      <link
        rel="preload"
        as="image"
        href={HERO_BACKGROUND_SRC}
        fetchPriority="high"
      />
      <HomePage />
      <JsonLd data={getFAQSchema(homepageFAQItems)} />
      {dbSlides.length > 0 && (
        <JsonLd
          data={{
            '@context': 'https://schema.org',
            '@type': 'ImageGallery',
            name: 'Tyre Rescue Mobile Tyre Fitting Gallery',
            description: 'Professional mobile tyre fitting service images showcasing our team, equipment, and service quality.',
            image: dbSlides.map((s) => ({
              '@type': 'ImageObject',
              url: absoluteUrl(s.src),
              name: s.title,
              description: s.alt,
              caption: s.caption ?? s.alt,
            })),
          }}
        />
      )}
    </>
  );
}
