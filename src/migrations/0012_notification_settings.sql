-- Settings · Notifications (BS-AI-009 §6, 22 Dec 2026, Munawar): the two switches above
-- the per-event table — quiet hours (hold push 21:00–08:00, deliver at 08:00) and group
-- bundling (more than three messages in an hour arrive as one). Both default ON: that is
-- the behaviour the page describes before any choice is made.
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_quiet_hours  boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_group_bundle boolean NOT NULL DEFAULT true;
