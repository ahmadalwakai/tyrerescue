'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import {
  Box,
  VStack,
  HStack,
  Text,
  Input,
  Button,
  Spinner,
  Image,
  Link as ChakraLink,
} from '@chakra-ui/react';
import {
  clampTyreQuantity,
  editTyreSizeBox,
  isSameTyreSize,
  resolveTyreDetailQuantity,
  tyreDetailsBlocker,
  tyreSizeBoxText,
  tyreSizeFromLabel,
  tyreSizeText,
  usesTyreDetailQuantity,
  type ConditionAssessment,
  type TyreSize,
  type TyreSizeBox,
  type WizardState,
} from './types';
import { BookingHelpLine } from './BookingHelpLine';
import { colorTokens as c, inputProps, outlineButtonProps } from '@/lib/design-tokens';
import { trackCallClick, trackWhatsAppClick } from '@/lib/analytics/gtag';
import { API } from '@/lib/api-endpoints';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { buildWhatsAppHref } from '@/lib/contact/whatsapp-options';

interface SizeSuggestion {
  size: string;
  count: number;
}

// The first message of the WhatsApp chat the photo link opens. It carries no
// customer details. A scheduled booking must not read as an emergency to staff.
const TYRE_PHOTO_MESSAGE = {
  emergency: 'Hi, I need an emergency tyre. I\u2019m sending a photo of my tyre size.',
  scheduled: 'Hi, I\u2019m booking online. I\u2019m sending a photo of my tyre size.',
} as const;

const SIZE_GUIDE_ID = 'tyre-size-guide';

const keyboardFocusRing = { outline: `2px solid ${c.accent}`, outlineOffset: '2px' } as const;

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={{ flex: '0 0 auto', transform: open ? 'rotate(180deg)' : undefined }}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/**
 * A tyre sidewall marked 205/55 R16, with each number tied to the box it goes
 * in. Text sizes are set in `style` because the site's reset (`* { font:
 * inherit }`) beats the SVG font attributes.
 */
function SidewallDiagram() {
  return (
    <svg
      viewBox="0 0 280 122"
      role="img"
      aria-label="The side of a tyre marked 205/55 R16 91V. 205 goes in Width, 55 goes in Aspect and 16 goes in Rim."
      style={{ display: 'block', width: '100%', maxWidth: 320, height: 'auto' }}
    >
      <path d="M8 8h264" stroke={c.border} strokeWidth="8" strokeDasharray="14 6" />
      <rect x="1" y="16" width="278" height="52" rx="8" fill={c.bg} stroke={c.border} />
      <g textAnchor="middle" style={{ fontSize: 28, fontWeight: 700 }}>
        <text x="42" y="50" fill={c.text}>205</text>
        <text x="80" y="50" fill={c.muted}>/</text>
        <text x="112" y="50" fill={c.text}>55</text>
        <text x="160" y="50" fill={c.muted}>R</text>
        <text x="191" y="50" fill={c.text}>16</text>
        <text x="250" y="50" fill={c.muted} style={{ fontSize: 20, fontWeight: 400 }}>91V</text>
      </g>
      <g fill="none" stroke={c.accent} strokeWidth="2" strokeLinecap="round">
        <path d="M18 58h48M42 58v32" />
        <path d="M96 58h32M112 58v32" />
        <path d="M175 58h32M191 58v32" />
      </g>
      <g fill={c.input.bg} stroke={c.border}>
        <rect x="11" y="90" width="62" height="28" rx="6" />
        <rect x="81" y="90" width="62" height="28" rx="6" />
        <rect x="160" y="90" width="62" height="28" rx="6" />
      </g>
      <g textAnchor="middle" fill={c.text} style={{ fontSize: 15, fontWeight: 600 }}>
        <text x="42" y="109">Width</text>
        <text x="112" y="109">Aspect</text>
        <text x="191" y="109">Rim</text>
      </g>
    </svg>
  );
}

interface TyreSizeGuideProps {
  open: boolean;
  onToggle: () => void;
}

