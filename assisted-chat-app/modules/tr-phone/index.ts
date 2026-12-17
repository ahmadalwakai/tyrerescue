import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

export type PhoneCallState = 'ringing' | 'connecting' | 'connected' | 'ended';

export interface PhoneCallEvent {
  state: PhoneCallState;
  direction: 'incoming' | 'outgoing' | 'test';
  number: string | null;
  caller: string;
  lineCallId: string | null;
  reason: string | null;
}

interface TrPhoneNative {
  pushEnvironment(): 'production' | 'sandbox';
  getVoipToken(): Promise<string | null>;
  setCredentials(apiBase: string, token: string): boolean;
  clearCredentials(): void;
  requestMicrophone(): Promise<boolean>;
  startCall(number: string, displayName: string): Promise<void>;
  endCall(): Promise<void>;
  currentCall(): Promise<PhoneCallEvent | null>;
  addListener(event: 'onVoipToken', listener: (event: { token: string | null }) => void): { remove(): void };
  addListener(event: 'onCallState', listener: (event: PhoneCallEvent) => void): { remove(): void };
}

/** The iPhone phone line; null on Android, the web, and builds without it. */
export const TrPhone: TrPhoneNative | null = Platform.OS === 'ios' ? requireOptionalNativeModule<TrPhoneNative>('TrPhone') : null;
