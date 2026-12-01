import { NextResponse } from 'next/server';
import { getProjectSourceForRequest } from '../../../_auth';
import { loadProjectJobProgress } from '@/lib/integrations/project-job-progress';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ ref: string }>;
}

/** Progress and tracking facts for one booking of the calling project (integration key required). */
export async function GET(request: Request, { params }: Props) {
  const source = getProjectSourceForRequest(request);
  if (source instanceof NextResponse) return source;

  const { ref } = await params;
  const progress = await loadProjectJobProgress(source, ref);
  if (!progress) {
    return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  }

  return NextResponse.json(progress, { headers: { 'Cache-Control': 'private, no-store' } });
}
