-- Additive, repeatable: recordings of whole calls. An inbound call is recorded
-- from when someone of ours takes it; an outgoing call from when it is placed.
-- Runs after scripts/vonage-phone-menu.sql. Three new columns on phone_calls;
-- nothing existing is removed or renamed. Vonage keeps a recording 30 days.
BEGIN;
-- Adding a column takes a brief lock on phone_calls. Should something hold the table,
-- give up after 5 s (and run it again) rather than queue live calls behind it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE phone_calls ADD COLUMN IF NOT EXISTS call_recording_url text;
ALTER TABLE phone_calls ADD COLUMN IF NOT EXISTS call_recording_seconds integer;
-- When the recording reached us: it can be played until 30 days after this.
ALTER TABLE phone_calls ADD COLUMN IF NOT EXISTS call_recording_at timestamptz;

COMMIT;
