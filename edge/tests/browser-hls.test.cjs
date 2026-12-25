'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'lampac-docker/browser-playback/browser-hls.js'), 'utf8');
const modernVersion = '1.7.5';
const expectedIntegrity = 'sha384-OYXwUsBNRex9vwWB4Qxhv5BJQXmysScivKT6Q/AC3xiCOcczxtUcVMrTZ4DbM7M2';

function constructor(version, supported = true) {
    function Hls() { this.version = version; }
    Hls.version = version;
    Hls.isSupported = () => supported;
    return Hls;
}

function client(options = {}) {
    const listeners = new Map(), scripts = [], timers = new Map(), calls = [], starts = [];
    let nextTimer = 0, now = 0, loading = false, cancelLoading;
    const stock = constructor('1.4.7');
    const modern = constructor(modernVersion);
    const context = {
        URL,
        location: { protocol: options.protocol || 'https:', href: options.page || 'https://app.example/?card=123' },
        navigator: { userAgent: options.ua || 'Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0' },
        setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, at: now + delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        document: {
            currentScript: options.noCurrentScript ? null : { src: options.script || 'https://server.example/browser-playback/browser-hls.js?v=1' },
            getElementsByTagName() { return options.savedScripts || []; },
            createElement(tag) { assert.equal(tag, 'script'); if (options.createError) throw new Error('script creation denied'); return {}; },
            head: { appendChild(script) { scripts.push(script); } }
        },
        Lampa: {
            Platform: { tv() { return !!options.tv; } },
            Loading: { start(fn) { loading = true; cancelLoading = fn; }, stop() { loading = false; } },
            PlayerVideo: {
                url(...args) { calls.push({ self: this, args, ctor: context.Hls }); return 47; }
            },
            Player: {
                listener: { follow(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); } },
                play(data) {
                    let aborted = false;
                    for (const fn of listeners.get('create') || []) fn({ data, abort() { aborted = true; } });
                    if (!aborted) {
                        starts.push(data);
                        context.Lampa.PlayerVideo.url(data.url);
                    }
                    return !aborted;
                }
            }
        }
    };
    if (!options.noStock) context.Hls = options.preloadedModern ? modern : stock;
    if (options.noLoading) delete context.Lampa.Loading;
    context.window = context;
    vm.createContext(context);
    const originalUrl = context.Lampa.PlayerVideo.url;
    vm.runInContext(source, context);
    return {
        context, stock, modern, scripts, timers, calls, starts, originalUrl,
        get loading() { return loading; },
        status() { return context.lampacBrowserHls?.status(); },
        play(data) { return context.Lampa.Player.play(data); },
        load(candidate = modern) { context.Hls = candidate; scripts[0].onload(); },
        fail() { scripts[0].onerror(); },
        cancel() { cancelLoading?.(); },
        destroy() { for (const fn of listeners.get('destroy') || []) fn({}); },
        rerun() { vm.runInContext(source, context); },
        advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } }
    };
}

const hls = id => ({ url: 'https://media.example/' + id + '.m3u8?signature=unchanged', id });
const cases = [];
function test(name, fn) { cases.push([name, fn]); }

