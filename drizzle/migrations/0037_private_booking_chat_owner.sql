-- A private booking thread belongs to its original recipient, independently of
-- assignment and read subscriptions. No FK: account deletion must preserve the
-- original identity rather than promote a surviving, possibly stale subscriber.
ALTER TABLE booking_conversations ADD COLUMN IF NOT EXISTS private_driver_user_id uuid;
--> statement-breakpoint
DO $$ BEGIN
  -- Backfill only once, before the write-once guard exists. A later rerun must
  -- never bind an ambiguous legacy thread after participants have changed.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'booking_private_chat_owner_guard'
    AND tgrelid = 'booking_conversations'::regclass AND NOT tgisinternal) THEN
    UPDATE booking_conversations c SET private_driver_user_id = original.user_id
    FROM (
      SELECT c0.id, min(p.user_id::text)::uuid AS user_id
      FROM booking_conversations c0
      JOIN conversation_participants p ON p.conversation_id = c0.id AND p.role = 'driver'
        AND p.joined_at = c0.created_at
      WHERE c0.booking_id IS NOT NULL AND c0.channel = 'admin_driver'
      GROUP BY c0.id HAVING count(DISTINCT p.user_id) = 1
    ) original
    WHERE c.id = original.id AND c.private_driver_user_id IS NULL;
    -- Exact transaction timestamps prove the recipient joined at creation.
    -- Late/missing/multiple original recipients remain NULL and admin-only:
    -- the original account may already have been deleted, leaving a polluted
    -- replacement participant. Do not guess ownership from the survivor.
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_booking_private_chat_owner() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.private_driver_user_id IS DISTINCT FROM NEW.private_driver_user_id THEN
      RAISE EXCEPTION 'Private conversation ownership is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.booking_id IS NOT NULL AND OLD.channel = 'admin_driver'
      AND (OLD.booking_id IS DISTINCT FROM NEW.booking_id OR OLD.channel IS DISTINCT FROM NEW.channel) THEN
      RAISE EXCEPTION 'Private conversation scope is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.booking_id IS NOT NULL AND NEW.channel = 'admin_driver' AND NEW.private_driver_user_id IS NULL THEN
    RAISE EXCEPTION 'Private booking conversations require an owner' USING ERRCODE = '23514';
  END IF;
  IF NEW.private_driver_user_id IS NOT NULL AND (NEW.booking_id IS NULL OR NEW.channel <> 'admin_driver') THEN
    RAISE EXCEPTION 'Private owner requires a private booking conversation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'booking_private_chat_owner_guard'
    AND tgrelid = 'booking_conversations'::regclass AND NOT tgisinternal) THEN
    CREATE TRIGGER booking_private_chat_owner_guard BEFORE INSERT OR UPDATE ON booking_conversations
      FOR EACH ROW EXECUTE FUNCTION guard_booking_private_chat_owner();
  END IF;
END $$;
