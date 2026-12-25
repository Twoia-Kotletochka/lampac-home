'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../lampac-docker/screensaver/plugin.js'), 'utf8');
const catalog = [1, 2, 3].map(n => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name: 'Landmark ' + n,
    accessibilityLabel: 'Country ' + n, type: n % 2 ? 'cityscape' : 'landscape', pointsOfInterest: { 2: 'Historic centre' },
    src: { H2641080p: 'https://apple.example/1080.mov', H2654k: 'https://apple.example/4k.mov' } }));

function client({ hevc = false, width = 1920, dpr = 1 } = {}) {
    const requests = [], catches = [], videos = [], intervals = new Map();
    let now = 100000, timer = 0;
    class Element {
        constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.found = {}; this.currentTime = 0; this.error = null; }
        appendChild(child) { this.children.push(child); child.parentNode = this; }
        removeChild(child) { this.children = this.children.filter(item => item !== child); child.parentNode = null; }
        setAttribute(key, value) { this.attrs[key] = value; }
        removeAttribute(key) { delete this.attrs[key]; if (key === 'src') this.src = ''; }
        canPlayType() { return hevc ? 'probably' : ''; }
        load() { this.currentTime = 0; this.error = null; }
        pause() { this.paused = true; }
        play() { this.paused = false; return { catch(callback) { catches.push(callback); } }; }
    }
    function wrap(element) {
        return { 0: element, length: 1,
            append(child) { element.appendChild(child[0] || child); return this; },
            prepend(child) { child = child[0] || child; element.children.unshift(child); child.parentNode = element; return this; },
            css(key, value) { element.style = element.style || {}; if (typeof key === 'string') element.style[key] = value; else Object.assign(element.style, key); return this; },
            attr(key, value) { if (value === undefined) return element.attrs[key]; element.attrs[key] = value; return this; },
            find(selector) { return wrap(element.found[selector] || (element.found[selector] = new Element('div'))); },
            text(value) { element.text = value; return this; },
            empty() { element.children = []; return this; },
            remove() { element.removed = true; if (element.parentNode) element.parentNode.removeChild(element); return this; }
        };
    }
    const context = {
        document: { currentScript: { src: 'https://server.example/screensaver/plugin.js?v=aerial-3' },
            head: { appendChild() {} }, createElement(tag) { const item = new Element(tag); if (tag === 'video') videos.push(item); return item; } },
        $(html) { return wrap(new Element(html.startsWith('<video') ? 'video' : 'div')); },
        Date: class extends Date { constructor() { super(now); } static now() { return now; } },
        setInterval(callback) { intervals.set(++timer, callback); return timer; }, clearInterval(id) { intervals.delete(id); },
        screen: { width, height: 1080 }, devicePixelRatio: dpr,
        XMLHttpRequest: class {
            constructor() { requests.push(this); }
            open(method, url) { this.method = method; this.url = url; }
            send() {}
            abort() { this.aborted = true; }
            respond(data, status = 200) { this.status = status; this.responseText = typeof data === 'string' ? data : JSON.stringify(data); this.onload(); }
        },
        Lampa: { Screensaver: { class_list: { aerial() { throw new Error('Must not wrap stock/cached Aerial'); } } },
            Params: { select() {} }, Storage: { get: (key, fallback) => fallback, set() {} } }
    };
    context.window = context;
    vm.runInNewContext(source, context);
    const saver = new context.Lampa.Screensaver.class_list.aerial();
    saver.create();
    return { saver, requests, catches, videos, intervals, context,
        advance(ms) { now += ms; }, progress(time) { saver.video.currentTime = time; saver.video.onplaying(); saver.tick(); } };
}

