import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { api, getApiContextRevision } from '@/lib/api';

/** A new payment shows within a minute. The server starts from the day's payment rows. */
const POLL_INTERVAL_MS = 45_000;

export interface TodayPaymentsSnapshot {
  collectedPence?: unknown;
  date?: unknown;
}

/**
 * The day's figure in pence, or null for an answer that is not a sum of money.
 * Owner's rule (16 Dec 2026): the payments that arrived that day. Refunds paid
 * out (often for an earlier day's job) are not taken off it.
 */
export function todayPaymentsPence(snapshot: TodayPaymentsSnapshot | null | undefined): number | null {
  const pence = Number(snapshot?.collectedPence);
  return Number.isFinite(pence) && pence >= 0 ? Math.round(pence) : null;
}

export function todayPaymentsPath(sourceApp: string | null): string {
  return sourceApp
    ? `/api/mobile/admin/payments/today?sourceApp=${encodeURIComponent(sourceApp)}`
    : '/api/mobile/admin/payments/today';
}

/**
 * Money received today (London day) for the workspace the
 * Bookings button opens: all of them, or one. Null until the first answer
 * for this account and workspace; a failed refresh keeps the last figure.
 */
export function useTodayPayments(enabled: boolean, sourceApp: string | null): number | null {
  const contextRevision = getApiContextRevision();
  const key = `${contextRevision}:${sourceApp ?? 'all'}`;
  const [snapshot, setSnapshot] = useState<{ key: string; pence: number } | null>(null);
  const inFlightRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (getApiContextRevision() !== contextRevision) return;
    inFlightRef.current?.abort();
    const controller = new AbortController();
    inFlightRef.current = controller;
    try {
      const response = await api.get<TodayPaymentsSnapshot>(todayPaymentsPath(sourceApp), { signal: controller.signal });
      if (controller.signal.aborted || getApiContextRevision() !== contextRevision) return;
      const pence = todayPaymentsPence(response);
      if (pence !== null) setSnapshot({ key, pence });
    } catch {
      // Offline or a server hiccup: the next refresh tries again.
    } finally {
      if (inFlightRef.current === controller) inFlightRef.current = null;
    }
  }, [contextRevision, key, sourceApp]);

  useEffect(() => {
    if (!enabled) return undefined;
    const first = setTimeout(() => { void refresh(); }, 0);
    const timer = setInterval(() => {
      if (Platform.OS === 'web' || AppState.currentState === 'active') void refresh();
    }, POLL_INTERVAL_MS);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      subscription.remove();
      inFlightRef.current?.abort();
    };
  }, [enabled, refresh]);

  return enabled && snapshot?.key === key ? snapshot.pence : null;
}
