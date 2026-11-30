/* ====================================================================
 *  AUDIO QUEUE MANAGER
 * ==================================================================== */
class AudioQueue extends Emitter {
    constructor(deps) {
        super();
        this.d = deps;
        this.tasks = new Map();
        this.running = 0;
        this.epoch = 0;
        this.seq = 0;
        this.dead = false;
    }
    get(id) { return this.tasks.get(id) || null; }
    _create(chunk, priority, force, index) {
        const t = {
            taskId: uid('task'), segmentId: chunk.seg.id, chunkId: chunk.id, chunkIndex: index == null ? -1 : index,
            text: chunk.text, lang: chunk.lang || 'en', status: 'pending', priority, attempts: 0, audioBlob: null, error: null,
            fromCache: false, duration: NaN, force: !!force, epoch: this.epoch, abort: null, timer: null, slot: false, seq: ++this.seq
        };
        this._newPromise(t);
        this.tasks.set(chunk.id, t);
        return t;
    }
    _newPromise(t) {
        t.promise = new Promise((res, rej) => { t.resolve = res; t.reject = rej; });
        t.promise.catch(() => {});
    }
    request(chunk, priority, opts) {
        opts = opts || {};
        priority = priority == null ? 1 : priority;
        let t = this.tasks.get(chunk.id);
        if (t && opts.force) { this.cancel(chunk.id); t = null; }
        if (t && t.status === 'cancelled') t = null;
        if (t && t.status === 'failed' && opts.retry) this._resetFailed(t);
        if (!t) t = this._create(chunk, priority, !!opts.force, opts.index);
        else {
            if (priority < t.priority) t.priority = priority;
            if (opts.index != null) t.chunkIndex = opts.index;
        }
        this._pump();
        return t;
    }
    _resetFailed(t) {
        t.status = 'pending'; t.attempts = 0; t.error = null; t.epoch = this.epoch; t.seq = ++this.seq;
        this._newPromise(t);
    }
    _pump() {
        if (this.dead) return;
        const limit = Math.max(1, this.d.getSettings().maxParallel || 1);
        while (this.running < limit) {
            let best = null;
            for (const t of this.tasks.values()) {
                if (t.status !== 'pending') continue;
                if (!best || t.priority < best.priority || (t.priority === best.priority && t.seq < best.seq)) best = t;
            }
            if (!best) break;
            this._start(best);
        }
    }
    _alive(t, ep) { return !this.dead && this.tasks.get(t.chunkId) === t && t.status === 'processing' && t.epoch === ep; }
    _start(t) {
        t.status = 'processing';
        t.slot = true;
        this.running++;
        this._emit();
        const ep = t.epoch;
        (async () => {
            try {
                if (!t.force) {
                    const cached = await this.d.cache.get(t.text).catch(() => null);
                    if (!this._alive(t, ep)) return;
                    if (cached) { const blob = cached.blob || cached; t.duration = Number(cached.duration) || NaN; t.fromCache = true; this._ready(t, blob, false); return; }
                }
                this._net(t, ep);
            } catch (e) { if (this._alive(t, ep)) this._fail(t, e); }
        })();
    }
    _net(t, ep) {
        if (!this._alive(t, ep)) return;
        t.attempts++;
        const h = this.d.transport(t.text, (err, blob) => {
            if (!this._alive(t, ep)) return;
            t.abort = null;
            if (err) { this._retryOrFail(t, err, ep); return; }
            if (!blob || !blob.size) { this._retryOrFail(t, mkErr('Пустой ответ сервера', 'empty'), ep); return; }
            this.d.validate(blob).then((info) => {
                if (!this._alive(t, ep)) return;
                t.duration = info && info.duration;
                this._ready(t, blob, true);
            }).catch((e) => {
                if (!this._alive(t, ep)) return;
                this._retryOrFail(t, mkErr('Повреждённое аудио: ' + (e && e.message ? e.message : e), 'corrupt'), ep);
            });
        }, { lang: t.lang });
        t.abort = h && h.abort ? h.abort : null;
    }
    _retryOrFail(t, err, ep) {
        const max = this.d.getSettings().retryCount;
        if ((err && (err.fatal || err.kind === 'abort')) || t.attempts > max) { this._fail(t, err); return; }
        t.error = err;
        const backoff = Math.min(8000, 800 * Math.pow(2, t.attempts - 1));
        const retryMs = err && err.retryAfterSec ? Math.min(30000, Math.round(err.retryAfterSec * 1000)) : 0;
        const delay = Math.max(backoff, retryMs);
        t.timer = setTimeout(() => { t.timer = null; this._net(t, ep); }, delay);
        this._emit();
    }
    _ready(t, blob, store) {
        t.audioBlob = blob;
        t.status = 'ready';
        t.error = null;
        this._release(t);
        if (store) this.d.cache.put(t.text, blob, t.duration).catch(() => {});
        t.resolve(t);
        this._emit();
        this._pump();
    }
    _fail(t, err) {
        t.status = 'failed';
        t.error = err;
        this._release(t);
        t.reject(err);
        this.emit('failed', t);
        this._emit();
        this._pump();
    }
    _release(t) { if (t.slot) { t.slot = false; this.running = Math.max(0, this.running - 1); } }
    _cancelTask(t) {
        if (t.status === 'pending' || t.status === 'processing') {
            if (t.timer) { clearTimeout(t.timer); t.timer = null; }
            if (t.abort) { try { t.abort(); } catch (e) { /* ignore */ } t.abort = null; }
            t.status = 'cancelled';
            this._release(t);
            t.reject({ cancelled: true });
        }
        this.tasks.delete(t.chunkId);
    }
    cancel(id) {
        const t = this.tasks.get(id);
        if (!t) return;
        this._cancelTask(t);
        this._emit();
        this._pump();
    }
    cancelAll() {
        this.epoch++;
        if (!this.tasks.size) return;
        for (const t of [...this.tasks.values()]) this._cancelTask(t);
        this._emit();
    }
    keepOnly(ids) {
        let changed = false;
        for (const [id, t] of [...this.tasks.entries()]) {
            if (!ids.has(id)) { this._cancelTask(t); changed = true; }
        }
        if (changed) { this._emit(); this._pump(); }
    }
    markPlaying(id) { const t = this.tasks.get(id); if (t && t.status === 'ready') { t.status = 'playing'; this._emit(); } }
    markCompleted(id) { const t = this.tasks.get(id); if (t && (t.status === 'playing' || t.status === 'ready')) { t.status = 'completed'; this._emit(); } }
    failedTasks() { return [...this.tasks.values()].filter(t => t.status === 'failed'); }
    retryFailed() { for (const t of this.failedTasks()) this._resetFailed(t); this._pump(); this._emit(); }
    _emit() { this.emit('update'); }
    destroy() { this.cancelAll(); this.dead = true; this.removeAll(); }
}

