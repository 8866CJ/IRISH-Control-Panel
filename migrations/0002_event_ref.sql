-- Who made each scoring change: the ref's number and position (e.g. "Ref 3 · Red HUB"),
-- "Head Ref" for head ref panel edits. NULL for events logged before this column existed.
ALTER TABLE match_event ADD COLUMN ref TEXT;
