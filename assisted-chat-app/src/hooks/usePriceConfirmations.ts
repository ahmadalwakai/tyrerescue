import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { api, ApiError, getAdminToken, getApiBaseUrl } from '@/lib/api';
import { addAdminNotificationReceivedListener, playPriceConfirmSound } from '@/lib/notifications';
import {
  PRICE_CONFIRM_LATER_MS,
  confirmRefusalIsStale,
  formatPence,
  nextPriceConfirmation,
  priceConfirmationIdFrom,
  readPriceConfirmations,
  type PriceConfirmationItem,
} from '@/types/price-confirmations';

const POLL_MS = 15_000;

interface ConfirmResult { ok?: boolean; textSent?: boolean; pageOpen?: boolean }

/**
 * Customers' prices waiting for staff. Asks the server every 15 seconds while
 * the app is open, at once when the app comes back or any alert arrives, and
 * opens the pop-up for the oldest one with the price sound (once per price: a
 * price alert that arrived with the app open has already played it).
 */
export function usePriceConfirmations() {
  const token = getAdminToken();
  const baseUrl = getApiBaseUrl();
  const scope = useMemo(() => ({ token, baseUrl }), [token, baseUrl]);
  const activeScope = useRef(scope);
  const [items, setItems] = useState<PriceConfirmationItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const laterUntil = useRef(new Map<string, number>());
  /** Prices whose sound has played, by quote and worked-out time. */
  const announced = useRef(new Set<string>());
  const busyRef = useRef(false);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const [clock, setClock] = useState(() => Date.now());

  const valid = useCallback(() => mounted.current && activeScope.current === scope && Boolean(scope.token)
    && getAdminToken() === scope.token, [scope]);

  const refresh = useCallback(async (): Promise<PriceConfirmationItem[] | null> => {
    if (!valid()) return null;
    const request = ++sequence.current;
    try {
      const payload = await api.get<unknown>('/api/mobile/admin/price-confirmations');
      if (!valid() || request !== sequence.current) return null;
      const next = readPriceConfirmations(payload);
      setItems(next);
      setClock(Date.now());
      return next;
    } catch (cause) {
      if (valid() && request === sequence.current && cause instanceof ApiError && [401, 403].includes(cause.status)) setItems([]);
      return null;
    }
  }, [valid]);

  useEffect(() => {
    activeScope.current = scope;
    mounted.current = true;
    laterUntil.current.clear();
    setItems([]); setVisible(false); setSelectedId(null); setError(null); setNotice(null);
    const poll = () => { if (AppState.currentState === 'active' && !busyRef.current) void refresh(); };
    poll();
    const timer = setInterval(poll, POLL_MS);
    const appState = AppState.addEventListener('change', (value) => { if (value === 'active') poll(); });
    const push = addAdminNotificationReceivedListener((data) => {
      const id = priceConfirmationIdFrom(data);
      // The alert played the sound itself; the pop-up does not play it again.
      if (id) announced.current.add(`${id}:alert`);
      poll();
    });
    return () => {
      mounted.current = false;
      clearInterval(timer); appState.remove(); push?.remove();
    };
  }, [scope, refresh]);

  const selected = useMemo(
    () => items.find((item) => item.quickBookingId === selectedId) ?? null,
    [items, selectedId],
  );

  // A price waiting and no pop-up open: open the oldest, with its sound once.
  useEffect(() => {
    if (visible || busy || !scope.token) return;
    const next = nextPriceConfirmation(items, laterUntil.current, clock);
    if (!next) return;
    setSelectedId(next.quickBookingId);
    setError(null);
    setNotice(null);
    setVisible(true);
    const key = `${next.quickBookingId}:${next.proposedAt}`;
    const alerted = announced.current.has(`${next.quickBookingId}:alert`);
    announced.current.delete(`${next.quickBookingId}:alert`);
    if (!announced.current.has(key)) {
      announced.current.add(key);
      if (!alerted) void playPriceConfirmSound(next.quickBookingId, next.proposedAt);
    }
  }, [items, visible, busy, scope.token, clock]);

  // The open price was confirmed elsewhere (another phone): show the next one.
  useEffect(() => {
    if (!visible || busy || !selectedId || selected || notice) return;
    setVisible(false);
    setSelectedId(null);
  }, [visible, busy, selectedId, selected, notice]);

  const open = useCallback(async (quickBookingId?: string) => {
    if (quickBookingId) {
      laterUntil.current.delete(quickBookingId);
      announced.current.add(`${quickBookingId}:alert`);
    }
    const fresh = await refresh();
    if (!valid() || !fresh) return;
    const item = quickBookingId ? fresh.find((entry) => entry.quickBookingId === quickBookingId) : fresh[0];
    if (item) {
      setSelectedId(item.quickBookingId);
      setError(null);
      setNotice(null);
      setVisible(true);
    }
  }, [refresh, valid]);

  /** "Later": out of the way for two minutes; it comes back if still waiting. */
  const later = useCallback(() => {
    if (busyRef.current) return;
    if (selectedId) laterUntil.current.set(selectedId, Date.now() + PRICE_CONFIRM_LATER_MS);
    setVisible(false);
    setSelectedId(null);
    setError(null);
    setNotice(null);
  }, [selectedId]);

  /** After "Done": closes the pop-up, and the next price opens if there is one. */
  const dismissNotice = useCallback(() => {
    setNotice(null);
    setVisible(false);
    setSelectedId(null);
    setClock(Date.now());
  }, []);

  const confirm = useCallback(async (totalPence: number) => {
    if (busyRef.current || !selected || !valid()) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const item = selected;
    try {
      const result = await api.post<ConfirmResult>(
        `/api/mobile/admin/price-confirmations/${item.quickBookingId}`,
        { totalPence, proposedAt: item.proposedAt },
      );
      if (!valid()) return;
      setItems((current) => current.filter((entry) => entry.quickBookingId !== item.quickBookingId));
      setNotice(result?.pageOpen
        ? `${formatPence(totalPence)} is on ${item.customerName}'s screen now.`
        : result?.textSent
          ? `${formatPence(totalPence)} sent to ${item.customerName} by text.`
          : `${formatPence(totalPence)} confirmed. ${item.customerName} sees it when they open the link.`);
    } catch (cause) {
      if (!valid()) return;
      const code = cause instanceof ApiError ? (cause.details as { code?: unknown } | undefined)?.code : undefined;
      setError(cause instanceof Error ? cause.message : 'Could not confirm the price. Try again.');
      if (confirmRefusalIsStale(code)) void refresh();
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [selected, valid, refresh]);

  /** "Don't send, we'll call": the price is put aside and the customer's page says we will call. */
  const decline = useCallback(async () => {
    if (busyRef.current || !selected || !valid()) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const item = selected;
    try {
      await api.post(`/api/mobile/admin/price-confirmations/${item.quickBookingId}/decline`, { proposedAt: item.proposedAt });
      if (!valid()) return;
      setItems((current) => current.filter((entry) => entry.quickBookingId !== item.quickBookingId));
      setNotice(`No price sent. ${item.customerName}'s page says we will call: call them now.`);
    } catch (cause) {
      if (!valid()) return;
      const code = cause instanceof ApiError ? (cause.details as { code?: unknown } | undefined)?.code : undefined;
      setError(cause instanceof Error ? cause.message : 'Could not put the price aside. Try again.');
      if (confirmRefusalIsStale(code)) void refresh();
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [selected, valid, refresh]);

  return { items, selected, visible, busy, error, notice, open, later, confirm, decline, dismissNotice, refresh };
}
