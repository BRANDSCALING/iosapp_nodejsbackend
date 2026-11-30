-- Admin portal (30 Nov 2026, Munawar): an admin can delete a member or a workbook now, or
-- schedule the deletion for a number of days later, cancellable until then (a safety window).
-- users.delete_by says who asked: 'member' (their own 14-day request, cancelled by signing in)
-- or 'admin' (cancelled only from the portal).
ALTER TABLE users     ADD COLUMN IF NOT EXISTS delete_by           text;
ALTER TABLE users     ADD COLUMN IF NOT EXISTS delete_scheduled_by uuid;
ALTER TABLE workbooks ADD COLUMN IF NOT EXISTS delete_after        timestamptz;
ALTER TABLE workbooks ADD COLUMN IF NOT EXISTS delete_scheduled_by uuid;
