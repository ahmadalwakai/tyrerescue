import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SLOT_OCCUPANCY_STATUSES } from '@/lib/availability';

const read = (file: string) => readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

describe('booking funnel P0 guards (2026-11-30 audit)', () => {
  it('links checkout legal copy to real public pages, with redirects for the short URLs', () => {
    const details = read('components/booking/StepCustomerDetails.tsx');
    expect(details).toContain('href="/terms-of-service"');
    expect(details).toContain('href="/privacy-policy"');
    expect(details).not.toMatch(/href="\/(terms|privacy)"/);
    const config = read('next.config.ts');
    expect(config).toContain("{ source: '/terms', destination: '/terms-of-service', permanent: true }");
    expect(config).toContain("{ source: '/privacy', destination: '/privacy-policy', permanent: true }");
  });

  it('counts deposit-paid bookings toward slot capacity', () => {
    expect(SLOT_OCCUPANCY_STATUSES).toContain('deposit_paid');
  });

  it('releases slots held by lapsed website checkouts and schedules their expiry', () => {
    expect(read('lib/availability.ts')).toContain('lapsedPublicCheckoutSql(');
    expect(read('lib/availability-sync.ts')).toContain('lapsedPublicCheckoutSql(');
    const crons = JSON.parse(read('vercel.json')).crons as Array<{ path: string; schedule: string }>;
    expect(crons).toContainEqual({ path: '/api/cron/expire-unpaid-checkouts', schedule: '*/5 * * * *' });
  });

  it('never prices an emergency replacement as a repair when no tyre matches', () => {
    const pricing = read('components/booking/StepPricing.tsx');
    expect(pricing).toContain("if (!autoTyre && needsAutoTyreLookup && state.conditionAssessment === 'replacement')");
    expect(pricing).toContain("if (state.bookingType === 'emergency' && state.conditionAssessment === 'replacement')");
  });

  it('keeps driver identity and live position out of public booking responses', () => {
    const quote = read('app/api/bookings/quote/route.ts');
    expect(quote).not.toContain('distanceMetadata');
    expect(quote).not.toMatch(/\n\s+debug: \{/);
    expect(read('app/api/bookings/validate-location/route.ts')).not.toContain('selectedDriverId: result');
    const eligibility = read('app/api/availability/eligibility/route.ts');
    expect(eligibility).not.toContain('driverId: result.selectedDriverId');
    expect(eligibility).toContain('roundCoordinate(result.originLat)');
  });

  it('shows booking details on the success page only to an authorised viewer', () => {
    const page = read('app/(public)/success/[ref]/page.tsx');
    expect(page).toContain('const access = await canViewBooking(booking, query);');
    expect(page).toContain('if (!access) {');
    expect(page).toContain('return <PrivateBookingNotice');
    expect(page.indexOf('canViewBooking(booking, query)')).toBeLessThan(page.indexOf('const bookingData'));
  });
});

describe('driver job status updates (P2)', () => {
  it('only moves a job still in the status and assignment the driver saw', () => {
    const route = read('app/api/driver/jobs/[ref]/status/route.ts');
    expect(route).toContain('eq(bookings.status, currentStatus), eq(bookings.driverId, driver.id)');
    expect(route).toContain("code: 'JOB_CHANGED'");
  });
});
