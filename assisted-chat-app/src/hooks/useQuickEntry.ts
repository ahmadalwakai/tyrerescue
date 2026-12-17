import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard } from 'react-native';
import type { AssistedChatDraft, PriceDraftOptions, PriceDraftResult } from '@/types/assisted-chat';
import {
  runQuickEntry,
  type QuickEntryOutcome,
  type QuickEntryRunOptions,
  type QuickEntryStep,
} from '@/lib/quick-entry-run';
import {
  quickEntryLocationKey,
  rememberQuickEntryExactPicks,
  withSearchTimeout,
  type QuickEntryChosenLocation,
  type QuickEntryExactPicks,
} from '@/lib/quick-entry-location';
import { normalizeQuickEntryText, parseQuickEntry, type QuickEntryParse } from '@/lib/quick-entry-parser';
import { searchMapboxAddress, type MapboxFeature } from '@/lib/mapbox';
import { normalizePhoneForWhatsApp } from '@/lib/money';
import { api } from '@/lib/api';
import { parseBookingSlots } from '@/hooks/useBookingSlots';
import { useLatestRef } from './useLatestRef';

/**
 * What the Quick entry card may do to the screen. Deliberately no save,
 * confirm, send, location-link, dispatch or payment capability.
 */
export interface QuickEntryBindings {
  getDraft(): AssistedChatDraft;
  getBusyReason(): string | null;
  getScope(): string;
  applyPatch(patch: Partial<AssistedChatDraft>): void;
  priceDraft(draft: AssistedChatDraft, options?: PriceDraftOptions): Promise<PriceDraftResult>;
}

const SEARCH = withSearchTimeout(searchMapboxAddress, 10_000);
const LIVE_PARSE_DELAY_MS = 250;

/** Read-only GET: the same availability endpoint as useBookingSlots. */
async function loadSlots(date: string) {
  return parseBookingSlots(
    await api.get<unknown>(`/api/availability/slots?date=${encodeURIComponent(date)}`, { timeoutMs: 12_000 }),
    date,
  );
}

/** Local, synchronous preview so the card can show what it read while the lookup runs. */
function previewParse(input: string): QuickEntryParse | null {
  try {
    return parseQuickEntry(input, new Date());
  } catch {
    return null;
  }
}

function lastDigits(phone: string): string {
  return phone.replace(/\D/g, '').slice(-4);
}

/**
 * Quick entry state. Called inside QuickEntryComposer, which is keyed by the
 * call-assist scope, so an account, project or draft switch remounts it and
 * any in-flight run stops writing.
 */
