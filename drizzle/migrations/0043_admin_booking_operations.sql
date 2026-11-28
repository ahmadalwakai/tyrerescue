-- Separate operator responsibility from the driver's job assignment.
-- Activation is recorded once to avoid paging staff for historical bookings.
CREATE TABLE IF NOT EXISTS admin_booking_operation_settings (
  singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  activated_at timestamptz NOT NULL DEFAULT NOW(),
  response_minutes integer NOT NULL DEFAULT 2 CHECK (response_minutes BETWEEN 1 AND 60)
);
INSERT INTO admin_booking_operation_settings (singleton) VALUES (TRUE) ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS admin_booking_operations (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  claimed_at timestamptz,
  response_due_at timestamptz,
  escalated_at timestamptz,
  escalation_token uuid,
  escalation_lease_until timestamptz,
  escalation_attempts integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS admin_booking_operations_due_idx
ON admin_booking_operations(response_due_at)
WHERE owner_user_id IS NULL AND escalated_at IS NULL;