/** Where to find the size on the tyre: one line until it is asked for. */
export function TyreSizeGuide({ open, onToggle }: TyreSizeGuideProps) {
  return (
    <>
      <Box
        as="button"
        display="inline-flex"
        alignItems="center"
        gap={2}
        minH="48px"
        fontSize="14px"
        fontWeight="600"
        color={c.accent}
        textAlign="left"
        cursor="pointer"
        borderRadius="4px"
        _focusVisible={keyboardFocusRing}
        aria-expanded={open}
        aria-controls={SIZE_GUIDE_ID}
        onClick={onToggle}
      >
        <Text as="span" textDecoration="underline" textUnderlineOffset="3px">
          Where do I find my tyre size?
        </Text>
        <ChevronIcon open={open} />
      </Box>
      <div id={SIZE_GUIDE_ID} hidden={!open}>
        <Box
          mt={1}
          mb={2}
          p={3}
          bg={c.surface}
          border="1px solid"
          borderColor={c.border}
          borderRadius="md"
        >
          <Text fontSize="sm" color={c.text} mb={3}>
            Look at the side of your tyre for a row of numbers like 205/55 R16.
          </Text>
          <SidewallDiagram />
          <Text fontSize="sm" color={c.muted} mt={3}>
            The first number goes in Width, the second in Aspect and the number after the R in Rim.
            Leave out anything after that, such as 91V.
          </Text>
          <Text fontSize="sm" color={c.muted} mt={2}>
            A van tyre has a C after the last number, as in 195/75 R16C. Type the C after the rim number.
          </Text>
        </Box>
      </div>
    </>
  );
}

interface TyreSizeHelpProps {
  /** An emergency booking says so in its WhatsApp message. */
  emergency: boolean;
}

/** A way forward for someone who cannot read their size: phone, or send a photo. */
export function TyreSizeHelp({ emergency }: TyreSizeHelpProps) {
  return (
    <>
      <BookingHelpLine step="tyre_details" lead="Can't find your tyre size?" />
      <Box>
        <ChakraLink
          unstyled
          href={buildWhatsAppHref(emergency ? TYRE_PHOTO_MESSAGE.emergency : TYRE_PHOTO_MESSAGE.scheduled)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => trackWhatsAppClick('booking_step_tyre_details_photo')}
          display="inline-flex"
          alignItems="center"
          minH="48px"
          fontSize="14px"
          fontWeight="600"
          lineHeight="1.5"
          color={c.accent}
          textDecoration="underline"
          textUnderlineOffset="3px"
          borderRadius="4px"
          _focusVisible={keyboardFocusRing}
        >
          Send us a photo of your tyre on WhatsApp
        </ChakraLink>
      </Box>
    </>
  );
}

interface PopularSizeChipsProps {
  sizes: SizeSuggestion[];
  /** The size in the boxes now: its chip is shown as chosen. */
  current: TyreSize;
  onPick: (label: string) => void;
}

/** The most stocked sizes, one tap each. */
export function PopularSizeChips({ sizes, current, onPick }: PopularSizeChipsProps) {
  // Only the sizes the boxes can hold, so no chip is a dead end.
  const chips = (Array.isArray(sizes) ? sizes : []).flatMap((stock) => {
    const chipSize = tyreSizeFromLabel(stock.size);
    return chipSize ? [{ label: stock.size, selected: isSameTyreSize(chipSize, current) }] : [];
  });
  if (chips.length === 0) return null;

  return (
    <Box mt={4}>
      <Text fontSize="11px" color={c.muted} letterSpacing="0.1em" mb={2}>
        POPULAR SIZES IN STOCK
      </Text>
      <HStack gap={2} flexWrap="wrap">
        {chips.map((chip) => (
          <Box
            key={chip.label}
            as="button"
            px={3}
            py="6px"
            minH={{ base: '48px', md: '34px' }}
            fontSize="13px"
            fontFamily="Inter, sans-serif"
            bg={c.surface}
            border="1px solid"
            borderColor={chip.selected ? c.accent : c.border}
            borderRadius="4px"
            color={chip.selected ? c.accent : c.text}
            _hover={{ borderColor: c.accent, color: c.accent }}
            transition="all 0.15s"
            aria-pressed={chip.selected}
            onClick={() => onPick(chip.label)}
          >
            {chip.label}
          </Box>
        ))}
      </HStack>
    </Box>
  );
}

