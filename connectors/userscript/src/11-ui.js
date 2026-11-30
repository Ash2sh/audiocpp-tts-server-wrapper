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
