-- Additive, repeatable: the Assisted Chat iPhones that ring for phone calls.
-- Runs after scripts/vonage-phone-calls.sql. Nothing existing is touched
-- except the leg kinds, which gain 'app' (an iPhone ringing through the app).
BEGIN;

CREATE TABLE IF NOT EXISTS phone_app_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- The Assisted Chat sign-in it registered under: revoking that sign-in stops
  -- the ringing. Null only for an older sign-in without a device session.
  device_session_id uuid REFERENCES admin_device_sessions (id) ON DELETE CASCADE,
  -- The PushKit (VoIP) token Apple gave this install, hex.
  voip_token varchar(200) NOT NULL UNIQUE,
  environment varchar(10) NOT NULL CHECK (environment IN ('production', 'sandbox')),
  device_name varchar(80),
  app_version varchar(32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_rang_at timestamptz,
  -- Set when Apple says the token is dead (app deleted, signed out).
  disabled_at timestamptz,
  disabled_reason varchar(40)
);
CREATE INDEX IF NOT EXISTS phone_app_devices_user_idx ON phone_app_devices (user_id);

ALTER TABLE phone_call_legs DROP CONSTRAINT IF EXISTS phone_call_legs_kind_check;
ALTER TABLE phone_call_legs ADD CONSTRAINT phone_call_legs_kind_check
  CHECK (kind IN ('panel', 'mobile', 'app', 'transfer', 'callee'));

COMMIT;
