/**
 * The tier a newly added tyre gets from its brand.
 *
 * Staff type the house budget brand many ways when they add stock: "Budget",
 * "budget ", "B", "BU", "Budg". Only the exact word used to count, and the
 * CSV import marked every tyre mid-range, so budget tyres sitting on the shelf
 * were saved as mid-range. A mid-range tyre is shown online as a special order
 * (2–3 working days) and is never offered for an emergency, which is budget
 * only (lib/budget-inventory.ts).
 */

export type NewTyreTier = 'budget' | 'mid';

/**
 * True for "Budget" and anything staff shorten it to ("B", "Bu", "Budg", "B.").
 *
 * A longer name is not ("BFGoodrich", "Budget Plus"), and nor is one with a
 * number, a plus sign or any other character in it ("B+", "Budget 2"): that
 * reads as a different product, and a tyre wrongly saved as budget can be
 * picked for an emergency. When in doubt the tyre stays mid-range, as before.
 */
export function isBudgetBrand(brand: string | null | undefined): boolean {
  // Spaces and the marks people type by habit do not count: "B.", "Bu-dget", " BUDGET ".
  const compact = (brand ?? '').toLowerCase().replace(/[\s.\-_/]/g, '');
  return /^[a-z]+$/.test(compact) && 'budget'.startsWith(compact);
}

/** Budget for every spelling of the budget brand; mid-range for any other brand, as before. */
export function tierForNewTyreBrand(brand: string | null | undefined): NewTyreTier {
  return isBudgetBrand(brand) ? 'budget' : 'mid';
}
