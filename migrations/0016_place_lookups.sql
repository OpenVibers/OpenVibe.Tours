-- phase: expand
-- A place search remembers its answer, like tours_city_lookup does for cities: the same name asked again is answered
-- from the stored place (or "none") until it expires, without a new Nominatim search or photo lookup. A place that is
-- removed takes its lookups with it, so the next search asks again.
CREATE TABLE IF NOT EXISTS tours_place_lookup (
    query      text COLLATE "C" PRIMARY KEY,
    place_id   text COLLATE "C" REFERENCES tours_places(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
-- When a place with a Wikidata item or Wikipedia tag was last checked for an English Wikipedia guide and none was
-- found, so its page does not ask Wikidata again on every view (it asks again after a week, as photo_tried_at does).
-- guide_tried_for is the Wikipedia tag and Wikidata item that check was for: a place refreshed with another tag or
-- item is checked at once, not a week later.
ALTER TABLE tours_places ADD COLUMN IF NOT EXISTS guide_tried_at timestamptz;
ALTER TABLE tours_places ADD COLUMN IF NOT EXISTS guide_tried_for text;
