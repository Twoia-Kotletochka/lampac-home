'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = ['online-report.js', 'online-recovery.js'].map(file =>
    fs.readFileSync(path.resolve(__dirname, '../../lampac-docker/browser-playback', file), 'utf8')).join('\n');

function client(options = {}) {
    let media, data = { isonline: true, timeline: { time: 0 } }, now = 0, nextTimer = 0;
    let message = '', hidden = false;
    const calls = [], reports = [], timers = new Map(), listeners = {};
    function createMedia() {
        const handlers = new Map();
        return {
            currentTime: 0, duration: 1000, readyState: 0, paused: false, seeking: false, attached: true,
            addEventListener(name, fn) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(fn); },
            removeEventListener(name, fn) { handlers.get(name)?.delete(fn); },
            fire(name) { for (const fn of handlers.get(name) || []) fn(); },
            handlerCount() { return [...handlers.values()].reduce((n, set) => n + set.size, 0); }
        };
    }
    const field = {
        text(value) { if (arguments.length) { message = value; return this; } return message; },
        addClass() { hidden = true; return this; }
    };
    const player = {
        url(...args) { calls.push(args); if (media) media.attached = false; media = createMedia(); return 42; },
        destroy() { if (media) media.attached = false; media = null; return 24; },
        video() { return media; },
        listener: { follow(name, fn) { (listeners[name] ||= []).push(fn); } }
    };
    const context = {
        URL,
        Blob: class { constructor(parts, options) { this.parts = parts; this.type = options.type; } toString() { return this.parts.join(''); } },
        location: { protocol: options.protocol || 'http:', href: 'http://server.example/?card=123456' },
        navigator: { userAgent: options.userAgent || 'Mozilla/5.0 Chrome/149.0.0.0 Safari/537.36 Edg/149.0.0.0',
            sendBeacon(url, body) { reports.push({ url, body: JSON.parse(body) }); return true; } },
        document: { currentScript: { src: 'http://server.example/browser-playback/online-report.js?v=1' },
            documentElement: { contains(item) { return !!item?.attached; } } },
        setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, at: now + delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        Lampa: {
            Platform: { tv() { return !!options.tv; } },
            Player: { playdata() { return data; } },
            Activity: { active() { return { movie: { id: '123456' } }; } },
            Storage: { cache() { return { '123456': 'kodik' }; }, get(key, fallback) { return fallback; } },
            PlayerVideo: player,
            PlayerInfo: { render() { return { find() { return field; } }; } }
        }
    };
    context.window = context;
    vm.runInNewContext(source, context);
    return {
        player, calls, reports, context, timers,
        get media() { return media; }, get hidden() { return hidden; }, get message() { return message; },
        setData(value) { data = value; },
        fail(detail = 'fragLoadError', fatal = true) {
            message = 'details [' + detail + '] fatal [' + fatal + ']'; hidden = false;
            for (const listener of listeners.error || []) listener({ error: message, fatal });
        },
        advance(ms) { now += ms; for (const [id, item] of [...timers]) if (item.at <= now) { timers.delete(id); item.fn(); } }
    };
}

