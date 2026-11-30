/* ====================================================================
 *  INDEXEDDB
 * ==================================================================== */
class IDBStore {
    constructor() { this.dbp = null; }
    open() {
        if (this.dbp) return this.dbp;
        this.dbp = new Promise((resolve) => {
            if (typeof indexedDB === 'undefined') { resolve(null); return; }
            let rq;
            try { rq = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { resolve(null); return; }
            rq.onupgradeneeded = (ev) => {
                const db = rq.result;
                if (ev.oldVersion < 2) {
                    if (db.objectStoreNames.contains('audio')) db.deleteObjectStore('audio');
                    db.createObjectStore('audio', { keyPath: 'key' });
                    const m = db.createObjectStore('ameta', { keyPath: 'key' });
                    m.createIndex('lastAccess', 'lastAccess');
                    const p = db.createObjectStore('progress', { keyPath: 'key' });
                    p.createIndex('bookId', 'bookId');
                }
            };
            rq.onsuccess = () => { const db = rq.result; db.onversionchange = () => { db.close(); this.dbp = null; }; resolve(db); };
            rq.onerror = () => resolve(null);
            rq.onblocked = () => resolve(null);
        });
        return this.dbp;
    }
    async run(stores, mode, work) {
        const db = await this.open();
        if (!db) throw new Error('IndexedDB недоступна');
        return new Promise((resolve, reject) => {
            let tx;
            try { tx = db.transaction(stores, mode); } catch (e) { reject(e); return; }
            let result = null;
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error || new Error('IDB error'));
            tx.onabort = () => reject(tx.error || new Error('IDB abort'));
            try { work(tx, (v) => { result = v; }); } catch (e) { try { tx.abort(); } catch (x) { /* ignore */ } reject(e); }
        });
    }
    close() { const p = this.dbp; this.dbp = null; if (p) p.then(db => db && db.close()).catch(() => {}); }
}
const isQuota = (e) => !!e && (e.name === 'QuotaExceededError' || e.code === 22 || /quota/i.test(String(e.message || '')));

/* ====================================================================
 *  CACHE MANAGER
 * ==================================================================== */
