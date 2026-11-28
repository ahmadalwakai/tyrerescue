import { canReadBonlineCalls, getBonlineConfig } from './config';

export interface BonlineCallCapabilities {
  provider: 'bonline';
  incomingCallerId: boolean;
  transfer: { available: false; reason: string };
  transcript: { available: false; reason: string };
  manualTranscriptDraft: true;
}

/** Webhook configuration grants no authority to control calls or read recordings.
 * Keep these capabilities unavailable until a verified provider adapter exists. */
export function getBonlineCallCapabilities(adminUserId: string): BonlineCallCapabilities {
  const config = getBonlineConfig();
  return {
    provider: 'bonline',
    incomingCallerId: Boolean(config && canReadBonlineCalls(config, adminUserId)),
    transfer: {
      available: false,
      reason: 'Call transfer is not enabled for this account yet.',
    },
    transcript: {
      available: false,
      reason: 'Automatic call transcripts are not enabled for this account yet. Paste call notes or a transcript to prepare a draft.',
    },
    manualTranscriptDraft: true,
  };
}
