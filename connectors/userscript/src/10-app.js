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
