'use client';

/**
 * "What do you need?" on the location link, above "Share My Location": a new
 * tyre or a puncture repair. The choice is sent with the location and becomes
 * the quote's service (lib/location-share/customer-service.ts).
 */

import { useRef, type KeyboardEvent } from 'react';
import { Box, Text } from '@chakra-ui/react';
import type { CustomerService } from '@/lib/location-share/customer-service';

const OPTIONS: Array<{ value: CustomerService; icon: string; title: string; detail: string }> = [
  {
    value: 'fit',
    icon: '🛞',
    title: 'Tyre replacement',
    detail: 'A new tyre fitted where you are. For a worn, damaged or burst tyre.',
  },
  {
    value: 'repair',
    icon: '🔧',
    title: 'Puncture repair',
    detail: 'For a nail, screw or slow leak. If it cannot be repaired safely, the fitter offers a new tyre.',
  },
];

export function ServiceChoice({
  value,
  onChange,
  disabled,
}: {
  value: CustomerService | null;
  onChange: (service: CustomerService) => void;
  disabled?: boolean;
}) {
  const options = useRef<Array<HTMLElement | null>>([]);
  // One Tab stop for the group, as native radio buttons have: the chosen
  // option, or the first. The arrow keys move between them and choose.
  const tabStop = Math.max(0, OPTIONS.findIndex((option) => option.value === value));
  const handleKeyDown = (index: number) => (event: KeyboardEvent<HTMLElement>) => {
    if (disabled) return;
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1
      : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1
      : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + OPTIONS.length) % OPTIONS.length;
    onChange(OPTIONS[next].value);
    options.current[next]?.focus();
  };
  return (
    <Box w="100%" textAlign="left">
      <Text id="locate-service-label" color="#FAFAFA" fontSize="md" fontWeight="700" mb={3} textAlign="center">
        What do you need?
      </Text>
      <Box role="radiogroup" aria-labelledby="locate-service-label" display="flex" flexDirection="column" gap={3}>
        {OPTIONS.map((option, index) => {
          const selected = value === option.value;
          return (
            <Box
              key={option.value}
              as="button"
              role="radio"
              aria-checked={selected}
              aria-disabled={disabled || undefined}
              ref={(element: HTMLElement | null) => {
                options.current[index] = element;
              }}
              tabIndex={index === tabStop ? 0 : -1}
              onKeyDown={handleKeyDown(index)}
              onClick={() => {
                if (!disabled) onChange(option.value);
              }}
              display="flex"
              alignItems="flex-start"
              gap={3}
              w="100%"
              p={4}
              textAlign="left"
              bg={selected ? 'rgba(249,115,22,0.10)' : '#18181B'}
              border="2px solid"
              borderColor={selected ? '#F97316' : '#3F3F46'}
              borderRadius="12px"
              cursor={disabled ? 'default' : 'pointer'}
              _hover={disabled ? undefined : { borderColor: '#F97316' }}
              style={{ transition: 'border-color .2s, background .2s' }}
            >
              <Box
                aria-hidden="true"
                flexShrink={0}
                w="40px"
                h="40px"
                borderRadius="full"
                bg={selected ? '#1C1917' : '#27272A'}
                display="flex"
                alignItems="center"
                justifyContent="center"
                fontSize="20px"
              >
                {option.icon}
              </Box>
              <Box flex="1" minW={0}>
                <Text color={selected ? '#F97316' : '#FAFAFA'} fontSize="16px" fontWeight="700">
                  {option.title}
                </Text>
                <Text color="#A1A1AA" fontSize="13px" mt={0.5}>
                  {option.detail}
                </Text>
              </Box>
              <Box
                aria-hidden="true"
                flexShrink={0}
                mt="2px"
                w="22px"
                h="22px"
                borderRadius="full"
                border="2px solid"
                borderColor={selected ? '#F97316' : '#52525B'}
                bg={selected ? '#F97316' : 'transparent'}
                display="flex"
                alignItems="center"
                justifyContent="center"
              >
                {selected ? (
                  <Box w="5px" h="10px" borderRight="2px solid #09090B" borderBottom="2px solid #09090B" transform="rotate(45deg)" mt="-2px" />
                ) : null}
              </Box>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
