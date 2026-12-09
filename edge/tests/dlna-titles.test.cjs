'use strict';
const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
const code = fs.readFileSync(require('node:path').join(__dirname, '../../lampac-docker/plugins/dlna-library.js'), 'utf8');
const context = {};
vm.runInNewContext(code.slice(code.indexOf('      function titleLabels('), code.indexOf('      function abortTitles(')) +
    code.slice(code.indexOf('      function safeTitle('), code.indexOf('      function savePlaylist(')), context);
const file = { name: 'original.s05e16.mkv', path: 'Show/original.s05e16.mkv', s: 5, e: 16 };
for (const title of ['Season 5, Episode 16 : Example Episode', 'Сезон 5, Серия 16: Example Episode', 'Сезон 5, Серія 16 — Example Episode', 'S05E16 - Example Episode']) {
    const labels = context.titleLabels(file, { title });
    assert.equal(labels.card, '16. Example Episode');
    assert.equal(labels.player, 'Сезон 5, серия 16 — Example Episode');
}
assert.equal(context.titleLabels(file, { title: 'Русское название' }).player, 'Сезон 5, серия 16 — Русское название');
assert.equal(context.titleLabels(file, { title: '' }), null);
assert.equal(context.titleLabels({ name: 'movie.mkv' }, { title: 'Название фильма' }).player, 'Название фильма');
assert.equal(file.name, 'original.s05e16.mkv');
assert.equal(file.path, 'Show/original.s05e16.mkv');
assert.equal(context.safeTitle('<img src=x onerror="alert(1)"> & title'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; title');
console.log('PASS: episode labels, RU/UK/EN prefixes, HTML-safe player titles, original names/paths retained');
