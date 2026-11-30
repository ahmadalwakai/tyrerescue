'use client';

import { useEffect } from 'react';
import { useSearchParams, usePathname } from 'next/navigation';
import { hasMarketingConsent } from '@/lib/analytics/consent';

const UTM_STORAGE_KEY = 'tr_utm';
/** Matches Google Ads' default 90-day click-through conversion window. */
export const UTM_PERSIST_DAYS = 90;
const UTM_PERSIST_MS = UTM_PERSIST_DAYS * 24 * 60 * 60 * 1000;

const UTM_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'gbraid',
  'wbraid',
] as const;

type StoredUtm = Record<string, string>;

function signature(data: StoredUtm): string {
  return UTM_PARAMS.map((p) => data[p] ?? '').join('|');
}

function readStorage(storage: Storage): StoredUtm | null {
  try {
    const raw = storage.getItem(UTM_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredUtm;
    const capturedAt = Date.parse(parsed.captured_at ?? '');
    if (!Number.isFinite(capturedAt) || Date.now() - capturedAt > UTM_PERSIST_MS) {
      storage.removeItem(UTM_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Captures campaign parameters on landing (last non-direct touch).
 *
 * With marketing consent the touch is kept for 90 days in localStorage, so a
 * paid visitor who books later in a new tab is still attributed. Without it,
 * the touch lives only in this tab's sessionStorage, as before.
 */
export function useUtmCapture() {
  const searchParams = useSearchParams();
  const pathname = usePathname();

  useEffect(() => {
    const hasUtm = UTM_PARAMS.some((p) => searchParams.get(p));
    if (!hasUtm) return;

    const data: StoredUtm = {};
    UTM_PARAMS.forEach((p) => {
      const val = searchParams.get(p);
      if (val) data[p] = val;
    });

    // The same click seen again (e.g. Google's url_passthrough on internal
    // links) must not move the landing page.
    const existing = getStoredUtm();
    if (existing && signature(existing) === signature(data)) return;

    data.landing_page = pathname;
    data.referrer = document.referrer || '';
    data.captured_at = new Date().toISOString();

    try {
      const serialized = JSON.stringify(data);
      sessionStorage.setItem(UTM_STORAGE_KEY, serialized);
      if (hasMarketingConsent()) localStorage.setItem(UTM_STORAGE_KEY, serialized);
    } catch {
      // Storage unavailable — attribution is best effort.
    }
  }, [searchParams, pathname]);
}

/** The current tab's touch first, then a consented touch from an earlier visit. */
export function getStoredUtm(): StoredUtm | null {
  if (typeof window === 'undefined') return null;
  try {
    return readStorage(sessionStorage) ?? readStorage(localStorage);
  } catch {
    return null;
  }
}

/** Consent Mode ad_user_data choice to save with a booking. */
export function getAdUserDataConsent(): 'granted' | 'denied' {
  return hasMarketingConsent() ? 'granted' : 'denied';
}
