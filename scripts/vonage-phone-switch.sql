-- Additive, repeatable: the AI receptionist's switch in the Assisted Chat app
-- (owner, 19 Dec 2026). A new table; nothing existing is touched.
-- PHONE_ASSISTANT on Vercel stays the ceiling: lib/phone/receptionist-switch.ts.
BEGIN;

CREATE TABLE IF NOT EXISTS phone_settings (
  key varchar(40) PRIMARY KEY,
  value varchar(40) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by_user_id varchar(64),
  updated_by_name varchar(120)
);

ALTER TABLE phone_settings DROP CONSTRAINT IF EXISTS phone_settings_receptionist_check;
ALTER TABLE phone_settings ADD CONSTRAINT phone_settings_receptionist_check
  CHECK (key <> 'receptionist' OR value IN ('on', 'off'));

COMMIT;
