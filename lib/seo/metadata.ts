import type { Metadata } from 'next';
import { SITE_URL } from '@/lib/config/site';

export const SITE_NAME = 'Tyre Rescue';

/**
 * Real 1200x630 social card (cropped from the existing van photo in
 * public/images/home/slide-4). The old default pointed at a 1024x1536 portrait
 * image while declaring 1200x630, so link previews were cropped badly.
 */
export const DEFAULT_OG_IMAGE = {
  url: '/images/og/tyre-rescue-og.jpg',
  width: 1200,
  height: 630,
  alt: 'Tyre Rescue mobile tyre fitting vans',
} as const;

export type SocialImage = {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly alt: string;
};

/** Absolute production URL for a site path ('/' maps to the bare origin). */
export function absoluteUrl(path: string): string {
  if (/^https?:\/\//.test(path)) return path;
  if (!path || path === '/') return SITE_URL;
  return `${SITE_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

export interface PageMetadataInput {
  /** Page title without the brand; the root layout template appends " | Tyre Rescue". */
  title: string;
  description: string;
  /** Canonical path of the page, e.g. "/puncture-repair". */
  path: string;
  /** Use the title exactly as given (no template), e.g. when it already ends with the brand. */
  absoluteTitle?: boolean;
  /** Optional shorter or punchier wording for link previews. */
  socialTitle?: string;
  socialDescription?: string;
  image?: SocialImage;
  type?: 'website' | 'article';
  publishedTime?: string;
  modifiedTime?: string;
  /** Keep the page out of search results (links are still followed). */
  noIndex?: boolean;
}

/**
 * One place to build page metadata so every indexable page gets a matching
 * canonical, og:url, Open Graph and Twitter card. Next merges metadata
 * shallowly, so a page that sets `openGraph` replaces the root one entirely;
 * this helper always sends the full set.
 */
export function buildPageMetadata(input: PageMetadataInput): Metadata {
  const fullTitle = input.absoluteTitle ? input.title : `${input.title} | ${SITE_NAME}`;
  const canonical = absoluteUrl(input.path);
  const image = input.image ?? DEFAULT_OG_IMAGE;
  const socialTitle = input.socialTitle ?? fullTitle;
  const socialDescription = input.socialDescription ?? input.description;
  const type = input.type ?? 'website';

  return {
    title: input.absoluteTitle ? { absolute: input.title } : input.title,
    description: input.description,
    alternates: { canonical },
    openGraph: {
      title: socialTitle,
      description: socialDescription,
      url: canonical,
      siteName: SITE_NAME,
      locale: 'en_GB',
      images: [{ ...image }],
      ...(type === 'article'
        ? {
            type: 'article' as const,
            ...(input.publishedTime ? { publishedTime: input.publishedTime } : {}),
            ...(input.modifiedTime ? { modifiedTime: input.modifiedTime } : {}),
          }
        : { type: 'website' as const }),
    },
    twitter: {
      card: 'summary_large_image',
      title: socialTitle,
      description: socialDescription,
      images: [{ url: image.url, alt: image.alt }],
    },
    ...(input.noIndex ? { robots: { index: false, follow: true } } : {}),
  };
}
