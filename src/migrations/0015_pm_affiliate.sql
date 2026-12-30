-- 0015 — Property Masters: each book carries its author's universal affiliate identity
-- (30 Dec 2026, Munawar). The same affiliate id/name the business uses everywhere (GHL
-- included) rides on the book, goes into the Buy link to the checkout, and shows in the
-- admin's numbers — so commission lands on the affiliate, not just a book code.
ALTER TABLE pm_book ADD COLUMN IF NOT EXISTS affiliate_id text;
ALTER TABLE pm_book ADD COLUMN IF NOT EXISTS affiliate_name text;
