-- Admin portal (30 Nov 2026, Munawar):
-- 1. What each admin may do. NULL keeps an older admin account's existing access; a super
--    admin can always do everything. Keys: members_delete, members_reset, workbooks_manage.
-- 2. A record of what every admin did (deleted whom, reset whom, uploaded or deleted which
--    workbook, added or changed which admin, signed in). Append-only; never edited.
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS permissions jsonb;
CREATE TABLE IF NOT EXISTS admin_audit (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id     uuid,
  admin_email  text,
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  target_label text,
  details      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit (created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_target_idx ON admin_audit (target_type, target_id);
