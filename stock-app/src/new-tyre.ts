// Helpers for the "Add new tyre" form. Pure functions: no React Native imports,
// so `npm test` can run them directly.

export const NEW_TYRE_BRANDS = ['Budget', 'Midrange', 'Goodyear', 'Michelin', 'Pirelli', 'Continental', 'Bridgestone'] as const;
export const DEFAULT_NEW_TYRE_BRAND = 'Budget';

function build(width: string, aspect: string | null, rim: string, commercial: string): string | null {
  const w = Number(width);
  const a = aspect === null ? 0 : Number(aspect);
  const r = Number(rim);
  if (w < 100 || w > 400 || r < 10 || r > 26) return null;
  if (aspect !== null && (a < 20 || a > 100)) return null;
  const suffix = `R${r}${commercial ? 'C' : ''}`;
  return aspect === null ? `${w}/${suffix}` : `${w}/${a}/${suffix}`;
}

/**
 * Turn what staff typed ("225/40/R17", "225/40R17", "225 40 17", "2254017",
 * "195/75 r16c", "155/R13") into the stored form, or null when it is not a
 * complete tyre size. The server applies the same rules.
 */
export function normalizeNewTyreSize(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = input.trim().toUpperCase();
  if (!text || text.length > 24) return null;
  const full = text.match(/^(\d{3})[\s/.-]*(\d{2,3})[\s/.-]*Z?R?[\s/.-]*(\d{2})\s*(C?)$/);
  if (full) {
    // "2254017" has no separators: read it as 3 + 2 + 2 digits only.
    if (/^\d+C?$/.test(text) && full[2].length !== 2) return null;
    return build(full[1], full[2], full[3], full[4]);
  }
  const compact = text.match(/^(\d{3})[\s/.-]*R[\s/.-]*(\d{2})\s*(C?)$/);
  if (compact) return build(compact[1], null, compact[2], compact[3]);
  return null;
}

/** Trimmed, single-spaced brand; empty means the default; null means unusable. */
export function cleanNewTyreBrand(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const brand = input.replace(/\s+/g, ' ').trim();
  if (!brand) return DEFAULT_NEW_TYRE_BRAND;
  if (brand.length > 60 || !/[A-Za-z0-9]/.test(brand)) return null;
  return brand;
}
