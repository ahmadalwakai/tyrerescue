/**
 * Automated signups fill the name with one unbroken run of random letters in
 * mixed case (shaped like "qLmXbTrVwaZk"). Checked against the production
 * accounts on 2026-12-04: about 94% of customer accounts had this shape and none
 * of them had ever made a booking.
 *
 * A person who trips it only has to put a space between their names, which the
 * message tells them.
 */
export function looksMachineMadeName(name: string): boolean {
  const word = name.trim();
  if (!/^[A-Za-z]{10,}$/.test(word)) return false;
  return (word.match(/[a-z][A-Z]/g)?.length ?? 0) >= 3;
}

export const MACHINE_NAME_MESSAGE =
  'Please enter your full name, with a space between your first and last name.';
