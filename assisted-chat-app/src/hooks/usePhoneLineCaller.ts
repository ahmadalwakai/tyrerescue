import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { TrPhone, type PhoneCallEvent } from '../../modules/tr-phone';
import { api } from '@/lib/api';
import type { IncomingPhoneCall } from '@/lib/incoming-phone-call';
import { callerFromCallEvent, callerFromRecentCalls } from '@/lib/phone-line-caller';
import { normalizeLineCalls } from '@/lib/phone-line-presentation';
import { useLatestRef } from './useLatestRef';

const CALLS_PATH = '/api/mobile/admin/phone/line/calls';
const MAX_REMEMBERED_CALLS = 64;

interface PhoneLineCallerOptions {
  enabled: boolean;
  onCall: (call: IncomingPhoneCall) => void;
}

/**
 * The phone line on the home screen. Returns the call on this iPhone now
 * (ringing, connecting or connected), and hands each customer who calls the
 * line to onCall once: the moment the iPhone rings with the app open, or when
 * the app is opened during the call or within a few minutes after it.
 */
export function usePhoneLineCaller({ enabled, onCall }: PhoneLineCallerOptions): PhoneCallEvent | null {
  const [live, setLive] = useState<PhoneCallEvent | null>(null);
  const onCallRef = useLatestRef(onCall);
  const handled = useRef<string[]>([]);

  useEffect(() => {
    const phone = TrPhone;
    if (!enabled || !phone) return undefined;
    let alive = true;
    const offer = (call: IncomingPhoneCall | null) => {
      if (!alive || !call || handled.current.includes(call.callId)) return;
      handled.current = [...handled.current.slice(-(MAX_REMEMBERED_CALLS - 1)), call.callId];
      onCallRef.current(call);
    };
    const catchUp = async () => {
      if (AppState.currentState !== 'active') return;
      const current = await phone.currentCall().catch(() => null);
      if (!alive) return;
      setLive(current && current.state !== 'ended' ? current : null);
      const caller = callerFromCallEvent(current, new Date());
      if (caller) {
        offer(caller);
        return;
      }
      if (!api.hasAdminToken) return;
      try {
        const recent = normalizeLineCalls(await api.get<unknown>(CALLS_PATH, { timeoutMs: 8_000 }));
        offer(callerFromRecentCalls(recent.calls, new Date()));
      } catch {
        // The line is off on the website, or the iPhone is offline: nothing to fill.
      }
    };
    const callState = phone.addListener('onCallState', (event) => {
      if (!alive) return;
      setLive(event.state === 'ended' ? null : event);
      offer(callerFromCallEvent(event, new Date()));
    });
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void catchUp();
    });
    void catchUp();
    return () => {
      alive = false;
      callState.remove();
      appState.remove();
    };
  }, [enabled, onCallRef]);

  // Off (signed out, another workspace): no call shows, even one seen before.
  return enabled && TrPhone ? live : null;
}
