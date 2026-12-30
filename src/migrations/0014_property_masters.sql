-- 0014 — Property Masters book tracking (30 Dec 2026, Fariza's 29 Dec huddle ruling).
-- 30 authors each get their own version of the book; every version's QR codes carry a
-- link whose code IS the attribution. The system answers exactly two questions: which
-- book a masterclass viewer came from, and whether they bought afterwards. Opens and
-- reads are deliberately not tracked. Every click is kept forever because the
-- commission rule (first click vs last click) is Fariza's open decision: the rule is
-- applied at purchase time from PM_ATTRIBUTION_RULE and can be re-run over the raw
-- clicks if she rules differently later.

-- One row per book version ("think of it as 30 books" — Fariza, 29 Dec)
CREATE TABLE IF NOT EXISTS pm_book (
  code        text PRIMARY KEY,
  author_name text NOT NULL,
  title       text NOT NULL DEFAULT 'Property Masters masterclass',
  -- "id" or "id/hash" for an unlisted video; the page builds the player URL from it
  vimeo_ref   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Every landing from a book link, forever (the attribution evidence)
CREATE TABLE IF NOT EXISTS pm_click (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_code  text NOT NULL REFERENCES pm_book(code),
  visitor_id uuid NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pm_click_visitor_idx ON pm_click (visitor_id, created_at);
CREATE INDEX IF NOT EXISTS pm_click_book_idx ON pm_click (book_code, created_at);

-- Furthest point watched per visitor per video (evidence for the attribution decision,
-- and Mashab's test asks for it; one row per visitor+video, only ever moves forward)
CREATE TABLE IF NOT EXISTS pm_watch (
  visitor_id uuid NOT NULL,
  book_code  text NOT NULL,
  vimeo_ref  text NOT NULL,
  seconds    int  NOT NULL DEFAULT 0,
  pct        int  NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (visitor_id, vimeo_ref)
);

-- A purchase reported back by GHL (or the built-in test checkout), attributed to a book
-- under the rule that was active at the time; raw keeps the whole payload so any future
-- rule can be re-applied
CREATE TABLE IF NOT EXISTS pm_purchase (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  visitor_id  uuid,
  email       text,
  book_code   text,
  rule        text,
  order_id    text,
  amount      text,
  raw         jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pm_purchase_book_idx ON pm_purchase (book_code);

-- The three test "books" for the 30 Dec proof-of-concept (Mashab's brief). The video is
-- a placeholder from the account until Munawar's test video is uploaded; swap it with
-- POST /m/api/set-video without a deploy.
INSERT INTO pm_book (code, author_name, title, vimeo_ref) VALUES
  ('guillaume', 'Guillaume', 'Property Masters masterclass — test', '1256499607'),
  ('fariza',    'Fariza',    'Property Masters masterclass — test', '1256499607'),
  ('simon',     'Simon',     'Property Masters masterclass — test', '1256499607')
ON CONFLICT (code) DO NOTHING;
