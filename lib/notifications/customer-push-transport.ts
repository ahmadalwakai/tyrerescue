import type { CustomerExpoMessage } from './customer-push-policy';

export type CustomerPushOutcome =
  | { state: 'accepted'; ticketId: string }
  | { state: 'provider_accepted' }
  | { state: 'pending' }
  | { state: 'retry' | 'rejected'; code: string };

const CODES = new Set(['DeviceNotRegistered', 'InvalidCredentials', 'MessageTooBig', 'MessageRateExceeded',
  'MismatchSenderId', 'InvalidProviderToken', 'UNAUTHORIZED', 'PUSH_TOO_MANY_EXPERIENCE_IDS', 'PUSH_TOO_MANY_NOTIFICATIONS', 'PUSH_TOO_MANY_RECEIPTS']);
const PERMANENT = new Set(['DeviceNotRegistered', 'InvalidCredentials', 'MessageTooBig', 'MismatchSenderId', 'InvalidProviderToken', 'UNAUTHORIZED']);
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function providerError(value: Record<string, unknown>): CustomerPushOutcome {
  const details = record(value.details) ? value.details : {};
  const candidate = typeof details.error === 'string' ? details.error : value.code;
  const code = typeof candidate === 'string' && CODES.has(candidate) ? candidate : 'ProviderError';
  return { state: PERMANENT.has(code) ? 'rejected' : 'retry', code };
}

/** Unknown response text is never logged: it can contain device tokens. */
export function parseCustomerPushTicket(ticket: unknown): CustomerPushOutcome {
  if (!record(ticket)) return { state: 'retry', code: 'MalformedTicket' };
  if (ticket.status === 'error') return providerError(ticket);
  if (ticket.status === 'ok' && typeof ticket.id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(ticket.id)) {
    return { state: 'accepted', ticketId: ticket.id };
  }
  return { state: 'retry', code: 'MalformedTicket' };
}

export function parseCustomerPushReceipt(receipt: unknown): CustomerPushOutcome {
  if (receipt === undefined) return { state: 'pending' };
  if (!record(receipt)) return { state: 'retry', code: 'MalformedReceipt' };
  if (receipt.status === 'ok') return { state: 'provider_accepted' };
  if (receipt.status === 'error') return providerError(receipt);
  return { state: 'retry', code: 'MalformedReceipt' };
}

async function expoRequest(path: 'send' | 'getReceipts', body: unknown): Promise<{ data?: unknown; failure?: CustomerPushOutcome }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const accessToken = process.env.EXPO_ACCESS_TOKEN?.trim();
    const response = await fetch(`https://exp.host/--/api/v2/push/${path}`, {
      method: 'POST', signal: controller.signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!response.ok) return { failure: { state: response.status === 429 || response.status >= 500 ? 'retry' : 'rejected', code: `HTTP_${response.status}` } };
    const result: unknown = await response.json();
    if (!record(result)) return { failure: { state: 'retry', code: 'MalformedResponse' } };
    if (result.data === undefined && Array.isArray(result.errors) && record(result.errors[0])) return { failure: providerError(result.errors[0]) };
    return { data: result.data };
  } catch {
    // A timeout can occur after Expo accepts the send. Retries are at-least-once;
    // a stable collapseId limits visible duplicates, but cannot prove exactly once.
    return { failure: { state: 'retry', code: controller.signal.aborted ? 'Timeout' : 'TransportError' } };
  } finally { clearTimeout(timeout); }
}

/** Expo supports at most 100 messages per request; keep outcome positions stable. */
export async function sendCustomerExpoMessages(messages: CustomerExpoMessage[]): Promise<CustomerPushOutcome[]> {
  const outcomes: CustomerPushOutcome[] = [];
  for (let offset = 0; offset < messages.length; offset += 100) {
    const batch = messages.slice(offset, offset + 100);
    const response = await expoRequest('send', batch);
    const tickets = Array.isArray(response.data) ? response.data : [];
    for (let index = 0; index < batch.length; index++) {
      outcomes.push(response.failure ?? parseCustomerPushTicket(tickets[index]));
    }
  }
  return outcomes;
}

export async function readCustomerExpoReceipts(ids: string[]): Promise<CustomerPushOutcome[]> {
  const outcomes: CustomerPushOutcome[] = [];
  // Keep this below Expo's 1000 receipt limit and the worker's bounded batch size.
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const response = await expoRequest('getReceipts', { ids: batch });
    const receipts = record(response.data) ? response.data : null;
    for (const id of batch) outcomes.push(response.failure ?? (receipts ? parseCustomerPushReceipt(receipts[id]) : { state: 'retry', code: 'MalformedResponse' }));
  }
  return outcomes;
}