class CacheManager {
    constructor(idb, getS, bus) {
        this.idb = idb; this.getS = getS; this.bus = bus;
        this.bytes = 0; this.count = 0; this.available = false; this.quotaHit = false; this._evictLock = Promise.resolve();
    }
    async init() {
        try { await this.recalc(); this.available = true; } catch (e) { this.available = false; this.error = e; }
        this.emitStat();
        return this.available;
    }
    stats() { return { available: this.available, bytes: this.bytes, count: this.count, quota: this.quotaHit, maxBytes: this.getS().cacheMB * 1048576 }; }
    emitStat() { this.bus.emit('cache', this.stats()); }
    async recalc() {
        let sum = 0, n = 0;
        await this.idb.run(['ameta'], 'readonly', (tx) => {
            tx.objectStore('ameta').openCursor().onsuccess = (e) => {
                const c = e.target.result;
                if (c) { sum += c.value.size || 0; n++; c.continue(); }
            };
        });
        this.bytes = sum; this.count = n;
    }
    id(text) {
        const S0 = this.getS();
        const procSig = S0.processing ? `1:${S0.targetLufs}:${S0.noiseLevelDb}` : '0';
        const sig = [S0.apiUrl, S0.voice, procSig, S0.ttsLang || 'en', NORM_VERSION, S0.audioFormat || 'auto', text].join('\u0001');
        return { sig, key: hashStr(sig) + '.' + sig.length };
    }
    async getWithMeta(text) {
        if (!this.available || this.getS().cacheMB <= 0) return null;
        const id = this.id(text);
        try {
            return await this.idb.run(['audio', 'ameta'], 'readwrite', (tx, out) => {
                tx.objectStore('audio').get(id.key).onsuccess = (e) => {
                    const rec = e.target.result;
                    if (rec && rec.sig === id.sig && rec.blob) {
                        const ms = tx.objectStore('ameta');
                        ms.get(id.key).onsuccess = (e2) => {
                            const m = e2.target.result;
                            const duration = m && Number(m.duration) > 0 && Number.isFinite(Number(m.duration)) ? Number(m.duration) : NaN;
                            const now = Date.now();
                            if (m && now - (m.lastAccess || 0) > 60000) { m.lastAccess = now; ms.put(m); }
                            out({ blob: rec.blob, duration });
                        };
                    } else out(null);
                };
            });
        } catch (e) { return null; }
    }
    async get(text) { const rec = await this.getWithMeta(text); return rec && rec.blob ? rec.blob : null; }
    async put(text, blob, duration) {
        if (!this.available || this.getS().cacheMB <= 0) return false;
        const id = this.id(text);
        const size = blob.size + id.sig.length;
        const now = Date.now();
        const attempt = async () => {
            let delta = 0, replaced = false;
            await this.idb.run(['audio', 'ameta'], 'readwrite', (tx) => {
                const meta = tx.objectStore('ameta'), aud = tx.objectStore('audio');
                meta.get(id.key).onsuccess = (e) => {
                    const old = e.target.result;
                    delta = size - (old ? (old.size || 0) : 0);
                    replaced = !!old;
                    aud.put({ key: id.key, sig: id.sig, blob });
                    meta.put({
                        key: id.key, size,
                        duration: Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : (old && Number(old.duration) > 0 ? Number(old.duration) : NaN),
                        lastAccess: now, created: old ? old.created : now
                    });
                };
            });
            this.bytes = Math.max(0, this.bytes + delta);
            if (!replaced) this.count++;
        };
        try { await attempt(); }
        catch (e) {
            if (isQuota(e)) {
                this.quotaHit = true;
                try { await this.evictBytes(Math.max(size * 2, this.bytes * 0.3)); await attempt(); }
                catch (e2) { this.bus.emit('cache:error', e2); this.emitStat(); return false; }
            } else { this.bus.emit('cache:error', e); return false; }
        }
        await this.evictIfNeeded();
        this.emitStat();
        return true;
    }
    async remove(text) {
        if (!this.available) return;
        const id = this.id(text);
        let freed = 0, had = false;
        try {
            await this.idb.run(['audio', 'ameta'], 'readwrite', (tx) => {
                const meta = tx.objectStore('ameta');
                meta.get(id.key).onsuccess = (e) => { const m = e.target.result; if (m) { freed = m.size || 0; had = true; } };
                tx.objectStore('audio').delete(id.key);
                meta.delete(id.key);
            });
        } catch (e) { return; }
        if (had) { this.bytes = Math.max(0, this.bytes - freed); this.count = Math.max(0, this.count - 1); }
        this.emitStat();
    }
    async clear() {
        if (!this.available) return;
        await this.idb.run(['audio', 'ameta'], 'readwrite', (tx) => { tx.objectStore('audio').clear(); tx.objectStore('ameta').clear(); });
        this.bytes = 0; this.count = 0;
        this.emitStat();
    }
    async evictIfNeeded() {
        const max = this.getS().cacheMB * 1048576;
        if (max > 0 && this.bytes > max) await this.evictTo(max * 0.85);
    }
    evictBytes(b) { return this.evictTo(Math.max(0, this.bytes - b)); }
    evictTo(target) {
        const run = this._evictLock.then(async () => {
            const need = this.bytes - target;
            if (need <= 0) return;
            let freed = 0, n = 0;
            await this.idb.run(['ameta', 'audio'], 'readwrite', (tx) => {
                const meta = tx.objectStore('ameta'), aud = tx.objectStore('audio');
                meta.index('lastAccess').openCursor().onsuccess = (e) => {
                    const c = e.target.result;
                    if (!c || freed >= need) return;
                    freed += c.value.size || 0; n++;
                    aud.delete(c.value.key);
                    c.delete();
                    c.continue();
                };
            });
            this.bytes = Math.max(0, this.bytes - freed);
            this.count = Math.max(0, this.count - n);
        });
        this._evictLock = run.catch(() => {});
        return run;
    }
}

/* ====================================================================
 *  PROGRESS STORE + LOCATOR
 * ==================================================================== */
