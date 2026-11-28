import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

interface NativeStockTyreScanner {
  recognizeText(imageUri: string): Promise<string>;
}

const native = Platform.OS === 'ios'
  ? requireOptionalNativeModule<NativeStockTyreScanner>('StockTyreScanner')
  : null;

const stockTyreScanner = {
  isSupported: () => native !== null,
  recognizeText: (imageUri: string): Promise<string> => {
    if (!native) return Promise.reject(new Error('Tyre scanning is unavailable. Enter the size manually.'));
    return native.recognizeText(imageUri);
  },
};

export default stockTyreScanner;
