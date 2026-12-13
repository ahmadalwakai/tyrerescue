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

/** True for "Budget" and anything staff shorten it to. A longer name ("BFGoodrich", "Budget Plus") is not. */
export function isBudgetBrand(brand: string | null | undefined): boolean {
  const letters = (brand ?? '').toLowerCase().replace(/[^a-z]/g, '');
  return letters.length > 0 && 'budget'.startsWith(letters);
}

/** Budget for every spelling of the budget brand; mid-range for any other brand, as before. */
export function tierForNewTyreBrand(brand: string | null | undefined): NewTyreTier {
  return isBudgetBrand(brand) ? 'budget' : 'mid';
}
