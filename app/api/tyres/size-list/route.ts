import { NextResponse } from 'next/server';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { tyreProducts } from '@/lib/db/schema';

/**
 * Every tyre size we sell, most stocked first, for the size suggestions on the
 * customer's location link (app/locate/[token]/TyreSizeStep.tsx). Sizes only:
 * no prices or stock counts. About 250 sizes, so the page matches them itself
 * as the customer types instead of asking on every key.
 */
export async function GET() {
  try {
    const rows = await db
      .select({ size: tyreProducts.sizeDisplay })
      .from(tyreProducts)
      // As the tyre pick for a size needs (lib/quick-book-pricing.ts): on sale, with a price.
      .where(and(eq(tyreProducts.availableNew, true), isNotNull(tyreProducts.priceNew)))
      .groupBy(tyreProducts.sizeDisplay)
      .orderBy(sql`coalesce(sum(${tyreProducts.stockNew}), 0) desc`, tyreProducts.sizeDisplay);
    return NextResponse.json(
      { sizes: rows.map((row) => row.size).filter((size): size is string => typeof size === 'string' && size.length > 0) },
      { headers: { 'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400' } },
    );
  } catch (error) {
    console.error('[tyres:size-list] failed', error);
    return NextResponse.json({ sizes: [] }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }
}
