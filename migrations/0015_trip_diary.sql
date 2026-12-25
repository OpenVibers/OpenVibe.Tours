-- phase: expand
-- A trip's diary (plan 227): a traveler's own Media photo or clip on one stop of a trip. An entry is its author's
-- alone until they share it (shared = true), and then only people who can already open the trip see it: sharing an
-- entry never changes who can open the trip. Removing it (or the stop) removes it for everyone. Only the Media id is
-- kept; the bytes stay on Media, whose own answer (type, owner, audience) decides whether an entry may be added or
-- shown to others. `version` grows with every share change, so a share decided on an older state never lands.
-- Each author's entries are their own: two people may hold the same Media item on a stop without seeing each other.
CREATE TABLE tours_trip_media (
    id             text COLLATE "C" PRIMARY KEY,                -- tdm_ + ULID
    trip_id        text COLLATE "C" NOT NULL,
    place_id       text COLLATE "C" NOT NULL,
    author_subject text COLLATE "C" NOT NULL,                   -- usr_…; never a token
    media_kind     text COLLATE "C" NOT NULL,                   -- photo (/o/<id>) | clip (/c/<id>)
    media_id       text COLLATE "C" NOT NULL,
    caption        text,
    shared         boolean NOT NULL DEFAULT false,
    version        integer NOT NULL DEFAULT 0,
    added_at       timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (trip_id, place_id) REFERENCES tours_trip_places (trip_id, place_id) ON DELETE CASCADE,
    CONSTRAINT tours_trip_media_unique UNIQUE (trip_id, place_id, author_subject, media_kind, media_id),
    CONSTRAINT tours_trip_media_id CHECK (id ~ '^tdm_[0-9A-HJKMNP-TV-Z]{26}$'),
    CONSTRAINT tours_trip_media_author CHECK (author_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$'),
    CONSTRAINT tours_trip_media_kind CHECK (media_kind IN ('photo', 'clip')),
    CONSTRAINT tours_trip_media_ref CHECK (media_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    CONSTRAINT tours_trip_media_caption CHECK (caption IS NULL OR length(caption) <= 300)
);
CREATE INDEX tours_trip_media_trip ON tours_trip_media (trip_id, added_at);
CREATE INDEX tours_trip_media_author ON tours_trip_media (author_subject);
