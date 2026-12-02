import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { api, getAdminToken, getApiContextRevision } from '@/lib/api';
import { getAdminSessionRevision } from '@/hooks/useAdminSession';
import { useLatestRef } from '@/hooks/useLatestRef';

export interface BookingOperationsFeed {
  bookingId: string;
  refNumber: string;
  status: string;
  canManage: boolean;
  currentUserId: string;
  defaultResponseMinutes: number;
  operation: {
    ownerUserId: string | null;
    ownerName: string | null;
    claimedAt: string | null;
    responseDueAt: string | null;
    escalatedAt: string | null;
    version: number;
  };
  admins: Array<{ id: string; name: string }>;
}

export type BookingOperationAction = 'claim' | 'transfer' | 'release' | 'deadline';

export function useBookingOperations(refNumber: string, enabled = true) {
  const token = getAdminToken();
  const apiRevision = getApiContextRevision();
  const sessionRevision = getAdminSessionRevision();
  const scope = useMemo(() => ({ refNumber, token, apiRevision, sessionRevision }), [refNumber, token, apiRevision, sessionRevision]);
  const currentScope = useLatestRef(scope);
  const enabledRef = useLatestRef(enabled);
  const mounted = useRef(false);
  const requestBusy = useRef(false);
  const controllers = useRef(new Set<AbortController>());
  const [result, setResult] = useState<{ scope: typeof scope; feed: BookingOperationsFeed } | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = useCallback(() => mounted.current && enabledRef.current && currentScope.current === scope
    && Boolean(scope.token) && getAdminToken() === scope.token
    && getApiContextRevision() === scope.apiRevision && getAdminSessionRevision() === scope.sessionRevision, [currentScope, enabledRef, scope]);
  const path = `/api/mobile/admin/booking-operations/${encodeURIComponent(refNumber)}`;

  const refresh = useCallback(async () => {
    if (!valid() || requestBusy.current) return;
    requestBusy.current = true; setLoading(true);
    const controller = new AbortController(); controllers.current.add(controller);
    try {
      const feed = await api.get<BookingOperationsFeed>(path, { signal: controller.signal });
      if (valid() && !controller.signal.aborted) { setResult({ scope, feed }); setError(null); }
    } catch (cause) {
      if (valid() && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load booking responsibility.');
    } finally {
      controllers.current.delete(controller);
      if (valid() && !controller.signal.aborted) { requestBusy.current = false; setLoading(false); }
    }
  }, [path, scope, valid]);

  useEffect(() => {
    mounted.current = true; requestBusy.current = false; setResult(null); setLoading(false); setBusy(false); setError(null);
    if (enabled) void refresh();
    const activeControllers = controllers.current;
    const subscription = AppState.addEventListener('change', (state) => { if (state === 'active') void refresh(); });
    const timer = enabled ? setInterval(() => { if (AppState.currentState === 'active') void refresh(); }, 15_000) : undefined;
    return () => {
      mounted.current = false;
      if (timer) clearInterval(timer);
      subscription.remove();
      activeControllers.forEach((controller) => controller.abort()); activeControllers.clear();
    };
  }, [enabled, refresh, scope]);

  const feed = result?.scope === scope ? result.feed : null;
  const update = useCallback(async (action: BookingOperationAction, extra?: { ownerUserId?: string; responseMinutes?: number }) => {
    if (!valid() || requestBusy.current || !feed?.canManage) return;
    requestBusy.current = true; setBusy(true); setError(null);
    const controller = new AbortController(); controllers.current.add(controller);
    try {
      const next = await api.post<BookingOperationsFeed>(path, { action, version: feed.operation.version, ...extra }, { signal: controller.signal });
      if (valid() && !controller.signal.aborted) setResult({ scope, feed: next });
    } catch (cause) {
      if (valid() && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not update responsibility. Refresh and retry.');
    } finally {
      controllers.current.delete(controller);
      if (valid() && !controller.signal.aborted) { requestBusy.current = false; setBusy(false); }
    }
  }, [feed, path, scope, valid]);

  return { feed, loading, busy, error, refresh, update };
}
