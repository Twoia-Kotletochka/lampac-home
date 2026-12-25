'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../../lampac-docker/browser-playback/dlna-safari.js'), 'utf8');

function client(options = {}) {
    let now = 0, nextTimer = 0, nextFrame = 0, media, current = { lampac_dlna_browser: options.dlna !== false };
    const timers = new Map(), styles = [], playReplies = [], notices = [], urlCalls = [], destroyCalls = [];
    class Node {
        constructor(classes = '') {
            this.className = classes; this.children = []; this.events = new Map(); this.hidden = false; this.attributes = {};
            this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
            this.classList = {
                contains: name => this.className.split(/\s+/).includes(name),
                add: name => { if (!this.classList.contains(name)) this.className += ' ' + name; },
                remove: name => { this.className = this.className.split(/\s+/).filter(x => x !== name).join(' '); }
            };
        }
        appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
        remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(n => n !== this); }
        setAttribute(k, v) { this.attributes[k] = v; }
        closest(selector) { return this.classList.contains(selector.slice(1)) ? this : this.parentNode?.closest(selector); }
        querySelector(selector) { for (const child of this.children) { if (child.classList.contains(selector.slice(1))) return child; const nested = child.querySelector(selector); if (nested) return nested; } return null; }
        addEventListener(name, fn, opts) { if (!this.events.has(name)) this.events.set(name, []); this.events.get(name).push({ fn, opts }); }
        removeEventListener(name, fn) { this.events.set(name, (this.events.get(name) || []).filter(e => e.fn !== fn)); }
        fire(name, fields = {}) {
            const event = { target: this, button: 0, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...fields };
            for (const { fn } of [...this.events.get(name) || []]) fn(event);
            return event;
        }
        getBoundingClientRect() { return { left: 100, top: 0, width: 1000, height: 30 }; }
        setPointerCapture(id) { this.capturedPointer = id; }
    }
    class Media extends Node {
        constructor() { super('player-video__video'); this.duration = 1000; this.paused = true; this.muted = !!options.muted; this.controls = true; this.readyState = 4; this.seeking = false; this._time = 10; this.seeks = []; this.plays = []; this.pauses = 0; this.frames = new Map(); this.cancelledFrames = []; }
        get currentTime() { return this._time; }
        set currentTime(value) { this._time = value; this.seeks.push(value); this.seeking = true; }
        pause() { this.paused = true; this.pauses++; }
        play() { this.plays.push({ muted: this.muted, inline: this.playsInline, controls: this.controls, attrs: { ...this.attributes } }); this.paused = false; return playReplies.shift() || Promise.resolve(); }
        requestVideoFrameCallback(fn) { const id = ++nextFrame; this.frames.set(id, fn); return id; }
        cancelVideoFrameCallback(id) { this.cancelledFrames.push(id); this.frames.delete(id); }
        frame(time) { const [id, fn] = this.frames.entries().next().value || []; assert.ok(fn, 'A target frame callback should be pending'); this.frames.delete(id); fn(0, { mediaTime: time }); }
    }
    const root = new Node('player');
    const bar = root.appendChild(new Node('player-panel__timeline'));
    const touch = bar.appendChild(new Node('player-panel__time-touch-zone'));
    const full = root.appendChild(new Node('player-panel__fullscreen'));
    const windowTarget = new Node(), document = new Node();
    document.head = { appendChild(n) { styles.push(n.textContent); } };
    document.documentElement = new Node(); document.createElement = () => new Node();
    let fullscreenCalls = 0, nativeFullscreenCalls = 0;
    root.requestFullscreen = () => { fullscreenCalls++; if (options.fullscreenReject) return Promise.reject(new Error('NotAllowed')); document.fullscreenElement = root; return Promise.resolve(); };
    document.exitFullscreen = () => { fullscreenCalls++; document.fullscreenElement = null; return Promise.resolve(); };
    const ready = new Map(), sizeHandlers = [];
    const context = {
        navigator: { userAgent: options.ua || 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1', maxTouchPoints: options.points ?? 5 },
        location: { protocol: options.protocol || 'https:' }, document, HTMLMediaElement: Media, PointerEvent: options.pointer === false ? undefined : function () {},
        innerHeight: 740, Date: { now: () => now },
        addEventListener: windowTarget.addEventListener.bind(windowTarget), removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
        setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, at: now + delay }); return id; }, clearTimeout(id) { timers.delete(id); },
        Lampa: {
            Platform: { tv: () => !!options.tv }, Utils: { secondsToTime: n => String(Math.round(n)) }, Noty: { show: message => notices.push(message) },
            Storage: { get: () => options.size || 'default' },
            PlayerPanel: { listener: { follow(name, fn) { if (name === 'size') sizeHandlers.push(fn); } } },
            Player: { playdata: () => current, render: () => [root], listener: { follow(name, fn) { if (!ready.has(name)) ready.set(name, []); ready.get(name).push(fn); } } },
            PlayerVideo: {
                url(...args) { urlCalls.push({ self: this, args }); media = new Media(); media.webkitEnterFullscreen = () => { nativeFullscreenCalls++; }; root.appendChild(media); media.play(); return 42; },
                destroy(...args) { destroyCalls.push(args); media?.pause(); return 24; }, video: () => media
            }
        }
    };
    context.window = context;
    vm.createContext(context);
    const originalUrl = context.Lampa.PlayerVideo.url, originalPlay = Media.prototype.play;
    vm.runInContext(source, context);
    const api = {
        context, root, bar, touch, full, styles, notices, timers, playReplies, urlCalls, destroyCalls, originalUrl, originalPlay,
        get media() { return media; }, get fullscreenCalls() { return fullscreenCalls; }, get nativeFullscreenCalls() { return nativeFullscreenCalls; },
        load() { return context.Lampa.PlayerVideo.url('https://server.example/dlna/browser.m3u8?path=fixture.mkv'); },
        destroy() { return context.Lampa.PlayerVideo.destroy(true); }, status() { return context.lampacDlnaSafari?.status(); },
        setData(data) { current = data; }, rerun() { vm.runInContext(source, context); },
        down(x = 600, id = 1) { return root.fire(options.pointer === false ? 'touchstart' : 'pointerdown', { target: touch, clientX: x, pointerId: options.pointer === false ? undefined : id, ...(options.pointer === false ? { touches: [{ clientX: x }] } : {}) }); },
        move(x, id = 1) { return windowTarget.fire(options.pointer === false ? 'touchmove' : 'pointermove', { target: touch, clientX: x, pointerId: options.pointer === false ? undefined : id, ...(options.pointer === false ? { touches: [{ clientX: x }] } : {}) }); },
        up(x = 600, id = 1) { return windowTarget.fire(options.pointer === false ? 'touchend' : 'pointerup', { target: touch, clientX: x, pointerId: options.pointer === false ? undefined : id, ...(options.pointer === false ? { changedTouches: [{ clientX: x }] } : {}) }); },
        cancel(id = 1) { return windowTarget.fire(options.pointer === false ? 'touchcancel' : 'pointercancel', { target: touch, pointerId: id }); },
        size(type) { sizeHandlers.forEach(fn => fn({ size: type })); },
        seeked() { media.seeking = false; media.fire('seeked'); },
        advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } }
    };
    return api;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }
