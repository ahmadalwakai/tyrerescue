import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { articles } from '@/lib/blog/articles';

const root = process.cwd();

function readSource(relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8');
}

const paidLandingCopyFiles = [
  'app/layout.tsx',
  'app/(public)/mobile-tyre-fitting/page.tsx',
  'app/(public)/puncture-repair/page.tsx',
  'app/(public)/contact/page.tsx',
  'app/(public)/contact/ContactContent.tsx',
  'app/(public)/emergency-tyre-fitting-near-me/page.tsx',
  'app/(public)/emergency-tyre-fitting/[city]/[area]/page.tsx',
  'app/(public)/puncture-repair/[city]/[area]/page.tsx',
  'app/(public)/[service]/[city]/page.tsx',
  'app/(public)/[service]/[city]/[area]/page.tsx',
  'app/(public)/services/[city]/page.tsx',
  'app/(public)/services/[city]/CityServiceContent.tsx',
  'components/marketing/EmergencyHero.tsx',
  'components/marketing/EmergencyServiceCards.tsx',
  'components/marketing/EmergencyTrustBar.tsx',
  'components/marketing/EmergencyTyreLanding.tsx',
  'components/marketing/emergency-faq-data.ts',
  'components/seo/ServiceCityContent.tsx',
  'components/seo/ServiceAreaContent.tsx',
  'lib/content/serviceCityFaq.ts',
  'lib/seo/emergencyMetadata.ts',
  'lib/seo/schemas.ts',
] as const;

describe('paid landing contact and availability invariants', () => {
  it('keeps the floating contact bar on root puncture repair and off descendant CTA pages', () => {
    const source = readSource('components/ui/FloatingContactBar.tsx');

    expect(source).toContain("const HIDDEN_ROUTES = ['/emergency'];");
    expect(source).toContain("'/puncture-repair/'");
    expect(source).toContain('HIDDEN_ROUTES.includes(pathname)');
    expect(source).toContain('pathname.startsWith(p)');
    // The business line, with no environment override that could outlive a number change.
    expect(source).toContain('const PHONE_NUMBER: string = BUSINESS_PHONE_DISPLAY;');
    expect(source).not.toContain('NEXT_PUBLIC_PHONE_NUMBER');
    expect(source).toContain('buildWhatsAppHref(FALLBACK_WHATSAPP_MESSAGE, WHATSAPP_PHONE)');
  });

  // Hours confirmed by the owner on 2026-11-30: phone support runs 24/7; only
  // the Glasgow workshop keeps 8am-midnight hours. Refined on 2026-12-16:
  // callouts run 24/7 in Glasgow and the Central Belt; elsewhere customers call
  // to confirm their time.
  const limitedPhoneHours = /phone support is available 8\s?am|we (?:only )?operate from 8\s?am|open 8am to midnight, every day<\/Text>/i;

  it('never limits phone or emergency cover to workshop hours on paid landing pages', () => {
    for (const file of [...paidLandingCopyFiles, 'app/(public)/help/HelpContent.tsx', 'app/(public)/HomePage.tsx', 'lib/content/faq.ts']) {
      expect(readSource(file), file).not.toMatch(limitedPhoneHours);
    }
    const contact = readSource('app/(public)/contact/ContactContent.tsx');
    expect(contact).toContain('Phone support is available 24 hours a day, 7 days a week.');
    expect(contact).toContain('Emergency callouts run round the clock in {ROUND_THE_CLOCK_AREA}');
    expect(contact).toContain('Phone: 24/7. Callouts: 24/7 in {ROUND_THE_CLOCK_AREA}');
    expect(contact).toContain('Workshop: 8am to midnight, every day');
  });

  it('keeps blog copy consistent with 24/7 phone cover', () => {
    for (const article of articles) {
      const publicCopy = `${article.title}
${article.description}
${article.content}`;
      expect(publicCopy, article.slug).not.toMatch(/phone support is available 8\s?am|lines (?:are )?open 8\s?am/i);
    }
  });

  it('records the confirmed hours in the Google Ads route audit', () => {
    const recommendations = readSource('lib/google-ads/recommendations.ts');
    const landingPageMap = readSource('lib/google-ads/landing-page-map.ts');

    expect(recommendations).not.toContain("id: 'contact-hours-conflict'");
    expect(landingPageMap).toContain('confirmed by Ahmad on 2026-11-30');
    expect(`${recommendations}
${landingPageMap}`).not.toMatch(/emergency pages imply|hours conflict|before ad copy uses 24\/7/i);
  });

  it('keeps the 24-hour intent page stating where round-the-clock cover runs', () => {
    const source = readSource('app/(public)/24-hour-tyre-fitting/page.tsx');

    expect(source).toContain('We operate 24 hours a day, 7 days a week in Glasgow and the Central Belt, and cover the rest of Scotland too.');
    expect(source).not.toMatch(limitedPhoneHours);
  });

  it('does not alter campaign budget, geography or bid strategy', () => {
    const source = readSource('lib/ads/emergencyCampaign.ts');

    expect(source).toContain("dailyBudget: 380,");
    expect(source).toContain("monthlyBudget: 11400,");
    expect(source).toContain("initialStrategy: 'Maximize Conversions',");
    expect(source).toContain("targetCpaRange: [18, 22],");
    expect(source).toContain("label: 'All of Scotland — Glasgow to Shetland',");
    expect(source).toContain('excluded: [],');
    expect(source).toContain("service: '24/7 emergency mobile tyre fitting'");
  });
});
