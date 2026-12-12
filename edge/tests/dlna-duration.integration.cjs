'use strict';

// Generate only synthetic fixtures inside a disposable container. Never write
// to a mounted library or to the production container.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac-duration-check';
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:19118';
function run(args, input) {
    return cp.execFileSync('docker', ['exec', ...(input ? ['-i'] : []), container, ...args],
        { input, encoding: 'utf8', maxBuffer: 8e6, timeout: 30000 });
}
async function main() {
    assert.ok(container.endsWith('-check') && container !== 'lampac');
    const config = JSON.parse(cp.execFileSync('docker', ['inspect', container], { encoding: 'utf8' }))[0];
    assert.ok(!config.Mounts.some(m => m.Destination === '/lampac/data/dlna' ||
        '/lampac/data/dlna'.startsWith(m.Destination.replace(/\/$/, '') + '/')), 'Refuse to write to a mounted library');
    const folder = 'duration-' + crypto.randomUUID();
    run(['mkdir', '-p', 'data/dlna/' + folder]);
    const file = name => 'data/dlna/' + folder + '/' + name + '.mkv';
    const ffmpeg = args => run(['data/ffmpeg', '-v', 'error', '-nostdin', '-threads', '2', ...args]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=24', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=24',
        '-c:v', 'libx264', '-preset', 'veryfast', '-g', '48', '-bf', '1', '-threads', '2', '-c:a', 'aac', file('normal')]);
    run(['data/ffmpeg', '-v', 'error', '-i', file('normal'), '-f', 'srt', '-i', 'pipe:0', '-map', '0:v:0', '-map', '0:a:0', '-map', '1:s:0',
        '-c', 'copy', file('late-subtitle')], '1\n00:03:00,000 --> 00:03:05,000\nSynthetic trailing subtitle\n\n');
    ffmpeg(['-i', file('normal'), '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=95',
        '-map', '0:v:0', '-map', '0:a:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a:0', 'copy', '-c:a:1', 'aac', file('late-alternate-audio')]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=24', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=4',
        '-c:v', 'libx264', '-preset', 'veryfast', '-g', '48', '-threads', '2', '-c:a', 'aac', file('short-audio')]);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=24', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=26',
        '-c:v', 'libx264', '-preset', 'veryfast', '-g', '48', '-threads', '2', '-c:a', 'aac', file('long-primary-audio')]);
    for (const [name, expected] of [['normal', 24], ['late-subtitle', 24], ['late-alternate-audio', 24], ['short-audio', 24], ['long-primary-audio', 26]]) {
        const before = run(['sha256sum', file(name)]).split(' ')[0];
        const probe = JSON.parse(run(['data/ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file(name)]));
        const response = await fetch(base + '/dlna/browser.m3u8?' + new URLSearchParams({ path: folder + '/' + name + '.mkv', uid: 'duration-regression' }));
        assert.equal(response.status, 200, name + ': ' + await response.clone().text());
        const playlist = await response.text();
        const durations = [...playlist.matchAll(/#EXTINF:([^,]+)/g)].map(match => Number(match[1]));
        const total = durations.reduce((a, b) => a + b, 0);
        assert.ok(Math.abs(total - expected) < 0.15, name + ': duration comes from selected video/audio packets');
        assert.ok(durations.every(d => d > 0 && d <= 30), name + ': bounded, positive segment lengths');
        if (name !== 'short-audio') {
            const urls = playlist.split('\n').filter(line => line.startsWith('/'));
            for (const index of [0, urls.length - 1]) {
                const segment = await fetch(new URL(urls[index], base));
                assert.equal(segment.status, 200, name + ': first/last segment');
                const bytes = Buffer.from(await segment.arrayBuffer());
                const streams = JSON.parse(run(['data/ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,codec_type', '-of', 'json', 'pipe:0'], bytes)).streams;
                assert.ok(streams.some(s => s.codec_type === 'video' && s.codec_name === 'h264'));
                assert.ok(streams.some(s => s.codec_type === 'audio' && s.codec_name === 'aac'));
            }
        }
        assert.equal(run(['sha256sum', file(name)]).split(' ')[0], before, 'Never modify source media');
        console.log(JSON.stringify({ name, containerDuration: +probe.format.duration, playbackDuration: +total.toFixed(6) }));
    }
    // The 30s safeguard is still enforced for genuinely sparse video keyframes.
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=70', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=70',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '960', '-sc_threshold', '0', '-threads', '2', '-c:a', 'aac', file('sparse-video')]);
    const sparse = await fetch(base + '/dlna/browser.m3u8?' + new URLSearchParams({ path: folder + '/sparse-video.mkv', uid: 'duration-regression' }));
    assert.equal(sparse.status, 422);
    assert.ok((await sparse.text()).length > 20, 'Give a useful reason instead of an empty error');
    console.log('PASS: late subtitles/alternate audio ignored; selected A/V duration retained; bounded segments and source media unchanged');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
