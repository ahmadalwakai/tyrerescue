import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { buildPageMetadata } from '@/lib/seo/metadata';

// The quote page is a client component, so its metadata lives here.
export const metadata: Metadata = buildPageMetadata({
  title: 'Instant Tyre Fitting Quote',
  description:
    'Get a live price range for mobile tyre fitting in Scotland. Choose your tyre size and service, see the price, then book online — no phone call needed.',
  path: '/quote',
});

export default function QuoteLayout({ children }: { children: ReactNode }) {
  return children;
}
