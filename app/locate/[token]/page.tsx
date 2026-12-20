'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Box, Text, VStack, Spinner, Input, Button, Link } from '@chakra-ui/react';
import { useParams } from 'next/navigation';
import { TyreSizeStep, type TyreSizeOutcome } from './TyreSizeStep';
import { PriceStep, readPriceStart, type PriceStart } from './PriceStep';
import { JourneyBar, JourneyStyles, LocatingScene, SuccessTick, type JourneyStage } from './Journey';
import { ServiceChoice } from './ServiceChoice';
import { customerServicePhrase, type CustomerService } from '@/lib/location-share/customer-service';
import { FloatingWhatsAppButton } from '@/components/booking/CustomerBookingExtras';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';

type PageStatus =
  | 'LOADING'
  | 'PENDING'
  | 'REQUESTING_PERMISSION'
  | 'GETTING_LOCATION'
  | 'CHECKING_ACCURACY'
  | 'SENDING_LOCATION'
  | 'SUCCESS'
  | 'EXPIRED'
  | 'INVALID'
  | 'ALREADY_SHARED'
  | 'BOOKED'
  | 'FAILED'
  | 'DENIED'
  | 'TYRE_SIZE'
  | 'SIZE_DONE'
  | 'SIZE_UNKNOWN'
  | 'SIZE_CLOSED'
  | 'PRICE';

type TokenStatus = 'pending' | 'expired' | 'already_shared';

interface LocationShareGetResponse {
  status?: TokenStatus;
  customerName?: string;
  needsSize?: unknown;
  chooseService?: unknown;
  tyreStep?: unknown;
  priceStep?: unknown;
  service?: unknown;
  error?: unknown;
}

/** The location (and size) answer says whether "Get price" comes next. */
function offersPrice(payload: unknown): boolean {
  const step = asRecord(asRecord(payload)?.priceStep);
  return step?.offer === true;
}

/** The server asks for the tyre size after the location when the job needs it. */
interface TyreStep {
  quoteSizes: string[];
}

/**
 * What a link already used is booked for, when the choice this page sent
 * would have changed it: a second page left open on the choice.
 */
function readBookedService(payload: unknown): CustomerService | null {
  const booked = asRecord(payload)?.bookedService;
  return booked === 'fit' || booked === 'repair' ? booked : null;
}

/** The job a used link is for, which its answer gives with the steps. */
function readLinkService(payload: unknown): CustomerService | null {
  const service = asRecord(payload)?.service;
  return service === 'fit' || service === 'repair' ? service : null;
}

function readTyreStep(payload: unknown): TyreStep | null {
  const step = asRecord(asRecord(payload)?.tyreStep);
  if (!step || step.ask !== true) return null;
  const quoteSizes = Array.isArray(step.quoteSizes)
    ? step.quoteSizes.filter((size): size is string => typeof size === 'string' && size.trim() !== '')
    : [];
  return { quoteSizes };
}

interface MapboxGeocodeResponse {
  features?: Array<{
    center?: [number, number];
  }>;
}

const IN_PROGRESS_STATUSES = [
  'REQUESTING_PERMISSION',
  'GETTING_LOCATION',
  'CHECKING_ACCURACY',
  'SENDING_LOCATION',
] as const;

type ShareProgressStatus = typeof IN_PROGRESS_STATUSES[number];

const PROGRESS_COPY: Record<ShareProgressStatus, { title: string; detail: string }> = {
  REQUESTING_PERMISSION: {
    title: 'Asking your phone for location permission...',
    detail: 'If prompted, tap Allow so we can find you faster.',
  },
  GETTING_LOCATION: {
    title: 'Finding your exact location...',
    detail: 'This can take longer indoors or when GPS signal is weak.',
  },
  CHECKING_ACCURACY: {
    title: 'Checking location accuracy...',
    detail: 'Please keep this page open for a few seconds.',
  },
  SENDING_LOCATION: {
    title: 'Sending location securely...',
    detail: 'Please keep this page open until we confirm it was received.',
  },
};

/** Where the note on what the booking is for stays: the steps after the location. */
const BOOKED_NOTE_STATUSES: readonly PageStatus[] = [
  'ALREADY_SHARED', 'BOOKED', 'TYRE_SIZE', 'SIZE_DONE', 'SIZE_UNKNOWN', 'SIZE_CLOSED', 'PRICE',
];

