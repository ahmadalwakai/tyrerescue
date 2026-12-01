// Verbatim from build 61 assisted-chat-app/src/lib/returning-customer.ts (helper only).
/** Mirrors the server: a UK number normalised to 44XXXXXXXXX(X), or null. */
export function normalizeUkPhone(input: string): string | null {
  const cleaned = input.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!/^\+?[\d\s().-]+$/.test(cleaned)) return null;
  let digits = cleaned.replace(/\(0\)/g, '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = `44${digits.slice(1)}`;
  return /^44[1-9]\d{8,9}$/.test(digits) ? digits : null;
}
