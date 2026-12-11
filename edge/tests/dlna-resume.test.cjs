'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require('node:path').join(__dirname, '../../lampac-docker/plugins/dlna-library.js'), 'utf8');
const helper = source.slice(source.indexOf('    function installTimelineCheckpoints()'), source.indexOf("    window.lampac_dlna_adres ="));
const events = {}, page = {}, saved = [];
let active, media, now = 10000;
function video() { const listeners = {}; return { currentTime: 20, duration: 1000, readyState: 4, seeking: false,
    addEventListener(name, handler) { listeners[name] = handler; }, emit(name) { listeners[name](); } }; }
const context = { console, isFinite, Date: { now: () => now }, document: { hidden: false, addEventListener: (name, handler) => { page[name] = handler; } },
    addEventListener: (name, handler) => { page[name] = handler; },
    Lampa: { Storage: { field: () => 'continue' }, PlayerVideo: { video: () => media },
        Player: { listener: { follow: (name, handler) => { events[name] = handler; } }, playdata: () => active } } };
context.window = context;
vm.runInNewContext(helper + '\ninstallTimelineCheckpoints(); installTimelineCheckpoints();', context);
active = { lampac_dlna_path: 'Show/episode1.mkv', timeline: { continued: false, handler: (...args) => saved.push(args) } };
media = video(); events.ready(active);
media.emit('timeupdate'); assert.equal(saved.length, 0, 'Do not overwrite a saved point before initial resume');
active.timeline.continued = true;
media.emit('timeupdate'); assert.equal(saved.at(-1)[1], 20);
media.currentTime = 22; now += 1000; media.emit('timeupdate'); assert.equal(saved.length, 1, 'Throttle regular checkpoints');
media.emit('pause'); assert.equal(saved.at(-1)[1], 22, 'Pause flushes immediately');
media.currentTime = 300; media.seeking = true; page.pagehide(); assert.equal(saved.at(-1)[1], 22, 'Do not save incomplete seeks');
media.seeking = false; page.pagehide(); assert.equal(saved.at(-1)[1], 300);
media.currentTime = 400; context.document.hidden = true; page.visibilitychange(); assert.equal(saved.at(-1)[1], 400);
media.currentTime = 500; active.timeline.waiting_for_user = true; page.beforeunload(); assert.equal(saved.at(-1)[1], 400);
active.timeline.waiting_for_user = false; active.timeline.stop_recording = true; media.emit('pause'); assert.equal(saved.at(-1)[1], 400);
active.timeline.stop_recording = false; page.beforeunload(); assert.equal(saved.at(-1)[1], 500);
const old = media; active = { lampac_dlna_path: 'Show/episode2.mkv', timeline: { handler: (...args) => saved.push(args) } };
media = video(); events.ready(active); old.currentTime = 700; old.emit('pause');
// The old element must not write its old time into the new session.
assert.notEqual(saved.at(-1)[1], 700);
active = { title: 'Unrelated torrent' }; events.ready(active); media.currentTime = 800; page.pagehide(); assert.notEqual(saved.at(-1)[1], 800);
console.log('PASS: DLNA checkpoints on pause/pagehide/visibility, throttling, pending resume/seek guards, disabled recording and unrelated playback isolation');