function isShareInProgress(status: PageStatus): status is ShareProgressStatus {
  return (IN_PROGRESS_STATUSES as readonly PageStatus[]).includes(status);
}

/** Where the progress bar stands for a page status; null shows no bar. */
function stageFor(status: PageStatus, priceStage: JourneyStage): JourneyStage | null {
  switch (status) {
    case 'LOADING':
    case 'EXPIRED':
    case 'INVALID':
    // A booking made before the location came: where it stands, its payment
    // perhaps still due, is not known here.
    case 'BOOKED':
      return null;
    case 'TYRE_SIZE':
      return 'size';
    case 'SUCCESS':
    case 'ALREADY_SHARED':
    case 'SIZE_DONE':
    case 'SIZE_UNKNOWN':
    case 'SIZE_CLOSED':
      return 'price';
    case 'PRICE':
      return priceStage;
    default:
      return 'location';
  }
}

function waitForPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function errorMessageFromPayload(payload: unknown, fallback: string): string {
  const record = asRecord(payload);
  if (!record) return fallback;
  const error = record.error;
  return typeof error === 'string' && error.trim() ? error : fallback;
}

export default function LocatePage() {
  const params = useParams();
  const tokenParam = params.token;
  const token = typeof tokenParam === 'string' ? tokenParam : Array.isArray(tokenParam) ? tokenParam[0] ?? '' : '';
  const [status, setStatus] = useState<PageStatus>(token ? 'LOADING' : 'INVALID');
  const [customerName, setCustomerName] = useState('');
  const [manualAddress, setManualAddress] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [tyreStep, setTyreStep] = useState<TyreStep | null>(null);
  const [justShared, setJustShared] = useState(true);
  const [closedMessage, setClosedMessage] = useState<string | null>(null);
  const [priceStart, setPriceStart] = useState<PriceStart | null>(null);
  const [priceIntro, setPriceIntro] = useState('');
  const [paymentCancelled, setPaymentCancelled] = useState(false);
  const [needsSize, setNeedsSize] = useState(true);
  // "A new tyre or a puncture repair?", asked before the location and sent with it.
  const [chooseService, setChooseService] = useState(false);
  const [service, setService] = useState<CustomerService | null>(null);
  // The link itself could not be read.
  const [loadFailed, setLoadFailed] = useState(false);
  // What the booking is for when a later choice from this page was not applied.
  const [bookedService, setBookedService] = useState<CustomerService | null>(null);
  // The job a used link is for, from reading it again.
  const [linkService, setLinkService] = useState<CustomerService | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [priceStage, setPriceStage] = useState<JourneyStage>('price');
  const [bookingRef, setBookingRef] = useState<string | null>(null);
  const shareInFlight = useRef(false);

  const onPriceStage = useCallback((stage: JourneyStage, refNumber: string | null) => {
    setPriceStage(stage);
    setBookingRef(refNumber);
  }, []);

  const showPrice = useCallback((start: PriceStart, intro: string) => {
    setPriceStart(start);
    setPriceIntro(intro);
    setStatus('PRICE');
  }, []);

  // After the location is saved: the tyre size if the job needs it, otherwise
  // done. A retry whose first try was saved but lost on the way back is
  // answered "already shared", and carries on the same way.
  const handleLocationResponse = useCallback(async (res: Response, fallbackError: string) => {
    const data = await readJson(res);
    const code = res.status === 409 ? asRecord(data)?.code : undefined;
    // The booking was made already: there is nothing to share, and a choice
    // sent now was not applied.
    if (code === 'ALREADY_BOOKED') {
      setBookedService(readBookedService(data));
      setStatus('BOOKED');
      return;
    }
    const alreadyShared = code === 'ALREADY_SHARED';
    if (!res.ok && !alreadyShared) {
      setErrorMsg(errorMessageFromPayload(data, fallbackError));
      setStatus('FAILED');
      return;
    }
    setBookedService(alreadyShared ? readBookedService(data) : null);
    const step = readTyreStep(data);
    if (step) {
      setTyreStep(step);
      setJustShared(true);
      setStatus('TYRE_SIZE');
    } else if (!alreadyShared && offersPrice(data)) {
      showPrice({ state: 'offer', price: null, canAskDiscount: false, discount: null }, 'Location received');
    } else {
      setStatus(alreadyShared ? 'ALREADY_SHARED' : 'SUCCESS');
    }
  }, [showPrice]);

  const finishTyreSize = useCallback((outcome: TyreSizeOutcome) => {
    if (outcome.kind === 'closed') {
      setClosedMessage(outcome.message);
      setStatus('SIZE_CLOSED');
      return;
    }
    if (outcome.priceOffer) {
      showPrice({ state: 'offer', price: null, canAskDiscount: false, discount: null }, 'Location and tyre size received');
      return;
    }
    setStatus(outcome.answer === 'unknown' ? 'SIZE_UNKNOWN' : 'SIZE_DONE');
  }, [showPrice]);

  useEffect(() => {
    async function checkToken() {
      // Back from the payment page without paying.
      setPaymentCancelled(new URLSearchParams(window.location.search).get('payment') === 'cancelled');
      try {
        const res = await fetch(`/api/location-share/${token}`);
        const data = (await readJson(res)) as LocationShareGetResponse | null;
        if (!res.ok) {
          // Only a link that is not there is invalid. The server failing to
          // read it is a failure the customer can try again.
          if (res.status === 400 || res.status === 404) {
            setStatus('INVALID');
            return;
          }
          setErrorMsg('We could not load this location request. Please try again.');
          setLoadFailed(true);
          setStatus('FAILED');
          return;
        }
        if (data?.status === 'expired') { setStatus('EXPIRED'); return; }
        setCustomerName(typeof data?.customerName === 'string' ? data.customerName : '');
        setNeedsSize(data?.needsSize !== false);
        setChooseService(data?.chooseService === true);
        setLinkService(data?.status === 'already_shared' ? readLinkService(data) : null);
        if (data?.status === 'already_shared') {
          const step = readTyreStep(data);
          const price = readPriceStart(data?.priceStep);
          if (step) {
            setTyreStep(step);
            setJustShared(false);
            setStatus('TYRE_SIZE');
          } else if (price) {
            showPrice(price, 'Location received');
          } else {
            setStatus('ALREADY_SHARED');
          }
          return;
        }
        setStatus('PENDING');
      } catch {
        setErrorMsg('We could not load this location request. Please try again.');
        setLoadFailed(true);
        setStatus('FAILED');
      }
    }
    if (token) void checkToken();
  }, [loadAttempt, showPrice, token]);

  // The customer's choice goes with the location, whichever way it is sent.
  const chosenService = chooseService ? service : null;
  // What the booking is for when a choice made on this page was not applied:
  // the server answered so, or the link read again is for the other job.
  const noteService = bookedService ?? (service && linkService && linkService !== service ? linkService : null);

  const submitLocation = useCallback(async (lat: number, lng: number, address?: string) => {
    setStatus('SENDING_LOCATION');
    try {
      await waitForPaint();
      const res = await fetch(`/api/location-share/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat, lng, ...(address?.trim() ? { address: address.trim() } : {}), ...(chosenService ? { service: chosenService } : {}),
        }),
      });
      await handleLocationResponse(res, 'We could not share your location.');
    } catch {
      setErrorMsg('Network error. Please try again.');
      setStatus('FAILED');
    } finally {
      shareInFlight.current = false;
    }
  }, [chosenService, handleLocationResponse, token]);

  const handleShare = useCallback(async () => {
    if (shareInFlight.current || isShareInProgress(status)) return;
    if (chooseService && !service) return;
    if (!navigator.geolocation) {
      setErrorMsg('Your browser does not support location sharing. Please enter your address manually.');
      setStatus('FAILED');
      return;
    }

    shareInFlight.current = true;
    setErrorMsg('');
    setStatus('REQUESTING_PERMISSION');
    await waitForPaint();
    setStatus('GETTING_LOCATION');

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        setStatus('CHECKING_ACCURACY');
        await waitForPaint();
        await submitLocation(pos.coords.latitude, pos.coords.longitude);
      },
      (error) => {
        shareInFlight.current = false;
        if (error.code === error.PERMISSION_DENIED) {
          setErrorMsg('Please allow location access to continue. You can also enter your address manually.');
          setStatus('DENIED');
          return;
        }
        if (error.code === error.TIMEOUT) {
          setErrorMsg('Location timed out. This can take longer indoors or when GPS signal is weak.');
          setStatus('FAILED');
          return;
        }
        setErrorMsg('We could not get your location. Please try again.');
        setStatus('FAILED');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }, [status, submitLocation, chooseService, service]);

  const handleManualSubmit = useCallback(async () => {
    if (!manualAddress.trim() || shareInFlight.current) return;
    shareInFlight.current = true;
    setErrorMsg('');
    setStatus('SENDING_LOCATION');
    try {
      const mapboxToken = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
      if (mapboxToken) {
        const res = await fetch(
          `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(manualAddress)}.json?country=gb&limit=1&access_token=${mapboxToken}`
        );
        const data = (await readJson(res)) as MapboxGeocodeResponse | null;
        const center = data?.features?.[0]?.center;
        if (center) {
          const [lng, lat] = center;
          await submitLocation(lat, lng, manualAddress);
          return;
        }
      }
      const res = await fetch(`/api/location-share/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lat: 55.8642, lng: -4.2518, address: manualAddress, ...(chosenService ? { service: chosenService } : {}) }),
      });
      await handleLocationResponse(res, 'We could not share your address.');
    } catch {
      setErrorMsg('Failed to submit address. Please try again.');
      setStatus('FAILED');
    } finally {
      shareInFlight.current = false;
    }
  }, [chosenService, handleLocationResponse, manualAddress, submitLocation, token]);

  const sharing = isShareInProgress(status);
  const progressCopy = sharing ? PROGRESS_COPY[status] : null;
  const stage = stageFor(status, priceStage);
  // One key for the whole sharing sequence, so it slides in once.
  const viewKey = sharing ? 'SHARING' : status;

  return (
    <Box
      minH="100vh"
      bg="#09090B"
      display="flex"
      alignItems="center"
      justifyContent="center"
      px={4}
      pt={6}
      pb="120px"
    >
      <JourneyStyles />
      <Box maxW="420px" w="100%" textAlign="center">
        {/* Logo */}
        <Box mb={stage ? 5 : 8}>
          <Text
            fontSize="28px"
            fontWeight="700"
            color="#F97316"
            letterSpacing="0.05em"
            fontFamily="var(--font-display, sans-serif)"
          >
            TYRE RESCUE
          </Text>
          <Text fontSize="12px" color="#A1A1AA" mt={1}>
            Mobile Tyre Fitting
          </Text>
        </Box>

        {stage ? <JourneyBar current={stage} includeSize={needsSize} /> : null}

        {noteService && BOOKED_NOTE_STATUSES.includes(status) ? (
          <Box role="status" mb={5} p={3} borderRadius="10px" border="1px solid #3F3F46" bg="#18181B">
            <Text color="#FAFAFA" fontSize="sm">
              Your booking is for {customerServicePhrase(noteService)}
              {service && service !== noteService ? `, not ${customerServicePhrase(service)}` : ''}. To change it, please call us on{' '}
              <Link href={`tel:${BUSINESS_PHONE_TEL}`} color="#F97316">{BUSINESS_PHONE_DISPLAY}</Link>.
            </Text>
          </Box>
        ) : null}

        <Box key={viewKey} className="tr-stage">

        {status === 'LOADING' && (
          <VStack gap={4}>
            <Spinner size="lg" color="#F97316" />
            <Text color="#A1A1AA">Loading...</Text>
          </VStack>
        )}

        {status === 'PENDING' && (
          <VStack gap={6}>
            <Text color="#FAFAFA" fontSize="xl" fontWeight="700">
              Hi{customerName ? ` ${customerName}` : ''}!
            </Text>
            <Text color="#A1A1AA" fontSize="sm">
              {chooseService
                ? 'Book in a few minutes: tell us what you need, share your location, send your tyre size and get your price.'
                : `Book in a few minutes: share your location${needsSize ? ', send your tyre size' : ''} and get your price.`}
            </Text>
            {chooseService ? <ServiceChoice value={service} onChange={setService} disabled={sharing} /> : null}
            <Button
              w="100%"
              h="56px"
              bg="#F97316"
              color="#09090B"
              fontSize="16px"
              fontWeight="700"
              borderRadius="12px"
              _hover={{ bg: '#EA580C' }}
              onClick={handleShare}
              disabled={sharing || (chooseService && !service)}
              aria-describedby="locate-share-hint"
            >
              Share My Location
            </Button>
            <Text id="locate-share-hint" color="#A1A1AA" fontSize="xs">
              {chooseService && !service
                ? 'Choose tyre replacement or puncture repair first.'
                : 'Please keep this page open for a few seconds.'}
            </Text>
          </VStack>
        )}

        {progressCopy && (
          <VStack gap={4} aria-live="polite">
            <LocatingScene />
            <Text color="#FAFAFA" fontSize="lg" fontWeight="600">
              {progressCopy.title}
            </Text>
            <Text color="#A1A1AA" fontSize="sm">
              {progressCopy.detail}
            </Text>
            <ProgressSteps status={status} />
            <Text color="#71717A" fontSize="xs">
              Please keep this page open for a few seconds.
            </Text>
          </VStack>
        )}

        {status === 'SUCCESS' && (
          <VStack gap={4}>
            <SuccessTick size={72} burst={false} />
            <Text color="#FAFAFA" fontSize="lg" fontWeight="600">
              Location shared
            </Text>
            <Text color="#A1A1AA" fontSize="sm">
              Location shared. You can close this page now.
            </Text>
          </VStack>
        )}

        {status === 'TYRE_SIZE' && tyreStep && (
          <TyreSizeStep
            token={token}
            quoteSizes={tyreStep.quoteSizes}
            justShared={justShared}
            onFinish={finishTyreSize}
          />
        )}

        {status === 'SIZE_DONE' && (
          <Done title="Thank you" detail="We have your location and tyre size. You can close this page now." />
        )}

        {status === 'SIZE_UNKNOWN' && (
          <Done title="No problem" detail="We'll call you to check the tyre size. You can close this page now." />
        )}

        {status === 'SIZE_CLOSED' && (
          <Done
            title="Location shared"
            detail={closedMessage ?? 'Location shared. You can close this page now.'}
          />
        )}

        {status === 'PRICE' && priceStart && (
          <VStack gap={5} w="100%">
            {priceStage === 'done' ? null : (
            <Box display="flex" alignItems="center" justifyContent="center" gap={2}>
              <Box aria-hidden="true" w="18px" h="18px" borderRadius="full" bg="#22C55E" display="flex" alignItems="center" justifyContent="center">
                <Box w="5px" h="9px" borderRight="2px solid #09090B" borderBottom="2px solid #09090B" transform="rotate(45deg)" mt="-2px" />
              </Box>
              <Text color="#A1A1AA" fontSize="sm">{priceIntro}</Text>
            </Box>
            )}
            <PriceStep token={token} start={priceStart} paymentCancelled={paymentCancelled} onStageChange={onPriceStage} />
          </VStack>
        )}

        {status === 'DENIED' && (
          <VStack gap={4}>
            <Text color="#FAFAFA" fontSize="lg">
              Location permission was denied.
            </Text>
            <Text color="#A1A1AA" fontSize="sm">
              Please allow location access to continue, or enter your address manually.
            </Text>
            {errorMsg ? <Text color="red.300" fontSize="sm">{errorMsg}</Text> : null}
            <Input
              placeholder="e.g. 10 Duke Street, Glasgow, G4 0UL"
              value={manualAddress}
              onChange={(e) => setManualAddress(e.target.value)}
              bg="#27272A"
              borderColor="#3F3F46"
              color="#FAFAFA"
              h="48px"
              borderRadius="8px"
            />
            <Button
              w="100%"
              h="48px"
              bg="#F97316"
              color="#09090B"
              fontWeight="700"
              borderRadius="8px"
              _hover={{ bg: '#EA580C' }}
              onClick={handleManualSubmit}
              disabled={!manualAddress.trim() || sharing}
            >
              Submit Address
            </Button>
            <Button
              variant="ghost"
              color="#A1A1AA"
              size="sm"
              onClick={() => {
                setErrorMsg('');
                setStatus('PENDING');
              }}
            >
              Try again
            </Button>
          </VStack>
        )}

        {status === 'EXPIRED' && (
          <VStack gap={4}>
            <Text color="#FAFAFA" fontSize="lg">Link expired</Text>
            <Text color="#A1A1AA" fontSize="sm">
              This location sharing link has expired. Please call us on{' '}
              <Link href="tel:01312877618" color="#F97316">0131 287 7618</Link>.
            </Text>
          </VStack>
        )}

        {status === 'ALREADY_SHARED' && (
          <VStack gap={4}>
            <Text color="#FAFAFA" fontSize="lg">Already shared</Text>
            <Text color="#A1A1AA" fontSize="sm">
              Your location has already been received. We&apos;re on it!
            </Text>
          </VStack>
        )}

        {status === 'BOOKED' && (
          // Read out when it appears, as a failure is: it replaces the progress,
          // and the location the customer sent was not kept.
          <VStack gap={4} role="alert">
            <Text color="#FAFAFA" fontSize="lg">Already booked</Text>
            <Text color="#A1A1AA" fontSize="sm">
              Your booking was already made, so the location you just shared was not added to it. If you need us
              somewhere else, please call us on{' '}
              <Link href={`tel:${BUSINESS_PHONE_TEL}`} color="#F97316">{BUSINESS_PHONE_DISPLAY}</Link>.
            </Text>
          </VStack>
        )}

        {status === 'INVALID' && (
          <VStack gap={4}>
            <Text color="#FAFAFA" fontSize="lg">Invalid link</Text>
            <Text color="#A1A1AA" fontSize="sm">
              This link is not valid. Please check the link or call us on{' '}
              <Link href="tel:01312877618" color="#F97316">0131 287 7618</Link>.
            </Text>
          </VStack>
        )}

        {status === 'FAILED' && (
          <VStack gap={4}>
            {/* Read out when it appears: it replaces the progress, which was. */}
            <VStack gap={4} role="alert">
              <Text color="#FAFAFA" fontSize="lg">
                {loadFailed ? 'We could not open this request.' : 'We could not share your location.'}
              </Text>
              <Text color="red.300" fontSize="sm">{errorMsg || 'We could not share your location.'}</Text>
              <Text color="#A1A1AA" fontSize="sm">
                {loadFailed
                  ? 'Please check your connection and try again.'
                  : 'You can try again. This can take longer indoors or when GPS signal is weak.'}
              </Text>
            </VStack>
            <Button
              variant="ghost"
              color="#F97316"
              onClick={() => {
                // The link is read again first. A share whose answer was lost on
                // the way back may have been saved: the page then goes on from
                // it, and the choice cannot be changed behind it.
                setErrorMsg('');
                setLoadFailed(false);
                setStatus('LOADING');
                setLoadAttempt((attempt) => attempt + 1);
              }}
            >
              Try again
            </Button>
          </VStack>
        )}
        </Box>
      </Box>
      {status !== 'LOADING' ? <FloatingWhatsAppButton refNumber={bookingRef} /> : null}
    </Box>
  );
}

