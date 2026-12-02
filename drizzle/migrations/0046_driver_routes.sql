-- Day routes for scheduled bookings: an admin groups a day's scheduled jobs
-- into an ordered list per driver. Additive only; no existing table changes.
CREATE TABLE IF NOT EXISTS driver_routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  route_date date NOT NULL,
  driver_id uuid REFERENCES drivers(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'draft',
  assigned_at timestamptz,
  assigned_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT driver_routes_status_check CHECK (status IN ('draft', 'assigned'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS driver_routes_date_idx ON driver_routes (route_date);
--> statement-breakpoint
-- A driver has at most one route per day.
CREATE UNIQUE INDEX IF NOT EXISTS driver_routes_one_per_driver_day
  ON driver_routes (route_date, driver_id) WHERE driver_id IS NOT NULL;
--> statement-breakpoint
-- A booking is a stop on at most one route, so it is the primary key.
CREATE TABLE IF NOT EXISTS driver_route_stops (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  route_id uuid NOT NULL REFERENCES driver_routes(id) ON DELETE CASCADE,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS driver_route_stops_route_idx ON driver_route_stops (route_id, position);
