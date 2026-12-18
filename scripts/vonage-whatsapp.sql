-- Additive, repeatable: WhatsApp messages on our number (0131 287 7618), through
-- the Vonage Messages API. A new table; nothing existing is touched.
-- Customers write in (inbound); staff answer from Assisted Chat (outbound).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Vonage's id for the message: an inbound one can arrive twice, and status
  -- updates for an outbound one find it by this.
  message_uuid varchar(64) UNIQUE,
  direction varchar(8) NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  -- The customer's WhatsApp number, E.164 digits.
  contact_number varchar(32) NOT NULL,
  -- The name on the customer's WhatsApp profile, as Vonage passes it on.
  contact_name varchar(120),
  -- text, image, audio, video, file, location or other.
  kind varchar(16) NOT NULL,
  -- What Vonage called it (sticker, reaction, reply, ...), for kinds we show as "other".
  vonage_type varchar(32),
  -- The text, or a photo's or file's caption.
  body text,
  media_url text,
  location_lat double precision,
  location_lng double precision,
  location_name text,
  location_address text,
  -- received (inbound); submitted, delivered, read, rejected or undeliverable (outbound).
  status varchar(16) NOT NULL,
  error text,
  -- The admin who sent an outbound message.
  sent_by_id uuid,
  sent_by_name varchar(120),
  -- When the customer sent it (inbound) or we sent it (outbound).
  sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status_at timestamptz,
  -- When staff opened the conversation after it came in.
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS whatsapp_messages_contact_idx ON whatsapp_messages (contact_number, sent_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_messages_unread_idx ON whatsapp_messages (contact_number) WHERE direction = 'inbound' AND read_at IS NULL;

-- A photo, voice note or file a customer sent, copied as it comes in: Vonage keeps
-- it only 48 hours. Files over 8 MB are not copied (they play from Vonage while it has them).
CREATE TABLE IF NOT EXISTS whatsapp_media (
  message_id uuid PRIMARY KEY REFERENCES whatsapp_messages (id) ON DELETE CASCADE,
  content_type varchar(120) NOT NULL,
  size_bytes integer NOT NULL,
  bytes bytea NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

COMMIT;
