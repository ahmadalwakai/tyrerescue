-- The switch for the evening run that drafts the next day's routes. One row,
-- off until an admin turns it on. Additive only; no existing table changes.
CREATE TABLE IF NOT EXISTS route_planner_settings (
  id integer PRIMARY KEY DEFAULT 1,
  auto_plan_enabled boolean NOT NULL DEFAULT false,
  last_run_at timestamptz,
  last_run_date date,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT route_planner_settings_single_row CHECK (id = 1)
);
