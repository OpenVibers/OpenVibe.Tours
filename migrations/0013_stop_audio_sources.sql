-- phase: expand
-- Sourced narration for a route stop (plan 228). Audio stays optional: a stop is "ready" only with media shared under
-- an open licence, its credit, its source page and a full text version, the same rules server/places/stop-audio.js
-- applies before a write. A "none" stop carries no audio fields at all. Every existing stop is "none" with none of the
-- new columns set, so the check holds for old rows and for N-1 code, which only writes "none".
ALTER TABLE tours_route_stops ADD COLUMN audio_licence text;
ALTER TABLE tours_route_stops ADD COLUMN audio_credit text;
ALTER TABLE tours_route_stops ADD COLUMN audio_source_url text;
ALTER TABLE tours_route_stops ADD COLUMN audio_transcript text;
ALTER TABLE tours_route_stops ADD CONSTRAINT tours_route_stops_audio_sourced CHECK (
    (audio_status = 'none' AND audio_licence IS NULL AND audio_credit IS NULL AND audio_source_url IS NULL
        AND audio_transcript IS NULL)
    OR (audio_status = 'ready'
        AND audio_licence ~* '^(CC0( 1\.0)?|PDM|Public domain|CC BY(-SA)? [1-4]\.0)$'
        AND audio_credit IS NOT NULL AND length(btrim(audio_credit)) BETWEEN 1 AND 200
        AND audio_source_url ~ '^https://'
        AND audio_transcript IS NOT NULL AND length(btrim(audio_transcript)) BETWEEN 1 AND 20000));
