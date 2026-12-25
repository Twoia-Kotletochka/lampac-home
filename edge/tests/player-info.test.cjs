'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../../lampac-docker/browser-playback/player-info.js'), 'utf8');

function client(options = {}) {
    let data = options.data || { lampac_dlna_browser: true }, message = '', hidden = true, waiting = false;
    const calls = [], styles = [], playerEvents = new Map(), videoEvents = new Map();
    function mediaElement() {
        const events = new Map();
        return {
            currentTime: 10, paused: false, seeking: false, error: null, readyState: 4,
            addEventListener(name, fn) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(fn); },
            removeEventListener(name, fn) { events.get(name)?.delete(fn); },
            fire(name) { for (const fn of [...events.get(name) || []]) fn({ target: this }); },
            listeners() { return [...events.values()].reduce((sum, items) => sum + items.size, 0); }
        };
    }
    let media = mediaElement();
    const field = {
        text(value) { if (arguments.length) { message = value; return this; } return message; },
        addClass(name) { assert.equal(name, 'hide'); hidden = true; return this; }
    };
    function follow(map, name, fn) { if (!map.has(name)) map.set(name, []); map.get(name).push(fn); }
    const context = {
        document: { createElement(tag) { assert.equal(tag, 'style'); return {}; }, head: { appendChild(style) { styles.push(style.textContent); } } },
        Lampa: {
            PlayerInfo: {
                set(...args) { calls.push({ self: this, args }); if (args[0] === 'error') { message = args[1]; hidden = false; } return 137; },
                render() { return { find(selector) { assert.equal(selector, '.player-info__error'); return field; } }; }
            },
            Player: { playdata: () => data, listener: { follow: (name, fn) => follow(playerEvents, name, fn) } },
            PlayerVideo: { video: () => media, listener: { follow: (name, fn) => follow(videoEvents, name, fn) } }
        },
        lampacDlnaSafari: options.noSafariHelper ? undefined : { status: () => waiting ? { waiting: true } : null }
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(source, context);
    const api = {
        context, calls, styles,
        get media() { return media; }, get data() { return data; }, get message() { return message; }, get hidden() { return hidden; },
        setData(value) { data = value; }, setWaiting(value) { waiting = value; },
        ready() { for (const fn of playerEvents.get('ready') || []) fn({}); },
        destroy() { for (const fn of playerEvents.get('destroy') || []) fn({}); },
        replaceMedia() { media = mediaElement(); return media; },
        show(value) { context.Lampa.PlayerInfo.set('error', value); },
        fail(detail = 'aborted', fatal = false) {
            const error = 'details [' + detail + '] fatal [' + fatal + ']';
            api.show(error); for (const fn of videoEvents.get('error') || []) fn({ error, fatal }); return error;
        },
        advance(to) { media.currentTime = to; media.fire('timeupdate'); },
        rerun() { vm.runInContext(source, context); },
        subscriptionCount() { return [...playerEvents.values(), ...videoEvents.values()].reduce((n, items) => n + items.length, 0); }
    };
    return api;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }
