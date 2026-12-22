'use strict';

/**
 * Sourced narration for a route stop (plan 228). Audio is optional: a stop carries it only when the media is shared
 * under a licence that lets Tours pass it on (CC0, public domain, CC BY, CC BY-SA; never NC or ND), with its credit,
 * the page it comes from and a full text version for people who cannot or do not want to listen. Anything less stores
 * no audio, and the stop says so plainly. Nothing here calls a speech provider or assumes a synthetic voice.
 */
const LICENCE = /^(CC0(?: 1\.0)?|PDM|Public domain|CC BY(?:-SA)? [1-4]\.0)$/i;
const AUDIO_FILE = /\.(mp3|ogg|oga|opus|m4a|aac|wav|webm)$/i;

function httpsUrl(value) {
    try {
        const u = new URL(String(value || ''));
        return u.protocol === 'https:' && !u.username && !u.password ? u : null;
    } catch {
        return null;
    }
}

const text = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The stop's audio as Tours may store it, or null: no audio. */
function sharedStopAudio(audio) {
    if (!audio || typeof audio !== 'object') return null;
    const file = httpsUrl(audio.url);
    const source = httpsUrl(audio.sourceUrl);
    const licence = text(audio.licence, 40);
    const credit = text(audio.credit, 200);
    const transcript = text(audio.transcript, 4000);
    if (!file || !AUDIO_FILE.test(file.pathname) || !source || !LICENCE.test(licence) || !credit || !transcript) return null;
    return { url: file.href, sourceUrl: source.href, licence, credit, transcript };
}

module.exports = { sharedStopAudio };
