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
