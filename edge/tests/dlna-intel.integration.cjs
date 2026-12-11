'use strict';
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:19119';
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac-intel-movie-check';
const sample = process.env.LAMPAC_DLNA_FILE || 'ExampleMovie.4k.HDR.mkv';
async function main() {
    const response = await fetch(base + '/dlna/browser.m3u8?' + new URLSearchParams({ path: sample, uid: 'intel-regression' }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-lampac-video-mode'), 'vaapi');
    const playlist = await response.text();
    const urls = playlist.split('\n').filter(line => line.startsWith('/'));
    const durations = [...playlist.matchAll(/#EXTINF:([^,]+)/g)].map(match => Number(match[1]));
    let previous;
    for (const index of [0, 1, Math.floor(urls.length / 2), Math.floor(urls.length / 2) + 1]) {
        const start = performance.now();
        const part = await fetch(new URL(urls[index], base), { signal: AbortSignal.timeout(35000) });
        assert.equal(part.status, 200);
        assert.equal(part.headers.get('x-lampac-video-mode'), 'vaapi');
        const bytes = Buffer.from(await part.arrayBuffer());
        const seconds = (performance.now() - start) / 1000;
        const probe = JSON.parse(cp.execFileSync('docker', ['exec', '-i', container, 'data/ffprobe', '-v', 'error',
            '-show_streams', '-show_packets', '-show_entries',
            'stream=codec_name,codec_type,width,height,pix_fmt,color_transfer,color_space,color_primaries:packet=stream_index,pts_time,dts_time,duration_time',
            '-of', 'json', 'pipe:0'], { input: bytes, encoding: 'utf8', maxBuffer: 4e6 }));
        const video = probe.streams.find(stream => stream.codec_type === 'video');
        assert.equal(video.codec_name, 'h264');
        assert.equal(video.width, 3840, 'Preserve the source 4K resolution');
        assert.equal(video.height, 2160);
        assert.equal(video.pix_fmt, 'yuv420p');
        assert.equal(video.color_transfer, 'bt709', 'HDR is tone-mapped, not merely stripped');
        assert.equal(video.color_space, 'bt709');
        assert.equal(probe.streams.find(stream => stream.codec_type === 'audio').codec_name, 'aac');
        const frames = probe.packets.filter(packet => packet.stream_index === 0);
        const audio = probe.packets.filter(packet => packet.stream_index === 1);
        assert.ok(Math.abs(frames.length - durations[index] * 24) < 1.1, 'No extra/missing video frames');
        if (previous && previous.index + 1 === index) {
            assert.ok(Math.abs(+frames[0].dts_time - +previous.frame.dts_time - +previous.frame.duration_time) < 0.002, 'Continuous video timestamps');
            assert.ok(Math.abs(+audio[0].pts_time - +previous.audio.pts_time - +previous.audio.duration_time) < 0.002, 'Continuous audio timestamps');
        }
        assert.ok(seconds < durations[index], 'Uncached segment must be faster than real-time playback');
        previous = { index, frame: frames.at(-1), audio: audio.at(-1) };
        console.log(JSON.stringify({ index, videoSeconds: durations[index], preparationSeconds: +seconds.toFixed(3), bytes: bytes.length }));
    }
    console.log('PASS: real 4K HDR Intel pipeline, H.264/AAC/BT.709, original resolution, continuous first/middle segments and faster-than-real-time packaging');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
