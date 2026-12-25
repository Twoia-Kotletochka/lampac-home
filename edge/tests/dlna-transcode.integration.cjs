'use strict';

// Requires a disposable controller-check container with writable, UNMOUNTED
// data/dlna. Generates only small synthetic files, never touches the real RAID.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac-transcode-check';
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:19118';
function run(args, input) {
    return cp.execFileSync('docker', ['exec', ...(input ? ['-i'] : []), container, ...args],
        { input, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}
async function main() {
    assert.ok(container.endsWith('-check') && container !== 'lampac');
    const config = JSON.parse(cp.execFileSync('docker', ['inspect', container], { encoding: 'utf8' }))[0];
    assert.ok(!config.Mounts.some(mount => '/lampac/data/dlna'.startsWith(mount.Destination.replace(/\/$/, '') + '/') ||
        mount.Destination === '/lampac/data/dlna'), 'Refuse to generate fixtures on a mounted library');
    const folder = 'fixture-' + crypto.randomUUID();
    run(['mkdir', '-p', 'data/dlna/' + folder]);
    const fixtures = [
        ['both', ['-c:v', 'mpeg4', '-q:v', '4'], 'ac3'],
        ['audio', ['-c:v', 'libx264', '-preset', 'veryfast', '-bf', '1'], 'ac3'],
        ['video', ['-c:v', 'mpeg4', '-q:v', '4'], 'aac']
    ];
    for (const [name, video, audio] of fixtures) {
        const file = folder + '/' + name + '.mkv';
        run(['data/ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '24', ...video,
            '-g', '48', '-threads', '2', '-c:a', audio, 'data/dlna/' + file]);
        const response = await fetch(base + '/dlna/browser.m3u8?' + new URLSearchParams({ path: file, uid: 'transcode-regression' }));
        assert.equal(response.status, 200);
        const playlist = await response.text(), urls = playlist.split('\n').filter(line => line.startsWith('/'));
        const durations = [...playlist.matchAll(/#EXTINF:([^,]+)/g)].map(match => Number(match[1]));
        assert.equal(urls.length, name === 'audio' ? 4 : 6, name + ': keep H.264 copy at 6s; non-copy video uses shorter cue-aligned segments');
        assert.equal(durations.length, urls.length);
        assert.equal(response.headers.get('x-lampac-video-mode'), name === 'audio' ? 'copy' : 'software');
        let previousVideo, previousAudio, totalVideo = 0;
        for (const [index, url] of urls.entries()) {
            const part = await fetch(new URL(url, base)); assert.equal(part.status, 200);
            const bytes = Buffer.from(await part.arrayBuffer());
            const packets = JSON.parse(run(['data/ffprobe', '-v', 'error', '-count_packets', '-show_packets', '-show_entries',
                'packet=stream_index,pts_time,dts_time,duration_time', '-of', 'json', 'pipe:0'], bytes)).packets;
            const v = packets.filter(packet => packet.stream_index === 0), a = packets.filter(packet => packet.stream_index === 1);
            assert.ok(Math.abs(v.length - durations[index] * 24) <= 1.001,
                name + ': frame count follows this segment EXTINF within one frame');
            totalVideo += v.length;
            if (previousVideo) {
                assert.ok(Math.abs(+v[0].dts_time - +previousVideo.dts_time - +previousVideo.duration_time) < 0.002, name + ': video gap/overlap');
                assert.ok(Math.abs(+a[0].pts_time - +previousAudio.pts_time - +previousAudio.duration_time) < 0.002, name + ': audio gap/overlap');
            }
            previousVideo = v.at(-1); previousAudio = a.at(-1);
        }
        assert.equal(totalVideo, 576, name + ': all 24 seconds × 24 fps retained, no missing/extra frames');
        console.log('PASS: ' + name + ' transcode; ' + urls.length + ' segments, ' + totalVideo + ' video frames, continuous video/audio timestamps');
    }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
