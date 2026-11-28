-- Additive aggregate storage. No customer/device identities or API credentials.
CREATE TABLE IF NOT EXISTS app_store_download_days (
  app_id varchar(30) NOT NULL,
  report_date date NOT NULL,
  first_time_downloads integer NOT NULL CONSTRAINT app_store_download_days_nonnegative CHECK (first_time_downloads >= 0),
  processing_date date NOT NULL,
  instance_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app_id, report_date)
);

CREATE TABLE IF NOT EXISTS app_store_download_sync (
  app_id varchar(30) PRIMARY KEY,
  payload jsonb,
  processed_instance_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  next_sync_at timestamptz,
  lease_token varchar(36),
  lease_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
