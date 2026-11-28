-- Customer feedback is private and belongs to the service record, not the
-- public testimonials feed. A booking can have only one current response.
CREATE TABLE IF NOT EXISTS customer_service_feedback (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  rating integer NOT NULL,
  comment varchar(1000) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_service_feedback_rating_check CHECK (rating BETWEEN 1 AND 5)
);
