export interface DriverJourneyItem {
  id: string; eventId: string; driverId: string; driverName: string;
  bookingId: string; refNumber: string; customerName: string | null; locationLabel: string | null;
  status: 'pending' | 'confirmed' | 'rejected' | 'ended' | 'expired';
  kind: 'confirmation' | 'near' | 'stopped';
  createdAt: string; expiresAt: string; etaSeconds: number | null; distanceMeters: number | null;
  lastLocationAt: string | null; isRead: boolean;
}

export const isJourneyId = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const isDate = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const optionalNumber = (value: unknown) => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);

export function parseDriverJourneyFeed(value: unknown): DriverJourneyItem[] {
  if (!value || typeof value !== 'object') throw new Error('Journey feed unavailable. Try refreshing.');
  const feed = value as { ok?: unknown; items?: unknown };
  if (feed.ok !== true || !Array.isArray(feed.items)) throw new Error('Journey feed unavailable. Try refreshing.');
  return feed.items.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid journey information. Refresh before confirming.');
    const item = raw as Record<string, unknown>;
    if (!['id', 'eventId', 'driverId', 'bookingId'].every((key) => isJourneyId(item[key]))
      || !['driverName', 'refNumber'].every((key) => typeof item[key] === 'string' && Boolean((item[key] as string).trim()))
      || !['customerName', 'locationLabel'].every((key) => item[key] === null || typeof item[key] === 'string')
      || !['pending', 'confirmed', 'rejected', 'ended', 'expired'].includes(String(item.status))
      || !['confirmation', 'near', 'stopped'].includes(String(item.kind))
      || !isDate(item.createdAt) || !isDate(item.expiresAt)
      || !(item.lastLocationAt === null || isDate(item.lastLocationAt))
      || !optionalNumber(item.etaSeconds) || !optionalNumber(item.distanceMeters) || typeof item.isRead !== 'boolean') {
      throw new Error('Invalid journey information. Refresh before confirming.');
    }
    return item as unknown as DriverJourneyItem;
  });
}

export function canDecideDriverJourney(item: DriverJourneyItem, now = Date.now()): boolean {
  return item.kind === 'confirmation' && item.status === 'pending' && Date.parse(item.expiresAt) > now;
}

export interface DriverJourneySummary {
  /** urgent: a driver has stopped on the way. attention: a journey is waiting for a yes or no. */
  level: 'urgent' | 'attention' | 'none';
  stopped: number;
  toConfirm: number;
  headline: string;
  detail: string | null;
  /** The event to open first: the newest stop, else the newest open confirmation. */
  firstEventId: string | null;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * What on the journey feed needs the operator. A stop counts until it is read or the
 * journey is over; a confirmation counts while it can still be answered. "Arriving
 * soon" notices and anything already read or expired need nothing, so they count for
 * nothing here.
 */
export function summariseDriverJourneys(items: DriverJourneyItem[], now = Date.now()): DriverJourneySummary {
  const stopped = items.filter((item) => item.kind === 'stopped' && !item.isRead && (item.status === 'pending' || item.status === 'confirmed'));
  const toConfirm = items.filter((item) => canDecideDriverJourney(item, now));
  const confirmText = toConfirm.length ? `${plural(toConfirm.length, 'journey', 'journeys')} to confirm` : null;
  if (stopped.length) {
    return {
      level: 'urgent', stopped: stopped.length, toConfirm: toConfirm.length,
      headline: stopped.length === 1 ? `${stopped[0].driverName} stopped on the way` : `${stopped.length} drivers stopped on the way`,
      detail: [stopped.length === 1 ? `Booking #${stopped[0].refNumber}` : null, confirmText].filter(Boolean).join(' · ') || null,
      firstEventId: stopped[0].eventId,
    };
  }
  if (toConfirm.length) {
    return {
      level: 'attention', stopped: 0, toConfirm: toConfirm.length,
      headline: confirmText!,
      detail: toConfirm.length === 1 ? `${toConfirm[0].driverName} · #${toConfirm[0].refNumber}` : 'Is each driver heading to that customer?',
      firstEventId: toConfirm[0].eventId,
    };
  }
  return { level: 'none', stopped: 0, toConfirm: 0, headline: 'Nothing needs you', detail: null, firstEventId: null };
}

export function driverJourneyTitle(item: DriverJourneyItem): string {
  if (item.kind === 'confirmation') return 'Confirm driver journey';
  return item.kind === 'near' ? 'Driver arriving soon' : 'Driver stopped on the way';
}

export function mergeDriverJourneyFeed(previous: DriverJourneyItem[], incoming: DriverJourneyItem[], eventId?: string): DriverJourneyItem[] {
  if (!eventId) return incoming;
  return [...incoming, ...previous.filter((item) => item.eventId !== eventId)]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

interface JourneyApi {
  get<T>(path: string, options?: { signal?: AbortSignal }): Promise<T>;
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>;
}

export async function fetchDriverJourneyItems(client: JourneyApi, eventId?: string, signal?: AbortSignal) {
  if (eventId && !isJourneyId(eventId)) throw new Error('Invalid journey notification.');
  return parseDriverJourneyFeed(await client.get<unknown>(
    `/api/mobile/admin/driver-journeys${eventId ? `?eventId=${encodeURIComponent(eventId)}` : ''}`, { signal },
  ));
}

export async function postDriverJourneyDecision(client: JourneyApi, item: DriverJourneyItem, decision: 'yes' | 'no', signal?: AbortSignal) {
  if (!isJourneyId(item.id) || !canDecideDriverJourney(item) || !['yes', 'no'].includes(decision)) {
    throw new Error('This confirmation has expired or already been answered. Refresh to continue.');
  }
  const result = await client.post<{ ok?: boolean; status?: string }>(
    `/api/mobile/admin/driver-journeys/${encodeURIComponent(item.id)}/decision`, { decision }, { signal },
  );
  if (result?.ok !== true || result.status !== (decision === 'yes' ? 'confirmed' : 'rejected')) {
    throw new Error('Confirmation was not saved. Refresh to check its status.');
  }
}

/** Revalidate the session after the asynchronous canonical read, before POST. */
export async function submitFreshDriverJourneyDecision(
  client: JourneyApi, eventId: string, decision: 'yes' | 'no', isCurrent: () => boolean, signal?: AbortSignal,
) {
  if (!isCurrent() || signal?.aborted) throw new Error('Session changed. Reopen the journey to continue.');
  const items = await fetchDriverJourneyItems(client, eventId, signal);
  if (!isCurrent() || signal?.aborted) throw new Error('Session changed. Reopen the journey to continue.');
  const item = items.find((candidate) => candidate.eventId === eventId);
  if (!item) throw new Error('This confirmation is no longer available. Refresh to check its status.');
  await postDriverJourneyDecision(client, item, decision, signal);
}
