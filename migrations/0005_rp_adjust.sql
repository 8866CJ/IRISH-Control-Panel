-- Rankings are now rebuilt from the match table every time a score changes.
-- rp_adjust keeps a hand edit from the admin page on top of what matches earned.
ALTER TABLE team_ranking ADD COLUMN rp_adjust INTEGER NOT NULL DEFAULT 0;
