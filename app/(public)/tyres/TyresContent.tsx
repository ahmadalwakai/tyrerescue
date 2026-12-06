'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Box,
  Container,
  VStack,
  HStack,
  Text,
  Heading,
  Input,
  Grid,
  Flex,
  Button,
  NativeSelect,
  Link as ChakraLink,
} from '@chakra-ui/react';
import { TyreCard } from '@/components/tyres/TyreCard';
import NextLink from 'next/link';
import { colorTokens as c, outlineButtonProps } from '@/lib/design-tokens';
import { anim } from '@/lib/animations';
import { trackCallClick } from '@/lib/analytics/gtag';

interface Tyre {
  id: string;
  brand: string;
  pattern: string;
  sizeDisplay: string;
  season: string;
  speedRating: string | null;
  loadIndex: number | null;
  wetGrip: string | null;
  priceNew: number | null;
  stockNew: number | null;
  isLocalStock: boolean | null;
  availableNew: boolean | null;
  slug: string;
  tier?: string;
  isOrderOnly?: boolean;
  leadTimeLabel?: string | null;
}

interface TyresResponse {
  tyres: Tyre[];
  pagination: {
    page: number;
    limit: number;
    totalCount: number;
    totalPages: number;
  };
  filters: {
    brands: string[];
  };
}

function TyresIntro() {
  return (
    <Box>
      <Heading as="h1" size="xl" mb={2} color={c.text}>
        Tyre Catalogue
      </Heading>
      <Text color={c.muted}>
        Find the perfect tyres for your vehicle. Filter by brand, season, type, and price.
      </Text>
      <Text color={c.muted} mt={2}>
        Know your tyre size?{' '}
        <NextLink href="/book" style={{ color: c.accent, fontWeight: 600 }}>
          Book online
        </NextLink>{' '}
        and enter it to see the tyres that fit and your total price.
      </Text>
    </Box>
  );
}

/** Server-rendered stand-in shown until the catalogue hydrates. */
export function TyresPageFallback() {
  return (
    <Box bg={c.bg} minH="100vh" py={8}>
      <Container maxW="1200px">
        <VStack align="stretch" gap={6}>
          <TyresIntro />
        </VStack>
      </Container>
    </Box>
  );
}

