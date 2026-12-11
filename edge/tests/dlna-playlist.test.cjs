'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../../lampac-docker/plugins/dlna-library.js'), 'utf8');
const helpers = source.slice(source.indexOf('      function browserCanChoose()'), source.indexOf('      function setArtwork('));

function client(type = 'browser', mse = true) {
    const calls = { primes: 0 };
    let media;
    const context = {
        location: { protocol: 'http:' }, navigator: { userAgent: type === 'browser' ? 'Macintosh' : 'SmartTV' },
        document: { createElement: () => ({ download: '' }) }, Blob, URL,
        account: url => url + (url.includes('?') ? '&' : '?') + 'uid=fixture',
        Hls: { isSupported: () => mse }, lampac_dlna_adres: 'http://lampa.example/dlna',
        Lampa: {
            Platform: { get: () => type, tv: () => type !== 'browser' },
            Timeline: { view: hash => ({ hash, percent: (Number(String(hash).match(/e0(\d)/)?.[1]) - 1) * 20 }) }, Utils: { hash: name => name },
            PlayerVideo: {
                url(url, direct) {
                    calls.direct = direct;
                    media = { addEventListener() {}, play() { calls.primes++; return { catch() {} }; } };
                },
                video: () => media
            },
            Player: {
                play(data) { calls.playing = data; context.Lampa.PlayerVideo.url(data.url); },
                playdata: () => calls.playing, playlist(list) { calls.playlist = list; }, runas() {}
            },
            Controller: { toggle() {} }, Select: { show(menu) { calls.menu = menu; } }
        }
    };
    context.window = context;
    vm.runInNewContext(helpers + '\nwindow.helpers = { playFile, fileVideo };', context);
    return { calls, context, ...context.helpers };
}

const entries = ['mkv', 'webm', 'mp4'].map((extension, i) => ({
    type: 'file', name: `Show.s01e0${i + 1}.${extension}`,
    path: `Show/Season 1/Show.s01e0${i + 1}.${extension}`,
    uri: `http://lampa.example/dlna/stream?path=episode${i + 1}`,
    display_title: `Сезон 1, серия ${i + 1} — Название <${i + 1}>`,
    lampac_timeline: { hash: `Show.s01e0${i + 1}.${extension}`, percent: i * 20 },
    subtitles: [{ label: 'Русский', url: `http://lampa.example/subtitle?id=${i + 1}` }]
}));

for (const mse of [true, false]) {
    const c = client('browser', mse);
    const videos = entries.map(c.fileVideo);
    c.playFile(entries[1], videos[1], videos);
    assert.equal(c.calls.playing, undefined, 'Wait for the user to choose browser playback');
    c.calls.menu.onSelect({ action: 'browser' });
    assert.equal(c.calls.playlist.length, 3, 'Keep all episodes, including earlier episodes');
    assert.equal(c.calls.playing, c.calls.playlist[1], 'Start the selected episode, not the first');
    assert.equal(c.calls.primes, 1, 'Prime the initial video only once');
    c.calls.playlist.forEach((video, i) => {
        assert.equal(video.timeline.hash, entries[i].lampac_timeline.hash, 'Keep the existing history key');
        assert.equal(video.timeline.percent, entries[i].lampac_timeline.percent, 'Read independent progress per episode');
        assert.notEqual(video.timeline, entries[i].lampac_timeline, 'Re-read progress rather than reusing a stale card snapshot');
        assert.equal(video.lampac_dlna_path, entries[i].path);
        assert.ok(video.title.includes('&lt;'), 'Escape metadata in every playlist entry');
        assert.ok(video.subtitles[0].url.includes('uid=fixture'));
        assert.ok(!entries[i].subtitles[0].url.includes('uid='), 'Do not mutate source subtitles');
        assert.equal(videos[i].url, entries[i].uri + '&uid=fixture', 'Keep original direct streams');
        if (i < 2) {
            const url = new URL(video.url);
            assert.equal(url.pathname, '/dlna/browser.m3u8');
            assert.equal(url.searchParams.get('path'), entries[i].path);
            assert.equal(video.hls_type, mse ? 'hlsjs' : 'native');
            assert.equal(video.lampac_dlna_browser, true);
        } else assert.equal(video.url, videos[i].url, 'MP4 remains a direct stream');
    });
    c.context.Lampa.Player.play(c.calls.playlist[0]);
    assert.equal(c.calls.primes, 2, 'Prime the replacement media element on playlist navigation');
    assert.equal(c.calls.direct, mse ? undefined : true, 'Retain native-HLS gesture handling');
}

const native = client('tizen');
const videos = entries.map(native.fileVideo);
native.playFile(entries[1], videos[1], videos);
assert.equal(native.calls.playing, videos[1]);
assert.deepEqual(Array.from(native.calls.playlist), videos, 'TV gets the full original-stream playlist');
assert.equal(native.calls.menu, undefined);
assert.equal(native.calls.primes, 0);

console.log('PASS: full DLNA playlist, selected/middle episode, per-file progress/subtitles/titles, HLS for every MKV/WebM, MP4/TV compatibility and replacement-video priming');
