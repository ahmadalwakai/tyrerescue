-- Apply before deploying staff access controls. Version zero keeps every
-- existing admin/driver session valid until the first password change, reset
-- or suspension of that account ends it. No existing row is rewritten.
ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_session_version integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_suspended_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_suspension_reason varchar(500);
--> statement-breakpoint
ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_suspended_by uuid REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
-- Each app device session records the generation it was issued under, so one
-- created while a password change or suspension commits is still refused.
ALTER TABLE admin_device_sessions ADD COLUMN IF NOT EXISTS staff_session_version integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE driver_device_sessions ADD COLUMN IF NOT EXISTS staff_session_version integer NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Browser push saved by a request still in flight during a password change
-- keeps the old generation and is never delivered.
ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS staff_session_version integer NOT NULL DEFAULT 0;
