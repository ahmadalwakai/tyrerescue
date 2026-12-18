import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import type { PhoneCallEvent } from '../../modules/tr-phone';
import { api } from '@/lib/api';
import { formatLineNumber, normalizeLineCalls, normalizeLineStatus } from '@/lib/phone-line-presentation';
import { PHONE_LINE_DISPLAY_NUMBER, summarizeLineCalls, type PhoneLineSummary } from '@/lib/phone-wheel';

const REFRESH_MS = 60_000;

/**
 * Today's calls on our line, for the wheel on the home screen: whether this
 * iPhone rings, and how many called and were missed. Refreshed every minute
 * while the app is open, and as soon as a call on this iPhone ends.
 */
export function usePhoneLineSummary({ enabled, live }: { enabled: boolean; live: PhoneCallEvent | null }) {
  const [summary, setSummary] = useState<PhoneLineSummary | null>(null);
  const [lineNumber, setLineNumber] = useState(PHONE_LINE_DISPLAY_NUMBER);
  const [reload, setReload] = useState(0);
  const onCall = Boolean(live);
  const [wasOnCall, setWasOnCall] = useState(onCall);
  if (wasOnCall !== onCall) {
    setWasOnCall(onCall);
    // A call just ended: it is in today's list now.
    if (wasOnCall) setReload((value) => value + 1);
  }

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    const load = async () => {
      if (AppState.currentState !== 'active') return;
      try {
        const [rawStatus, rawCalls] = await Promise.all([
          api.get<unknown>('/api/mobile/admin/phone/line/status', { timeoutMs: 8_000 }),
          api.get<unknown>('/api/mobile/admin/phone/line/calls', { timeoutMs: 8_000 }),
        ]);
        if (!alive) return;
        const status = normalizeLineStatus(rawStatus);
        if (status) setLineNumber(formatLineNumber(status.number));
        setSummary({
          ready: status ? status.iphoneRingingReady && status.myRingingDevices > 0 : null,
          ...summarizeLineCalls(normalizeLineCalls(rawCalls).calls, new Date()),
        });
      } catch {
        // Offline, or the line is off on the website: the wheel says it is checking.
      }
    };
    void load();
    const timer = setInterval(() => { void load(); }, REFRESH_MS);
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void load();
    });
    return () => {
      alive = false;
      clearInterval(timer);
      appState.remove();
    };
  }, [enabled, reload]);

  return { summary: enabled ? summary : null, lineNumber };
}
