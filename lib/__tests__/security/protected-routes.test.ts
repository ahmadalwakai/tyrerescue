import { readdirSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { getProtectedRouteRoot } from '../../security/protected-routes';

const APP_DIR = path.resolve(__dirname, '../../../app');

function routeDirs(group: string): string[] {
  return readdirSync(path.join(APP_DIR, group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('['))
    .map((entry) => `/${entry.name}`);
}

describe('getProtectedRouteRoot', () => {
  it('protects the signed-in areas and everything under them', () => {
    expect(getProtectedRouteRoot('/admin')).toBe('/admin');
    expect(getProtectedRouteRoot('/admin/bookings/TR-1')).toBe('/admin');
    expect(getProtectedRouteRoot('/dashboard/invoices')).toBe('/dashboard');
    expect(getProtectedRouteRoot('/driver')).toBe('/driver');
    expect(getProtectedRouteRoot('/driver/jobs/1')).toBe('/driver');
    expect(getProtectedRouteRoot('/Admin/Bookings')).toBe('/admin');
  });

  it('leaves pages that only share a prefix public', () => {
    expect(getProtectedRouteRoot('/driver-app')).toBeNull();
    expect(getProtectedRouteRoot('/driver-download')).toBeNull();
    expect(getProtectedRouteRoot('/administrator')).toBeNull();
  });

  it('leaves the ad sitelink landing pages public', () => {
    for (const page of [
      '/service-areas',
      '/mobile-tyre-fitting',
      '/emergency',
      '/tyres',
      '/puncture-repair',
      '/contact',
      '/book',
      '/24-hour-tyre-fitting',
    ]) {
      expect(getProtectedRouteRoot(page), page).toBeNull();
    }
  });

  it('keeps every page in the public and auth route groups public', () => {
    for (const page of [...routeDirs('(public)'), ...routeDirs('(auth)')]) {
      expect(getProtectedRouteRoot(page), page).toBeNull();
    }
  });

  it('protects every page in the dashboard route group', () => {
    const pages = routeDirs('(dashboard)');
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(getProtectedRouteRoot(page), page).not.toBeNull();
    }
  });
});
