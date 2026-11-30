/* ====================================================================
 *  ПОДСВЕТКА ТЕКСТА
 * ==================================================================== */
const HL = { api: false, sets: { reading: [], hover: [] }, overlay: null, raf: 0 };
function initHighlighter(overlayEl) {
    HL.api = !!(typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined');
    HL.overlay = overlayEl;
}
function drawOverlay() {
    HL.raf = 0;
    if (!HL.overlay) return;
    HL.overlay.textContent = '';
    for (const name of ['hover', 'reading']) {
        for (const r of HL.sets[name]) {
            let rects;
            try { rects = r.getClientRects(); } catch (e) { continue; }
            for (const q of rects) {
                if (q.width < 1) continue;
                const d = document.createElement('div');
                d.className = 'hl ' + name + (name === 'reading' ? ' ' + (S.highlightStyle || 'amber') : '');
                d.style.cssText = `left:${q.left}px;top:${q.top}px;width:${q.width}px;height:${q.height}px`;
                HL.overlay.appendChild(d);
            }
        }
    }
}
function setHL(name, ranges) {
    HL.sets[name] = ranges;
    if (HL.api) {
        try {
            if (ranges.length) CSS.highlights.set('audiocpp-' + name, new Highlight(...ranges));
            else CSS.highlights.delete('audiocpp-' + name);
        } catch (e) { /* ignore */ }
    } else if (!HL.raf) HL.raf = requestAnimationFrame(drawOverlay);
}
function segRange(seg) {
    if (!seg || seg.parts.every(p => !p.node.isConnected)) return null;
    if (seg._range) return seg._range;
    const a = seg.parts[0].node, b = seg.parts[seg.parts.length - 1].node;
    const r = document.createRange();
    try { r.setStart(a, 0); r.setEnd(b, b.nodeValue.length); } catch (e) { return null; }
    seg._range = r;
    return r;
}
function scrollableParent(el) {
    for (let p = el; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (/(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 4) return p;
    }
    return null;
}
function scrollToRange(range) {
    if (!range) return;
    let rect;
    try { rect = range.getBoundingClientRect(); } catch (e) { return; }
    if (!rect || (!rect.width && !rect.height)) return;
    const sp = scrollableParent(range.startContainer.parentElement);
    const v = sp ? sp.getBoundingClientRect() : { top: 0, bottom: innerHeight, height: innerHeight };
    if (rect.top >= v.top + v.height * 0.08 && rect.bottom <= v.bottom - v.height * 0.3) return;
    (sp || window).scrollBy({ top: rect.top - v.top - v.height * 0.25, behavior: 'smooth' });
}

/* ====================================================================
 *  NAVIGATION WATCHER (SPA)
 * ==================================================================== */
class NavWatcher {
    constructor(disp, onNavigate) {
        this.disp = disp; this.cb = onNavigate; this.last = location.href; this.timer = null; this.listener = null;
    }
    start() {
        const g = window.__audiocppHist || (window.__audiocppHist = { push: history.pushState, replace: history.replaceState, listeners: new Set(), patched: false });
        this.listener = (kind) => this.schedule(kind);
        g.listeners.add(this.listener);
        if (!g.patched) {
            g.patched = true;
            const fire = (kind) => { for (const l of [...g.listeners]) { try { l(kind); } catch (e) { /* ignore */ } } };
            history.pushState = function () { const r = g.push.apply(this, arguments); fire('pushState'); return r; };
            history.replaceState = function () { const r = g.replace.apply(this, arguments); fire('replaceState'); return r; };
        }
        this.disp.on(window, 'popstate', () => this.schedule('popstate'));
        this.disp.on(window, 'hashchange', () => this.schedule('hashchange'));
        try { if (window.navigation && window.navigation.addEventListener) this.disp.on(window.navigation, 'currententrychange', () => this.schedule('navigation')); } catch (e) { /* ignore */ }
    }
    check(kind) { if (location.href !== this.last) this.schedule(kind || 'check'); }
    schedule(kind) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            const from = this.last, to = location.href;
            if (from === to) return;
            this.last = to;
            this.cb(from, to, kind);
        }, 150);
    }
    destroy() {
        clearTimeout(this.timer);
        const g = window.__audiocppHist;
        if (g) {
            g.listeners.delete(this.listener);
            if (!g.listeners.size && g.patched) {
                history.pushState = g.push; history.replaceState = g.replace; g.patched = false;
            }
        }
    }
}

/* ====================================================================
 *  SLEEP TIMER
 * ==================================================================== */
class SleepTimer {
    constructor(app) { this.app = app; this.mode = 'off'; this.until = 0; this.session = 0; this.tm = null; this.iv = null; }
    set(mode, minutes) {
        this.clear(true);
        this.mode = mode;
        this.session = this.app.listenSession;
        if (mode === 'time' && minutes > 0) {
            this.until = Date.now() + minutes * 60000;
            this.arm(this.until - Date.now());
        }
        this.app.bus.emit('sleep');
    }
    arm(ms) {
        const app = this.app, sess = this.session;
        this.tm = app.disp.timeout(() => this.fire(sess), Math.max(0, ms));
        this.iv = app.disp.interval(() => this.tick(sess), 250);
    }
    tick(sess) {
        if (sess !== this.session || this.mode !== 'time') return;
        const left = this.until - Date.now();
        if (this.app.S.sleepFade && left <= 10000 && left > 0) this.app.setFade(clamp(left / 10000, 0, 1));
        const sec = Math.ceil(left / 1000);
        if (sec !== this._lastSec) { this._lastSec = sec; this.app.bus.emit('sleep'); }
    }
    fire(sess) {
        if (sess !== this.session || sess !== this.app.listenSession || this.mode !== 'time') return;
        this.clear(true);
        this.app.pause();
        this.app.setFade(1);
        this.app.toast('Таймер сна: пауза');
        this.app.bus.emit('sleep');
    }
    clear(silent) {
        if (this.tm) { this.app.disp.clearTimeout(this.tm); this.tm = null; }
        if (this.iv) { this.app.disp.clearInterval(this.iv); this.iv = null; }
        this.mode = 'off'; this.until = 0;
        this.app.setFade(1);
        if (!silent) this.app.bus.emit('sleep');
    }
    remainingMs() { return this.mode === 'time' ? Math.max(0, this.until - Date.now()) : 0; }
    snapshot() { return this.mode === 'off' ? null : { mode: this.mode, remaining: this.remainingMs() }; }
    restore(s) {
        if (!s) return;
        if (s.mode === 'time') { if (s.remaining > 0) this.set('time', s.remaining / 60000); }
        else this.set(s.mode);
    }
}

function mimeToExt(t) {
    t = (t || '').toLowerCase();
    if (/wav/.test(t)) return 'wav';
    if (/mpeg|mp3/.test(t)) return 'mp3';
    if (/ogg|opus/.test(t)) return 'ogg';
    if (/webm/.test(t)) return 'webm';
    if (/flac/.test(t)) return 'flac';
    if (/mp4|aac|m4a/.test(t)) return 'm4a';
    return 'audio';
}
