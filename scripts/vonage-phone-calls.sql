-- Additive, repeatable migration for the in-house phone system (Vonage Voice API).
-- Two new tables; nothing existing is touched. Run against the intended
-- project's database before the Vonage number is linked to the application.
BEGIN;

-- One row per phone call: an inbound call to our number, or a call placed from
-- the admin panel. Numbers are stored as Vonage sends them (E.164 digits).
CREATE TABLE IF NOT EXISTS phone_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  direction varchar(8) NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  -- ringing -> answered -> completed, or ringing -> voicemail / missed (inbound),
  -- or ringing -> failed (outbound, nobody picked up).
  status varchar(16) NOT NULL DEFAULT 'ringing'
    CHECK (status IN ('ringing', 'answered', 'completed', 'voicemail', 'missed', 'failed')),
  -- The customer's leg (inbound) or the panel's leg (outbound).
  caller_leg_uuid varchar(64) UNIQUE,
  conversation_uuid varchar(80),
  from_number varchar(32),
  to_number varchar(32),
  answered_by varchar(80),
  answered_slot varchar(80),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  answered_at timestamptz,
  ended_at timestamptz,
  duration_seconds integer,
  -- What Vonage charged for the caller leg, in the account currency.
  price numeric(12, 6),
  voicemail_recording_url text,
  voicemail_seconds integer,
  voicemail_transcript text,
  voicemail_transcript_status varchar(24),
  -- When the caller was moved to voicemail, and when staff were told about the message.
  voicemail_at timestamptz,
  voicemail_alerted_at timestamptz,
  handled_at timestamptz,
  handled_by varchar(80),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS phone_calls_started_idx ON phone_calls (started_at DESC);
CREATE INDEX IF NOT EXISTS phone_calls_conversation_idx ON phone_calls (conversation_uuid);

-- The other legs of a call: the panel and staff mobiles we ring, a transfer to a
-- staff mobile, and the number dialled from the panel. One slot per target.
CREATE TABLE IF NOT EXISTS phone_call_legs (
  call_id uuid NOT NULL REFERENCES phone_calls (id) ON DELETE CASCADE,
  slot varchar(80) NOT NULL,
  kind varchar(12) NOT NULL CHECK (kind IN ('panel', 'mobile', 'transfer', 'callee')),
  staff_id varchar(40),
  leg_uuid varchar(64),
  status varchar(16) NOT NULL DEFAULT 'creating',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  answered_at timestamptz,
  ended_at timestamptz,
  duration_seconds integer,
  price numeric(12, 6),
  PRIMARY KEY (call_id, slot)
);
CREATE INDEX IF NOT EXISTS phone_call_legs_uuid_idx ON phone_call_legs (leg_uuid);

COMMIT;
