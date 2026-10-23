'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../static/ts.js'), 'utf8');

function client(userAgent, platform = '', maxTouchPoints = 0, address = 'https://lampa.example/', initial = {}) {
    const calls = { downloads: [], requests: [], revoked: [], notices: [], plays: [], events: {}, history: [] };
    const storage = { ...initial };
    class ClientURL extends URL {}
    ClientURL.createObjectURL = () => 'blob:https://lampa.example/torrent';
    ClientURL.revokeObjectURL = url => calls.revoked.push(url);
    const context = {
        URL: ClientURL, location: new URL(address),
        fetch(url, options) {
            calls.requests.push({ url, options });
            return Promise.resolve({ ok: calls.fetchOk !== false, headers: { get() { return 'application/x-bittorrent'; } }, blob() { return Promise.resolve({}); } });
        },
        navigator: { userAgent, platform, maxTouchPoints },
        document: {
            createElement() { return { style: {}, click() { calls.downloads.push({ url: this.href, name: this.download }); } }; },
            body: { appendChild() {} }
        },
        setTimeout(fn, ms) { if (!ms) fn(); },
        Lampa: {
            Storage: { get(key, fallback) { return key in storage ? storage[key] : fallback; }, set(key, value) { storage[key] = value; }, field(key) { return storage[key]; } },
            Utils: { uid() { return 'testuid'; } },
            SettingsApi: { addParam() {} },
            Controller: { enabled() { return { name: 'modal' }; }, toggle() {} },
            Noty: { show(text) { calls.notices.push(text); } },
            Favorite: { add(...args) { calls.history.push(args); } },
            Listener: { follow(event, fn) { calls.events[event] = fn; } },
            Select: { show(menu) { calls.menu = menu; } },
            Player: {
                listener: { follow(event, fn) { calls.events['player:' + event] = fn; } },
                runas(value) { calls.player = value; },
                play(data) {
                    let aborted = false;
                    calls.events['player:create']({ data, abort() { aborted = true; } });
                    if (!aborted) calls.plays.push(data);
                },
                playlist(value) { calls.playlist = value; }, callback() {}
            }
        }
    };
    context.window = context;
    vm.runInNewContext(source, context);
    return { calls, storage, context, api: context.lampacTorrentActions };
}

const hash = '0123456789abcdef0123456789abcdef01234567';
const data = { url: '/ts/stream/video.mkv?link=' + hash + '&index=2&preload', path: 'folder/Фильм 2026.mkv', title: 'Фильм\n2026', playlist: [] };

async function main() {
for (const [agent, platform, touches] of [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32', 0],
    ['Mozilla/5.0 (Linux; Android 15)', 'Linux armv8l', 5],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 'MacIntel', 5]
]) {
    const c = client(agent, platform, touches);
    let selected;
    const item = { off(name) { assert.equal(name, 'hover:enter'); return this; }, on(name, fn) { selected = fn; return this; } };
    c.calls.events.torrent_file({ type: 'render', element: data, item, params: { movie: { id: 42 } } });
    selected();
    assert.equal(c.calls.menu.items.length, 4);
    assert.equal(c.calls.plays.length, 0);
    c.calls.menu.onSelect({ action: 'playlist' });
    const playlist = new URL(c.calls.downloads[0].url, 'https://lampa.example');
    assert.equal(playlist.pathname, '/openin');
    assert.equal(playlist.searchParams.get('title'), 'Фильм 2026');
    const stream = new URL(playlist.searchParams.get('u'));
    assert.equal(stream.searchParams.has('preload'), false);
    assert.equal(stream.searchParams.has('play'), true);
    assert.equal(c.calls.downloads[0].name, 'lampa.m3u');
    if (platform === 'iPhone' || platform === 'MacIntel') assert.match(c.calls.notices.at(-1), /«Файлы»/);
    c.calls.menu.onSelect({ action: 'download' });
    const download = new URL(c.calls.downloads[1].url, 'https://lampa.example');
    assert.equal(decodeURIComponent(download.pathname), '/film-download/Фильм 2026.mkv');
    assert.equal(download.searchParams.get('hash'), hash);
    assert.equal(download.searchParams.get('index'), '2');
    c.calls.menu.onSelect({ action: 'torrent' });
    await new Promise(setImmediate);
    const torrent = new URL(c.calls.requests[0].url, 'https://lampa.example');
    assert.equal(decodeURIComponent(torrent.pathname), '/torrent-download/Фильм 2026.torrent');
    assert.equal(torrent.searchParams.get('hash'), hash);
    assert.equal(torrent.searchParams.has('index'), false);
    assert.equal(c.calls.requests[0].options.credentials, 'same-origin');
    assert.equal(c.calls.downloads[2].name, 'Фильм 2026.torrent');
    assert.equal(c.calls.downloads[2].url, 'blob:https://lampa.example/torrent');
    c.calls.menu.onSelect({ action: 'browser' });
    assert.equal(c.calls.plays.length, 1);
    assert.equal(c.calls.player, 'lampa');
    assert.equal(new URL(c.calls.plays[0].url).searchParams.has('preload'), false);
    c.storage.open_in_external = false;
    selected();
    assert.equal(c.calls.plays.length, 2);
}

const c = client('Android');
for (const url of [
    'https://other.example/ts/stream/video?link=' + hash + '&index=1',
    '/ts/settings?link=' + hash + '&index=1',
    '/ts/stream/video?link=https://other.example/torrent&index=1',
    '/ts/stream/video?link=' + hash + '&index=0',
    '/ts/stream/video?link=invalid&index=1'
]) {
    assert.equal(c.api.stream({ url }), null);
    c.api.torrent({ url });
}
assert.equal(c.calls.requests.length, 0);
const sanitized = c.api.stream({ ...data, path: 'dir\\video\r\n.mkv' });
assert.equal(sanitized.filename, 'video.mkv');
c.calls.events['player:create']({ data, abort() { c.calls.aborted = true; } });
assert.equal(c.calls.aborted, true);
assert.equal(c.calls.menu.items.length, 4);
c.calls.fetchOk = false;
c.api.torrent(data);
await new Promise(setImmediate);
assert.equal(c.calls.downloads.length, 0);
assert.match(c.calls.notices.at(-1), /Не удалось получить/);
const local = client('Android', '', 5, 'http://192.168.0.92:9118/');
assert.equal(local.storage.torrserver_url, '192.168.0.92:9118/ts');
assert.equal(local.api.stream(data).url.startsWith('http://192.168.0.92:9118/ts/stream/'), true);
local.api.torrent(data);
await new Promise(setImmediate);
assert.match(local.calls.requests[0].url, /^\/torrent-download\//);
assert.equal(local.calls.downloads[0].name, 'Фильм 2026.torrent');
const nativeSettings = { torrserver_url: '192.168.0.92:9118/ts', torrserver_auth: true, torrserver_login: 'native', torrserver_password: 'native' };
const native = client('Android', '', 5, 'file:///android_asset/index.html', nativeSettings);
for (const [key, value] of Object.entries(nativeSettings)) assert.equal(native.storage[key], value);
assert.equal(native.api.stream({ url: 'http://192.168.0.92:9118/ts/stream/video?link=' + hash + '&index=2' }), null);
console.log('PASS: Windows, Android, iPhone, iPad; playlists, video and torrent downloads, playback, disabled menu, URL validation and export errors; HTTP LAN and native authentication preserved');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
