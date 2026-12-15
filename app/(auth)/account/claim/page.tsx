import type { Metadata } from 'next';
import { auth } from '@/lib/auth';
import { verifyBookingClaimToken } from '@/lib/account/booking-claim';
import { resolveClaimView, type ClaimView } from '@/lib/account/booking-claim-store';
import ClaimAccountClient from './ClaimAccountClient';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Your account | Tyre Rescue',
  robots: { index: false, follow: false },
};

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Where the "create account" email lands. The token is checked here, on the
 * server; the page then offers the one next step that fits: set a password,
 * sign in, add the booking, or explain why not.
 */
export default async function ClaimAccountPage({ searchParams }: PageProps) {
  const query = await searchParams;
  const raw = Array.isArray(query.token) ? query.token[0] : query.token;
  const token = raw?.trim() ?? '';

  let view: ClaimView | { kind: 'error' };
  try {
    const claim = await verifyBookingClaimToken(token);
    const session = claim ? await auth().catch(() => null) : null;
    const user = session?.user;
    view = await resolveClaimView(claim, user?.id ? { id: user.id, email: user.email ?? '', role: user.role } : null);
  } catch (error) {
    console.error('[account:claim] page error:', error);
    view = { kind: 'error' };
  }

  return <ClaimAccountClient token={view.kind === 'invalid' ? '' : token} view={view} />;
}