export function useQuickEntry(bindings: QuickEntryBindings, initialText = '') {
  const [text, setText] = useState(initialText);
  const [submittedText, setSubmittedText] = useState('');
  const [step, setStep] = useState<QuickEntryStep | null>(null);
  const [outcome, setOutcome] = useState<QuickEntryOutcome | null>(null);
  const [preview, setPreview] = useState<QuickEntryParse | null>(null);
  const [replacedPhone, setReplacedPhone] = useState<string | null>(null);
  // Optional exact addresses from the last postcode-centre price, kept for
  // later runs that keep that location (see selectQuickEntryExactPicks).
  const [exactPicks, setExactPicks] = useState<QuickEntryExactPicks | null>(null);
  // Live checklist: the typed text re-read locally (no network) 250 ms after
  // the last keystroke, so the admin can type the details in any order.
  const [live, setLive] = useState<{ text: string; parse: QuickEntryParse | null } | null>(null);
  const bindingsRef = useLatestRef(bindings);
  const seqRef = useRef(0);
  const mountedRef = useRef(false);
  const lastPricedRef = useRef<QuickEntryRunOptions['previous']>(null);
  // The address the admin picked, re-used by 'Size is correct' and Retry for
  // the same text, and kept on any later run whose location text is unchanged,
  // so a confirmed pick is never searched again or downgraded.
  const lastChosenRef = useRef<{ text: string; key: string | null; chosen: QuickEntryChosenLocation } | null>(null);

  useEffect(() => {
    const seq = seqRef;
    const mounted = mountedRef;
    mounted.current = true;
    return () => {
      mounted.current = false;
      seq.current += 1;
    };
  }, []);

  useEffect(() => {
    const input = text;
    const handle = setTimeout(() => {
      setLive(input.trim() ? { text: input, parse: previewParse(input) } : null);
    }, LIVE_PARSE_DELAY_MS);
    return () => clearTimeout(handle);
  }, [text]);

  const execute = useCallback(async (input: string, opts: Omit<QuickEntryRunOptions, 'previous' | 'lastPick'>) => {
    const mySeq = ++seqRef.current;
    const startScope = bindingsRef.current.getScope();
    const isCurrent = () =>
      mountedRef.current && seqRef.current === mySeq && bindingsRef.current.getScope() === startScope;
    const phoneBefore = bindingsRef.current.getDraft().customer?.phone?.trim() ?? '';

    setSubmittedText(input);
    setOutcome(null);
    setReplacedPhone(null);
    setPreview(previewParse(input));
    setStep('reading');

    const result = await runQuickEntry(
      input,
      {
        ...opts,
        previous: lastPricedRef.current,
        lastPick: lastChosenRef.current?.key ? { key: lastChosenRef.current.key, chosen: lastChosenRef.current.chosen } : null,
      },
      {
        getDraft: () => bindingsRef.current.getDraft(),
        isCurrent,
        getBusyReason: () => bindingsRef.current.getBusyReason(),
        search: SEARCH,
        loadSlots,
        applyPatch: (patch) => bindingsRef.current.applyPatch(patch),
        priceDraft: (draft, options) => bindingsRef.current.priceDraft(draft, options),
        onStep: (next) => {
          if (isCurrent()) setStep(next);
        },
        now: () => new Date(),
      },
    );

    if (!mountedRef.current || seqRef.current !== mySeq) return;
    if (result.status === 'priced') {
      lastPricedRef.current = { text: normalizeQuickEntryText(input), fingerprint: result.fingerprint, quote: result.quote };
    }
    const typedPhone = 'parse' in result ? result.parse.phone : null;
    setReplacedPhone(
      typedPhone && phoneBefore && normalizePhoneForWhatsApp(typedPhone) !== normalizePhoneForWhatsApp(phoneBefore)
        ? lastDigits(phoneBefore)
        : null,
    );
    setExactPicks((previous) => rememberQuickEntryExactPicks(previous, 'parse' in result ? result : null));
    setOutcome(result);
    setStep(null);
  }, [bindingsRef]);

  const running = step !== null;

  const run = useCallback(() => {
    const input = text.trim();
    if (input.length < 3 || running) return;
    Keyboard.dismiss();
    void execute(input, {});
  }, [execute, running, text]);

  const choose = useCallback((feature: MapboxFeature, approximate: boolean) => {
    const chosen = { feature, approximate };
    const parsed = previewParse(submittedText);
    lastChosenRef.current = { text: submittedText, key: parsed ? quickEntryLocationKey(parsed) : null, chosen };
    void execute(submittedText, { chosen });
  }, [execute, submittedText]);

  const rerun = useCallback((confirmSize: boolean) => {
    const last = lastChosenRef.current;
    const chosen = last && last.text === submittedText ? last.chosen : null;
    void execute(submittedText, chosen ? { chosen, confirmSize } : { confirmSize });
  }, [execute, submittedText]);

  const confirmSize = useCallback(() => rerun(true), [rerun]);
  const retry = useCallback(() => rerun(false), [rerun]);
  const dismiss = useCallback(() => setOutcome(null), []);

  return {
    text,
    setText,
    step,
    running,
    outcome,
    preview,
    /** Hidden as soon as the input is empty, without waiting for the delay. */
    liveParse: text.trim() ? live?.parse ?? null : null,
    replacedPhone,
    exactPicks,
    submittedText,
    run,
    choose,
    confirmSize,
    retry,
    dismiss,
  };
}
