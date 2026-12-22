import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
// Line endings differ between files in this repository; the assertions should not.
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

describe('a van (C) tyre size after the tyre details step', () => {
  it('reaches staff and the driver with its C', () => {
    const details = read('components/booking/StepCustomerDetails.tsx');
    expect(details).toContain("`${width}/${aspect}R${rim}${size.commercial === true ? 'C' : ''}`.slice(0, 20)");
  });

  it('lists van tyres only when a time slot is booked, and shows the C in the size', () => {
    const selection = read('components/booking/StepTyreSelection.tsx');
    expect(selection).toContain("import { isVanTyre } from './StepPricing';");
    expect(selection).toContain(
      'setTyres(state.tyreSize.commercial === true ? listed.filter((tyre) => isVanTyre(tyre)) : listed);',
    );
    expect(selection).not.toContain('setTyres(data.tyres || [])');
    expect(selection).toContain("R{state.tyreSize.rim}{state.tyreSize.commercial === true ? 'C' : ''}");
  });

  it('is kept by a booking link that carries it', () => {
    const page = read('app/(public)/book/page.tsx');
    expect(page).toContain('const SIZE_REGEX = /^(\\d{3})\\/(\\d{2,3})R(\\d{2})(C?)$/i;');
    expect(page).toContain('return van ? { width, aspect, rim, commercial: true } : { width, aspect, rim };');
  });
});

describe('the cart when the kind of booking changes', () => {
  const chooser = read('components/booking/StepServiceType.tsx');

  it('is emptied, so an emergency tyre is not carried into a time slot or the other way', () => {
    expect(chooser).toContain('const switchedType = state.bookingType !== null && state.bookingType !== type;');
    expect(chooser).toContain('...(switchedType ? { selectedTyres: [] } : {}),');
  });
});

describe('layers fixed to the bottom of the booking pages', () => {
  it.each([
    ['components/booking/StepServiceType.tsx', "'calc(env(safe-area-inset-bottom, 0px) + 72px + var(--tr-cookie-h, 0px))'"],
    ['components/booking/StepTyreSelection.tsx', '"calc(env(safe-area-inset-bottom, 0px) + 72px + var(--tr-cookie-h, 0px))"'],
    ['components/booking/CustomerBookingExtras.tsx', '"calc(20px + env(safe-area-inset-bottom, 0px) + var(--tr-cookie-h, 0px))"'],
    ['components/duke/DukeHomePage.tsx', 'bottom="var(--tr-cookie-h, 0px)"'],
    ['components/duke/DukeHomePage.tsx', 'bottom="calc(24px + var(--tr-cookie-h, 0px))"'],
  ])('%s sits above the cookie banner', (file, offset) => {
    expect(read(file)).toContain(offset);
  });
});

describe('the unfinished-booking reminder', () => {
  it('is not shown for an emergency draft that holds no address yet', () => {
    const reminder = read('components/ui/BookingReminder.tsx');
    expect(reminder).toContain("if (parsed.state.bookingType === 'emergency' && !parsed.state.address) return null;");
  });
});

describe('the emergency pages outside the hero', () => {
  it('shows the service area cards on first paint', () => {
    const areas = read('components/marketing/EmergencyServiceAreas.tsx');
    expect(areas).not.toMatch(/anim\.|@\/lib\/animations|fadeUp/);
  });

  it('gives the coverage links a 48px tap target and a heading in customer words', () => {
    const coverage = read('components/marketing/EmergencyCoverageSection.tsx');
    expect(coverage).not.toContain('minH="42px"');
    expect(coverage.match(/minH="48px"/g)).toHaveLength(2);
    expect(coverage).not.toMatch(/landing areas/i);
  });

  it('opens the booking as an emergency job from the puncture repair page', () => {
    const page = read('app/(public)/puncture-repair/page.tsx');
    const hero = page.slice(page.indexOf('<header'), page.indexOf('</header>'));
    expect(hero).toContain('<a href={EMERGENCY_BOOKING_HREF} style={s.ctaSecondary}>Emergency Callout</a>');
    expect(hero).not.toContain('href="/emergency"');
  });
});

describe('the city hub component', () => {
  const hub = read('components/seo/ServiceCityContent.tsx');
  const page = read('app/(public)/[service]/[city]/page.tsx');

  it('is handed its city data by the server page and imports no data file itself', () => {
    expect(hub).not.toMatch(/^import \{[^}]*\} from '@\/lib\/(?:areas|data\/cityContent|data\/neighborhoodEnrichment)';/m);
    expect(hub).toContain("import type { ServiceSEO, Area } from '@/lib/areas';");
    expect(hub).toContain("import type { CityContent } from '@/lib/data/cityContent';");
    expect(hub).toContain("import type { NeighborhoodEnrichment } from '@/lib/data/neighborhoodEnrichment';");
    expect(page).toContain('cityData={cityContent[city.slug]}');
    expect(page).toContain('cityEnrichments={neighborhoodEnrichments[city.slug]}');
    expect(page).toContain('services={services.map(({ slug, name, priceFrom }) => ({ slug, name, priceFrom }))}');
  });
});
