-- phase: expand
-- Sourced narration for a route stop (plan 228). Audio stays optional: a stop is "ready" only with media shared under
-- an open licence, its credit, its source page and a full text version. Every existing stop is "none", so the check
-- holds for old rows and for N-1 code, which only writes "none".
ALTER TABLE tours_route_stops ADD COLUMN audio_licence text;
ALTER TABLE tours_route_stops ADD COLUMN audio_credit text;
ALTER TABLE tours_route_stops ADD COLUMN audio_source_url text;
ALTER TABLE tours_route_stops ADD COLUMN audio_transcript text;
ALTER TABLE tours_route_stops ADD CONSTRAINT tours_route_stops_audio_sourced CHECK (
    audio_status = 'none'
    OR (audio_licence IS NOT NULL AND audio_credit IS NOT NULL AND audio_source_url ~ '^https://'
        AND audio_transcript IS NOT NULL AND length(audio_transcript) > 0));
