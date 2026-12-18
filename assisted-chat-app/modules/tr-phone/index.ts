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
  /** What the caller pressed in the line's menu, once the website sends it. */
  department?: 'emergency' | 'garage' | 'enquiry' | null;
  muted?: boolean;
  speaker?: boolean;
  /** When the call connected, in milliseconds since 1970. */
  connectedAt?: number | null;
}

interface TrPhoneNative {
  pushEnvironment(): 'production' | 'sandbox';
  getVoipToken(): Promise<string | null>;
  setCredentials(apiBase: string, token: string): boolean;
  clearCredentials(): void;
  requestMicrophone(): Promise<boolean>;
  startCall(number: string, displayName: string): Promise<void>;
  endCall(): Promise<void>;
  /** Answers the ringing call, as the iPhone's call screen would. */
  answerCall(): Promise<boolean>;
  setMuted(muted: boolean): Promise<boolean>;
  setSpeaker(on: boolean): Promise<boolean>;
  /** Keypad presses during a call: 0-9, * and #. */
  sendDigits(digits: string): Promise<boolean>;
  currentCall(): Promise<PhoneCallEvent | null>;
  addListener(event: 'onVoipToken', listener: (event: { token: string | null }) => void): { remove(): void };
  addListener(event: 'onCallState', listener: (event: PhoneCallEvent) => void): { remove(): void };
}

/** The iPhone phone line; null on Android, the web, and builds without it. */
export const TrPhone: TrPhoneNative | null = Platform.OS === 'ios' ? requireOptionalNativeModule<TrPhoneNative>('TrPhone') : null;
