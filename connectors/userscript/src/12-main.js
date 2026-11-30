/* ====================================================================
 *  СТАРТ (повторная инициализация безопасна)
 * ==================================================================== */
if (window.__audiocppApp) { try { window.__audiocppApp.destroy(); } catch (e) { /* ignore */ } }
const app = new App();
window.__audiocppApp = app;
app.init().catch((e) => console.error('[AudioCPP] init', e));
