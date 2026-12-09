'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../../lampac-docker/plugins/dlna-library.js'), 'utf8');
const helpers = source.slice(source.indexOf('      function browserCanChoose()'), source.indexOf('      function setArtwork('));

function client(type, agent, tv = false, protocol = 'http:', nativeHls = '', mse = true) {
    const calls = { plays: [], mediaPlays: 0 };
    const media = { addEventListener() {}, play() { calls.mediaPlays++; return { catch() {} }; } };
    const context = {
        location: { protocol }, navigator: { userAgent: agent },
        document: { createElement() { return { download: '', canPlayType: () => nativeHls }; } },
        Blob, URL, account: url => url + '&uid=test-browser',
        Hls: { isSupported: () => mse },
        lampac_dlna_adres: 'http://lampa.example:9118/dlna',
        Lampa: {
            Platform: { get: () => type, tv: () => tv },
            PlayerVideo: { url: (url, change) => { calls.nativeDirect = change; }, video: () => media },
            Player: { play: data => { calls.plays.push(data); context.Lampa.PlayerVideo.url(data.url); }, playdata: () => calls.plays.at(-1),
                playlist: list => { calls.playlist = list; }, runas: name => { calls.player = name; } },
            Controller: { toggle() {} }, Select: { show: menu => { calls.menu = menu; } }
        }
    };
    context.window = context;
    vm.runInNewContext(helpers + '\nwindow.playFile = playFile;', context);
    return { calls, play: context.playFile };
}

const element = { name: 'Example Show', path: 'Example Show/Season 5/Серия #1 & test.mkv', uri: 'http://lampa.example:9118/dlna/stream?path=original' };
const video = { title: element.name, url: element.uri, timeline: { percent: 40 }, subtitles: [] };
for (const [type, agent] of [
    ['browser', 'Windows NT'], ['noname', 'Mozilla/5.0 (Windows NT 10.0)'],
    ['noname', 'Mozilla/5.0 (X11; Linux x86_64)'], ['', 'Android Mobile'],
    ['noname', 'Mozilla/5.0 (Linux; Android 14; SM-X610) AppleWebKit/537.36 Chrome/131 Safari/537.36'],
    ['apple', 'iPhone'], ['noname', 'iPad'], ['', 'Macintosh']
]) {
    const c = client(type, agent);
    c.play(element, video);
    assert.equal(c.calls.plays.length, 0);
    c.calls.menu.onSelect({ action: 'browser' });
    assert.equal(c.calls.player, 'lampa');
    assert.equal(c.calls.plays[0].hls_type, 'hlsjs');
    assert.equal(c.calls.mediaPlays, 1, 'Unlock the video synchronously inside the selection click');
    assert.equal(c.calls.nativeDirect, undefined, 'Keep the normal MSE path');
    const url = new URL(c.calls.plays[0].url);
    assert.equal(url.pathname, '/dlna/browser.m3u8');
    assert.equal(url.searchParams.get('path'), element.path);
    assert.equal(url.searchParams.get('uid'), 'test-browser');
    assert.equal(c.calls.plays[0].timeline, video.timeline);
    assert.equal(video.url, element.uri, 'Original stream used by VLC is unchanged');
    assert.equal(c.calls.playlist[0], c.calls.plays[0]);
    c.play({ ...element, path: 'video.mp4' }, video);
    c.calls.menu.onSelect({ action: 'browser' });
    assert.equal(c.calls.plays.at(-1).url, video.url);
}
for (const [type, agent, mse] of [
    ['apple', 'iPhone', true], ['noname', 'iPad', false], ['noname', 'Macintosh', true]
]) {
    const c = client(type, agent, false, 'http:', 'probably', mse);
    c.play(element, video);
    c.calls.menu.onSelect({ action: 'browser' });
    assert.equal(c.calls.plays[0].hls_type, mse ? 'hlsjs' : 'native', 'MSE seeking wins over canPlayType; native is fallback only');
    assert.equal(c.calls.nativeDirect, mse ? undefined : true, 'Native fallback must skip asynchronous manifest parsing');
    assert.equal(c.calls.mediaPlays, 1);
}
for (const [type, agent, tv, protocol] of [
    ['tizen', 'Tizen SmartTV', true, 'http:'], ['android', 'Android TV', true, 'http:'],
    ['android', 'Android Mobile', false, 'file:'], ['browser', 'webOS', false, 'http:']
]) {
    const c = client(type, agent, tv, protocol);
    c.play(element, video);
    assert.equal(c.calls.menu, undefined);
    assert.equal(c.calls.plays[0], video);
}
console.log('PASS: DLNA browser HLS routing for Windows/Linux/Android/iOS, Unicode/special names, timeline, original MP4/VLC and native TV paths');
