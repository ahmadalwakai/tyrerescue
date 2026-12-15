'use client';

import { useEffect, useState } from 'react';
import { Box, Text, VStack, Input, Button } from '@chakra-ui/react';
import { MAX_TYRE_SIZE_INPUT_LENGTH, parseTyreSizeInput, suggestTyreSizes } from '@/lib/tyre-size-input';

export type TyreSizeAnswer = 'size' | 'confirm' | 'unknown';

/** How the step ended: answered, or closed on the server (the message says why). */
export type TyreSizeOutcome =
  /** `priceOffer`: the page can go on to "Get price". */
  | { kind: 'answered'; answer: TyreSizeAnswer; priceOffer: boolean }
  | { kind: 'closed'; message: string | null };

interface TyreSizeStepProps {
  token: string;
  /** The sizes already on the quote, as printed on a tyre. The customer confirms them. */
  quoteSizes: string[];
  /** True right after the share; false when the customer came back to the link. */
  justShared: boolean;
  onFinish: (outcome: TyreSizeOutcome) => void;
}

/** The sizes we sell, for suggestions while typing. Best effort: none on failure. */
function useSellableSizes(enabled: boolean): string[] {
  const [sizes, setSizes] = useState<string[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    fetch('/api/tyres/size-list')
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: unknown) => {
        const list = payload && typeof payload === 'object' ? (payload as { sizes?: unknown }).sizes : null;
        if (live && Array.isArray(list)) setSizes(list.filter((size): size is string => typeof size === 'string'));
      })
      .catch(() => {});
    return () => { live = false; };
  }, [enabled]);
  return sizes;
}

function errorFrom(payload: unknown): string | null {
  const error = payload && typeof payload === 'object' ? (payload as { error?: unknown }).error : null;
  return typeof error === 'string' && error.trim() ? error : null;
}

export function TyreSizeStep({ token, quoteSizes, justShared, onFinish }: TyreSizeStepProps) {
  const [mode, setMode] = useState<'confirm' | 'enter'>(quoteSizes.length > 0 ? 'confirm' : 'enter');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const typed = parseTyreSizeInput(value);
  const sellable = useSellableSizes(mode === 'enter');
  const suggestions = suggestTyreSizes(value, sellable);

  async function send(body: { answer: TyreSizeAnswer; size?: string; sizes?: string[] }) {
    if (sending) return;
    setSending(true);
    setError('');
    try {
      const res = await fetch(`/api/location-share/${token}/tyre-size`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await res.json().catch(() => null);
      if (res.ok) {
        const priceStep = payload && typeof payload === 'object' ? (payload as { priceStep?: { offer?: unknown } }).priceStep : null;
        onFinish({ kind: 'answered', answer: body.answer, priceOffer: priceStep?.offer === true });
        return;
      }
      if (res.status === 400) {
        setError(errorFrom(payload) ?? 'Please check the tyre size and try again.');
        return;
      }
      if (res.status === 409 || res.status === 404 || res.status === 410) {
        onFinish({ kind: 'closed', message: errorFrom(payload) });
        return;
      }
      setError(errorFrom(payload) ?? 'We could not send your tyre size. Please try again.');
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSending(false);
    }
  }

  function sendTyped() {
    if (!typed.ok) {
      setError('That does not look like a tyre size. Check the side of the tyre for something like 205/55 R16.');
      return;
    }
    void send({ answer: 'size', size: value });
  }

  return (
    <VStack gap={4} align="stretch" textAlign="center">
      <Box display="flex" alignItems="center" justifyContent="center" gap={2}>
        <Box
          aria-hidden="true"
          w="20px"
          h="20px"
          borderRadius="full"
          bg="#22C55E"
          display="flex"
          alignItems="center"
          justifyContent="center"
        >
          <Box w="5px" h="10px" borderRight="2px solid #09090B" borderBottom="2px solid #09090B" transform="rotate(45deg)" mt="-2px" />
        </Box>
        <Text color="#22C55E" fontSize="sm" fontWeight="600">
          {justShared ? 'Location received' : 'We have your location'}
        </Text>
      </Box>

      <VStack gap={2}>
        <Text color="#FAFAFA" fontSize="lg" fontWeight="600">
          One more thing: your tyre size
        </Text>
        <Text color="#A1A1AA" fontSize="sm">
          {"It's printed on the side of the tyre and looks like this:"}
        </Text>
      </VStack>

      <TyreSizeIllustration />

      {mode === 'confirm' ? (
        <VStack gap={3} align="stretch">
          <Text color="#FAFAFA" fontSize="md">
            Is your tyre size <Text as="span" color="#F97316" fontWeight="700">{quoteSizes.join(' and ')}</Text>?
          </Text>
          {error ? <Text color="red.300" fontSize="sm">{error}</Text> : null}
          <Button
            w="100%"
            h="52px"
            bg="#F97316"
            color="#09090B"
            fontSize="16px"
            fontWeight="700"
            borderRadius="12px"
            _hover={{ bg: '#EA580C' }}
            onClick={() => void send({ answer: 'confirm', sizes: quoteSizes })}
            disabled={sending}
          >
            {sending ? 'Sending...' : "Yes, that's right"}
          </Button>
          <Button
            variant="ghost"
            color="#A1A1AA"
            onClick={() => {
              setError('');
              setMode('enter');
            }}
            disabled={sending}
          >
            No, it&apos;s different
          </Button>
        </VStack>
      ) : (
        <VStack gap={3} align="stretch">
          <Input
            aria-label="Tyre size"
            placeholder="e.g. 205/55 R16"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              if (error) setError('');
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') sendTyped();
            }}
            maxLength={MAX_TYRE_SIZE_INPUT_LENGTH}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            enterKeyHint="send"
            bg="#27272A"
            borderColor={error ? '#F87171' : '#3F3F46'}
            color="#FAFAFA"
            h="52px"
            fontSize="18px"
            textAlign="center"
            borderRadius="10px"
          />
          {suggestions.length > 0 ? (
            <Box role="group" aria-label="Matching tyre sizes" display="flex" flexWrap="wrap" justifyContent="center" gap={2}>
              {suggestions.map((size) => (
                <Button
                  key={size}
                  type="button"
                  size="sm"
                  h="36px"
                  px={3}
                  bg="#18181B"
                  color="#FAFAFA"
                  border="1px solid #3F3F46"
                  borderRadius="999px"
                  fontWeight="600"
                  _hover={{ bg: '#27272A', borderColor: '#F97316' }}
                  onClick={() => {
                    setValue(size);
                    setError('');
                  }}
                  disabled={sending}
                >
                  {size}
                </Button>
              ))}
            </Box>
          ) : null}
          {error ? (
            <Text color="red.300" fontSize="sm">{error}</Text>
          ) : typed.ok ? (
            <Text color="#A1A1AA" fontSize="sm">
              {"We'll send "}<Text as="span" color="#FAFAFA" fontWeight="700">{typed.display}</Text>
            </Text>
          ) : null}
          <Button
            w="100%"
            h="52px"
            bg="#F97316"
            color="#09090B"
            fontSize="16px"
            fontWeight="700"
            borderRadius="12px"
            _hover={{ bg: '#EA580C' }}
            onClick={sendTyped}
            disabled={sending || !value.trim()}
          >
            {sending ? 'Sending...' : 'Send tyre size'}
          </Button>
          <Button
            variant="ghost"
            color="#A1A1AA"
            onClick={() => void send({ answer: 'unknown' })}
            disabled={sending}
          >
            {"I can't find it"}
          </Button>
        </VStack>
      )}
    </VStack>
  );
}

