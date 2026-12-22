import { Metadata } from 'next';
import { headers } from 'next/headers';
import { BookingWizard } from '@/components/booking/BookingWizard';
import { normalizePostcode, validateUkPostcode } from '@/lib/postcode';
import { normalizeVrm } from '@/lib/vrm';
import { resolveBrandFromHeaders } from '@/lib/config/site';
import { buildPageMetadata } from '@/lib/seo/metadata';
import type {
  BookingType,
  ServiceType,
  TyreSize,
  WizardState,
} from '@/components/booking/types';
import type { QuoteServiceKey } from '@/types/vehicle';

export async function generateMetadata(): Promise<Metadata> {
  const brand = resolveBrandFromHeaders(await headers());

  if (brand.key !== 'duke_street_tyres') {
    return buildPageMetadata({
      // Absolute: the title already names the brand, and the root layout's
      // "%s | Tyre Rescue" template would append it a second time.
      title: 'Book Mobile Tyre Fitting | Glasgow & Scotland | Tyre Rescue',
      absoluteTitle: true,
      description:
        'Book a mobile tyre fitter anywhere in Scotland. New tyres fitted at your home, workplace or roadside — Glasgow, Edinburgh, Aberdeen, Inverness and beyond.',
      path: '/book',
      socialTitle: 'Book Mobile Tyre Fitting | Tyre Rescue',
    });
  }

  const title = 'Book Mobile Tyre Fitting | Duke Street Tyres';
  return {
    title: { absolute: title },
    description:
      'Book mobile tyre fitting with Duke Street Tyres. Emergency call-out and scheduled fitting across Glasgow, Edinburgh and Dundee using the live shared booking platform.',
    alternates: {
      canonical: `${brand.productionUrl}/book`,
    },
    authors: [{ name: brand.name }],
    creator: brand.name,
    publisher: brand.name,
    metadataBase: new URL(brand.productionUrl),
    openGraph: {
      title,
      url: `${brand.productionUrl}/book`,
      siteName: brand.name,
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description:
        'Book mobile tyre fitting with Duke Street Tyres through the shared live dispatch platform.',
      images: ['/images/home/slide-2.webp'],
    },
  };
}

interface BookSearchParams {
  sourceApp?: string;
  postcode?: string;
  vrm?: string;
  size?: string;            // "205/55R16", or "195/75R16C" for a van size
  service?: QuoteServiceKey;
  qty?: string;             // "1" | "2" | "4"
}

const SIZE_REGEX = /^(\d{3})\/(\d{2,3})R(\d{2})(C?)$/i;

function parseSize(raw: string | undefined): TyreSize | null {
  if (!raw) return null;
  const match = SIZE_REGEX.exec(raw);
  if (!match) return null;
  const [, width, aspect, rim, van] = match;
  return van ? { width, aspect, rim, commercial: true } : { width, aspect, rim };
}

function mapServiceToBooking(
  service: QuoteServiceKey | undefined
): { bookingType?: BookingType; serviceType?: ServiceType } {
  switch (service) {
    case 'emergency':
      return { bookingType: 'emergency', serviceType: 'fit' };
    case 'punctureRepair':
      return { bookingType: 'scheduled', serviceType: 'repair' };
    case 'fitting':
      return { bookingType: 'scheduled', serviceType: 'fit' };
    default:
      return {};
  }
}

function clampQty(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return null;
  if (n < 1) return 1;
  if (n > 4) return 4;
  return n;
}

export default async function BookPage({
  searchParams,
}: {
  searchParams: Promise<BookSearchParams>;
}) {
  const brand = resolveBrandFromHeaders(await headers());
  const params = await searchParams;
  const initialState: Partial<WizardState> = {};

  if (typeof params.postcode === 'string' && validateUkPostcode(params.postcode)) {
    initialState.address = normalizePostcode(params.postcode);
  }

  if (typeof params.vrm === 'string' && params.vrm.length > 0) {
    const vrm = normalizeVrm(params.vrm);
    if (vrm.length >= 2 && vrm.length <= 8) {
      initialState.vehicleReg = vrm;
    }
  }

  const tyreSize = parseSize(params.size);
  if (tyreSize) initialState.tyreSize = tyreSize;

  const { bookingType, serviceType } = mapServiceToBooking(params.service);
  if (bookingType) initialState.bookingType = bookingType;
  if (serviceType) initialState.serviceType = serviceType;

  const qty = clampQty(params.qty);
  if (qty != null) initialState.quantity = qty;

  const hasInitialState = Object.keys(initialState).length > 0;
  const initialStep = bookingType ? ('location' as const) : undefined;

  // "Book online" on the emergency pages is /book?service=emergency and
  // nothing else. A customer who comes back through it keeps an unfinished
  // emergency booking. A link that carries details of its own starts afresh.
  const carriesDetails = [params.postcode, params.vrm, params.size, params.qty].some(
    (value) => value !== undefined,
  );
  const resumeEmergencyDraft = bookingType === 'emergency' && !carriesDetails;

  return (
    <BookingWizard
      initialState={hasInitialState ? initialState : undefined}
      initialStep={initialStep}
      resumeDraft={resumeEmergencyDraft ? 'same-booking-type' : !hasInitialState}
      sourceApp={params.sourceApp === 'duke_street_tyres' ? 'duke_street_tyres' : brand.sourceApp}
    />
  );
}