interface StepTyreDetailsProps {
  state: WizardState;
  updateState: (updates: Partial<WizardState>) => void;
  goToNext: () => void;
  goToPrev: () => void;
}

export function StepTyreDetails({
  state,
  updateState,
  goToNext,
  goToPrev,
}: StepTyreDetailsProps) {
  const [vehicleReg, setVehicleReg] = useState((state.vehicleReg || '').toUpperCase());
  const [vehicleMake, setVehicleMake] = useState(state.vehicleMake || '');
  const [vehicleModel] = useState(state.vehicleModel || '');
  const [vehicleColour, setVehicleColour] = useState('');
  const [vehicleYear, setVehicleYear] = useState('');
  const [vehicleFuel, setVehicleFuel] = useState('');
  const [vehicleEngine, setVehicleEngine] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupDone, setLookupDone] = useState(false);
  const [size, setSize] = useState<TyreSize>(() => {
    const saved = state.tyreSize;
    const digits: TyreSize = { width: saved.width || '', aspect: saved.aspect || '', rim: saved.rim || '' };
    return saved.commercial === true ? { ...digits, commercial: true } : digits;
  });
  const [condition, setCondition] = useState<ConditionAssessment | null>(
    state.conditionAssessment
  );
  const [lockingNut, setLockingNut] = useState<'has_key' | 'no_key' | 'standard'>(
    state.lockingNutStatus || 'standard'
  );
  const [photoUrl, setPhotoUrl] = useState<string | null>(state.tyrePhotoUrl);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [tyreQuantity, setTyreQuantity] = useState(
    clampTyreQuantity(state.quantity || 1),
  );

  // Search autocomplete state
  const [searchQuery, setSearchQuery] = useState('');
  const [suggestions, setSuggestions] = useState<SizeSuggestion[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [sizeNotice, setSizeNotice] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [popularSizes, setPopularSizes] = useState<SizeSuggestion[]>([]);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchRef = useRef<HTMLDivElement>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Vehicle registration lookup
  const handleRegLookup = useCallback(async () => {
    const cleaned = vehicleReg.replace(/\s+/g, '').toUpperCase();
    if (cleaned.length < 2) return;
    setLookupLoading(true);
    setLookupError(null);
    setLookupDone(false);
    try {
      const res = await fetch(`${API.VEHICLE_LOOKUP}?reg=${encodeURIComponent(cleaned)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Lookup failed');
      if (data.make) setVehicleMake(data.make);
      if (data.colour) setVehicleColour(data.colour);
      if (data.year) setVehicleYear(data.year);
      if (data.fuelType) setVehicleFuel(data.fuelType);
      if (data.engineSize) setVehicleEngine(data.engineSize);
      setLookupDone(true);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : 'Lookup failed');
    } finally {
      setLookupLoading(false);
    }
  }, [vehicleReg]);

  // Fetch popular sizes on mount
  useEffect(() => {
    fetch(API.TYRES_POPULAR_SIZES)
      .then((r) => r.json())
      .then((data: SizeSuggestion[]) => setPopularSizes(data))
      .catch(() => {});
  }, []);

  // Close suggestions on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // Debounced search
  const handleSearchChange = useCallback((val: string) => {
    setSearchQuery(val);
    setSizeNotice(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (val.trim().length < 2) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      try {
        const res = await fetch(`${API.TYRES_SIZES}?q=${encodeURIComponent(val.trim())}`);
        const json = await res.json();
        const data: SizeSuggestion[] = json.sizes ?? json;
        setSuggestions(data);
        setShowSuggestions(data.length > 0);
      } catch {
        setSuggestions([]);
      }
    }, 500);
  }, []);

  // Fill the boxes from a suggestion or a popular size chip
  const fillSize = useCallback((label: string) => {
    const picked = tyreSizeFromLabel(label);
    if (picked) {
      setSize(picked);
      setSizeNotice(`Size set to ${tyreSizeText(picked) ?? label}`);
    } else {
      // A size with no profile, such as 155/R13, has nothing for the Aspect box.
      setSizeNotice(`${label} cannot be entered here. Call us or send us a photo of your tyre.`);
    }
    setSearchQuery('');
    setSuggestions([]);
    setShowSuggestions(false);
  }, []);

  const editSizeBox = (box: TyreSizeBox, typed: string) => {
    setSize((current) => editTyreSizeBox(current, box, typed));
    setSizeNotice(null);
  };

  // Real-time size display
  const sizeDisplay = tyreSizeText(size) ?? 'Enter tyre size above';

  // Handle photo upload
  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploading(true);
    setUploadError(null);

    const formData = new FormData();
    formData.append('file', file);

    try {
      const res = await fetch(API.UPLOAD_TYRE_PHOTO, {
        method: 'POST',
        body: formData,
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Upload failed');
      }

      setPhotoUrl(data.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to upload photo';
      setUploadError(message);
    } finally {
      setIsUploading(false);
    }
  };

  // Validate and continue
  const continueBlocker = tyreDetailsBlocker(size, condition);
  const canContinue = continueBlocker === null;

  const handleContinue = () => {
    if (!canContinue) return;

    const nextQuantity = resolveTyreDetailQuantity(
      state.bookingType,
      condition,
      tyreQuantity,
    );
    // A van size and the car size with the same numbers are different tyres.
    const tyreDetailsChanged =
      !isSameTyreSize(state.tyreSize, size) ||
      state.conditionAssessment !== condition;
    const quantityChanged = state.quantity !== nextQuantity;
    const shouldClearTyres = condition === 'repair' || tyreDetailsChanged || quantityChanged;

    updateState({
      vehicleReg: vehicleReg.toUpperCase(),
      vehicleMake,
      vehicleModel,
      tyreSize: { ...size },
      conditionAssessment: condition,
      tyrePhotoUrl: photoUrl,
      lockingNutStatus: lockingNut,
      serviceType: condition === 'repair' ? 'repair' : condition === 'replacement' ? 'fit' : 'assess',
      quantity: nextQuantity,
      selectedTyres: shouldClearTyres ? [] : state.selectedTyres,
      fulfillmentOption: shouldClearTyres ? null : state.fulfillmentOption,
      quoteId: null,
      breakdown: null,
      quoteExpiresAt: null,
      bookingId: null,
      refNumber: null,
      stripeClientSecret: null,
    });
    goToNext();
  };

  const showQuantitySelector = usesTyreDetailQuantity(state.bookingType, condition);
  const quantitySelectorLabel =
    condition === 'repair'
      ? 'HOW MANY TYRES NEED REPAIR?'
      : condition === 'replacement'
      ? 'HOW MANY TYRES NEED REPLACEMENT?'
      : 'HOW MANY TYRES ARE AFFECTED?';

  return (
    <VStack gap={6} align="stretch">
      <Box>
        <Text fontSize="2xl" fontWeight="700" mb={2} color={c.text}>
          Tell us about your tyres
        </Text>
        <Text color={c.muted}>
          Help us prepare the right equipment and tyres
        </Text>
      </Box>

      {/* Vehicle Registration with Lookup */}
      <Box>
        <Text fontWeight="500" mb={2}>
          Vehicle Registration (optional)
        </Text>
        <HStack gap={2}>
          <Input {...inputProps}
            size="lg"
            placeholder="AB12 CDE"
            value={vehicleReg}
            onChange={(e) => {
              setVehicleReg(e.target.value.toUpperCase());
              setLookupDone(false);
              setLookupError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && vehicleReg.replace(/\s+/g, '').length >= 2) {
                e.preventDefault();
                handleRegLookup();
              }
            }}
            maxLength={10}
            aria-label="Vehicle registration"
            flex={1}
          />
          <Button
            size="lg"
            colorPalette="red"
            variant="outline"
            onClick={handleRegLookup}
            disabled={lookupLoading || vehicleReg.replace(/\s+/g, '').length < 2}
            minW="100px"
            flexShrink={0}
          >
            {lookupLoading ? <Spinner size="sm" /> : 'Lookup'}
          </Button>
        </HStack>
        <Text fontSize="xs" color={c.muted} mt={1}>
          Enter your reg and tap Lookup to auto-fill vehicle details
        </Text>
        {lookupError && (
          <Text fontSize="xs" color="red.400" mt={1}>
            {lookupError}
          </Text>
        )}
        {lookupDone && vehicleMake && (
          <Box mt={2} p={3} bg="rgba(225,29,46,0.06)" border="1px solid" borderColor={c.accent} borderRadius="md">
            <Text fontSize="sm" color={c.accent} fontWeight="600">
              {[vehicleYear, vehicleMake].filter(Boolean).join(' ')}
              {(vehicleEngine || vehicleFuel) && (
                <Text as="span" color={c.text} fontWeight="400">
                  {' · '}{[vehicleEngine, vehicleFuel ? vehicleFuel.charAt(0) + vehicleFuel.slice(1).toLowerCase() : ''].filter(Boolean).join(' ')}
                </Text>
              )}
              {vehicleColour && (
                <Text as="span" color={c.muted} fontWeight="400">
                  {' · '}{vehicleColour.charAt(0) + vehicleColour.slice(1).toLowerCase()}
                </Text>
              )}
            </Text>
            <Text fontSize="xs" color={c.muted} mt={0.5}>
              Vehicle identified — enter your tyre size below
            </Text>
          </Box>
        )}
      </Box>

      {/* Tyre Size */}
      <Box>
        <Text fontWeight="500" mb={2}>
          Tyre Size
        </Text>

        {/* Size search autocomplete */}
        <Box position="relative" ref={searchRef} mb={3}>
          <Text fontSize="13px" color={c.muted} mb={1}>
            Search by size
          </Text>
          <Input
            height="48px"
            fontSize="16px"
            bg={c.input.bg}
            borderColor={c.input.border}
            color={c.input.text}
            _placeholder={{ color: c.input.placeholder }}
            _focus={{ borderColor: c.input.borderFocus, bg: c.input.bgFocus }}
            placeholder="Type size e.g. 205/55/R16 or just 205..."
            value={searchQuery}
            onChange={(e) => handleSearchChange(e.target.value)}
            onFocus={() => suggestions.length > 0 && setShowSuggestions(true)}
            aria-label="Search tyre size"
            aria-autocomplete="list"
          />
          {showSuggestions && suggestions.length > 0 && (
            <Box
              position="absolute"
              top="100%"
              left={0}
              right={0}
              zIndex={9999}
              bg={c.card}
              border="1px solid"
              borderColor={c.border}
              borderRadius="md"
              mt={1}
              overflow="hidden"
              boxShadow="0 8px 32px rgba(0,0,0,0.4)"
            >
              {suggestions.map((s) => (
                <Box
                  key={s.size}
                  as="button"
                  w="full"
                  px={4}
                  py={3}
                  textAlign="left"
                  _hover={{ bg: c.surface }}
                  onClick={() => fillSize(s.size)}
                  transition="background 0.15s"
                >
                  <Text fontSize="15px" color="white" fontWeight="500">
                    {s.size}
                  </Text>
                  <Text fontSize="12px" color={c.muted}>
                    {s.count} tyre{s.count !== 1 ? 's' : ''} available
                  </Text>
                </Box>
              ))}
            </Box>
          )}
        </Box>

        {sizeNotice && (
          <Text fontSize="13px" color={c.accent} mb={2}>
            {sizeNotice}
          </Text>
        )}

        <HStack gap={2} align="center">
          <Box flex="1">
            <Input {...inputProps}
              size="lg"
              placeholder="205"
              value={tyreSizeBoxText(size, 'width')}
              onChange={(e) => editSizeBox('width', e.target.value)}
              maxLength={3}
              textAlign="center"
              aria-label="Tyre width"
            />
            <Text fontSize="xs" color={c.muted} mt={1} textAlign="center">
              Width
            </Text>
          </Box>
          <Text fontSize="xl" fontWeight="600" color={c.muted} pb={4}>
            /
          </Text>
          <Box flex="1">
            <Input {...inputProps}
              size="lg"
              placeholder="55"
              value={tyreSizeBoxText(size, 'aspect')}
              onChange={(e) => editSizeBox('aspect', e.target.value)}
              maxLength={2}
              textAlign="center"
              aria-label="Tyre aspect ratio"
            />
            <Text fontSize="xs" color={c.muted} mt={1} textAlign="center">
              Aspect
            </Text>
          </Box>
          <Text fontSize="xl" fontWeight="600" color={c.muted} pb={4}>
            /R
          </Text>
          <Box flex="1">
            <Input {...inputProps}
              size="lg"
              placeholder="16"
              value={tyreSizeBoxText(size, 'rim')}
              onChange={(e) => editSizeBox('rim', e.target.value)}
              // Two digits, and room for the C of a van size.
              maxLength={3}
              textAlign="center"
              aria-label="Rim diameter"
            />
            <Text fontSize="xs" color={c.muted} mt={1} textAlign="center">
              Rim
            </Text>
          </Box>
        </HStack>

        {/* Size Preview */}
        <Box
          mt={3}
          p={3}
          bg={c.surface}
          borderRadius="md"
          textAlign="center"
        >
          <Text fontSize="lg" fontWeight="600" fontFamily="mono">
            {sizeDisplay}
          </Text>
        </Box>

        <Text fontSize="xs" color={c.muted} mt={2}>
          You can find the tyre size on the sidewall of your tyre.
          {condition === 'repair' ? ' For a puncture repair you can leave it blank.' : ''}
        </Text>

        <TyreSizeGuide open={guideOpen} onToggle={() => setGuideOpen((open) => !open)} />
        <TyreSizeHelp emergency={state.bookingType === 'emergency'} />
        <PopularSizeChips sizes={popularSizes} current={size} onPick={fillSize} />
      </Box>

      {/* Condition Assessment */}
      <Box>
        <Text fontWeight="500" mb={2}>
          What do your tyres need?
        </Text>
        <VStack gap={2}>
          {/* Repair Option */}
          <Box
            as="button"
            w="full"
            p={4}
            borderWidth="2px"
            borderColor={condition === 'repair' ? c.accent : c.border}
            borderRadius="md"
            bg={condition === 'repair' ? 'rgba(225,29,46,0.1)' : c.surface}
            textAlign="left"
            onClick={() => setCondition('repair')}
            transition="all 0.2s"
            _hover={{ borderColor: c.accent }}
          >
            <Text fontWeight="600" color={condition === 'repair' ? c.accent : c.text}>
              Puncture repair
            </Text>
            <Text fontSize="sm" color={c.muted}>
              Small puncture, slow leak, or nail in tyre
            </Text>
          </Box>

          {/* Replacement Option */}
          <Box
            as="button"
            w="full"
            p={4}
            borderWidth="2px"
            borderColor={condition === 'replacement' ? c.accent : c.border}
            borderRadius="md"
            bg={condition === 'replacement' ? 'rgba(225,29,46,0.1)' : c.surface}
            textAlign="left"
            onClick={() => setCondition('replacement')}
            transition="all 0.2s"
            _hover={{ borderColor: c.accent }}
          >
            <Text fontWeight="600" color={condition === 'replacement' ? c.accent : c.text}>
              Tyre replacement
            </Text>
            <Text fontSize="sm" color={c.muted}>
              Damaged sidewall, blowout, or worn tread
            </Text>
          </Box>

          {/* Not Sure Option */}
          <Box
            as="button"
            w="full"
            p={4}
            borderWidth="2px"
            borderColor={condition === 'not_sure' ? c.accent : c.border}
            borderRadius="md"
            bg={condition === 'not_sure' ? 'rgba(225,29,46,0.1)' : c.surface}
            textAlign="left"
            onClick={() => setCondition('not_sure')}
            transition="all 0.2s"
            _hover={{ borderColor: c.accent }}
          >
            <Text fontWeight="600" color={condition === 'not_sure' ? c.accent : c.text}>
              Not sure
            </Text>
            <Text fontSize="sm" color={c.muted}>
              Let our driver assess and advise on arrival
            </Text>
          </Box>
        </VStack>
      </Box>

      {/* Quantity Selector */}
      {showQuantitySelector && (
        <Box>
          <Text
            fontSize="13px"
            color={c.muted}
            letterSpacing="0.1em"
            mb={3}
            fontFamily="Inter, sans-serif"
          >
            {quantitySelectorLabel}
          </Text>
          <HStack gap={3}>
            {[1, 2, 3, 4].map((n) => (
              <Box
                key={n}
                as="button"
                w="56px"
                h="56px"
                display="flex"
                alignItems="center"
                justifyContent="center"
                bg={tyreQuantity === n ? 'rgba(225,29,46,0.08)' : c.card}
                border={tyreQuantity === n ? '2px solid' : '1px solid'}
                borderColor={tyreQuantity === n ? c.accent : c.border}
                borderRadius="8px"
                cursor="pointer"
                transition="all 0.15s"
                _hover={{ borderColor: c.accent }}
                onClick={() => setTyreQuantity(n)}
              >
                <Text
                  fontFamily="var(--font-display)"
                  fontSize="24px"
                  color={tyreQuantity === n ? c.accent : c.text}
                >
                  {n}
                </Text>
              </Box>
            ))}
          </HStack>
        </Box>
      )}

      {/* Locking Wheel Nuts */}
      <Box>
        <Text
          fontSize="13px"
          color={c.muted}
          letterSpacing="0.1em"
          mb={3}
        >
          LOCKING WHEEL NUTS
        </Text>

        <Box
          display="grid"
          gridTemplateColumns={{ base: '1fr', md: '1fr 1fr 1fr' }}
          gap={3}
        >
          {/* Card 1 — Has key */}
          <Box
            as="button"
            p="20px"
            bg={lockingNut === 'has_key' ? 'rgba(225,29,46,0.06)' : c.surface}
            border="1px solid"
            borderColor={lockingNut === 'has_key' ? c.accent : c.border}
            borderRadius="8px"
            textAlign="left"
            onClick={() => setLockingNut('has_key')}
            transition="all 0.2s"
            _hover={{ borderColor: c.accent }}
          >
            <Text fontSize="16px" fontWeight="600" color={c.text}>
              Yes, I have it
            </Text>
            <Text fontSize="13px" color={c.muted} mt={1}>
              The locking nut key is in my car
            </Text>
          </Box>

          {/* Card 2 — No key */}
          <Box
            as="button"
            p="20px"
            bg={lockingNut === 'no_key' ? 'rgba(239,68,68,0.06)' : c.surface}
            border="1px solid"
            borderColor={lockingNut === 'no_key' ? 'red.400' : c.border}
            borderRadius="8px"
            textAlign="left"
            onClick={() => setLockingNut('no_key')}
            transition="all 0.2s"
            _hover={{ borderColor: 'red.400' }}
          >
            <Text fontSize="16px" fontWeight="600" color={c.text}>
              No, I don&apos;t have it
            </Text>
            <Text fontSize="13px" color={c.muted} mt={1}>
              I cannot find the locking nut key
            </Text>
          </Box>

          {/* Card 3 — Standard nuts */}
          <Box
            as="button"
            p="20px"
            bg={lockingNut === 'standard' ? c.surface : c.surface}
            border="1px solid"
            borderColor={lockingNut === 'standard' ? c.accent : c.border}
            borderRadius="8px"
            textAlign="left"
            onClick={() => setLockingNut('standard')}
            transition="all 0.2s"
            _hover={{ borderColor: c.accent }}
          >
            <Text fontSize="16px" fontWeight="600" color={c.text}>
              Standard nuts only
            </Text>
            <Text fontSize="13px" color={c.muted} mt={1}>
              No special key needed
            </Text>
          </Box>
        </Box>

        {lockingNut === 'no_key' && (
          <Box
            mt={3}
            p={4}
            bg="rgba(239,68,68,0.08)"
            border="1px solid rgba(239,68,68,0.25)"
            borderRadius="8px"
          >
            <Text fontSize="14px" color="red.300" lineHeight="1.6">
              Without the locking nut key, our driver may not be able to remove your wheel.
              Please search for it before the appointment, or call us to discuss options.
            </Text>
            <Text fontSize="14px" mt={2}>
              <a
                href={`tel:${BUSINESS_PHONE_TEL}`}
                style={{ display: 'inline-flex', alignItems: 'center', minHeight: 48, color: '#fc8181', fontWeight: 600 }}
                onClick={() => trackCallClick('booking_step_tyre_details_locking_nut')}
              >
                {BUSINESS_PHONE_DISPLAY}
              </a>
            </Text>
          </Box>
        )}
      </Box>

      {/* Photo Upload */}
      <Box>
        <Text fontWeight="500" mb={2}>
          Photo of the tyre (optional)
        </Text>
        <Text fontSize="sm" color={c.muted} mb={3}>
          Helps our driver prepare and speeds up the job
        </Text>

        <Input {...inputProps}
          type="file"
          ref={fileInputRef}
          accept="image/jpeg,image/png,image/webp"
          onChange={handleFileSelect}
          style={{ display: 'none' }}
        />

        {photoUrl ? (
          <Box position="relative">
            <Image
              src={photoUrl}
              alt="Uploaded tyre photo"
              borderRadius="md"
              maxH="200px"
              objectFit="cover"
              w="full"
            />
            <Button
              size="sm"
              position="absolute"
              top={2}
              right={2}
              onClick={() => setPhotoUrl(null)}
            >
              Remove
            </Button>
          </Box>
        ) : (
          <Box
            as="button"
            w="full"
            p={8}
            borderWidth="2px"
            borderStyle="dashed"
            borderColor={c.border}
            borderRadius="md"
            textAlign="center"
            onClick={() => !isUploading && fileInputRef.current?.click()}
            cursor={isUploading ? 'not-allowed' : 'pointer'}
            opacity={isUploading ? 0.7 : 1}
            _hover={!isUploading ? { borderColor: c.accent, bg: c.surface } : {}}
            transition="all 0.2s"
          >
            {isUploading ? (
              <VStack gap={2}>
                <Spinner size="md" />
                <Text color={c.muted}>Uploading...</Text>
              </VStack>
            ) : (
              <VStack gap={2}>
                <Text fontWeight="500" color={c.muted}>
                  Tap to upload photo
                </Text>
                <Text fontSize="sm" color={c.muted}>
                  JPEG or PNG, max 10MB
                </Text>
              </VStack>
            )}
          </Box>
        )}

        {uploadError && (
          <Text color="red.400" fontSize="sm" mt={2}>
            {uploadError}
          </Text>
        )}
      </Box>

      {/* Say what is missing: a greyed-out Continue on its own is a dead end. */}
      {continueBlocker && (
        <Text id="tyre-details-blocker" role="status" fontSize="sm" color={c.accent}>
          {continueBlocker}
        </Text>
      )}

      {/* Navigation */}
      <HStack gap={4} pt={continueBlocker ? 0 : 4}>
        <Button
          {...outlineButtonProps}
          onClick={goToPrev}
          flex="1"
          h="52px"
        >
          Back
        </Button>
        <Button
          colorPalette="red"
          onClick={handleContinue}
          disabled={!canContinue}
          aria-describedby={continueBlocker ? 'tyre-details-blocker' : undefined}
          flex="1"
          h="52px"
        >
          Continue
        </Button>
      </HStack>
    </VStack>
  );
}