const url = 'http://server.example/proxy/signed.m3u8?signature=unchanged';
{
    const c = client();
    assert.equal(c.player.url(url, true), 42);
    assert.deepEqual(c.calls[0], [url, true]);
    const old = c.media;
    old.currentTime = 73.5;
    c.fail();
    c.advance(999); assert.equal(c.calls.length, 1);
    c.advance(1); assert.equal(c.calls.length, 2);
    assert.equal(c.calls[1][0], url, 'Do not alter signed query or selected quality');
    assert.notEqual(c.media, old);
    assert.equal(old.handlerCount(), 0, 'Detach listeners on replaced media');
    assert.equal(c.message, 'details [fragLoadError] fatal [true]', 'Do not hide before real progress');
    c.media.readyState = 1; c.media.fire('loadedmetadata');
    assert.equal(c.media.currentTime, 73.5);
    c.media.readyState = 4; c.media.currentTime = 74; c.media.fire('timeupdate');
    assert.equal(c.message, ''); assert.equal(c.hidden, true);
    c.fail(); c.advance(10000);
    assert.equal(c.calls.length, 2, 'Only one automatic recovery per open');
    assert.match(c.message, /fatal \[true\]/);
}
for (const detail of ['fragLoadTimeOut', 'manifestLoadError', 'manifestLoadTimeOut', 'levelLoadError', 'levelLoadTimeOut', 'keyLoadError', 'keyLoadTimeOut']) {
    const c = client(); c.player.url(url); c.fail(detail); c.advance(1000);
    assert.equal(c.calls.length, 2, detail);
}
{
    const c = client(); c.player.url(url); c.fail();
    const old = c.media;
    assert.equal(c.player.destroy(), 24);
    c.advance(10000); assert.equal(c.calls.length, 1); assert.equal(old.handlerCount(), 0);
}
{
    const c = client(); c.player.url(url); c.fail();
    c.setData({ isonline: true, timeline: { time: 0 } });
    c.player.url('http://server.example/next.m3u8'); c.advance(10000);
    assert.equal(c.calls.length, 2, 'Old error must not reopen previous episode');
    c.fail(); c.advance(1000); assert.equal(c.calls.length, 3, 'New manual open has its own budget');
}
{
    const c = client(); c.player.url(url); c.fail(); c.media.attached = false; c.advance(2000);
    assert.equal(c.calls.length, 1, 'No late playback after close/detach');
}
for (const detail of ['fragLoadError', 'bufferStalledError', 'bufferNudgeOnStall', 'bufferSeekOverHole', 'bufferAppendError']) {
    const c = client(); c.player.url(url); c.media.currentTime = 5; c.fail(detail, false); c.advance(2000);
    assert.equal(c.calls.length, 1, 'No reload on nonfatal ' + detail);
    c.media.readyState = 4; c.media.currentTime = 6; c.media.fire('timeupdate');
    if (/bufferStalled|bufferNudge|bufferSeek/.test(detail)) assert.equal(c.message, '');
    else assert.notEqual(c.message, '');
}
for (const options of [{ protocol: 'file:' }, { tv: true }, { userAgent: 'Version/18.6 Safari/605.1.15' }]) {
    const c = client(options); c.player.url(url); c.fail(); c.advance(2000); assert.equal(c.calls.length, 1);
}
for (const data of [{ lampac_dlna_browser: true }, { isonline: false }, {}]) {
    const c = client(); c.setData(data); c.player.url(url); c.fail(); c.advance(2000); assert.equal(c.calls.length, 1, 'Keep DLNA/torrent/external paths unchanged');
}
for (const data of [{ isonline: true, url_reserve: 'http://backup.example/video.m3u8' }, { isonline: true, error() {} }]) {
    const c = client(); c.setData(data); c.player.url(url); c.fail(); c.advance(2000); assert.equal(c.calls.length, 1, 'Do not race existing reserve/error handlers');
}
{
    const c = client(); c.player.url('http://server.example/movie.mp4'); c.fail(); c.advance(2000); assert.equal(c.calls.length, 1);
}
{
    const c = client(); c.player.url(url); c.fail('bufferAppendError'); c.advance(2000); assert.equal(c.calls.length, 1, 'Do not restart decoder failures as network errors');
}
{
    const c = client(); c.setData({ isonline: true, timeline: { time: 55 } }); c.player.url(url); c.fail(); c.advance(1000);
    c.media.readyState = 1; c.media.fire('loadedmetadata'); assert.equal(c.media.currentTime, 55, 'Keep pending resume position');
}
{
    const c = client(); c.setData({ isonline: true, timeline: { time: Infinity } }); c.player.url(url); c.fail(); c.advance(1000);
    c.media.readyState = 1; c.media.fire('loadedmetadata'); assert.equal(c.media.currentTime, 0);
    vm.runInNewContext(source, c.context); c.player.url(url); c.fail(); c.advance(1000);
    assert.equal(c.calls.length, 4, 'Duplicate extension load does not duplicate recovery');
}
{
    const c = client();
    c.setData({ isonline: true, episode: 1, season: 2, card: { id: '123456', account_email: 'private@example.test' },
        url: 'http://server.example/proxy/signed.m3u8?token=do-not-log&uid=private' });
    c.player.url('http://server.example/proxy/signed.m3u8?token=do-not-log&uid=private');
    c.fail(); c.fail();
    assert.equal(c.reports.length, 1, 'Rate-limit browser reports');
    assert.equal(c.reports[0].url, 'http://server.example/playback-report');
    assert.deepEqual(c.reports[0].body, { source: 'kodik', media_host: 'lampac-local', details: 'fragLoadError', fatal: true,
        card: '123456', episode: 1, season: 2 });
    assert.ok(!JSON.stringify(c.reports).includes('do-not-log'));
    assert.ok(!JSON.stringify(c.reports).includes('private'));
}
console.log('PASS: online HLS bounded recovery, seek/resume, cleanup, no late reopen, manual session budget, truthful errors and DLNA/native isolation');
