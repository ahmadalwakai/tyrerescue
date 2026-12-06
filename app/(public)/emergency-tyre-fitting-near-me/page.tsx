import type { Metadata } from 'next';
import { JsonLd } from '@/components/seo/JsonLd';
import {
  getEmergencyServiceSchema,
  getBreadcrumbSchema,
  getFAQSchema,
} from '@/lib/seo/schemas';
import { EmergencyTyreLanding } from '@/components/marketing/EmergencyTyreLanding';
import { EMERGENCY_PAGE_FAQS } from '@/components/marketing/emergency-faq-data';
import type { ServiceArea } from '@/components/marketing/EmergencyServiceAreas';
import { buildPageMetadata, DEFAULT_OG_IMAGE } from '@/lib/seo/metadata';

const PHONE_DISPLAY =
  process.env.NEXT_PUBLIC_PHONE_NUMBER ?? '0333 015 2519';
const PHONE_HREF = `tel:${PHONE_DISPLAY.replace(/\s/g, '')}`;

const SERVICE_AREAS: ServiceArea[] = [
  { name: 'Glasgow', href: '/emergency-tyre-fitting/glasgow' },
  { name: 'Edinburgh', href: '/emergency-tyre-fitting/edinburgh' },
  { name: 'Aberdeen', href: '/emergency-tyre-fitting/aberdeen' },
  { name: 'Inverness', href: '/emergency-tyre-fitting/inverness' },
  { name: 'Dundee', href: '/emergency-tyre-fitting/dundee' },
  { name: 'Stirling', href: '/emergency-tyre-fitting/stirling' },
  { name: 'Falkirk', href: '/emergency-tyre-fitting/falkirk' },
  { name: 'Perth', href: '/emergency-tyre-fitting/perth' },
  { name: 'Paisley', href: '/emergency-tyre-fitting/paisley' },
  { name: 'Hamilton', href: '/emergency-tyre-fitting/hamilton' },
  { name: 'Motherwell', href: '/emergency-tyre-fitting/motherwell' },
  { name: 'Kilmarnock', href: '/emergency-tyre-fitting/kilmarnock' },
  { name: 'Ayr', href: '/emergency-tyre-fitting/ayr' },
  { name: 'Kirkcaldy', href: '/emergency-tyre-fitting/kirkcaldy' },
  { name: 'Dunfermline', href: '/emergency-tyre-fitting/dunfermline' },
  { name: 'Elgin', href: '/emergency-tyre-fitting/elgin' },
  { name: 'Fort William', href: '/emergency-tyre-fitting/fort-william' },
  { name: 'Galashiels', href: '/emergency-tyre-fitting/galashiels' },
  { name: 'Isle of Skye', href: '/emergency-tyre-fitting/isle-of-skye' },
  { name: 'Oban', href: '/emergency-tyre-fitting/oban' },
];

export const metadata: Metadata = buildPageMetadata({
  title: 'Emergency Mobile Tyre Fitting Near Me | Scotland',
  description:
    'Flat tyre? Our mobile fitters come to your exact location, 24/7, across Scotland — Glasgow, Edinburgh, Aberdeen, Inverness and beyond. Call 0333 015 2519.',
  path: '/emergency-tyre-fitting-near-me',
  socialTitle: 'Emergency Mobile Tyre Fitting Near Me | All of Scotland | Tyre Rescue',
  socialDescription:
    'Flat tyre or roadside emergency? Tyre Rescue mobile fitters cover all of Scotland 24/7 — Glasgow to Shetland, Borders to Western Isles.',
  image: { ...DEFAULT_OG_IMAGE, alt: 'Tyre Rescue emergency mobile tyre fitting near you' },
});

export default function EmergencyTyreFittingNearMePage() {
  return (
    <>
      <EmergencyTyreLanding
        phoneDisplay={PHONE_DISPLAY}
        phoneHref={PHONE_HREF}
        serviceAreas={SERVICE_AREAS}
        faqs={EMERGENCY_PAGE_FAQS}
      />
      <JsonLd data={getEmergencyServiceSchema()} />
      <JsonLd
        data={getBreadcrumbSchema([
          { name: 'Home', path: '/' },
          {
            name: 'Emergency Tyre Fitting Near Me',
            path: '/emergency-tyre-fitting-near-me',
          },
        ])}
      />
      <JsonLd data={getFAQSchema(EMERGENCY_PAGE_FAQS)} />
    </>
  );
}
