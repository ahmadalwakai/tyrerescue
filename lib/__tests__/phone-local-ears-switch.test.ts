import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/phone/live/local-ears', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/phone/live/local-ears')>();
  return { ...real, withBackupEars: vi.fn(real.withBackupEars) };
});

import { withBackupEars } from '@/lib/phone/live/local-ears';
import { liveParts } from '@/lib/phone/live/socket';

const KEYS = { DEEPGRAM_API_KEY: 'dg', ELEVENLABS_API_KEY: 'el', ANTHROPIC_API_KEY: 'an' };
const LOCAL = { PHONE_EARS_LOCAL_URL: 'wss://office.example/listen', PHONE_EARS_LOCAL_KEY: 'k'.repeat(40) };

afterEach(() => vi.mocked(withBackupEars).mockClear());

describe('PHONE_EARS switch', () => {
  it('leaves hearing to Deepgram alone without the switch, even with the address set', () => {
    expect(liveParts({ ...KEYS, ...LOCAL })?.ears).toBeTypeOf('function');
    expect(withBackupEars).not.toHaveBeenCalled();
  });

  it('puts our own hearing first, Deepgram behind it, with PHONE_EARS=local', () => {
    expect(liveParts({ ...KEYS, ...LOCAL, PHONE_EARS: 'local' })?.ears).toBeTypeOf('function');
    expect(withBackupEars).toHaveBeenCalledTimes(1);
    const [primary, backup] = vi.mocked(withBackupEars).mock.calls[0];
    expect(primary).toBeTypeOf('function');
    expect(backup).toBeTypeOf('function');
  });

  it('still hears with Deepgram if the switch is on but the address is missing', () => {
    expect(liveParts({ ...KEYS, PHONE_EARS: 'local' })?.ears).toBeTypeOf('function');
  });
});
