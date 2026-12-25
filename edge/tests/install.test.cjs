'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const installer = read('install.sh');
const placeholder = read('lampac-docker/plugins/uatv.example.js');

for (const file of ['install.sh', 'edge/setup.sh', 'lampac-docker/refresh_uatv.sh']) {
    const result = cp.spawnSync('bash', ['-n', path.join(root, file)], { encoding: 'utf8' });
    assert.equal(result.status, 0, file + ': ' + result.stderr);
}
for (const file of ['README.md', 'BACKUP.md']) {
    for (const block of read(file).matchAll(/~~~bash\n([\s\S]*?)\n~~~/g)) {
        const result = cp.spawnSync('bash', ['-n'], { input: block[1], encoding: 'utf8' });
        assert.equal(result.status, 0, file + ' shell example: ' + result.stderr);
    }
}
assert.match(installer, /if \[ ! -s lampac-docker\/plugins\/uatv\.js \]; then\s+cp lampac-docker\/plugins\/uatv\.example\.js lampac-docker\/plugins\/uatv\.js\s+fi/);
assert.ok(installer.indexOf('cp lampac-docker/plugins/uatv.example.js') < installer.indexOf('docker compose up -d'));
assert.match(installer, /if bash lampac-docker\/refresh_uatv\.sh; then/);
assert.match(installer, /command -v curl.*command -v python3/);
assert.match(read('.gitignore'), /^lampac-docker\/plugins\/uatv\.js$/m);
assert.ok(!/https?:\/\//.test(placeholder), 'No stream URLs or provider tokens in the fallback');

const nodes = new Map(), notices = [], subscriptions = {};
function jquery(query) {
    if (query === '.menu .menu__list') return { length: 1, eq() { return this; }, append(item) { nodes.set(item.action, item); } };
    const existing = query.match(/^\.menu \.menu__list \[data-action="([^"]+)"\]$/);
    if (existing) return { length: nodes.has(existing[1]) ? 1 : 0 };
    const created = query.match(/data-action="([^"]+)"/);
    assert.ok(created);
    const item = { action: created[1], find() { return { text(value) { item.title = value; } }; }, on(name, fn) { assert.equal(name, 'hover:enter'); item.enter = fn; } };
    return item;
}
const context = {
    appready: false, $: jquery,
    Lampa: { Listener: { follow(name, fn) { subscriptions[name] = fn; } }, Noty: { show(message) { notices.push(message); } } },
    setInterval() { throw new Error('Ready menu must not schedule polling'); }, clearInterval() {}
};
context.window = context;
vm.runInNewContext(placeholder, context);
assert.equal(nodes.size, 0);
subscriptions.app({ type: 'ready' });
assert.equal(nodes.size, 2);
assert.deepEqual([...nodes.values()].map(n => n.title), ['Україна ТВ', 'Україна ТВ+']);
nodes.get('uatv0').enter();
assert.match(notices[0], /refresh_uatv\.sh/);
subscriptions.app({ type: 'ready' });
assert.equal(nodes.size, 2, 'Repeated app readiness does not duplicate menus');
console.log('PASS install: shell syntax, recovery examples, private generated IPTV, preserved existing list and usable fallback menu');
