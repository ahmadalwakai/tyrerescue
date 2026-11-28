export interface TyreSizeCandidate {
  label: string;
  search: string;
}

// Commercial suffixes are part of the stock size. Preserve the ones actually read.
const SIDEWALL_MARKING = /(?:^|[^A-Z0-9/])(?:(?:LT|P)[ \t]*)?(\d{3})(?:\s*\/\s*(\d{2,3})\s*(?:\/\s*)?|\s*\/\s*|[ \t]*)(?:Z[ \t]*)?R[ \t]*(\d{2})(?:[ \t]*(CP?)(?![A-Z0-9]))?(?![A-Z0-9]|[.,]\d)/g;

/** Read complete metric sidewall markings without inferring digits or a profile. */
export function findTyreSizeCandidates(input: unknown): TyreSizeCandidate[] {
  if (typeof input !== 'string') return [];

  const text = input.slice(0, 12_000).normalize('NFKC').toUpperCase().replace(/[⁄∕]/g, '/');
  const found = new Map<string, TyreSizeCandidate>();

  for (const [, width, aspect, rim, suffix = ''] of text.matchAll(SIDEWALL_MARKING)) {
    const widthValue = Number(width);
    const rimValue = Number(rim);
    const aspectValue = Number(aspect);
    if (widthValue < 100 || widthValue > 400 || rimValue < 10 || rimValue > 26) continue;
    if (aspect && (aspectValue < 20 || aspectValue > 100)) continue;

    const prefix = aspect ? `${width}/${aspect}` : width;
    const construction = `R${rim}${suffix}`;
    const search = `${prefix}/${construction}`;
    found.set(search, { label: `${prefix} ${construction}`, search });
  }

  return [...found.values()];
}