test('iPad and desktop-mode Macintosh+touch get inline attributes before first play', () => {
    for (const ua of [undefined, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
        'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/130.0 Mobile/15E148 Safari/604.1']) {
        const c = client({ ua }); assert.equal(c.load(), 42);
        assert.equal(c.media.plays[0].inline, true); assert.equal(c.media.plays[0].controls, false);
        assert.ok(Object.hasOwn(c.media.plays[0].attrs, 'playsinline')); assert.ok(Object.hasOwn(c.media.plays[0].attrs, 'webkit-playsinline'));
        assert.ok(c.root.classList.contains('lampac-dlna-ios')); assert.equal(c.styles.length, 1);
    }
});
test('desktop Chrome, Mac Safari, TV and file app remain untouched', () => {
    for (const opts of [{ ua: 'Mozilla/5.0 Windows NT 10.0 Chrome/159.0.0.0' }, { ua: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/159.0.0.0' }, { ua: 'Macintosh Safari/605.1.15', points: 0 }, { tv: true }, { protocol: 'file:' }]) {
        const c = client(opts); assert.equal(c.status(), undefined); assert.equal(c.styles.length, 0);
        assert.equal(c.context.Lampa.PlayerVideo.url, c.originalUrl); assert.equal(c.context.HTMLMediaElement.prototype.play, c.originalPlay);
    }
});
test('online/non-DLNA playback is not modified', () => {
    const c = client({ dlna: false }); c.load();
    assert.equal(c.status(), null); assert.equal(c.root.classList.contains('lampac-dlna-ios'), false);
    assert.equal(c.media.plays[0].inline, undefined); assert.equal(c.media.plays[0].controls, true);
});
for (const pointer of [true, false]) test((pointer ? 'pointer' : 'touch') + ': absolute drag pauses/mutes immediately and commits once on release', () => {
    const c = client({ pointer }); c.load(); const initialPlays = c.media.plays.length;
    const down = c.down(600); assert.ok(down.prevented && down.stopped); assert.equal(c.media.paused, true); assert.equal(c.media.muted, true);
    assert.equal(c.status().target, 500, 'Subtract timeline left from viewport X');
    c.move(750); c.move(800); assert.equal(c.status().target, 700); assert.deepEqual(c.media.seeks, []);
    c.up(850); assert.deepEqual(c.media.seeks, [750]); assert.equal(c.media.plays.length, initialPlays + 1);
    assert.equal(c.media.plays.at(-1).muted, true); c.up(900); assert.deepEqual(c.media.seeks, [750]);
    const click = c.root.fire('click', { target: c.touch }); assert.ok(click.prevented && click.stopped, 'Consume synthetic click after touch release');
});
test('wrong pointer cannot move or commit an active seek', () => {
    const c = client(); c.load(); c.down(600, 7); c.move(1000, 8); c.up(1000, 8);
    assert.equal(c.status().target, 500); assert.equal(c.status().dragging, true); assert.deepEqual(c.media.seeks, []);
});
test('waiting cannot reveal/unmute an old frame; new target frame releases audio', () => {
    const c = client(); c.load(); c.down(600); c.up(600);
    c.media.fire('timeupdate'); assert.equal(c.media.muted, true); assert.equal(c.status().waiting, true);
    c.seeked(); assert.equal(c.media.muted, true); c.media.frame(10); assert.equal(c.media.muted, true); assert.equal(c.status().waiting, true);
    c.media.frame(500); assert.equal(c.media.muted, false); assert.equal(c.status().waiting, false); assert.equal(c.media.paused, false);
    assert.equal(c.root.querySelector('.lampac-ios-seek').hidden, true);
});
test('paused intent and original muted state survive seeking', () => {
    const c = client({ muted: true }); c.load(); c.media.pause(); const calls = c.media.plays.length;
    c.down(600); c.up(600); c.seeked(); assert.equal(c.media.paused, true); assert.equal(c.media.plays.length, calls); assert.equal(c.media.muted, true);
    assert.equal(c.status().waiting, false);
});
test('cancel restores original playback intent without committing', () => {
    for (const paused of [false, true]) {
        const c = client(); c.load(); if (paused) c.media.pause(); c.down(600); c.move(800); c.cancel();
        assert.deepEqual(c.media.seeks, []); assert.equal(c.media.muted, false); assert.equal(c.media.paused, paused); assert.equal(c.status().dragging, false);
        assert.equal(c.root.querySelector('.lampac-ios-seek').hidden, true);
    }
});
test('destroy cancels timers/frame callbacks and does not resume old playback', () => {
    const c = client(); c.load(); c.down(600); c.up(600); c.seeked(); const old = c.media; const callback = [...old.frames.values()][0];
    assert.equal(c.destroy(), 24); assert.equal(c.status(), null); assert.equal(old.muted, false); assert.equal(old.paused, true); assert.equal(old.frames.size, 0);
    assert.equal(c.root.classList.contains('lampac-dlna-ios'), false); assert.equal(c.root.querySelector('.lampac-ios-seek'), null);
    const plays = old.plays.length; callback(0, { mediaTime: 500 }); c.advance(30000); assert.equal(old.plays.length, plays);
});
test('a second seek cancels the first frame wait and preserves original playing intent', () => {
    const c = client(); c.load(); c.down(600); c.up(600); c.seeked(); const first = [...c.media.frames.keys()][0];
    c.down(900); assert.ok(c.media.cancelledFrames.includes(first)); c.up(900); c.seeked(); c.media.frame(500);
    assert.equal(c.media.muted, true); c.media.frame(800); assert.equal(c.media.muted, false); assert.equal(c.media.paused, false);
    assert.deepEqual(c.media.seeks, [500, 800]);
});
test('an already queued stale frame callback cannot erase the newer frame cancellation handle', () => {
    const c = client(); c.load(); c.down(600); c.up(600); c.seeked();
    const stale = [...c.media.frames.values()][0];
    c.down(900); c.up(900); c.seeked(); assert.equal(c.media.frames.size, 1);
    stale(0, { mediaTime: 500 }); c.media.fire('timeupdate');
    assert.equal(c.media.frames.size, 1, 'Ignore stale generation before clearing the new frame handle');
    c.destroy(); assert.equal(c.media.frames.size, 0, 'Destroy cancels the actual current frame wait');
});
test('timeout never resumes/unmutes playing old content', () => {
    const c = client(); c.load(); c.down(600); c.up(600); const calls = c.media.plays.length;
    c.advance(20000); assert.equal(c.media.paused, true); assert.equal(c.status().waiting, false); assert.equal(c.media.plays.length, calls);
    c.media.fire('canplay'); c.media.fire('seeked'); assert.equal(c.media.paused, true); assert.equal(c.media.plays.length, calls);
    assert.match(c.root.querySelector('.lampac-ios-seek').textContent, /ещё не готово/);
});
test('fullscreen uses existing HTML toolbar button, handles rejection and never uses native video fullscreen', async () => {
    const c = client({ fullscreenReject: true }); c.load(); const event = c.root.fire('click', { target: c.full });
    assert.ok(event.prevented && event.stopped); await Promise.resolve(); await Promise.resolve();
    assert.equal(c.fullscreenCalls, 1); assert.equal(c.nativeFullscreenCalls, 0); assert.equal(c.notices.length, 1);
    const other = client(); other.load(); other.root.fire('click', { target: other.full }); assert.equal(other.context.document.fullscreenElement, other.root);
    other.root.fire('click', { target: other.full }); assert.equal(other.context.document.fullscreenElement, null);
});
test('idempotent injection and narrowly scoped stable geometry', () => {
    const c = client(); c.rerun(); assert.equal(c.styles.length, 1); c.load();
    const css = c.styles[0]; assert.match(css, /100svh/); assert.ok(!css.includes('100dvh'));
    assert.match(css, /player-video__video\{position:absolute/); assert.match(css, /safe-area-inset-bottom/);
    assert.match(css, /player-panel__time-touch-zone\{touch-action:none/); assert.match(css, /@media\(min-width:768px\)/);
    assert.ok(!css.includes('body.'), 'Never change global body orientation or another player');
    assert.equal(c.root.style['--lampac-ios-height'], '740px'); c.context.innerHeight = 780; assert.equal(c.root.style['--lampac-ios-height'], '740px', 'Browser toolbar resizing does not reflow the fixed fallback');
});
test('a secondary pointer cannot cancel or replace the active drag', () => {
    const c = client(); c.load(); c.down(600, 1);
    c.down(900, 2); c.cancel(2);
    assert.equal(c.status().dragging, true); assert.equal(c.status().target, 500);
    c.up(600, 1); assert.deepEqual(c.media.seeks, [500]);
});
test('legacy TouchEvents cannot start a second seek alongside PointerEvents', () => {
    const c = client(); c.load(); c.down(600);
    const legacy = c.root.fire('touchstart', { target: c.touch, touches: [{ clientX: 900 }] });
    assert.ok(legacy.stopped); assert.equal(c.status().target, 500);
    c.up(600); assert.deepEqual(c.media.seeks, [500]);
});
test('saved fit/zoom modes and later user mute changes are preserved', () => {
    const c = client({ size: 'cover' }); c.load();
    assert.equal(c.root.style['--lampac-ios-fit'], 'cover');
    c.size('v130'); assert.equal(c.root.style['--lampac-ios-fit'], 'contain');
    assert.equal(c.root.style['--lampac-ios-transform'], 'scale(1.01,1.34)');
    c.size('fill'); assert.equal(c.root.style['--lampac-ios-fit'], 'fill');
    c.media.muted = true; c.destroy(); assert.equal(c.media.muted, true, 'No seek was active, so cleanup must not undo a user mute change');
});
test('a rejected play promise from an older seek cannot change the next seek intent', async () => {
    const c = client(); c.load(); let rejectOld;
    c.playReplies.push(new Promise((resolve, reject) => { rejectOld = reject; }));
    c.down(600); c.up(600); c.down(900); c.up(900);
    rejectOld(new Error('Old request aborted by newer seek')); await Promise.resolve(); await Promise.resolve();
    c.seeked();
    assert.equal(c.media.muted, true, 'New playing seek still needs a target frame, not an old rejected-play fallback');
    c.media.frame(800); assert.equal(c.media.paused, false); assert.equal(c.media.muted, false);
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try { await fn(); console.log('PASS ' + name); }
        catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.stack); }
    }
    console.log(`DLNA Safari: ${tests.length - failed}/${tests.length} checks passed`);
    process.exitCode = failed ? 1 : 0;
})();
