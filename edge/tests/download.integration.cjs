'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const decodeTorrent = require('./torrent-decode.cjs');
const [user, password] = fs.readFileSync(path.join(__dirname, '../creds.txt'), 'utf8').trim().split(/\r?\n/);
const headers = { Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') };
const base = process.env.LAMPAC_TEST_EDGE || 'http://127.0.0.1:19119';

async function main() {
    const fixture = await fetch('http://127.0.0.1:19224/fixture').then(response => response.json());
    const url = base + '/film-download/' + encodeURIComponent(fixture.filename) + '?hash=' + fixture.hash + '&index=' + fixture.index;
    const unauthorized = await fetch(url);
    assert.equal(unauthorized.status, 401);
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(45000) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-disposition'), 'attachment');
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(Number(response.headers.get('content-length')), fixture.length);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, fixture.length);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), fixture.sha256);
    const partial = await fetch(url, { headers: { ...headers, Range: 'bytes=32-95' }, signal: AbortSignal.timeout(10000) });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 32-95/' + fixture.length);
    assert.equal(partial.headers.get('content-disposition'), 'attachment');
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(32, 96));
    for (const query of ['hash=bad&index=2', 'hash=' + fixture.hash + '&index=0', 'hash=https%3A%2F%2Fexample.org&index=2']) {
        const invalid = await fetch(base + '/film-download/video.mkv?' + query, { headers });
        assert.equal(invalid.status, 400);
    }
    const stream = 'https://lampa.example/ts/stream/video?link=' + fixture.hash + '&index=2&play';
    const playlist = await fetch(base + '/openin?u=' + encodeURIComponent(stream) + '&title=' + encodeURIComponent('Тестовый фильм'), { headers });
    assert.equal(playlist.status, 200);
    assert.equal(playlist.headers.get('content-type'), 'application/octet-stream');
    assert.equal(playlist.headers.get('content-disposition'), 'attachment; filename="lampa.m3u"');
    const content = await playlist.text();
    assert.match(content, /^#EXTM3U\n#EXTINF:-1,Тестовый фильм\n/);
    assert.ok(content.includes(stream + '&tskey='));
    const streamkey = fs.readFileSync(path.join(__dirname, '../streamkey.txt'), 'utf8').trim();
    const blocked = await fetch(base + '/film-download/video.mkv?hash=' + fixture.hash + '&index=2&tskey=' + streamkey);
    assert.equal(blocked.status, 401);
    const torrentUrl = base + '/torrent-download/' + encodeURIComponent('Тестовый фильм.torrent') + '?hash=' + fixture.hash;
    assert.equal((await fetch(torrentUrl)).status, 401);
    assert.equal((await fetch(torrentUrl + '&tskey=' + streamkey)).status, 401);
    const exported = await fetch(torrentUrl, { headers, signal: AbortSignal.timeout(15000) });
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('content-type'), 'application/x-bittorrent');
    assert.match(exported.headers.get('content-disposition'), /^attachment;.*filename\*=UTF-8''/);
    assert.ok(exported.headers.get('content-disposition').includes(encodeURIComponent('Тестовый фильм.torrent')));
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    const torrentBytes = Buffer.from(await exported.arrayBuffer());
    const metainfo = decodeTorrent(torrentBytes);
    assert.equal(crypto.createHash('sha1').update(metainfo.infoBytes).digest('hex'), fixture.hash);
    assert.equal(metainfo.info.private, 1);
    assert.equal(metainfo.info.files.length, 2);
    assert.equal(metainfo.info.files[1].length, fixture.length);
    assert.equal(metainfo.info.files[1].path[0].toString(), fixture.filename);
    assert.ok(metainfo['announce-list'].some(tier => tier.some(tracker => tracker.toString() === 'http://127.0.0.1:19224/announce')));
    const original = decodeTorrent(Buffer.from(await (await fetch('http://127.0.0.1:19224/fixture.torrent')).arrayBuffer()));
    assert.deepEqual(metainfo.infoBytes, original.infoBytes);
    const head = await fetch(torrentUrl, { method: 'HEAD', headers });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), torrentBytes.length);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    for (const query of ['hash=bad', 'hash=https%3A%2F%2Fexample.org', 'hash=' + fixture.hash + '&hash=' + fixture.hash]) {
        assert.equal((await fetch(base + '/torrent-download/test.torrent?' + query, { headers })).status, 400);
    }
    assert.equal((await fetch(base + '/torrent-download/test.torrent?hash=' + '0'.repeat(40), { headers })).status, 409);
    console.log('PASS: full video (' + bytes.length + ' bytes, SHA-256 matches), Range resume, playlists; real .torrent with exact infohash, original metadata, both files and trackers; HEAD, authentication and invalid input');
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
