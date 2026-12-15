# Location shared notification sound

`location_shared.wav` plays on the staff iPhones when a customer shares their
location through the link an admin sent. The owner chose it on 14 December 2026
from fourteen candidates (it was number 7, "chime rising three notes").

## Source

- Mixkit sound effect 1107, "Page forward single chime":
  <https://mixkit.co/free-sound-effects/chime/>
- Downloaded file: <https://assets.mixkit.co/active_storage/sfx/1107/1107.wav>,
  44.1 kHz, 16-bit, stereo, 1.69 seconds, SHA-256
  `8aa1d1c7a5f1f7281c86ed6c6b0dfa381392c02a10b058aaf5ca86faf7d4c00e`.
- License: [Mixkit Sound Effects Free License](https://mixkit.co/license/#sfxFree).
  It allows use in commercial projects as part of a larger product, such as this
  app. It does not allow redistributing the sound on its own.

## What was changed

1. Mixed down to mono.
2. Silence trimmed: start 5 ms before the first sound, end 30 ms after the tail
   falls 50 dB below the peak.
3. 5 ms fade in, 50 ms fade out.
4. Peak normalised to -1 dBFS.

Result: 44,100 Hz, mono, 16-bit linear PCM WAV, 39,203 frames (0.889 seconds),
SHA-256 `e3c4e12d50939a90f88f6418fd8df03ae5b7a9d864c77be9864f9b5d2782335d`.
iOS accepts linear PCM in a WAV file and plays custom notification sounds up to
30 seconds long.

## How it is used

The file is bundled through the `expo-notifications` plugin in `app.json`. The
server asks for it by name (`location_shared.wav`) on the `location_shared`
alert. An iOS build without the file (1.0.24 (68) and older) plays the default
iPhone sound for that alert instead. Android is not sent this sound.
