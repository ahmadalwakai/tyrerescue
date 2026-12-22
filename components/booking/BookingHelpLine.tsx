'use client';

import { useState, type CSSProperties } from 'react';
import { trackCallClick } from '@/lib/analytics/gtag';
import { BUSINESS_PHONE_DISPLAY, BUSINESS_PHONE_TEL } from '@/lib/config/business-contact';
import { colorTokens as c } from '@/lib/design-tokens';

export interface BookingHelpLineProps {
  /** The wizard step the line sits on. The call is tracked as booking_help:<step>. */
  step: string;
  /** Sentence shown before the call link. */
  lead?: string;
  /** 'boxed' sets the line in a bordered box on the card colour. */
  tone?: 'muted' | 'boxed';
}

const TAP_HEIGHT = '48px';

const lineStyle: CSSProperties = {
  margin: 0,
  fontSize: '14px',
  fontWeight: 400,
  lineHeight: 1.5,
  color: c.muted,
};

const boxedLineStyle: CSSProperties = {
  ...lineStyle,
  padding: '6px 14px',
  background: c.card,
  border: `1px solid ${c.border}`,
  borderRadius: '8px',
  color: c.text,
};

// On a narrow phone the link drops under the lead. This keeps the lead off the
// top edge of the box there, without making a one-line box any taller.
const boxedLeadStyle: CSSProperties = {
  display: 'inline-block',
  paddingTop: '8px',
};

const linkStyle: CSSProperties = {
  display: 'inline-block',
  minHeight: TAP_HEIGHT,
  lineHeight: TAP_HEIGHT,
  whiteSpace: 'nowrap',
  borderRadius: '4px',
  color: c.accent,
  fontWeight: 600,
  textDecoration: 'underline',
  textUnderlineOffset: '3px',
};

const focusRingStyle: CSSProperties = {
  outline: `2px solid ${c.accent}`,
  outlineOffset: '2px',
};

// Inline styles cannot express :focus-visible, so the ring is set from state.
function isKeyboardFocus(element: Element): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    // A browser without :focus-visible: a ring on every focus beats none.
    return true;
  }
}

/** Counts a tap on the call link. It never throws: tracking must not come between the customer and the call. */
export function trackBookingHelpCall(step: string): void {
  try {
    trackCallClick(`booking_help:${step}`);
  } catch {
    // Tracking only.
  }
}

/** One line in a booking step that lets a stuck customer phone instead. */
export function BookingHelpLine({
  step,
  lead = 'Stuck, or want to check something?',
  tone = 'muted',
}: BookingHelpLineProps) {
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const boxed = tone === 'boxed';

  return (
    <p style={boxed ? boxedLineStyle : lineStyle}>
      {lead ? (
        <>
          <span style={boxed ? boxedLeadStyle : undefined}>{lead}</span>{' '}
        </>
      ) : null}
      {/* No aria-label: Google's call tracking can swap the digits, and a label would go on announcing the old ones. */}
      <a
        href={`tel:${BUSINESS_PHONE_TEL}`}
        onClick={() => trackBookingHelpCall(step)}
        onFocus={(event) => setKeyboardFocus(isKeyboardFocus(event.currentTarget))}
        onBlur={() => setKeyboardFocus(false)}
        style={keyboardFocus ? { ...linkStyle, ...focusRingStyle } : linkStyle}
      >
        Call <span>{BUSINESS_PHONE_DISPLAY}</span>
      </a>
    </p>
  );
}
