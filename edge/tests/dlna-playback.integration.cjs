'use strict';

// Uses an existing, fully downloaded local library file; no torrents are added
// and no media files are changed. Override the file through LAMPAC_DLNA_FILE.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const file = process.env.LAMPAC_DLNA_FILE || 'ExampleShow/Season01/ExampleShow.s01e01.mkv';
async function get(url) {
    return fetch(new URL(url, base), { signal: AbortSignal.timeout(35000) });
}
async function main() {
    const response = await get('/dlna/browser.m3u8?' + new URLSearchParams({ path: file, uid: 'dlna-integration-check' }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/vnd.apple.mpegurl/);
    const content = await response.text();
    assert.match(content, /^#EXTM3U/);
    assert.match(content, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(content, /#EXT-X-ENDLIST/);
    const urls = content.split('\n').filter(line => line && !line.startsWith('#'));
    const durations = [...content.matchAll(/#EXTINF:([0-9.]+)/g)].map(match => Number(match[1]));
    const target = Number(content.match(/#EXT-X-TARGETDURATION:(\d+)/)[1]);
    assert.equal(durations.length, urls.length);
    assert.ok(durations.every(duration => duration > 0 && duration <= target));
    assert.ok(durations.some(duration => duration !== 6), 'Use real cue timing, not a fabricated 6-second grid');
    assert.ok(durations.reduce((sum, duration) => sum + duration, 0) > 2400);
    assert.ok(!content.includes('#EXT-X-DISCONTINUITY'), 'Keep one source timeline instead of resetting every segment');
    const buffers = new Map();
    for (const index of [0, 2, 1, 0, Math.floor(urls.length / 2), urls.length - 1]) {
        const part = await get(urls[index]);
        assert.equal(part.status, 200);
        assert.equal(part.headers.get('content-type'), 'video/mp2t');
        const bytes = Buffer.from(await part.arrayBuffer());
        assert.ok(bytes.length > 188);
        assert.equal(bytes[0], 0x47);
        if (buffers.has(index)) assert.deepEqual(bytes, buffers.get(index), 'Repeated requests must be stable');
        buffers.set(index, bytes);
    }
    const partial = await fetch(new URL(urls[0], base), { headers: { Range: 'bytes=0-187' } });
    assert.equal(partial.status, 206);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), buffers.get(0).subarray(0, 188));
    // Validate real output media, not just successful playlist HTTP responses.
    const probe = JSON.parse(cp.execFileSync('docker', ['exec', '-i', 'lampac', 'data/ffprobe', '-v', 'error', '-count_packets',
        '-show_entries', 'stream=codec_name,codec_type,width,height,channels', '-of', 'json', '-i', 'pipe:0'],
    { input: buffers.get(0), encoding: 'utf8' }));
    assert.ok(probe.streams.some(stream => stream.codec_type === 'video' && stream.codec_name === 'h264'));
    assert.ok(probe.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name === 'aac'));
    for (const path of ['../passwd', '/etc/passwd', 'ExampleShow/../passwd', 'https://example.org/file.mkv', 'ExampleShow\\file.mkv']) {
        assert.equal((await get('/dlna/browser.m3u8?' + new URLSearchParams({ path, uid: 'dlna-safety' }))).status, 404);
    }
    assert.equal((await get('/dlna/browser.m3u8?path=file.mkv&path=other.mkv&uid=dlna-safety')).status, 400);
    assert.equal((await get('/dlna/browser-segment/' + 'a'.repeat(64) + '/0.ts')).status, 404);
    assert.equal((await get(urls[0].replace('/0.ts', '/-1.ts'))).status, 404);
    assert.equal((await get('/gst/add?uid=dlna-safety&link=https://example.org/file.mkv')).status, 403);
    console.log('PASS: accurate DLNA HLS VOD timing, MPEG-TS H.264/AAC, first/middle/last and out-of-order segments, byte-identical retries, Range, path validation and no general URL API');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
