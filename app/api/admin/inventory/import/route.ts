import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';

/**
 * POST /api/admin/inventory/import, switched off.
 *
 * The Excel file it read has sizes and quantities only. It set that quantity
 * on every brand of the size (so 4 tyres showed as 4 of each brand), zeroed
 * every tyre not in the file, and never touched the city counts the stock app
 * uses. Stock files are imported from the Stock screen in Assisted Chat
 * (/api/mobile/admin/stock), which matches size, season and brand and leaves
 * tyres not in the file alone.
 */
export async function POST() {
  const session = await auth();
  if (!session || session.user.role !== 'admin') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json(
    { error: 'This import is switched off. Import stock files from the Stock screen in the Assisted Chat app.' },
    { status: 410 },
  );
}
