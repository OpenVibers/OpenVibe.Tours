'use strict';

/**
 * Sourced narration for a route stop (plan 228). Audio is optional: a stop carries it only when the media is shared
 * under a licence that lets Tours pass it on (CC0, public domain, CC BY, CC BY-SA; never NC or ND), with its credit,
 * the page it comes from and a full text version for people who cannot or do not want to listen. Anything less stores
 * no audio, and the stop says so plainly. Nothing is cut to fit: a credit or text longer than Tours keeps is refused
 * whole, never stored shortened as if it were complete. Nothing here calls a speech provider or assumes a synthetic
 * voice. migrations/0013_stop_audio_sources.sql holds the database to the same rules.
 */
const LICENCE = /^(CC0(?: 1\.0)?|PDM|Public domain|CC BY(?:-SA)? [1-4]\.0)$/i;
const AUDIO_FILE = /\.(mp3|ogg|oga|opus|m4a|aac|wav|webm)$/i;
const MAX = { licence: 40, credit: 200, transcript: 20000 };

function httpsUrl(value) {
    try {
        const u = new URL(String(value || ''));
        return u.protocol === 'https:' && !u.username && !u.password ? u : null;
    } catch {
        return null;
    }
}

// The value with its whitespace tidied, or null when it is empty or longer than Tours keeps.
function whole(value, max) {
    const v = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return v && v.length <= max ? v : null;
}

/** The stop's audio as Tours may store it, or null: no audio. */
function sharedStopAudio(audio) {
    if (!audio || typeof audio !== 'object') return null;
    const file = httpsUrl(audio.url);
    const source = httpsUrl(audio.sourceUrl);
    const licence = whole(audio.licence, MAX.licence);
    const credit = whole(audio.credit, MAX.credit);
    const transcript = whole(audio.transcript, MAX.transcript);
    if (!file || !AUDIO_FILE.test(file.pathname) || !source || !licence || !LICENCE.test(licence) || !credit || !transcript) return null;
    return { url: file.href, sourceUrl: source.href, licence, credit, transcript };
}

/** The audio a stored stop row carries, checked again, or null. */
function storedStopAudio(row) {
    if (!row || row.audio_status !== 'ready') return null;
    return sharedStopAudio({
        url: row.audio_url, sourceUrl: row.audio_source_url, licence: row.audio_licence,
        credit: row.audio_credit, transcript: row.audio_transcript,
    });
}

/**
 * A stop's identity across refreshes: its title and its place to the metre. A routes run that brings the same stop
 * back (wherever it now sits in the walk) keeps the narration it had; a moved or renamed stop is a different stop.
 */
function stopKey(title, lat, lon) {
    return `${String(title)}\u0000${Number(lat).toFixed(5)}\u0000${Number(lon).toFixed(5)}`;
}

module.exports = { sharedStopAudio, storedStopAudio, stopKey, MAX };
