'use strict';

/**
 * The trip diary's rules (plan 227), shared by the API (/api/v1/trips/:slug/media) and the trip page's forms, so the
 * two can never disagree about who sees what. Off unless TOURS_DIARY and OV_MEDIA_INTERNAL_URL (config.diary.enabled).
 *
 * Only an id on Media is kept. Whether an item may go on a trip, or be shown to others there, is Media's own answer
 * (server/diary-media.js): that type, owned by the entry's author, open to anyone with the link. Media is asked only
 * after Tours has decided the person may act here, so Tours never answers questions about items for strangers.
 * Every action answers { ok: true, entry? } or a store refusal { ok: false, status, code, message }.
 */
const refusal = (status, code, message) => ({ ok: false, status, code, message });
const WITHDRAWN = refusal(410, 'tours.media_withdrawn', 'OpenVibe.Media does not show that photo or clip to others as yours, so it cannot be shown on a trip.');
const UNAVAILABLE = refusal(503, 'tours.media_unavailable', 'OpenVibe.Media did not answer; nothing changed. Try again shortly.');

function createDiary({ config, store, diaryMedia }) {
    const mediaUrl = (kind, id) => `${config.media.url}/${kind === 'clip' ? 'c' : 'o'}/${encodeURIComponent(id)}`;
    const wire = (row, subject) => ({ ...store.wireDiary(row, subject), media_url: mediaUrl(row.media_kind, row.media_id) });

    function mediaRef(raw) {
        let u; let base;
        try { u = new URL(String(raw || '')); base = new URL(config.media.url); } catch { return null; }
        if (u.origin !== base.origin || u.search || u.hash || u.username || u.password) return null;
        const m = /^\/(o|c)\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
        return m ? { kind: m[1] === 'c' ? 'clip' : 'photo', id: m[2] } : null;
    }
    /** Media's verdict on one item for one author: 'ok', 'withdrawn' (Media's authoritative no) or 'unavailable'. */
    async function mediaVerdict(kind, id, author) {
        const v = await diaryMedia.verdicts([{ kind, id }]);
        return v.state === 'answered' ? v.of(kind, id, author) : 'unavailable';
    }
    const notOk = (state) => (state === 'withdrawn' ? WITHDRAWN : UNAVAILABLE);

    /**
     * The diary a viewer who can open the trip sees. Their own entries always; another person's shared entry only
     * while Media still says it is that author's and open to others. An entry Media has withdrawn stops being shared
     * (its row stays, private to its author). When Media does not answer, others' entries are left out (checked:
     * false) and nothing is changed. Rows keep author_subject; wire() drops it.
     */
    async function visible(tripId, subject) {
        const rows = await store.tripDiary(tripId, subject);
        const shared = rows.filter((e) => e.shared);
        if (!shared.length) return { rows, checked: true };
        const v = await diaryMedia.verdicts(shared.map((e) => ({ kind: e.media_kind, id: e.media_id })));
        if (v.state !== 'answered') return { rows: rows.filter((e) => e.author_subject === subject), checked: false };
        const withdrawn = shared.filter((e) => v.of(e.media_kind, e.media_id, e.author_subject) !== 'ok');
        if (withdrawn.length) await store.withdrawTripMedia(withdrawn.map((e) => ({ id: e.id, version: e.version })));
        // Read again after Media answered: an entry made private or taken off while Media was asked is not shown, and
        // another's entry is shown only if it was one Media just allowed.
        const allowed = new Set(shared.filter((e) => !withdrawn.includes(e)).map((e) => e.id));
        const now = await store.tripDiary(tripId, subject);
        return { rows: now.filter((e) => e.author_subject === subject || (e.shared && allowed.has(e.id))), checked: true };
    }

    /** Put the viewer's Media item on a stop. Private unless `shared` is true. */
    async function add({ viewer, slug, placeId, mediaLink, caption = null, shared = false }) {
        if (!placeId) return refusal(400, 'tours.invalid', 'place_id: is required');
        const ref = mediaRef(mediaLink);
        if (!ref) return refusal(400, 'tours.invalid', `media_url: must be a photo (${config.media.url}/o/<id>) or clip (${config.media.url}/c/<id>) link`);
        if (caption != null && String(caption).length > 300) return refusal(400, 'tours.invalid', 'caption: at most 300 characters');
        // May this person put something on this stop at all? Decided before Media is asked anything.
        const target = await store.diaryTarget({ viewer, slug, placeId: String(placeId), kind: ref.kind, mediaId: ref.id });
        if (!target.ok) return target;
        const state = await mediaVerdict(ref.kind, ref.id, viewer.subject);
        if (state !== 'ok') return notOk(state);
        const out = await store.addTripMedia({ viewer, slug, placeId: String(placeId), kind: ref.kind, mediaId: ref.id, caption, shared: shared === true });
        return out.ok ? { ok: true, entry: { ...out.entry, media_url: mediaUrl(out.entry.kind, out.entry.media_id) } } : out;
    }

    /** The author's explicit share choice. A share asks Media again and lands only on the version it read. */
    async function share({ viewer, slug, id, shared }) {
        let version = null;
        if (shared) {
            // Only the author's own entry is checked with Media; anything else is answered without asking.
            const entry = await store.diaryEntry(viewer, slug, id);
            if (!entry) return refusal(404, 'tours.diary_not_found', 'no such entry');
            if (entry.author_subject !== viewer.subject) return refusal(403, 'tours.diary_author', 'only the person who added it can share it');
            // Only on a trip they can still edit: a viewer, or somebody taken off the trip, may unshare but not share.
            if (store.shareRefusal(entry)) return store.shareRefusal(entry);
            version = Number(entry.version);
            const state = await mediaVerdict(entry.media_kind, entry.media_id, viewer.subject);
            // Withdrawn on Media: the entry stops being shared and stays the author's, private. Media silent: no change.
            if (state === 'withdrawn') await store.withdrawTripMedia([{ id: entry.id, version }]);
            if (state !== 'ok') return notOk(state);
        }
        const out = await store.shareTripMedia({ viewer, slug, id, shared, version });
        return out.ok ? { ok: true, entry: { ...out.entry, media_url: mediaUrl(out.entry.kind, out.entry.media_id) } } : out;
    }

    const remove = ({ viewer, slug, id }) => store.removeTripMedia({ viewer, slug, id });

    return {
        get enabled() { return Boolean(config.diary && config.diary.enabled); },
        mediaUrl, wire, visible, add, share, remove,
    };
}

module.exports = { createDiary };
