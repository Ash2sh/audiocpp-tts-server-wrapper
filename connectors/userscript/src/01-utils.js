const TEST = typeof globalThis.__AUDIOCPP_TEST__ === 'object' && globalThis.__AUDIOCPP_TEST__ !== null;
if (!TEST) {
    if (window.top !== window.self) return;
    if (!document.body) return;
}

const VERSION = '6.10.0';
const NORM_VERSION = 1;               // версия правил нормализации (входит в ключ кэша)
const DB_NAME = 'audiocpp-cache';
const DB_VERSION = 2;

/* ====================================================================
 *  UTILS
 * ==================================================================== */
const log = (...a) => { try { console.debug('[AudioCPP]', ...a); } catch (e) { /* ignore */ } };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
let uidCounter = 0;
const uid = (p) => (p || 'id') + '-' + Date.now().toString(36) + '-' + (++uidCounter).toString(36);

function hashStr(str) {   // cyrb53
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function mkErr(message, kind, fatal, retryAfterSec) {
    const e = new Error(message);
    e.kind = kind || 'error';
    e.fatal = !!fatal;
    if (Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0) {
        e.retryAfterSec = Number(retryAfterSec);
    }
    return e;
}

class Emitter {
    constructor() { this._m = new Map(); }
    on(type, fn) {
        if (!this._m.has(type)) this._m.set(type, new Set());
        this._m.get(type).add(fn);
        return () => this.off(type, fn);
    }
    off(type, fn) { const s = this._m.get(type); if (s) s.delete(fn); }
    emit(type, ...args) {
        const s = this._m.get(type);
        if (!s) return;
        for (const fn of [...s]) { try { fn(...args); } catch (e) { console.error('[AudioCPP]', type, e); } }
    }
    removeAll() { this._m.clear(); }
}

// Все обработчики/таймеры регистрируются здесь, чтобы destroy() мог их снять
class Disposer {
    constructor() { this._fns = new Set(); this._timers = new Map(); this._seq = 0; }
    on(target, type, fn, opts) {
        target.addEventListener(type, fn, opts);
        const off = () => target.removeEventListener(type, fn, opts);
        this._fns.add(off);
        return () => { off(); this._fns.delete(off); };
    }
    timeout(fn, ms) {
        const id = ++this._seq;
        const h = setTimeout(() => { this._timers.delete(id); try { fn(); } catch (e) { console.error('[AudioCPP]', e); } }, ms);
        this._timers.set(id, () => clearTimeout(h));
        return id;
    }
    clearTimeout(id) { const c = this._timers.get(id); if (c) { c(); this._timers.delete(id); } }
    clearInterval(id) { this.clearTimeout(id); }
    interval(fn, ms) {
        const id = ++this._seq;
        const h = setInterval(() => { try { fn(); } catch (e) { console.error('[AudioCPP]', e); } }, ms);
        this._timers.set(id, () => clearInterval(h));
        return id;
    }
    add(fn) { this._fns.add(fn); }
    dispose() {
        for (const c of this._timers.values()) { try { c(); } catch (e) { /* ignore */ } }
        this._timers.clear();
        for (const f of this._fns) { try { f(); } catch (e) { /* ignore */ } }
        this._fns.clear();
    }
}

// Централизованная машина состояний плеера
const TRANSITIONS = {
    idle: ['loading'],
    loading: ['playing', 'paused', 'buffering', 'error', 'idle', 'completed'],
    playing: ['paused', 'buffering', 'loading', 'completed', 'idle', 'error'],
    paused: ['playing', 'loading', 'buffering', 'idle', 'error', 'completed'],
    buffering: ['playing', 'paused', 'loading', 'error', 'idle', 'completed'],
    error: ['loading', 'idle', 'paused', 'playing'],
    completed: ['loading', 'idle']
};
class FSM {
    constructor(bus) { this.state = 'idle'; this.bus = bus; }
    to(next, why) {
        if (next === this.state) return true;
        if (!(TRANSITIONS[this.state] || []).includes(next)) { log('переход запрещён', this.state, '->', next, why || ''); return false; }
        const from = this.state;
        this.state = next;
        this.bus.emit('state', next, from, why);
        return true;
    }
}
