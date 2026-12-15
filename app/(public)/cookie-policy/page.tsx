import { Metadata } from 'next';
import { buildPageMetadata } from '@/lib/seo/metadata';
import { CookieContent } from './CookieContent';

export const metadata: Metadata = buildPageMetadata({
  title: 'Cookie Policy',
  description:
    'Learn about how Tyre Rescue uses cookies and similar technologies on our website.',
  path: '/cookie-policy',
});

export default function CookiePolicyPage() {
  return <CookieContent />;
}
