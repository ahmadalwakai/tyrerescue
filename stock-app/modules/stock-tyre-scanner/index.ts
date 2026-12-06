import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import type { TyreSizeReading } from '../../src/tyre-size-scan';

interface NativeStockTyreScanner {
  // Builds up to 1.0.1 (4) resolve a plain string; later builds add runner-up readings.
  recognizeText(imageUri: string): Promise<string | { text?: unknown; alternatives?: unknown; flipped?: unknown }>;
}

const native = Platform.OS === 'ios'
  ? requireOptionalNativeModule<NativeStockTyreScanner>('StockTyreScanner')
  : null;

const stockTyreScanner = {
  isSupported: () => native !== null,
  recognizeText: async (imageUri: string): Promise<TyreSizeReading> => {
    if (!native) throw new Error('Tyre scanning is unavailable. Enter the size manually.');
    const result = await native.recognizeText(imageUri);
    if (typeof result === 'string') return { text: result, alternatives: '' };
    return {
      text: typeof result?.text === 'string' ? result.text : '',
      alternatives: typeof result?.alternatives === 'string' ? result.alternatives : '',
      flipped: result?.flipped === true,
    };
  },
};

export default stockTyreScanner;
