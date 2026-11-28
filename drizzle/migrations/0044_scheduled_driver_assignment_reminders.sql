-- One durable notification event for each appointment time. Rescheduling gets
-- a new event; overlapping cron runs must claim the same event atomically.
CREATE TABLE IF NOT EXISTS admin_scheduled_driver_reminders (
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  scheduled_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_id uuid,
  lease_until timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT NOW(),
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (booking_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS admin_scheduled_driver_reminders_pending_idx
  ON admin_scheduled_driver_reminders (next_attempt_at) WHERE state <> 'sent';