const normal = client();
assert.equal(normal.requests[0].url, 'https://server.example/screensaver/aerial-catalog.json');
assert.equal(normal.requests[0].timeout, 8000);
assert.equal(normal.videos.length, 0, 'Short offline footage must not be primary');
normal.requests[0].respond(catalog);
assert.match(normal.saver.video.src, /^https:\/\/server\.example\/screensaver\/aerial\/[0-9a-f-]+\/1080\.mov$/);
assert.equal(normal.saver.video.muted, true);
assert.equal(normal.saver.video.loop, false);
assert.ok('playsinline' in normal.saver.video.attrs);
const first = normal.saver.item.id;
normal.progress(12); normal.advance(120000); normal.progress(175);
assert.equal(normal.saver.item.id, first, 'A long clip is never cut into short timers');
assert.match(normal.saver.place[0].text, /Historic centre/);
const sequence = [normal.saver.item.id];
for (let n = 0; n < 8; n++) { normal.saver.video.onended(); sequence.push(normal.saver.item.id); }
for (let n = 0; n < sequence.length; n += 3) assert.equal(new Set(sequence.slice(n, n + 3)).size, 3, 'No repeat inside a shuffle cycle');
for (let n = 1; n < sequence.length; n++) assert.notEqual(sequence[n], sequence[n - 1], 'No repeat across the cycle boundary');
const lateError = normal.catches.at(-1);
normal.saver.destroy(); lateError();
assert.equal(normal.intervals.size, 0, 'Destroy clears the clock/watchdog');
assert.equal(normal.saver.video, null);

const high = client({ hevc: true, width: 1280, dpr: 2 });
high.requests[0].respond(catalog);
assert.equal(high.saver.quality, '4k', 'Physical pixels and actual HEVC support opt into 4K');
const highId = high.saver.item.id, stale = high.catches.at(-1);
high.saver.video.onerror();
assert.equal(high.saver.quality, '1080');
assert.equal(high.saver.item.id, highId, 'A failed 4K stream retries the SAME landmark at 1080p');
assert.equal(high.saver.failures, 0);
stale(); assert.equal(high.saver.failures, 0, 'Late 4K rejection cannot break the new 1080p attempt');
high.saver.video.onended();
assert.equal(high.saver.quality, '1080', 'After the first 4K error keep the session on compatible H264');
high.saver.destroy();
for (const options of [{ hevc: true, width: 1920 }, { hevc: false, width: 3840 }]) {
    const low = client(options); low.requests[0].respond(catalog); assert.equal(low.saver.quality, '1080'); low.saver.destroy();
}

const bad = client(); bad.requests[0].respond(catalog);
const ids = [];
for (let n = 0; n < 3; n++) { ids.push(bad.saver.item.id); bad.saver.video.onerror(); }
assert.equal(new Set(ids).size, 3, 'Try other landmarks, not the same broken clip forever');
assert.ok(bad.saver.local, 'Three failed clips fall back without an indefinite spinner');
bad.saver.destroy(); assert.equal(bad.intervals.size, 0);

const stalled = client(); stalled.requests[0].respond(catalog);
stalled.advance(15001); stalled.saver.tick();
assert.equal(stalled.saver.failures, 1, 'Bound a stream without progress');
stalled.saver.destroy();
for (const data of [[], '{bad', [{ ...catalog[0], id: '../../evil' }], [{ ...catalog[0], type: 'unknown' }]]) {
    const malformed = client(); malformed.requests[0].respond(data); assert.ok(malformed.saver.local); malformed.saver.destroy();
}
const cancelled = client(), pending = cancelled.requests[0], lateLoad = pending.onload;
cancelled.saver.destroy();
assert.equal(pending.aborted, true);
pending.status = 200; pending.responseText = JSON.stringify(catalog); lateLoad();
assert.equal(cancelled.videos.length, 0, 'Late catalog completion after exit cannot recreate a video');
assert.equal(cancelled.intervals.size, 0);
const timeout = client(); timeout.requests[0].ontimeout(); assert.ok(timeout.saver.local); timeout.saver.destroy();
console.log('PASS: Aerial v3 local catalog/stream URLs, full-duration shuffle cycles, 4K eligibility/same-clip 1080 retry, bounded failures, cancellation and clock cleanup');
