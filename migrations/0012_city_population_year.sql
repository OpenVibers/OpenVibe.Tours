-- phase: expand
-- The year a city's population was counted (Wikidata P1082's P585 qualifier), so a page says what its number covers and
-- when (12-16, UI note #1412: Mumbai's 12,442,373 sat under a 20 million metro figure with no scope or year).
ALTER TABLE tours_cities ADD COLUMN population_year smallint;