/**
 * The upper part of a tyre with its size printed along the sidewall, the size
 * itself in orange. Drawn here: no real tyre or brand.
 */
function TyreSizeIllustration() {
  return (
    <Box>
      <svg
        viewBox="0 16 320 134"
        role="img"
        aria-label="The side of a tyre with the size 205/55 R16 printed on it"
        style={{ width: '100%', height: 'auto', display: 'block' }}
      >
        <defs>
          <path id="tyre-size-text" d="M 34 111.8 A 252 252 0 0 1 286 111.8" />
          <path id="tyre-size-small" d="M 62 119.7 A 232 232 0 0 1 258 119.7" />
          <clipPath id="tyre-size-clip">
            <rect x="0" y="16" width="320" height="134" rx="14" />
          </clipPath>
        </defs>
        <g clipPath="url(#tyre-size-clip)">
          <rect x="0" y="16" width="320" height="134" fill="#18181B" />
          {/* Tread, then the sidewall, then the wheel. */}
          <circle cx="160" cy="330" r="306" fill="#111113" />
          <circle cx="160" cy="330" r="301" fill="none" stroke="#27272A" strokeWidth="10" strokeDasharray="9 7" />
          <circle cx="160" cy="330" r="292" fill="#2A2A2E" stroke="#3F3F46" strokeWidth="2" />
          <circle cx="160" cy="330" r="225" fill="#71717A" stroke="#A1A1AA" strokeWidth="4" />
          <circle cx="160" cy="330" r="205" fill="#52525B" />
          <text fontSize="24" fontWeight="800" letterSpacing="1" fontFamily="ui-sans-serif, system-ui, sans-serif">
            <textPath href="#tyre-size-text" startOffset="50%" textAnchor="middle">
              <tspan fill="#F97316">205/55 R16</tspan>
              <tspan fill="#A1A1AA"> 91V</tspan>
            </textPath>
          </text>
          <text fontSize="10" fontWeight="600" letterSpacing="2" fill="#52525B" fontFamily="ui-sans-serif, system-ui, sans-serif">
            <textPath href="#tyre-size-small" startOffset="50%" textAnchor="middle">
              TUBELESS RADIAL
            </textPath>
          </text>
        </g>
      </svg>
      <Box display="flex" justifyContent="center" gap={2} mt={2} flexWrap="wrap">
        {[
          ['205', 'width'],
          ['55', 'profile'],
          ['R16', 'wheel size'],
        ].map(([code, label]) => (
          <Box key={code} px={2.5} py={1} borderRadius="999px" bg="#27272A">
            <Text as="span" color="#F97316" fontSize="xs" fontWeight="700">{code}</Text>
            <Text as="span" color="#A1A1AA" fontSize="xs">{` ${label}`}</Text>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
