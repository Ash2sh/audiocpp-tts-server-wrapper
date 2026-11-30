// ==UserScript==
// @name         AudioCPP Web Reader Assistant
// @namespace    Violentmonkey Scripts
// @version      6.10.0
// @description  Аудиокнижный плеер для AudioCPP: очередь озвучки, объединение коротких абзацев, точный прогресс, перемотка, кэш с LRU, SPA-навигация, нормализация текста
// @match        *://*/*
// @author       -
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @connect      *
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';
    /* global globalThis, Highlight */

    /* --- 01-utils.js --- */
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

    /* --- 02-settings.js --- */
    /* ====================================================================
     *  НАСТРОЙКИ
     * ==================================================================== */
    const DEFAULTS = {
        settingsVersion: 7,
        apiUrl: 'http://127.0.0.1:8000',
        voice: 'default',
        processing: false,
        targetLufs: -16,
        noiseLevelDb: -28,
        ttsLang: 'en',           // auto | en | ru
        speed: 1,
        volume: 1,
        prefetch: 2,
        maxChars: 350,           // жёсткий предел длины фрагмента
        targetChars: 220,        // желаемая длина для естественной разбивки
        mergeShort: true,        // объединять короткие абзацы в один запрос
        mergeCurChars: 250,      // текущий абзац «небольшой», если не длиннее N символов
        mergeSmallChars: 150,    // следующие абзацы «короткие», если не длиннее N символов
        mergeLimitChars: 350,    // максимум символов в объединённом запросе (дополнительно ограничен maxChars)
        autoScroll: true,
        autoNext: false,
        skipNav: true,
        skipRepeats: true,
        scopeMode: 'page',
        dock: 'right',
        panelPos: null,
        cacheMB: 300,
        replacements: '',
        minimized: false,
        autoSaveProgress: true,
        progressSaveSec: 5,
        autoResume: false,
        numbersMode: 'basic',    // basic | off
        normLang: 'auto',        // auto | ru | en
        paragraphPauseMs: 350,
        notify: 'all',           // all | errors | none
        retryCount: 3,
        maxParallel: 2,
        maxAutoNext: 50,
        allowCrossOriginNext: false,
        sleepFade: false,
        audioFormat: 'auto',
        theme: 'auto',
        highlightStyle: 'amber',
        skipCode: false,
        resumeRewind: 1.5,
        volumeBoost: 1,
        muted: false,
        wakeLock: false,
        autoScrollYield: true,
        hiddenDomains: [],
        domainExclusions: {},
        recentReads: [],
        recentReadsLimit: 20,
        showAdvancedChunking: false,
        voiceCps: {}
    };
    const SETTING_LIMITS = Object.freeze({
        speed: [0.5, 3], volume: [0, 1], prefetch: [0, 6], maxChars: [100, 1500],
        targetChars: [60, 1200], mergeCurChars: [20, 1500], mergeSmallChars: [10, 1000],
        mergeLimitChars: [60, 1500], paragraphPauseMs: [0, 3000], maxParallel: [1, 4],
        retryCount: [0, 6], maxAutoNext: [1, 500], resumeRewind: [0, 30], volumeBoost: [1, 2],
        cacheMB: [0, 5000], progressSaveSec: [1, 60], recentReadsLimit: [0, 200],
        targetLufs: [-30, -8], noiseLevelDb: [-60, 0]
    });
    const SETTINGS_SCHEMA = Object.freeze(Object.fromEntries(
        Object.entries(DEFAULTS).map(([key, defaultValue]) => [
            key,
            Object.freeze({
                defaultValue,
                type: Array.isArray(defaultValue) ? 'array' : (defaultValue === null ? 'null' : typeof defaultValue),
                range: SETTING_LIMITS[key] || null
            })
        ])
    ));

    function normalizeDomainList(values) {
        const list = Array.isArray(values) ? values : String(values || '').split(/\r?\n/);
        return [...new Set(list.map(value => {
            const raw = String(value || '').trim();
            if (!raw) return '';
            try {
                return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw.replace(/^\*\./, '')).hostname.toLowerCase();
            } catch (_) {
                return raw.replace(/^\*\./, '').split(/[\/\s?#]/)[0].replace(/:\d+$/, '').toLowerCase();
            }
        }).filter(host => /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$/.test(host)))];
    }

    let S = Object.assign({}, DEFAULTS);

    function loadSettings() {
        let s = GM_getValue('settings', null);
        if (typeof s === 'string') { try { s = JSON.parse(s); } catch (e) { s = null; } }
        if (!s || typeof s !== 'object') {
            s = {   // миграция с самых старых версий скрипта
                apiUrl: GM_getValue('apiUrl', DEFAULTS.apiUrl),
                voice: GM_getValue('selectedVoice', DEFAULTS.voice),
                processing: GM_getValue('processingEnabled', false)
            };
        }
        const r = Object.assign({}, DEFAULTS, s);
        r.mergeLimitChars = Math.min(Number(r.mergeLimitChars) || DEFAULTS.mergeLimitChars, Number(r.maxChars) || DEFAULTS.maxChars);
        r.recentReadsLimit = clamp(Number.isFinite(Number(r.recentReadsLimit)) ? Number(r.recentReadsLimit) : 20, 0, 200);
        r.targetLufs = clamp(Number.isFinite(Number(r.targetLufs)) ? Number(r.targetLufs) : DEFAULTS.targetLufs, -30, -8);
        r.noiseLevelDb = clamp(Number.isFinite(Number(r.noiseLevelDb)) ? Number(r.noiseLevelDb) : DEFAULTS.noiseLevelDb, -60, 0);
        if (!['auto', 'en', 'ru'].includes(r.ttsLang)) r.ttsLang = DEFAULTS.ttsLang;
        r.hiddenDomains = normalizeDomainList(r.hiddenDomains);
        if (Array.isArray(r.recentReads)) r.recentReads = r.recentReads.slice(0, r.recentReadsLimit);
        r.settingsVersion = DEFAULTS.settingsVersion;
        return r;
    }
    function saveSettings() { GM_setValue('settings', JSON.stringify(S)); }

    /* --- 03-text-processor.js --- */
    /* ====================================================================
     *  TEXT PROCESSOR
     * ==================================================================== */
    const TextProcessor = (() => {
        const MONTHS_RU = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
        const ABBR_NO_BREAK = new Set(['гг', 'вв', 'руб', 'коп', 'тыс', 'млн', 'млрд', 'см', 'рис', 'стр', 'гл', 'напр', 'пр', 'им', 'ул',
            'кв', 'обл', 'проф', 'акад', 'доц', 'тов', 'св', 'ср', 'вып', 'изд', 'пер', 'англ', 'нем', 'франц',
            'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'vs', 'etc', 'jr', 'sr', 'fig', 'approx', 'dept', 'inc', 'ltd', 'co', 'vol', 'ch', 'no']);

        function plural(n, f) {
            n = Math.abs(n);
            const m10 = n % 10, m100 = n % 100;
            if (m10 === 1 && m100 !== 11) return f[0];
            if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return f[1];
            return f[2];
        }

        function romanToInt(s) {
            if (!s || !/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(s)) return 0;
            const v = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
            let r = 0;
            for (let i = 0; i < s.length; i++) {
                const a = v[s[i]], b = v[s[i + 1]] || 0;
                r += a < b ? -a : a;
            }
            return r;
        }

        function decodeEntities(s) {
            const map = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };
            return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
                if (e[0] === '#') {
                    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
                    try { return String.fromCodePoint(code); } catch (x) { return m; }
                }
                const r = map[e.toLowerCase()];
                return r === undefined ? m : r;
            });
        }

        function stripNoise(s) {
            return s
                .replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')      // невидимые символы, мягкие переносы
                .replace(/[\u00A0\u202F\u2007\u2009]/g, ' ')
                .replace(/\[\d{1,3}\]|\[[A-Za-zА-Яа-я]\]/g, '')                      // сноски [12], [a]
                .replace(/[\u00B9\u00B2\u00B3\u2070-\u2079]+/g, '')                   // надстрочные цифры
                .replace(/https?:\/\/[^\s)»"]+|www\.[^\s)»"]+/gi, '')                  // ссылки
                .replace(/(\*\*|__|~~|`)/g, '')                                      // markdown-разметка
                .replace(/^\s*[•·▪■□●○◦‣⁃]\s*/, '')                                  // маркеры списков
                .replace(/^\s*[*+]\s+(?=\S)/, '')
                .replace(/\.{4,}/g, '…')
                .replace(/([!?])\1{2,}/g, '$1$1')
                .replace(/\s+/g, ' ')
                .trim();
        }

        function detectLang(s) {
            let cyr = 0, lat = 0;
            for (let i = 0; i < s.length; i++) {
                const c = s.charCodeAt(i);
                if (c >= 0x400 && c <= 0x4ff) cyr++;
                else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) lat++;
            }
            return cyr >= lat ? 'ru' : 'en';
        }

        function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

        /* ---- словарь замен ---- */
        const dictCache = new Map();
        function compileDictionary(src) {
            src = src || '';
            if (dictCache.has(src)) return dictCache.get(src);
            const rules = [], errors = [], seen = new Set();
            src.split(/\r?\n/).forEach((line, i) => {
                const ln = i + 1;
                let s = line.trim();
                if (!s || s.startsWith('#') || s.startsWith('//')) return;
                let cs = false;
                if (s[0] === '!') { cs = true; s = s.slice(1).trim(); }
                const m = s.match(/^(.+?)\s*(=>|=)\s*(.*)$/);
                if (!m) { errors.push({ line: ln, msg: 'нет знака «=»' }); return; }
                let from = m[1].trim();
                const to = m[3];
                if (/^".*"$/.test(from) && from.length > 2) from = from.slice(1, -1);
                if (!from) { errors.push({ line: ln, msg: 'пустая левая часть' }); return; }
                if (from.length > 120) { errors.push({ line: ln, msg: 'левая часть длиннее 120 символов' }); return; }
                if (from === to) { errors.push({ line: ln, msg: 'правило ничего не меняет' }); return; }
                const key = (cs ? '!' : '') + (cs ? from : from.toLowerCase());
                if (seen.has(key)) { errors.push({ line: ln, msg: 'дубликат правила «' + from + '»' }); return; }
                seen.add(key);
                try {
                    const body = escapeRe(from).replace(/\s+/g, '\\s+');
                    const re = new RegExp('(?<![\\p{L}\\p{N}_])' + body + '(?![\\p{L}\\p{N}_])', cs ? 'gu' : 'giu');
                    rules.push({ re, to, from, cs });
                } catch (e) { errors.push({ line: ln, msg: 'некорректное выражение: ' + e.message }); }
            });
            const res = { rules, errors };
            if (dictCache.has(src)) dictCache.delete(src);
            else if (dictCache.size >= 20) dictCache.delete(dictCache.keys().next().value);
            dictCache.set(src, res);
            return res;
        }
        function applyRule(s, r) {
            return s.replace(r.re, (m) => {
                let t = r.to;
                if (!r.cs && t && /^\p{Lu}/u.test(m) && /^\p{Ll}/u.test(t)) t = t[0].toUpperCase() + t.slice(1);
                return t;
            });
        }

        const BUILTIN_RU = [
            'и т. д.=и так далее', 'и т.д.=и так далее', 'и т. п.=и тому подобное', 'и т.п.=и тому подобное', 'и др.=и другие', 'и пр.=и прочее',
            'т. е.=то есть', 'т.е.=то есть', 'т. д.=так далее', 'т.д.=так далее', 'т. п.=тому подобное', 'т.п.=тому подобное',
            'т. к.=так как', 'т.к.=так как', 'т. н.=так называемый', 'т.н.=так называемый',
            'напр.=например', 'рис.=рисунок', 'стр.=страница', 'гл.=глава', 'руб.=рублей', 'коп.=копеек',
            'тыс.=тысяч', 'млн.=миллионов', 'млрд.=миллиардов', 'проф.=профессор', 'акад.=академик', 'ул.=улица', 'им.=имени'
        ].join('\n');
        const BUILTIN_EN = [
            'Mr.=Mister', 'Mrs.=Missus', 'Dr.=Doctor', 'Prof.=Professor', 'vs.=versus', 'e.g.=for example', 'i.e.=that is',
            'etc.=et cetera', 'approx.=approximately'
        ].join('\n');
        const builtin = { ru: compileDictionary(BUILTIN_RU).rules, en: compileDictionary(BUILTIN_EN).rules };
        // «см.» = «смотри» только перед словом и не после числа («рост 180 см. Он…» — это сантиметры)
        builtin.ru.push({ re: /(?<![\p{L}\d])(?<!\d\s?)см\.(?=\s+[\p{L}\d(«"])/giu, to: 'смотри', from: 'см.', cs: false });

        const FRACTIONS_RU = { '1/2': 'одна вторая', '1/3': 'одна треть', '2/3': 'две трети', '1/4': 'одна четверть', '3/4': 'три четверти' };
        const FRACTIONS_EN = { '1/2': 'one half', '1/3': 'one third', '2/3': 'two thirds', '1/4': 'one quarter', '3/4': 'three quarters' };

        function prevWord(s, off) {
            const m = s.slice(0, off).match(/([\p{L}]+)\s*$/u);
            return m ? m[1].toLowerCase() : '';
        }

        function normalizeNumbers(s, lang) {
            // разряды: «1 500 000» -> «1500000»
            s = s.replace(/(?<![\d.,])\d{1,3}(?: \d{3})+(?!\d)/g, (m) => m.replace(/ /g, ''));
            if (lang === 'ru') {
                // даты 12.03.2026 [г.] и 2026-03-12
                s = s.replace(/(?<![\d.])(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])\.(\d{4})(?!\d)(?:\s*г(?:\.|ода)(?![\p{L}]))?/gu,
                    (m, d, mo, y) => `${+d} ${MONTHS_RU[+mo - 1]} ${y} года`);
                s = s.replace(/(?<![\d-])(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\d-])/g,
                    (m, y, mo, d) => `${+d} ${MONTHS_RU[+mo - 1]} ${y} года`);
                // диапазон лет и год
                s = s.replace(/(\d{4})\s*[–—-]\s*(\d{4})\s*гг\.?(?![\p{L}])/gu, (m, a, b, off) =>
                    `${a} — ${b} ${['в', 'во', 'на'].includes(prevWord(s, off)) ? 'годах' : 'годов'}`);
                s = s.replace(/(\d{4})\s*г\.(?![\p{L}])/gu, (m, y, off) => {
                    const p = prevWord(s, off);
                    const form = ['в', 'во', 'на', 'к'].includes(p) ? 'году' : ['с', 'со', 'до', 'от', 'по', 'из', 'после', 'около'].includes(p) ? 'года' : 'год';
                    return `${y} ${form}`;
                });
                // «г.» перед названием -> «город»
                s = s.replace(/(?<![\p{L}\d])г\.(?=\s+\p{Lu})/gu, 'город');
                // века
                s = s.replace(/(?<![\p{L}])([IVXLC]+)\s*вв\.(?![\p{L}])/gu, (m, r) => romanToInt(r) ? `${romanToInt(r)} веков` : m);
                s = s.replace(/(?<![\p{L}])([IVXLC]+)\s*в\.(?![\p{L}])/gu, (m, r) => romanToInt(r) ? `${romanToInt(r)} век` : m);
                // проценты, множители, деньги
                s = s.replace(/(\d+(?:[.,]\d+)?)\s*%/g, (m, n) => `${n} ${/[.,]/.test(n) ? 'процента' : plural(+n, ['процент', 'процента', 'процентов'])}`);
                const mult = { 'тыс': ['тысяча', 'тысячи', 'тысяч'], 'млн': ['миллион', 'миллиона', 'миллионов'], 'млрд': ['миллиард', 'миллиарда', 'миллиардов'] };
                s = s.replace(/(\d+(?:[.,]\d+)?)\s*(тыс|млн|млрд)\.?(?![\p{L}])/gu, (m, n, u) =>
                    `${n} ${/[.,]/.test(n) ? mult[u][1] : plural(+n, mult[u])}`);
                const cur = {
                    'руб.': ['рубль', 'рубля', 'рублей'], '₽': ['рубль', 'рубля', 'рублей'], '$': ['доллар', 'доллара', 'долларов'],
                    'долл.': ['доллар', 'доллара', 'долларов'], 'usd': ['доллар', 'доллара', 'долларов'],
                    '€': ['евро', 'евро', 'евро'], 'eur': ['евро', 'евро', 'евро']
                };
                const curWord = (sym, n) => {
                    const f = cur[sym.toLowerCase()];
                    return /[.,]/.test(n) ? f[1] : plural(+n, f);
                };
                s = s.replace(/(\d+(?:[.,]\d+)?)\s*(руб\.|₽|\$|€|долл\.|USD|EUR)(?![\p{L}\d])/giu, (m, n, c) => `${n} ${curWord(c, n)}`);
                s = s.replace(/([$€₽])\s?(\d+(?:[.,]\d+)?)(?![\d])/g, (m, c, n) => `${n} ${curWord(c, n)}`);
                // время 12:30
                s = s.replace(/(?<![\d:.])([01]?\d|2[0-4]):([0-5]\d)(?![\d:])/g, (m, h, mi) => {
                    const H = +h, M = +mi;
                    return `${H} ${plural(H, ['час', 'часа', 'часов'])}` + (M ? ` ${M} ${plural(M, ['минута', 'минуты', 'минут'])}` : '');
                });
                // дроби
                s = s.replace(/(?<![\d/])([1-3])\/([2-4])(?![\d/])/g, (m) => FRACTIONS_RU[m] || m);
                // римские цифры в нумерации глав
                s = s.replace(/(?<![\p{L}])(Глава|Часть|Книга|Том|Раздел|Акт)\s+([IVXLCDM]+)(?![\p{L}])/gu,
                    (m, w, r) => romanToInt(r) ? `${w} ${romanToInt(r)}` : m);
            } else {
                s = s.replace(/(\d+(?:[.,]\d+)?)\s*%/g, (m, n) => `${n} percent`);
                s = s.replace(/([$€£])\s?(\d+(?:[.,]\d+)?)(?![\d])/g, (m, c, n) =>
                    `${n} ${c === '$' ? 'dollars' : c === '€' ? 'euros' : 'pounds'}`);
                s = s.replace(/(?<![\d/])([1-3])\/([2-4])(?![\d/])/g, (m) => FRACTIONS_EN[m] || m);
                s = s.replace(/(?<![\p{L}])(Chapter|Part|Book|Volume|Section|Act)\s+([IVXLCDM]+)(?![\p{L}])/gu,
                    (m, w, r) => romanToInt(r) ? `${w} ${romanToInt(r)}` : m);
                s = s.replace(/(?<![\p{L}])No\.\s*(?=\d)/g, 'Number ');
            }
            // списки: «1) пункт» -> «1. пункт»
            s = s.replace(/^(\d{1,3})[)]\s+/, '$1. ');
            return s;
        }

        function finalize(s) {
            return s
                .replace(/\s+([,.;:!?…])/g, '$1')
                .replace(/([,;])(?=[^\s\d"»”')\]])/g, '$1 ')
                .replace(/\s+/g, ' ')
                .trim();
        }

        function process(raw, opt) {
            opt = opt || {};
            let s = String(raw == null ? '' : raw);
            if (s.includes('&')) s = decodeEntities(s);
            s = stripNoise(s);
            const lang = !opt.lang || opt.lang === 'auto' ? detectLang(s) : opt.lang;
            for (const r of (opt.userRules || [])) s = applyRule(s, r);
            if (opt.numbersMode !== 'off' && (/[\d%$€£₽]/.test(s) || /\b[IVXLCDM]+\b/.test(s) || /\bNo\./.test(s) || /г\./.test(s))) {
                s = normalizeNumbers(s, lang);
            }
            for (const r of (builtin[lang] || builtin.ru)) s = applyRule(s, r);
            return { text: finalize(s), lang };
        }

        /* ---- разбиение на предложения и фрагменты ---- */
        function splitSentences(text) {
            const out = [];
            let start = 0;
            const n = text.length;
            for (let i = 0; i < n; i++) {
                const c = text[i];
                if (c !== '.' && c !== '!' && c !== '?' && c !== '…') continue;
                let j = i;
                while (j + 1 < n && /[.!?…]/.test(text[j + 1])) j++;
                while (j + 1 < n && /["»”')\]]/.test(text[j + 1])) j++;
                if (j + 1 >= n) break;
                if (!/\s/.test(text[j + 1])) { i = j; continue; }
                let k = j + 1;
                while (k < n && /\s/.test(text[k])) k++;
                if (k >= n) break;
                const nx = text[k];
                if (!/[\p{Lu}\d"«“'(\[—–-]/u.test(nx)) { i = j; continue; }
                if (/[—–-]/.test(nx)) {
                    let m = k + 1;
                    while (m < n && /\s/.test(text[m])) m++;
                    if (m < n && /\p{Ll}/u.test(text[m])) { i = j; continue; }
                }
                if (c === '.' && j === i) {
                    const before = text.slice(start, i);
                    const mm = before.match(/([\p{L}\p{N}]+)$/u);
                    const w = mm ? mm[1] : '';
                    if (w) {
                        if (w.length === 1) { i = j; continue; }
                        if (ABBR_NO_BREAK.has(w.toLowerCase())) { i = j; continue; }
                        if (/^\d+$/.test(w) && before.trim() === w) { i = j; continue; }
                    }
                }
                out.push(text.slice(start, j + 1).trim());
                start = k;
                i = j;
            }
            const rest = text.slice(start).trim();
            if (rest) out.push(rest);
            return out;
        }

        function canBreak(prev, next) {
            return !(/^\d[\d.,:]*$/.test(prev) && /^[\p{Ll}\d]/u.test(next));
        }

        function hardSplit(s, max, target) {
            const out = [];
            let cur = '';
            const push = (p) => {
                if (!cur) cur = p;
                else if (cur.length + 1 + p.length <= max && cur.length < target) cur += ' ' + p;
                else { out.push(cur); cur = p; }
            };
            for (const piece of s.split(/(?<=[,;:—–])\s+/)) {
                if (piece.length <= max) { push(piece); continue; }
                let w = '';
                for (const word of piece.split(/\s+/)) {
                    if (!word) continue;
                    if (word.length > max) {
                        if (w) { push(w); w = ''; }
                        for (let p = 0; p < word.length; p += max) push(word.slice(p, p + max));
                        continue;
                    }
                    if (!w) w = word;
                    else if (w.length + 1 + word.length <= max) w += ' ' + word;
                    else {
                        const ws = w.split(' ');
                        const last = ws[ws.length - 1];
                        if (ws.length > 1 && !canBreak(last, word)) { ws.pop(); push(ws.join(' ')); w = last + ' ' + word; }
                        else { push(w); w = word; }
                    }
                }
                if (w) push(w);
            }
            if (cur) out.push(cur);
            return out;
        }

        function fixTiny(arr, max) {
            const MIN = 25;
            const res = arr.slice();
            for (let i = res.length - 1; i >= 0; i--) {
                if (res.length === 1 || res[i].length >= MIN) continue;
                const t = res[i];
                if (i > 0 && res[i - 1].length + 1 + t.length <= max) { res[i - 1] += ' ' + t; res.splice(i, 1); }
                else if (i < res.length - 1 && res[i + 1].length + 1 + t.length <= max) { res[i + 1] = t + ' ' + res[i + 1]; res.splice(i, 1); }
                else if (i > 0) {
                    const w = res[i - 1].split(' ');
                    let moved = t;
                    while (w.length > 2 && moved.length < MIN) moved = w.pop() + ' ' + moved;
                    if (moved.length <= max) { res[i - 1] = w.join(' '); res[i] = moved; }
                }
            }
            return res;
        }

        function splitText(text, opt) {
            opt = opt || {};
            const max = Math.max(50, opt.max || 350);
            const target = clamp(opt.target || 220, 40, max);
            text = String(text).replace(/\s+/g, ' ').trim();
            if (!text) return [];
            if (text.length <= max) return [text];
            const units = [];
            for (const s of splitSentences(text)) {
                if (s.length <= max) units.push(s); else units.push(...hardSplit(s, max, target));
            }
            const out = [];
            let cur = '';
            for (const u of units) {
                if (!cur) cur = u;
                else if (cur.length >= target) { out.push(cur); cur = u; }
                else if (cur.length + 1 + u.length <= max) cur += ' ' + u;
                else { out.push(cur); cur = u; }
            }
            if (cur) out.push(cur);
            return fixTiny(out, max);
        }

        const isJunk = (t) => !t || !/\p{L}/u.test(t);

        function upsertRule(src, word, pronunciation) {
            const target = String(word || '').trim(), value = String(pronunciation || '').trim();
            if (!target || !value) return String(src || '');
            const rawSrc = String(src || '');
            if (!rawSrc.trim()) return target + '=' + value;
            const lines = rawSrc.split(/\r?\n/), key = target.toLocaleLowerCase();
            let inserted = false; const out = [];
            for (const line of lines) {
                const t = line.trim();
                if (!t || t.startsWith('#') || t.startsWith('//')) { out.push(line); continue; }
                const m = t.match(/^(!?)(.*?)\s*(=>|=)\s*(.*)$/);
                if (m) {
                    const raw = m[2].trim(), normalized = /^".*"$/.test(raw) && raw.length > 2 ? raw.slice(1, -1) : raw;
                    const same = m[1] ? normalized === target : normalized.toLocaleLowerCase() === key;
                    if (same) { if (!inserted) { out.push((m[1] || '') + raw + m[3] + value); inserted = true; } continue; }
                }
                out.push(line);
            }
            if (!inserted) out.push(target + '=' + value);
            return out.filter((x, i) => x !== '' || i < out.length - 1).join('\n');
        }
        return { process, splitText, splitSentences, compileDictionary, upsertRule, plural, romanToInt, detectLang, decodeEntities, normalizeNumbers, isJunk };
    })();

    /* --- 04-content-extractor.js --- */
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

    /* --- 05-storage.js --- */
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

    /* --- 06-audio-queue.js --- */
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

    /* --- 07-page-helpers.js --- */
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

    /* --- 08-test-exports.js --- */
    /* ====================================================================
     *  Экспорт для тестов
     * ==================================================================== */
    if (TEST) {
        globalThis.__AUDIOCPP_TEST__.exports = {
            TextProcessor, ContentExtractor, ChunkMerger, AudioQueue, CacheManager, IDBStore, ProgressStore, ProgressLocator,
            FSM, UrlManager, Emitter, Disposer, NavWatcher, SleepTimer, hashStr, bookIdOf, chapterIdOf, mimeToExt, mkErr, DEFAULTS, SETTINGS_SCHEMA, normalizeDomainList,
            setSettings: (o) => { Object.assign(S, DEFAULTS, o || {}); }
        };
        return;
    }

    /* --- 09-icons.js --- */
    /* ====================================================================
     *  SVG-ИКОНКИ (единый стиль 1.8px stroke)
     * ==================================================================== */
    const ICONS = {
        headphones: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>',
        play: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>',
        pause: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
        stop: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
        prev: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="19 20 9 12 19 4 19 20" fill="currentColor"/><line x1="5" y1="19" x2="5" y2="5"/></svg>',
        next: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4" fill="currentColor"/><line x1="19" y1="5" x2="19" y2="19"/></svg>',
        arrowL: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
        arrowR: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
        more: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
        chevD: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
        book: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
        eyeOff: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>',
        gear: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
        cursor: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"/></svg>',
        undo: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
        mic: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
        dict: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><line x1="9" y1="7" x2="16" y2="7"/><line x1="9" y1="11" x2="14" y2="11"/></svg>',
        vol: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
        mute: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
        moon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
        refresh: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
        download: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
        pin: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
        close: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
    };

    /* --- 10-app.js --- */
    /* ====================================================================
     *  APP — ядро
     * ==================================================================== */
    class App {
        constructor() {
            Object.assign(S, loadSettings());
            this.S = S;
            this.destroyed = false;
            this.bus = new Emitter();
            this.disp = new Disposer();
            this.idb = new IDBStore();
            this.cache = new CacheManager(this.idb, () => S, this.bus);
            this.progress = new ProgressStore(this.idb);
            this.fsm = new FSM(this.bus);
            this.urls = new UrlManager();
            this.queue = new AudioQueue({
                getSettings: () => S,
                cache: { get: (t) => this.cache.getWithMeta(t), put: (t, b, duration) => this.cache.put(t, b, duration) },
                transport: gmTransport,
                validate: validateBlob
            });
            this.queue.on('update', () => this.bus.emit('queue'));

            this.audio = new Audio();
            this.audio.preload = 'auto';
            this.audioCtx = null; this.gainNode = null; this.audioSource = null; this.limiter = null; this._audioGraphAttempted = false;
            this.audio.defaultPlaybackRate = S.speed;
            this.audio.playbackRate = S.speed;
            try { this.audio.preservesPitch = true; } catch (e) { /* ignore */ }
            this.fade = 1;

            this.chunks = []; this.cum = [0]; this.pos = -1; this.audioPos = -1;
            this.gen = 0; this.listenSession = 0;
            this.userPaused = false; this.pendingSeek = null; this.curTask = null;
            this.gapTimer = null; this.nextAfterGap = -1; this.stallTimer = null;
            this.audioErr = new Map(); this.forceIds = new Set();
            this.lastSave = 0; this.lastRecord = null; this.lastPlayerError = null;
            this.cps = (S.voiceCps && S.voiceCps[S.voice]) || 14;
            this.rctx = { seen: new WeakSet(), lastText: '' };
            this.scopeRoot = null; this.scopeSel = ''; this.pageHash = '';
            this.observer = null; this.mutTimer = null; this.lastReconcile = 0; this.mutAdded = false;
            this.resumeRecord = null; this.pendingAuto = null;
            this.chapterId = chapterIdOf(location);
            this.chapterLinks = { prev: null, next: null }; this.chapterLinkTimer = null; this.chapterLinkObserver = null;
            this.bookId = bookIdOf(location);
            this.sleep = new SleepTimer(this);
            this.selectionBounds = null; this.selecting = false; this.hoverSegs = null; this.hoverMap = null; this.hoverIdx = -1; this.hoverRaf = 0; this.hoverPt = null;

            this.pageStyle = document.createElement('style');
            this.pageStyle.textContent = `
                ::highlight(audiocpp-reading) { background-color: rgba(255, 200, 40, .38); }
                ::highlight(audiocpp-hover)   { background-color: rgba(76, 195, 138, .35); }`;
            document.head.appendChild(this.pageStyle);

            this.ui = new UI(this);
            this.host = this.ui.host;
            if ((S.hiddenDomains || []).includes(location.hostname)) this.ui.root.hidden = true;
            initHighlighter(this.ui.overlay);
            this.setupAudioEvents();
            this.setupGlobalEvents();
            this.nav = new NavWatcher(this.disp, (from, to, kind) => this.onNavigate(from, to, kind));
            this.nav.start();
        }

        /* ---------- утилиты ---------- */
        isActive() { return ['loading', 'playing', 'paused', 'buffering', 'error'].includes(this.fsm.state); }
        toast(msg, isError) { this.bus.emit('toast', msg, !!isError); }
        ensureAudioGraph() {
            if ((S.volumeBoost || 1) <= 1 && !this.audioCtx) return false;
            if (this.audioCtx || this._audioGraphAttempted) return !!this.audioCtx;
            this._audioGraphAttempted = true;
            try {
                const AC = window.AudioContext || window.webkitAudioContext;
                if (!AC) return false;
                const ctx = new AC(), gain = ctx.createGain(), source = ctx.createMediaElementSource(this.audio), limiter = ctx.createDynamicsCompressor();
                limiter.threshold.value = -3; limiter.knee.value = 12; limiter.ratio.value = 8; limiter.attack.value = 0.003; limiter.release.value = 0.15;
                source.connect(gain); gain.connect(limiter); limiter.connect(ctx.destination);
                this.audioCtx = ctx; this.gainNode = gain; this.audioSource = source; this.limiter = limiter;
                this.applyVolume();
                return true;
            } catch (e) { this.audioCtx = null; this.gainNode = null; this.audioSource = null; this.limiter = null; log('AudioContext unavailable', e); return false; }
        }
        applyVolume() {
            if ((S.volumeBoost || 1) > 1) this.ensureAudioGraph();
            const v = S.muted ? 0 : clamp(S.volume * this.fade, 0, 1);
            if (this.gainNode) { this.audio.volume = 1; this.gainNode.gain.value = Math.max(1, S.volumeBoost || 1) * v; }
            else this.audio.volume = Math.min(1, v);
        }
        microFade(resume) {
            if (S.muted) { this.applyVolume(); return; }
            const target = clamp(S.volume * (S.volumeBoost || 1), 0, 2);
            if (this.gainNode && this.audioCtx) {
                const p = this.gainNode.gain, now = this.audioCtx.currentTime;
                try { p.cancelScheduledValues(now); p.setValueAtTime(resume ? 0.0001 : p.value, now); p.linearRampToValueAtTime(resume ? target : 0.0001, now + 0.07); } catch (_) {}
                this.audio.volume = 1; return;
            }
            const A = this.audio, steps = 5, start = A.volume, delta = (resume ? clamp(S.volume, 0, 1) : 0) - start;
            if (this._fadeTimer) this.disp.clearTimeout(this._fadeTimer);
            let n = 0;
            const tick = () => { n++; A.volume = clamp(start + delta * n / steps, 0, 1); if (n < steps) this._fadeTimer = this.disp.timeout(tick, 14); else if (resume) this.applyVolume(); };
            tick();
        }
        async acquireWakeLock() {
            if (!S.wakeLock || !navigator.wakeLock || this.wakeLock) return;
            try { this.wakeLock = await navigator.wakeLock.request('screen'); this.wakeLock.addEventListener('release', () => { this.wakeLock = null; }); } catch (_) {}
        }
        async releaseWakeLock() { if (this.wakeLock) { try { await this.wakeLock.release(); } catch (_) {} this.wakeLock = null; } }
        rememberRead() {
            const item = { url: location.href, title: document.title || location.hostname, ts: Date.now() };
            let list = Array.isArray(S.recentReads) ? S.recentReads : [];
            const limit = Number.isFinite(Number(S.recentReadsLimit)) ? clamp(Number(S.recentReadsLimit), 0, 200) : 20;
            list = [item, ...list.filter(x => x.url !== item.url)].slice(0, limit); S.recentReads = list;
            try { GM_setValue('recentReads', JSON.stringify(list)); } catch (_) {}
            saveSettings();
        }
        setFade(f) { this.fade = f; this.applyVolume(); }
        procOpts() { return { numbersMode: S.numbersMode, lang: S.normLang, userRules: TextProcessor.compileDictionary(S.replacements).rules }; }
        extractOptions() { return { skipNav: S.skipNav, skipEl: this.host, skipCode: S.skipCode, excludeSelectors: (S.domainExclusions || {})[location.hostname] || [] }; }
        currentStartNode() { const c = this.chunks[this.pos], segs = c && (c.segs || [c.seg]); for (const sg of segs || []) { const p = sg.parts.find(x => x.node && x.node.isConnected); if (p) return p.node; } return null; }
        navigateWithSave(url, reason) { if (!url) return false; if (this.isActive()) { this.saveProgress(reason || 'navigate'); this.saveProgressSync(); } location.href = url; return true; }

        headingFor(i) {
            for (let k = i; k >= 0 && k > i - 300; k--) {
                const c = this.chunks[k];
                if (c && c.seg.heading) return c.seg.raw.replace(/[.:;]+$/, '').slice(0, 90);
            }
            return '';
        }

        /* ---------- события аудио ---------- */
        setupAudioEvents() {
            const A = this.audio, d = this.disp;
            const cur = () => this.audioPos === this.pos && this.pos >= 0;
            d.on(A, 'playing', () => { this.clearStall(); if (cur()) this.fsm.to('playing', 'playing'); });
            d.on(A, 'play', () => { /* состояние меняет событие playing */ });
            d.on(A, 'pause', () => {
                if (!cur() || A.ended || this.internalPause) return;
                if (this.fsm.state === 'playing' || this.fsm.state === 'buffering') {
                    this.userPaused = true;
                    this.fsm.to('paused', 'pause-event');
                    this.saveProgress('pause');
                }
            });
            d.on(A, 'ended', () => this.onEnded());
            d.on(A, 'timeupdate', () => {
                this.clearStall();
                if (this.nav) this.nav.check('timeupdate');
                this.bus.emit('progress');
                if (this.fsm.state === 'playing' && S.autoSaveProgress && Date.now() - this.lastSave >= S.progressSaveSec * 1000) this.saveProgress('tick');
            });
            d.on(A, 'loadedmetadata', () => {
                this.urls.releaseStale();
                this.applyPendingSeek();
                const dur = A.duration;
                if (cur() && isFinite(dur) && dur > 1 && this.chunks[this.pos]) {
                    const sample = this.chunks[this.pos].text.length / dur;
                    if (sample > 3 && sample < 60) { this.cps = this.cps * 0.8 + sample * 0.2; S.voiceCps = S.voiceCps || {}; S.voiceCps[S.voice] = this.cps; saveSettings(); }
                }
                this.bus.emit('progress');
            });
            d.on(A, 'durationchange', () => this.bus.emit('progress'));
            d.on(A, 'canplay', () => {
                this.applyPendingSeek();
                if (this.fsm.state === 'buffering' && !this.userPaused && A.paused && cur()) A.play().catch(() => {});
            });
            d.on(A, 'waiting', () => { if (cur() && this.fsm.state === 'playing') this.fsm.to('buffering', 'waiting'); });
            d.on(A, 'stalled', () => {
                if (!cur() || A.paused) return;
                this.clearStall();
                this.stallTimer = d.timeout(() => {
                    if (cur() && !A.paused && A.readyState < 3) this.recoverAudio(this.audioPos, 'stalled');
                }, 10000);
            });
            d.on(A, 'seeking', () => { if (cur() && this.fsm.state === 'playing') this.fsm.to('buffering', 'seeking'); });
            d.on(A, 'seeked', () => {
                this.bus.emit('progress');
                if (cur() && this.fsm.state === 'buffering' && !this.userPaused && !A.paused) this.fsm.to('playing', 'seeked');
                if (cur()) this.saveProgress('seek');
            });
            d.on(A, 'error', () => this.handleAudioError());
            d.on(A, 'abort', () => {});
            d.on(A, 'emptied', () => {});
        }
        clearStall() { if (this.stallTimer) { this.disp.clearTimeout(this.stallTimer); this.stallTimer = null; } }
        pauseInternal() { this.internalPause = true; try { this.audio.pause(); } finally { this.internalPause = false; } }

        applyPendingSeek() {
            const A = this.audio, p = this.pendingSeek;
            if (!p || this.audioPos !== this.pos || !isFinite(A.duration) || A.duration <= 0) return;
            let t = 0;
            if (p.time != null) t = p.time;
            else if (p.fraction != null) t = p.fraction * A.duration;
            else if (p.fromEnd != null) t = A.duration - p.fromEnd;
            this.pendingSeek = null;
            try { A.currentTime = clamp(t, 0, Math.max(0, A.duration - 0.05)); } catch (e) { /* ignore */ }
        }

        /* ---------- ошибки аудио ---------- */
        handleAudioError() {
            const A = this.audio;
            if (!A.getAttribute('src') || this.audioPos < 0) return;
            const err = A.error;
            const names = { 1: 'воспроизведение прервано', 2: 'сетевая ошибка', 3: 'ошибка декодирования', 4: 'формат не поддерживается' };
            this.recoverAudio(this.audioPos, names[err ? err.code : 0] || 'неизвестная ошибка');
        }

        async recoverAudio(i, reason) {
            const chunk = this.chunks[i];
            if (!chunk) return;
            const gen = this.gen;
            this.clearStall();
            this.pauseInternal();
            this.saveProgress('error');
            const n = (this.audioErr.get(chunk.id) || 0) + 1;
            this.audioErr.set(chunk.id, n);
            const savedTime = this.audioPos === i && isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
            if (n === 1) {
                const task = this.queue.get(chunk.id);
                if (task && task.audioBlob && task.audioBlob.size > 0) {
                    this.toast('Ошибка аудио (' + reason + ') — повторяю…');
                    this.pendingSeek = { time: savedTime };
                    this.attach(task, i);
                    return;
                }
            }
            if (n <= 2) {
                this.toast('Ошибка аудио (' + reason + ') — озвучиваю заново…');
                await this.cache.remove(chunk.text);
                if (gen !== this.gen) return;
                this.pendingSeek = { time: savedTime };
                this.fsm.to('loading', 'recover');
                try {
                    const t = await this.queue.request(chunk, 0, { force: true, index: i }).promise;
                    if (gen !== this.gen) return;
                    this.attach(t, i);
                } catch (e) { if (gen === this.gen && !(e && e.cancelled)) this.fail(e, i); }
                return;
            }
            this.fail(mkErr('Аудиофрагмент не воспроизводится (' + reason + ')', 'audio'), i);
        }

        fail(err, i) {
            this.audioPos = -1;
            this.lastPlayerError = { message: err && err.message ? err.message : 'Ошибка озвучки', index: i };
            this.fsm.to('error', 'fail');
            this.toast(this.lastPlayerError.message + ' — нажмите ▶, чтобы повторить', true);
            this.bus.emit('queue');
            this.saveProgress('error');
        }

        /* ---------- воспроизведение ---------- */
        isCurrent() { return this.audioPos === this.pos && this.pos >= 0; }

        async playChunk(i, opts) {
            opts = opts || {};
            if (this.destroyed) return;
            this.ensureAudioGraph();
            if (i < 0) i = 0;
            while (i < this.chunks.length && this.chunks[i].dead) i++;
            if (i >= this.chunks.length) { this.onEndOfQueue(); return; }
            if (this.gapTimer) { this.disp.clearTimeout(this.gapTimer); this.gapTimer = null; }
            if (this._pauseRampTimer) { this.disp.clearTimeout(this._pauseRampTimer); this._pauseRampTimer = null; }
            const gen = ++this.gen;
            this.pos = i;
            this.lastPlayerError = null;
            this.pendingSeek = opts.seekTime != null ? { time: opts.seekTime } : opts.seekFraction != null ? { fraction: opts.seekFraction }
                : opts.seekFromEnd != null ? { fromEnd: opts.seekFromEnd } : null;
            if (!opts.keepAudioErr) this.audioErr.delete(this.chunks[i].id);
            this.pauseInternal();
            this.clearStall();
            this.fsm.to('loading', 'playChunk');
            this.highlightCurrent();
            this.saveProgress('chunk');
            const chunk = this.chunks[i];
            const task = this.queue.request(chunk, 0, { index: i, force: this.forceIds.delete(chunk.id) });
            this.bus.emit('queue');
            try {
                const t = await task.promise;
                if (gen !== this.gen) return;
                this.prefetchAround(i);
                this.attach(t, i);
            } catch (e) {
                if (gen !== this.gen || (e && e.cancelled)) return;
                this.fail(e, i);
            }
        }

        attach(task, i) {
            this.ensureAudioGraph();
            const A = this.audio, gen = this.gen;
            const url = this.urls.acquire(task.audioBlob);
            this.audioPos = i;
            this.curTask = task;
            this.queue.markPlaying(task.chunkId);
            A.src = url;
            A.defaultPlaybackRate = S.speed;
            A.playbackRate = S.speed;
            this.applyVolume();
            this.disp.timeout(() => this.urls.releaseStale(), 5000);
            this.updateMediaMeta();
            this.bus.emit('progress');
            if (this.userPaused) { this.fsm.to('paused', 'attach-paused'); return; }
            this.acquireWakeLock();
            if (this.audioCtx && this.audioCtx.state === 'suspended') this.audioCtx.resume().catch(() => {});
            A.play().catch((e) => {
                if (gen !== this.gen || (e && e.name === 'AbortError')) return;
                this.userPaused = true;
                this.fsm.to('paused', 'autoplay-blocked');
                this.toast('Браузер заблокировал автовоспроизведение — нажмите ▶', true);
            });
        }

        prefetchAround(i) {
            const count = this.cache.quotaHit ? Math.min(1, S.prefetch) : S.prefetch;
            const keep = new Set();
            for (let k = Math.max(0, i - 1); k <= Math.min(this.chunks.length - 1, i + count + 1); k++) keep.add(this.chunks[k].id);
            this.queue.keepOnly(keep);
            for (let k = 1; k <= count; k++) {
                const c = this.chunks[i + k];
                if (!c || c.dead) continue;
                this.queue.request(c, k, { index: i + k, force: this.forceIds.delete(c.id) });
            }
        }

        highlightCurrent() {
            const c = this.chunks[this.pos];
            const rs = c ? c.segs.map(segRange).filter(Boolean) : [];
            setHL('reading', rs);
            if (rs[0] && S.autoScroll && !(this.ui && this.ui.userScrollAway)) scrollToRange(rs[0]);
        }

        onEnded() {
            if (!this.isCurrent()) return;
            const chunk = this.chunks[this.pos];
            this.queue.markCompleted(chunk.id);
            this.saveProgress('ended');
            if (this.stopAfterChunk >= 0 && this.pos >= this.stopAfterChunk) {
                this.stopAfterChunk = -1; this.userPaused = true; this.pauseInternal(); this.fsm.to('paused', 'selection-complete');
                this.toast('Выделенный фрагмент дочитан'); this.saveProgress('selection-complete'); return;
            }
            let next = this.pos + 1;
            while (next < this.chunks.length && this.chunks[next].dead) next++;
            if (next >= this.chunks.length) { this.onEndOfQueue(); return; }
            if (this.sleep.mode === 'chunk') {
                this.sleep.clear();
                this.userPaused = true;
                this.toast('Таймер сна: пауза после фрагмента');
                this.playChunk(next);
                return;
            }
            const gap = this.chunks[next].seg !== chunk.seg ? S.paragraphPauseMs : 0;
            if (gap > 0) {
                this.nextAfterGap = next;
                this.gapTimer = this.disp.timeout(() => { this.gapTimer = null; this.playChunk(next); }, gap);
            } else this.playChunk(next);
        }

        onEndOfQueue() {
            const start = this.chunks.length;
            const added = this.appendNew();
            if (added > 0) { this.playChunk(start); return; }
            this.finishReading();
        }

        finishReading() {
            this.saveProgress('completed');
            if (this.sleep.mode === 'chapter') {
                this.sleep.clear();
                this.toast('Глава дочитана — сработал таймер сна');
                this.completeAndStop();
                return;
            }
            if (S.autoNext) { this.advanceChapter(); return; }
            this.toast('Текст дочитан до конца');
            this.completeAndStop();
        }

        completeAndStop() {
            this.releaseWakeLock();
            this.pauseInternal();
            setHL('reading', []);
            this.audioPos = -1;
            this.fsm.to('completed', 'finish');
            this.queue.cancelAll();
            this.bus.emit('queue');
        }

        /* ---------- управление ---------- */
        play() {
            if (this.audioCtx && this.audioCtx.state === 'suspended') this.audioCtx.resume().catch(() => {});
            const st = this.fsm.state;
            if (st === 'idle' || st === 'completed') { this.startOrResume(); return; }
            this.userPaused = false;
            if (this._pauseRampTimer) { this.disp.clearTimeout(this._pauseRampTimer); this._pauseRampTimer = null; }
            this.acquireWakeLock();
            if (st === 'paused') {
                if (this._pausedAt && Date.now() - this._pausedAt >= 30000 && S.resumeRewind > 0 && this.isCurrent()) {
                    this.audio.currentTime = Math.max(0, this.audio.currentTime - S.resumeRewind);
                }
                if (this.isCurrent() && this.audio.getAttribute('src') && !this.audio.ended) {
                    this.microFade(true);
                    this.audio.play().then(() => {}).catch(() => this.toast('Не удалось продолжить воспроизведение', true));
                } else this.playChunk(this.pos);
            } else if (st === 'error') {
                this.audioErr.delete(this.chunks[this.pos] && this.chunks[this.pos].id);
                const savedT = this.lastRecord && this.lastRecord.chunkHash === (this.chunks[this.pos] || {}).hash ? this.lastRecord.time : 0;
                this.queue.retryFailed();
                this.playChunk(this.pos, { seekTime: savedT || null });
            }
        }
        pause() {
            if (this.gapTimer) {
                this.releaseWakeLock();
                this.disp.clearTimeout(this.gapTimer);
                this.gapTimer = null;
                this.userPaused = true;
                this.playChunk(this.nextAfterGap);
                return;
            }
            this.userPaused = true; this._pausedAt = Date.now(); this.releaseWakeLock();
            if (this.fsm.state === 'playing' || this.fsm.state === 'buffering') {
                this.microFade(false);
                if (this._pauseRampTimer) this.disp.clearTimeout(this._pauseRampTimer);
                this._pauseRampTimer = this.disp.timeout(() => {
                    this._pauseRampTimer = null;
                    this.pauseInternal();
                    this.applyVolume();
                    this.fsm.to('paused', 'pause');
                    this.saveProgress('pause');
                }, 70);
            } else this.bus.emit('state', this.fsm.state, this.fsm.state, 'pause-flag');
        }
        togglePause() {
            const st = this.fsm.state;
            if (st === 'idle' || st === 'completed') { this.startOrResume(); return; }
            if (this.userPaused || st === 'paused' || st === 'error') this.play(); else this.pause();
        }
        stop() {
            this.saveProgress('stop');
            this.saveProgressSync();
            this.listenSession++;
            this.sleep.clear();
            this.stopInternal({});
            this.refreshResumeInfo();
        }

        stopInternal(o) {
            o = o || {};
            this.gen++;
            this.queue.cancelAll();
            this.forceIds.clear();
            if (this.gapTimer) { this.disp.clearTimeout(this.gapTimer); this.gapTimer = null; }
            this.clearStall();
            this.pauseInternal();
            this.releaseWakeLock();
            const A = this.audio;
            this.audioPos = -1;
            A.removeAttribute('src');
            try { A.load(); } catch (e) { /* ignore */ }
            this.urls.releaseAll();
            if (this.observer) { this.observer.disconnect(); this.observer = null; }
            if (this.mutTimer) { this.disp.clearTimeout(this.mutTimer); this.mutTimer = null; }
            setHL('reading', []);
            this.chunks = []; this.cum = [0]; this.pos = -1; this.curTask = null;
            this.userPaused = false; this.pendingSeek = null; this.lastPlayerError = null; this.stopAfterChunk = -1;
            if (this.ui) { this.ui.userScrollAway = false; this.ui.e['back-active'].hidden = true; }
            if (this._pauseRampTimer) { this.disp.clearTimeout(this._pauseRampTimer); this._pauseRampTimer = null; }
            this.audioErr.clear();
            this.scopeRoot = null;
            if (!o.keepSleep) this.setFade(1);
            this.fsm.to('idle', 'stop');
            this.bus.emit('queue');
            this.bus.emit('progress');
        }

        startOrResume() {
            const sel = this.selectionNode();
            if (sel) { this.startReading(sel); return; }
            if (this.resumeRecord && !this.resumeRecord.completed) this.resumeFrom(this.resumeRecord);
            else this.startReading(null);
        }

        selectionNode() {
            const s = getSelection();
            if (!s || s.isCollapsed || !s.anchorNode) return null;
            let n = s.anchorNode;
            if (n.nodeType === 1) {
                const from = n.childNodes[s.anchorOffset] || n;
                if (from.nodeType === 3) n = from;
                else {
                    const w = document.createTreeWalker(from, NodeFilter.SHOW_TEXT, { acceptNode: (t) => /\S/.test(t.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
                    n = w.nextNode();
                }
            }
            return n && n.nodeType === 3 && !this.host.contains(n) ? n : null;
        }

        segStart(i) {
            const s = this.chunks[i].seg;
            while (i > 0 && this.chunks[i - 1].seg === s) i--;
            return i;
        }
        jump(dir) {
            if (!this.isActive() || !this.chunks.length) return;
            this.userPaused = false;
            let t;
            if (dir > 0) {
                const s = this.chunks[this.pos].seg;
                t = this.pos + 1;
                while (t < this.chunks.length && this.chunks[t].seg === s) t++;
            } else {
                const st = this.segStart(this.pos);
                t = st < this.pos ? st : (st > 0 ? this.segStart(st - 1) : 0);
            }
            this.playChunk(t);
        }

        seekBy(sec) {
            if (!this.isActive() || !this.isCurrent() || !isFinite(this.audio.duration)) return;
            const t = this.audio.currentTime + sec, dur = this.audio.duration;
            if (t < 0) {
                let k = this.pos - 1;
                while (k >= 0 && this.chunks[k].dead) k--;
                if (k < 0) { this.audio.currentTime = 0; return; }
                this.userPaused = false; this.playChunk(k, { seekFromEnd: -t });
            } else if (t > dur) { this.userPaused = false; this.playChunk(this.pos + 1, { seekTime: t - dur }); }
            else this.audio.currentTime = t;
        }
        seekInChunk(time) {
            if (!this.isCurrent() || !isFinite(this.audio.duration)) return;
            this.audio.currentTime = clamp(time, 0, this.audio.duration);
        }
        seekToFraction(fr) {
            if (!this.isActive() || !this.chunks.length) return;
            const total = this.cum[this.chunks.length];
            const target = clamp(fr, 0, 1) * total;
            let idx = 0;
            while (idx + 1 < this.chunks.length && this.cum[idx + 1] <= target) idx++;
            const within = clamp((target - this.cum[idx]) / Math.max(1, this.chunks[idx].text.length), 0, 0.98);
            this.userPaused = false;
            this.playChunk(idx, { seekFraction: within });
        }

        async regenerate() {
            if (!this.isActive() || this.pos < 0) return;
            const s = this.chunks[this.pos].seg;
            const st = this.segStart(this.pos);
            const ids = [];
            for (let k = st; k < this.chunks.length && this.chunks[k].seg === s; k++) ids.push(k);
            this.toast('Озвучиваю абзац заново…');
            for (const k of ids) {
                this.forceIds.add(this.chunks[k].id);
                await this.cache.remove(this.chunks[k].text);
            }
            this.userPaused = false;
            this.playChunk(st);
        }

        exportCurrent() {
            const c = this.chunks[this.pos];
            const t = c && this.queue.get(c.id);
            if (!t || !t.audioBlob) { this.toast('Аудио текущего фрагмента ещё не готово', true); return; }
            const base = (this.headingFor(this.pos) || document.title || 'audiocpp').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60);
            const a = document.createElement('a');
            const u = URL.createObjectURL(t.audioBlob);
            a.href = u;
            a.download = `${base}_${String(this.pos + 1).padStart(4, '0')}.${mimeToExt(t.audioBlob.type)}`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            this.disp.timeout(() => URL.revokeObjectURL(u), 15000);
        }

        changeSpeed(v) {
            v = clamp(Math.round(v * 20) / 20, 0.5, 3);
            S.speed = v;
            this.audio.defaultPlaybackRate = v;
            this.audio.playbackRate = v;
            saveSettings();
            this.bus.emit('settings');
        }
        changeVolume(v) { S.volume = clamp(v, 0, 1); this.applyVolume(); saveSettings(); this.bus.emit('settings'); }

        /* ---------- построение очереди ---------- */
        chunkify(seg) {
            const { text, lang } = TextProcessor.process(seg.raw, this.procOpts());
            if (TextProcessor.isJunk(text)) return [];
            let t = text;
            if (!/[.!?…:;»"”)]$/.test(t)) t += '.';
            return TextProcessor.splitText(t, { target: S.targetChars, max: S.maxChars })
                .filter(p => !TextProcessor.isJunk(p))
                .map((p, ord) => ({ id: seg.id + '~' + ord, seg, segs: [seg], ord, text: p, lang, hash: hashStr(p), dead: false }));
        }
        mergeOpts() { return { enabled: S.mergeShort, cur: S.mergeCurChars, small: S.mergeSmallChars, limit: S.mergeLimitChars, max: S.maxChars }; }
        buildChunks(segs) {
            const items = [];
            for (const seg of segs) {
                if (this.rctx.seen.has(seg.parts[0].node)) continue;
                seg.parts.forEach(p => this.rctx.seen.add(p.node));
                if (S.skipNav && ContentExtractor.isMenuLike(seg)) continue;
                const cs = this.chunkify(seg);
                if (!cs.length) continue;
                const joined = cs.map(c => c.text).join(' ');
                if (S.skipRepeats && joined.length >= 30 && joined === this.rctx.lastText) continue;
                this.rctx.lastText = joined;
                items.push({ seg, chunks: cs });
            }
            return ChunkMerger.merge(items, this.mergeOpts());
        }
        setChunks(arr) { this.chunks = arr; this.cum = [0]; this.rebuildCumFrom(0); this.bus.emit('queue'); }
        rebuildCumFrom(start) {
            start = Math.max(0, Math.min(this.chunks.length, Number(start) || 0));
            if (!Array.isArray(this.cum)) this.cum = [0];
            if (start === 0) this.cum[0] = 0;
            else if (!Number.isFinite(this.cum[start])) { start = 0; this.cum[0] = 0; }
            for (let i = start; i < this.chunks.length; i++) this.cum[i + 1] = (this.cum[i] || 0) + (this.chunks[i].text || '').length;
            this.cum.length = this.chunks.length + 1;
        }
        appendNew() {
            if (!this.scopeRoot) return 0;
            const root = this.scopeRoot.isConnected ? this.scopeRoot : document.body;
            const more = this.buildChunks(ContentExtractor.extract(root, this.extractOptions()));
            if (!more.length) return 0;
            const oldLen = this.chunks.length;
            this.chunks = this.chunks.concat(more);
            this.rebuildCumFrom(oldLen);
            this.bus.emit('queue');
            return more.length;
        }

        extractAll() { return ContentExtractor.extract(document.body, this.extractOptions()); }

        beginChapterMeta(all, rootEl) {
            this.chapterId = chapterIdOf(location);
            this.bookId = bookIdOf(location);
            this.scopeRoot = rootEl;
            this.scopeSel = ContentExtractor.cssPath(rootEl);
            this.pageHash = hashStr(all.slice(0, 12).map(s => s.id).join('|'));
        }

        watchDom() {
            if (this.observer) this.observer.disconnect();
            const root = this.scopeRoot || document.body;
            this.observer = new MutationObserver((muts) => {
                let relevant = false;
                for (const m of muts) {
                    if (this.host.contains(m.target)) continue;
                    relevant = true;
                    if (m.addedNodes && m.addedNodes.length) this.mutAdded = true;
                }
                if (!relevant) return;
                if (this.mutTimer) this.disp.clearTimeout(this.mutTimer);
                this.mutTimer = this.disp.timeout(() => { this.mutTimer = null; this.reconcile(); }, 600);
            });
            this.observer.observe(root, { childList: true, subtree: true, characterData: true });
        }

        reconcile() {
            if (!this.isActive() || this.destroyed) return;
            if (Date.now() - this.lastReconcile < 1000) {
                this.mutTimer = this.disp.timeout(() => { this.mutTimer = null; this.reconcile(); }, 1000);
                return;
            }
            this.lastReconcile = Date.now();
            const from = this.pos >= 0 && this.chunks[this.pos] ? this.segStart(this.pos) : 0;
            const units = [];
            for (let i = from; i < this.chunks.length;) {
                let j = i;
                while (j + 1 < this.chunks.length && this.chunks[j + 1].seg === this.chunks[i].seg) j++;
                const segs = [], seenSegs = new Set();
                for (let k = i; k <= j; k++) for (const sg of this.chunks[k].segs) if (!seenSegs.has(sg)) { seenSegs.add(sg); segs.push(sg); }
                units.push({ first: i, last: j, segs });
                i = j + 1;
            }
            const stale = [];
            for (const u of units) {
                const conn = u.segs.map(sg => sg.parts.filter(p => p.node.isConnected));
                if (conn.every(c => !c.length)) {
                    for (let k = u.first; k <= u.last; k++) this.chunks[k].dead = true;
                    if (this.pos >= u.first && this.pos <= u.last) setHL('reading', []);
                    continue;
                }
                const changed = u.segs.some((sg, k) => conn[k].length !== sg.parts.length || conn[k].some(p => p.node.nodeValue !== p.val));
                if (changed && u.first > this.pos) stale.push(u);
            }
            if (stale.length) {
                const root = this.scopeRoot && this.scopeRoot.isConnected ? this.scopeRoot : document.body;
                const fresh = ContentExtractor.extract(root, this.extractOptions());
                const map = ContentExtractor.nodeMap(fresh);
                const ops = stale.map((u) => {
                    const ns = [], nsSet = new Set();
                    for (const sg of u.segs) {
                        const first = sg.parts.find(p => p.node.isConnected);
                        const idx = first ? map.get(first.node) : undefined;
                        if (idx !== undefined && !nsSet.has(fresh[idx])) { nsSet.add(fresh[idx]); ns.push(fresh[idx]); }
                    }
                    return { u, ns };
                });
                const earliest = Math.min(...ops.map(x => x.u.first));
                for (const { u, ns } of ops.reverse()) {
                    for (let k = u.first; k <= u.last; k++) this.queue.cancel(this.chunks[k].id);
                    ns.forEach(sg => sg.parts.forEach(p => this.rctx.seen.add(p.node)));
                    const items = ns.map(sg => ({ seg: sg, chunks: this.chunkify(sg) })).filter(it => it.chunks.length);
                    const merged = ChunkMerger.merge(items, this.mergeOpts());
                    const removedCount = u.last - u.first + 1;
                    this.chunks.splice(u.first, removedCount, ...merged);
                    if (this.stopAfterChunk >= u.first) this.stopAfterChunk += merged.length - removedCount;
                }
                this.rebuildCumFrom(earliest);
                this.bus.emit('queue');
            }
            let appended = 0;
            if (this.mutAdded) {
                this.mutAdded = false;
                if (this.pos >= this.chunks.length - 3) appended = this.appendNew();
            }
            if (this.isActive() && (stale.length > 0 || appended > 0)) this.prefetchAround(this.pos);
            this.bus.emit('queue');
        }

        /* ---------- запуск ---------- */
        async startReading(startNode, opts) {
            opts = opts || {};
            if (this.destroyed) return;
            const user = opts.user !== false;
            if (user) { GM_deleteValue('autoNextChain'); this.listenSession++; }
            if (opts.selectionOnly && opts.selectionStartNode && opts.selectionEndNode) {
                this.selectionBounds = { startNode: opts.selectionStartNode, startOffset: Number(opts.selectionStartOffset) || 0, endNode: opts.selectionEndNode, endOffset: Number(opts.selectionEndOffset) || 0 };
            } else if (!opts.selectionOnly) this.selectionBounds = null;
            this.stopInternal({ keepSleep: true });
            const all = this.extractAll();
            if (!all.length) { this.toast('На странице нет подходящего текста', true); return; }
            const main = ContentExtractor.guessMainRoot(all);
            const map = ContentExtractor.nodeMap(all);
            let startIdx;
            if (startNode) {
                startIdx = ContentExtractor.findSegIndex(all, map, startNode, false);
                if (startIdx < 0) { this.toast('В выбранном месте нет текста', true); return; }
            } else {
                startIdx = all.findIndex(s => main.contains(s.parts[0].node));
                if (startIdx < 0) startIdx = 0;
            }
            let list = all, si = startIdx, rootEl = document.body;
            if (S.scopeMode === 'main' && main !== document.body) {
                const inMain = all.filter(s => main.contains(s.parts[0].node));
                const k = inMain.indexOf(all[startIdx]);
                if (k >= 0) { list = inMain; si = k; rootEl = main; }
            }
            this.rctx = { seen: new WeakSet(), lastText: '' };
            this.beginChapterMeta(all, rootEl);
            list.slice(0, si).forEach(s => s.parts.forEach(p => this.rctx.seen.add(p.node)));
            let readList = list.slice(si);
            if (opts.selectionOnly) {
                const endIdx = opts.selectionEndNode ? ContentExtractor.findSegIndex(all, map, opts.selectionEndNode, false) : startIdx;
                const localEnd = endIdx >= 0 ? list.indexOf(all[endIdx]) : -1;
                if (localEnd >= si) readList = list.slice(si, localEnd + 1);
                else if (endIdx < 0 && opts.selectionEndNode) {
                    const lastSeg = list[list.length - 1], lastNode = lastSeg && lastSeg.parts[lastSeg.parts.length - 1].node;
                    let afterLast = false;
                    try { afterLast = !!(lastNode && (lastNode.compareDocumentPosition(opts.selectionEndNode) & Node.DOCUMENT_POSITION_FOLLOWING)); } catch (_) {}
                    readList = afterLast ? list.slice(si) : [];
                } else readList = [];
            }
            if (opts.selectionOnly && opts.selectionStartNode && opts.selectionEndNode) {
                const sn = opts.selectionStartNode, en = opts.selectionEndNode, so = Math.max(0, Number(opts.selectionStartOffset) || 0), eo = Math.max(0, Number(opts.selectionEndOffset) || 0);
                let started = false, ended = false; const clipped = [];
                for (const seg of readList) {
                    let parts = seg.parts.map(p => ({ node: p.node, heading: p.heading, val: p.val }));
                    if (!started) {
                        let ix = parts.findIndex(p => p.node === sn);
                        const exact = ix >= 0;
                        if (ix < 0) ix = parts.findIndex(p => { try { return !!(sn.compareDocumentPosition(p.node) & Node.DOCUMENT_POSITION_FOLLOWING); } catch (_) { return false; } });
                        if (ix < 0) continue;
                        parts = parts.slice(ix);
                        if (parts.length && parts[0].node.nodeType === 3) parts[0].val = parts[0].val.slice(exact ? so : 0);
                        started = true;
                    }
                    if (started && !ended) {
                        let ix = parts.findIndex(p => p.node === en);
                        const exact = ix >= 0;
                        if (ix < 0) {
                            for (let j = parts.length - 1; j >= 0; j--) {
                                try { if (parts[j].node.compareDocumentPosition(en) & Node.DOCUMENT_POSITION_FOLLOWING) { ix = j; break; } } catch (_) {}
                            }
                        }
                        if (ix >= 0) {
                            if (sn === en && parts[0] && parts[0].node.nodeType === 3) {
                                parts[0].val = parts[0].val.slice(0, Math.max(0, eo - so));
                                parts = parts.slice(0, 1);
                            } else {
                                if (exact && parts[ix].node.nodeType === 3) parts[ix].val = parts[ix].val.slice(0, eo);
                                parts = parts.slice(0, ix + 1);
                            }
                            ended = true;
                        }
                    }
                    const raw = parts.map(p => p.val).join('').replace(/\s+/g, ' ').trim();
                    if (raw) clipped.push(Object.assign({}, seg, { parts, raw }));
                    if (ended) break;
                }
                readList = clipped;
            }
            const built = this.buildChunks(readList);
            if (!built.length) { this.toast('Нет подходящего текста для чтения', true); this.stopInternal({}); return; }
            this.setChunks(built);
            this.userPaused = !!opts.userPaused;
            this.stopAfterChunk = opts.selectionOnly ? built.length - 1 : (opts.stopAfterChunk == null ? -1 : opts.stopAfterChunk);
            this.rememberRead();
            if (this.ui && this.ui.e['selection-pill']) this.ui.e['selection-pill'].hidden = true;
            this.watchDom();
            this.playChunk(0);
        }

        rechunkFromCurrent() {
            if (!this.isActive() || this.pos < 0 || !this.chunks[this.pos]) return false;
            const wasPaused = !!this.userPaused, oldStop = this.stopAfterChunk, oldSession = this.listenSession, wasAway = !!(this.ui && this.ui.userScrollAway);
            const node = this.currentStartNode();
            let endNode = null;
            if (oldStop >= 0 && this.chunks[oldStop]) {
                const endChunk = this.chunks[oldStop], last = (endChunk.segs || [endChunk.seg]).slice(-1)[0];
                const part = last && last.parts && last.parts.slice(-1)[0];
                endNode = part && part.node;
            }
            if (!node || !node.isConnected) { this.queue.keepOnly(new Set()); this.prefetchAround(this.pos); return false; }
            const selectionOnly = oldStop >= 0;
            const bounds = selectionOnly && this.selectionBounds && this.selectionBounds.startNode && this.selectionBounds.startNode.isConnected && this.selectionBounds.endNode && this.selectionBounds.endNode.isConnected ? this.selectionBounds : null;
            const fallbackEnd = endNode || node;
            this.startReading(bounds ? bounds.startNode : node, {
                user: false, selectionOnly,
                selectionStartNode: bounds ? bounds.startNode : node,
                selectionStartOffset: bounds ? bounds.startOffset : 0,
                selectionEndNode: bounds ? bounds.endNode : fallbackEnd,
                selectionEndOffset: bounds ? bounds.endOffset : (fallbackEnd && fallbackEnd.nodeType === 3 ? fallbackEnd.nodeValue.length : 0),
                stopAfterChunk: oldStop, userPaused: wasPaused
            });
            this.listenSession = oldSession;
            if (this.ui && wasAway) { this.ui.userScrollAway = true; this.ui.e['back-active'].hidden = false; }
            return true;
        }

        async resumeFrom(rec) {
            if (this.destroyed || !rec) return;
            this.listenSession++;
            this.stopInternal({ keepSleep: true });
            let rootEl = null;
            if (rec.scopeSel) { try { rootEl = document.querySelector(rec.scopeSel); } catch (e) { /* ignore */ } }
            const root = rootEl || document.body;
            const segs = ContentExtractor.extract(root, this.extractOptions());
            this.rctx = { seen: new WeakSet(), lastText: '' };
            this.beginChapterMeta(segs, root);
            const built = this.buildChunks(segs);
            const loc = ProgressLocator.locate(rec, built);
            if (loc.index < 0) { this.toast('Не удалось найти сохранённое место. Читаю с начала.', true); if (!built.length) { this.stopInternal({}); return; } loc.index = 0; loc.reason = 'none'; }
            this.setChunks(built);
            const chunk = built[loc.index];
            let seekTime = null;
            if (rec.time > 0 && rec.chunkHash && chunk.hash === rec.chunkHash) seekTime = Math.max(0, rec.time - (S.resumeRewind || 0));
            if (this.pageHash && rec.pageHash && rec.pageHash !== this.pageHash && loc.reason !== 'exact') this.toast('Страница изменилась — найдено ближайшее место');
            else if (loc.reason === 'snippet' || loc.reason === 'context' || loc.reason === 'percent') this.toast('Точное место не найдено — продолжаю с ближайшего');
            this.userPaused = false;
            this.watchDom();
            this.playChunk(loc.index, { seekTime });
        }

        /* ---------- прогресс ---------- */
        buildRecord(completed) {
            const c = this.chunks[this.pos];
            if (!c) return null;
            const total = this.cum[this.chunks.length] || 1;
            const A = this.audio;
            const within = this.isCurrent() && A.duration > 0 && isFinite(A.duration) ? clamp(A.currentTime / A.duration, 0, 1) * c.text.length : 0;
            const prev = this.chunks[this.segStart(this.pos) - 1], next = this.chunks.find((x, i) => i > this.pos && x.seg !== c.seg);
            return {
                key: this.chapterId, bookId: this.bookId, url: location.href,
                bookTitle: document.title || location.hostname, chapterTitle: this.headingFor(this.pos),
                segId: c.seg.id, ord: c.ord, chunkHash: c.hash, snippet: c.text.slice(0, 80),
                ctxPrev: prev ? hashStr(prev.seg.id) : null, ctxNext: next ? hashStr(next.seg.id) : null,
                time: this.isCurrent() && isFinite(A.currentTime) ? A.currentTime : 0,
                duration: isFinite(A.duration) ? A.duration : 0,
                voice: S.voice, percent: completed ? 1 : clamp((this.cum[this.pos] + within) / total, 0, 1),
                scopeSel: this.scopeSel, pageHash: this.pageHash, ts: Date.now(), completed: !!completed, v: 6
            };
        }
        saveProgress(reason) {
            if (this.destroyed || (!S.autoSaveProgress && reason === 'tick')) return;
            const rec = this.buildRecord(reason === 'completed');
            if (!rec) return;
            this.lastSave = Date.now();
            this.lastRecord = rec;
            this.progress.save(rec).then(() => {
                if (rec.key === this.chapterId) { this.resumeRecord = rec; this.bus.emit('resume'); }
            }).catch((e) => log('не удалось сохранить прогресс', e));
        }
        saveProgressSync() {
            try {
                const rec = this.buildRecord(false) || this.lastRecord;
                if (rec) { this.lastRecord = rec; GM_setValue('progressPending', JSON.stringify(rec)); }
            } catch (e) { /* ignore */ }
        }
        async refreshResumeInfo() {
            try { this.resumeRecord = await this.progress.load(this.chapterId); } catch (e) { this.resumeRecord = null; }
            this.bus.emit('resume');
        }

        /* ---------- глава / автопереход ---------- */
        contentSignature() {
            const segs = this.extractAll();
            return segs.length ? segs[0].raw.slice(0, 120) + '|' + segs.length : '';
        }
        readChain() {
            try {
                const v = GM_getValue('autoNextChain', null);
                const c = v ? (typeof v === 'string' ? JSON.parse(v) : v) : null;
                if (c && Array.isArray(c.ids) && Date.now() - (c.ts || 0) < 6 * 3600 * 1000) return c;
            } catch (e) { /* ignore */ }
            return { ids: [], ts: Date.now() };
        }
        refreshChapterLinks() {
            const prevRel = document.querySelector('a[rel~="prev"][href]');
            const nextRel = document.querySelector('a[rel~="next"][href]');
            const prevRe = /^\s*(prev(ious)?(\s+(page|chapter))?|назад|предыдущ\w*(\s+\w+)?|[‹«←])\s*[‹«←]?\s*$/i;
            const nextRe = /^\s*(next(\s+(page|chapter))?|следующ\w*(\s+\w+)?|след\.?(\s*глава)?|далее|дальше|вперёд|вперед|[›»>→])\s*[›»>→]?\s*$/i;
            let prev = prevRel ? { el: prevRel, href: prevRel.href } : null, next = nextRel ? { el: nextRel, href: nextRel.href } : null;
            if (!prev || !next) {
                for (const a of document.querySelectorAll('a[href]')) {
                    if (!prev) {
                        const label = (a.innerText || a.getAttribute('aria-label') || a.title || '').trim();
                        if (label && label.length < 30 && prevRe.test(label) && a.getClientRects().length) prev = { el: a, href: a.href };
                    }
                    if (!next) {
                        const h = a.getAttribute('href') || '', label = (a.innerText || a.getAttribute('aria-label') || a.title || '').trim();
                        if (h && !h.startsWith('#') && !/^javascript:/i.test(h) && label && label.length < 30 && nextRe.test(label) && a.getClientRects().length) next = { el: a, href: a.href };
                    }
                    if (prev && next) break;
                }
            }
            if (!next) { const l = document.querySelector('link[rel="next"][href]'); if (l) next = { el: null, href: l.href }; }
            this.chapterLinks = { prev, next };
            return this.chapterLinks;
        }
        scheduleChapterLinkRefresh() {
            if (this.chapterLinkTimer) this.disp.clearTimeout(this.chapterLinkTimer);
            this.chapterLinkTimer = this.disp.timeout(() => { this.chapterLinkTimer = null; this.refreshChapterLinks(); this.bus.emit('state', this.fsm.state, this.fsm.state, 'chapter-links'); }, 180);
        }
        findPrevLink() { return this.chapterLinks.prev; }
        findNextLink() { return this.chapterLinks.next; }
        validateNext(link) {
            let u;
            try { u = new URL(link.href, location.href); } catch (e) { return { ok: false, msg: 'Некорректная ссылка «Следующая»' }; }
            if (!/^https?:$/.test(u.protocol)) return { ok: false, msg: 'Ссылка «Следующая» ведёт не на веб-страницу' };
            if (u.origin !== location.origin && !S.allowCrossOriginNext) return { ok: false, msg: 'Ссылка «Следующая» ведёт на другой сайт — автопереход отменён' };
            const id = chapterIdOf(u);
            if (id === this.chapterId) return { ok: false, msg: 'Ссылка «Следующая» ведёт на ту же страницу' };
            if (link.el && link.el.closest('#comments,.comments,[id^="comment"],[class*="comment"],[class*="advert"],[class*="sponsor"]')) return { ok: false, msg: 'Ссылка «Следующая» находится в рекламе/комментариях' };
            if (link.el && /sponsored|ugc/i.test(link.el.getAttribute('rel') || '')) return { ok: false, msg: 'Ссылка «Следующая» помечена как рекламная' };
            const chain = this.readChain();
            if (chain.ids.length >= S.maxAutoNext) return { ok: false, msg: 'Достигнут лимит автоперехода (' + S.maxAutoNext + ')' };
            if (chain.ids.includes(id)) return { ok: false, msg: 'Автопереход зациклился — остановлен' };
            return { ok: true, id, chain };
        }
        advanceChapter() {
            const link = this.findNextLink();
            if (!link) { this.toast('Следующая страница не найдена'); this.completeAndStop(); return; }
            const v = this.validateNext(link);
            if (!v.ok) { this.toast(v.msg, true); this.completeAndStop(); return; }
            const from = this.chapterId;
            v.chain.ids.push(from);
            v.chain.ts = Date.now();
            GM_setValue('autoNextChain', JSON.stringify(v.chain));
            const info = { ts: Date.now(), origin: location.origin, from, sig: this.contentSignature(), sleep: this.sleep.snapshot() };
            GM_setValue('autoNext', JSON.stringify(info));
            this.pendingAuto = info;
            this.toast('Переход на следующую страницу…');
            this.stopInternal({ keepSleep: true });
            if (link.el && link.el.target !== '_blank') link.el.click(); else location.href = link.href;
            this.disp.timeout(() => {
                if (this.destroyed || !this.pendingAuto || this.pendingAuto !== info) return;
                this.pendingAuto = null;
                GM_deleteValue('autoNext');
                if (this.contentSignature() !== info.sig) this.continueAutoNext(info);
                else this.toast('Следующая страница не открылась', true);
            }, 4000);
        }
        waitForContent(maxMs) {
            return new Promise((resolve) => {
                const t0 = Date.now();
                const tick = () => {
                    if (this.destroyed) { resolve(false); return; }
                    let ok = false;
                    try { ok = this.extractAll().reduce((a, s) => a + s.raw.length, 0) >= 150; } catch (e) { /* ignore */ }
                    if (ok) { resolve(true); return; }
                    if (Date.now() - t0 > maxMs) { resolve(false); return; }
                    this.disp.timeout(tick, 500);
                };
                tick();
            });
        }
        async continueAutoNext(info) {
            const id = chapterIdOf(location);
            const chain = this.readChain();
            if (id === info.from) { this.toast('Автопереход: адрес страницы не изменился', true); return; }
            if (chain.ids.includes(id)) { this.toast('Автопереход зациклился — остановлен', true); return; }
            const ok = await this.waitForContent(8000);
            if (!ok || this.destroyed) { this.toast('На новой странице нет текста — автопереход остановлен', true); return; }
            this.chapterId = id; this.bookId = bookIdOf(location);
            await this.startReading(null, { user: false });
            if (info.sleep) this.sleep.restore(info.sleep);
        }

        async onNavigate(from, to) {
            if (this.destroyed) return;
            const newId = chapterIdOf(new URL(to, location.href));
            if (newId === this.chapterId) { this.refreshChapterLinks(); return; }
            const pending = this.pendingAuto;
            if (this.isActive() || this.fsm.state === 'completed') { this.saveProgress('navigate'); this.saveProgressSync(); }
            this.stopInternal({ keepSleep: true });
            this.chapterId = newId;
            this.bookId = bookIdOf(location);
            this.refreshChapterLinks();
            this.mutAdded = false;
            if (pending) {
                this.pendingAuto = null;
                GM_deleteValue('autoNext');
                await this.continueAutoNext(pending);
            } else {
                await this.refreshResumeInfo();
            }
        }

        /* ---------- выбор места на странице ---------- */
        enterSelecting() {
            this.hoverSegs = this.extractAll();
            this.hoverMap = ContentExtractor.nodeMap(this.hoverSegs);
            this.hoverIdx = -1;
            this.selecting = true;
            document.documentElement.style.cursor = 'crosshair';
            this.bus.emit('state', this.fsm.state, this.fsm.state, 'select');
            this.toast('Наведите на абзац и кликните — чтение начнётся с него');
        }
        exitSelecting() {
            this.selecting = false;
            this.hoverSegs = null; this.hoverMap = null; this.hoverIdx = -1;
            document.documentElement.style.cursor = '';
            setHL('hover', []);
            this.bus.emit('state', this.fsm.state, this.fsm.state, 'select');
        }
        nodeAtPoint(x, y) {
            try {
                if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); return p ? p.offsetNode : null; }
                if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(x, y); return r ? r.startContainer : null; }
            } catch (e) { /* ignore */ }
            return null;
        }

        setupGlobalEvents() {
            const d = this.disp;
            let selectionRaf = 0;
            d.on(document, 'selectionchange', () => {
                if (this.selecting || selectionRaf) return;
                selectionRaf = requestAnimationFrame(() => {
                    selectionRaf = 0;
                    const sel = window.getSelection(), pill = this.ui.e['selection-pill'];
                    if (!sel || sel.isCollapsed || !sel.toString().trim() || !sel.rangeCount) { pill.hidden = true; return; }
                    const anchor = sel.anchorNode, focus = sel.focusNode;
                    const insideHost = n => !!(n && (this.host.contains(n.nodeType === 1 ? n : n.parentElement)));
                    const editable = n => { const el = n && (n.nodeType === 1 ? n : n.parentElement); return !!(el && el.closest('input,textarea,select,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]')); };
                    const selectedRangeCheck = sel.getRangeAt(0);
                    let crossesHost = false;
                    try { crossesHost = selectedRangeCheck.intersectsNode(this.host); } catch (_) {}
                    if (insideHost(anchor) || insideHost(focus) || crossesHost || editable(anchor) || editable(focus)) { pill.hidden = true; return; }
                    const selectedRange = sel.getRangeAt(0).cloneRange();
                    const rr = selectedRange.getBoundingClientRect();
                    pill.style.left = clamp(rr.left + rr.width / 2, 130, innerWidth - 130) + 'px';
                    pill.style.top = Math.max(8, rr.top - 48) + 'px';
                    pill.style.bottom = 'auto';
                    pill.style.transform = 'translateX(-50%)';
                    pill.textContent = '';
                    const add = (label, fn) => {
                        const b = document.createElement('button');
                        b.innerHTML = ICONS.play + '<span>' + label + '</span>';
                        b.addEventListener('click', fn);
                        pill.appendChild(b);
                    };
                    add('Читать выделение', () => {
                        let start = selectedRange.startContainer, end = selectedRange.endContainer;
                        let startOffset = selectedRange.startOffset, endOffset = selectedRange.endOffset;
                        const firstText = (root) => { if (!root) return null; if (root.nodeType === 3) return root; const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); return w.nextNode(); };
                        const lastText = (root) => { if (!root) return null; if (root.nodeType === 3) return root; const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n, last = null; while ((n = w.nextNode())) last = n; return last; };
                        const walkRoot = selectedRange.commonAncestorContainer && selectedRange.commonAncestorContainer.isConnected ? selectedRange.commonAncestorContainer : document.body;
                        if (start.nodeType !== 3) { const child = start.childNodes[startOffset] || start.nextSibling; start = firstText(child); startOffset = 0; }
                        if (end.nodeType !== 3) {
                            const boundary = end, child = endOffset > 0 ? end.childNodes[endOffset - 1] : end.previousSibling;
                            end = lastText(child);
                            if (!end && endOffset === 0) {
                                const walker = document.createTreeWalker(walkRoot, NodeFilter.SHOW_TEXT);
                                let prev = null, n;
                                while ((n = walker.nextNode())) {
                                    try { if (n.compareDocumentPosition(boundary) & Node.DOCUMENT_POSITION_FOLLOWING) { if (n.nodeValue && n.nodeValue.trim()) prev = n; } else break; } catch (_) {}
                                }
                                end = prev;
                            }
                            endOffset = end ? end.nodeValue.length : 0;
                        } else if (endOffset === 0) {
                            const walker = document.createTreeWalker(walkRoot, NodeFilter.SHOW_TEXT);
                            let prev = null, n;
                            while ((n = walker.nextNode()) && n !== end) if (n.nodeValue && n.nodeValue.trim()) prev = n;
                            if (prev) { end = prev; endOffset = end.nodeValue.length; }
                        }
                        pill.hidden = true;
                        if (!start || !end) { this.toast('Не удалось определить границы выделения', true); return; }
                        this.startReading(start, { selectionOnly: true, selectionStartNode: start, selectionStartOffset: startOffset, selectionEndNode: end, selectionEndOffset: endOffset, selectionText: selectedRange.toString() });
                    });
                    add('Отсюда', () => { const n = selectedRange.startContainer; pill.hidden = true; this.startReading(n); });
                    pill.hidden = false;
                });
            });
            d.add(() => { if (selectionRaf) cancelAnimationFrame(selectionRaf); });
            d.on(document, 'wheel', (ev) => {
                if (ev.composedPath().includes(this.host) || !S.autoScrollYield || !this.isActive()) return;
                this._manualScrollIntent = Date.now();
            }, { passive: true, capture: true });
            d.on(document, 'touchmove', (ev) => {
                if (ev.composedPath().includes(this.host) || !S.autoScrollYield || !this.isActive()) return;
                this._manualScrollIntent = Date.now();
            }, { passive: true, capture: true });
            d.on(document, 'pointerdown', (ev) => { if (!ev.composedPath().includes(this.host) && S.autoScrollYield && this.isActive()) this._manualScrollIntent = Date.now(); }, { passive: true, capture: true });
            let scrollRaf = 0;
            d.on(document, 'scroll', () => {
                if (scrollRaf) return;
                scrollRaf = requestAnimationFrame(() => {
                    scrollRaf = 0;
                    if (!this.isActive()) return;
                    const c = this.chunks[this.pos], sg = c && (c.segs || [c.seg])[0], r = sg && segRange(sg);
                    if (!r) return;
                    const b = r.getBoundingClientRect(), zoneTop = innerHeight * 0.2, zoneBottom = innerHeight * 0.8, inZone = b.bottom > zoneTop && b.top < zoneBottom;
                    const recent = !!(this._manualScrollIntent && Date.now() - this._manualScrollIntent < 1200);
                    if (this.ui.userScrollAway) { if (inZone) { this.ui.userScrollAway = false; this.ui.e['back-active'].hidden = true; } }
                    else if (S.autoScrollYield && recent && !inZone) { this.ui.userScrollAway = true; this.ui.e['back-active'].hidden = false; }
                });
            }, { passive: true, capture: true });
            d.add(() => { if (scrollRaf) cancelAnimationFrame(scrollRaf); });
            this.bus.on('state', (next) => { if (next === 'idle' || next === 'completed') { this.ui.userScrollAway = false; this.ui.e['back-active'].hidden = true; } });
            d.on(document, 'mousemove', (e) => {
                if (e.composedPath().includes(this.host)) return;
                if (this.selecting) {
                    this.hoverPt = { x: e.clientX, y: e.clientY }; if (this.hoverRaf) return;
                    this.hoverRaf = requestAnimationFrame(() => {
                        this.hoverRaf = 0;
                        if (!this.selecting || !this.hoverPt) return;
                        const n = this.nodeAtPoint(this.hoverPt.x, this.hoverPt.y), idx = n ? ContentExtractor.findSegIndex(this.hoverSegs, this.hoverMap, n, true) : -1;
                        if (idx === this.hoverIdx) return;
                        this.hoverIdx = idx;
                        const r = idx >= 0 ? segRange(this.hoverSegs[idx]) : null;
                        setHL('hover', r ? [r] : []);
                    });
                    return;
                }
                if (!e.altKey || !this.isActive()) { setHL('hover', []); return; }
                const n = this.nodeAtPoint(e.clientX, e.clientY); if (!n) { setHL('hover', []); return; }
                const idx = this.chunks.findIndex(c => c.segs.some(sg => sg.parts.some(p => p.node === n))), rg = idx >= 0 ? segRange(this.chunks[idx].segs[0]) : null;
                setHL('hover', rg ? [rg] : []);
            }, true);
            d.add(() => { if (this.hoverRaf) cancelAnimationFrame(this.hoverRaf); });

            d.on(document, 'keyup', (e) => { if (e.key === 'Alt' || e.key === 'AltGraph') setHL('hover', []); }, true);
            d.on(window, 'blur', () => setHL('hover', []));
            d.on(document, 'click', (e) => {
                if (e.composedPath().includes(this.host)) return;
                if (this.selecting) {
                    e.preventDefault(); e.stopPropagation();
                    let idx = this.hoverIdx;
                    if (idx < 0) {
                        const n = this.nodeAtPoint(e.clientX, e.clientY);
                        idx = n ? ContentExtractor.findSegIndex(this.hoverSegs, this.hoverMap, n, false) : -1;
                    }
                    const node = idx >= 0 ? this.hoverSegs[idx].parts[0].node : null;
                    this.exitSelecting();
                    if (!node) { this.toast('Здесь нет текста для чтения', true); return; }
                    this.startReading(node);
                    return;
                }
                if (e.altKey && this.isActive()) {
                    const n = this.nodeAtPoint(e.clientX, e.clientY);
                    if (!n) return;
                    e.preventDefault(); e.stopPropagation();
                    const idx = this.chunks.findIndex(c => c.segs.some(sg => sg.parts.some(p => p.node === n)));
                    if (idx >= 0) { this.userPaused = false; this.playChunk(idx); } else this.startReading(n);
                }
            }, true);

            d.on(document, 'keydown', (e) => {
                const keyTarget = e.target, keyEl = keyTarget && (keyTarget.nodeType === 1 ? keyTarget : keyTarget.parentElement);
                if (S.autoScrollYield && this.isActive() && !e.altKey && !e.ctrlKey && !e.metaKey && ['PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp', ' ', 'Spacebar'].includes(e.key) && !(keyEl && keyEl.closest('input,textarea,select,[contenteditable="true"]')) && !e.composedPath().includes(this.host)) this._manualScrollIntent = Date.now();
                if (e.key === 'Escape' && this.selecting) { this.exitSelecting(); return; }
                const t = e.composedPath()[0];
                const modalOpen = this.ui && (!this.ui.e.modal.hidden || !this.ui.e.chmodal.hidden);
                const interactive = t && t.tagName && (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(t.tagName) || t.isContentEditable);
                if (!modalOpen && !e.altKey && this.isActive() && e.composedPath().includes(this.ui.host) && !e.ctrlKey && !e.metaKey && !interactive) {
                    if (e.code === 'Space') { e.preventDefault(); this.togglePause(); return; }
                    if (e.code === 'ArrowLeft') { e.preventDefault(); this.seekBy(-10); return; }
                    if (e.code === 'ArrowRight') { e.preventDefault(); this.seekBy(10); return; }
                    if (e.code === 'ArrowUp') { e.preventDefault(); this.changeVolume(S.volume + 0.05); return; }
                    if (e.code === 'ArrowDown') { e.preventDefault(); this.changeVolume(S.volume - 0.05); return; }
                }
                if (!e.altKey || e.ctrlKey || e.metaKey) return;
                if (t && t.tagName && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
                let handled = true;
                switch (e.code) {
                    case 'KeyR': if (this.isActive()) this.togglePause(); else this.startOrResume(); break;
                    case 'KeyP': this.togglePause(); break;
                    case 'KeyN': this.jump(1); break;
                    case 'KeyB': this.jump(-1); break;
                    case 'KeyG': this.regenerate(); break;
                    case 'KeyS': if (this.isActive()) this.stop(); break;
                    case 'ArrowUp': this.changeSpeed(S.speed + 0.1); break;
                    case 'ArrowDown': this.changeSpeed(S.speed - 0.1); break;
                    default: handled = false;
                }
                if (handled) { e.preventDefault(); e.stopPropagation(); }
            }, true);

            d.on(document, 'click', () => {
                if (this._clickNavTimer) this.disp.clearTimeout(this._clickNavTimer);
                this._clickNavTimer = this.disp.timeout(() => { this._clickNavTimer = null; if (this.nav) this.nav.check('click'); }, 400);
            }, true);
            const flush = () => { if (this.isActive()) { this.saveProgress('hide'); this.saveProgressSync(); } };
            d.on(window, 'pagehide', flush);
            d.on(window, 'beforeunload', flush);
            d.on(document, 'visibilitychange', () => {
                if (document.visibilityState === 'visible' && this.nav) this.nav.check('visible');
                if (document.visibilityState === 'hidden') { this.releaseWakeLock(); flush(); }
                else if (this.fsm.state === 'playing') this.acquireWakeLock();
            });

            if ('mediaSession' in navigator) {
                const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) { /* ignore */ } };
                set('play', () => this.play());
                set('pause', () => this.pause());
                set('nexttrack', () => this.jump(1));
                set('previoustrack', () => this.jump(-1));
                set('seekbackward', () => this.seekBy(-10));
                set('seekforward', () => this.seekBy(10));
                set('stop', () => this.stop());
                d.add(() => ['play', 'pause', 'nexttrack', 'previoustrack', 'seekbackward', 'seekforward', 'stop'].forEach(a => set(a, null)));
            }
            this.bus.on('state', () => {
                if (!('mediaSession' in navigator)) return;
                try {
                    const st = this.fsm.state;
                    navigator.mediaSession.playbackState = st === 'playing' ? 'playing' : (st === 'idle' ? 'none' : 'paused');
                } catch (e) { /* ignore */ }
            });

            const guard = new MutationObserver(() => { if (!this.host.isConnected && document.body) document.body.appendChild(this.host); });
            guard.observe(document.documentElement, { childList: true });
            if (document.body) guard.observe(document.body, { childList: true });
            d.add(() => guard.disconnect());

            this.tabId = uid('tab');
            const syncMsg = (msg) => {
                if (!msg || msg.tabId === this.tabId) return;
                if (msg.type === 'play' && this.isActive()) { this.pause(); this.toast('Пауза: чтение начато в другой вкладке'); }
            };
            try {
                if (typeof BroadcastChannel !== 'undefined') { this.syncChannel = new BroadcastChannel('audiocpp-sync'); this.syncChannel.onmessage = e => syncMsg(e.data); d.add(() => this.syncChannel.close()); }
                if (typeof GM_addValueChangeListener === 'function') {
                    this.syncListener = GM_addValueChangeListener('audiocpp-sync-event', (k, o, v, remote) => { if (remote) { try { syncMsg(typeof v === 'string' ? JSON.parse(v) : v); } catch (_) {} } });
                    this.settingsListener = GM_addValueChangeListener('settings', (k, o, v, remote) => {
                        if (remote) {
                            try {
                                const next = typeof v === 'string' ? JSON.parse(v) : v;
                                if (next && typeof next === 'object') {
                                    const oldSig = JSON.stringify([S.apiUrl, S.voice, S.processing, S.targetLufs, S.noiseLevelDb, S.ttsLang, S.audioFormat, S.normLang, S.numbersMode, S.replacements, S.maxChars, S.targetChars, S.mergeShort, S.mergeCurChars, S.mergeSmallChars, S.mergeLimitChars, S.paragraphPauseMs]);
                                    Object.assign(S, DEFAULTS, next);
                                    const newSig = JSON.stringify([S.apiUrl, S.voice, S.processing, S.targetLufs, S.noiseLevelDb, S.ttsLang, S.audioFormat, S.normLang, S.numbersMode, S.replacements, S.maxChars, S.targetChars, S.mergeShort, S.mergeCurChars, S.mergeSmallChars, S.mergeLimitChars, S.paragraphPauseMs]);
                                    this.ui.root.hidden = (S.hiddenDomains || []).includes(location.hostname);
                                    if (oldSig !== newSig && this.isActive()) this.rechunkFromCurrent();
                                    this.ui.render(); this.ui.applyTheme();
                                }
                            } catch (_) {}
                        }
                    });
                    d.add(() => { try { GM_removeValueChangeListener(this.syncListener); GM_removeValueChangeListener(this.settingsListener); } catch (_) {} });
                }
            } catch (_) {}
            this.bus.on('state', (next) => {
                if (next === 'playing') {
                    const msg = { type: 'play', tabId: this.tabId, ts: Date.now() };
                    try { this.syncChannel && this.syncChannel.postMessage(msg); } catch (_) {}
                    try { GM_setValue('audiocpp-sync-event', JSON.stringify(msg)); } catch (_) {}
                }
            });
            if (typeof GM_registerMenuCommand === 'function') {
                GM_registerMenuCommand('Читать страницу / Пауза', () => this.isActive() ? this.togglePause() : this.startReading(null));
                GM_registerMenuCommand('Скрыть / показать AudioCPP на этом сайте', () => this.ui.toggleSiteHidden());
                GM_registerMenuCommand('Игнорировать элемент на этом сайте', () => this.ui.startIgnorePicker());
                GM_registerMenuCommand('Настройки AudioCPP', () => this.ui.openSettings());
            }
        }

        updateMediaMeta() {
            if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
            try {
                navigator.mediaSession.metadata = new MediaMetadata({
                    title: this.headingFor(this.pos) || document.title, artist: document.title, album: location.hostname
                });
            } catch (e) { /* ignore */ }
        }

        async init() {
            this.refreshChapterLinks();
            if (!this.chapterLinkObserver) {
                this.chapterLinkObserver = new MutationObserver(muts => {
                    const hasLink = muts.some(m => [...m.addedNodes].some(n => n.nodeType === 1 && (n.matches('a[href],link[rel~="next"],link[rel~="prev"]') || n.querySelector('a[href],link[rel~="next"],link[rel~="prev"]'))));
                    if (hasLink) this.scheduleChapterLinkRefresh();
                });
                this.chapterLinkObserver.observe(document.documentElement, { childList: true, subtree: true });
                this.disp.add(() => { if (this.chapterLinkObserver) this.chapterLinkObserver.disconnect(); });
            }
            await this.cache.init();
            try { await this.progress.flushPending(); await this.progress.migrateLegacy(); } catch (e) { log('прогресс: миграция/синхронизация', e); }
            await this.refreshResumeInfo();
            this.ui.render();

            try {
                const flag = GM_getValue('autoNext', null);
                if (flag) {
                    GM_deleteValue('autoNext');
                    const info = typeof flag === 'string' ? JSON.parse(flag) : flag;
                    if (S.autoNext && info && Date.now() - info.ts < 60000 && info.origin === location.origin) {
                        this.continueAutoNext(info);
                        return;
                    }
                }
                const nav = GM_getValue('resumeNav', null);
                if (nav) {
                    GM_deleteValue('resumeNav');
                    const n = typeof nav === 'string' ? JSON.parse(nav) : nav;
                    if (n && n.key === this.chapterId && Date.now() - n.ts < 60000 && this.resumeRecord) {
                        if (await this.waitForContent(8000)) this.resumeFrom(this.resumeRecord);
                        return;
                    }
                }
                if (S.autoResume && this.resumeRecord && !this.resumeRecord.completed) {
                    if (await this.waitForContent(8000)) this.resumeFrom(this.resumeRecord);
                }
            } catch (e) { log('автозапуск', e); }
        }

        destroy() {
            if (this.destroyed) return;
            try { if (this.isActive()) { this.saveProgress('destroy'); this.saveProgressSync(); } } catch (e) { /* ignore */ }
            this.destroyed = true;
            this.gen++;
            try { this.queue.destroy(); } catch (e) { /* ignore */ }
            try { if (this.observer) this.observer.disconnect(); } catch (e) { /* ignore */ }
            try { this.pauseInternal(); this.audio.removeAttribute('src'); this.audio.load(); } catch (e) { /* ignore */ }
            try { this.urls.releaseAll(); } catch (e) { /* ignore */ }
            try { if (this.audioCtx && this.audioCtx.state !== 'closed') Promise.resolve(this.audioCtx.close()).catch(() => {}); } catch (e) {}
            try { this.nav.destroy(); } catch (e) { /* ignore */ }
            try { this.sleep.clear(true); } catch (e) { /* ignore */ }
            try { this.ui.destroy(); } catch (e) { /* ignore */ }
            try { this.disp.dispose(); } catch (e) { /* ignore */ }
            if (HL.raf) { cancelAnimationFrame(HL.raf); HL.raf = 0; }
            setHL('reading', []); setHL('hover', []);
            document.documentElement.style.cursor = '';
            try { this.pageStyle.remove(); } catch (e) { /* ignore */ }
            try { this.idb.close(); } catch (e) { /* ignore */ }
            this.bus.removeAll();
            if (window.__audiocppApp === this) delete window.__audiocppApp;
        }
    }

    /* --- 11-ui.js --- */
    /* ====================================================================
     *  UI (Shadow DOM)
     * ==================================================================== */
    class UI {
        constructor(app) {
            this.app = app;
            this.disp = app.disp;
            this.raf = {};
            this.seeking = false; this.cseeking = false;
            this.popKind = null;
            this._timeFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' }) : null;
            this._lastEtaMin = -1;
            this.build();
            this.bind();
            this.subscribe();
            this.applyPanelPos();
            this.applyTheme();
            this.serverState = 'unknown';
            this.serverHealth = null;
            this.fetchVoices();
            this.checkServerHealth();
        }

        build() {
            const host = this.host = document.createElement('div');
            host.id = 'audiocpp-host';
            host.style.cssText = 'all:initial;';
            const sh = this.shadow = host.attachShadow({ mode: 'open' });
            sh.innerHTML = `
            <style>
                :host{
                    --bg:rgba(20,22,28,.96);
                    --bg-elev:rgba(255,255,255,.05);
                    --bg-input:#12141a;
                    --bg-btn:rgba(255,255,255,.08);
                    --bg-btn-hover:rgba(255,255,255,.15);
                    --border:rgba(255,255,255,.1);
                    --text:#eef0f4;
                    --text-muted:#949dad;
                    --accent:#4cc38a;
                    --accent-hover:#62d29c;
                    --accent-fg:#0b1a12;
                    --accent-glow:rgba(76,195,138,.32);
                    --danger:#e5484d;
                    --danger-bg:rgba(229,72,77,.16);
                    --danger-border:rgba(229,72,77,.42);
                    --danger-fg:#ff9b9e;
                    --track:rgba(255,255,255,.16);
                    --shadow:0 16px 44px rgba(0,0,0,.54);
                    --toast-bg:#2b2f3a;
                    --toast-fg:#eef0f4;
                    --scroll-thumb:rgba(255,255,255,.18);
                    --switch-off:rgba(255,255,255,.18);
                }
                :host([data-theme="light"]){
                    --bg:rgba(250,251,253,.97);
                    --bg-elev:rgba(15,23,42,.045);
                    --bg-input:#ffffff;
                    --bg-btn:rgba(15,23,42,.07);
                    --bg-btn-hover:rgba(15,23,42,.13);
                    --border:rgba(15,23,42,.12);
                    --text:#1c2028;
                    --text-muted:#5f697a;
                    --accent:#2eab70;
                    --accent-hover:#38be7f;
                    --accent-fg:#ffffff;
                    --accent-glow:rgba(46,171,112,.28);
                    --danger:#d9383e;
                    --danger-bg:rgba(217,56,62,.11);
                    --danger-border:rgba(217,56,62,.35);
                    --danger-fg:#b42329;
                    --track:rgba(15,23,42,.15);
                    --shadow:0 14px 38px rgba(15,23,42,.16);
                    --toast-bg:#1c2028;
                    --toast-fg:#ffffff;
                    --scroll-thumb:rgba(15,23,42,.2);
                    --switch-off:rgba(15,23,42,.22);
                }
                *{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
                [hidden]{display:none!important}
                #root{position:fixed;bottom:16px;z-index:2147483647;color:var(--text);font-size:13.5px}
                #root.dock-right{right:16px}
                #root.dock-left{left:16px}
                #root.dock-center{left:50%;transform:translateX(-50%)}
                #root.free{right:auto;bottom:auto;transform:none}

                #card,#modal,#chmodal{scrollbar-width:thin;scrollbar-color:var(--scroll-thumb) transparent}
                #card::-webkit-scrollbar,.modal::-webkit-scrollbar{width:6px}
                #card::-webkit-scrollbar-thumb,.modal::-webkit-scrollbar-thumb{background:var(--scroll-thumb);border-radius:3px}

                #card{width:352px;max-width:calc(100vw - 24px);background:var(--bg);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
                    border:1px solid var(--border);border-radius:20px;box-shadow:var(--shadow);
                    padding:12px;display:flex;flex-direction:column;gap:10px;max-height:calc(100vh - 24px);overflow:auto;
                    transition:width .2s ease,border-radius .2s ease}
                #root.min #card{display:none}
                #idleBox{gap:8px}

                /* Компактная пилюля в режиме ожидания */
                #root:not(.active) #card{width:340px;padding:7px 9px;border-radius:999px;gap:8px}
                #root:not(.active) #idleBox{display:none}
                #root:not(.active) #b-prev-chapter,#root:not(.active) #b-next-chapter,#root:not(.active) #b-hide-site{display:none}
                #root:not(.active).idle-expanded #card{width:324px;padding:12px;border-radius:20px;gap:10px}
                #root:not(.active).idle-expanded #idleBox{display:flex}
                #root:not(.active).idle-expanded #b-hide-site{display:inline-grid}
                #root.active #b-quick-play,#root.active #b-expand-idle{display:none}
                
                #fab{display:none;position:relative;touch-action:none;width:54px;height:54px;border-radius:50%;background:var(--accent);color:var(--accent-fg);
                    padding:0;box-shadow:0 6px 22px rgba(0,0,0,.38);place-items:center;transition:transform .15s ease}
                #fab:hover{transform:scale(1.06)}
                #root.min #fab{display:grid}
                #fab.on{animation:pulse 1.8s ease-in-out infinite}
                @keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(76,195,138,.5)}50%{box-shadow:0 0 0 10px rgba(76,195,138,0)}}
                @keyframes spin{to{transform:rotate(360deg)}}
                @keyframes popIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
                @keyframes toastIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
                @keyframes eqBar{0%,100%{height:4px}50%{height:14px}}

                .head{display:flex;align-items:center;gap:8px;cursor:move;touch-action:none;min-height:34px}
                .cover{position:relative;width:34px;height:34px;border-radius:11px;background:linear-gradient(135deg,var(--accent),#3b82f6);
                    color:#fff;display:grid;place-items:center;flex:none;box-shadow:0 2px 8px rgba(0,0,0,.2)}
                .cover .eq{display:none;align-items:flex-end;justify-content:center;gap:2.5px;height:14px}
                .cover .eq i{display:block;width:3px;height:6px;border-radius:2px;background:#fff;animation:eqBar .75s ease-in-out infinite}
                .cover .eq i:nth-child(2){animation-delay:.2s}
                .cover .eq i:nth-child(3){animation-delay:.4s}
                #root.playing .cover svg{display:none}
                #root.playing .cover .eq{display:flex}

                .status-dot{position:absolute;right:-2px;bottom:-2px;width:9px;height:9px;border-radius:50%;border:2px solid var(--bg);background:#949dad;cursor:pointer;transition:background .2s}
                .status-dot.online{background:#4cc38a}
                .status-dot.degraded{background:#f5a524}
                .status-dot.offline{background:#e5484d}
                .meta{flex:1;min-width:0}
                .title{font-weight:650;font-size:13.5px;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
                .sub{font-size:11.5px;color:var(--text-muted);line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

                button{font:inherit;color:inherit;cursor:pointer;border:0;background:var(--bg-btn);border-radius:10px;padding:7px 10px;
                    display:inline-flex;align-items:center;justify-content:center;gap:6px;transition:background .15s,transform .1s,box-shadow .15s}
                button:hover{background:var(--bg-btn-hover)}
                button:active{transform:scale(.97)}
                button:disabled{opacity:.4;cursor:default;transform:none}
                button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
                button.icon{width:30px;height:30px;padding:0;border-radius:50%;flex:none;display:inline-grid;place-items:center}
                button.icon svg{transition:transform .2s ease}
                button.quick-play{width:34px;height:34px;padding:0;border-radius:50%;background:var(--accent);color:var(--accent-fg);flex:none;display:inline-grid;place-items:center;box-shadow:0 2px 10px var(--accent-glow)}
                button.quick-play:hover{background:var(--accent-hover)}
                button.primary{background:var(--accent);color:var(--accent-fg);font-weight:600;padding:10px 14px;font-size:14px;width:100%;box-shadow:0 3px 12px var(--accent-glow)}
                button.primary:hover{background:var(--accent-hover)}
                button.active{background:var(--accent);color:var(--accent-fg)}

                #idleBox,#playBox{display:flex;flex-direction:column;gap:9px}
                .row2{display:flex;gap:8px}.row2>button{flex:1}

                .now-wrap{background:var(--bg-elev);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:12px;padding:9px 11px;display:flex;flex-direction:column;gap:5px}
                .now-head{display:flex;align-items:center;justify-content:space-between;gap:6px}
                .now-actions{display:flex;align-items:center;gap:4px}
                .now-badge{font-size:10.5px;color:var(--text-muted);padding:2px 8px;border-radius:999px;background:var(--bg-btn);cursor:pointer;user-select:none;transition:background .15s,color .15s}
                .now-badge:hover{background:var(--bg-btn-hover);color:var(--text)}
                .now-badge.normalized{color:var(--accent-fg);background:var(--accent);font-weight:600}
                .now{font-size:12.5px;line-height:1.48;color:var(--text);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;min-height:2.7em;cursor:pointer}
                .now.expanded{display:block;max-height:140px;overflow:auto;-webkit-line-clamp:unset}

                .prog-block{display:flex;flex-direction:column;gap:4px}
                .times{display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);font-variant-numeric:tabular-nums}
                .lbl{font-size:10px;color:var(--text-muted);text-transform:uppercase;letter-spacing:.05em;font-weight:600}
                input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:6px;border-radius:3px;margin:0;outline:none;cursor:pointer;
                    background:linear-gradient(to right,var(--accent) var(--p,0%),var(--track) var(--p,0%))}
                input[type=range].thin{height:4px}
                input[type=range]:disabled{opacity:.4;cursor:default}
                input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:13px;height:13px;border-radius:50%;background:var(--text);border:2px solid var(--accent);box-shadow:0 1px 4px rgba(0,0,0,.3);transition:transform .12s ease}
                input[type=range]:hover::-webkit-slider-thumb{transform:scale(1.18)}
                input[type=range]::-moz-range-thumb{width:13px;height:13px;border-radius:50%;background:var(--text);border:2px solid var(--accent);box-shadow:0 1px 4px rgba(0,0,0,.3);transition:transform .12s ease}
                input[type=range]:hover::-moz-range-thumb{transform:scale(1.18)}

                .ctrl{display:flex;align-items:center;justify-content:space-between;gap:4px;padding:3px 0}
                .pill{min-width:46px;padding:6px 8px;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;border-radius:999px}
                .step{padding:7px 7px;font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;border-radius:999px}
                #b-play{width:50px;height:50px;border-radius:50%;background:var(--accent);color:var(--accent-fg);padding:0;position:relative;flex:none;box-shadow:0 4px 16px var(--accent-glow)}
                #b-play:hover{background:var(--accent-hover)}
                #b-play.loading svg{opacity:0}
                #b-play.loading::after{content:'';position:absolute;inset:13px;border:3px solid rgba(11,26,18,.25);border-top-color:var(--accent-fg);border-radius:50%;animation:spin .8s linear infinite}

                #pop{display:flex;flex-direction:column;gap:7px;padding:9px;border-radius:14px;background:var(--bg-elev);border:1px solid var(--border);animation:popIn .15s ease-out}
                .pop-head{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.04em}
                .pop-close{width:22px;height:22px;padding:0;border-radius:50%;background:transparent}
                .pop-grid{display:flex;flex-wrap:wrap;gap:6px}
                .pop-grid button{padding:5px 10px;font-size:12px;border-radius:8px}

                .sec{display:flex;align-items:center;gap:8px}
                .sec input[type=range]{flex:1}
                #b-mute{width:28px;height:28px;border-radius:8px;padding:0;flex:none}
                #qdots{display:flex;gap:4px;align-items:center;min-width:56px;justify-content:flex-end;cursor:pointer;padding:4px 2px}
                .dot{width:7px;height:7px;border-radius:50%;background:var(--track);transition:background .2s}
                .dot.ready{background:var(--accent)}
                .dot.processing{background:#f5a524;animation:pulse2 1s ease-in-out infinite}
                .dot.failed{background:var(--danger)}
                .dot.cur{background:var(--text);outline:2px solid var(--accent)}
                @keyframes pulse2{50%{opacity:.35}}

                #qerr{display:flex;gap:8px;align-items:center;font-size:12px;background:var(--danger-bg);border:1px solid var(--danger-border);border-radius:10px;padding:7px 9px}
                #qerr span{flex:1}
                #cinfo{font-size:11px;color:var(--text-muted);text-align:center}
                .ctrl2{display:flex;gap:6px}.ctrl2>button{flex:1;font-size:11.5px;padding:7px 6px}
                #b-stop{background:var(--danger-bg);color:var(--danger-fg);border:1px solid var(--danger-border)}
                #b-stop:hover{opacity:.9}

                #fab:after{content:'';position:absolute;inset:-4px;border-radius:50%;padding:3px;
                    background:conic-gradient(var(--accent) var(--progress,0%),var(--track) 0);transition:background 120ms linear;
                    -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none}

                #selection-pill,#back-active{position:fixed;z-index:2147483647;background:var(--bg);color:var(--text);backdrop-filter:blur(12px);
                    border:1px solid var(--border);border-radius:12px;padding:6px;box-shadow:var(--shadow);display:flex;gap:6px;animation:popIn .15s ease-out}
                #selection-pill button,#back-active button,#queue-strip button{min-height:34px;font-size:12.5px}
                #back-active{bottom:18px;left:50%;transform:translateX(-50%);border-color:var(--accent)}
                #queue-strip{background:var(--bg-elev);color:var(--text);border:1px solid var(--border);border-radius:12px;padding:7px;display:flex;gap:5px;flex-wrap:wrap;animation:popIn .15s ease-out}
                #queue-strip button{font-size:11px;padding:4px 8px;min-height:26px}
                #chapter-tip{position:fixed;z-index:2147483647;pointer-events:none;background:var(--bg);color:var(--text);padding:7px 10px;
                    border:1px solid var(--border);border-radius:10px;font-size:11.5px;max-width:250px;box-shadow:var(--shadow)}

                .sheet-grab{display:none;width:38px;height:4px;border-radius:999px;background:var(--track);margin:0 auto 2px;flex:none}
                @media(prefers-reduced-motion:reduce){
                    *{animation-duration:.001ms!important;transition-duration:.001ms!important}
                }

                .hl.reading.amber{background:rgba(255,190,50,.38)} .hl.reading.mint{background:rgba(65,205,150,.28)}
                .hl.reading.blue{background:rgba(90,155,255,.28)} .hl.reading.underline{background:transparent;border-bottom:2px solid #d69a20;border-radius:0}
                #toast{font-size:12px;padding:8px 10px;border-radius:10px;background:var(--toast-bg);color:var(--toast-fg);text-align:center;animation:toastIn .18s ease-out}
                #overlay{position:fixed;inset:0;pointer-events:none;z-index:2147483646}
                .hl{position:fixed;border-radius:3px}
                .hl.hover{background:rgba(76,195,138,.35)}

                .modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.5);backdrop-filter:blur(3px);z-index:2147483645}
                .modal:focus{outline:none}
                .modal{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;background:var(--bg);color:var(--text);
                    padding:18px;border-radius:20px;border:1px solid var(--border);box-shadow:var(--shadow);width:440px;max-width:94vw;max-height:90vh;overflow:auto;font-size:13px}
                #settings-tabs,#chapter-tabs{display:grid;gap:4px;padding:4px;border-radius:12px;background:var(--bg-elev);border:1px solid var(--border);margin-bottom:14px}
                #settings-tabs{grid-template-columns:repeat(4,1fr)}
                #chapter-tabs{grid-template-columns:repeat(3,1fr)}
                #settings-tabs button,#chapter-tabs button{font-size:11.5px;padding:7px 4px;line-height:1.2;text-align:center;background:transparent;border-radius:9px;color:var(--text-muted);font-weight:500}
                #settings-tabs button:hover,#chapter-tabs button:hover{color:var(--text);background:var(--bg-btn)}
                #settings-tabs button.active,#chapter-tabs button.active{background:var(--accent);color:var(--accent-fg);font-weight:600;box-shadow:0 2px 6px var(--accent-glow)}

                .modal h3{margin:0 0 12px;font-size:16px;border-bottom:1px solid var(--border);padding-bottom:10px;display:flex;justify-content:space-between;align-items:center}
                .modal label{display:block;margin-bottom:11px;font-size:12px;color:var(--text-muted)}
                .modal label.chk{display:flex;align-items:center;justify-content:space-between;gap:12px;color:var(--text);cursor:pointer;padding:6px 10px;border-radius:10px;background:var(--bg-elev);border:1px solid var(--border)}
                .modal input[type=checkbox]{-webkit-appearance:none;appearance:none;position:relative;width:34px;height:20px;border-radius:999px;background:var(--switch-off);cursor:pointer;flex:none;transition:background .18s;order:2}
                .modal input[type=checkbox]::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .18s}
                .modal input[type=checkbox]:checked{background:var(--accent)}
                .modal input[type=checkbox]:checked::after{transform:translateX(14px)}

                .modal input[type=text],.modal input[type=number],.modal select,.modal textarea{width:100%;margin-top:5px;padding:8px 10px;background:var(--bg-input);border:1px solid var(--border);color:var(--text);border-radius:10px;font-size:13px;transition:border-color .15s}
                .modal input[type=text]:focus,.modal input[type=number]:focus,.modal select:focus,.modal textarea:focus{border-color:var(--accent)}
                .modal input[type=range]{margin-top:7px;background:var(--track)}
                .hint{font-size:11.5px;color:var(--text-muted);line-height:1.5;margin:6px 0 12px}
                .err{font-size:11.5px;color:var(--danger-fg);margin:-4px 0 10px;line-height:1.45}
                .btns{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:14px;padding-top:10px;border-top:1px solid var(--border)}
                .ok{background:var(--accent)!important;color:var(--accent-fg)!important;font-weight:600}
                .outline-item{display:block;width:100%;text-align:left;justify-content:flex-start;margin-bottom:4px;padding:8px 10px;font-size:12.5px}
                .dict-chips{flex-wrap:wrap;margin-bottom:8px}
                .dict-pron-input{width:100%;box-sizing:border-box;margin:4px 0 8px;padding:7px 9px;border-radius:8px;background:var(--bg-input);color:var(--text);border:1px solid var(--border)}
                .chrow{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:10px;background:var(--bg-elev);border:1px solid transparent;margin-bottom:6px;cursor:pointer;transition:border-color .15s,background .15s}
                .chrow:hover{border-color:var(--border);background:var(--bg-btn)}
                .chrow .t{flex:1;min-width:0}.chrow .t b{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
                .chrow.cur{border-color:var(--accent)}
                @media(max-width:600px){
                    .sheet-grab{display:block}
                    #root:not(.min){left:0!important;right:0!important;bottom:0!important;top:auto!important;width:100vw;transform:none!important}
                    #root:not(.min) #card,#root:not(.active):not(.min) #card,#root:not(.active).idle-expanded:not(.min) #card{
                        width:100vw!important;max-width:100vw!important;max-height:88dvh;border-radius:20px 20px 0 0!important;
                        padding:10px max(14px,env(safe-area-inset-right)) calc(14px + env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left))!important;
                        gap:8px
                    }
                    #playBox{gap:7px}
                    button{min-height:40px}
                    button.icon{width:38px;height:38px}
                    button.quick-play{width:42px;height:42px}
                    #b-mute{width:38px;height:38px}
                    .now-badge{padding:5px 10px;font-size:11.5px}
                    #queue-strip button{min-height:34px;padding:6px 10px}
                    input[type=range]{height:8px}
                    input[type=range].thin{height:6px}
                    input[type=range]::-webkit-slider-thumb{width:20px;height:20px}
                    input[type=range]::-moz-range-thumb{width:20px;height:20px}
                    .ctrl{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;align-items:center;justify-items:center}
                    #b-prev{grid-column:1;grid-row:1;width:100%;border-radius:12px}
                    #b-back{grid-column:2;grid-row:1;width:100%}
                    #b-play{grid-column:3;grid-row:1;width:56px;height:56px;min-width:56px;min-height:56px}
                    #b-fwd{grid-column:4;grid-row:1;width:100%}
                    #b-next{grid-column:5;grid-row:1;width:100%;border-radius:12px}
                    #b-speed{grid-column:1 / 3;grid-row:2;width:100%}
                    #b-sleep{grid-column:4 / 6;grid-row:2;width:100%}
                    .ctrl2{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}
                    #b-voice{grid-column:1 / 2}
                    #b-dict{grid-column:2 / 4}
                    #b-regen,#b-export,#b-stop{width:100%}
                    #root.min:not(.free){left:auto!important;right:max(14px,env(safe-area-inset-right))!important;bottom:calc(16px + env(safe-area-inset-bottom))!important;top:auto!important;width:auto}
                    #root.min.free{right:auto!important;bottom:auto!important;width:auto}
                    #back-active{bottom:calc(84px + env(safe-area-inset-bottom));max-width:calc(100vw - 24px)}
                    #selection-pill{max-width:calc(100vw - 16px);flex-wrap:wrap;justify-content:center}
                    .modal{top:auto!important;bottom:0!important;left:0!important;right:0!important;transform:none!important;
                        width:100vw!important;max-width:100vw!important;max-height:88dvh!important;border-radius:20px 20px 0 0!important;
                        padding:14px max(16px,env(safe-area-inset-right)) calc(16px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))!important}
                    #settings-tabs{grid-template-columns:repeat(2,1fr)}
                    #settings-tabs button,#chapter-tabs button{min-height:38px;font-size:12px}
                    .modal input[type=text],.modal input[type=number],.modal select,.modal textarea{font-size:16px;padding:10px 12px}
                    .modal label.chk{padding:9px 12px}
                    .btns{display:grid;grid-template-columns:1fr 1fr}
                    .chrow{padding:10px 12px}
                }
            </style>
            <div id="overlay"></div>
            <div id="root" class="dock-right">
                <button id="fab" title="AudioCPP — развернуть">${ICONS.headphones}</button>
                <div id="card">
                    <div class="head" id="head">
                        <div class="cover">${ICONS.headphones}<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span><span class="status-dot" id="server-status" title="Проверка TTS сервера…"></span></div>
                        <div class="meta"><div class="title" id="title">AudioCPP</div><div class="sub" id="sub"></div></div>
                        <button class="quick-play" id="b-quick-play" title="Читать страницу (Alt+R)">${ICONS.play}</button>
                        <button class="icon" id="b-expand-idle" title="Дополнительно">${ICONS.more}</button>
                        <button class="icon" id="b-prev-chapter" title="Предыдущая глава" hidden>${ICONS.arrowL}</button>
                        <button class="icon" id="b-next-chapter" title="Следующая глава" hidden>${ICONS.arrowR}</button>
                        <button class="icon" id="b-chapters" title="Главы и прогресс">${ICONS.book}</button>
                        <button class="icon" id="b-hide-site" title="Скрыть на этом сайте">${ICONS.eyeOff}</button>
                        <button class="icon" id="b-settings" title="Настройки">${ICONS.gear}</button>
                        <button class="icon" id="b-min" title="Свернуть">${ICONS.chevD}</button>
                    </div>
                    <div id="idleBox">
                        <button class="primary" id="b-page" title="Alt+R">${ICONS.play}<span>Читать страницу</span></button>
                        <div class="row2">
                            <button id="b-select">${ICONS.cursor}<span>Выбрать место</span></button>
                            <button id="b-resume" hidden>${ICONS.undo}<span>Продолжить</span></button>
                        </div>
                        <div class="sub" id="resumeInfo" hidden></div>
                        <div id="cinfo0" class="sub"></div>
                    </div>
                    <div id="playBox" hidden>
                        <div class="now-wrap">
                            <div class="now-head">
                                <span class="lbl">Сейчас читается</span>
                                <div class="now-actions">
                                    <span class="now-badge" id="now-expand" title="Развернуть или свернуть текст">Развернуть</span>
                                    <span class="now-badge" id="now-mode" title="Переключить: оригинал / текст для TTS">Оригинал</span>
                                </div>
                            </div>
                            <div class="now" id="now" title="Нажмите: перейти к абзацу · Правый клик: оригинал/текст TTS"></div>
                        </div>
                        <div class="prog-block">
                            <div class="lbl">Фрагмент</div>
                            <input type="range" class="thin" id="cseek" min="0" max="1000" value="0" disabled>
                            <div class="times"><span id="c-pos">0:00</span><span id="c-dur">0:00</span></div>
                        </div>
                        <div class="prog-block">
                            <div class="lbl">Глава</div>
                            <input type="range" id="seek" min="0" max="1000" value="0">
                            <div class="times"><span id="t-pos"></span><span id="t-left"></span></div>
                        </div>
                        <div class="ctrl">
                            <button class="pill" id="b-speed" title="Скорость (Alt+↑/↓)">1×</button>
                            <button class="icon" id="b-prev" title="Предыдущий абзац (Alt+B)">${ICONS.prev}</button>
                            <button class="step" id="b-back" title="Назад на 10 секунд">−10с</button>
                            <button id="b-play" title="Пауза / продолжить (Alt+P)">${ICONS.pause}</button>
                            <button class="step" id="b-fwd" title="Вперёд на 10 секунд">+10с</button>
                            <button class="icon" id="b-next" title="Следующий абзац (Alt+N)">${ICONS.next}</button>
                            <button class="pill" id="b-sleep" title="Таймер сна">${ICONS.moon}</button>
                        </div>
                        <div id="pop" hidden></div>
                        <div id="queue-strip" hidden></div>
                        <div class="sec">
                            <button id="b-mute" title="Без звука">${ICONS.vol}</button>
                            <input type="range" class="thin" id="vol" min="0" max="1" step="0.05">
                            <div id="qdots" title="Готовность следующих фрагментов (нажмите для деталей)"></div>
                        </div>
                        <div id="qerr" hidden><span id="qerrText"></span><button id="qretry">Повторить</button></div>
                        <div id="cinfo"></div>
                        <div class="ctrl2">
                            <button id="b-voice" title="Выбрать голос">${ICONS.mic}<span>Голос</span></button>
                            <button id="b-dict" title="Исправить произношение слова">${ICONS.dict}<span>Словарь</span></button>
                            <button id="b-regen" title="Озвучить абзац заново (Alt+G)">${ICONS.refresh}</button>
                            <button id="b-export" title="Скачать аудио фрагмента">${ICONS.download}</button>
                            <button id="b-stop" title="Стоп (Alt+S)">${ICONS.stop}</button>
                        </div>
                    </div>
                    <div id="toast" hidden></div>
                </div>
            </div>

            <div class="modal-backdrop" id="modal-backdrop" hidden></div>
            <div class="modal-backdrop" id="ch-backdrop" hidden></div>
            <div class="modal" id="modal" hidden>
                    <div class="sheet-grab" aria-hidden="true"></div>
                <h3><span>Настройки AudioCPP</span><span style="font-weight:400;color:var(--text-muted);font-size:11px">v${VERSION}</span></h3>
                <div id="settings-tabs">
                    <button data-tab="playback">Звук и голос</button>
                    <button data-tab="text">Текст и словарь</button>
                    <button data-tab="automation">Навигация</button>
                    <button data-tab="cache">Кэш и клавиши</button>
                </div>
                <label>API URL <input type="text" id="f-api"></label>
                <label>Голос <select id="f-voice"></select></label>
                <div id="settings-test-wrap" style="margin:-4px 0 10px"><button id="f-test">${ICONS.play}<span>Проверить голос</span></button></div>
                <label class="chk"><input type="checkbox" id="f-proc"> Постобработка (FFmpeg + шумы)</label>
                <label>Целевая громкость речи, LUFS (−30…−8)<input type="number" id="f-target-lufs" min="-30" max="-8" step="0.5"></label>
                <label>Уровень фонового шума, dB (−60…0)<input type="number" id="f-noise-db" min="-60" max="0" step="1"></label>
                <label>Язык TTS-модели
                    <select id="f-tts-lang"><option value="en">English (по умолчанию)</option><option value="ru">Русский</option><option value="auto">Авто (по тексту)</option></select>
                </label>
                <label>Скорость: <b id="v-speed"></b><input type="range" id="f-speed" min="0.5" max="3" step="0.05"></label>
                <label>Громкость: <b id="v-vol"></b><input type="range" id="f-vol" min="0" max="1" step="0.05"></label>
                <label>Предзагрузка (фрагментов наперёд, 0–6)<input type="number" id="f-prefetch" min="0" max="6"></label>
                <label>Параллельных запросов к серверу (1–4)<input type="number" id="f-par" min="1" max="4"></label>
                <label>Повторов при ошибке (0–6)<input type="number" id="f-retry" min="0" max="6"></label>
                <label class="chk"><input type="checkbox" id="f-advanced-chunking"> Расширенные настройки разбивки текста</label>
                <label>Желаемая длина фрагмента, символов<input type="number" id="f-target" min="60" max="1200" step="10"></label>
                <label>Максимальная длина фрагмента (жёсткий предел), символов<input type="number" id="f-max" min="100" max="1500" step="10"></label>
                <label class="chk"><input type="checkbox" id="f-merge"> Объединять короткие абзацы в один запрос к TTS</label>
                <label>Текущий абзац «небольшой», если не длиннее, символов<input type="number" id="f-mcur" min="20" max="1500" step="10"></label>
                <label>Следующие абзацы «короткие», если не длиннее, символов<input type="number" id="f-msmall" min="10" max="1000" step="10"></label>
                <label>Максимум символов в объединённом запросе<input type="number" id="f-mlimit" min="60" max="1500" step="10"></label>
                <label>Пауза между абзацами, мс (0–3000)<input type="number" id="f-gap" min="0" max="3000" step="50"></label>
                <label>Язык нормализации
                    <select id="f-lang"><option value="auto">Определять автоматически</option><option value="ru">Русский</option><option value="en">English</option></select>
                </label>
                <label>Обработка чисел, дат, времени, денег
                    <select id="f-num"><option value="basic">Включена</option><option value="off">Выключена</option></select>
                </label>
                <label>Область чтения
                    <select id="f-scope"><option value="page">От выбранного места до конца страницы</option><option value="main">Только основная область с текстом</option></select>
                </label>
                <label>Тема интерфейса
                    <select id="f-theme"><option value="auto">Авто (как на сайте/устройстве)</option><option value="dark">Тёмная</option><option value="light">Светлая</option></select>
                </label>
                <label>Подсветка чтения
                    <select id="f-highlight"><option value="amber">Янтарная</option><option value="mint">Мятная</option><option value="blue">Голубая</option><option value="underline">Только подчёркивание</option></select>
                </label>
                <label>Откат назад при продолжении после паузы
                    <select id="f-rewind"><option value="0">Выключен</option><option value="1.5">1.5 сек</option><option value="3">3 сек</option></select>
                </label>
                <label>Усиление громкости (100–200%)
                    <input type="number" id="f-boost" min="100" max="200" step="5">
                </label>
                <label class="chk"><input type="checkbox" id="f-wake"> Не выключать экран во время чтения</label>
                <label class="chk"><input type="checkbox" id="f-yield"> При ручной прокрутке временно отключать автопрокрутку</label>
                <label class="chk"><input type="checkbox" id="f-skipcode"> Пропускать блоки кода (&lt;pre&gt;)</label>
                <label>Скрывать AudioCPP на доменах (по одному на строку)
                    <textarea id="f-domains" rows="3" placeholder="example.com"></textarea>
                </label>
                <label>CSS-селекторы исключения для текущего домена (по одному на строку)
                    <textarea id="f-exclusions" rows="3" placeholder=".spoiler&#10;.translator-note"></textarea>
                </label>
                <label>Положение плеера
                    <select id="f-dock"><option value="right">Справа внизу</option><option value="center">По центру внизу</option><option value="left">Слева внизу</option></select>
                </label>
                <label>Уведомления
                    <select id="f-notify"><option value="all">Все</option><option value="errors">Только ошибки</option><option value="none">Отключены</option></select>
                </label>
                <label class="chk"><input type="checkbox" id="f-autosave"> Автоматически сохранять прогресс</label>
                <label>Частота сохранения прогресса, сек (1–60)<input type="number" id="f-savesec" min="1" max="60"></label>
                <label class="chk"><input type="checkbox" id="f-autoresume"> Сразу продолжать с сохранённого места при открытии страницы</label>
                <label class="chk"><input type="checkbox" id="f-scroll"> Автопрокрутка к читаемому месту</label>
                <label class="chk"><input type="checkbox" id="f-next"> Автопереход на следующую страницу/главу</label>
                <label>Лимит подряд идущих автопереходов (1–500)<input type="number" id="f-maxnext" min="1" max="500"></label>
                <label class="chk"><input type="checkbox" id="f-cross"> Разрешить автопереход на другой сайт (небезопасно)</label>
                <label class="chk"><input type="checkbox" id="f-nav"> Пропускать меню, футер, сайдбары</label>
                <label class="chk"><input type="checkbox" id="f-rep"> Пропускать подряд идущие одинаковые абзацы</label>
                <label class="chk"><input type="checkbox" id="f-fade"> Плавно снижать громкость перед таймером сна</label>
                <label>Кэш озвучки, МБ (0 — выключить)<input type="number" id="f-cache" min="0" max="5000" step="50"></label>
                <div class="row2" style="margin-bottom:8px"><button id="f-server">${ICONS.refresh}<span>Проверить / переподключить TTS</span></button></div>
                <div class="row2" style="margin-bottom:8px"><button id="f-export">Экспорт настроек</button><button id="f-import">Импорт настроек</button></div>
                <input type="file" id="f-import-file" accept="application/json" hidden>
                <div class="hint" id="cacheInfo">Кэш: …</div>
                <div id="settings-clearcache-wrap" style="margin:-6px 0 10px"><button id="f-clearcache">Очистить кэш (прогресс сохранится)</button></div>
                <div class="row2"><button id="f-resetpos" title="Вернуть плеер в угол экрана">Сбросить позицию плеера</button></div>
                <label>Словарь замен (по строке: <code>слово=как читать</code>; <code>!слово=…</code> — с учётом регистра; <code>#</code> — комментарий)
                    <textarea id="f-repl" rows="4" placeholder="т.е.=то есть&#10;!NASA=наса"></textarea>
                </label>
                <div class="err" id="f-repl-err" hidden></div>
                <div class="hint" id="hotkeys-hint">
                    <b>Горячие клавиши:</b> Alt+R — читать/пауза · Alt+P — пауза · Alt+N / Alt+B — абзац вперёд/назад ·
                    Alt+G — заново озвучить абзац · Alt+S — стоп · Alt+↑/↓ — скорость · Alt+клик по тексту — перейти к нему · Esc — отмена выбора.
                    Изменения обработки текста, словаря и языка применяются сразу при сохранении во время чтения.
                </div>
                <div class="btns">
                    <button id="f-close">Закрыть</button>
                    <button id="f-save" class="ok">Сохранить</button>
                </div>
            </div>

            <div id="chapter-tip" hidden></div>
            <div id="back-active" hidden><button id="back-active-btn">${ICONS.pin}<span>К текущему абзацу</span></button></div>
            <div id="selection-pill" hidden></div>
            <div class="modal" id="chmodal" hidden>
                    <div class="sheet-grab" aria-hidden="true"></div>
                <h3><span>Главы и прогресс</span></h3>
                <div class="row2" id="chapter-tabs" style="margin-bottom:10px">
                    <button id="ch-book">Текущая книга</button>
                    <button id="ch-page">Оглавление</button>
                    <button id="ch-recent">Недавние</button>
                </div>
                <div id="chlist"></div>
                <div class="btns">
                    <button id="ch-clear-book">Очистить прогресс книги</button>
                    <button id="ch-close">Закрыть</button>
                </div>
            </div>`;
            document.body.appendChild(host);

            const $ = (id) => sh.getElementById(id);
            this.$ = $;
            this.overlay = $('overlay');
            this.root = $('root');
            const ids = ['fab', 'title', 'sub', 'server-status', 'b-quick-play', 'b-expand-idle', 'b-hide-site', 'b-prev-chapter', 'b-next-chapter',
                'b-voice', 'b-dict', 'b-mute', 'now-mode', 'now-expand', 'queue-strip', 'chapter-tip', 'back-active', 'back-active-btn', 'selection-pill',
                'modal-backdrop', 'ch-backdrop', 'idleBox', 'playBox', 'b-page', 'b-select', 'b-resume', 'resumeInfo', 'cinfo0', 'now', 'cseek', 'c-pos', 'c-dur',
                'seek', 't-pos', 't-left', 'b-speed', 'b-prev', 'b-back', 'b-play', 'b-fwd', 'b-next', 'b-sleep', 'pop', 'vol', 'qdots', 'qerr', 'qerrText', 'qretry',
                'ch-book', 'ch-page', 'ch-recent', 'ch-clear-book', 'cinfo', 'b-regen', 'b-export', 'b-stop', 'toast', 'modal', 'chmodal', 'chlist', 'head',
                'b-settings', 'b-chapters', 'b-min'];
            this.e = {};
            ids.forEach(i => { this.e[i] = $(i); });
            this.e.fab.setAttribute('aria-label', 'Развернуть AudioCPP');
            this.e.fab.setAttribute('role', 'button');
            this.e['b-play'].setAttribute('aria-label', 'Пауза или продолжить');
            this.e.seek.setAttribute('aria-label', 'Прогресс главы');
            this.e.cseek.setAttribute('aria-label', 'Позиция внутри аудиофрагмента');
            this.e.vol.setAttribute('aria-label', 'Громкость');
            this.e['b-stop'].setAttribute('aria-label', 'Остановить чтение');
            this.e.modal.setAttribute('role', 'dialog'); this.e.modal.setAttribute('aria-modal', 'true');
            this.e.chmodal.setAttribute('role', 'dialog'); this.e.chmodal.setAttribute('aria-modal', 'true');
            Object.entries(this.e).forEach(([k, el]) => {
                if (el && el.tagName === 'BUTTON' && !el.hasAttribute('aria-label')) {
                    el.setAttribute('aria-label', el.title || el.textContent.trim() || k);
                }
            });
            this.f = {};
            ['api', 'voice', 'proc', 'target-lufs', 'noise-db', 'tts-lang', 'speed', 'vol', 'theme', 'highlight', 'rewind', 'boost', 'wake', 'yield', 'skipcode', 'domains', 'exclusions',
                'advanced-chunking', 'prefetch', 'par', 'retry', 'target', 'max', 'merge', 'mcur', 'msmall', 'mlimit', 'gap', 'lang', 'num', 'scope',
                'dock', 'notify', 'autosave', 'savesec', 'autoresume', 'scroll', 'next', 'maxnext', 'cross', 'nav', 'rep', 'fade', 'cache', 'repl']
                .forEach(k => { this.f[k] = $('f-' + k); });
        }

        fmtTime(s) {
            if (!isFinite(s) || s < 0) s = 0;
            s = Math.floor(s);
            return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        }
        fmtDur(sec) {
            sec = Math.max(0, Math.round(sec));
            const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
            if (h) return h + ' ч ' + String(m).padStart(2, '0') + ' мин';
            if (m) return m + ' мин';
            return sec + ' с';
        }
        fmtMB(b) { return (b / 1048576).toFixed(1); }

        schedule(kind, fn) {
            if (this.raf[kind]) return;
            this.raf[kind] = requestAnimationFrame(() => { this.raf[kind] = 0; if (!this.app.destroyed) fn(); });
        }

        subscribe() {
            const a = this.app, bus = a.bus;
            bus.on('state', () => this.schedule('render', () => this.render()));
            bus.on('progress', () => this.schedule('progress', () => this.renderProgress()));
            bus.on('queue', () => this.schedule('queue', () => this.renderQueue()));
            bus.on('cache', () => this.schedule('cache', () => this.renderCache()));
            bus.on('resume', () => this.schedule('render', () => this.render()));
            bus.on('settings', () => this.schedule('render', () => this.render()));
            bus.on('sleep', () => this.schedule('render', () => this.render()));
            bus.on('cache:error', (e) => a.toast('Ошибка кэша: ' + (isQuota(e) ? 'нет места в хранилище браузера' : (e && e.message)), true));
            bus.on('toast', (msg, isErr) => this.toast(msg, isErr));
            this.disp.add(() => { for (const k of Object.keys(this.raf)) if (this.raf[k]) cancelAnimationFrame(this.raf[k]); });
        }

        toast(msg, isError) {
            const n = S.notify;
            if (n === 'none' || (n === 'errors' && !isError)) return;
            const t = this.e.toast;
            t.textContent = msg;
            t.style.background = isError ? 'var(--danger)' : 'var(--toast-bg)';
            t.style.color = isError ? '#ffffff' : 'var(--toast-fg)';
            t.hidden = false;
            if (this.toastTimer) this.disp.clearTimeout(this.toastTimer);
            this.toastTimer = this.disp.timeout(() => { t.hidden = true; }, isError ? 7000 : 3200);
        }

        bind() {
            const a = this.app, e = this.e, d = this.disp;
            d.on(e['b-quick-play'], 'click', () => { if (a.selecting) a.exitSelecting(); a.startOrResume(); });
            d.on(e['b-expand-idle'], 'click', () => { this.root.classList.toggle('idle-expanded'); });
            d.on(e['b-page'], 'click', () => { if (a.selecting) a.exitSelecting(); a.startReading(a.selectionNode()); });
            d.on(e['b-select'], 'click', () => { if (a.selecting) a.exitSelecting(); else a.enterSelecting(); });
            d.on(e['b-resume'], 'click', () => { if (a.resumeRecord) a.resumeFrom(a.resumeRecord); });
            d.on(e['b-prev'], 'click', () => a.jump(-1));
            d.on(e['b-next'], 'click', () => a.jump(1));
            d.on(e['b-back'], 'click', () => a.seekBy(-10));
            d.on(e['b-fwd'], 'click', () => a.seekBy(10));
            d.on(e['b-play'], 'click', () => a.togglePause());
            d.on(e['b-stop'], 'click', () => a.stop());
            d.on(e['b-regen'], 'click', () => a.regenerate());
            d.on(e['b-export'], 'click', () => a.exportCurrent());
            d.on(e['qretry'], 'click', () => { a.queue.retryFailed(); if (a.fsm.state === 'error') a.play(); });
            d.on(e['b-min'], 'click', () => { S.minimized = true; saveSettings(); this.render(); });
            d.on(e.head, 'click', (ev) => {
                if (this._headDragged) return;
                if (!this.app.isActive() && !ev.target.closest('button,.status-dot')) this.root.classList.toggle('idle-expanded');
            });
            d.on(e['fab'], 'click', () => {
                if (this._fabDragged) return;
                S.minimized = false; saveSettings(); this.render(); this.applyPanelPos();
            });
            d.on(e['b-speed'], 'click', () => this.showPop('speed'));
            d.on(e['b-voice'], 'click', () => this.showPop('voice'));
            d.on(e['b-dict'], 'click', () => {
                const c = a.chunks[a.pos]; if (!c) return;
                const selected = (window.getSelection() && window.getSelection().toString().trim()) || '';
                const word = selected && /^[\p{L}\p{N}_'-]+$/u.test(selected) ? selected : null;
                const raw = (c.segs || [c.seg]).map(x => x.raw).join(' ');
                const words = [...new Set((raw.match(/[\p{L}\p{N}_'-]+/gu) || []))].slice(0, 40);
                this.showDictEditor(word, word ? [] : words);
            });
            d.on(e['now-mode'], 'click', () => { this.showNormalized = !this.showNormalized; this.render(); });
            d.on(e['now-expand'], 'click', () => { const ex = e.now.classList.toggle('expanded'); e['now-expand'].textContent = ex ? 'Свернуть' : 'Развернуть'; });
            d.on(e.now, 'contextmenu', (ev) => { ev.preventDefault(); this.showNormalized = !this.showNormalized; this.render(); });
            d.on(e.now, 'click', () => {
                const c = a.chunks[a.pos]; if (!c) return;
                const r = c.segs && c.segs[0] ? segRange(c.segs[0]) : null;
                if (r) scrollToRange(r);
            });
            d.on(e.qdots, 'click', () => { e['queue-strip'].hidden = !e['queue-strip'].hidden; this.renderQueue(); });
            d.on(e['back-active-btn'], 'click', () => {
                this.userScrollAway = false; e['back-active'].hidden = true;
                const c = a.chunks[a.pos], r = c && c.segs && c.segs[0] ? segRange(c.segs[0]) : null;
                if (r) scrollToRange(r);
            });
            d.on(e['b-sleep'], 'click', () => this.showPop('sleep'));
            d.on(e['b-settings'], 'click', () => this.openSettings());
            d.on(e['b-hide-site'], 'click', () => this.toggleSiteHidden());
            d.on(e['b-chapters'], 'click', () => this.openChapters());
            d.on(e['b-prev-chapter'], 'click', () => { const p = a.findPrevLink(); if (p) a.navigateWithSave(p.href, 'navigate'); });
            d.on(e['b-next-chapter'], 'click', () => { const n = a.findNextLink(); if (n) a.navigateWithSave(n.href, 'navigate'); });
            d.on(e['ch-book'], 'click', () => this.openChapters('book'));
            d.on(e['ch-page'], 'click', () => this.openChapters('page'));
            d.on(e['ch-recent'], 'click', () => { if (a.isActive()) { a.saveProgress('recent'); a.saveProgressSync(); } this.openChapters('recent'); });
            d.on(e['ch-clear-book'], 'click', async () => {
                const rs = await a.progress.listBook(a.bookId);
                for (const r of rs) await a.progress.remove(r.key);
                a.refreshResumeInfo();
                this.openChapters('book');
            });
            d.on(this.root, 'click', (ev) => {
                const t = ev.composedPath()[0];
                if (this.popKind && !e.pop.contains(t) && !e['b-speed'].contains(t) && !e['b-sleep'].contains(t) && !e['b-voice'].contains(t) && !e['b-dict'].contains(t)) this.hidePop();
            });

            this.bindScrubber(e.seek, 'seeking', () => { e['chapter-tip'].hidden = true; });
            d.on(e.seek, 'pointerleave', () => { if (!this.seeking) e['chapter-tip'].hidden = true; });
            d.on(e.seek, 'input', () => {
                const totalChars = a.cum[a.chunks.length] || 1, target = (Number(e.seek.value) / 1000) * totalChars;
                let idx = 0; while (idx + 1 < a.chunks.length && (a.cum[idx + 1] || 0) <= target) idx++;
                idx = clamp(idx, 0, Math.max(0, a.chunks.length - 1));
                const ch = a.chunks[idx], tip = e['chapter-tip'];
                if (ch) {
                    tip.hidden = false;
                    tip.style.left = clamp((e.seek.getBoundingClientRect().left + e.seek.clientWidth * Number(e.seek.value) / 1000) - 120, 8, innerWidth - 256) + 'px';
                    tip.style.top = (e.seek.getBoundingClientRect().top - 58) + 'px';
                    tip.textContent = Math.round(Number(e.seek.value) / 10) + '% · ' + this.fmtDur((a.cum[idx] || 0) / (a.cps || 14) / S.speed) + ' · ' + ch.text.slice(0, 90);
                }
                e.seek.style.setProperty('--p', (e.seek.value / 10) + '%');
                e['t-pos'].textContent = Math.round(e.seek.value / 10) + '%';
            });
            d.on(e.seek, 'change', () => { e['chapter-tip'].hidden = true; a.seekToFraction(e.seek.value / 1000); this.disp.timeout(() => { this.seeking = false; }, 150); });
            this.bindScrubber(e.cseek, 'cseeking');
            d.on(window, 'pointerup', () => {
                if (this.seeking) this.disp.timeout(() => { this.seeking = false; }, 100);
                if (this.cseeking) this.disp.timeout(() => { this.cseeking = false; }, 100);
            });
            d.on(e.cseek, 'input', () => {
                e.cseek.style.setProperty('--p', (e.cseek.value / 10) + '%');
                e['c-pos'].textContent = this.fmtTime((e.cseek.value / 1000) * (a.audio.duration || 0));
            });
            d.on(e.cseek, 'change', () => { a.seekInChunk((e.cseek.value / 1000) * (a.audio.duration || 0)); this.disp.timeout(() => { this.cseeking = false; }, 150); });
            d.on(e.vol, 'input', () => { a.changeVolume(Number(e.vol.value)); e.vol.style.setProperty('--p', (e.vol.value * 100) + '%'); });
            d.on(e['b-speed'], 'wheel', (ev) => { ev.preventDefault(); a.changeSpeed(S.speed + (ev.deltaY < 0 ? .05 : -.05)); }, { passive: false });
            d.on(e.vol, 'wheel', (ev) => { ev.preventDefault(); a.changeVolume(S.volume + (ev.deltaY < 0 ? .05 : -.05)); }, { passive: false });
            d.on(e['b-mute'], 'click', () => { S.muted = !S.muted; saveSettings(); a.applyVolume(); this.render(); });

            let drag = null;
            d.on(e.head, 'pointerdown', (ev) => {
                if (ev.target.closest('button,.status-dot')) return;
                const r = this.root.getBoundingClientRect();
                drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top, moved: false, sx: ev.clientX, sy: ev.clientY };
                try { e.head.setPointerCapture(ev.pointerId); } catch (x) { /* ignore */ }
            });
            d.on(e.head, 'pointermove', (ev) => {
                if (!drag) return;
                if (Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy) > 4) drag.moved = true;
                if (!drag.moved) return;
                this.placePanel(ev.clientX - drag.dx, ev.clientY - drag.dy);
            });
            d.on(e.head, 'pointerup', () => {
                if (drag && drag.moved) {
                    const r = this.root.getBoundingClientRect();
                    S.panelPos = { x: Math.round(r.left), y: Math.round(r.top) };
                    saveSettings();
                    this._headDragged = true;
                    this.disp.timeout(() => { this._headDragged = false; }, 120);
                }
                drag = null;
            });
            let touchStart = null;
            d.on(e.head, 'touchstart', (ev) => { if (ev.touches && ev.touches.length === 1) touchStart = { y: ev.touches[0].clientY }; }, { passive: true });
            d.on(e.head, 'touchend', (ev) => { if (touchStart && ev.changedTouches && ev.changedTouches[0].clientY - touchStart.y > 70) { S.minimized = true; saveSettings(); this.render(); } touchStart = null; }, { passive: true });
            d.on(window, 'resize', () => this.applyPanelPos());
            try {
                const mq = window.matchMedia('(prefers-color-scheme: dark)');
                const fn = () => this.applyTheme();
                mq.addEventListener ? mq.addEventListener('change', fn) : mq.addListener(fn);
                d.add(() => { try { mq.removeEventListener ? mq.removeEventListener('change', fn) : mq.removeListener(fn); } catch (_) {} });
            } catch (_) {}

            const f = this.f;
            d.on(f.merge, 'change', () => this.syncMergeFields());
            d.on(f.proc, 'change', () => this.syncProcFields());
            d.on(f['advanced-chunking'], 'change', () => { S.showAdvancedChunking = f['advanced-chunking'].checked; saveSettings(); this.applyAdvancedChunking(); });
            d.on(this.$('f-close'), 'click', () => this.closeSettings());
            d.on(this.$('settings-tabs'), 'click', (ev) => { const b = ev.target.closest('button[data-tab]'); if (b) this.setSettingsTab(b.dataset.tab); });
            d.on(this.$('ch-close'), 'click', () => this.closeModals('chapters'));
            d.on(this.$('f-test'), 'click', () => this.testVoice());
            d.on(this.$('f-server'), 'click', () => { this.fetchVoices(f.api.value); this.checkServerHealth(f.api.value, true); });
            d.on(this.$('server-status'), 'click', (ev) => { ev.stopPropagation(); this.fetchVoices(S.apiUrl); this.checkServerHealth(S.apiUrl, true); a.toast('Проверка подключения к TTS…'); });
            d.on(this.$('f-export'), 'click', () => {
                const blob = new Blob([JSON.stringify({ settings: S, dictionary: S.replacements }, null, 2)], { type: 'application/json' });
                const u = URL.createObjectURL(blob); const a0 = document.createElement('a'); a0.href = u; a0.download = 'audiocpp-backup.json'; a0.click();
                d.timeout(() => URL.revokeObjectURL(u), 1000);
            });
            d.on(this.$('f-import'), 'click', () => this.$('f-import-file').click());
            d.on(this.$('f-import-file'), 'change', async (ev) => {
                const file = ev.target.files && ev.target.files[0]; if (!file) return;
                try {
                    const data = JSON.parse(await file.text()), incoming = data.settings || data;
                    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('ожидался объект настроек');
                    const clean = {};
                    for (const [k, field] of Object.entries(SETTINGS_SCHEMA)) {
                        const def = field.defaultValue;
                        if (!Object.prototype.hasOwnProperty.call(incoming, k)) continue;
                        const v = incoming[k];
                        if (typeof def === 'boolean' && typeof v === 'boolean') clean[k] = v;
                        else if (typeof def === 'number' && Number.isFinite(Number(v))) {
                            const n = field.range ? clamp(Number(v), field.range[0], field.range[1]) : Number(v);
                            clean[k] = Number.isInteger(def) ? Math.round(n) : n;
                        } else if (typeof def === 'string' && typeof v === 'string' && v.length <= 2000 && (k !== 'apiUrl' || /^https?:\/\//i.test(v))) clean[k] = v;
                        else if (k === 'recentReads' && Array.isArray(v)) {
                            clean[k] = v.filter(x => x && typeof x === 'object' && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
                                .slice(0, clamp(Number.isFinite(Number(incoming.recentReadsLimit)) ? Number(incoming.recentReadsLimit) : 20, 0, 200))
                                .map(x => ({ url: x.url.slice(0, 2048), title: typeof x.title === 'string' ? x.title.slice(0, 300) : x.url, ts: Number.isFinite(Number(x.ts)) ? Number(x.ts) : Date.now() }));
                        } else if (Array.isArray(def) && Array.isArray(v)) clean[k] = v.filter(x => typeof x === 'string').slice(0, 500);
                        else if (k === 'domainExclusions' && v && typeof v === 'object' && !Array.isArray(v)) {
                            const safe = {};
                            for (const [host, selectors] of Object.entries(v)) {
                                if (/^[a-z0-9.-]{1,253}$/i.test(host) && Array.isArray(selectors)) safe[host] = selectors.filter(x => typeof x === 'string' && x.length <= 500).slice(-30);
                            }
                            clean[k] = safe;
                        } else if (k === 'panelPos' && v && typeof v === 'object' && Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y))) {
                            clean[k] = { x: clamp(Number(v.x), 0, Math.max(0, innerWidth - 80)), y: clamp(Number(v.y), 0, Math.max(0, innerHeight - 80)) };
                        } else if (def && typeof def === 'object' && !Array.isArray(def) && v && typeof v === 'object' && !Array.isArray(v)) clean[k] = v;
                    }
                    Object.assign(S, DEFAULTS, clean);
                    S.mergeLimitChars = Math.min(Number(S.mergeLimitChars) || DEFAULTS.mergeLimitChars, Number(S.maxChars) || DEFAULTS.maxChars);
                    S.recentReadsLimit = clamp(Number.isFinite(Number(S.recentReadsLimit)) ? Number(S.recentReadsLimit) : 20, 0, 200);
                    S.hiddenDomains = normalizeDomainList(S.hiddenDomains);
                    if (Array.isArray(S.recentReads)) S.recentReads = S.recentReads.slice(0, S.recentReadsLimit);
                    if (typeof data.dictionary === 'string') S.replacements = data.dictionary;
                    saveSettings();
                    this.root.hidden = (S.hiddenDomains || []).includes(location.hostname);
                    this.applyTheme(); this.openSettings(); this.app.toast('Настройки импортированы');
                } catch (err) { this.app.toast('JSON не распознан: ' + err.message, true); }
                ev.target.value = '';
            });
            d.on(f.api, 'change', () => { this.fetchVoices(f.api.value); this.checkServerHealth(f.api.value); });
            d.on(f.speed, 'input', () => { this.$('v-speed').textContent = f.speed.value + '×'; });
            d.on(f.vol, 'input', () => { this.$('v-vol').textContent = Math.round(f.vol.value * 100) + '%'; });
            d.on(f.repl, 'input', () => this.validateDict());
            d.on(this.$('f-clearcache'), 'click', async () => {
                try { await a.cache.clear(); a.queue.keepOnly(new Set(a.chunks[a.pos] ? [a.chunks[a.pos].id] : [])); a.toast('Кэш очищен, прогресс сохранён'); }
                catch (err) { a.toast('Не удалось очистить кэш: ' + err.message, true); }
                this.renderCache();
            });
            d.on(this.$('f-resetpos'), 'click', () => { S.panelPos = null; saveSettings(); this.applyPanelPos(); a.toast('Позиция плеера сброшена'); });
            d.on(this.$('f-save'), 'click', () => this.saveSettingsForm());
            d.on(this.$('f-dock'), 'change', () => { S.panelPos = null; });
            d.on(document, 'keydown', (ev) => {
                if (ev.key === 'Tab') {
                    const activeModal = !e.modal.hidden ? e.modal : (!e.chmodal.hidden ? e.chmodal : null);
                    if (activeModal) {
                        const focusable = [...activeModal.querySelectorAll('button:not([disabled]):not([hidden]),input:not([disabled]):not([hidden]),select:not([disabled]):not([hidden]),textarea:not([disabled]):not([hidden])')]
                            .filter(el => el.offsetParent !== null);
                        if (focusable.length) {
                            const first = focusable[0], last = focusable[focusable.length - 1];
                            const cur = this.shadow.activeElement;
                            if (ev.shiftKey && (cur === first || !activeModal.contains(cur))) { ev.preventDefault(); last.focus(); }
                            else if (!ev.shiftKey && (cur === last || !activeModal.contains(cur))) { ev.preventDefault(); first.focus(); }
                        }
                    }
                    return;
                }
                if (ev.key !== 'Escape') return;
                if (!e.pop.hidden) { this.hidePop(); return; }
                if (!e.chmodal.hidden) { this.closeModals('chapters'); return; }
                if (!e.modal.hidden) { this.closeSettings(); return; }
            });
            d.on(e['modal-backdrop'], 'click', () => this.closeSettings());
            d.on(e['ch-backdrop'], 'click', () => this.closeModals('chapters'));
            d.on(e.fab, 'pointerdown', (ev) => {
                if (!S.minimized) return;
                const r = e.fab.getBoundingClientRect();
                this.fabDrag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top, moved: false, x: ev.clientX, y: ev.clientY };
                try { e.fab.setPointerCapture(ev.pointerId); } catch (_) {}
            });
            d.on(e.fab, 'pointermove', (ev) => {
                if (!this.fabDrag) return;
                if (Math.abs(ev.clientX - this.fabDrag.x) + Math.abs(ev.clientY - this.fabDrag.y) > 5) this.fabDrag.moved = true;
                if (!this.fabDrag.moved) return;
                this.placePanel(ev.clientX - this.fabDrag.dx, ev.clientY - this.fabDrag.dy);
            });
            d.on(e.fab, 'pointerup', () => {
                if (this.fabDrag && this.fabDrag.moved) {
                    const r = this.root.getBoundingClientRect(); S.panelPos = { x: Math.round(r.left), y: Math.round(r.top) }; saveSettings();
                    this._fabDragged = true; this.disp.timeout(() => { this._fabDragged = false; }, 250);
                }
                this.fabDrag = null;
            });
            d.on(e.fab, 'pointercancel', () => { this.fabDrag = null; });
        }

        applyAdvancedChunking() {
            const advanced = ['f-target', 'f-max', 'f-merge', 'f-mcur', 'f-msmall', 'f-mlimit', 'f-gap'];
            for (const id of advanced) {
                const el = this.$(id); if (!el) continue;
                const label = el.closest('label');
                if (label) label.hidden = !S.showAdvancedChunking || this.settingsTab !== 'text';
            }
            const toggle = this.$('f-advanced-chunking');
            if (toggle) {
                const label = toggle.closest('label');
                if (label) label.hidden = this.settingsTab !== 'text' && !!this.settingsTab;
            }
        }
        setSettingsTab(tab) {
            const groups = {
                playback: ['f-api', 'f-voice', 'f-test', 'settings-test-wrap', 'f-proc', 'f-target-lufs', 'f-noise-db', 'f-tts-lang', 'f-speed', 'f-vol', 'f-theme', 'f-rewind', 'f-boost', 'f-wake', 'f-server', 'f-prefetch', 'f-par', 'f-retry'],
                text: ['f-lang', 'f-num', 'f-max', 'f-target', 'f-merge', 'f-mcur', 'f-msmall', 'f-mlimit', 'f-gap', 'f-repl', 'f-skipcode', 'f-highlight', 'f-advanced-chunking'],
                automation: ['f-domains', 'f-exclusions', 'f-scope', 'f-dock', 'f-notify', 'f-autosave', 'f-savesec', 'f-autoresume', 'f-scroll', 'f-yield', 'f-next', 'f-maxnext', 'f-cross', 'f-nav', 'f-rep', 'f-fade'],
                cache: ['f-cache', 'cacheInfo', 'f-clearcache', 'settings-clearcache-wrap', 'f-export', 'f-import', 'f-resetpos', 'hotkeys-hint']
            };
            const root = this.e.modal;
            root.querySelectorAll('label, .hint, .row2, #settings-test-wrap, #settings-clearcache-wrap').forEach(el => {
                if (el.id === 'settings-tabs' || el.classList.contains('btns')) return;
                const controls = [...el.querySelectorAll('[id]')].map(x => x.id);
                if (el.id) controls.push(el.id);
                if (!controls.length) return;
                const visible = controls.some(id => (groups[tab] || []).includes(id));
                el.hidden = !visible;
            });
            const errEl = this.$('f-repl-err');
            if (errEl) errEl.hidden = tab !== 'text' || !errEl.textContent;
            root.querySelectorAll('#settings-tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
            this.settingsTab = tab;
            this.applyAdvancedChunking();
        }
        applyTheme() {
            const mode = S.theme || 'auto';
            let pageDark = false;
            if (mode === 'auto') {
                try {
                    let bg = getComputedStyle(document.body).backgroundColor;
                    if (!bg || bg === 'transparent' || /rgba\([^)]*,\s*0\s*\)$/.test(bg)) bg = getComputedStyle(document.documentElement).backgroundColor;
                    const c = bg.match(/[\d.]+/g);
                    if (c && c.length >= 3 && !(c.length >= 4 && Number(c[3]) === 0)) {
                        const rgb = c.slice(0, 3).map(Number);
                        pageDark = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) < 128;
                    } else pageDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
                } catch (_) { pageDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); }
            }
            const dark = mode === 'dark' || (mode === 'auto' && pageDark);
            this.host.shadowRoot.host.setAttribute('data-theme', dark ? 'dark' : 'light');
            if (this.app.pageStyle) {
                const styles = { amber: 'rgba(255,200,40,.38)', mint: 'rgba(65,205,150,.30)', blue: 'rgba(90,155,255,.30)', underline: 'transparent' };
                const c = styles[S.highlightStyle] || styles.amber;
                this.app.pageStyle.textContent = `::highlight(audiocpp-reading){background-color:${c};${S.highlightStyle === 'underline' ? 'text-decoration:underline;text-decoration-color:#d69a20;text-decoration-thickness:2px;' : ''}} ::highlight(audiocpp-hover){background-color:rgba(76,195,138,.35)}`;
            }
            this.root.classList.toggle('active', this.app.isActive());
        }
        placePanel(x, y) {
            const r = this.root.getBoundingClientRect();
            x = clamp(x, 0, Math.max(0, innerWidth - r.width));
            y = clamp(y, 0, Math.max(0, innerHeight - Math.min(r.height, innerHeight - 8)));
            this.root.classList.add('free');
            this.root.style.left = x + 'px';
            this.root.style.top = y + 'px';
        }
        applyPanelPos() {
            const r = this.root;
            r.classList.remove('dock-right', 'dock-left', 'dock-center');
            if (S.panelPos) {
                this.placePanel(S.panelPos.x, S.panelPos.y);
            } else {
                r.classList.remove('free');
                r.style.left = ''; r.style.top = '';
                r.classList.add('dock-' + (S.dock || 'right'));
            }
        }

        showPop(kind) {
            if (this.popKind === kind) { this.hidePop(); return; }
            this.popKind = kind;
            const pop = this.e.pop;
            pop.textContent = '';
            const sl = this.app.sleep;
            const items = kind === 'speed'
                ? [{ label: '−0.05×', keepOpen: true, run: () => this.app.changeSpeed(S.speed - 0.05) }, { label: '+0.05×', keepOpen: true, run: () => this.app.changeSpeed(S.speed + 0.05) }, ...([0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3].map(v => ({ label: v + '×', run: () => this.app.changeSpeed(v), active: v === S.speed })))]
                : kind === 'voice'
                    ? [...(this.voiceList || []).map(v => {
                        const id = typeof v === 'string' ? v : (v.id ?? v.name);
                        return {
                            label: (typeof v === 'string' ? v : (v.name ?? v.id)), active: id === S.voice,
                            run: () => {
                                S.voice = id; this.app.cps = (S.voiceCps && S.voiceCps[S.voice]) || 14; saveSettings();
                                this.app.queue.keepOnly(new Set());
                                if (this.app.isActive()) { this.app.prefetchAround(this.app.pos); this.app.playChunk(this.app.pos); }
                                this.render();
                            }
                        };
                    }), ...(!(this.voiceList || []).some(v => (typeof v === 'string' ? v : (v.id ?? v.name)) === S.voice) ? [{ label: S.voice + ' (текущий)', active: true, run: () => {} }] : []),
                    { label: '↻ Обновить', run: () => this.fetchVoices(S.apiUrl) }]
                    : [['off', 0, 'Выключить'], ['time', 15, '15 мин'], ['time', 30, '30 мин'], ['time', 45, '45 мин'], ['time', 60, '60 мин'],
                        ['chunk', 0, 'После фрагмента'], ['chapter', 0, 'До конца главы']].map(([m, min, l]) => ({
                        label: l, active: sl.mode === m && (m !== 'time' || Math.abs(sl.remainingMs() / 60000 - min) < 1),
                        run: () => { if (m === 'off') sl.clear(); else sl.set(m, min); }
                    }));
            const titles = { speed: 'Скорость чтения', voice: 'Выбор голоса', sleep: 'Таймер сна' };
            const hdr = document.createElement('div'); hdr.className = 'pop-head';
            const ttl = document.createElement('span'); ttl.textContent = titles[kind] || '';
            const cls = document.createElement('button'); cls.className = 'pop-close'; cls.innerHTML = ICONS.close; cls.title = 'Закрыть';
            cls.addEventListener('click', () => this.hidePop());
            hdr.append(ttl, cls); pop.appendChild(hdr);
            const grid = document.createElement('div'); grid.className = 'pop-grid';
            items.forEach(it => {
                const b = document.createElement('button');
                b.textContent = it.label;
                if (it.active) b.classList.add('active');
                b.addEventListener('click', () => { it.run(); if (!it.keepOpen) this.hidePop(); this.render(); if (it.keepOpen) { this.popKind = null; this.showPop(kind); } });
                grid.appendChild(b);
            });
            pop.appendChild(grid);
            pop.hidden = false;
        }
        hidePop() { this.popKind = null; this.e.pop.hidden = true; }

        /* ---------- отрисовка ---------- */
        render() {
            const a = this.app, e = this.e, st = a.fsm.state, active = a.isActive();
            this.root.classList.toggle('min', !!S.minimized);
            this.root.classList.toggle('active', active);
            this.root.classList.toggle('playing', st === 'playing');
            this.applyTheme();
            e.fab.classList.toggle('on', st === 'playing');
            const p = a.isActive() && a.chunks.length ? Math.round((a.pos / Math.max(1, a.chunks.length)) * 100) : 0;
            e.fab.style.setProperty('--progress', p + '%');
            e.fab.innerHTML = st === 'playing' ? ICONS.vol : ICONS.headphones;
            e.idleBox.hidden = active;
            e.playBox.hidden = !active;

            e['b-select'].innerHTML = ICONS.cursor + '<span>' + (a.selecting ? 'Отмена (Esc)' : 'Выбрать место') + '</span>';
            const rec = a.resumeRecord;
            const canResume = !!rec && !rec.completed && (rec.snippet || rec.segId);
            e['b-resume'].hidden = !canResume;
            e.resumeInfo.hidden = !rec;
            if (rec) {
                e.resumeInfo.textContent = rec.completed ? '✔ Эта страница дочитана до конца'
                    : 'Остановились: ' + Math.round((rec.percent || 0) * 100) + '%' + (rec.time ? ' · ' + this.fmtTime(rec.time) + ' в фрагменте' : '') + ' — «' + (rec.snippet || '').slice(0, 50) + '…»';
            }
            const title = (document.title || location.hostname).trim();
            e.title.textContent = active ? title : 'AudioCPP';
            e.sub.textContent = active ? (a.headingFor(a.pos) || location.hostname) : title;
            e['b-prev-chapter'].hidden = !a.chapterLinks.prev;
            e['b-next-chapter'].hidden = !a.chapterLinks.next;
            const stOnline = this.serverState === 'online' || (this.serverState === 'unknown' && this.serverOnline === true);
            const stDegraded = this.serverState === 'degraded';
            const stOffline = this.serverState === 'offline' || (this.serverState === 'unknown' && this.serverOnline === false);
            e['server-status'].classList.toggle('online', stOnline);
            e['server-status'].classList.toggle('degraded', stDegraded);
            e['server-status'].classList.toggle('offline', stOffline);
            if (stOnline) {
                const qInfo = this.serverHealth && Number.isFinite(this.serverHealth.queue_size)
                    ? ` · очередь: ${this.serverHealth.queue_size}/${this.serverHealth.queue_maxsize || '∞'}`
                    : '';
                e['server-status'].title = 'TTS сервер онлайн' + qInfo + ' (нажмите для проверки)';
            } else if (stDegraded) {
                e['server-status'].title = 'FastAPI работает, но внутренний TTS-бэкенд запускается или перезапускается…';
            } else {
                e['server-status'].title = 'TTS сервер недоступен (нажмите для проверки)';
            }

            if (st === 'completed') e['cinfo0'].textContent = '✔ Чтение завершено';
            this.renderCache();
            if (!active) { this.hidePop(); return; }
            const paused = a.userPaused || st === 'paused' || st === 'error';
            e['b-play'].innerHTML = paused ? ICONS.play : ICONS.pause;
            e['b-play'].classList.toggle('loading', (st === 'loading' || st === 'buffering') && !a.userPaused);
            e['b-speed'].textContent = S.speed + '×';
            e.vol.value = S.volume;
            e['b-mute'].innerHTML = S.muted ? ICONS.mute : ICONS.vol;
            e.vol.style.setProperty('--p', (S.volume * 100) + '%');
            const sl = a.sleep;
            if (sl.mode === 'chunk') e['b-sleep'].innerHTML = ICONS.moon + '<span>фраг.</span>';
            else if (sl.mode === 'chapter') e['b-sleep'].innerHTML = ICONS.moon + '<span>глава</span>';
            else if (sl.mode === 'time') { const s = Math.round(sl.remainingMs() / 1000); e['b-sleep'].innerHTML = ICONS.moon + '<span>' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + '</span>'; }
            else e['b-sleep'].innerHTML = ICONS.moon;
            e['now-mode'].classList.toggle('normalized', !!this.showNormalized);
            e['now-mode'].textContent = this.showNormalized ? 'Текст TTS' : 'Оригинал';
            if (a.chunks[a.pos]) e.now.textContent = this.showNormalized ? a.chunks[a.pos].text : (a.chunks[a.pos].segs || [a.chunks[a.pos].seg]).map(x => x.raw).join(' ');
            this.renderProgress();
            this.renderQueue();
        }

        renderProgress() {
            const a = this.app, e = this.e;
            if (!a.isActive() || a.pos < 0 || !a.chunks[a.pos]) return;
            const A = a.audio, total = a.cum[a.chunks.length] || 1;
            const hasAudio = a.isCurrent() && isFinite(A.duration) && A.duration > 0;
            let within = 0;
            if (hasAudio) within = clamp(A.currentTime / A.duration, 0, 1) * a.chunks[a.pos].text.length;
            const done = a.cum[a.pos] + within;
            const chapterProgress = clamp((a.pos + (a.chunks[a.pos].text.length ? within / a.chunks[a.pos].text.length : 0)) / Math.max(1, a.chunks.length) * 100, 0, 100);
            e.fab.style.setProperty('--progress', chapterProgress.toFixed(2) + '%');
            const cur = a.curTask && a.queue.get(a.chunks[a.pos].id);
            if (!this.seeking) {
                e.seek.value = Math.round((done / total) * 1000);
                e.seek.style.setProperty('--p', ((done / total) * 100) + '%');
                e['t-pos'].textContent = Math.round((done / total) * 100) + '% · ' + (a.pos + 1) + '/' + a.chunks.length + (cur && cur.fromCache ? ' · ⚡' : '') + (a.chunks[a.pos].segs.length > 1 ? ' · ⧉' + a.chunks[a.pos].segs.length : '');
            }
            const fallbackRemain = (total - done) / (a.cps || 14) / S.speed;
            let knownRemain = 0, allKnown = true;
            for (let i = a.pos; i < a.chunks.length; i++) {
                const task = a.queue.get(a.chunks[i].id);
                const dur = task && Number(task.duration);
                if (!(dur > 0 && isFinite(dur))) { allKnown = false; break; }
                knownRemain += dur / S.speed;
            }
            const currentFraction = hasAudio ? clamp(1 - A.currentTime / A.duration, 0, 1) : 1;
            const remain = allKnown ? Math.max(0, knownRemain - (hasAudio ? (Number((a.queue.get(a.chunks[a.pos].id) || {}).duration) || A.duration) * (1 - currentFraction) / S.speed : 0)) : fallbackRemain;
            e['t-left'].textContent = '≈ ' + this.fmtDur(remain) + ' осталось';
            const etaMin = Math.floor((Date.now() + remain * 1000) / 60000);
            if (etaMin !== this._lastEtaMin) {
                this._lastEtaMin = etaMin;
                const etaDate = new Date(etaMin * 60000);
                e['t-left'].title = 'Окончание примерно в ' + (this._timeFmt ? this._timeFmt.format(etaDate) : etaDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
            }
            e.cseek.disabled = !hasAudio;
            if (!this.cseeking) {
                const fr = hasAudio ? A.currentTime / A.duration : 0;
                e.cseek.value = Math.round(fr * 1000);
                e.cseek.style.setProperty('--p', (fr * 100) + '%');
                e['c-pos'].textContent = this.fmtTime(hasAudio ? A.currentTime : 0);
            }
            e['c-dur'].textContent = hasAudio ? this.fmtTime(A.duration) : '…';
        }

        renderQueue() {
            const a = this.app, e = this.e;
            const dots = e.qdots;
            dots.textContent = '';
            const strip = e['queue-strip']; strip.textContent = '';
            if (!a.isActive()) { e.qerr.hidden = true; strip.hidden = true; return; }
            const n = Math.min(8, S.prefetch + 2);
            for (let k = 0; k <= n; k++) {
                const c = a.chunks[a.pos + k];
                if (!c) break;
                const t = a.queue.get(c.id);
                let cls = 'pending';
                if (k === 0) cls = 'cur';
                else if (t) cls = (t.status === 'ready' || t.status === 'completed' || t.status === 'playing') ? 'ready' : t.status === 'processing' ? 'processing' : t.status === 'failed' ? 'failed' : 'pending';
                const s = document.createElement('span');
                s.className = 'dot ' + cls;
                s.title = 'Фрагмент ' + (a.pos + k + 1) + ' — ' + cls; dots.appendChild(s);
                const q = document.createElement('button');
                q.textContent = (cls === 'ready' ? '⚡ ' : cls === 'processing' ? '… ' : cls === 'failed' ? '✕ ' : '· ') + (a.pos + k + 1);
                q.title = c.text.slice(0, 100);
                q.addEventListener('click', () => {
                    const idx = a.pos + k;
                    if (t && t.status === 'failed') a.queue.request(c, 0, { retry: true, index: idx }).promise.then(() => a.playChunk(idx)).catch(() => {});
                    else a.playChunk(idx);
                });
                strip.appendChild(q);
            }
            const failed = a.queue.failedTasks();
            if (a.lastPlayerError) { e.qerr.hidden = false; e.qerrText.textContent = a.lastPlayerError.message; }
            else if (failed.length) {
                e.qerr.hidden = false;
                const t = failed[0];
                e.qerrText.textContent = 'Фрагмент не озвучен: ' + (t.error && t.error.message ? t.error.message : 'ошибка');
            } else {
                const proc = [...a.queue.tasks.values()].find(t => t.status === 'processing' && t.error);
                if (proc) { e.qerr.hidden = false; e.qerrText.textContent = 'Повтор запроса (' + proc.attempts + '): ' + proc.error.message; e.qretry.hidden = true; return; }
                e.qerr.hidden = true;
            }
            e.qretry.hidden = false;
        }

        renderCache() {
            const a = this.app, e = this.e;
            const s = a.cache.stats();
            let t;
            if (!s.available) t = 'Кэш недоступен (IndexedDB)';
            else if (S.cacheMB <= 0) t = 'Кэш выключен';
            else t = 'Кэш: ' + this.fmtMB(s.bytes) + ' / ' + S.cacheMB + ' МБ · ' + s.count + ' фр.' + (s.quota ? ' · мало места в браузере' : '');
            e.cinfo.textContent = t;
            e['cinfo0'].textContent = a.fsm.state === 'completed' ? '✔ Чтение завершено' : t;
            const ci = this.$('cacheInfo');
            if (ci) ci.textContent = t + (s.available ? ' (занято ' + (s.maxBytes ? Math.min(100, Math.round(s.bytes / s.maxBytes * 100)) : 0) + '%)' : '');
        }

        /* ---------- модальные окна ---------- */
        openModal(modal, backdrop) {
            if (!modal || !backdrop) return;
            this.hidePop();
            this._modalReturnFocus = document.activeElement;
            modal.hidden = false; backdrop.hidden = false;
            if (!modal.hasAttribute('tabindex')) modal.setAttribute('tabindex', '-1');
            try { modal.focus({ preventScroll: true }); } catch (_) {}
        }
        bindScrubber(el, flag, onCancel) {
            const d = this.disp;
            d.on(el, 'pointerdown', () => { this[flag] = true; });
            d.on(el, 'pointerup', () => { d.timeout(() => { this[flag] = false; }, 150); });
            d.on(el, 'pointercancel', () => { this[flag] = false; if (onCancel) onCancel(); });
        }
        closeModals(which) {
            const closeSettings = which === 'settings' || which === 'all', closeChapters = which === 'chapters' || which === 'all';
            if (closeSettings) { this.stopVoiceTest(); this.e.modal.hidden = true; this.e['modal-backdrop'].hidden = true; }
            if (closeChapters) { this.e.chmodal.hidden = true; this.e['ch-backdrop'].hidden = true; }
            const target = this._modalReturnFocus; this._modalReturnFocus = null;
            if (target && target.isConnected && typeof target.focus === 'function') try { target.focus({ preventScroll: true }); } catch (_) { try { target.focus(); } catch (__) {} }
        }
        fillVoices(list, err) {
            const sel = this.f.voice;
            sel.textContent = '';
            const add = (id, name) => { const o = document.createElement('option'); o.value = id; o.textContent = name; sel.appendChild(o); };
            (list || []).forEach(v => {
                const id = typeof v === 'string' ? v : (v.id !== undefined ? v.id : v.name);
                const name = typeof v === 'string' ? v : (v.name !== undefined ? v.name : v.id);
                add(id, name);
            });
            if (![...sel.options].some(o => o.value === S.voice)) add(S.voice, S.voice + (err ? ' (' + err + ')' : ' (текущий)'));
            sel.value = S.voice;
            if (err) this.app.toast(err, true);
        }
        checkServerHealth(url, notify) {
            if (this._healthRequest) { try { this._healthRequest.abort(); } catch (_) {} this._healthRequest = null; }
            const token = this._healthToken = (this._healthToken || 0) + 1;
            const finish = () => { if (token === this._healthToken) this._healthRequest = null; };
            this._healthRequest = requestApi({
                method: 'GET', base: url || S.apiUrl, path: '/health', timeout: 5000,
                onload: (r) => {
                    if (token !== this._healthToken) return;
                    finish();
                    if (r.status === 200) {
                        try {
                            const d = JSON.parse(r.responseText);
                            this.serverHealth = d;
                            const ready = d.backend_ready !== false && d.status !== 'degraded';
                            this.serverState = ready ? 'online' : 'degraded';
                            this.serverOnline = ready;
                            this.render();
                            if (notify) {
                                this.app.toast(ready
                                    ? `TTS сервер готов (очередь: ${d.queue_size ?? 0}/${d.queue_maxsize ?? '∞'})`
                                    : 'FastAPI доступен, но TTS-бэкенд ещё запускается', !ready);
                            }
                            return;
                        } catch (_) {}
                    }
                    if (r.status === 404) {
                        // Старый сервер без /health — статус определится по /voices
                        this.serverHealth = null;
                        this.serverState = 'unknown';
                        this.render();
                        return;
                    }
                    this.serverHealth = null;
                    this.serverState = 'offline';
                    this.serverOnline = false;
                    this.render();
                },
                onerror: () => { if (token !== this._healthToken) return; finish(); this.serverHealth = null; this.serverState = 'offline'; this.serverOnline = false; this.render(); },
                ontimeout: () => { if (token !== this._healthToken) return; finish(); this.serverHealth = null; this.serverState = 'offline'; this.serverOnline = false; this.render(); },
                onabort: () => { finish(); }
            });
        }
        fetchVoices(url) {
            if (this._voicesRequest) { try { this._voicesRequest.abort(); } catch (_) {} this._voicesRequest = null; }
            const token = this._voicesToken = (this._voicesToken || 0) + 1;
            const finish = () => { if (token === this._voicesToken) this._voicesRequest = null; };
            this._voicesRequest = requestApi({
                method: 'GET', base: url || S.apiUrl, path: '/voices', timeout: 8000,
                onload: (r) => {
                    if (token !== this._voicesToken) return;
                    finish();
                    try {
                        if (r.status < 200 || r.status >= 300) throw new Error('HTTP ' + r.status);
                        const d = JSON.parse(r.responseText);
                        this.voiceList = Array.isArray(d) ? d : (d.voices || []);
                        this.serverOnline = true;
                        if (this.serverState === 'offline') this.serverState = 'unknown';
                        this.fillVoices(this.voiceList);
                        this.render();
                    } catch (e) { this.serverOnline = false; this.render(); this.fillVoices(null, 'Сервер недоступен: ' + e.message); }
                },
                onerror: () => { if (token !== this._voicesToken) return; finish(); this.serverOnline = false; this.render(); this.fillVoices(null, 'Нет связи с сервером'); },
                ontimeout: () => { if (token !== this._voicesToken) return; finish(); this.serverOnline = false; this.render(); this.fillVoices(null, 'Таймаут сервера'); },
                onabort: () => { finish(); }
            });
        }
        validateDict() {
            const { errors } = TextProcessor.compileDictionary(this.f.repl.value);
            const el = this.$('f-repl-err');
            el.textContent = errors.map(x => 'Строка ' + x.line + ': ' + x.msg).join('\n');
            el.style.whiteSpace = 'pre-line';
            el.hidden = !errors.length || this.settingsTab !== 'text';
            return errors;
        }
        openSettings() {
            const f = this.f;
            f.api.value = S.apiUrl; f.proc.checked = S.processing;
            f['target-lufs'].value = S.targetLufs;
            f['noise-db'].value = S.noiseLevelDb;
            f['tts-lang'].value = S.ttsLang || 'en';
            this.syncProcFields();
            f.speed.value = S.speed; this.$('v-speed').textContent = S.speed + '×';
            f.vol.value = S.volume; this.$('v-vol').textContent = Math.round(S.volume * 100) + '%';
            f.prefetch.value = S.prefetch; f.par.value = S.maxParallel; f.retry.value = S.retryCount;
            f.target.value = S.targetChars; f.max.value = S.maxChars; f.gap.value = S.paragraphPauseMs;
            f.merge.checked = S.mergeShort; f.mcur.value = S.mergeCurChars; f.msmall.value = S.mergeSmallChars; f.mlimit.value = S.mergeLimitChars;
            this.syncMergeFields();
            f.lang.value = S.normLang; f.num.value = S.numbersMode; f.scope.value = S.scopeMode; f.dock.value = S.dock; f.notify.value = S.notify;
            f.theme.value = S.theme || 'auto'; f.highlight.value = S.highlightStyle || 'amber'; f.rewind.value = String(S.resumeRewind ?? 1.5);
            f.boost.value = Math.round((S.volumeBoost || 1) * 100); f.wake.checked = !!S.wakeLock; f.yield.checked = S.autoScrollYield !== false; f.skipcode.checked = !!S.skipCode;
            f.domains.value = (S.hiddenDomains || []).join('\n');
            f.exclusions.value = ((S.domainExclusions || {})[location.hostname] || []).join('\n');
            f['advanced-chunking'].checked = !!S.showAdvancedChunking; this.applyAdvancedChunking();
            f.autosave.checked = S.autoSaveProgress; f.savesec.value = S.progressSaveSec; f.autoresume.checked = S.autoResume;
            f.scroll.checked = S.autoScroll; f.next.checked = S.autoNext; f.maxnext.value = S.maxAutoNext; f.cross.checked = S.allowCrossOriginNext;
            f.nav.checked = S.skipNav; f.rep.checked = S.skipRepeats; f.fade.checked = S.sleepFade;
            f.cache.value = S.cacheMB; f.repl.value = S.replacements;
            this.validateDict();
            this.fillVoices(null);
            this.fetchVoices();
            this.checkServerHealth();
            this.renderCache();
            this.setSettingsTab('playback');
            this.openModal(this.e.modal, this.e['modal-backdrop']);
        }
        syncMergeFields() { const on = this.f.merge.checked; ['mcur', 'msmall', 'mlimit'].forEach(k => { this.f[k].disabled = !on; }); }
        syncProcFields() { const on = this.f.proc.checked; ['target-lufs', 'noise-db'].forEach(k => { if (this.f[k]) this.f[k].disabled = !on; }); }
        saveSettingsForm() {
            const f = this.f, a = this.app;
            if (this.validateDict().length) { this.setSettingsTab('text'); a.toast('Исправьте ошибки словаря перед сохранением', true); return; }
            const before = JSON.stringify([S.apiUrl, S.voice, S.processing, S.targetLufs, S.noiseLevelDb, S.ttsLang, S.audioFormat, S.maxChars, S.targetChars, S.mergeShort, S.mergeCurChars, S.mergeSmallChars, S.mergeLimitChars, S.paragraphPauseMs]);
            const textBefore = JSON.stringify([S.replacements, S.normLang, S.numbersMode]);
            const previousDock = S.dock;
            const int = (el, lo, hi, def) => { const n = parseInt(el.value, 10); return Number.isFinite(n) ? clamp(n, lo, hi) : def; };
            S.apiUrl = f.api.value.trim().replace(/\/+$/, '') || DEFAULTS.apiUrl;
            S.voice = f.voice.value || 'default';
            S.processing = f.proc.checked;
            const flt = (el, lo, hi, def) => { const n = parseFloat(el.value); return Number.isFinite(n) ? clamp(n, lo, hi) : def; };
            S.targetLufs = flt(f['target-lufs'], -30, -8, DEFAULTS.targetLufs);
            S.noiseLevelDb = flt(f['noise-db'], -60, 0, DEFAULTS.noiseLevelDb);
            S.ttsLang = ['auto', 'en', 'ru'].includes(f['tts-lang'].value) ? f['tts-lang'].value : DEFAULTS.ttsLang;
            S.volume = Number(f.vol.value);
            S.speed = clamp(Math.round(Number(f.speed.value) * 20) / 20, 0.5, 3);
            S.prefetch = int(f.prefetch, 0, 6, DEFAULTS.prefetch);
            S.maxParallel = int(f.par, 1, 4, DEFAULTS.maxParallel);
            S.retryCount = int(f.retry, 0, 6, DEFAULTS.retryCount);
            S.maxChars = int(f.max, 100, 1500, DEFAULTS.maxChars);
            S.targetChars = Math.min(int(f.target, 60, 1200, DEFAULTS.targetChars), S.maxChars);
            S.mergeShort = f.merge.checked;
            S.mergeCurChars = int(f.mcur, 20, 1500, DEFAULTS.mergeCurChars);
            S.mergeSmallChars = int(f.msmall, 10, 1000, DEFAULTS.mergeSmallChars);
            S.mergeLimitChars = Math.min(int(f.mlimit, 60, 1500, DEFAULTS.mergeLimitChars), S.maxChars);
            S.paragraphPauseMs = int(f.gap, 0, 3000, DEFAULTS.paragraphPauseMs);
            S.normLang = f.lang.value; S.numbersMode = f.num.value; S.scopeMode = f.scope.value; S.dock = f.dock.value; S.notify = f.notify.value;
            S.theme = f.theme.value; S.highlightStyle = f.highlight.value; S.resumeRewind = Number(f.rewind.value);
            S.volumeBoost = clamp((Number(f.boost.value) || 100) / 100, 1, 2); S.wakeLock = f.wake.checked; S.autoScrollYield = f.yield.checked; S.skipCode = f.skipcode.checked;
            S.showAdvancedChunking = f['advanced-chunking'].checked;
            S.hiddenDomains = normalizeDomainList(f.domains.value);
            S.domainExclusions = S.domainExclusions || {}; S.domainExclusions[location.hostname] = f.exclusions.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
            S.autoSaveProgress = f.autosave.checked; S.progressSaveSec = int(f.savesec, 1, 60, 5); S.autoResume = f.autoresume.checked;
            S.autoScroll = f.scroll.checked; S.autoNext = f.next.checked; S.maxAutoNext = int(f.maxnext, 1, 500, 50); S.allowCrossOriginNext = f.cross.checked;
            S.skipNav = f.nav.checked; S.skipRepeats = f.rep.checked; S.sleepFade = f.fade.checked;
            S.cacheMB = int(f.cache, 0, 5000, DEFAULTS.cacheMB);
            S.replacements = f.repl.value;
            const after = JSON.stringify([S.apiUrl, S.voice, S.processing, S.targetLufs, S.noiseLevelDb, S.ttsLang, S.audioFormat, S.maxChars, S.targetChars, S.mergeShort, S.mergeCurChars, S.mergeSmallChars, S.mergeLimitChars, S.paragraphPauseMs]);
            const processingChanged = before !== after, textChangedNow = textBefore !== JSON.stringify([S.replacements, S.normLang, S.numbersMode]);
            saveSettings();
            a.audio.defaultPlaybackRate = S.speed; a.audio.playbackRate = S.speed; a.applyVolume();
            if ((processingChanged || textChangedNow) && a.isActive()) a.rechunkFromCurrent();
            a.cache.evictIfNeeded().catch(() => {}).then(() => a.cache.emitStat());
            if (previousDock !== S.dock) S.panelPos = null;
            this.applyPanelPos();
            this.applyTheme();
            this.root.hidden = (S.hiddenDomains || []).includes(location.hostname);
            this.render();
            this.closeSettings();
            a.toast('Настройки сохранены');
        }
        stopVoiceTest() {
            this._testVoiceToken = (this._testVoiceToken || 0) + 1;
            if (this.testRequest) { try { this.testRequest.abort(); } catch (_) {} this.testRequest = null; }
            if (this.testAudio) { try { this.testAudio.pause(); this.testAudio.removeAttribute('src'); this.testAudio.load(); } catch (_) {} this.testAudio = null; }
            if (this._testAudioUrl) { try { URL.revokeObjectURL(this._testAudioUrl); } catch (_) {} this._testAudioUrl = null; }
            const b = this.$('f-test'); if (b) { b.disabled = false; b.innerHTML = ICONS.play + '<span>Проверить голос</span>'; }
        }
        closeSettings() { this.closeModals('settings'); }
        showDictEditor(word, words) {
            const pop = this.e.pop; this.popKind = 'dict'; pop.textContent = '';
            const label = document.createElement('div'); label.className = 'hint'; label.textContent = word ? 'Как произносить «' + word + '»?' : 'Выберите слово из текущего абзаца:';
            const chips = document.createElement('div'); chips.className = 'row2 dict-chips';
            (words || []).forEach(w => { const b = document.createElement('button'); b.textContent = w; b.addEventListener('click', () => this.showDictEditor(w, [])); chips.appendChild(b); });
            const input = document.createElement('input'); input.type = 'text'; input.id = 'dict-pron-input'; input.placeholder = 'Произношение'; input.autocomplete = 'off'; input.className = 'dict-pron-input';
            const actions = document.createElement('div'); actions.className = 'row2';
            const apply = document.createElement('button'); apply.className = 'ok'; apply.textContent = 'Применить';
            const cancel = document.createElement('button'); cancel.textContent = 'Отмена';
            if (!word) { input.disabled = true; apply.disabled = true; }
            else {
                const existing = TextProcessor.compileDictionary(S.replacements).rules.find(rule => rule.cs ? rule.from === word : rule.from.toLocaleLowerCase() === word.toLocaleLowerCase());
                if (existing) input.value = existing.to;
            }
            const commit = () => {
                if (!word) return;
                const pron = input.value.trim(); if (!pron) { input.focus(); return; }
                S.replacements = TextProcessor.upsertRule(S.replacements, word, pron);
                saveSettings(); this.hidePop(); this.app.rechunkFromCurrent(); this.app.toast('Правило сохранено и применено');
            };
            apply.addEventListener('click', commit); cancel.addEventListener('click', () => this.hidePop());
            input.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); commit(); } else if (ev.key === 'Escape') { ev.preventDefault(); this.hidePop(); } });
            actions.append(apply, cancel); pop.append(label); if (!word) pop.append(chips); pop.append(input, actions); pop.hidden = false; if (word) input.focus();
        }
        testVoice() {
            const f = this.f, a = this.app;
            this.stopVoiceTest();
            const testToken = this._testVoiceToken = (this._testVoiceToken || 0) + 1;
            const testBtn = this.$('f-test'); testBtn.disabled = true; testBtn.textContent = '⏳ Проверка…';
            const base = f.api.value.trim().replace(/\/+$/, '');
            const testBody = buildSpeakBody('Проверка голоса. Так будет звучать чтение книги.', {
                voice: f.voice.value,
                processing: f.proc.checked,
                targetLufs: parseFloat(f['target-lufs'].value),
                noiseLevelDb: parseFloat(f['noise-db'].value),
                ttsLang: f['tts-lang'].value,
                detectedLang: 'ru'
            });
            this.testRequest = requestApi({
                method: 'POST', base, path: '/speak', headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(testBody),
                responseType: 'blob', timeout: 90000,
                onload: (r) => {
                    if (testToken !== this._testVoiceToken || this.e.modal.hidden) return;
                    if (r.status === 200 && r.response && r.response.size) {
                        const u = this._testAudioUrl = URL.createObjectURL(r.response);
                        const t = this.testAudio = new Audio(u);
                        const done = () => {
                            if (testToken === this._testVoiceToken && !this.e.modal.hidden) {
                                testBtn.disabled = false; testBtn.innerHTML = ICONS.play + '<span>Проверить голос</span>';
                            }
                            if (this._testAudioUrl === u) this._testAudioUrl = null;
                            try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ }
                        };
                        t.playbackRate = Number(f.speed.value) || 1;
                        t.volume = Number(f.vol.value);
                        t.onended = done;
                        t.onerror = () => { done(); a.toast('Тестовое аудио не воспроизводится', true); };
                        t.play().catch(() => { done(); a.toast('Не удалось воспроизвести тест', true); });
                    } else {
                        testBtn.disabled = false; testBtn.innerHTML = ICONS.play + '<span>Проверить голос</span>';
                        const fb = 'Ошибка API: ' + r.status;
                        extractApiErrorDetail(r.response, fb).then(msg => a.toast(msg === fb ? fb : `${fb} — ${msg}`, true));
                    }
                },
                onerror: () => { if (testToken !== this._testVoiceToken || this.e.modal.hidden) return; testBtn.disabled = false; testBtn.innerHTML = ICONS.play + '<span>Проверить голос</span>'; a.toast('Нет связи с сервером', true); },
                ontimeout: () => { if (testToken !== this._testVoiceToken || this.e.modal.hidden) return; testBtn.disabled = false; testBtn.innerHTML = ICONS.play + '<span>Проверить голос</span>'; a.toast('Таймаут сервера', true); },
                onabort: () => { if (testToken !== this._testVoiceToken) return; testBtn.disabled = false; testBtn.innerHTML = ICONS.play + '<span>Проверить голос</span>'; }
            });
        }

        async openChapters(tab) {
            tab = tab || 'book';
            const a = this.app, list = this.e.chlist;
            ['book', 'page', 'recent'].forEach(k => this.e['ch-' + k].classList.toggle('active', k === tab));
            this.e['ch-clear-book'].hidden = tab !== 'book';
            list.textContent = 'Загрузка…';
            this.openModal(this.e.chmodal, this.e['ch-backdrop']);
            if (tab === 'page') {
                list.textContent = ''; const frag = document.createDocumentFragment(), used = new Set();
                const nodes = document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,blockquote'); let count = 0;
                for (const el of nodes) {
                    if (count >= 250) break; if (!el.getClientRects().length) continue;
                    const label = (el.innerText || '').trim().replace(/\s+/g, ' '); if (!label || used.has(label)) continue; used.add(label); count++;
                    const b = document.createElement('button');
                    const activeSeg = a.chunks[a.pos] && (a.chunks[a.pos].segs || [a.chunks[a.pos].seg]).some(sg => sg.parts.some(pt => el.contains(pt.node) || (pt.node.parentElement && el.contains(pt.node.parentElement))));
                    if (activeSeg) b.classList.add('active');
                    b.classList.add('outline-item');
                    b.textContent = (/^H[1-6]$/.test(el.tagName) ? '▸ ' : '') + (activeSeg ? '▶ ' : '') + label.slice(0, 100);
                    b.addEventListener('click', () => { this.closeModals('chapters'); a.startReading(el); });
                    frag.appendChild(b);
                }
                list.appendChild(frag);
                if (!used.size) list.textContent = 'На странице не найдено заголовков или абзацев.';
                return;
            }
            if (tab === 'recent') {
                let recs = S.recentReads || [];
                try { const v = GM_getValue('recentReads', null); if (v) recs = typeof v === 'string' ? JSON.parse(v) : v; } catch (_) {}
                list.textContent = '';
                if (!recs.length) { list.textContent = 'Недавно прочитанных страниц пока нет.'; return; }
                for (const r of recs) {
                    const row = document.createElement('div'); row.className = 'chrow';
                    const t = document.createElement('div'); t.className = 't';
                    const b = document.createElement('b'); b.textContent = r.title || r.url;
                    const sp = document.createElement('span'); sp.className = 'sub'; sp.textContent = new Date(r.ts).toLocaleString();
                    t.append(b, sp); row.append(t);
                    row.addEventListener('click', () => { a.navigateWithSave(r.url, 'recent'); });
                    list.appendChild(row);
                }
                return;
            }
            let recs = [];
            try { recs = await a.progress.listBook(a.bookId); } catch (e) { list.textContent = 'Хранилище недоступно: ' + e.message; return; }
            list.textContent = '';
            if (!recs.length) { list.textContent = 'Для этой книги прогресс ещё не сохранён.'; return; }
            for (const r of recs) {
                const row = document.createElement('div');
                row.className = 'chrow' + (r.key === a.chapterId ? ' cur' : '');
                const t = document.createElement('div'); t.className = 't';
                const b = document.createElement('b');
                b.textContent = r.chapterTitle || (new URL(r.url, location.href).pathname.split('/').filter(Boolean).pop() || r.url);
                const s = document.createElement('span'); s.className = 'sub';
                s.textContent = (r.completed ? '✔ дочитано' : Math.round((r.percent || 0) * 100) + '%') + ' · ' + new Date(r.ts).toLocaleString();
                t.append(b, s);
                const del = document.createElement('button'); del.className = 'icon'; del.innerHTML = ICONS.close;
                del.title = 'Удалить прогресс этой главы';
                del.addEventListener('click', async (ev) => {
                    ev.stopPropagation();
                    await a.progress.remove(r.key).catch(() => {});
                    if (r.key === a.chapterId) a.refreshResumeInfo();
                    row.remove();
                    if (!list.children.length) list.textContent = 'Для этой книги прогресс ещё не сохранён.';
                });
                row.append(t, del);
                row.addEventListener('click', () => {
                    this.closeModals('chapters');
                    if (r.key === a.chapterId) { a.resumeFrom(r); return; }
                    GM_setValue('resumeNav', JSON.stringify({ key: r.key, ts: Date.now() }));
                    location.href = r.url;
                });
                list.appendChild(row);
            }
        }

        toggleSiteHidden() {
            const host = location.hostname; let arr = Array.isArray(S.hiddenDomains) ? S.hiddenDomains : [];
            arr = arr.includes(host) ? arr.filter(x => x !== host) : [...arr, host]; S.hiddenDomains = arr; saveSettings();
            this.root.hidden = arr.includes(host); this.app.toast(this.root.hidden ? 'Плеер скрыт на этом сайте' : 'Плеер снова показан');
        }
        startIgnorePicker() {
            if (this.ignorePicking) return; if (this.app.selecting) this.app.exitSelecting();
            this.app.toast('Нажмите на элемент, который нужно исключить');
            this.ignorePicking = true; this.root.style.pointerEvents = 'none';
            const previousOutline = { el: null, outline: '', outlineOffset: '' }; let done = false;
            const restore = () => {
                if (done) return; done = true; this.ignorePicking = false; this.root.style.pointerEvents = '';
                if (previousOutline.el) { previousOutline.el.style.outline = previousOutline.outline; previousOutline.el.style.outlineOffset = previousOutline.outlineOffset; }
            };
            const hover = (ev) => {
                const el = ev.target; if (this.host.contains(el) || el === document.body || el === document.documentElement) return;
                if (previousOutline.el) { previousOutline.el.style.outline = previousOutline.outline; previousOutline.el.style.outlineOffset = previousOutline.outlineOffset; }
                previousOutline.el = el; previousOutline.outline = el.style.outline; previousOutline.outlineOffset = el.style.outlineOffset;
                el.style.outline = '2px solid #e0a020'; el.style.outlineOffset = '2px';
            };
            const cancel = (ev) => { if (ev.key === 'Escape') { cleanup(); this.app.toast('Выбор отменён'); } };
            const pick = (ev) => {
                const el = ev.target; if (this.host.contains(el) || el === document.body || el === document.documentElement) return;
                ev.preventDefault(); ev.stopPropagation();
                const selector = ContentExtractor.cssPath(el);
                const map = S.domainExclusions || {};
                map[location.hostname] = [...(map[location.hostname] || []), selector].slice(-30);
                S.domainExclusions = map; saveSettings(); cleanup();
                this.app.toast('Селектор сохранён; перезапустите чтение');
            };
            const offs = [
                this.app.disp.on(document, 'mousemove', hover, true),
                this.app.disp.on(document, 'keydown', cancel, true),
                this.app.disp.on(document, 'click', pick, true),
                restore
            ];
            this.app.disp.add(restore);
            function cleanup() { offs.forEach(fn => { try { fn(); } catch (_) {} }); }
        }
        destroy() {
            this.stopVoiceTest();
            if (this._voicesRequest) { try { this._voicesRequest.abort(); } catch (_) {} this._voicesRequest = null; }
            if (this._healthRequest) { try { this._healthRequest.abort(); } catch (_) {} this._healthRequest = null; }
            try { if (this.host) this.host.remove(); } catch (e) { /* ignore */ }
        }
    }

    /* --- 12-main.js --- */
    /* ====================================================================
     *  СТАРТ (повторная инициализация безопасна)
     * ==================================================================== */
    if (window.__audiocppApp) { try { window.__audiocppApp.destroy(); } catch (e) { /* ignore */ } }
    const app = new App();
    window.__audiocppApp = app;
    app.init().catch((e) => console.error('[AudioCPP] init', e));

})();
