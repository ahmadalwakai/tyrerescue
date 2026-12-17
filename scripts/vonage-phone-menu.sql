-- Additive, repeatable: the caller's menu (1 emergency, 2 garage, 3 enquiry).
-- Runs after scripts/vonage-phone-app.sql. Two new columns on phone_calls;
-- nothing existing is removed or renamed.
BEGIN;

-- Which key the caller pressed. Null: no key, or a call from before the menu.
ALTER TABLE phone_calls ADD COLUMN IF NOT EXISTS department varchar(12);
ALTER TABLE phone_calls DROP CONSTRAINT IF EXISTS phone_calls_department_check;
ALTER TABLE phone_calls ADD CONSTRAINT phone_calls_department_check
  CHECK (department IS NULL OR department IN ('emergency', 'garage', 'enquiry'));

-- When our phones started ringing. Null while the caller is still at the menu.
-- The first run fills it in for the calls already saved, which rang at once.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'phone_calls' AND column_name = 'rang_at'
  ) THEN
    ALTER TABLE phone_calls ADD COLUMN rang_at timestamptz;
    UPDATE phone_calls SET rang_at = started_at;
  END IF;
END $$;
-- Code from before the menu inserts without it and rings at once: the default is right for it.
ALTER TABLE phone_calls ALTER COLUMN rang_at SET DEFAULT clock_timestamp();

COMMIT;
