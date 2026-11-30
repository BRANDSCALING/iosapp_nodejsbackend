-- Admin portal (30 Nov 2026, Munawar): super admins add other admins, and each new admin
-- sets their own password from an emailed link. support@brandscaling.co.uk is the first super
-- admin (Munawar's choice). The link is single-use and lasts 7 days; only its hash is kept.
CREATE TABLE IF NOT EXISTS admin_invite (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id    uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_invite_admin_idx ON admin_invite (admin_id);
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS password_set_at timestamptz;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS invited_by uuid;
-- the first super admin; no usable password until the emailed link is used
INSERT INTO admin_users (email, password_hash, name, role, is_active)
VALUES ('support@brandscaling.co.uk', '!unset', 'Brandscaling Support', 'super_admin', TRUE)
ON CONFLICT (email) DO UPDATE SET role = 'super_admin', is_active = TRUE;
