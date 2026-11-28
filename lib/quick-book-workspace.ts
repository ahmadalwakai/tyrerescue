import { getProjectSource, TYRE_RESCUE_SOURCE_APP, type ProjectSource } from '@/lib/integrations/project-sources';

export class QuickBookWorkspaceError extends Error {
  constructor(message: string, public readonly code: string, public readonly status: number) {
    super(message);
    this.name = 'QuickBookWorkspaceError';
  }
}

/** Only authenticated admin routes read this header; it never grants access. */
export function resolveQuickBookWorkspace(request: Request, existingBreakdown?: unknown): ProjectSource {
  const requested = request.headers.get('x-workspace-source-app');
  const requestedSource = requested === null ? null : getProjectSource(requested);
  if (requested !== null && !requestedSource) {
    throw new QuickBookWorkspaceError('Choose an available workspace.', 'INVALID_WORKSPACE', 400);
  }
  if (existingBreakdown !== undefined) {
    const stored = readQuickBookWorkspace(existingBreakdown);
    if (requestedSource && requestedSource.app !== stored.app) {
      throw new QuickBookWorkspaceError('This draft belongs to another workspace. Open that workspace to continue.', 'WORKSPACE_CHANGED', 409);
    }
    return stored;
  }
  return requestedSource ?? getProjectSource(TYRE_RESCUE_SOURCE_APP)!;
}

/** Old drafts retain their original Tyre Rescue source; metadata cannot relabel them. */
export function readQuickBookWorkspace(breakdown: unknown): ProjectSource {
  const stored = breakdown && typeof breakdown === 'object' && !Array.isArray(breakdown)
    ? (breakdown as Record<string, unknown>).workspaceSourceApp : undefined;
  if (stored === undefined) return getProjectSource(TYRE_RESCUE_SOURCE_APP)!;
  const source = typeof stored === 'string' ? getProjectSource(stored) : null;
  if (!source) throw new QuickBookWorkspaceError('This draft has an unavailable workspace. Review it before continuing.', 'INVALID_SAVED_WORKSPACE', 409);
  return source;
}

export function withQuickBookWorkspace<T extends object>(breakdown: T, source: ProjectSource) {
  return { ...breakdown, workspaceSourceApp: source.app, workspaceSourceLabel: source.label };
}