function requestApi(options) {
    options = options || {};
    const base = String(options.base == null ? S.apiUrl : options.base).trim().replace(/\/+$/, '');
    const url = options.url || base + String(options.path || '');
    const cfg = Object.assign({}, options); delete cfg.base; delete cfg.path; delete cfg.url;
    let req;
    try { req = GM_xmlhttpRequest(Object.assign({}, cfg, { url })); }
    catch (err) { if (typeof options.onerror === 'function') options.onerror(err); return { abort() {} }; }
    return { abort: () => { try { req && req.abort(); } catch (_) {} } };
}
function parseRetryAfter(headersStr) {
    if (!headersStr) return 0;
    const m = String(headersStr).match(/^retry-after\s*:\s*(\d+(?:\.\d+)?)/im);
    return m ? Number(m[1]) : 0;
}
function extractApiErrorDetail(blob, fallback) {
    if (!blob || typeof blob.text !== 'function' || blob.size > 16384) return Promise.resolve(fallback);
    return blob.text().then(txt => {
        try {
            const parsed = JSON.parse(txt);
            if (parsed && typeof parsed.detail === 'string' && parsed.detail.trim()) return parsed.detail.trim();
            if (parsed && Array.isArray(parsed.detail) && parsed.detail[0] && parsed.detail[0].msg) return String(parsed.detail[0].msg);
        } catch (_) {}
        return fallback;
    }).catch(() => fallback);
}
function resolveTtsLanguage(ttsLang, detectedLang) {
    if (ttsLang === 'ru' || ttsLang === 'en') return ttsLang;
    return detectedLang === 'ru' ? 'ru' : 'en';
}
function buildSpeakBody(text, opts) {
    opts = opts || {};
    const processing = opts.processing != null ? !!opts.processing : !!S.processing;
    const body = {
        text: text,
        voice: opts.voice != null ? opts.voice : S.voice,
        processing: processing,
        language: resolveTtsLanguage(opts.ttsLang != null ? opts.ttsLang : S.ttsLang, opts.detectedLang)
    };
    if (processing) {
        body.target_lufs = clamp(Number(opts.targetLufs != null ? opts.targetLufs : S.targetLufs), -30, -8);
        body.noise_level_db = clamp(Number(opts.noiseLevelDb != null ? opts.noiseLevelDb : S.noiseLevelDb), -60, 0);
    }
    return body;
}
function gmTransport(text, cb, meta) {
    let done = false;
    const fin = (e, b) => { if (done) return; done = true; cb(e, b); };
    const req = requestApi({
        method: 'POST', base: S.apiUrl, path: '/speak',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(buildSpeakBody(text, { detectedLang: meta && meta.lang })),
        responseType: 'blob',
        timeout: 180000,
        onload: (r) => {
            if (r.status === 200) {
                const b = r.response;
                if (!b || !b.size) { fin(mkErr('Сервер вернул пустой ответ', 'empty')); return; }
                const ty = (b.type || '').toLowerCase();
                if (/json|text|html/.test(ty)) { fin(mkErr('Сервер вернул не аудио (' + ty + ')', 'notaudio')); return; }
                fin(null, b);
            } else if (r.status === 499) {
                fin(mkErr('abort', 'abort'));
            } else {
                const retryAfter = parseRetryAfter(r.responseHeaders);
                const fatal = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
                const fallback = 'Ошибка API: ' + r.status;
                extractApiErrorDetail(r.response, fallback).then(msg => {
                    fin(mkErr(msg === fallback ? fallback : `${fallback} — ${msg}`, 'http', fatal, retryAfter));
                });
            }
        },
        onerror: () => fin(mkErr('Нет связи с сервером', 'network')),
        ontimeout: () => fin(mkErr('Таймаут ответа сервера', 'timeout')),
        onabort: () => fin(mkErr('abort', 'abort'))
    });
    return { abort: () => { try { req && req.abort(); } catch (e) { /* ignore */ } } };
}

