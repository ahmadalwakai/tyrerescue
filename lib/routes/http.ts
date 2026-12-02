import { NextResponse } from 'next/server';
import { RouteError } from './day-routes';

/** Turns a thrown RouteError into its JSON response; anything else is a 500 with no detail. */
export function routeErrorResponse(error: unknown, fallback: string): NextResponse {
  if (error instanceof RouteError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error('[routes]', fallback, error instanceof Error ? error.message : error);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
