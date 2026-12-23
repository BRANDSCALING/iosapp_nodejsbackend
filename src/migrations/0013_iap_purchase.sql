-- 0013 — In-app purchases (23 Dec 2026). One row per store transaction, recorded by the
-- app after an App Store / Play Store purchase of the Advanced Report completes.
-- transaction_id is UNIQUE so one store receipt can never unlock a second account.
-- receipt holds the raw proof (iOS: the StoreKit 2 signed-transaction JWS; Android: the
-- Play purchase token) so purchases can be re-verified server-side once store API
-- credentials (App Store Server API key / Play service account) are set up; verified
-- stays false until that re-verification runs.
CREATE TABLE IF NOT EXISTS iap_purchase (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL,
  platform       text NOT NULL CHECK (platform IN ('ios','android')),
  product_id     text NOT NULL,
  transaction_id text NOT NULL UNIQUE,
  receipt        text,
  verified       boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS iap_purchase_user_idx ON iap_purchase (user_id);
