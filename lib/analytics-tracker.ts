/**
 * Client-side analytics tracker for demand signals.
 * Integrates with existing cookie consent system.
 */

import { analyticsUrl } from '@/lib/analytics/private-urls';

const CONSENT_KEY = 'tyrerescue_consent_v2';
const SESSION_KEY = 'tr_visitor_sid';
const VISIT_KEY = 'tr_visit_count';

interface ConsentState {
  analytics?: boolean;
  marketing?: boolean;
  essential?: boolean;
}

function getConsent(): ConsentState {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(CONSENT_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as ConsentState;
  } catch {
    return {};
  }
}

function hasAnalyticsConsent(): boolean {
  const c = getConsent();
  return c.analytics === true;
}

let memorySessionId = '';

/**
 * This visit's id, shared with the visitor counter. Nothing goes into the browser's storage
 * until the visitor agrees to analytics (PECR): before that the id lives in memory for as long
 * as the page does, and the same id is carried into storage once they agree.
 */
export function visitorSessionId(): string {
  if (typeof window === 'undefined') return '';
  if (hasAnalyticsConsent()) {
    try {
      let sid = sessionStorage.getItem(SESSION_KEY);
      if (!sid) {
        sid = memorySessionId || crypto.randomUUID();
        sessionStorage.setItem(SESSION_KEY, sid);
      }
      memorySessionId = sid;
      return sid;
    } catch {
      /* storage blocked: fall through to memory */
    }
  }
  if (!memorySessionId) memorySessionId = crypto.randomUUID();
  return memorySessionId;
}

const getOrCreateSessionId = visitorSessionId;

// The visit count is analytics too, so it is read and kept only with analytics consent. The
// booking quote sends it as x-visit-count, but no server code reads that header and the
// returning-visitor surcharge is never applied (calculateDynamicSurchargeBreakdown has no
// caller), so prices do not depend on it.
function getVisitCount(): number {
  if (typeof window === 'undefined') return 1;
  if (!hasAnalyticsConsent()) return 1;
  try {
    const raw = localStorage.getItem(VISIT_KEY);
    return raw ? parseInt(raw, 10) : 1;
  } catch {
    return 1;
  }
}

function incrementVisitCount(): void {
  if (typeof window === 'undefined') return;
  if (!hasAnalyticsConsent()) return;
  try {
    const count = getVisitCount() + 1;
    localStorage.setItem(VISIT_KEY, String(count));
  } catch { /* ignore */ }
}

export function isReturningVisitor(): boolean {
  return getVisitCount() > 1;
}

export function getVisitorInfo(): {
  sessionId: string;
  visitCount: number;
  isReturning: boolean;
  hasConsent: boolean;
} {
  return {
    sessionId: getOrCreateSessionId(),
    visitCount: getVisitCount(),
    isReturning: isReturningVisitor(),
    hasConsent: hasAnalyticsConsent(),
  };
}

/**
 * Track a demand-relevant event.
 * Silently fails if no consent or if request fails.
 */
export async function trackEvent(
  eventType:
    | 'page_view'
    | 'call_click'
    | 'whatsapp_click'
    | 'booking_start'
    | 'booking_complete'
    | 'booking_paid'
    | 'quote_started'
    | 'callback_submit'
    | 'booking_step',
  metadata?: Record<string, string>
): Promise<void> {
  // Always fire — server decides what to store based on consent
  try {
    const body = {
      event: eventType,
      sessionId: getOrCreateSessionId(),
      path: typeof window !== 'undefined' ? analyticsUrl(window.location.pathname) : '',
      metadata: metadata ?? {},
      consent: hasAnalyticsConsent(),
    };

    if (typeof navigator !== 'undefined' && 'sendBeacon' in navigator) {
      navigator.sendBeacon('/api/analytics/event', JSON.stringify(body));
    } else {
      fetch('/api/analytics/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {});
    }
  } catch { /* silent fail */ }
}

/**
 * Call once on initial page load to increment visit count. Without analytics consent, values an
 * older version stored (or kept after consent was withdrawn) are removed.
 */
export function initTracker(): void {
  if (typeof window === 'undefined') return;
  if (!hasAnalyticsConsent()) {
    try {
      localStorage.removeItem(VISIT_KEY);
      sessionStorage.removeItem(SESSION_KEY);
    } catch { /* storage blocked */ }
    return;
  }
  incrementVisitCount();
}
