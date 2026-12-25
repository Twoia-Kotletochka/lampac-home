'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'lampac-docker/config/init.conf')));
const host = 'https://lampac.example';
const nativeUrls = [host + '/dlna/js/native-token', host + '/online/js/native-token', host + '/ts/js/native-token'];
const custom = config.LampaWeb.customPlugins.map(p => ({ ...p, url: p.url.replaceAll('{localhost}', host) }));
const retired = [
    'https://old.example/season-fix.js', 'https://old.example/Shikimori.js',
    'https://ipavlin98.github.io/lmp-plugins/anime-skip.js',
    'https://nb557.github.io/plugins/rating.js', 'https://tvigl.github.io/plugins/rutube.js',
    'https://bylampa.github.io/cardify.js', 'https://bylampa.github.io/seas_and_eps.js',
    'https://plugin.rootu.top/tv.js', 'https://cub.red/plugin/iptv',
    'https://lampame.github.io/td/td.js', 'https://lampame.github.io/main/td/td.js',
    host + '/screensaver/plugin.js?v=20261214-1', host + '/screensaver/plugin.js?v=footage-2'
];
const localTorrent = custom.find(p => p.url.includes('/torrent-actions.js'));
assert.ok(localTorrent, 'Keep the working local torrent/video download menu');
assert.ok(!custom.some(p => /lampame\.github\.io\/(?:main\/)?td\/td\.js/.test(p.url)), 'Do not reinstall retired TD');
assert.equal(custom.filter(p => p.url.endsWith('/screensaver/plugin.js?v=aerial-3')).length, 1,
    'Use the Aerial URL rather than an old native HTTP cache key');

function render(name) {
    return fs.readFileSync(path.join(root, 'lampac-docker/plugins', name), 'utf8')
        .replaceAll('{localhost}', host)
        .replaceAll('{jachost}', 'lampac.example')
        .replaceAll('{country}', 'UA')
        .replaceAll('{lampainit-invc}', 'var lampainit_invc = null;')
        .replaceAll('{btn_priority_forced}', 'true')
        .replaceAll('{full_btn_priority_hash}', 'test-priority')
        .replaceAll('{initiale}', JSON.stringify(custom))
        .replaceAll('{plugins}', nativeUrls.concat(custom.map(p => p.url)).map(JSON.stringify).join(','))
        .replaceAll('{pirate_store}', '')
        .replaceAll('{deny}', '');
}

function client(existing, ready = true) {
    const plugins = existing ? retired.map((url, i) => i % 2 ? url : { url, status: 1 })
        .concat([{ url: localTorrent.url, status: 1 }, { url: 'https://user.example/keep.js', status: 0 }]) : [];
    const data = new Map(Object.entries({
        plugins, proxy_tmdb: 'false', shots: 'true', screensaver_type: 'aerial', screensaver_time: '300',
        account_email: 'user@example.invalid', lampac_unic_id: 'stable-uid', ...(existing ? { lampac_initiale: 'true' } : {})
    }));
    let memory = plugins.slice();
    const loads = [], intervals = [], events = {}, nodes = new Map();
    const storage = {
        get(k, fallback) { const v = data.has(k) ? data.get(k) : fallback; try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } },
        set(k, v) { data.set(k, v); }
    };
    const context = {
        appready: ready,
        setInterval(fn) { intervals.push(fn); return intervals.length; }, clearInterval() {}, setTimeout() {},
        document: {
            getElementById(id) { return nodes.get(id); }, createElement() { return {}; },
            head: { appendChild(node) { nodes.set(node.id, node); } }
        },
        localStorage: { getItem(k) { return data.get(k); }, setItem(k, v) { data.set(k, v); } },
        sessionStorage: { getItem() { return true; } }, location: { reload() {} },
        Lampa: {
            Storage: storage,
            Plugins: { get() { return memory; }, add(p) { memory.push(p); }, save() { storage.set('plugins', memory.slice()); }, remove(p) { memory = memory.filter(a => a !== p); } },
            Utils: { uid() { return 'new-uid'; }, putScriptAsync(urls) { loads.push(...urls); }, putScript(urls) { loads.push(...urls); } },
            Settings: { listener: { follow() {} } }, Listener: { follow(name, fn) { events[name] = fn; } }
        }
    };
    context.window = context;
    vm.createContext(context);
    return {
        context, storage, loads, nodes,
        run(name) { vm.runInContext(render(name), context); while (intervals.length) intervals.shift()(); },
        ready() { context.appready = true; events.app?.({ type: 'ready' }); },
        memory() { return memory; }
    };
}

for (const name of ['lampainit.js', 'on.js']) {
    for (const existing of [false, true]) {
        for (const ready of [false, true]) {
            const c = client(existing, ready);
            c.run(name);
            if (!ready) c.ready();
            assert.equal(c.storage.get('proxy_tmdb'), true, name + ': use server TMDB proxy on every start');
            assert.equal(c.storage.get('shots'), false);
            assert.equal(c.context.lampa_settings.shots, false);
            assert.equal(c.context.lampa_settings.torrents_use, true);
            assert.equal(c.storage.get('screensaver_type'), 'aerial', 'Do not alter idle screensaver choice');
            assert.equal(c.storage.get('screensaver_time'), 300, 'Do not alter idle timeout');
            const saved = c.storage.get('plugins').map(p => p.url || p);
            assert.ok(!saved.some(url => retired.includes(url)), 'Remove retired saved plugins');
            assert.ok(!c.memory().some(p => retired.includes(p.url || p)), 'Remove retired in-memory plugins');
            if (existing) {
                assert.ok(saved.includes(localTorrent.url));
                assert.ok(saved.includes('https://user.example/keep.js'), 'Keep unrelated/disabled user plugins');
            }
            assert.equal(c.loads.filter(url => url === host + '/uatv.js').length, 1);
            assert.equal(c.storage.get('account_email'), 'user@example.invalid');
            assert.equal(c.storage.get('lampac_unic_id'), 'stable-uid');
            c.context.Lampa.Utils.putScriptAsync(['https://cub.red/plugin/shots', host + '/keep.js']);
            assert.ok(!c.loads.includes('https://cub.red/plugin/shots'));
            assert.ok(c.loads.includes(host + '/keep.js'));
            if (name === 'on.js') for (const url of nativeUrls) assert.ok(c.loads.includes(url), 'Preserve native signed plugin route');
            c.run(name === 'on.js' ? 'lampainit.js' : 'on.js');
            assert.equal(c.loads.filter(url => url === host + '/uatv.js').length, 1, 'Shared bootstrap loads IPTV only once');
            assert.equal(c.nodes.size, 1, 'Install shots CSS once');
        }
    }
}
console.log('PASS bootstrap: fresh/saved web and native profiles, delayed readiness, retired plugins, proxy, previews, IPTV idempotency and native routes');
