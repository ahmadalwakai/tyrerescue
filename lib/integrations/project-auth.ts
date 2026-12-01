import { TYRE_RESCUE_SOURCE_APP, getProjectSource, type ProjectSource } from './project-sources';

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

function getSecretForSource(source: ProjectSource): string {
  return (
    process.env[source.secretEnv] ??
    process.env.PROJECT_INTEGRATIONS_SECRET ??
    ''
  ).trim();
}

export function isAuthorizedProjectIntegrationRequest(request: Request, source: ProjectSource): boolean {
  const secret = getSecretForSource(source);
  if (!secret) return false;

  const provided = (request.headers.get('x-integration-key') ?? '').trim();
  if (!provided) return false;

  return constantTimeEqual(provided, secret);
}

/**
 * The integrated project a server-to-server request is authenticated as: the `x-source-app`
 * header names the project and `x-integration-key` proves it. Returns null for anonymous
 * (browser) traffic, an unknown project, or a wrong key.
 */
export function getAuthorizedProjectCaller(request: Request): ProjectSource | null {
  const source = getProjectSource(request.headers.get('x-source-app'));
  if (!source || source.app === TYRE_RESCUE_SOURCE_APP) return null;
  return isAuthorizedProjectIntegrationRequest(request, source) ? source : null;
}
