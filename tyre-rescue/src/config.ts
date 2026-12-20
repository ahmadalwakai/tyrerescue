import { Platform } from 'react-native';
import Constants from 'expo-constants';

const trimTrailingSlash = (value: string) => value.replace(/\/+$/, '');

function resolveApiBaseUrl() {
  if (process.env.EXPO_PUBLIC_API_BASE_URL) {
    return process.env.EXPO_PUBLIC_API_BASE_URL;
  }

  const isDev = typeof __DEV__ !== 'undefined' && __DEV__;
  if (isDev && Platform.OS === 'web') {
    return 'http://localhost:3002';
  }

  return 'https://www.tyrerescue.uk';
}

export const API_BASE_URL = trimTrailingSlash(resolveApiBaseUrl());

export const MAPBOX_TOKEN =
  process.env.EXPO_PUBLIC_MAPBOX_TOKEN ||
  process.env.NEXT_PUBLIC_MAPBOX_TOKEN ||
  '';

export const STRIPE_PUBLISHABLE_KEY =
  (
    process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ||
    ''
  ).trim();

const appleMerchantIdentifier = Constants.expoConfig?.extra?.appleMerchantIdentifier;
export const APPLE_MERCHANT_ID =
  typeof appleMerchantIdentifier === 'string' &&
  /^merchant\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(appleMerchantIdentifier)
    ? appleMerchantIdentifier
    : undefined;

// The business line, for calls and for WhatsApp. Literals on purpose, with no
// EXPO_PUBLIC_ override: a value left in an EAS or Codemagic environment would
// be baked into the build and send customers to an old number. A landline
// cannot take texts, so the app offers no SMS.
export const PHONE_DISPLAY: string = '0131 287 7618';

export const PHONE_TEL = PHONE_DISPLAY.replace(/[^\d+]/g, '');

export const WHATSAPP_PHONE: string = '+44 131 287 7618';

export const SUPPORT_EMAIL =
  process.env.EXPO_PUBLIC_SUPPORT_EMAIL || 'support@tyrerescue.uk';

export function whatsappUrl(message: string) {
  const cleanPhone = WHATSAPP_PHONE.replace(/[^\d]/g, '');
  return `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`;
}

export const BUSINESS_NAME =
  process.env.EXPO_PUBLIC_BUSINESS_NAME || 'Tyre Rescue';
