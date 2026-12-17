import { Platform } from 'react-native';

/** Road-sign numbers: DIN on the iPhone (built in), its Windows cousin on the web preview. */
export const DIN_NUMBERS = Platform.select({ ios: 'DINAlternate-Bold', default: 'Bahnschrift, "DIN Alternate", sans-serif' });

/** Narrow DIN capitals, for the wheel's sidewall markings. */
export const DIN_CONDENSED = Platform.select({ ios: 'DINCondensed-Bold', default: 'Bahnschrift, "DIN Condensed", "Arial Narrow", sans-serif' });
