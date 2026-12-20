/**
 * The tyre count saved on a quick-book quote.
 *
 * A new tyre's lines are kept on the quote with their products, so paying
 * (lib/quick-book-finalize.ts) prices every line from there, and the count is
 * the first line's. A puncture repair keeps no lines (it has no products), so
 * paying works the price out from the size and this count alone: it must be
 * every line's, the number of repairs the quote was priced for. The first
 * line's alone priced a front and a rear repair as one when the customer paid.
 * A job without a tyre counts one.
 */
export function quoteTyreCount(
  serviceType: string,
  lines: ReadonlyArray<{ quantity: number }>,
  fallback: number,
): number {
  if (serviceType === 'assess' || serviceType === 'locking_nut') return 1;
  if (serviceType === 'repair' && lines.length > 0) {
    return lines.reduce((sum, line) => sum + line.quantity, 0);
  }
  return lines[0]?.quantity ?? fallback;
}
