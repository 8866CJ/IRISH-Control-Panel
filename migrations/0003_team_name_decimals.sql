-- Auto-created teams were named "Team 8866.0" (D1 bound the number as REAL). Drop the ".0".
UPDATE team SET name = 'Team ' || number WHERE name = 'Team ' || number || '.0';
