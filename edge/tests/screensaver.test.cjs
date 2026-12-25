'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../../lampac-docker/screensaver/plugin.js'), 'utf8');
let checks = 0;
for (const cachedVersion of [0, 1, 2]) for (const [selected, fixed, custom, expected] of [
    ['', false, '', ''], ['lampac_local', false, '', 'aerial'],
    ['cub', true, '', 'aerial'], ['cub', false, '', 'cub'],
    ['cub', true, 'https://example.test/custom.mp4', 'cub'],
    ['aerial', true, '', 'aerial'], ['nature', true, '', 'nature'], ['chrome', true, '', 'chrome'],
    ['lampac_footage', true, '', 'aerial'], ['lampac_offline', true, '', 'lampac_offline']
]) {
    const storage = { screensaver_type: selected, screensaver_fixed: fixed, cub_screensaver: custom,
        screensaver: false, screensaver_time: 17, player: 'android', history: [123] };
    const before = JSON.stringify(storage);
    const writes = [];
    const manager = { class_list: { aerial: function () {}, cub: function () {} } };
    const context = {
        document: { currentScript: { src: 'https://server.example/screensaver/plugin.js?v=2' },
            createElement: () => ({}), head: { appendChild() {} } },
        Lampa: { Screensaver: manager, Storage: { get: (key, fallback) => key in storage ? storage[key] : fallback,
            set: (key, value) => { writes.push(key); storage[key] = value; } },
            Params: { select: (key, choices, defaultValue) => { assert.equal(key, 'screensaver_type'); assert.equal(defaultValue, 'aerial'); } } }
    };
    context.window = context;
    if (cachedVersion) context.lampacScreensaver = { version: cachedVersion };
    vm.runInNewContext(source, context);
    assert.equal(context.lampacScreensaver.version, 3, 'Cached v1/v2 must not block installing v3');
    assert.equal(storage.screensaver_type, expected);
    assert.deepEqual(writes, expected === selected ? [] : ['screensaver_type']);
    const restored = { ...storage, screensaver_type: selected };
    assert.equal(JSON.stringify(restored), before, 'Never change user timers, enabled flag, custom URL, history or playback settings');
    assert.equal(manager.class_list.lampac_local, manager.class_list.lampac_footage, 'Old explicit local calls resolve to actual footage');
    assert.equal(manager.class_list.lampac_offline, manager.class_list.lampac_footage, 'New explicit offline choice remains available');
    assert.ok(context.lampacScreensaver.localUrls.every(url => url.startsWith('https://server.example/screensaver/')));
    assert.equal(context.lampacScreensaver.localUrls.length, 3);
    assert.ok(!source.includes('linear-gradient(') && !source.includes("root + 'idle-v1.mp4'"));
    vm.runInNewContext(source, context);
    assert.deepEqual(writes, expected === selected ? [] : ['screensaver_type'], 'Repeat loads do not remigrate');
    checks++;
}
console.log('PASS: screensaver targeted profile migration/default, explicit choices, timers/enabled/history preservation, file-safe server URLs and no gradient; ' + checks + ' profiles');