function validateBlob(blob) {
    return new Promise((resolve, reject) => {
        if (!blob || !blob.size) { reject(new Error('пустой файл')); return; }
        const u = URL.createObjectURL(blob);
        const a = new Audio();
        a.preload = 'metadata';
        let done = false, timer = null;
        const fin = (fn, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            a.onloadedmetadata = null; a.onerror = null;
            try { a.removeAttribute('src'); a.load(); } catch (e) { /* ignore */ }
            URL.revokeObjectURL(u);
            fn(v);
        };
        timer = setTimeout(() => fin(resolve, { duration: NaN, timeout: true }), 8000);
        a.onloadedmetadata = () => fin(resolve, { duration: a.duration });
        a.onerror = () => fin(reject, new Error('не декодируется'));
        a.src = u;
    });
}

/* ====================================================================
 *  OBJECT URL MANAGER
 * ==================================================================== */
class UrlManager {
    constructor() { this.current = null; this.stale = []; }
    acquire(blob) {
        const u = URL.createObjectURL(blob);
        if (this.current) this.stale.push(this.current);
        this.current = u;
        return u;
    }
    releaseStale() { for (const u of this.stale.splice(0)) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } } }
    releaseAll() {
        this.releaseStale();
        if (this.current) { try { URL.revokeObjectURL(this.current); } catch (e) { /* ignore */ } this.current = null; }
    }
}
