-- Apply before enabling CUSTOMER_PUSH_OUTBOX_ENABLED. Defaults preserve older apps.
ALTER TABLE customer_push_tokens ADD COLUMN IF NOT EXISTS notification_version integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS customer_push_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key varchar(64) NOT NULL,
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  push_token_id uuid NOT NULL REFERENCES customer_push_tokens(id) ON DELETE CASCADE,
  recipient_user_id uuid,
  booking_owner_id uuid,
  subscription_id uuid,
  expected_driver_id uuid,
  status_revision uuid,
  booking_updated_at timestamptz,
  notification_status varchar(40) NOT NULL,
  payload jsonb NOT NULL,
  state varchar(24) NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  receipt_attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT NOW(),
  expires_at timestamptz NOT NULL,
  lease_token uuid,
  lease_until timestamptz,
  ticket_id varchar(200),
  ticket_at timestamptz,
  last_error_code varchar(80),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_push_outbox_state_check CHECK
    (state IN ('pending', 'receipt_pending', 'provider_accepted', 'failed', 'expired', 'suppressed', 'receipt_unknown'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS customer_push_outbox_event_device_idx ON customer_push_outbox(event_key, push_token_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS customer_push_outbox_due_idx ON customer_push_outbox(state, available_at);
