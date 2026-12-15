import type { Metadata } from 'next';
import type { ReactNode } from 'react';

// Location-share links carry a private token: keep them out of search results
// and do not pass the token to other sites in the Referer header.
export const metadata: Metadata = {
  title: 'Share Your Location',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function LocateLayout({ children }: { children: ReactNode }) {
  return children;
}
