'use strict';

/**
 * The trip diary's one source of truth about a Media item (plan 227): OpenVibe.Media's own answer, never a guess from
 * whether a public URL happens to load.
 *
 *   POST {OV_MEDIA_INTERNAL_URL}/internal/objects/lookup        (loopback; Tours' service token, audience
 *        { refs: [{ kind: 'photo'|'clip', id }] }                openvibe.media, capability media.object.lookup)
 *   →    { items: [{ kind, id, found, type, owner_subject, audience }] }
 *
 * `type` is what Media says the item is (photo or clip), `owner_subject` who owns it (usr_…), `audience` who Media
 * shows it to (public | link | people | private). An item may sit on a trip, or be shown to others there, only when
 * Media answers that it is that type, owned by the entry's author, and open to anyone with the link (public or link).
 *
 * verdicts(refs) answers { state: 'answered', of(kind, id, author) → 'ok' | 'withdrawn' } when Media answered every
 * ref, else { state: 'unavailable' }. 'withdrawn' is Media's authoritative no (not found, deleted, another type,
 * another owner, a narrower audience); 'unavailable' (no lookup configured, no token, a timeout, a non-200, an answer
 * that does not cover every ref or that Tours cannot read) changes nothing and lets nothing through.
 *
 * Until Media serves this route and OV_MEDIA_INTERNAL_URL names it, the diary stays off (config.diary.enabled).
 */
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const KINDS = new Set(['photo', 'clip']);
const AUDIENCES = new Set(['public', 'link', 'people', 'private']);
const OPEN = new Set(['public', 'link']);
const BATCH = 100;

function createDiaryMedia({ config, fetchImpl = globalThis.fetch, tokenClient = null, log = console }) {
    const base = String((config.diary && config.diary.lookupUrl) || '').replace(/\/+$/, '');
    let tokens = tokenClient;
    function tokenSource() {
        if (!tokens) {
            const { createServiceTokenClient } = require('openvibe-sdk/auth');
            tokens = createServiceTokenClient({
                tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
                clientSecret: config.oauth.clientSecret, audience: 'openvibe.media', scope: 'media.object.lookup', fetch: fetchImpl,
            });
        }
        return tokens;
    }

    /** One batch: a Map of `kind:id` → Media's item, or null when Media did not give a full, readable answer. */
    async function ask(refs) {
        let res;
        try {
            res = await fetchImpl(`${base}/internal/objects/lookup`, {
                method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(await tokenSource().authHeaders()) },
                body: JSON.stringify({ refs: refs.map((r) => ({ kind: r.kind, id: r.id })) }),
            });
        } catch (err) {
            log.warn(`[Tours diary] Media lookup failed: ${err && err.message}`);
            return null;
        }
        if (res.status === 401) tokenSource().invalidate();
        if (res.status !== 200) { log.warn(`[Tours diary] Media lookup answered ${res.status}`); return null; }
        let body;
        try { body = await res.json(); } catch { return null; }
        if (!body || !Array.isArray(body.items)) return null;
        const items = new Map();
        for (const it of body.items) {
            if (!it || !KINDS.has(it.kind) || typeof it.id !== 'string') return null;
            if (it.found === true && (!KINDS.has(it.type) || !SUBJECT_RE.test(String(it.owner_subject || '')) || !AUDIENCES.has(it.audience))) return null;
            if (it.found !== true && it.found !== false) return null;
            items.set(`${it.kind}:${it.id}`, it);
        }
        return refs.every((r) => items.has(`${r.kind}:${r.id}`)) ? items : null;
    }

    async function verdicts(refs) {
        if (!base) return { state: 'unavailable' };
        const unique = [...new Map(refs.map((r) => [`${r.kind}:${r.id}`, { kind: r.kind, id: r.id }])).values()];
        const all = new Map();
        for (let i = 0; i < unique.length; i += BATCH) {
            const got = await ask(unique.slice(i, i + BATCH));
            if (!got) return { state: 'unavailable' };
            for (const [k, v] of got) all.set(k, v);
        }
        return {
            state: 'answered',
            of(kind, id, author) {
                const it = all.get(`${kind}:${id}`);
                if (!it) return 'unavailable';
                const ok = it.found === true && it.type === kind && it.owner_subject === author && OPEN.has(it.audience);
                return ok ? 'ok' : 'withdrawn';
            },
        };
    }

    return { verdicts, configured: Boolean(base) };
}

module.exports = { createDiaryMedia };
