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