export function TyresContent() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // Preserve size filters from incoming catalogue links.
  const [width, setWidth] = useState(searchParams.get('width') || '');
  const [aspect, setAspect] = useState(searchParams.get('aspect') || '');
  const [rim, setRim] = useState(searchParams.get('rim') || '');

  // Filter state
  const [brand, setBrand] = useState(searchParams.get('brand') || 'all');
  const [season, setSeason] = useState(searchParams.get('season') || 'all');
  const [tier, setTier] = useState(searchParams.get('tier') || 'all');
  const [minPrice, setMinPrice] = useState(searchParams.get('minPrice') || '');
  const [maxPrice, setMaxPrice] = useState(searchParams.get('maxPrice') || '');

  // Results state
  const [tyres, setTyres] = useState<Tyre[]>([]);
  const [brands, setBrands] = useState<string[]>([]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 12,
    totalCount: 0,
    totalPages: 0,
  });
  const [isLoading, setIsLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);

  const fetchTyres = useCallback(async (
    page: number = 1,
    options: { updateUrl?: boolean; unfiltered?: boolean } = {},
  ) => {
    setIsLoading(true);
    setHasSearched(true);

    try {
      const params = new URLSearchParams();
      if (!options.unfiltered) {
        if (width) params.set('width', width);
        if (aspect) params.set('aspect', aspect);
        if (rim) params.set('rim', rim);
        if (brand !== 'all') params.set('brand', brand);
        if (season !== 'all') params.set('season', season);
        if (tier !== 'all') params.set('tier', tier);
        if (minPrice) params.set('minPrice', minPrice);
        if (maxPrice) params.set('maxPrice', maxPrice);
      }
      params.set('page', page.toString());
      params.set('limit', '12');

      const res = await fetch(`/api/tyres?${params.toString()}`);
      if (!res.ok) throw new Error('Failed to fetch tyres');

      const data: TyresResponse = await res.json();
      setTyres(data.tyres);
      setBrands(data.filters.brands);
      setPagination(data.pagination);

      // Update URL, except on arrival: a visitor from an ad keeps the
      // address they landed on.
      if (options.updateUrl !== false) {
        router.push(`/tyres?${params.toString()}`, { scroll: false });
      }
    } catch (error) {
      console.error('Error fetching tyres:', error);
      setTyres([]);
    } finally {
      setIsLoading(false);
    }
  }, [width, aspect, rim, brand, season, tier, minPrice, maxPrice, router]);

  // Show tyres on arrival. The page used to stay empty until a filter was
  // applied, so a visitor (the "Browse Tyres" ad link lands here) saw a dark
  // page with no tyres on it.
  useEffect(() => {
    const page = parseInt(searchParams.get('page') || '1', 10);
    fetchTyres(Number.isFinite(page) && page > 0 ? page : 1, { updateUrl: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleSearch() {
    fetchTyres(1);
  }

  function handleClearFilters() {
    setWidth('');
    setAspect('');
    setRim('');
    setBrand('all');
    setSeason('all');
    setTier('all');
    setMinPrice('');
    setMaxPrice('');
    router.push('/tyres', { scroll: false });
    fetchTyres(1, { updateUrl: false, unfiltered: true });
  }

  function goToPage(page: number) {
    fetchTyres(page);
  }

  const availableTyres = tyres.filter((t) => t.availableNew && t.priceNew !== null);

  return (
    <Box bg={c.bg} minH="100vh" py={8}>
      <Container maxW="1200px">
        <VStack align="stretch" gap={6}>
          {/* Header */}
          <TyresIntro />

          {/* Filters Bar */}
          <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border} style={anim.fadeUp('0.5s', '0.1s')}>
            <Flex gap={4} wrap="wrap" align="end">
              <Box minW="150px">
                <Text fontSize="sm" color={c.muted} mb={1}>
                  Brand
                </Text>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={brand}
                    onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setBrand(e.target.value)}
                  >
                    <option value="all">All Brands</option>
                    {brands.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </Box>
              <Box minW="150px">
                <Text fontSize="sm" color={c.muted} mb={1}>
                  Season
                </Text>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={season}
                    onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setSeason(e.target.value)}
                  >
                    <option value="all">All Seasons</option>
                    <option value="summer">Summer</option>
                    <option value="winter">Winter</option>
                    <option value="allseason">All Season</option>
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </Box>
              <Box minW="150px">
                <Text fontSize="sm" color={c.muted} mb={1}>
                  Type
                </Text>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={tier}
                    onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setTier(e.target.value)}
                  >
                    <option value="all">All Types</option>
                    <option value="budget">Budget</option>
                    <option value="mid">Mid-Range</option>
                    <option value="premium">Premium</option>
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </Box>
              <Box minW="100px">
                <Text fontSize="sm" color={c.muted} mb={1}>
                  Min Price
                </Text>
                <Input
                  type="number"
                  value={minPrice}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setMinPrice(e.target.value)}
                  placeholder="£0"
                />
              </Box>
              <Box minW="100px">
                <Text fontSize="sm" color={c.muted} mb={1}>
                  Max Price
                </Text>
                <Input
                  type="number"
                  value={maxPrice}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setMaxPrice(e.target.value)}
                  placeholder="£500"
                />
              </Box>
              <HStack>
                <Button
                  onClick={handleSearch}
                  disabled={isLoading}
                  bg={c.accent}
                  color="#09090B"
                  _hover={{ bg: c.accentHover }}
                >
                  Apply Filters
                </Button>
                <Button {...outlineButtonProps} onClick={handleClearFilters}>
                  Clear
                </Button>
              </HStack>
            </Flex>
          </Box>

          {/* Results */}
          {isLoading ? (
            <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border} textAlign="center">
              <Text color={c.text}>Loading tyres...</Text>
            </Box>
          ) : hasSearched && tyres.length === 0 ? (
            <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border} textAlign="center">
              <VStack gap={4}>
                <Heading size="md" color={c.text}>No tyres found</Heading>
                <Text color={c.muted}>
                  We could not find any tyres matching your criteria.
                  Try adjusting your filters or contact us for assistance.
                </Text>
                <Text fontWeight="semibold" color={c.text}>
                  Call us:{' '}
                  <ChakraLink href="tel:03330152519" color={c.accent} onClick={() => trackCallClick('tyres_no_results')}>
                    0333 015 2519
                  </ChakraLink>
                </Text>
              </VStack>
            </Box>
          ) : hasSearched ? (
            <Box>
              <Heading size="md" mb={4} color={c.text}>
                Tyres ({availableTyres.length})
              </Heading>
              {availableTyres.length === 0 ? (
                <Box bg={c.card} p={6} borderRadius="md" borderWidth="1px" borderColor={c.border}>
                  <Text color={c.muted}>No tyres available</Text>
                </Box>
              ) : (
                <Grid templateColumns={{ base: '1fr', md: '1fr 1fr', lg: '1fr 1fr 1fr' }} gap={4}>
                  {availableTyres.map((tyre, i) => (
                    <Box key={tyre.id} style={anim.stagger('fadeUp', i, '0.4s', 0.1, 0.05)}>
                      <TyreCard tyre={tyre} />
                    </Box>
                  ))}
                </Grid>
              )}
            </Box>
          ) : (
            <Box bg={c.card} p={8} borderRadius="md" borderWidth="1px" borderColor={c.border} textAlign="center">
              <VStack gap={4}>
                <Heading size="md" color={c.text}>Browse Tyres</Heading>
                <Text color={c.muted}>
                  Choose your filters above and select Apply Filters to browse available tyres.
                </Text>
              </VStack>
            </Box>
          )}

          {/* Pagination */}
          {hasSearched && pagination.totalPages > 1 && (
            <Flex justify="space-between" align="center" bg={c.card} p={4} borderRadius="md" borderWidth="1px" borderColor={c.border}>
              <Text fontSize="sm" color={c.muted}>
                Showing {tyres.length} of {pagination.totalCount} tyres (Page {pagination.page} of {pagination.totalPages})
              </Text>
              <HStack>
                <Button
                  {...outlineButtonProps}
                  size="sm"
                  onClick={() => goToPage(pagination.page - 1)}
                  disabled={pagination.page <= 1}
                >
                  Previous
                </Button>
                <Button
                  {...outlineButtonProps}
                  size="sm"
                  onClick={() => goToPage(pagination.page + 1)}
                  disabled={pagination.page >= pagination.totalPages}
                >
                  Next
                </Button>
              </HStack>
            </Flex>
          )}
        </VStack>
      </Container>
    </Box>
  );
}
