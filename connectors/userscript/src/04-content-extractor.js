/* ====================================================================
 *  CONTENT EXTRACTOR
 * ==================================================================== */
const ContentExtractor = {
    SKIP_TAGS: new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'SELECT', 'TEXTAREA', 'BUTTON', 'INPUT',
        'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'RT', 'RP', 'HEAD', 'MAP', 'DIALOG']),
    NAV_SEL: 'nav,footer,aside,[role="navigation"],[role="contentinfo"],[role="complementary"]',

    extract(rootEl, opts) {
        opts = opts || {};
        const skipNav = !!opts.skipNav, skipEl = opts.skipEl, skipCode = !!opts.skipCode;
        const excludeSelectors = Array.isArray(opts.excludeSelectors) ? opts.excludeSelectors : [];
        const validExcludeSel = excludeSelectors
            .filter(x => typeof x === 'string' && x.trim())
            .filter(x => { try { document.createDocumentFragment().querySelector(x); return true; } catch (_) { return false; } })
            .join(',');
        const segs = [];
        let parts = [], text = '', brRun = 0, linkLen = 0;

        const flush = () => {
            const raw = text.replace(/\s+/g, ' ').trim();
            if (raw && parts.length && !/^(?:\*{3,}|-{3,}|={3,}|_{3,})$/.test(raw))
                segs.push({ parts, raw, linkLen, heading: parts.every(p => p.heading) });
            parts = []; text = ''; brRun = 0; linkLen = 0;
        };
        const onBr = () => {
            brRun++;
            const t = text.replace(/\s+/g, ' ').trim();
            if (brRun >= 2 || !t || t.length < 60 || /[.!?…:;»"”)\]—–-]$/.test(t)) flush(); else text += ' ';
        };
        const walk = (node, inLink, inHead) => {
            if (node.nodeType === 3) {
                const v = node.nodeValue;
                if (!/\S/.test(v)) { if (text) text += ' '; return; }
                parts.push({ node, heading: inHead, val: v });
                text += v; brRun = 0;
                if (inLink) linkLen += v.trim().length;
                return;
            }
            if (node.nodeType !== 1 || node === skipEl) return;
            if (node.hidden || node.getAttribute('aria-hidden') === 'true') return;
            const tag = node.tagName;
            if (this.SKIP_TAGS.has(tag) || (skipCode && tag === 'PRE')) return;
            if (skipNav && node.matches(this.NAV_SEL)) return;
            if (validExcludeSel && node.matches(validExcludeSel)) return;
            if (tag === 'BR') { onBr(); return; }
            let cs;
            try { cs = getComputedStyle(node); } catch (e) { return; }
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return;
            const inline = /^(inline|contents|ruby)/.test(cs.display);
            if (!inline) flush();
            const link = inLink || tag === 'A', head = inHead || /^H[1-6]$/.test(tag);
            if (tag === 'DETAILS' && !node.open) {
                for (let c = node.firstChild; c; c = c.nextSibling) {
                    if (c.nodeType === 1 && c.tagName === 'SUMMARY') { walk(c, link, head); break; }
                }
            } else {
                for (let c = node.firstChild; c; c = c.nextSibling) walk(c, link, head);
            }
            if (!inline) flush();
        };
        walk(rootEl, false, false);
        flush();
        this.assignIds(segs);
        return segs;
    },

    assignIds(segs) {
        const counts = new Map();
        for (const s of segs) {
            const h = hashStr(s.raw.slice(0, 300));
            const n = (counts.get(h) || 0) + 1;
            counts.set(h, n);
            s.id = h + '.' + n;
        }
        return segs;
    },

    isMenuLike(seg) {
        return seg.raw.length > 0 && seg.raw.length < 120 && seg.linkLen / seg.raw.length > 0.9 && !/[.!?…»"”]$/.test(seg.raw);
    },

    guessMainRoot(segs) {
        const sc = new Map(), cnt = new Map();
        for (const s of segs) {
            if (s.raw.length < 40) continue;
            let p = s.parts[0].node.parentElement, w = 1;
            for (let i = 0; i < 3 && p && p !== document.body && p !== document.documentElement; i++) {
                sc.set(p, (sc.get(p) || 0) + s.raw.length * w);
                cnt.set(p, (cnt.get(p) || 0) + 1);
                p = p.parentElement; w *= 0.7;
            }
        }
        let best = null, bs = 0;
        for (const [el, v] of sc) if (v > bs) { best = el; bs = v; }
        if (best && (cnt.get(best) || 0) <= 1 && best.parentElement
            && best.parentElement !== document.body && best.parentElement !== document.documentElement) best = best.parentElement;
        return best || document.body;
    },

    cssPath(el) {
        if (!el || el === document.body) return '';
        const parts = [];
        let gotId = false;
        while (el && el !== document.body && el.nodeType === 1) {
            if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) { parts.unshift('#' + CSS.escape(el.id)); gotId = true; break; }
            let i = 1, s = el;
            while ((s = s.previousElementSibling)) if (s.tagName === el.tagName) i++;
            parts.unshift(el.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
            el = el.parentElement;
        }
        if (!gotId) parts.unshift('body');
        return parts.join('>');
    },

    findSegIndex(all, map, node, strict) {
        if (map.has(node)) return map.get(node);
        if (strict) return -1;
        for (let i = 0; i < all.length; i++) {
            const n = all[i].parts[0].node;
            if (n === node || (node.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) return i;
        }
        return -1;
    },

    nodeMap(segs) {
        const m = new Map();
        segs.forEach((s, i) => s.parts.forEach(p => m.set(p.node, i)));
        return m;
    }
};

/* ====================================================================
 *  CHUNK MERGER
 * ==================================================================== */
const ChunkMerger = {
    merge(items, opt) {
        opt = opt || {};
        const limit = Math.max(1, Math.min(opt.limit || 0, opt.max || Infinity));
        const out = [];
        let base = null;
        for (const it of items) {
            const cs = it.chunks;
            if (!opt.enabled || cs.length !== 1) { out.push(...cs); base = null; continue; }
            const c = cs[0], len = c.text.length;
            if (base && !it.seg.heading && len <= (opt.small || 0) && base.text.length + 1 + len <= limit) {
                base.text += ' ' + c.text;
                base.segs.push(it.seg);
                base.hash = hashStr(base.text);
                continue;
            }
            out.push(c);
            base = len <= (opt.cur || 0) && len < limit ? c : null;
        }
        return out;
    }
};

/* ====================================================================
 *  ИДЕНТИФИКАТОРЫ СТРАНИЦЫ / КНИГИ
 * ==================================================================== */
function chapterIdOf(loc) {
    const hashRoute = loc.hash && /^#(!?\/)/.test(loc.hash) ? loc.hash : '';
    return loc.origin + loc.pathname + (loc.search || '') + hashRoute;
}
function bookIdOf(loc) {
    const segs = loc.pathname.replace(/\/+$/, '').split('/');
    const last = segs[segs.length - 1] || '';
    if (segs.length > 2 && /^(page-?\d+|p\d+|\d+|chapter-?\d+|ch-?\d+|glava-?\d+)$/i.test(last)) segs.pop();
    return loc.origin + segs.join('/');
}