test('verified full UMD artifact matches SRI', () => {
    const bytes = fs.readFileSync(path.join(root, 'lampac-docker/browser-playback/vendor/hls-1.7.5.min.js'));
    assert.equal('sha384-' + crypto.createHash('sha384').update(bytes).digest('base64'), expectedIntegrity);
});
test('preloaded stock, latest queue, constructor before original URL and active instance isolation', () => {
    const c = client();
    const oldInstance = new c.stock();
    const first = hls(1), latest = hls(2);
    assert.equal(c.play(first), false);
    assert.equal(c.play(latest), false);
    assert.equal(c.starts.length, 0);
    assert.equal(c.loading, true);
    c.load();
    assert.equal(c.status().state, 'ready');
    assert.deepEqual(c.starts, [latest]);
    assert.equal(c.loading, false);
    assert.equal(c.calls[0].ctor, c.modern);
    assert.equal(oldInstance.version, '1.4.7', 'Do not replace or destroy an active old instance');
    const receiver = {};
    assert.equal(c.context.Lampa.PlayerVideo.url.call(receiver, latest.url, true), 47);
    assert.equal(c.calls[1].self, receiver);
    assert.deepEqual(c.calls[1].args, [latest.url, true], 'Preserve signed URL, optional arguments and return value');
});
test('late stock loader cannot override modern constructor at playback', () => {
    const c = client({ noStock: true });
    c.context.Hls = constructor('1.4.7-late');
    c.load();
    c.context.Hls = constructor('1.4.7-later');
    c.play(hls(1));
    assert.equal(c.calls[0].ctor, c.modern);
});
test('preloaded modern library remains usable', () => {
    const c = client({ preloadedModern: true });
    c.play(hls(1)); c.load();
    assert.equal(c.calls[0].ctor, c.modern);
});
for (const action of ['cancel', 'destroy']) {
    test(action + ' prevents late playback on success and timeout', () => {
        for (const complete of ['load', 'timeout']) {
            const c = client();
            c.play(hls(1)); c[action]();
            assert.equal(c.status().queued, false);
            assert.equal(c.loading, false);
            if (complete === 'load') c.load(); else c.advance(8000);
            assert.equal(c.starts.length, 0);
        }
    });
}
test('load error falls back to stock and drains latest queue once', () => {
    const c = client();
    const latest = hls(2);
    c.play(hls(1)); c.play(latest); c.fail();
    assert.equal(c.status().state, 'fallback');
    assert.deepEqual(c.starts, [latest]);
    assert.equal(c.calls[0].ctor, c.stock);
    c.fail(); c.advance(8000);
    assert.equal(c.starts.length, 1);
});
test('timeout falls back exactly at eight seconds', () => {
    const c = client(); c.play(hls(1));
    c.advance(7999); assert.equal(c.starts.length, 0);
    c.advance(1); assert.equal(c.starts.length, 1);
    assert.equal(c.status().state, 'fallback');
    assert.equal(c.calls[0].ctor, c.stock);
});
test('unsupported or wrong-version bundle falls back', () => {
    for (const candidate of [constructor('1.7.5', false), constructor('1.7.4')]) {
        const c = client(); c.play(hls(1)); c.load(candidate);
        assert.equal(c.status().state, 'fallback');
        assert.equal(c.calls[0].ctor, c.stock);
    }
});
test('script construction error is a safe synchronous fallback', () => {
    const c = client({ createError: true });
    assert.equal(c.status().state, 'fallback');
    c.play(hls(1)); assert.equal(c.calls[0].ctor, c.stock);
});
test('no Loading component still allows queued playback', () => {
    const c = client({ noLoading: true });
    c.play(hls(1)); c.load(); assert.equal(c.starts.length, 1);
});
test('idempotent script load, wrapper and listeners', () => {
    const c = client();
    const wrapped = c.context.Lampa.PlayerVideo.url;
    c.rerun(); assert.equal(c.scripts.length, 1);
    assert.equal(c.context.Lampa.PlayerVideo.url, wrapped);
    c.play(hls(1)); c.load(); assert.equal(c.starts.length, 1);
});
test('vendor URL uses server script origin and verified SRI', () => {
    for (const options of [
        { script: 'https://server.example:9443/prefix/browser-playback/browser-hls.js?x=1' },
        { noCurrentScript: true, savedScripts: [{ src: 'https://server.example:9443/prefix/browser-playback/browser-hls.js?v=1' }] }
    ]) {
        const c = client(options);
        assert.equal(c.scripts[0].src, 'https://server.example:9443/prefix/browser-playback/vendor/hls-1.7.5.min.js');
        assert.equal(c.scripts[0].integrity, expectedIntegrity);
    }
    const c = client({ noCurrentScript: true });
    assert.equal(c.scripts[0].src, 'https://app.example/browser-playback/vendor/hls-1.7.5.min.js');
});
test('cross-origin server script uses CORS mode required by SRI', () => {
    const c = client({ page: 'https://app.example/', script: 'https://server.example/browser-playback/browser-hls.js' });
    assert.equal(c.scripts[0].crossOrigin, 'anonymous', 'SRI on another origin requires crossorigin plus server CORS headers');
});
test('TV, native file, Safari and old Chrome are completely untouched', () => {
    const excluded = [
        { tv: true }, { protocol: 'file:' }, { protocol: 'chrome-extension:' },
        { ua: 'Mozilla/5.0 Chrome/119.0.0.0 Safari/537.36' },
        { ua: 'Mozilla/5.0 Version/18.0 Safari/605.1.15' },
        ...['Android TV', 'Tizen', 'Web0S', 'Smart-TV', 'HbbTV', 'VIDAA', 'Viera', 'Bravia', 'AppleTV', 'AFTMM', 'lampa_client', 'GoogleTV'].map(name => ({ ua: name + ' Chrome/159.0.0.0' }))
    ];
    for (const options of excluded) {
        const c = client(options);
        assert.equal(c.status(), undefined, JSON.stringify(options));
        assert.equal(c.scripts.length, 0);
        assert.equal(c.context.Lampa.PlayerVideo.url, c.originalUrl);
        assert.equal(c.play(hls(1)), true);
        assert.equal(c.calls[0].ctor, c.stock);
    }
});
test('non-HLS playback is not queued or delayed', () => {
    const c = client();
    const data = { url: 'https://media.example/movie.mp4' };
    assert.equal(c.play(data), true);
    assert.equal(c.loading, false);
    assert.deepEqual(c.starts, [data]);
    assert.equal(c.status().queued, false);
});
test('new non-HLS selection supersedes a pending HLS selection', () => {
    const c = client();
    const newer = { url: 'https://media.example/newer.mp4' };
    c.play(hls(1)); c.play(newer);
    c.load();
    assert.deepEqual(c.starts, [newer], 'Do not hijack the newer active playback');
    assert.equal(c.loading, false, 'Release the cancelled HLS loading overlay');
});
test('late vendor response after fallback cannot change the chosen stock constructor', () => {
    const c = client();
    c.play(hls(1)); c.advance(8000);
    c.load();
    c.play(hls(2));
    assert.equal(c.calls[1].ctor, c.stock, 'Keep the committed fallback even when its script executes late');
    assert.equal(c.starts.length, 2, 'No late replay of the previously drained queue');
});
test('fallback before stock exists does not leave a late modern global behind', () => {
    const c = client({ noStock: true });
    c.advance(8000); c.load();
    assert.equal(c.context.Hls, undefined);
    const lateStock = constructor('1.4.7-late');
    c.context.Hls = lateStock;
    c.play(hls(1));
    assert.equal(c.calls[0].ctor, lateStock, 'Allow the stock lazy loader to initialise normally');
});
test('normal player destroy leaves an unrelated loading overlay untouched', () => {
    const c = client();
    c.load(); c.context.Lampa.Loading.start(() => {});
    c.destroy();
    assert.equal(c.loading, true);
});

let failed = 0;
for (const [name, fn] of cases) {
    try { fn(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.message); }
}
console.log(`Browser HLS: ${cases.length - failed}/${cases.length} checks passed`);
process.exitCode = failed ? 1 : 0;
