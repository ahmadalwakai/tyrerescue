-- iOS click identifiers and the visitor's ad_user_data consent, so paid
-- bookings can be attributed and offline conversions honour consent.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS gbraid varchar(255);
--> statement-breakpoint
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS wbraid varchar(255);
--> statement-breakpoint
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS ad_user_data_consent varchar(10);
--> statement-breakpoint
-- Anonymous daily counters for each booking-wizard step (no personal data).
CREATE TABLE IF NOT EXISTS booking_funnel_daily (
  day date NOT NULL,
  step varchar(40) NOT NULL,
  booking_type varchar(20) NOT NULL DEFAULT 'unknown',
  event varchar(20) NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, step, booking_type, event)
);