class ProgressStore {
    constructor(idb) { this.idb = idb; }
    _fbRead() {
        try {
            const v = GM_getValue('progressFallback', null);
            const m = v ? (typeof v === 'string' ? JSON.parse(v) : v) : {};
            return m && typeof m === 'object' ? m : {};
        } catch (e) { return {}; }
    }
    _fbWrite(m) {
        const keys = Object.keys(m);
        if (keys.length > 200) keys.sort((a, b) => (m[a].ts || 0) - (m[b].ts || 0)).slice(0, keys.length - 200).forEach(k => { delete m[k]; });
        try { GM_setValue('progressFallback', JSON.stringify(m)); } catch (e) { /* ignore */ }
    }
    async save(rec) {
        try { await this.idb.run(['progress'], 'readwrite', (tx) => { tx.objectStore('progress').put(rec); }); }
        catch (e) { const m = this._fbRead(); m[rec.key] = rec; this._fbWrite(m); }
    }
    async load(key) {
        let r = null;
        try {
            r = await this.idb.run(['progress'], 'readonly', (tx, out) => {
                tx.objectStore('progress').get(key).onsuccess = (e) => out(e.target.result || null);
            });
        } catch (e) { /* IndexedDB недоступна */ }
        const fb = this._fbRead()[key];
        return fb && (!r || (fb.ts || 0) > (r.ts || 0)) ? fb : r;
    }
    async listBook(bookId) {
        let list = [];
        try {
            list = await this.idb.run(['progress'], 'readonly', (tx, out) => {
                tx.objectStore('progress').index('bookId').getAll(bookId).onsuccess = (e) => out(e.target.result || []);
            }) || [];
        } catch (e) { /* см. выше */ }
        const have = new Set(list.map(r => r.key));
        for (const r of Object.values(this._fbRead())) if (r && r.bookId === bookId && !have.has(r.key)) list.push(r);
        return list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    }
    async remove(key) {
        try { await this.idb.run(['progress'], 'readwrite', (tx) => { tx.objectStore('progress').delete(key); }); } catch (e) { /* ignore */ }
        const m = this._fbRead();
        if (key in m) { delete m[key]; this._fbWrite(m); }
    }
    async flushPending() {
        const p = GM_getValue('progressPending', null);
        if (!p) return;
        try {
            const rec = typeof p === 'string' ? JSON.parse(p) : p;
            if (rec && rec.key) {
                const cur = await this.load(rec.key).catch(() => null);
                if (!cur || (cur.ts || 0) <= (rec.ts || 0)) await this.save(rec);
            }
        } finally { GM_deleteValue('progressPending'); }
    }
    async migrateLegacy() {
        if (GM_getValue('progressMigrated6', false)) return;
        let m = GM_getValue('progressMap', null);
        try { if (typeof m === 'string') m = JSON.parse(m); } catch (e) { m = null; }
        if (m && typeof m === 'object') {
            for (const [key, v] of Object.entries(m)) {
                try {
                    const cur = await this.load(key);
                    if (cur) continue;
                    await this.save({
                        key, bookId: key.replace(/\/[^/]*$/, ''), url: key, bookTitle: v.title || '', chapterTitle: '',
                        segId: null, ord: 0, chunkHash: null, snippet: v.snippet || '', scopeSel: v.scope || '',
                        time: 0, duration: 0, percent: 0, ts: v.ts || Date.now(), completed: false, legacy: true, v: 6
                    });
                } catch (e) { /* пропускаем битую запись */ }
            }
        }
        GM_setValue('progressMigrated6', true);
    }
}

const ProgressLocator = {
    locate(rec, chunks) {
        if (!chunks.length) return { index: -1, exact: false, reason: 'none' };
        if (rec.segId) {
            let first = -1, hit = -1;
            for (let i = 0; i < chunks.length; i++) {
                const c = chunks[i], own = c.seg.id === rec.segId;
                if (!own && !(c.segs && c.segs.some(sg => sg.id === rec.segId))) continue;
                if (first < 0) first = i;
                if (!own || c.ord === rec.ord) { hit = i; break; }
            }
            if (hit >= 0) return { index: hit, exact: chunks[hit].hash === rec.chunkHash, reason: chunks[hit].hash === rec.chunkHash ? 'exact' : 'segment' };
            if (first >= 0) return { index: first, exact: false, reason: 'segment' };
        }
        const snip = (rec.snippet || '').trim();
        if (snip) {
            const snip40 = snip.slice(0, 40);
            let i = chunks.findIndex(c => c.text.startsWith(snip));
            if (i < 0) i = chunks.findIndex(c => c.text.includes(snip40));
            if (i < 0) i = chunks.findIndex(c => (c.segs || [c.seg]).some(sg => sg.raw.includes(snip40)));
            if (i >= 0) return { index: i, exact: false, reason: 'snippet' };
        }
        if (rec.ctxPrev || rec.ctxNext) {
            for (let i = 0; i < chunks.length; i++) {
                if (chunks[i].ord !== 0) continue;
                const prevMatch = i > 0 && rec.ctxPrev && hashStr(chunks[i - 1].seg.id) === rec.ctxPrev;
                const nextMatch = i + 1 < chunks.length && rec.ctxNext && hashStr(chunks[i + 1].seg.id) === rec.ctxNext;
                if (prevMatch || nextMatch) {
                    return { index: i, exact: false, reason: 'context' };
                }
            }
        }
        if (typeof rec.percent === 'number' && rec.percent > 0 && !rec.legacy) {
            return { index: clamp(Math.round(rec.percent * chunks.length), 0, chunks.length - 1), exact: false, reason: 'percent' };
        }
        return { index: -1, exact: false, reason: 'none' };
    }
};
