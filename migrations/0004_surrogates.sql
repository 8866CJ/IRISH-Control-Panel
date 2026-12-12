-- Team numbers (comma separated) playing this qualification match as a SURROGATE:
-- they play, but the match gives them no ranking points (the schedule generator sets this).
ALTER TABLE match ADD COLUMN surrogates TEXT;
