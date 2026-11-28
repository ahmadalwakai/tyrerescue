CREATE TABLE IF NOT EXISTS customer_live_activities (
  activity_id varchar(128) PRIMARY KEY,
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  push_token varchar(512) NOT NULL,
  environment varchar(10) NOT NULL CHECK (environment IN ('production', 'sandbox')),
  expires_at timestamptz NOT NULL,
  last_sent_at timestamptz,
  last_status varchar(40),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_live_activities_booking_idx ON customer_live_activities (booking_id);
