# Price confirmation sound

`price_confirm.wav` plays on the staff iPhones when a customer's price from the
location link waits for staff to confirm it, and when the confirmation pop-up
opens in Assisted Chat. The owner chose it on 15 December 2026 from ten
candidates (it was number 3, "fairy message").

## Source

- Mixkit sound effect 861, "Fairy message notification":
  <https://mixkit.co/free-sound-effects/message/>
- Downloaded file: <https://assets.mixkit.co/active_storage/sfx/861/861.wav>,
  44.1 kHz, 16-bit, stereo, 2.26 seconds, SHA-256
  `b1d6e293e4e98218c72ade813250395362b1a557406360c87c188ebb5fc25076`.
- License: [Mixkit Sound Effects Free License](https://mixkit.co/license/#sfxFree).
  It allows use in commercial projects as part of a larger product, such as this
  app. It does not allow redistributing the sound on its own.

## What was changed

1. Mixed down to mono.
2. Silence trimmed: start 5 ms before the first sound, end 30 ms after the tail
   falls 50 dB below the peak.
3. 5 ms fade in, 50 ms fade out.
4. Peak normalised to -1 dBFS.

Result: 44,100 Hz, mono, 16-bit linear PCM WAV, 89,002 frames (2.02 seconds),
SHA-256 `674c0078799647af479635147d14df0f9b1b17fc2e47b2386481afd0df633e0a`.
iOS accepts linear PCM in a WAV file and plays custom notification sounds up to
30 seconds long.

## How it is used

The file is bundled through the `expo-notifications` plugin in `app.json`. The
server asks for it by name (`price_confirm.wav`) on the `price_needs_confirm`
and `price_confirm_reminder` alerts. An iOS build without the file (1.0.27 (71)
and older) plays the default iPhone sound for those alerts instead. Android is
not sent this sound. The pop-up plays the same file in the app.
