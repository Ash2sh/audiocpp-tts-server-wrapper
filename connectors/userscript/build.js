#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC_DIR = path.join(ROOT, 'src');
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_FILE = path.join(DIST_DIR, 'audiocpp-reader.user.js');

const MODULE_ORDER = [
    '01-utils.js',
    '02-settings.js',
    '03-text-processor.js',
    '04-content-extractor.js',
    '05-storage.js',
    '06-audio-queue.js',
    '07-page-helpers.js',
    '08-test-exports.js',
    '09-icons.js',
    '10-app.js',
    '11-ui.js',
    '12-main.js'
];

function indent4(code) {
    return code
        .replace(/\r\n/g, '\n')
        .trimEnd()
        .split('\n')
        .map(line => (line.length ? '    ' + line : ''))
        .join('\n');
}

function build() {
    const meta = fs.readFileSync(path.join(SRC_DIR, '00-meta.js'), 'utf8').replace(/\r\n/g, '\n').trim();
    const chunks = [
        meta,
        '',
        '(function () {',
        "    'use strict';",
        '    /* global globalThis, Highlight */',
        ''
    ];

    for (const file of MODULE_ORDER) {
        const fullPath = path.join(SRC_DIR, file);
        if (!fs.existsSync(fullPath)) {
            throw new Error('Отсутствует модуль: ' + file);
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        chunks.push(`    /* --- ${file} --- */`);
        chunks.push(indent4(content));
        chunks.push('');
    }

    chunks.push('})();');
    chunks.push('');

    fs.mkdirSync(DIST_DIR, { recursive: true });
    fs.writeFileSync(OUT_FILE, chunks.join('\n'), 'utf8');
    console.log(`[build] Собрано: ${path.relative(ROOT, OUT_FILE)} (${MODULE_ORDER.length} модулей)`);
}

build();

if (process.argv.includes('--watch')) {
    console.log('[build] Ожидание изменений в src/ ...');
    let timer = null;
    fs.watch(SRC_DIR, () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            try { build(); } catch (err) { console.error('[build] Ошибка:', err.message); }
        }, 100);
    });
}
