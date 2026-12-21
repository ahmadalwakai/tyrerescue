import { describe, expect, it } from 'vitest';

import * as route from '@/app/.well-known/apple-app-site-association/route';

describe('Apple App Site Association', () => {
  it('answers 200 with JSON', () => {
    const response = route.GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
  });

  it('associates exactly the Assisted Chat app, for passkeys only', async () => {
    const body = await route.GET().json();

    // "<App ID prefix>.<bundle id>", as signed into the shipped app
    // (ci/assisted-ios82-codemagic/verify-ipa.py checks the same identifier).
    expect(body).toEqual({
      webcredentials: { apps: ['BXK52CMHR2.uk.tyrerescue.assistedchat'] },
    });
  });

  it('is prerendered, so Apple never waits on a cold function', () => {
    expect(route.dynamic).toBe('force-static');
  });

  it('never redirects: Apple does not follow one', () => {
    expect(route.GET().headers.get('location')).toBeNull();
  });
});
