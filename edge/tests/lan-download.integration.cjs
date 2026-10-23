'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const decodeTorrent = require('./torrent-decode.cjs');
const base = process.env.LAMPAC_TEST_LAN || 'http://192.168.0.92:9118';

function nativeRequest(url, headers) {
    return new Promise((resolve, reject) => {
        http.get(url, { headers }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
}

async function main() {
    const fixture = await fetch('http://127.0.0.1:19224/fixture').then(r => r.json());
    const plugin = await fetch(base + '/torrent-actions.js?v=20261009');
    assert.equal(plugin.status, 200);
    assert.equal(await plugin.text(), fs.readFileSync(path.join(__dirname, '../static/ts.js'), 'utf8'));
    const init = await fetch(base + '/lampainit.js').then(r => r.text());
    assert.ok(init.includes('/torrent-actions.js?v=20261009'), 'Plugin is installed by actual local bootstrap');
    const videoUrl = base + '/film-download/' + encodeURIComponent(fixture.filename) + '?hash=' + fixture.hash + '&index=2';
    const response = await fetch(videoUrl, { signal: AbortSignal.timeout(45000) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.match(response.headers.get('content-disposition'), /^attachment;.*filename\*=utf-8''/i);
    assert.ok(response.headers.get('content-disposition').includes(encodeURIComponent(fixture.filename)));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, fixture.length);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), fixture.sha256);
    const range = await fetch(videoUrl, { headers: { Range: 'bytes=32-95' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), 'bytes 32-95/' + fixture.length);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(32, 96));
    const stream = base + '/ts/stream/video?link=' + fixture.hash + '&index=2&play';
    const playlist = await fetch(base + '/openin?u=' + encodeURIComponent(stream) + '&title=' + encodeURIComponent('Тестовый\nфильм'));
    assert.equal(playlist.status, 200);
    assert.equal(playlist.headers.get('content-disposition'), 'attachment; filename="lampa.m3u"');
    assert.equal(await playlist.text(), '#EXTM3U\n#EXTINF:-1,Тестовый фильм\n' + stream + '\n');
    const torrentUrl = base + '/torrent-download/' + encodeURIComponent('Тестовый фильм.torrent') + '?hash=' + fixture.hash;
    const exported = await fetch(torrentUrl);
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('content-type'), 'application/x-bittorrent');
    assert.match(exported.headers.get('content-disposition'), /^attachment;.*filename\*=utf-8''/i);
    const torrentBytes = Buffer.from(await exported.arrayBuffer());
    const torrent = decodeTorrent(torrentBytes);
    assert.equal(crypto.createHash('sha1').update(torrent.infoBytes).digest('hex'), fixture.hash);
    assert.equal(torrent.info.files.length, 2);
    assert.equal(torrent.info.private, 1);
    assert.ok(torrent['announce-list'].some(tier => tier.some(tracker => tracker.toString() === 'http://127.0.0.1:19224/announce')));
    for (const [url, length] of [[videoUrl, fixture.length], [torrentUrl, torrentBytes.length]]) {
        const head = await fetch(url, { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(Number(head.headers.get('content-length')), length);
        assert.equal((await head.arrayBuffer()).byteLength, 0);
    }
    for (const query of ['hash=bad', 'hash=' + fixture.hash + '&hash=' + fixture.hash, 'hash=https%3A%2F%2Fevil.example']) {
        assert.equal((await fetch(base + '/torrent-download/test.torrent?' + query)).status, 400);
    }
    assert.equal((await fetch(base + '/film-download/test.mkv?hash=' + fixture.hash + '&index=0')).status, 400);
    assert.equal((await fetch(base + '/openin?u=' + encodeURIComponent('https://evil.example/ts/stream/test?link=' + fixture.hash + '&index=2'))).status, 400);
    assert.equal((await fetch(torrentUrl, { method: 'POST' })).status, 405);
    // Undici fetch replaces the Host header; use native HTTP for this check.
    assert.equal(await nativeRequest(torrentUrl, { Host: 'evil.example', 'X-Forwarded-For': '192.168.0.10' }), 403);
    assert.equal(await nativeRequest(torrentUrl, { 'X-Forwarded-For': '203.0.113.10' }), 200);
    console.log('PASS: actual LAN bootstrap and shared menu, full video SHA-256, Range, VLC playlist, real .torrent infohash/files/trackers, HEAD, invalid input and Host/forwarded-header safety');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