function Done({ title, detail }: { title: string; detail: string }) {
  return (
    <VStack gap={4}>
      <SuccessTick size={72} burst={false} />
      <Text color="#FAFAFA" fontSize="lg" fontWeight="600">
        {title}
      </Text>
      <Text color="#A1A1AA" fontSize="sm">
        {detail}
      </Text>
    </VStack>
  );
}

function ProgressSteps({ status }: { status: PageStatus }) {
  const steps: Array<{ label: string; active: boolean; done: boolean }> = [
    {
      label: 'Permission',
      active: status === 'REQUESTING_PERMISSION',
      done: status === 'GETTING_LOCATION' || status === 'CHECKING_ACCURACY' || status === 'SENDING_LOCATION',
    },
    {
      label: 'Location',
      active: status === 'GETTING_LOCATION' || status === 'CHECKING_ACCURACY',
      done: status === 'SENDING_LOCATION',
    },
    {
      label: 'Send',
      active: status === 'SENDING_LOCATION',
      done: false,
    },
  ];

  return (
    <Box display="flex" gap={2} w="100%">
      {steps.map((step) => (
        <Box key={step.label} flex="1" textAlign="center">
          <Box
            h="6px"
            borderRadius="999px"
            bg={step.done ? '#22C55E' : step.active ? '#F97316' : '#3F3F46'}
            mb={2}
          />
          <Text color={step.done || step.active ? '#FAFAFA' : '#71717A'} fontSize="11px" fontWeight="700">
            {step.label}
          </Text>
        </Box>
      ))}
    </Box>
  );
}
