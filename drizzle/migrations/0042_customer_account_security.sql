-- Apply before deploying customer account controls. Version zero preserves
-- pre-migration sessions until the first account security action revokes them.
ALTER TABLE users ADD COLUMN IF NOT EXISTS customer_session_version integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS customer_suspended_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS customer_suspension_reason varchar(500);
--> statement-breakpoint
ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS email varchar(255);
--> statement-breakpoint
ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS session_version integer;
--> statement-breakpoint
ALTER TABLE email_verification_tokens ADD COLUMN IF NOT EXISTS email varchar(255);
--> statement-breakpoint
ALTER TABLE email_verification_tokens ADD COLUMN IF NOT EXISTS session_version integer;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS customer_email_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash varchar(64) NOT NULL UNIQUE,
  previous_email varchar(255) NOT NULL,
  new_email varchar(255) NOT NULL,
  session_version integer NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_email_changes_user_idx ON customer_email_changes(user_id);
--> statement-breakpoint
ALTER TABLE customer_push_tokens ADD COLUMN IF NOT EXISTS customer_session_version integer;
--> statement-breakpoint
ALTER TABLE customer_live_activities ADD COLUMN IF NOT EXISTS owner_user_id uuid REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE customer_live_activities ADD COLUMN IF NOT EXISTS customer_session_version integer;
--> statement-breakpoint
-- Bind legacy account activities to generation zero before controls can revoke
-- them; new guest activities can continue to use their booking capability.
UPDATE customer_live_activities a SET owner_user_id = b.user_id, customer_session_version = 0
FROM bookings b WHERE a.booking_id = b.id AND b.user_id IS NOT NULL
  AND a.owner_user_id IS NULL AND a.customer_session_version IS NULL;
