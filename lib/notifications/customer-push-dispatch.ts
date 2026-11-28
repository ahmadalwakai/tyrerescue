import { customerNearbyEvidence } from './customer-nearby-policy';
import { getCustomerPushBadge } from './customer-notification-badge';
import { buildCustomerPushMessage, customerPushOutboxEnabled, customerPushStatusCurrent, type CustomerExpoMessage } from './customer-push-policy';
import { authorizeCustomerPushJobs, claimCustomerPushJobs, maintainCustomerPushOutbox, settleCustomerPushJob,
  type AuthorizedCustomerPushJob, type CustomerPushJob } from './customer-push-store';
import { readCustomerExpoReceipts, sendCustomerExpoMessages, type CustomerPushOutcome } from './customer-push-transport';

export interface CustomerPushDispatchSummary {
  claimed: number; relayAccepted: number; providerAccepted: number; retrying: number;
  failed: number; suppressed: number; expired: number; receiptPending: number; receiptUnknown: number; leaseLost: number;
}

export function customerPushJobIsCurrent(job: AuthorizedCustomerPushJob, now = Date.now()) {
  if (!customerPushStatusCurrent(job.notification_status, job.current_status, job.expected_driver_id, job.current_driver_id)) return false;
  if (job.notification_status !== 'message' && job.same_revision !== true) return false;
  if (job.notification_status === 'driver_nearby') {
    const originalDriver = job.payload.data?.driverId;
    if (typeof originalDriver !== 'string' || originalDriver !== job.expected_driver_id) return false;
    // Use the current assigned driver's primary GPS. A historical tracking
    // session is not proof that its last position belongs to this driver.
    return customerNearbyEvidence({ status: job.current_status, driverId: originalDriver, assignedDriverId: job.current_driver_id,
      driverLat: job.driver_lat, driverLng: job.driver_lng, driverLocationAt: job.driver_location_at,
      customerLat: job.customer_lat, customerLng: job.customer_lng }, now) !== null;
  }
  return true;
}

/** Only the queue owns retries; callers never resend an already accepted batch. */
export async function dispatchCustomerPushOutbox(eventKey?: string): Promise<CustomerPushDispatchSummary> {
  const summary: CustomerPushDispatchSummary = { claimed: 0, relayAccepted: 0, providerAccepted: 0, retrying: 0,
    failed: 0, suppressed: 0, expired: 0, receiptPending: 0, receiptUnknown: 0, leaseLost: 0 };
  if (!customerPushOutboxEnabled()) return summary;
  if (!eventKey) await maintainCustomerPushOutbox();

  async function settle(items: { job: CustomerPushJob; outcome: CustomerPushOutcome | { state: 'suppressed' | 'expired'; code: string } }[]) {
    for (let start = 0; start < items.length; start += 8) {
      await Promise.all(items.slice(start, start + 8).map(async ({ job, outcome }) => {
        const state = await settleCustomerPushJob(job, outcome);
        if (state === 'lease_lost') summary.leaseLost++;
        else if (state === 'provider_accepted') summary.providerAccepted++;
        else if (state === 'pending') summary.retrying++;
        else if (state === 'failed') summary.failed++;
        else if (state === 'suppressed') summary.suppressed++;
        else if (state === 'expired') summary.expired++;
        else if (state === 'receipt_unknown') summary.receiptUnknown++;
        else if (outcome.state === 'accepted') summary.relayAccepted++;
        else if (state === 'receipt_pending') summary.receiptPending++;
      }));
    }
  }

  const jobs = await claimCustomerPushJobs('pending', eventKey);
  summary.claimed += jobs.length;
  const candidates = await authorizeCustomerPushJobs(jobs);
  const badges = new Map<string, number>();
  for (let start = 0; start < candidates.length; start += 8) {
    await Promise.all(candidates.slice(start, start + 8).map(async job => {
      if (job.notification_version !== 1 || job.platform !== 'ios') return;
      try {
        const badge = await getCustomerPushBadge(job.push_token_id);
        if (Number.isSafeInteger(badge) && badge >= 0) badges.set(job.id, badge);
      } catch { /* Omit an unavailable badge; never replace a valid count with zero. */ }
    }));
  }
  // Badge queries are independent network work. Recheck authorization and lease
  // afterward, then calculate TTL from the original expiry immediately before send.
  const authorized = candidates.length ? await authorizeCustomerPushJobs(jobs) : [];
  const byId = new Map(authorized.map(job => [job.id, job]));
  const sending: { job: CustomerPushJob; message: CustomerExpoMessage }[] = [];
  const skipped: Parameters<typeof settle>[0] = [];
  for (const job of jobs) {
    const current = byId.get(job.id);
    if (!current || !customerPushJobIsCurrent(current)) {
      skipped.push({ job, outcome: { state: 'suppressed', code: current ? 'ObsoleteEvent' : 'RecipientChanged' } });
      continue;
    }
    const message = buildCustomerPushMessage(current.payload, {
      id: current.booking_id, refNumber: current.ref_number, userId: current.booking_owner_id,
    }, { id: current.push_token_id, token: current.token, platform: current.platform,
      userId: current.recipient_user_id, notificationVersion: current.notification_version },
    current.event_key, new Date(current.expires_at).getTime());
    if (!message) skipped.push({ job, outcome: { state: 'expired', code: 'ExpiredOrInvalidToken' } });
    else sending.push({ job, message: { ...message, ...(badges.has(job.id) ? { badge: badges.get(job.id) } : {}) } });
  }
  const outcomes = await sendCustomerExpoMessages(sending.map(item => item.message));
  await settle([...skipped, ...sending.map(({ job }, index) => ({ job, outcome: outcomes[index] }))]);

  if (!eventKey) {
    const receipts = await claimCustomerPushJobs('receipt_pending');
    summary.claimed += receipts.length;
    const valid = receipts.filter(job => Boolean(job.ticket_id));
    const results = await readCustomerExpoReceipts(valid.map(job => job.ticket_id!));
    await settle(valid.map((job, index) => ({ job, outcome: results[index] })));
    await settle(receipts.filter(job => !job.ticket_id).map(job => ({ job, outcome: { state: 'rejected', code: 'MissingTicket' } })));
  }
  return summary;
}
