-- Addresses belong to one customer, independently of their past bookings.
-- A finite set of unique owner slots makes the 20-address limit concurrency-safe.
CREATE TABLE IF NOT EXISTS customer_saved_addresses (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot integer NOT NULL,
  label varchar(40) NOT NULL,
  address_line varchar(500) NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_saved_addresses_slot_check CHECK (slot BETWEEN 1 AND 20),
  CONSTRAINT customer_saved_addresses_lat_check CHECK (lat BETWEEN -90 AND 90),
  CONSTRAINT customer_saved_addresses_lng_check CHECK (lng BETWEEN -180 AND 180),
  CONSTRAINT customer_saved_addresses_label_check CHECK (length(trim(label)) BETWEEN 1 AND 40),
  CONSTRAINT customer_saved_addresses_address_check CHECK (length(trim(address_line)) BETWEEN 5 AND 500)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS customer_saved_addresses_owner_slot_idx
  ON customer_saved_addresses(user_id, slot);
--> statement-breakpoint
-- Account deletion retains a tombstone user for financial foreign keys. Use a
-- VOLATILE trigger so cleanup reads a fresh snapshot after any concurrent
-- address insert that held the owner row lock has finished.
CREATE OR REPLACE FUNCTION clear_customer_saved_addresses_on_role_change()
RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  DELETE FROM customer_saved_addresses WHERE user_id = NEW.id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS customer_saved_addresses_role_cleanup ON users;
--> statement-breakpoint
CREATE TRIGGER customer_saved_addresses_role_cleanup
AFTER UPDATE OF role ON users
FOR EACH ROW
WHEN (OLD.role = 'customer' AND NEW.role IS DISTINCT FROM 'customer')
EXECUTE FUNCTION clear_customer_saved_addresses_on_role_change();
