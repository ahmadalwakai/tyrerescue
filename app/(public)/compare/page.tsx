import type { Metadata } from 'next';
import { CompareIndexContent } from './CompareIndexContent';
import { JsonLd } from '@/components/seo/JsonLd';
import { buildPageMetadata } from '@/lib/seo/metadata';

export const metadata: Metadata = buildPageMetadata({
  title: 'Tyre Rescue vs Kwik Fit, RAC, AA, Black Circles & More | Scotland',
  absoluteTitle: true,
  description:
    'How Tyre Rescue compares with Kwik Fit, RAC, AA, Black Circles, Tyres on the Drive, Arnold Clark and Protyre for mobile tyre fitting across Scotland.',
  path: '/compare',
});

export default function ComparePage() {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Tyre Rescue vs Competitors',
    description: 'Compare Tyre Rescue with leading tyre fitting providers in Scotland.',
    url: 'https://www.tyrerescue.uk/compare',
    mainEntity: {
      '@type': 'ItemList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Tyre Rescue vs Kwik Fit', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-kwik-fit' },
        { '@type': 'ListItem', position: 2, name: 'Tyre Rescue vs National Tyres', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-national-tyres' },
        { '@type': 'ListItem', position: 3, name: 'Tyre Rescue vs ATS Euromaster', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-ats-euromaster' },
        { '@type': 'ListItem', position: 4, name: 'Tyre Rescue vs Halfords', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-halfords' },
        { '@type': 'ListItem', position: 5, name: 'Tyre Rescue vs Arnold Clark Tyres', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-arnold-clark-tyres' },
        { '@type': 'ListItem', position: 6, name: 'Tyre Rescue vs Protyre', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-protyre' },
        { '@type': 'ListItem', position: 7, name: 'Tyre Rescue vs Tyres on the Drive', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-tyres-on-the-drive' },
        { '@type': 'ListItem', position: 8, name: 'Tyre Rescue vs Black Circles', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-black-circles' },
        { '@type': 'ListItem', position: 9, name: 'Tyre Rescue vs RAC Breakdown', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-rac-breakdown' },
        { '@type': 'ListItem', position: 10, name: 'Tyre Rescue vs AA Breakdown', url: 'https://www.tyrerescue.uk/compare/tyre-rescue-vs-aa-breakdown' },
      ],
    },
  };

  return (
    <>
      <JsonLd data={jsonLd} />
      <CompareIndexContent />
    </>
  );
}
