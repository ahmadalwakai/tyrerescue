'use client';

import { Box, Button, HStack, Text } from '@chakra-ui/react';
import { colorTokens as c } from '@/lib/design-tokens';
import type { PostcodeScope } from '@/lib/hooks/useAddressAutocomplete';

interface Props {
  query: string;
  searching: boolean;
  error: string | null;
  searchedQuery: string;
  resultCount: number;
  postcodeScope: PostcodeScope | null;
  onRetry: () => void;
  onUsePostcodeCentre: () => void;
  onChangePostcode: () => void;
}

/** Error, no-results and chosen-postcode states shared by the admin booking forms. */
export function AddressSearchStatus({
  query,
  searching,
  error,
  searchedQuery,
  resultCount,
  postcodeScope,
  onRetry,
  onUsePostcodeCentre,
  onChangePostcode,
}: Props) {
  const noResults = !searching && !error && searchedQuery !== '' && searchedQuery === query.trim() && resultCount === 0;
  return (
    <>
      {error && (
        <Text role="alert" color="red.300" fontSize="12px" mt={1}>
          {error}{' '}
          <button
            type="button"
            style={{ background: 'none', border: 0, color: c.accent, cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
            onClick={onRetry}
          >
            Retry
          </button>
        </Text>
      )}
      {noResults && (
        <Text color={c.muted} fontSize="12px" mt={1}>
          {postcodeScope
            ? `No matching street address in or near ${postcodeScope.postcode}. Check the house number and street, or use the postcode centre below.`
            : 'No matching address or postcode. Try the full postcode.'}
        </Text>
      )}
      {postcodeScope && (
        <Box mt={2} p={3} borderRadius="8px" border={`1px solid ${c.border}`} bg={c.surface}>
          <Text color={c.text} fontSize="13px" fontWeight="600">
            Postcode {postcodeScope.postcode}
          </Text>
          <Text color={c.muted} fontSize="12px" mt={1}>
            Type the house number and street to find the exact address. If it isn&apos;t listed, use the postcode centre:
            the driver will need the house number from the customer.
          </Text>
          <HStack gap={2} mt={2} flexWrap="wrap">
            <Button size="xs" variant="outline" borderColor={c.border} color={c.text} onClick={onUsePostcodeCentre}>
              Use postcode centre (approximate)
            </Button>
            <Button size="xs" variant="ghost" color={c.muted} onClick={onChangePostcode}>
              Change postcode
            </Button>
          </HStack>
        </Box>
      )}
    </>
  );
}
