import { createAppJwt } from './auth';
import { isVonageApiUrl, type PhoneConfig } from './config';
import type { Ncco } from './ncco';

/** The few Voice API calls the phone system makes. An interface so tests can stand in for Vonage. */
export interface VoiceApi {
  /** Rings a phone or the panel user. Returns the new leg's uuid. */
  createCall(body: CreateCallBody): Promise<string>;
  /** Ends a leg. False when it had already ended; any other refusal is an error. */
  hangup(legUuid: string): Promise<boolean>;
  /** Moves a leg on to a new NCCO, e.g. the caller to voicemail. */
  transfer(legUuid: string, ncco: Ncco): Promise<void>;
  /** Downloads a recording or transcription Vonage made for us. */
  fetchFile(url: string): Promise<Response>;
  /** Creates the Vonage user an app signs in as; one that already exists is fine. */
  ensureUser(name: string, displayName: string): Promise<void>;
  /** A conversation's name (a call's is tr-<call id>); null when Vonage has no such conversation. */
  conversationName(conversationUuid: string): Promise<string | null>;
}

export type CallEndpoint = { type: 'phone'; number: string } | { type: 'app'; user: string };

export interface CreateCallBody {
  to: CallEndpoint[];
  from: { type: 'phone'; number: string };
  ncco?: Ncco;
  answer_url?: string[];
  answer_method?: 'POST';
  event_url: string[];
  event_method?: 'POST';
  ringing_timer?: number;
  length_timer?: number;
  /** A voicemail that answers: the call ends ('hangup'), or carries on with an event ('continue'). */
  machine_detection?: 'continue' | 'hangup';
}

export class VonageApiError extends Error {
  constructor(readonly status: number, readonly operation: string) {
    super(`Vonage ${operation} failed with HTTP ${status}`);
  }
}

/** Vonage turned the request down: nothing happened on their side (unlike a timeout or a 5xx). */
export function isRejected(error: unknown): boolean {
  return error instanceof VonageApiError && error.status >= 400 && error.status < 500;
}

/** The leg is not there to act on any more: it has ended. */
export function isGoneLeg(error: unknown): boolean {
  return error instanceof VonageApiError && [400, 404, 409, 410].includes(error.status);
}

const TIMEOUT_MS = 8000;

export function vonageVoiceApi(config: PhoneConfig): VoiceApi {
  async function request(operation: string, path: string, init: RequestInit): Promise<Response> {
    const token = await createAppJwt(config);
    return fetch(new URL(path, config.apiBase), {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    }).then((response) => {
      if (!response.ok && response.status !== 204) throw new VonageApiError(response.status, operation);
      return response;
    });
  }

  return {
    async createCall(body) {
      const response = await request('create call', '/v1/calls', {
        method: 'POST',
        body: JSON.stringify({ ...body, event_method: 'POST', ...(body.answer_url ? { answer_method: 'POST' } : {}) }),
      });
      const result = (await response.json()) as { uuid?: unknown };
      if (typeof result.uuid !== 'string') throw new VonageApiError(response.status, 'create call');
      return result.uuid;
    },
    async hangup(legUuid) {
      try {
        await request('hang up', `/v1/calls/${encodeURIComponent(legUuid)}`, {
          method: 'PUT',
          body: JSON.stringify({ action: 'hangup' }),
        });
        return true;
      } catch (error) {
        // Not there any more: nothing left to end. A 401 or 429 is a real failure.
        if (isGoneLeg(error)) return false;
        throw error;
      }
    },
    async transfer(legUuid, ncco) {
      await request('transfer', `/v1/calls/${encodeURIComponent(legUuid)}`, {
        method: 'PUT',
        body: JSON.stringify({ action: 'transfer', destination: { type: 'ncco', ncco } }),
      });
    },
    async ensureUser(name, displayName) {
      try {
        await request('create user', '/v1/users', {
          method: 'POST',
          body: JSON.stringify({ name, display_name: displayName.slice(0, 60) }),
        });
      } catch (error) {
        // 409: the user is already there, which is all we wanted.
        if (error instanceof VonageApiError && error.status === 409) return;
        throw error;
      }
    },
    async conversationName(conversationUuid) {
      try {
        const response = await request('read conversation', `/v1/conversations/${encodeURIComponent(conversationUuid)}`, { method: 'GET' });
        const result = (await response.json()) as { name?: unknown };
        return typeof result.name === 'string' ? result.name : null;
      } catch (error) {
        if (error instanceof VonageApiError && error.status === 404) return null;
        throw error;
      }
    },
    async fetchFile(url) {
      if (!isVonageApiUrl(url)) throw new VonageApiError(400, 'fetch file');
      const token = await createAppJwt(config);
      // 15 s for Vonage to answer; then up to 2 minutes for the file itself (a long
      // call's recording), so a slow download is not cut off part way.
      const controller = new AbortController();
      const answer = setTimeout(() => controller.abort(), 15_000);
      const whole = setTimeout(() => controller.abort(), 120_000);
      whole.unref?.();
      let response: Response;
      try {
        response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store' });
      } catch (error) {
        clearTimeout(whole);
        throw error;
      } finally {
        clearTimeout(answer);
      }
      if (!response.ok) {
        clearTimeout(whole);
        await response.body?.cancel().catch(() => undefined);
        throw new VonageApiError(response.status, 'fetch file');
      }
      return response;
    },
  };
}
