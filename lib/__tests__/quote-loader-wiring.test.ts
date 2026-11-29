import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const read = (p: string) => readFileSync(resolve(__dirname, '../../', p), 'utf8');

describe('quote loader is tied to the real quote request', () => {
  const wizard = read('components/booking/BookingWizard.tsx');
  const pricing = read('components/booking/StepPricing.tsx');
  const loader = read('components/booking/QuoteLoadingScreen.tsx');

  it('mounts the pricing step while the loader is shown, so the request starts at once', () => {
    const block = wizard.slice(wizard.indexOf("if (nextStep === 'pricing')"));
    expect(block).toMatch(/startQuoteLoader\(\);\s*}\s*goToStep\(nextStep\);/);
    // The loader must not swallow navigation and wait for its own timer.
    expect(wizard).not.toMatch(/setShowQuoteLoader\(true\);\s*return;/);
  });

  it('closes the loader when the quote settles, with the 8s cap only as a fallback', () => {
    expect(wizard).toContain('useQuoteLoader(');
    expect(wizard).toContain('onQuoteSettled={quoteLoader.apiDone}');
    expect(wizard).toContain('onComplete={quoteLoader.handleComplete}');
    expect(pricing).toMatch(/finally\s*{[^}]*onQuoteSettledRef\.current\?\.\(\);/);
    expect(loader).toMatch(/Math\.max\(0, 1400 - elapsed\)/);
    expect(loader).toMatch(/}, 8000\);/);
  });
});
