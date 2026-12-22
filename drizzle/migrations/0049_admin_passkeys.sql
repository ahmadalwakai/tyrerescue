-- Apply by hand before deploying passkey sign-in for the Assisted Chat admin
-- app. Two new tables and nothing else: no existing table or row is touched,
-- and every statement can be run again safely.
-- A passkey signs in only while its staff_session_version equals the user's,
-- so a password change, reset or suspension ends it without a delete here.
-- The credential id and the COSE public key are base64url text.
CREATE TABLE IF NOT EXISTS admin_passkeys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id varchar(1024) NOT NULL UNIQUE,
  public_key text NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  aaguid varchar(36),
  backup_eligible boolean NOT NULL DEFAULT false,
  backed_up boolean NOT NULL DEFAULT false,
  name varchar(80) NOT NULL,
  staff_session_version integer NOT NULL,
  created_session_id uuid REFERENCES admin_device_sessions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  last_used_at timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS admin_passkeys_user_idx ON admin_passkeys(user_id);
--> statement-breakpoint
-- Single-use WebAuthn challenges, five minutes each. A sign-in challenge
-- belongs to nobody yet; a registration challenge is bound to the admin and
-- the device session that asked for it, and its text is followed by "." and
-- the staff_session_version it was issued under. Expired rows are removed by
-- the next insert, so there is no cleanup job.
CREATE TABLE IF NOT EXISTS admin_passkey_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose varchar(16) NOT NULL,
  challenge varchar(64) NOT NULL UNIQUE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  device_session_id uuid REFERENCES admin_device_sessions(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT admin_passkey_challenges_purpose_check CHECK (purpose IN ('register', 'login'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS admin_passkey_challenges_expires_idx ON admin_passkey_challenges(expires_at);