test('bitrate sanitizer replaces only nonfinite tokens and preserves finite markup/arguments/this/return', () => {
    const c = client(); const self = {}; const extra = { unchanged: true };
    const text = 'Канал NaN Мбит/с &nbsp;•&nbsp; Битрейт ~2.99 Мбит/с &nbsp;•&nbsp; Буфер 17 сек';
    const result = c.context.Lampa.PlayerInfo.set.call(self, 'bitrate', text, extra, false);
    assert.equal(result, 137); assert.equal(c.calls[0].self, self); assert.equal(c.calls[0].args[2], extra); assert.equal(c.calls[0].args[3], false);
    assert.equal(c.calls[0].args[1], text.replace('NaN', '—'));
    for (const [before, after] of [
        ['NaN', '—'], ['Infinity', '—'], ['+Infinity', '—'], ['-Infinity', '—'],
        ['Канал Infinity Мбит/с', 'Канал — Мбит/с'], ['Битрейт ~-Infinity Мбит/с', 'Битрейт ~— Мбит/с'],
        ['<span>NaN</span>', '<span>—</span>'], ['Канал 0.00 Мбит/с', 'Канал 0.00 Мбит/с'],
        ['Битрейт ~2.99 • Буфер 17 сек', 'Битрейт ~2.99 • Буфер 17 сек']
    ]) { c.context.Lampa.PlayerInfo.set('bitrate', before); assert.equal(c.calls.at(-1).args[1], after); }
    for (const value of [0, 25, null, undefined, { bitrate: NaN }]) {
        c.context.Lampa.PlayerInfo.set('bitrate', value); assert.equal(c.calls.at(-1).args[1], value);
    }
});
test('names, errors, torrent stats and other fields are never sanitized', () => {
    const c = client();
    for (const need of ['name', 'error', 'stat', 'size', 'speed']) {
        c.context.Lampa.PlayerInfo.set(need, 'NaN Infinity -Infinity'); assert.equal(c.calls.at(-1).args[1], 'NaN Infinity -Infinity');
    }
});
for (const detail of ['aborted', 'bufferStalledError', 'bufferNudgeOnStall', 'bufferSeekOverHole']) {
    test(detail + ' remains visible until actual forward playback', () => {
        const c = client(); c.ready(); const message = c.fail(detail);
        c.advance(10); assert.equal(c.message, message); assert.equal(c.hidden, false);
        c.advance(10.04); assert.equal(c.hidden, false);
        c.advance(10.10); assert.equal(c.message, ''); assert.equal(c.hidden, true);
    });
}
test('seeked and playing update the baseline without hiding the error themselves', () => {
    const c = client(); c.ready(); c.fail();
    c.media.seeking = true; c.media.currentTime = 400; c.media.fire('seeking'); c.media.fire('timeupdate'); assert.equal(c.hidden, false);
    c.media.seeking = false; c.media.fire('seeked'); assert.equal(c.hidden, false);
    c.advance(400.04); assert.equal(c.hidden, false);
    c.media.currentTime = 401; c.media.fire('playing'); assert.equal(c.hidden, false);
    c.advance(401.04); assert.equal(c.hidden, false); c.advance(401.10); assert.equal(c.hidden, true);
});
test('reverse time resets the baseline and still requires subsequent progress', () => {
    const c = client(); c.media.currentTime = 500; c.fail(); c.advance(100);
    assert.equal(c.hidden, false); c.advance(100.04); assert.equal(c.hidden, false); c.advance(100.10); assert.equal(c.hidden, true);
});
for (const [name, block, release] of [
    ['paused', media => { media.paused = true; }, media => { media.paused = false; }],
    ['seeking', media => { media.seeking = true; }, media => { media.seeking = false; }],
    ['not ready', media => { media.readyState = 2; }, media => { media.readyState = 3; }],
    ['media error', media => { media.error = { code: 3 }; }, media => { media.error = null; }]
]) test(name + ' cannot be mistaken for successful recovery', () => {
    const c = client(); c.fail(); block(c.media); c.advance(11); assert.equal(c.hidden, false);
    release(c.media); c.advance(11.10); assert.equal(c.hidden, true);
});
test('Safari target-frame wait prevents early cleanup', () => {
    const c = client(); c.fail(); c.setWaiting(true); c.advance(11); assert.equal(c.hidden, false);
    c.setWaiting(false); c.advance(11.10); assert.equal(c.hidden, true);
});
test('helper absence does not prevent legitimate recovery', () => {
    const c = client({ noSafariHelper: true }); c.fail(); c.advance(11); assert.equal(c.hidden, true);
});
test('a newer fatal or nonrecoverable error invalidates older pending recovery', () => {
    for (const [detail, fatal] of [['aborted', true], ['fragLoadError', true], ['mediaError', false], ['other', false]]) {
        const c = client(); c.fail(); const message = c.fail(detail, fatal); c.advance(11);
        assert.equal(c.message, message); assert.equal(c.hidden, false, detail + ': never hide a later error');
    }
});
test('a different directly displayed error is never hidden by an older transient', () => {
    const c = client(); c.fail(); c.show('Decoder failure'); c.advance(11);
    assert.equal(c.message, 'Decoder failure'); assert.equal(c.hidden, false);
});
test('a later recoverable message needs its own progress baseline', () => {
    const c = client(); c.fail('aborted'); c.media.currentTime = 11; const message = c.fail('bufferStalledError');
    c.advance(11.02); assert.equal(c.message, message); assert.equal(c.hidden, false); c.advance(11.10); assert.equal(c.hidden, true);
});
test('old media or playdata identity cannot clear a current error', () => {
    const c = client(); c.fail(); const old = c.media; const message = c.message;
    c.replaceMedia(); old.currentTime = 20; old.fire('timeupdate'); assert.equal(c.message, message); assert.equal(c.hidden, false);
    c.ready(); assert.equal(old.listeners(), 0); c.advance(30); assert.equal(c.hidden, false);
    c.fail(); c.setData({ lampac_dlna_browser: true }); c.advance(40); assert.equal(c.hidden, false, 'Same video, different playdata is a different session');
});
test('destroy removes all media listeners and pending recovery; repeated attach is idempotent', () => {
    const c = client(); c.ready(); assert.equal(c.media.listeners(), 4);
    c.ready(); assert.equal(c.media.listeners(), 4); c.fail(); c.destroy(); assert.equal(c.media.listeners(), 0);
    c.advance(100); assert.equal(c.hidden, false); c.ready(); c.advance(101); assert.equal(c.hidden, false, 'Destroyed pending error must not return');
});
test('non-DLNA online/torrent transients remain untouched', () => {
    for (const data of [{ isonline: true }, { torrent_hash: 'fixture' }, {}]) {
        const c = client({ data }); c.ready(); const message = c.fail(); c.advance(100);
        assert.equal(c.message, message); assert.equal(c.hidden, false); assert.equal(c.media.listeners(), 0);
    }
});
test('rerunning the helper does not duplicate wrappers, styles or subscriptions', () => {
    const c = client(); const set = c.context.Lampa.PlayerInfo.set; const count = c.subscriptionCount();
    c.rerun(); assert.equal(c.context.Lampa.PlayerInfo.set, set); assert.equal(c.styles.length, 1); assert.equal(c.subscriptionCount(), count);
    assert.ok(c.styles[0].includes('text-overflow:ellipsis')); assert.ok(!c.styles[0].includes('.player-info__error'), 'Do not use CSS to conceal playback errors');
});

let failed = 0;
for (const [name, fn] of tests) {
    try { fn(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.stack); }
}
console.log(`Player info: ${tests.length - failed}/${tests.length} checks passed`);
process.exitCode = failed ? 1 : 0;
