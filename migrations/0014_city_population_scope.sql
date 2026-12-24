-- phase: expand
-- What a city's population covers, from its Wikidata type (P31): 'city', or 'municipality' for a Chinese
-- direct-administered municipality or prefecture-level city, whose count spans rural counties too (12-23, card 39;
-- note #2418: Qingdao's label was written by hand). NULL on rows stored before this: the page then names no scope.
ALTER TABLE tours_cities ADD COLUMN population_scope text
    CONSTRAINT tours_cities_population_scope CHECK (population_scope IS NULL OR population_scope IN ('city', 'municipality'));
