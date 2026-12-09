'use strict';

// Real decoded frames and AAC packet payloads must match the source sequence.
// Uses downloaded media read-only; no torrents added and no movie cache made.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac';
const file = process.env.LAMPAC_DLNA_FILE || 'ExampleShow/Season01/ExampleShow.s01e01.mkv';
function run(binary, args, input) {
    return cp.execFileSync('docker', ['exec', ...(input ? ['-i'] : []), container, 'data/' + binary, '-v', 'error', ...args],
        { input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}
function hashes(text) {
    return text.split('\n').filter(line => line && line[0] !== '#').map(line => line.split(',')[5].trim());
}
async function main() {
    const response = await fetch(base + '/dlna/browser.m3u8?' + new URLSearchParams({ path: file, uid: 'continuity-regression' }));
    assert.equal(response.status, 200);
    const playlist = await response.text();
    assert.ok(!playlist.includes('#EXT-X-DISCONTINUITY'), 'A file must use one continuous timestamp timeline');
    const urls = playlist.split('\n').filter(line => line.startsWith('/')).slice(0, 6);
    const lengths = [...playlist.matchAll(/#EXTINF:([0-9.]+)/g)].slice(0, urls.length).map(match => +match[1]);
    const until = lengths.reduce((sum, length) => sum + length, 0) + 2;
    const source = 'data/dlna/' + file;
    const referenceVideo = hashes(run('ffmpeg', ['-i', source, '-t', String(until), '-map', '0:v:0', '-an', '-fps_mode', 'passthrough', '-f', 'framemd5', 'pipe:1']));
    const referenceAudio = hashes(run('ffmpeg', ['-i', source, '-t', String(until), '-map', '0:a:0', '-c', 'copy', '-f', 'framehash', 'pipe:1']));
    const video = [], audio = [];
    let previousVideo, previousAudio, cut = 0;
    for (const [index, url] of urls.entries()) {
        const part = await fetch(new URL(url, base), { signal: AbortSignal.timeout(35000) });
        assert.equal(part.status, 200);
        const bytes = Buffer.from(await part.arrayBuffer());
        video.push(...hashes(run('ffmpeg', ['-i', 'pipe:0', '-map', '0:v:0', '-an', '-fps_mode', 'passthrough', '-f', 'framemd5', 'pipe:1'], bytes)));
        audio.push(...hashes(run('ffmpeg', ['-i', 'pipe:0', '-map', '0:a:0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-f', 'framehash', 'pipe:1'], bytes)));
        const packets = JSON.parse(run('ffprobe', ['-count_packets', '-show_packets', '-show_entries',
            'packet=stream_index,pts_time,dts_time,duration_time', '-of', 'json', '-i', 'pipe:0'], bytes)).packets;
        const v = packets.filter(packet => packet.stream_index === 0), a = packets.filter(packet => packet.stream_index === 1);
        assert.ok(Math.abs(+v[0].pts_time - cut - 1.4) < 0.002, 'Source PTS retained at segment ' + index + ': ' + v[0].pts_time + ' vs ' + (cut + 1.4));
        if (previousVideo) {
            assert.ok(Math.abs(+v[0].dts_time - +previousVideo.dts_time - +previousVideo.duration_time) < 0.002, 'No video DTS gap/overlap');
            assert.ok(Math.abs(+a[0].pts_time - +previousAudio.pts_time - +previousAudio.duration_time) < 0.002, 'No audio PTS gap/overlap');
        }
        previousVideo = v.at(-1); previousAudio = a.at(-1); cut += lengths[index];
        assert.deepEqual(video, referenceVideo.slice(0, video.length), 'Decoded video frames are exactly consecutive: no repeats or skips');
        assert.deepEqual(audio, referenceAudio.slice(0, audio.length), 'AAC payloads are exactly consecutive: no repeats or skips');
    }
    console.log('PASS: ' + urls.length + ' adjacent segments, ' + video.length + ' decoded video frames and ' + audio.length +
        ' AAC packets match the source exactly; continuous video/audio timestamps without per-segment resets');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
