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
